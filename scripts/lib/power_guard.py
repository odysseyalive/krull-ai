"""Holds a ROG Flow Z13 (GZ302EA) inside safe power and heat during a long Krull job.

    python3 -I power_guard.py start PID     (PID: the job's script)

start puts z13ctl on profile "krull-job" (firmware mode balanced, 45 W, fans
following the temperature), waits until they run steadily, then leaves a
watcher behind and returns. The watcher logs once a second, lowers the power when the GPU gets hot, stops
the job when that is not enough, and puts the earlier profile back when PID
and every container labelled krull.guard=PID have ended. Exit 1: the
protection could not be switched on, so the job must not start.

Why: this model cuts its power under steady load, with no error logged
(https://github.com/ROCm/amd-debug-tools/issues/48, https://forum.level1techs.com/t/252607).
Same limits as the studio's ComfyUI guard, which uses its own profile.
"""
import fcntl, glob, json, os, select, signal, subprocess, sys, time, urllib.request
from pathlib import Path

PROFILE = "krull-job"
BASE = "balanced"
WATTS, LOW_WATTS = 45, 32
HOT_C, COOL_C = 78, 68        # GPU: lower the power, raise it again
STOP_GPU_C, STOP_CPU_C = 86, 95   # one busy core alone reads 85 C at 30 W
# Fan speed follows the chip: quiet while cool, full from 80 C.
FAN_CURVE = ((40, 20), (45, 25), (50, 35), (55, 48), (60, 62), (65, 75), (70, 88), (80, 100))
FULL_C = 78                       # past this the fans must really be at full speed
FAN_FULL_CURVE = tuple((t, 100) for t, _ in FAN_CURVE)
FAN_STEP_C = 5                    # GPU hotter than the CPU: shift the curve down a step at a time
FAN_RECURVE_S = 5                 # least time between two temporary curve rewrites


