# Assistant

## What this is

Assistant is a desktop app that gives you a personal AI helper that lives on your own computer. It has a chat window, a real terminal it can type into, tools that let it see your screen and move your mouse, long-term memory, multi-agent collaboration, a shared task checklist, reusable skills, and a way to connect to other AI tools and apps.

By default it runs on a **local AI model** — one that runs on your own machine (for example through [LM Studio](https://lmstudio.ai) or [Ollama](https://ollama.com)) — so your conversations and files don't have to leave your computer. You can also point it at cloud models (OpenAI, xAI) if you prefer.

Everything is in one window made of **dockable panels** — little windows you can drag around, float, or snap to the edges of the app.

## Quick start

### What you need

- **Linux with a Wayland session** (KDE Plasma, GNOME, or a wlroots-based desktop). Mouse control needs Wayland.
- **Node.js 20+** and npm.
- A few system tools for screenshots and mouse control:
  - `grim` (screenshots on wlroots; on GNOME/KDE the system's screenshot portal is used instead)
  - `ydotool` + `ydotoold` (mouse/keyboard control)
  - `python3` + `python3-gi` (the screenshot helper on GNOME/KDE)
  - On Arch: `sudo pacman -S grim ydotool python-gobject`
- **A local AI model** running on an OpenAI-compatible server (LM Studio, Ollama, llama.cpp, vLLM, …) — or a cloud API key.
- Access to `/dev/uinput` for mouse control. The setup script below makes this permanent.

### Install and run

```bash
npm install
npm run build
```

Then either:

```bash
./start.sh        # checks that LM Studio is running, builds, and launches
# or
npm run dev       # builds and launches (same thing, without the LM Studio check)
```

> **`ELECTRON_RUN_AS_NODE` gotcha:** if your shell has `ELECTRON_RUN_AS_NODE=1` set, Electron silently runs as plain Node and the app won't start properly. `npm run dev` / `npm run start` / `start.sh` handle this for you. If you launch `electron` by hand, prefix with `env -u ELECTRON_RUN_AS_NODE`.
>
> **node-pty build note:** `node-pty` compiles a native module. If the global `node-gyp` is broken, build it with a local one:
> `npm i --no-save node-gyp@10 && (cd node_modules/node-pty && node ../../node_modules/node-gyp/bin/node-gyp.js rebuild)`.

### Point it at your model

Edit `config.json` in the project root. At minimum, set the `llm` section to match your model server (see [Configuration](#configuration) for all the options):

```json
{
  "llm": {
    "provider": "lmstudio",
    "baseUrl": "http://localhost:1234/v1",
    "model": "qwen3.8-27b"
  }
}
```

Restart the app after changing `config.json` (most settings are read at startup; a few, like speech and thinking display, can be changed live in the Settings window).

### (Recommended) Run the Wayland setup script

It installs any missing packages, makes `/dev/uinput` access permanent, and verifies everything:

```bash
bash scripts/setup-wayland.sh              # dry run: print the plan, change nothing
bash scripts/setup-wayland.sh --install    # execute (prompts for sudo; log out/in afterwards)
```

On first launch the app also opens a **Setup** view that checks the same things and offers one-click fixes (they run in a new terminal tab). Closing it writes a marker so it never nags again; reopen it any time with the **⚙** button in the terminal's tab bar.

## Features

### Chat

The main conversation window. Messages are rendered as **Markdown** (headings, lists, code blocks, links), and each message shows a small timestamp plus how long it took the model to start answering (a small `⏱ 1.2s to first token` note).

While the assistant is typing, the chat follows along automatically. If you scroll up to read earlier messages, it stops following and a **↓** button appears so you can jump back to the bottom.

Multiple chats can be open at once — each gets its own dockable panel tab. The chat list panel lets you browse, rename, and switch between conversations.

### Activity indicator and "what if I send while it's busy?"

While the assistant is working, a status bar appears above the input box with a pulsing dot and "Working…". If you type and send a new message while it's still busy, you get a choice:

- **Interrupt** — stop the current task right now and start your new message. You can choose to **preserve** the half-finished answer (it stays in the conversation as context) or **discard** it.
- **Queue** — put your message in a waiting line. It runs automatically as soon as the current task (and anything ahead of it) finishes. A "N queued" button shows the line, and you can cancel queued messages with ✕.
- **Wait** — throw this message away and let the current task finish.

While a task is running there's also a **📌 guidance** line: type a short note there and it gets handed to the assistant at its next step, so you can steer a running task ("stop, use the other file") without restarting it.

### Terminal

A real terminal, in tabs. Each tab is a persistent shell session — the working directory, environment variables, and shell state carry over between commands, and the session keeps running even when you switch tabs or move the panel.

The AI can run commands in this terminal too (it asks your approval first — see [Safety](#safety)). You can watch it work live, and you can use the same tabs yourself. The **+** button opens a new tab.

### Dockable windows

Every part of the app is a panel you can arrange however you like:

- **Drag a panel's tab** to move it to another edge (top, bottom, left, right, center) or drop it on empty space to make it a **floating window**.
- **Floating windows** can be dragged by their title bar and resized from any edge or corner. The **⊡** button docks a floating panel back in; the **⧉** button floats a docked one.
- **Drag the divider** between two docked regions to resize them.
- Multiple panels can share a region as **tabs**.
- Your layout is **remembered** between launches. The **Reset layout** button in the title bar puts everything back to the defaults.

The panels: **⌨ Terminal**, **💬 Chat**, **📦 Context**, **🧠 Thinking**, **🧠 Memory**, **🔌 MCP**, **📋 Tasks**, **⏱ Timers**, **🤖 Agents**.

### Attachments (📎)

Click the **📎** button next to the input box to attach files to your next message:

- **Images** (PNG, JPG, GIF, WebP, BMP) — up to 10 MB. The model can see them.
- **PDFs** — up to 25 MB. The text is extracted and the first 10 pages are rendered as images so the model can read both. **Requires `poppler-utils`** (`sudo apt install poppler-utils`); without it you'll get a clear error telling you to install it.
- **Text and code files** (`.txt`, `.md`, `.json`, `.py`, `.ts`, …) — up to 2 MB, truncated at 20,000 characters.

Attached files appear as chips above the input box (images with a thumbnail). Remove one with its ✕ before sending.

### Inline image previews

Screenshots the assistant takes and images you attach show up in the chat as small thumbnails. Click any thumbnail to view it **full size** (click again or press Esc to close).

### Context window management

Every AI model has a limited "context window" — the amount of conversation it can hold in its head at once. The assistant keeps track of how full yours is:

- A slim **📦 meter** above the input box shows used vs. total tokens, colored green → yellow → red as it fills.
- The **📦 Context panel** shows a bigger meter, a list of everything currently in the context (your attachments, screenshots, …) with a ✕ to remove any item, and the image auto-limit settings.

When the window gets close to full (80% by default), the assistant makes room automatically, using the strategy set in `config.json`:

- **evict-images** — drop the oldest images (screenshots, attached pictures) first, keeping the most recent ones.
- **summarize** — ask the model to condense the oldest part of the conversation into a short summary.
- **truncate** — drop the oldest messages.
- **cascade** (the default) — try evict-images, then summarize, then truncate, in that order.

There's also an optional **image auto-limit**: cap the number of images (or their total size) kept in context at all times, so a long session with many screenshots doesn't eat the whole window.

The assistant also maintains a **shared context-budget ledger** across all active chats: when the combined projected usage of parallel chats exceeds a threshold, it condenses or queues the least-recently-active one to stay within the model's total context pool.

### Thinking display

Some models (like Qwen3) "think" before they answer — they produce a stream of reasoning before the final reply. By default this shows as a **collapsed "🧠 Thinking…" bubble** above the assistant's answer, which you can expand to read. In **Settings** (the ⚙ button in the title bar) you can switch it to a **separate Thinking panel** that streams the reasoning live in its own dockable window.

### Memory

The assistant has long-term memory: it can recall relevant facts before starting a task and save new durable facts as it goes. Memory is stored by a built-in **memory server** (a small program that keeps a knowledge graph of "things" and "relations" between them).

- The **🧠 Memory panel** shows the whole memory as an editable graph: nodes are things the assistant remembers, lines are the relationships between them. Click a node to **edit or delete** what it remembers; **Refresh** re-reads it.
- When the assistant uses memory during a task, a small **🧠 memory** chip flashes in the chat's status bar so you know it's consulting (or updating) its memory.

### Character cards and profiles (🎭)

A **character card** is a small JSON file that gives the assistant a name, personality, and way of talking — the same format used by the SillyTavern community. The assistant supports **multiple named characters** that you can switch between at runtime:

- The **character tools** let the AI (and you) add, remove, and set the main character for a chat.
- Each character can carry its own personality block injected into the system prompt.
- Set **profile pictures** for you and for the assistant, which appear as small avatars next to the chat bubbles.
- A sample card is included at [`character-card.example.json`](character-card.example.json).

Without a card, the assistant runs with a neutral default personality.

### Multi-agent system (🤖)

The assistant can **spawn subagents** — independent AI instances that work on focused subtasks in parallel. This is a fully implemented system, not a proposal:

- **Agent pool** — a configurable pool of named subagents (seeded with "researcher" and "coder" by default), each with their own persona, sampling preset, and filtered toolset. Subagents get safe tools only (no terminal, mouse, or screenshot by default).
- **Spawned chats** — each subagent runs in its own chat panel, sharing the main chat's task list. The main agent delegates via `agent_spawn`; subagents report back with `agent_end`.
- **Turn protocol** — in a spawned chat, the user, main agent, and subagent take turns. The user's message routes to the subagent unless they name the main agent. Agents pass the floor with `[PASS]`; when all pass, control returns to the user.
- **Ping-pong guard** — a configurable cap (default 5) on consecutive agent-to-agent exchanges without user input or task progress, preventing infinite loops.
- **Failure handling** — if a subagent stalls, errors, or exhausts its budget, the task is marked `blocked`, a partial report is injected into the main chat, and the spawned chat closes cleanly. Nothing hangs.
- **Per-agent settings** — each agent can use a different model and sampling parameters (via sampling presets), making it cheap to run grunt work on a small local model while keeping the main agent on a bigger one.
- **The Agents panel** shows the pool, active spawns, and their status.

Configure spawn limits in `config.json` under `multiAgent`: `maxActiveSpawnedChats` (default 3), `depthLimit` (default 1 — no nested spawns), `pingPongCap` (default 5), `subagentMaxSteps` (default 15).

### Task system (📋)

A **shared hierarchical checklist** that both the main agent and subagents work from:

- **Flat storage, hierarchical display** — tasks are stored as a flat array (sibling order = array order), but displayed with computed hierarchical numbers (1, 1.1, 1.2, …). Renumbering on delete/move is automatic.
- **Nesting** — up to 3 levels deep. Parent tasks auto-derive their status: a parent is `done` only when all its children are `done`.
- **Statuses** — `pending` `[ ]`, `in_progress` `[~]`, `done` `[x]`, `blocked` `[!]`.
- **Tools** — `task_add`, `task_done`, `task_undone`, `task_edit`, `task_move`, `task_del`, `task_list`, `task_summary`, `task_clear`.
- **Context re-injection** — after a chat rotation, the compact task summary is re-injected at the top of context so the agent never loses track.
- The **Tasks panel** shows the live checklist for the current project.

### Skills

**Skills** are named, reusable markdown procedures the agent can load into context and follow — not executable code, but structured instructions:

- **`list_skills`** — see available skills (name + description from front-matter).
- **`load_skill`** — pull a skill's full instructions into the current context.
- **`create_skill`**, **`modify_skill`**, **`delete_skill`** — the agent (or you) can author and manage skills.
- Skills are stored as individual `.md` files with YAML-ish front-matter (`name`, `description`) and a markdown body.
- Gated by `skills.enabled` in config (default: on).

### Timers (⏱)

The assistant can set **named timers** that fire notifications:

- **`timer_set`** — create a timer with a name and duration.
- **`timer_list`** — see all active timers.
- **`timer_cancel`** — cancel one.
- The **Timers panel** shows countdowns and lets you cancel from the UI.

### Precision aiming (🎯)

When the assistant needs to click a specific spot on screen, it uses a precision aiming pipeline:

- **`screenshot`** — capture the full screen (or a region via `screenshot_region`).
- **`zoom_region`** — crop and enlarge a region for detail.
- **`resolve_cell`** — given coordinates, identify what UI element is there.
- **`mouse`** — move and click at precise coordinates.

Each chat has its own aim state (frame stack + capture cache), so concurrent chats never interfere.

### MCP (🔌)

**MCP** (Model Context Protocol) is a standard way for AI apps to share tools with each other. The assistant plays both roles:

- **It is a client** — it can connect to external MCP servers you configure (for example a filesystem server or a fetch server), and their tools become available to the AI. The default setup includes the memory server described above.
- **It is a server** — it exposes its own tools (terminal, screenshot, mouse, time, memory, tasks, agents, skills, and more) to other apps on your machine, over a local endpoint: `http://127.0.0.1:8790/mcp`. It only listens on `127.0.0.1` (your own machine, never the network) and requires a **bearer token** — a secret password sent with every request.

The **🔌 MCP panel** shows every server (internal + external) with a status dot (green = connected, red = error, gray = not started), the transport, and the list of tools each one offers.

**Connecting an external client (e.g. Zoo):** set a stable token in `config.json` (`mcpHost.token`) so it doesn't change on every restart, then register the assistant in the other app's MCP settings. For Zoo (the VS Code extension):

```json
{
  "mcpServers": {
    "assistant": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:8790/mcp",
      "headers": { "Authorization": "Bearer <your mcpHost.token>" }
    }
  }
}
```

Even when an external app drives the assistant's tools, the safety rules still apply: anything risky (running commands, moving the mouse) still needs **you** to click Allow in the assistant's window.

### Speech (🎤 and 🔊)

Two optional, local-first speech features (both off by default):

- **🎤 Dictation** — click the mic, speak, and your words are transcribed into the input box. Uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp) running on your machine.
- **🔊 Text-to-speech** — click the speaker to turn on spoken replies (or let it auto-read every reply). Uses [piper](https://github.com/rhasspy/piper) running on your machine.

**Setup:** run the one-time installer, which builds whisper.cpp and installs piper plus their voice models:

```bash
bash scripts/setup-speech.sh
```

Then open **Settings** (⚙ in the title bar) → **Speech**, set each provider to **local**, and check the status lines — they turn green (✓ ready) once the binary and model are found. If a binary isn't on your PATH, paste its full path into the field; the status line tells you exactly what's missing.

**Optional cloud mode:** both features can also use OpenAI (`whisper-1` for dictation, `tts-1` for speech) instead of the local engines — just pick `openai` in the dropdown and enter your API key. This sends your audio/text to OpenAI's servers.

### Multiple AI providers

The assistant works with any OpenAI-compatible model server. Set `llm.provider` in `config.json` to pick a preset (which fills in a sensible default address), or use `custom` for anything else:

| Provider | What it is | Default address |
|---|---|---|
| `lmstudio` | LM Studio's local server | `http://localhost:1234/v1` |
| `ollama` | Ollama | `http://localhost:11434/v1` |
| `llamacpp` | llama.cpp's server | `http://localhost:8080/v1` |
| `vllm` | vLLM | `http://localhost:8000/v1` |
| `openai` | OpenAI (cloud, needs API key) | `https://api.openai.com/v1` |
| `xai` | xAI / Grok (cloud, needs API key) | `https://api.x.ai/v1` |
| `custom` | Any other OpenAI-compatible endpoint | (you set it) |

Local providers don't need a real API key (a placeholder is used); cloud ones do. The assistant also figures out your model's **context window size** automatically — from an explicit `llm.contextWindow` setting if you have one, otherwise by asking the local server, otherwise from a built-in table of known models, otherwise a safe default. Per-model limits learned at runtime are cached in `config.json` under `context.modelLimits`.

### Safety

- **Approval gate** — the tools that change your computer (`terminal` and `mouse`) are gated. Before each one runs, the assistant pauses and shows a banner asking you to **Allow**, **Deny**, **Auto-approve**, or **Always/Never** (persistent rules). If you don't answer within the countdown (default 120 seconds), the request is **deferred** to a pending queue (survives restarts) rather than auto-denied. Everything else (screenshots, time, memory, tasks) is read-only or low-risk and runs without asking.
- **Deferred approvals** — unanswered requests are saved to `pending-approvals.json` and can be answered later from the UI. Each chat has a cap (default 10) on pending requests; expired requests (default 24 hours) are reported as denials.
- **Autonomous mode** — optionally, routine tools can be auto-approved so the agent chains actions without prompting; genuinely dangerous tools still prompt. Configured via `agent.autonomousMode` and `agent.autonomousToolKinds`.
- **Emergency stop** — a global hotkey (default **Ctrl+Shift+Escape**, configurable) halts the assistant no matter what it's doing, even if the window is frozen: it stops the current task, kills any in-flight commands, and denies all pending approvals. The red **Stop** button in the chat does the same thing. A big red banner confirms the stop.
- **Local-only MCP server** — the assistant's MCP endpoint is bound to `127.0.0.1` only and requires the bearer token, so other apps on your machine can't drive it without the key — and even with the key, gated tools still need your approval.

## Configuration

All settings live in `config.json` in the project root. Every field is optional — anything you leave out falls back to a sensible default. The file is read at startup (restart after changes), except for the UI/speech settings, which can be changed live in the app. A sanitized example is in [`config.example.json`](config.example.json).

| Key | What it controls |
|---|---|
| `llm` | Which AI model to use: `provider`, `baseUrl`, `apiKey`, `model`, and optionally `contextWindow`, `temperature`, `topP`, `maxTokens`, `presencePenalty`, `frequencyPenalty`. |
| `agent` | Guard rails for the agent loop: `maxSteps` (max LLM round-trips per task), `toolTimeoutMs` (per-tool cutoff), `approvalWaitSeconds` (countdown before defer/deny), `approvalOnTimeout` (`defer` or `deny`), `pendingExpiryHours`, `maxPendingApprovals`, `autonomousMode`, `autonomousToolKinds`. |
| `multiAgent` | Multi-agent settings: `maxActiveSpawnedChats` (default 3), `depthLimit` (default 1), `pingPongCap` (default 5), `subagentMaxSteps` (default 15). |
| `context` | Context-window management: `strategy` (`evict-images` / `summarize` / `truncate` / `cascade`), `warnThreshold`, `summarizeKeepRecent`, `imageEvictKeepRecent`, `imageLimit`, and the shared budget ledger (`poolTokens`, `condenseThreshold`, `reservedOutputTokens`). |
| `ui` | Appearance: `thinkingDisplay` (`bubble` or `window`), `avatarUser` / `avatarAssistant` profile pictures, `contextMeterPosition`. |
| `speech` | Dictation and text-to-speech: `stt.provider` (`off` / `local` / `openai`), `tts.provider`, binary/model paths, `tts.autoRead`, and `openaiApiKey` for cloud mode. |
| `mcp` | External MCP servers to connect to (`servers` list of name/command/args/env) and which one provides memory (`memoryServer`). |
| `mcpHost` | The assistant's own MCP server: `enabled`, `port` (127.0.0.1 only), and `token` (a stable bearer token for external clients). |
| `emergency` | The emergency-stop hotkey (`hotkey`). |
| `chats` | Chat entry behavior: `openMode` (`most-recent` / `always-new` / `specific`), `defaultChatId`. |
| `skills` | Skill system: `enabled` (default true). |
| `characterCardPath` | Path to the character card JSON file (see the 🎭 panel). |

The defaults are defined in [`electron/main/config.ts`](electron/main/config.ts).

## Tool reference

The assistant exposes these tools to the AI (all available via the internal MCP host as well):

| Category | Tools |
|---|---|
| **Computer** | `terminal`, `mouse`, `screenshot`, `screenshot_region`, `zoom_region`, `resolve_cell` |
| **Time** | `get_time` |
| **Context** | `list_context`, `unload_attachment`, `reload_attachment`, `file_read` |
| **Chat** | `list_chats`, `read_chat`, `start_new_chat`, `summarize_chat` |
| **Tasks** | `task_add`, `task_done`, `task_undone`, `task_edit`, `task_move`, `task_del`, `task_list`, `task_summary`, `task_clear` |
| **Agents** | `agent_spawn`, `agent_end`, `agent_status`, `agent_list`, `agent_create` |
| **Skills** | `list_skills`, `load_skill`, `create_skill`, `modify_skill`, `delete_skill` |
| **Timers** | `timer_set`, `timer_list`, `timer_cancel` |
| **Characters** | `character_add`, `character_remove`, `character_set_main` |
| **System** | `setup`, `self_docs` |

Subagents get a filtered subset by default (no `terminal`, `mouse`, or `screenshot`) — configured in `electron/main/agents.ts`.

## Architecture

- **Electron** desktop app (main process in TypeScript, renderer in vanilla JS).
- **Dockable panel system** — custom panel manager with drag/float/dock/resize.
- **Agent loop** — tool-calling loop with per-step budget, stop flags, and streaming.
- **Multi-agent runtime** — turn-protocol manager for spawned chats with ping-pong guards and failure paths.
- **MCP host + client** — the app is both an MCP server (exposing its tools) and a client (consuming external servers).
- **Shared context ledger** — process-lifetime singleton that tracks total context budget across parallel chats.
- **Persistent storage** — JSON files for chats, tasks, agents, skills, characters, command rules, and pending approvals.
- **PTY integration** — real terminal sessions via `node-pty`.
- **Wayland-native** — screenshots via portal/grim, mouse via `ydotool`/uinput.

## License

MIT
