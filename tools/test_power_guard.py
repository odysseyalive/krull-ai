"""Check for scripts/lib/power_guard.py with a simulated laptop: it never
calls z13ctl or docker. Run from the repo root:

    python3 tools/test_power_guard.py

Exits non-zero on the first failed assertion.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "lib"))

import power_guard as pg  # noqa: E402

COOL = {"cpu_c": 60, "gpu_c": 55, "watts": 45, "rpm": 8700}


class FakeLaptop:
    def __init__(self, **now):
        self.now, self.name, self.ok, self.watts, self.prepared = {**COOL, **now}, "quiet", True, None, 0
        self.curve = None

    def read(self):
        if self.now is None:
            raise OSError("no sensor")
        return dict(self.now)

    def held(self):
        return self.ok

    def profile(self):
        return self.name

    def set_profile(self, name):
        self.name = name

    def prepare(self, watts):
        self.name, self.watts, self.ok, self.prepared = pg.PROFILE, watts, True, self.prepared + 1

    def set_curve(self, curve):
        self.curve = curve

    def set_watts(self, watts):
        self.watts = watts


class FakeComfy:
    def __init__(self, drawing=False, armed=0):
        self.d, self.a = drawing, armed

    def drawing(self):
        return self.d

    def armed(self):
        self.a -= 1
        return self.a >= 0


class FakeJob:
    def __init__(self, seconds=0):
        self.left, self.stops = seconds, 0

    def alive(self):
        self.left -= 1
        return self.left >= 0

    def stop(self):
        self.stops += 1


def guard(lap=None, comfy=None, job=None):
    return pg.Guard(lap or FakeLaptop(), comfy or FakeComfy(), job or FakeJob(), tempfile.mkdtemp(dir=TMP), sleep=lambda s: None)


def refuses(g):
    try:
        g.arm()
    except pg.GuardError:
        return True
    return False


def ticks(g, n):
    for _ in range(n):
        g.tick()


def main():
    # On, watched, logged, and the earlier profile back.
    g = guard(job=FakeJob(5))
    g.arm()
    assert g.lap.name == pg.PROFILE and g.lap.watts == 45
    g.watch()
    assert g.lap.name == "quiet" and not g.state.exists() and g.job.stops == 0
    assert len(next(g.folder.glob("heat-*.csv")).read_text().splitlines()) == 6

    # Refusals leave the laptop's own profile.
    g = guard(comfy=FakeComfy(drawing=True))
    assert refuses(g) and g.lap.prepared == 0
    g = guard(lap=FakeLaptop(rpm=1200))
    assert refuses(g) and g.lap.name == "quiet"
    g = guard(comfy=FakeComfy(armed=500))
    assert refuses(g) and g.lap.prepared == 0
    g = guard(comfy=FakeComfy(armed=30))
    g.arm()
    assert g.lap.name == pg.PROFILE

    # Fans restarting: an impossible speed, then none, then up. Only a steady speed counts.
    class Restarting(FakeLaptop):
        speeds = [13400] + [0] * 5 + [1100, 1600, 2600]

        def read(self):
            return {**COOL, "rpm": self.speeds.pop(0) if self.speeds else 4000}

    g = guard(lap=Restarting())
    g.arm()
    assert not g.lap.speeds
    assert refuses(guard(lap=FakeLaptop(rpm=13400)))

    # Quiet while cool is fine, for the start and for the whole job; the curve only rises, to 100%.
    # One busy core heats only the processor's sensor: no reason to stop, or to refuse.
    for cpu in (48, 85):
        g = guard(lap=FakeLaptop(cpu_c=cpu, rpm=3500))
        g.arm()
        ticks(g, 60)
        assert not g.stopped, cpu
    assert len(pg.FAN_CURVE) == 8 and list(pg.FAN_CURVE) == sorted(pg.FAN_CURVE)
    assert [p for _, p in pg.FAN_CURVE] == sorted(p for _, p in pg.FAN_CURVE) and pg.FAN_CURVE[-1] == (80, 100)
    assert pg.fan_curve(60, 55) == pg.FAN_CURVE
    assert pg.fan_curve(60, 78) == pg.FAN_FULL_CURVE
    assert pg.fan_curve(60, 70) == tuple((t - 10, p) for t, p in pg.FAN_CURVE)
    assert pg.fan_curve(30, 78) == pg.FAN_FULL_CURVE

    # After a crash the profile is still ours: the one remembered then counts.
    g = guard()
    g.lap.name = pg.PROFILE
    g.state.write_text(json.dumps({"profile": "quiet"}))
    g.arm()
    g.watch()
    assert g.lap.name == "quiet"

    # Hot: less power, then back up. A busy core alone changes nothing.
    g = guard()
    g.arm()
    g.lap.now["cpu_c"] = 88
    ticks(g, 60)
    assert g.lap.watts == 45 and not g.stopped
    g.lap.now["gpu_c"] = 79
    ticks(g, 1)
    assert g.lap.watts == 32
    g.lap.now["gpu_c"] = 67
    ticks(g, 1)
    assert g.lap.watts == 45 and not g.stopped

    # Each of these stops the job, once.
    for now, n in (({"gpu_c": 86}, 1), ({"cpu_c": 95}, 1), ({"rpm": 1200}, 15), ({"rpm": 13400}, 15), ({"gpu_c": 80, "rpm": 6400}, 15), ({"watts": 70}, 25), (None, 3)):
        g = guard()
        g.arm()
        g.lap.now = None if now is None else {**COOL, **now}
        ticks(g, n - 1)
        assert g.job.stops == 0, now
        ticks(g, 5)
        assert g.job.stops == 1 and g.lap.watts == 32, now

    # Power mode changed mid-job: taken back, the user's pick kept for afterwards; five times, then stop.
    g = guard()
    g.arm()
    g.lap.name, g.lap.ok = "performance", False
    ticks(g, 3)
    assert g.lap.name == pg.PROFILE and not g.stopped
    g.watch()
    assert g.lap.name == "performance"
    g = guard()
    g.arm()
    for _ in range(6):
        g.lap.ok = False
        ticks(g, 3)
    assert g.job.stops == 1

    # The real start(): returns while the job runs, restores after it was killed.
    with tempfile.TemporaryDirectory(dir=TMP) as d:
        child = (
            "import sys; from pathlib import Path; sys.path[:0] = sys.argv[1:3]\n"
            "import power_guard as pg, test_power_guard as t\n"
            "class L(t.FakeLaptop):\n"
            "    def set_profile(self, n): self.name = n; Path(sys.argv[4], 'set').write_text(n)\n"
            "pg.Job.containers = lambda self: []\n"
            "pg.start(int(sys.argv[3]), L(), t.FakeComfy(), sys.argv[4])\n"
        )
        job = subprocess.Popen(["sleep", "30"])
        args = [sys.executable, "-c", child, os.path.dirname(pg.__file__), os.path.dirname(os.path.abspath(__file__)), str(job.pid), d]
        assert subprocess.run(args, timeout=20, stderr=subprocess.DEVNULL).returncode == 0
        time.sleep(1.5)
        assert job.poll() is None and not Path(d, "set").exists()
        job.kill()
        job.wait()
        end = time.time() + 10
        while not Path(d, "set").exists() and time.time() < end:
            time.sleep(0.2)
        assert Path(d, "set").read_text() == "quiet"
    print("ok")


with tempfile.TemporaryDirectory() as TMP:
    if __name__ == "__main__":
        main()
    else:
        TMP = tempfile.gettempdir()