def fan_curve(cpu_c, gpu_c):
    """The curve the firmware should hold right now.

    The firmware's curve follows the processor sensor, while this chip's
    graphics side can be hotter. Shift the curve's temperatures down by the
    GPU's lead over the CPU so the fans follow max(cpu, gpu); at FULL_C and
    above hand the fans 100% at once so a hot GPU cannot wait for the CPU."""
    if gpu_c >= FULL_C:
        return FAN_FULL_CURVE
    lead = int(gpu_c - cpu_c)
    if lead < FAN_STEP_C:
        return FAN_CURVE
    shift = max(-(lead // FAN_STEP_C) * FAN_STEP_C, 1 - FAN_CURVE[0][0])
    return tuple((t + shift, p) for t, p in FAN_CURVE)
IDLE_RPM, FULL_RPM = 2000, 8000   # least speed while cool, and while hot (full is 8700-8800)
MAX_RPM = 10000               # the sensor read 13400, then 0, when the fans restarted
STEADY_S, SPINUP_S = 10, 45
COMFY = "http://127.0.0.1:8188"


class GuardError(RuntimeError):
    pass


def fans_ok(s):
    """Both fans turning, at a speed that is possible and enough for the temperature.
    The GPU's: one busy core alone reads 85 C at once, and the fans, which follow
    the processor's sensor, climb only about 200 rpm a second."""
    return (FULL_RPM if s["gpu_c"] >= FULL_C else IDLE_RPM) <= s["rpm"] <= MAX_RPM


def say(msg):
    print(f"[power-guard] {msg}", file=sys.stderr, flush=True)


class Laptop:
    def __init__(self):
        self.hw = {}
        for d in glob.glob("/sys/class/hwmon/hwmon*"):
            self.hw.setdefault(Path(d, "name").read_text().strip(), d)

    def _num(self, chip, name):
        return int(Path(self.hw[chip], name).read_text())

    def read(self):
        return {"cpu_c": self._num("k10temp", "temp1_input") / 1000,
                "gpu_c": self._num("amdgpu", "temp1_input") / 1000,
                "watts": self._num("amdgpu", "power1_average") / 1e6,
                "rpm": min(self._num("asus", "fan1_input"), self._num("asus", "fan2_input"))}

    def held(self):
        """The kernel's own view: a custom fan curve is live in BASE mode."""
        return (all(self._num("asus_custom_fan_curve", f"pwm{i}_enable") == 1 for i in (1, 2))
                and Path("/sys/firmware/acpi/platform_profile").read_text().strip() == BASE)

    def z13(self, *args):
        try:
            r = subprocess.run(["z13ctl", *args], capture_output=True, text=True, timeout=15, stdin=subprocess.DEVNULL)
        except FileNotFoundError:
            raise GuardError("z13ctl is not installed")
        if r.returncode:
            raise GuardError(f"z13ctl {' '.join(args)}: {(r.stderr or r.stdout).strip()[:200]}")
        return r.stdout

    def profile(self):
        return self.z13("profile", "--get").split()[0]

    def set_profile(self, name):
        self.z13("profile", "--set", name)

    def prepare(self, watts):
        if PROFILE not in self.z13("profile", "--list"):
            self.z13("profile", "--create", PROFILE)
        self.set_profile(BASE)
        self.z13("tdp", "--set", str(watts), "--profile", PROFILE)
        self.z13("fancurve", "--set", ",".join(f"{t}:{p}%" for t, p in FAN_CURVE),
                 "--profile", PROFILE)
        self.set_profile(PROFILE)

    def set_curve(self, curve):
        self.z13("fancurve", "--set", ",".join(f"{t}:{p}%" for t, p in curve))

    def set_watts(self, watts):
        if self.profile() == PROFILE:     # never edit a profile that isn't ours
            self.z13("tdp", "--set", str(watts))


class Comfy:
    """ComfyUI shares the chip, and may hold its own z13ctl profile. Not running, or no guard: False."""

    def _get(self, path):
        try:
            with urllib.request.urlopen(COMFY + path, timeout=3) as r:
                return json.load(r)
        except (OSError, ValueError):
            return {}

    def drawing(self):
        q = self._get("/queue")
        return bool(q.get("queue_running") or q.get("queue_pending"))

    def armed(self):
        return bool(self._get("/power_guard").get("armed"))


class Job:
    """The script PID plus the containers it labelled, which can outlive it."""

    def __init__(self, pid):
        self.fd, self.label = os.pidfd_open(pid), f"label=krull.guard={pid}"

    def containers(self):
        try:
            r = subprocess.run(["docker", "ps", "-q", "--filter", self.label], capture_output=True, text=True, timeout=10)
            return r.stdout.split()
        except (OSError, subprocess.TimeoutExpired):
            return []

    def script_alive(self):
        return not select.select([self.fd], [], [], 0)[0]

    def alive(self):
        return self.script_alive() or bool(self.containers())

    def stop(self):
        ids = self.containers()
        if ids:          # the trainer saves a checkpoint on SIGTERM; not waited for, so the log goes on
            subprocess.Popen(["docker", "stop", "-t", "60", *ids], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif self.script_alive():
            signal.pidfd_send_signal(self.fd, signal.SIGTERM)


class Guard:
    def __init__(self, laptop, comfy, job, folder, sleep=time.sleep):
        self.lap, self.comfy, self.job, self.sleep = laptop, comfy, job, sleep
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        self.state = self.folder / "before.json"
        self.hot = self.stopped = False
        self.bad_reads = self.slow_fan = self.over_cap = self.lost = self.retakes = 0
        self.curve, self.curve_at = FAN_CURVE, -10**9

    def remember(self):
        name = self.lap.profile()
        if name != PROFILE:      # still ours after a crash: the file already has the earlier one
            self.state.write_text(json.dumps({"profile": name}))

    def arm(self):
        if self.comfy.drawing():
            raise GuardError("ComfyUI is drawing on the same chip; wait until its queue is empty")
        for i in range(120):     # its guard holds its own profile for a minute after a picture
            if not self.comfy.armed():
                break
            if i == 0:
                say("waiting for ComfyUI's power guard to let go (about a minute)")
            self.sleep(1)
        else:
            raise GuardError("ComfyUI's power guard is still on")
        try:
            self.remember()
            self.lap.prepare(WATTS)
            self.curve, self.curve_at = FAN_CURVE, time.monotonic() - FAN_RECURVE_S
            say(f"fans follow the temperature, {WATTS} W limit; waiting for steady fans (about {STEADY_S} s)")
            steady = 0
            for _ in range(SPINUP_S):
                s = self.lap.read()
                self.sync_curve(s)
                steady = steady + 1 if self.lap.held() and fans_ok(s) else 0
                if steady >= STEADY_S:
                    break
                self.sleep(1)
            else:
                raise GuardError(f"the fans did not hold a steady speed (now {s['rpm']} rpm)")
        except BaseException:
            self.restore()
            raise
        say(f"on: fans {s['rpm']} rpm; log in {self.folder}")

    def restore(self):
        try:
            before = json.loads(self.state.read_text())["profile"]
        except (FileNotFoundError, ValueError, KeyError):
            before = BASE
        if self.lap.profile() == PROFILE:     # someone picked another one meanwhile: theirs stays
            self.lap.set_profile(before)
            say(f"off: back to '{before}'")
        self.state.unlink(missing_ok=True)

    def watch(self):
        while self.job.alive():
            try:
                self.tick()
            except Exception as e:
                self.stop(f"the watcher failed: {e}")
            self.sleep(1)
        # ComfyUI's guard took over mid-job: it hands our profile back first.
        while self.lap.profile() != PROFILE and self.comfy.armed():
            self.sleep(2)
        self.restore()

    def stop(self, why):
        if self.stopped:
            return
        self.stopped = True
        say(f"STOPPING the job to protect the laptop: {why}")
        try:
            self.lap.set_watts(LOW_WATTS)
        finally:
            self.job.stop()

    def log(self, s):
        p = self.folder / f"heat-{time.strftime('%Y-%m-%d')}.csv"
        new = not p.exists()
        with open(p, "a") as f:
            if new:
                f.write("time,cpu_c,gpu_c,watts,min_fan_rpm,cooling\n")
            f.write(f"{time.strftime('%H:%M:%S')},{s['cpu_c']:.1f},{s['gpu_c']:.1f},{s['watts']:.1f},{s['rpm']},{int(self.hot)}\n")
            f.flush()
            os.fsync(f.fileno())       # the last line survives a power cut

    def sync_curve(self, s):
        """Make the hardware curve follow the hotter sensor, not the processor alone."""
        curve = fan_curve(s["cpu_c"], s["gpu_c"])
        if curve == self.curve:
            return
        now = time.monotonic()
        if curve != FAN_FULL_CURVE and now - self.curve_at < FAN_RECURVE_S:
            return
        if self.lap.profile() != PROFILE:     # never edit a profile that isn't ours
            return
        self.lap.set_curve(curve)
        self.curve, self.curve_at = curve, now

    def tick(self):
        try:
            s = self.lap.read()
            self.bad_reads = 0
        except Exception as e:
            self.bad_reads += 1
            if self.bad_reads >= 3:
                self.stop(f"a sensor could not be read: {e}")
            return
        self.log(s)
        if self.stopped:
            return
        self.sync_curve(s)
        if s["gpu_c"] >= STOP_GPU_C:
            return self.stop(f"the GPU reached {s['gpu_c']:.0f} C")
        if s["cpu_c"] >= STOP_CPU_C:
            return self.stop(f"the processor reached {s['cpu_c']:.0f} C")
        if not self.hot and s["gpu_c"] >= HOT_C:
            self.hot = True
            self.lap.set_watts(LOW_WATTS)
        elif self.hot and s["gpu_c"] <= COOL_C:
            self.hot = False
            self.lap.set_watts(WATTS)
        self.slow_fan = 0 if fans_ok(s) else self.slow_fan + 1
        self.over_cap = self.over_cap + 1 if s["watts"] > WATTS + 12 else 0
        self.lost = 0 if self.lap.held() else self.lost + 1     # z13ctl's daemon restores a reset curve in ~2 s
        if self.lost >= 3:
            if self.retakes >= 5:
                return self.stop("the power mode keeps being changed")
            self.retakes += 1
            self.remember()
            self.lap.prepare(LOW_WATTS if self.hot else WATTS)
            self.curve, self.curve_at = FAN_CURVE, time.monotonic() - FAN_RECURVE_S
            self.lost, self.slow_fan = 0, -25      # the fans need a moment to come back up
            say("the power mode was changed; protection taken back")
        elif self.slow_fan >= 15:
            self.stop(f"the fans read {s['rpm']} rpm with the GPU at {s['gpu_c']:.0f} C")
        elif self.over_cap >= 25:
            self.stop(f"the power limit did not hold ({s['watts']:.0f} W)")


def start(pid, laptop, comfy, folder):
    g = Guard(laptop, comfy, Job(pid), folder)
    lock = open(g.folder / "lock", "w")
    for _ in range(15):         # a watcher whose job just ended needs a moment to restore
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            time.sleep(1)
    else:
        raise GuardError("another guarded Krull job is running")
    g.arm()
    sys.stdout.flush()
    if os.fork():
        os._exit(0)             # the child keeps the lock, which fork shares
    os.setsid()
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, signal.SIG_IGN)     # it ends when the job does
    devnull = os.open(os.devnull, os.O_RDWR)
    os.dup2(devnull, 0)
    os.dup2(devnull, 1)
    try:
        g.watch()
    finally:
        os._exit(0)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "start":
        sys.exit(__doc__)
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "krull-power-guard"
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))      # while arming: put the profile back
    signal.signal(signal.SIGHUP, lambda *_: sys.exit(1))
    try:
        start(int(sys.argv[2]), Laptop(), Comfy(), state)
    except KeyboardInterrupt:
        sys.exit(1)
    except Exception as e:
        say(f"could not be switched on: {e}")
        sys.exit(1)
