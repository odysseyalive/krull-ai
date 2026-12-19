import { fetchEngine, setEngine, type EngineState, type EngineStatus } from "../lib/api";
import { toast } from "./Toast";

/**
 * The model engine's on/off switch, beside the memory pill in the top nav.
 * Off unloads the model from memory (the engine container stops) while the
 * rest of Krull keeps running, so its memory is free for training or other
 * work; On loads it again. It does what ./krull engine stop|start does.
 *
 * Turning it off asks first, inside the nav, because every chat and coding
 * client stops getting answers until it is back on. Turning it on does not.
 *
 * Every state it learns is sent to the page as a `krull:engine` window
 * event, detail { state, switching }, so a page (the Autopoiesis loop diagram,
 * the imported models) can show it without polling on its own; `switching` is
 * what a model switch is doing now, or null. It says how a switch ended on
 * whatever page the user is by then. A page that starts one sends
 * `krull:engine-refresh`. "starting" covers both the start request
 * and the model loading afterwards (Docker health "starting").
 *
 * Polls /api/engine every 15 s, every 3 s while something is changing.
 */

const POLL_MS = 15_000;
const BUSY_POLL_MS = 3_000;

const LABEL: Record<EngineState, string> = {
  running: "On",
  starting: "Loading…",
  stopping: "Unloading…",
  stopped: "Off",
  missing: "Off",
  external: "On host",
  unknown: "—",
};

const TITLE: Record<EngineState, string> = {
  running: "The model is loaded. Click to unload it and free its memory.",
  starting: "The model is loading into memory. Chats answer once it's done.",
  stopping: "The model is being unloaded.",
  stopped: "The model is unloaded and its memory is free. Click to load it again.",
  missing: "The model isn't loaded. Click to load it.",
  external: "Strata runs on the host, outside Docker; use Strata's own command to stop or start it.",
  unknown: "Couldn't read the engine's state.",
};

/** A switch was seen under way, so its end is news. Outlives the nav, which each page builds again. */
let watching = false;

/** The state a page sees: a running engine whose model is still loading counts as starting. */
function effective(s: EngineStatus): EngineState {
  if (s.state === "running" && s.health === "starting") return "starting";
  return s.state;
}

export function EngineToggle(): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "engine-toggle";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "engine-toggle__btn";
  btn.setAttribute("role", "switch");
  btn.setAttribute("aria-checked", "false");
  const track = document.createElement("span");
  track.className = "engine-toggle__track";
  track.setAttribute("aria-hidden", "true");
  const name = document.createElement("span");
  name.className = "engine-toggle__name";
  name.textContent = "Engine";
  const state = document.createElement("span");
  state.className = "engine-toggle__state";
  state.textContent = "…";
  btn.append(track, name, state);

  // The confirm for turning it off, shown in place under the switch.
  const ask = document.createElement("div");
  ask.className = "engine-toggle__ask";
  ask.hidden = true;
  ask.setAttribute("role", "dialog");
  ask.setAttribute("aria-label", "Unload the model?");
  const askText = document.createElement("p");
  askText.textContent = "Unload the model? Its memory is freed, and chats stop answering until you turn it back on.";
  const yes = document.createElement("button");
  yes.type = "button";
  yes.className = "btn btn--primary btn--sm";
  yes.textContent = "Unload";
  const no = document.createElement("button");
  no.type = "button";
  no.className = "btn btn--ghost btn--sm";
  no.textContent = "Cancel";
  const askActions = document.createElement("div");
  askActions.className = "engine-toggle__ask-actions";
  askActions.append(yes, no);
  ask.append(askText, askActions);

  wrap.append(btn, ask);

  let current: EngineState = "unknown";
  let timer = 0;

  function paint(s: EngineState, switching: string | null = null): void {
    current = s;
    wrap.dataset.state = s;
    state.textContent = LABEL[s];
    btn.title = switching ?? TITLE[s];
    btn.setAttribute("aria-checked", s === "running" || s === "starting" ? "true" : "false");
    btn.setAttribute("aria-label", `Model engine: ${LABEL[s]}`);
    btn.disabled = s === "starting" || s === "stopping" || s === "external" || s === "unknown";
    window.dispatchEvent(new CustomEvent("krull:engine", { detail: { state: s, switching } }));
    schedule();
  }

  function schedule(): void {
    window.clearTimeout(timer);
    const busy = current === "starting" || current === "stopping";
    timer = window.setTimeout(() => void refresh(), busy ? BUSY_POLL_MS : POLL_MS);
  }

  function show(s: EngineStatus): void {
    const { phase, message } = s.switch;
    const ended = watching && phase !== "running";
    watching = phase === "running";
    paint(effective(s), watching ? message : null);
    if (!ended) return;
    toast(message, phase === "failed" ? "error" : "success", 12_000);
    window.dispatchEvent(new CustomEvent("krull:models-changed"));
  }

  async function refresh(): Promise<void> {
    try {
      show(await fetchEngine());
    } catch {
      paint("unknown");
    }
  }

  async function change(action: "start" | "stop"): Promise<void> {
    paint(action === "start" ? "starting" : "stopping");
    try {
      const s = await setEngine(action);
      if (action === "start") watching = true;
      show(s);
      if (action === "start") toast("Loading the model. Chats answer once it's ready.", "info");
      else toast("Model unloaded. Its memory is free.", "success");
    } catch (err) {
      toast(`Couldn't ${action === "start" ? "load" : "unload"} the model: ${(err as Error).message}`, "error", 8000);
      await refresh();
    }
  }

  function closeAsk(): void {
    ask.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  }

  btn.addEventListener("click", () => {
    if (current === "stopped" || current === "missing") {
      void change("start");
    } else if (current === "running") {
      ask.hidden = !ask.hidden;
      btn.setAttribute("aria-expanded", String(!ask.hidden));
      if (!ask.hidden) no.focus();
    }
  });
  yes.addEventListener("click", () => {
    closeAsk();
    void change("stop");
  });
  no.addEventListener("click", () => {
    closeAsk();
    btn.focus();
  });
  wrap.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !ask.hidden) {
      closeAsk();
      btn.focus();
    }
  });

  const onRefresh = (): void => {
    watching = true;
    void refresh();
  };
  window.addEventListener("krull:engine-refresh", onRefresh);
  void refresh();
  // Drop the poll when the nav leaves the page, like the memory pill does.
  const observer = new MutationObserver(() => {
    if (!document.body.contains(wrap)) {
      window.clearTimeout(timer);
      window.removeEventListener("krull:engine-refresh", onRefresh);
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  return wrap;
}
