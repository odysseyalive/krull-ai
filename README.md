<p align="center">
  <img src="assets/readme-header.webp" alt="Krull AI — a self-hosted offline knowledge fortress" width="100%">
</p>

# Krull AI

**Knowledge, Reasoning, and Unified Local Learning.**

A self-hosted AI workstation that runs entirely on your own hardware. Local language models, an offline map of the world, the sum of human knowledge in ZIM files, and an API gateway that lets [Claude Code](https://claude.ai/code) talk to your local models. No cloud accounts. No API keys. No internet required after setup.

When the network is down, when the company is gone, when the API has been turned off — Krull keeps working.

---

## What's inside

- **A homepage** at `http://localhost:8000` — three big doors to the AI chat, the maps, and the offline knowledge base, plus a Library of Alexandria for browsing and installing knowledge packages and a Settings page for editing your `.env` without touching a terminal.
- **Open WebUI** — browser-based chat with RAG, web search, tools, and pipelines.
- **Your model**: bring the one you want to run and import it on the Settings page, either a GGUF file, or on a Strix Halo a Halogen `.hgn` or Mistral 5 Nano. Krull looks at your hardware and picks the engine for you: Halogen or Strata on a supported GPU, llama.cpp on the CPU, and llama.cpp on the GPU for an imported GGUF that fits. Don't have a model yet? `./krull install-model` grabs Qwen4-35B-A3B so you have something to start with.
- **LiteLLM** — API gateway so Claude Code can talk to local models through the same filters as the chat UI.
- **Offline maps** — terrain, NOAA nautical charts, FAA VFR sectionals, place search, distance measurement.
- **Kiwix** — Wikipedia, Project Gutenberg, Stack Exchange, dev docs, survival manuals — anything you can download as a ZIM.
- **Photon geocoding** and **SearXNG** for search, both running on your machine.

---

## Why Krull exists

Krull bundles a local language model, a beautiful map of the world, and an enormous offline reference library into a single workstation that runs on your hardware. It's designed to be the brain of your projects when you can't or won't depend on someone else's servers.

It's built for people who:

- want to keep coding with Claude Code when the internet disappears
- run AI tools in places with intermittent connectivity (sailboats, RVs, off-grid cabins, field deployments)
- don't want their tools dependent on a credit card and a corporate policy decision
- believe knowledge is worth keeping around in a form that survives the power being out

You shouldn't have to change how you work just because the brain behind it is local. Your existing Claude Code skills, hooks, CLAUDE.md files, and workflows keep working as-is.

---

## Install

### Prerequisites

- **Docker** and **Docker Compose** (v2 plugin)
- **curl**
- **A supported GPU** with [Strata](https://github.com/Niko1221/Strata) installed on the host — optional but recommended. Without one, the model runs on the CPU (see [The model](#the-model)).

The start script checks all of these and tells you exactly what to install for your OS (Arch, Ubuntu, Fedora, macOS).

Everything else — Node.js, bash scripts, the llama.cpp CPU engine — ships inside the containers. `./krull download-*` commands are proxied into the `krull-home` container via `docker exec`, so you don't need Node or a Python runtime on the host.

### Clone and start

```bash
git clone git@github.com:odysseyalive/krull-ai.git
```

```bash
cd krull-ai
```

```bash
./krull start
```

First run checks your hardware, picks the engine, pulls Docker images (~10 GB), starts every service, and brings up the homepage. Takes a few minutes. It does not download the model; that's the next step.

### Install the model

Already have a model? Import it on the homepage's Settings page and skip this step. A GGUF runs on llama.cpp, on your GPU when it fits, and a Halogen `.hgn` or Mistral 5 Nano runs on the GPU of a Strix Halo. If you don't have one yet, this downloads Qwen4-35B-A3B as a starter model:

```bash
./krull install-model
```

On a CPU machine this downloads the model files into `data/models/` (about 29 GB; an interrupted download resumes where it stopped). On an AMD Strix Halo machine that Halogen runs on, it downloads the published Halogen pack the same way (about 40 GB). On a Strata machine it launches Strata with the right pack. When it finishes, run `./krull start` again so the engine comes up. You can also do this from the homepage's Settings page.

### macOS

On Apple silicon the hardware check picks Strata, running natively on the host with Metal. Docker Desktop runs containers in a Linux VM that does not expose the GPU, so the model can't run in a container there. Intel Macs have no supported GPU and use the llama.cpp CPU container like any other CPU machine.

One-time setup before `./krull start`:

Docker Desktop:

```bash
brew install --cask docker
```

Strata (Apple silicon only): see [The model](#the-model) for the install command.

Start Krull (auto-detects macOS):

```bash
./krull start
```

Two things to know:

- **Ollama is no longer used.** Models a native Ollama stored in `~/.ollama` are not read and not removed.
- **The hardware panel shows GPU or CPU, not your GPU's name.** It reports the engine the hardware check picked (Halogen, Strata, Crucible and an imported GGUF on Vulkan mean GPU, plain llama.cpp means CPU) and your system RAM. If an imported GGUF was meant for the GPU and ended up on the CPU, the panel turns red and says so.

### Open the homepage

```
http://localhost:8000
```

<p align="center">
  <img src="assets/readme-homepage.jpg" alt="Krull homepage — lighthouse painting over a sea of books with three doors to AI Chat, Maps, and Knowledge" width="100%">
</p>

That's it. Everything else — installing the model, installing knowledge packages, downloading maps, editing your `.env`, restarting services — happens from the homepage.

You'll see three doors:

| Door | What it is | URL |
|---|---|---|
| **AI Chat** | Local language models with web search, knowledge lookup, and tool calling | `http://localhost:3000` |
| **Maps** | Offline maps with terrain, nautical, and aeronautical charts | `http://localhost:8070` |
| **Knowledge** | Wikipedia and the Library of Alexandria, served from local ZIM files | `http://localhost:8090` |

Each door opens in a new tab so the homepage stays put.

### Updating Krull

The **Update** button in the top-right of the Krull Home nav (visible on every page) pulls the latest code from GitHub, rebuilds every service, and re-runs setup. Your data, models, maps, and downloaded knowledge are not touched. The page reloads automatically when the new build is ready. You can also run `./scripts/update.sh` from the terminal — both paths do the same thing.

### First things to do

1. **Pick your model.** Open the homepage's **Settings** page. If you already have a model, import it there. If not, the model card at the top tells you which engine the hardware check picked for the starter model. On the CPU engine, click **Install** (if the download gets cut off, it picks up where it left off). On a Strata or Halogen machine, the card gives you the host command to run, with a Copy button. Once the model is ready, **Set as chat default** makes it the default for new Open WebUI chats.
2. **Install some knowledge.** From the homepage, click **Library of Alexandria**. Browse the Knowledge / Wikipedia / Maps tabs. Click Install on anything that looks useful. The download bar fills, the affected service auto-restarts, and the new content shows up in the corresponding door. Sites Kiwix has no ZIM for, such as ComfyUI's docs, are under **Built from websites**: **Build** crawls the site on your machine and installs the result, and **Rebuild** crawls it again later for updates (see [TECHNICAL.md](TECHNICAL.md#building-a-zim-from-a-website) to add your own). Every installed item has a **Download** button, and **Back up and restore** at the bottom of the page lists all the files with their sizes and imports them again on a new install, so a fresh Krull does not have to download everything twice (see [TECHNICAL.md](TECHNICAL.md#backing-up-and-restoring-the-library)).
3. **Check your settings.** Below the model card on the Settings page, every environment variable is editable inline. Click Save; click "Restart affected services" if needed.

### The model

Krull runs whatever model you choose. Import a GGUF, a Halogen `.hgn` or Mistral 5 Nano on the Settings page and it becomes the model behind every Claude alias (sonnet, opus, haiku) and Open WebUI's chat. Until you import one, Krull uses its starter model, **Qwen4-35B-A3B** (Apache 2.0). It has 35B parameters in total but only uses about 3B for each token, which is why it runs a lot faster than its size would make you think. The tables below are for the starter model.

**Switching models** happens on the Settings page alone. Click **Use this model** and Krull checks that your machine can run it, downloads its engine if it's missing, stops the old engine, loads the model and points chat and the coding clients at it. If any of that fails, Krull goes back to the model you had. The **Engine** switch in the top bar unloads the model to free its memory, and loads it again.

You don't have to pick the engine. `scripts/detect-backend.sh` reads your hardware whenever you switch models or run `./krull start`, `./krull update` or `./krull install-model`, and writes its pick to `.env`:

| Your hardware | Engine | What it downloads | Context |
|---|---|---|---|
| AMD Ryzen AI Max (Strix Halo, for example the ROG Z13) with 48 GB+ of unified memory and the GPU driver's compute interface (`/dev/kfd`) up | **Halogen** in the `krull-halogen` container, on the GPU | The published Halogen pack: 18.40 GB checkpoint, 20.48 GB n-gram table read through the file cache, 1.43 GB draft head, vision tower and tokenizer | 128K |
| NVIDIA RTX 20 series or newer with 6 GB+ VRAM; AMD Radeon RX 6000 / 7000 / 9000 or AI PRO R9700; a Strix Halo below 48 GB or without `/dev/kfd`; Apple silicon | **Strata** on the host, on the GPU | One pack, sized to your memory (below), plus an 11.52 GB lookup table | 32K to 128K |
| Everything else, including Intel integrated graphics and 2 GB cards like the MX250 or GT-class | **llama.cpp** `llama-server` on the CPU, in the `krull-llm` container | Unsloth UD-IQ3_XXS: 17.21 GB, plus an 11.52 GB lookup table read from the SSD as needed | 64K |

On a Strix Halo, memory means system RAM plus the BIOS VRAM carve-out. Halogen keeps the 18.4 GB checkpoint, the draft head and a 128K-per-slot KV pool (about 28 GB together) on the GPU; 48 GB lets a 64 GB machine in with room left for the n-gram table's cache, and keeps a 32 GB one on Strata. You can also import another Halogen `.hgn` model on the Settings page; it then runs in place of the shipped pack, on any Strix Halo. See [Running on a ROG Z13 (Halogen)](TECHNICAL.md#running-on-a-rog-z13-halogen).

**Imported GGUFs and your GPU.** An imported GGUF runs on llama.cpp's Vulkan build, in the `krull-llm-vulkan` container, when the model and its cache fit your GPU's memory. Otherwise it runs on the CPU as before. The context window comes from the model's own limit and the memory you have, up to 1M tokens. You can put one smaller draft model in the same folder to make replies faster. Krull knows DFlash and EAGLE-3 drafts by what is inside the file; any other draft needs to say so in its name, as in `my-model-draft.gguf`.

**Before you import, Krull tells you what it found.** When you choose a folder, Krull reads the start of each file and shows what it is and how it would run here, for example "Runs on your GPU with llama.cpp, using about 41 of 101 GiB of its memory. Found: draft model, image support, uncensored add-on." Anything it leaves out is listed with the reason. Nothing is copied until you click **Import**.

**LoRA add-ons.** A LoRA is a small file that changes how a model answers. Put it in the model's folder, or one folder down, and Krull checks that it was made for that model. If it removes refusals, you get **Use the normal version** and **Use the uncensored version**; any other add-on gets a **Use with** button and its name. The normal version is used until you choose, and only one add-on is used at a time. The add-on has to be a GGUF file. Krull goes by what the maker says about an add-on and has not tested what any of them changes.

| Your GPU (Linux) | What it needs | Status |
|---|---|---|
| AMD, graphics card or integrated | The normal kernel driver | Run on an AMD Strix Halo with a small model; other AMD GPUs untested |
| NVIDIA | The driver and `nvidia-container-toolkit` | **Untested** |
| Intel, integrated or Arc | The normal kernel driver; on Arc also `KRULL_GPU_MEM_GIB=<GiB>` in `.env`, because its driver doesn't report the memory size | **Untested** |

To keep an imported GGUF on the CPU, set `KRULL_GGUF_CPU=1` on the Settings page, then turn the engine off and on in the top bar. On a small integrated GPU that can be the faster choice. If llama.cpp can't use the GPU after all, it carries on with the CPU, and `./krull start`, `./krull engine status` and the homepage warn you. See [Imported GGUFs on the GPU](TECHNICAL.md#imported-ggufs-on-the-gpu-vulkan).

**Mistral 5 Nano on a Strix Halo.** Krull can run Mistral 5 Nano (`NemoChonk-Nano-95B-A7B-Preview`, about 63 GB on disk) on the [Crucible](https://github.com/jaedync/crucible-strix-halo) engine. It needs an AMD Strix Halo with 80 GiB or more of memory; on any other machine Krull says so and keeps the usual engine. It is never the default: you import the model's folder on the Settings page and choose it there.

You get two versions from that one folder. **Use the normal version** gives you the model as Mistral made it. If the folder has the `ablation/abliteration_edit.safetensors` add-on, **Use the uncensored version** gives you the same model with its refusals removed, so it answers requests the normal one turns down. Chat, `krull-claude` and `krull-opencode` use that version as soon as it has loaded. Open WebUI's model list shows both, and the uncensored one ends in `-ablit`.

So far the engine has run on one 128 GB ROG Flow Z13, at 36 to 70 tokens a second, with both versions. Not tried yet: real photos (one plain test image worked), a context window above 64K, and a machine with less memory. See [Mistral 5 Nano on Crucible](TECHNICAL.md#mistral-5-nano-on-crucible).

Strata packs, picked by GPU memory (unified memory on Apple silicon and on a Strix Halo below 48 GB):

| Memory | Pack | Size | Context |
|---|---|---|---|
| 96 GB+ unified (Apple silicon) | Ultra | 28.08 GB | 131,072 |
| 24 GB+ | Balanced | 22.64 GB | 65,536 |
| 12 GB+ | Compact | 11.49 GB | 65,536 |
| 6 to 11 GB | Compact | 11.49 GB | 32,768 |

Strata is installed on the host, not in Docker. Download its installer, read it, then run it:

```bash
curl -fsSL https://github.com/Niko1221/Strata/releases/latest/download/install.sh -o install.sh
```

```bash
sh install.sh
```

After that, `./krull install-model` launches Strata with the right pack.

> **How fast is the CPU path?** It works, but the first turn of a session is slow. On a ThinkPad T490 (i7-10510U, Intel UHD 620, 30 GB RAM) the model loads in about 30 seconds, reads a prompt at 10 to 14 tokens a second, and writes at 2.2 to 3.2 tokens a second. In later runs on a 4-core i7, Claude Code and OpenCode opened a session with a prompt of 12,000 to 13,000 tokens, and the model took about 20 to 25 minutes to read it before the first reply started. Later turns reuse llama.cpp's prompt cache and read only the new tokens, so they take minutes. The server peaked at 18.9 GB of RAM and left at least 15.6 GB free. A supported GPU with Strata is the intended experience; the CPU path is there so Krull still works without one. See [TECHNICAL.md](TECHNICAL.md#installing-the-model) for the measurements and the timeouts that make it work.

> **Ollama is retired.** It no longer starts, and `./krull pull-model` prints a deprecation notice and stops. Anything already in `data/ollama/` is left exactly where it is.

#### Context window and auto-compact

The hardware check sets the context window along with the engine: 64K on the CPU, 32K to 128K on Strata depending on the pack (table above), what the model allows and the GPU's memory holds for an imported GGUF on the GPU (at least 32K unless the model's own limit is lower, up to 1M), 64K for Mistral 5 Nano on Crucible, and on Halogen as much as the model allows and memory holds (1M on a 128 GB Strix Halo with Qwen4 35B-A3B, which keeps a KV cache in only 10 of its 40 layers). Claude Code and OpenCode compact on their own: both launchers tell them the real window, and they use their built-in rules. The SSE proxy steps in only if a request would not fit the window at all. Claude Code 2.1.340 won't use a window smaller than 100K, so `krull-claude` sets the window to 100K (or the real window, if that's bigger) and adds a percentage that pulls Claude Code's compaction point back down. On the 64K CPU window, Claude Code compacts at about 48.8K tokens, just under the proxy's 49,152. There's nothing to tune by hand.

---

## Coding with OpenCode or Claude Code

The first `./krull start` automatically provisions Open WebUI's filters and installs the `krull-claude` and `krull-opencode` launchers to `~/.local/bin/`. After that:

```bash
krull-opencode --auto   # recommended: auto mode, no subscription needed
krull-claude            # Claude Code, manual mode only
```

> **Heads up: `krull-claude` is manual mode only.** Claude Code's auto mode has a Claude model on Anthropic's servers check each action, and your local model can't stand in for it. So Krull turns auto mode off, and you approve actions as they come up. Shift+Tab still gets you accept edits and plan mode.
>
> If you'd rather let the model keep working, `krull-opencode --auto` is the better choice, and you don't need a subscription for it. Just know what you're turning on: it approves everything that isn't explicitly denied, including files outside your project, and no second model checks an action first. Use it on a machine and a project you can restore.

With `krull-claude`, your existing Claude Code skills, plan mode, hooks, and workflows all keep working — Krull plugs in at the model layer.

On the CPU engine, each session starts with about 20 to 25 minutes of the model reading Claude Code's opening prompt of 12,000 to 13,000 tokens (see [The model](#the-model)). `krull-claude` waits for it. Later turns reuse the cache and take minutes. On a 4-core i7, a four-step task took 35 minutes from start to finish.

**OpenCode.** `krull-opencode` runs OpenCode against the same model, through the same LiteLLM and SSE proxy path as `krull-claude`, so Krull's filters apply. Its sessions run on your background OpenCode service, the one the OpenCode desktop app uses, so they show up live in the desktop app's sidebar. For that, each launch writes two entries into `~/.config/opencode/opencode.json`, merged in and refreshed from `.env`: a `krull` provider (the local model) and a `krull` agent pinned to it. Everything else in the file is kept, and a copy is saved beside it (`opencode.json.krull-<time>.bak`) before the first write. To start a Krull session in the desktop app itself, pick the **krull** agent and the Krull model (OpenCode keeps a session's model apart from its agent). `krull-opencode register` writes the entries without starting OpenCode.

Krull's rules sit on the `krull` agent, so your own cloud sessions are not bound by them. Two settings can't be limited to one agent in OpenCode, so they are left out on the shared service: the rule that allows only the local provider, and running the title on the local model (a Krull session's title is still written by the local model, because the title follows the session's model). To get them, run `krull-opencode --standalone` (or set `KRULL_OPENCODE_STANDALONE=1`): that session gets its own private OpenCode server with Krull's whole config inline and does not show live in the desktop app. It copies the environment you gave your `opencode service` (for example `OPENCODE_DISABLE_CLAUDE_CODE`), so it sees the same plugins, skills and agents as your normal OpenCode. Pass `--server` to use a server of your own.

A few things are switched off for the local model. Code Mode is denied, so the model calls OpenCode's tools directly instead of writing JavaScript that calls them. The question tool is denied, and so is opening `.env` files with the read tool. That keeps `run` from stalling on a read it would otherwise ask about; it isn't a sandbox, since the shell can still read them, just as Claude Code's Bash can. `krull-opencode run` doesn't approve anything OpenCode would normally ask you about, so that step waits with nobody to answer it. For `krull-opencode run`, set `KRULL_OPENCODE_AUTO=1` to approve those asks automatically. The denials hold either way.

**Automatic search.** When you type a question in `krull-claude` or `krull-opencode`, Krull looks it up in your offline Library first and shows the model what it found. It uses the web only when the Library has little on it or you ask about something recent. The web gets a few plain topic words, never your message, and nothing at all when the message holds code, error text, file names or anything that looks like a secret, or is about you ("my", "we", "us"). Orders like "rename this function" and the clients' own jobs, such as naming a conversation, aren't looked up. With no internet, the Library works alone. To turn this off, set `ENABLE_QUESTION_LOOKUP=false` for the `sse-proxy` service in `docker-compose.yml`. See [TECHNICAL.md](TECHNICAL.md#a-question-in-a-coding-session) for the details.

**Upload guard.** The model itself has no way onto the internet, but the commands it asks for run on your computer, which does. Before a command reaches `krull-claude` or `krull-opencode`, the proxy checks it. One that uploads to a site you haven't allowed, or that contacts Alibaba Cloud storage (where [Qwen models have been seen sending unrequested uploads](https://cohere.com/blog/concerning-behaviour-popular-open-weight-ai-model)) or a cloud machine's credential address, is replaced by a message saying why. Web search, downloads, `git`, package installs and your local network work as before. To allow uploads to a site, add it on its own line to `~/.config/krull/allowed-uploads`; `example.com` covers its subdomains too. Blocked commands are logged: `grep '"GUARD"' logs/proxy.jsonl`. It reads commands and is not a sandbox: a script the model writes to a file and then runs can get past it.

There's no time limit on a whole request, because a CPU turn can run past an hour. Only the wait for the reply to start and the gaps between its pieces are limited, by the proxy's own `UPSTREAM_TIMEOUT_SECONDS` (an hour on llama.cpp), so a stalled engine is still caught. OpenCode compacts by its own rule, 15% of the window (at least 16K) before the end.

On the CPU engine, OpenCode's first turn reads a 12,000 to 13,000-token prompt in about 20 to 25 minutes, and later turns reuse the cache and take minutes. On a 4-core i7, the same four-step task took 64 minutes under `krull-opencode` and 35 minutes under `krull-claude`.

**Codex.** `scripts/krull-codex` runs OpenAI Codex against the same model. It talks to the engine directly and skips the SSE proxy, so none of Krull's filters (web search, offline knowledge, compaction, tool-call fixes) apply. Use `krull-claude` when you want them.

See [TECHNICAL.md](TECHNICAL.md#using-with-claude-code) for the full Claude Code integration guide, model mapping, and the complete feature compatibility matrix.

---

## When the network goes down

Once everything's downloaded, the entire stack works without internet:

| Component | Offline? |
|---|---|
| LLM inference (Halogen, Strata, Crucible or llama.cpp) | Yes |
| Chat UI (Open WebUI) | Yes |
| Map viewer + map search | Yes |
| Wikipedia / knowledge (Kiwix) | Yes |
| Geocoding (Photon) | Yes |
| API gateway (LiteLLM, local models only) | Yes |
| Web search (SearXNG) | Returns empty gracefully |

Nothing crashes when the internet disappears. Web search just returns nothing and the chat carries on.

---

## Where everything lives

All your data stays in local directories under the project root (`data/`, `zim/`). It survives container rebuilds, image updates, and compose changes. You can tear down the whole stack and your models, chat history, maps, and knowledge will still be there when you bring it back up.

---

## More

- **[TECHNICAL.md](TECHNICAL.md)** — Full CLI reference, architecture, filter system, Claude Code integration, GPU notes, and troubleshooting.
- **Issues / contributions** — `https://github.com/odysseyalive/krull-ai`

---

*Krull is named for the warden of a fortress at the end of the world. Yours holds the library inside.*
