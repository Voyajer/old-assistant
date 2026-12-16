# Implementation Plan — dothis.txt (Items 1–24)

A concrete, dependency-ordered implementation plan for every item in
[`dothis.txt`](../dothis.txt). Each item gets a root-cause diagnosis (where
applicable), the exact files to create/modify, the key data structures, IPC
channel names, and migration concerns. Shared abstractions that must be built
**once** and reused are called out explicitly. The plan is written so a
code-mode subtask can execute a single phase without re-reading the whole
codebase.

> **Scope note.** This plan covers items 1–24 (including 13.1 and 13.2, which
> are sub-parts of item 13). It is designed with the future multi-agent
> system in mind (see [`plans/subagent-design.md`](subagent-design.md) and
> [`plans/assistant-architecture.md`](assistant-architecture.md)); every
> relevant item notes its multi-agent alignment point.

---

## 1. Executive summary

The codebase is a single-agent Electron app: a main-process agent loop
([`electron/main/agent.ts`](../electron/main/agent.ts)) drives an
OpenAI-compatible LLM, a unified tool registry
([`electron/main/registry.ts`](../electron/main/registry.ts)), an approval
gate (a `pendingApprovals` Map in
[`electron/main/index.ts`](../electron/main/index.ts)), and a vanilla-JS
docking manager ([`electron/renderer/docking.js`](../electron/renderer/docking.js))
with a fixed 5-region layout.

The 24 items cluster into **six themes**:

| Theme | Items | Core need |
|---|---|---|
| **A. Shared foundations** | 8, 9, 13.2, 14, 15, 19, 23 | A generic **permission system**, a real **settings window**, a **storage layout**, and a **native menu** — built once, reused everywhere |
| **B. UI bug fixes** | 2, 4, 5, 17, 21 | Panel rendering, autoscroll, thinking-bubble shrink, context-meter reposition, tool-call visibility |
| **C. Docking engine** | 1, 22 | Rewrite the layout engine for arbitrary rows/columns; add a Window menu to show/hide panels |
| **D. Attachments & context** | 3, 10, 11, 18, 19 | Copy files to app storage, show thumbnails in chat, paste-to-attach, context thumbnails, model-driven unload/reload |
| **E. Chat persistence** | 13, 13.1, 13.2 | Persist chats across runs, agent-generated titles, model access to other chats (gated) |
| **F. Agent capabilities** | 6, 7, 12, 14, 15, 16, 20, 23, 24 | In-process mouse input, remove guidance, setup wizard, skills, new-chat tool, full LLM config, autonomous mode, status labels |

**The single most important decision:** the current approval gate
(`pendingApprovals` + `requestApproval` in `index.ts`) is the seed of a
**generic permission system**. Items 8, 13.2, 14, 15, 19, and 23 all need
"ask the user allow/deny/always" for *different kinds of actions* (tool calls,
chat access, skill writes, new-chat, attachment unload). Rather than bolt on
six separate mechanisms, we generalize the existing gate into one
`PermissionGate` abstraction (Phase 0) and route every item through it. This
is also exactly what the subagent design needs (per-tier permission policies,
labeled approval banners).

---

## 2. Current architecture (orientation)

- **Main process** (`electron/main/`): `index.ts` wires everything and owns the
  approval gate; `agent.ts` is the loop; `llm.ts`/`providers.ts` are the LLM
  client + provider resolution; `attachments.ts` owns the attachment store +
  `contextItems`; `context-manager.ts` is the overflow strategy engine;
  `display.ts` is the Wayland backend (ydotool); `personality.ts` is the
  character card; `setup.ts` is the pure setup checker; `mcp-client.ts` /
  `mcp-host.ts` / `memory-graph.ts` are MCP; `pty.ts` is the terminal;
  `config.ts` is `config.json` load/save/deepMerge.
- **Shared** (`electron/shared/types.ts`): the `UIEvent` union, `Tool`,
  `ToolContext`, `ChatMessage`, `ContentPart`, `ContextItem`,
  `AttachmentInfo`, `SetupReport`, etc.
- **Renderer** (`electron/renderer/`): `docking.js` (layout manager, fixed
  5 regions), `renderer.js` (all panel builders + chat UI + event handling),
  `index.html` (static chrome + overlays), `styles.css`.
- **Preload** (`electron/main/preload.ts`): the `window.assistant` bridge —
  every IPC channel is exposed here.

Key existing mechanisms the plan reuses:

- **Approval gate** — `pendingApprovals: Map<string, (d: ApprovalDecision) =>
  void>`; the loop suspends on `requestApproval(call)`; timeout → `deny`;
  `denyPendingApprovals()` resolves all as deny (used by emergency stop and
  `interruptAndRun`). Shared by the agent loop **and** the MCP host.
- **Loop-boundary injection** — `pendingGuidance` in `agent.ts` is injected at
  the top of each loop iteration (before the next LLM call). This is the exact
  hook the subagent design reuses for its mailbox. Item 7 removes *guidance*
  but we **keep the injection point** and generalize it into an inbox.
- **Context items** — `contextItems: ContextItem[]` + the agent's
  `contextItemParts: Map<id, {msg, partIndices}>` let the context panel's ✕
  replace parts with placeholders. Item 19 (model-driven unload/reload) builds
  directly on this.
- **Config** — `config.json` with `deepMerge`-based `config:set`. The settings
  window (item 9) is a UI over this.

---

## 3. Shared abstractions to build ONCE (Phase 0)

These are the foundations. Build them first; every later phase consumes them.

### 3.1 Generic permission system (`electron/main/permissions.ts` — new)

**Why:** Items 8, 13.2, 14, 15, 19, 23 all need "ask the user
allow/deny/always." Today only *tool calls* are gated, via the ad-hoc
`pendingApprovals` Map in `index.ts`. We generalize it.

**Data structures** (in `electron/shared/types.ts`):

```ts
// A permission request of any kind. `kind` distinguishes the action type so
// the UI can render the right prompt and the policy can be per-kind.
export type PermissionKind =
  | 'tool'            // a gated tool call (existing behavior)
  | 'chat-access'     // item 13.2: model wants to read another chat
  | 'skill-write'     // item 14: model wants to create/modify a skill
  | 'new-chat'        // item 15: model wants to start a fresh chat
  | 'attachment'      // item 19: model wants to unload/reload an attachment
  | 'autonomous';     // item 23: model wants to continue autonomously

export interface PermissionRequest {
  id: string;                 // unique; used to resolve
  kind: PermissionKind;
  // For kind === 'tool': the ToolCall. For others: a human-readable summary.
  call?: ToolCall;
  summary: string;            // e.g. "Read chat 'Fix the login bug'"
  detail?: string;            // optional longer text (e.g. skill body)
  // The agent that is asking (for multi-agent labeling; 'main' today).
  agentId: string;
}

export interface PermissionDecision {
  decision: 'allow' | 'deny' | 'always';  // 'always' = remember for this key
  // For 'always', the key to remember (tool name+arg-key, chat id, skill id…).
  rememberKey?: string;
}
```

**`PermissionGate` class** (new file `electron/main/permissions.ts`):

```ts
export class PermissionGate {
  private pending = new Map<string, (d: PermissionDecision) => void>();
  private remembered = new Map<string, 'allow' | 'deny'>(); // persisted allowlist

  // Returns true if already remembered (so the caller skips the prompt).
  isRemembered(key: string): boolean;
  remember(key: string, decision: 'allow' | 'deny'): void;

  // Suspend until the user decides. `timeoutMs` → deny (existing behavior).
  request(req: PermissionRequest, timeoutMs: number): Promise<PermissionDecision>;

  // Resolve a specific pending request (called from the IPC reply).
  respond(id: string, decision: PermissionDecision): void;

  // Resolve ALL pending as deny (emergency stop / interrupt). Existing behavior.
  denyAll(): number;

  // The current pending list (so the UI can show multiple / persist across queue).
  listPending(): PermissionRequest[];
}
```

**Migration:** Replace the `pendingApprovals` Map + `requestApproval` /
`denyPendingApprovals` in `index.ts` with a single `PermissionGate` instance.
The agent's `AgentDeps.requestApproval` becomes a thin adapter that builds a
`PermissionRequest { kind: 'tool', call }` and calls `gate.request(...)`. The
MCP host's approval path uses the same gate. The `approval:respond` IPC handler
calls `gate.respond(id, decision)`. **Behavior is unchanged for tool calls** —
this is a pure refactor that unlocks the other kinds.

**Multi-agent alignment:** The subagent design's "per-tier tool policy" and
"labeled approval banner" map directly onto `PermissionRequest.agentId` and
`PermissionKind`. Tier ≥ 2 agents simply get a `PermissionGate` whose
`isRemembered`/policy filters out gated tools, or route through the same gate
with `agentId` set so the banner is labeled.

**Persistence of the allowlist:** `remembered` is persisted to
`~/.config/assistant/permissions.json` (new) so "always" survives restarts.

### 3.2 Storage layout (`electron/main/storage.ts` — new)

**Why:** Items 3, 13, 14, 19 need app-specific, durable storage that survives
the source files being deleted. Today attachments are read from source paths
and nothing is persisted.

Define one module that owns all app data directories under
`app.getPath('userData')` (i.e. `~/.config/assistant/`):

```
~/.config/assistant/
  config.json                 (existing, but see 3.3 — move out of cwd)
  permissions.json            (3.1 allowlist)
  chats/                      (item 13)
    <chatId>.json             (one file per chat: metadata + messages)
  skills/                     (item 14)
    <skillName>.md            (skill definitions)
  characters/                 (item 3 + subagent design)
    <cardName>.json           (chara_card_v2 cards)
    <cardName>/assets/        (item 3: copied character attachments)
  attachments/                (items 3, 10, 11, 18, 19)
    <attachmentId>/
      original.<ext>          (the copied source file)
      meta.json               (kind, name, size, previewUrl, addedAt, source)
      pages/                  (PDF rendered pages, if any)
  speech-models/              (existing whisper/piper models)
```

```ts
export const Storage = {
  root: string;               // app.getPath('userData')
  chatsDir: string;
  skillsDir: string;
  charactersDir: string;
  attachmentsDir: string;
  ensureDirs(): void;         // mkdir -p all of the above at startup
  attachmentDir(id: string): string;
  chatPath(id: string): string;
  skillPath(name: string): string;
  characterPath(name: string): string;
};
```

**Migration concern — `config.json` location:** Today `CONFIG_PATH =
path.join(process.cwd(), 'config.json')` (in `config.ts`). This is fragile
(breaks if the app is launched from a different cwd). Move it to
`Storage.root/config.json` and add a one-time migration: if
`process.cwd()/config.json` exists and `Storage.root/config.json` does not,
copy it. This is a prerequisite for the settings window to be reliable.

### 3.3 Settings data layer (extend `electron/main/config.ts`)

**Why:** Items 9, 16, 20, 23 need every file-based setting to be readable and
writable at runtime. The `config:get` / `config:set` IPC already exists; we
extend the `AppConfig` schema with the new sections and keep `deepMerge`.

New/changed `AppConfig` sections (all optional for backward compat, with
defaults in `DEFAULTS`):

```ts
llm: {
  // existing: provider, baseUrl, apiKey, model, contextWindow
  temperature?: number;          // item 16 (default 0.7)
  presencePenalty?: number;      // item 16 (default 0)
  frequencyPenalty?: number;     // item 16 (default 0)
  maxTokens?: number;            // item 16 (default undefined = model max)
  topP?: number;                 // item 16 (default 1)
};
agent: {
  // existing: maxSteps, toolTimeoutMs, approvalTimeoutMs
  autonomousMode?: boolean;      // item 23 (default false)
  autonomousToolKinds?: string[];// item 23: tool names auto-approved in autonomous mode
};
chats: {
  // item 13
  openMode: 'most-recent' | 'always-new' | 'specific';  // default 'most-recent'
  defaultChatId?: string;        // used when openMode === 'specific'
};
skills: {
  // item 14
  enabled: boolean;              // default true
};
ui: {
  // existing: thinkingDisplay, avatarUser, avatarAssistant
  contextMeterPosition?: 'top-left' | 'bottom';  // item 17 (default 'top-left')
};
```

The settings window (item 9) is a form over this schema. `config:set` already
deep-merges and persists; no new IPC is needed for the data layer — only the
UI (Phase 2).

### 3.4 Native Electron menu (`electron/main/menu.ts` — new)

**Why:** Items 9 and 22 both need a native application menu (the "Edit
dropdown" and the "Window dropdown"). Today there is **no** native menu — the
window uses a custom title bar. We add one.

```ts
export function buildAppMenu(opts: {
  onOpenSettings: () => void;          // item 9
  onTogglePanel: (panelId: string) => void;  // item 22
  panelIds: string[];                  // ['terminal','chat','context',...]
}): void;  // calls Menu.setApplicationMenu(...)
```

Menus:
- **File** → New Chat (item 15/13), Open Chat…, Settings… (item 9), Quit
- **Edit** → Undo/Redo/Cut/Copy/Paste/Select All (standard roles) + **Settings…** (item 9 explicitly says "Edit dropdown menu")
- **View** → Toggle each panel (item 22), Reset Layout, Toggle DevTools
- **Window** → Minimize, Close, + one item per panel to show/hide (item 22)

The menu is built in `index.ts` after the window is created. `onTogglePanel`
sends an IPC to the renderer to dock/undock (or show/hide) the named panel —
this reuses the docking manager's `Panels.dock` / a new `Panels.hide`/`show`
(see item 1/22).

**Note:** Adding a native menu means the window should use the native frame
(or keep the custom title bar and set `autoHideMenuBar: false`). The plan keeps
the custom title bar (it has the Reset Layout + Settings buttons) and adds the
native menu via `Menu.setApplicationMenu`; on Linux the menu bar appears at the
top of the window. This is the conventional UI the user is asking for.

---

## 4. Per-item implementation plans

Each item: **Goal**, **Root cause** (for bugs), **Files**, **Data / IPC**,
**Steps**, **Multi-agent note** (where relevant).

### Item 1 — Dockable layout: arbitrary rows/columns (VSCode/CAD-style tiling)

**Goal.** Replace the fixed 5-region layout (top / left / center / right /
bottom) with a recursive split layout that supports arbitrary rows and columns,
like VSCode or a CAD app.

**Root cause.** [`docking.js`](../electron/renderer/docking.js) hard-codes
`LOCATIONS = ['top','bottom','left','right','center']` and a single
`renderLayout()` that builds exactly one top band, one middle row
(left|center|right), and one bottom band. There is no notion of nesting splits.

**Files.**
- Rewrite [`electron/renderer/docking.js`](../electron/renderer/docking.js)
  (the layout engine). Keep the `window.Panels` public API
  (`register/init/resetLayout/activate/dock/float/getPanel/getRegions`) so
  `renderer.js` keeps working, but change the internal model.
- Update [`electron/renderer/styles.css`](../electron/renderer/styles.css)
  (replace `.dock-middle` / `.dock-region` band CSS with recursive split CSS).
- `renderer.js` panel registrations are unchanged (they only call
  `Panels.register`).

**New layout model.** A **split tree**:

```js
// A node is either a leaf (one panel) or a split (two children + orientation).
// { type: 'leaf', panelId }
// { type: 'split', orientation: 'row' | 'column', size: number, children: [node, node] }
// `size` is the pixel size of the FIRST child; the second child gets the rest.
```

- The root is a split node. Dragging a tab onto a **divider** splits that
  region into two (row or column based on drag direction). Dragging onto a
  panel body docks as a tab (existing behavior) or, with a modifier, splits.
- Dividers are now **per-split** (each internal split node renders one
  divider between its two children), not per-region.
- Persistence: store the split tree (JSON) in localStorage under a new key
  `assistant-dock-layout-v2`; migrate from `v1` by mapping the old 5 regions
  into an equivalent split tree (top band → column split, etc.).

**Steps.**
1. Define the split-tree node type + serialize/deserialize.
2. `renderLayout()` walks the tree recursively, building nested flex containers
   (`display:flex; flex-direction: row|column`) with a divider between the two
   children of each split.
3. Panel containers remain persistent elements (re-appended into their leaf
   node) so xterm/chat state survives — this invariant is preserved.
4. Drag & drop: hit-testing now returns either a *leaf* (tab-dock) or a
   *divider* (split). Splitting inserts a new split node at the divider's
   position.
5. Resize: dragging a divider updates that split node's `size`.
6. Migrate `v1` → `v2` layout on load.
7. Update CSS: `.split-row`, `.split-col`, `.split-divider` replace the band
   classes.

**Multi-agent note.** The subagent design adds an **Agents panel** via
`Panels.register({ id: 'agents', ... })`. The new engine must handle an
arbitrary number of panels (it will, since it's data-driven). No other change
needed.

---

### Item 2 — Context/Thinking/Memory/Character tabs don't work; MCP rendering

**Goal.** Make all five right-side panels render correctly; fix MCP not filling
its docked area.

**Root cause (diagnosis).**
- **MCP (certain):** `.mcp-panel` in
  [`styles.css`](../electron/renderer/styles.css) has `height: 100%` but **no
  `width: 100%`**. The panel container is `position:absolute; inset:0`, but the
  `.mcp-panel` flex column does not stretch horizontally, so it renders at
  content width and leaves the rest of the docked area empty. **Fix:** add
  `width: 100%` (and `min-width: 0`) to `.mcp-panel`.
- **Context / Thinking / Memory / Character ("don't work"):** All five are
  registered with `defaultLocation: 'right'`, so they share one region as tabs.
  The activation mechanism (`activatePanel` → toggle `.active` → `onActivate`)
  is shared and works for MCP, so the mechanism is sound. The likely causes are
  **content-builder or onActivate JS errors that are silently swallowed** (the
  `content()` call in `Panels.init()` is wrapped in try/catch that only logs),
  or **IPC calls that reject** (e.g. `contextList()`, `memoryGraph()`,
  `characterGet()`). Because the errors are swallowed, the panel appears blank.
  **Fix approach:** (a) add `width: 100%` to every panel root class
  (`.context-panel`, `.thinking-panel`, `.memory-panel`, `.character-panel`,
  `.mcp-panel`) for consistency; (b) make the `content()` try/catch surface the
  error in the panel body (a visible "Panel failed to load: <msg>" note) so the
  failure is no longer silent; (c) verify each `onActivate` IPC path resolves
  (add `.catch` that renders an error state instead of failing silently).

**Files.**
- [`electron/renderer/styles.css`](../electron/renderer/styles.css) — add
  `width: 100%; min-width: 0;` to the five panel root classes.
- [`electron/renderer/docking.js`](../electron/renderer/docking.js) — in
  `init()`, when `content()` throws, render a visible error note into the
  container (instead of only `console.error`).
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) — add
  `.catch` error-state rendering to `refreshContextPanel`,
  `refreshMemoryGraph`, `refreshCharacterPanel`, `refreshMcpPanel`.

**Steps.**
1. Add `width:100%` to the five panel roots (fixes MCP + any width issues).
2. Make `content()` failures visible in the panel.
3. Add error-state rendering to each panel's refresh function.
4. Run the app, open each panel, and confirm content renders (or a clear error
   is shown). Fix any specific IPC/JS error surfaced.

**Verification.** Each of the five panels shows its content (or a clear error),
and MCP fills its docked area.

---

### Item 3 — Default character card; copy character attachments to safe storage

**Goal.** Ship a default character card; when a character has attached files
(e.g. an image), copy them into app-specific storage so they survive the source
being deleted.

**Root cause.** [`personality.ts`](../electron/main/personality.ts) loads a
card from `characterCardPath` (a user-chosen file). There is no default card,
and no mechanism to copy a card's associated assets into app storage. Avatars
are stored as data URLs in `config.ui.avatarUser/avatarAssistant` (which is
fine), but a card's *other* attachments (referenced images, etc.) are not
handled at all.

**Files.**
- New default card: `characters/default.json` (a `chara_card_v2`, based on
  [`character-card.example.json`](../character-card.example.json) but a
  sensible default persona).
- [`electron/main/personality.ts`](../electron/main/personality.ts) — add
  `resolveDefaultCardPath()` (returns `Storage.charactersDir/default.json` when
  no `characterCardPath` is set) and an asset-copy helper.
- [`electron/main/index.ts`](../electron/main/index.ts) — `initPersonality()`
  falls back to the default card; on card load, copy any referenced local
  assets into `Storage.charactersDir/<name>/assets/`.
- [`electron/main/storage.ts`](../electron/main/storage.ts) (3.2) — owns the
  `characters/` dir.

**Data.** A card may reference assets via a new optional field
`data.assets: { name: string; src: string }[]` (src = a path or URL). On load,
each `src` that is a local file is copied to
`Storage.charactersDir/<name>/assets/<name>` and the card's rendered block /
avatar uses the copied path. Data-URL avatars are written to
`assets/avatar-<role>.<ext>` so they too are durable.

**Steps.**
1. Create `characters/default.json`.
2. Add `Storage.charactersDir` + `ensureDirs()`.
3. `initPersonality()`: if `characterCardPath` is unset/missing, use the
   default card.
4. On card load, copy referenced local assets into the card's assets dir;
   rewrite references to the copied paths.
5. Character panel "Save" writes the card into `Storage.charactersDir` (so the
   user's edits are durable and app-owned), not back to the original source
   path.

**Multi-agent note.** The subagent design uses a `characters/` directory of
cards for `spawn_subagent(character?)`. This item establishes that directory
and the default card, so the subagent feature reuses it directly.

---

### Item 4 — Autoscroll not working in chat

**Goal.** The chat should follow new content to the bottom while the user is at
the bottom.

**Root cause.** In [`renderer.js`](../electron/renderer/renderer.js), on a
`delta` event the code calls `scheduleStreamRender()` (a **100 ms throttled**
markdown re-render) **and** `autoScroll()` immediately. `autoScroll()` reads
`messagesEl.scrollHeight` *before* the markdown re-render has happened, so it
scrolls to the pre-render bottom. 100 ms later the markdown re-renders (making
the content taller) but no scroll is triggered, so the view is no longer at the
bottom. The same ordering issue affects `addMessage` / `addToolMessage` when
the appended content is markdown that reflows.

**Files.**
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) —
  `scheduleStreamRender`, `autoScroll`, and the `delta` / `addMessage` /
  `addToolMessage` paths.

**Fix.**
1. Call `autoScroll()` **inside** the throttled render callback (after
   `renderMarkdownInto` has updated the DOM), not just on the raw delta.
2. Wrap the scroll in `requestAnimationFrame` so it runs after layout:
   `requestAnimationFrame(() => { if (isNearBottom()) messagesEl.scrollTop =
   messagesEl.scrollHeight; })`.
3. Keep the user-intent guard: only auto-scroll when `isNearBottom()` (the
   existing 40 px threshold) so scrolling up to read history is not fought.

**Steps.**
1. Move the `autoScroll()` call into the `scheduleStreamRender` timeout body.
2. Add the `requestAnimationFrame` wrapper in `autoScroll`.
3. Verify: stream a long reply — the view stays pinned to the bottom; scroll up
   mid-stream — it stops following; scroll back to the bottom — it resumes.

---

### Item 5 — "Show thinking" button shrinks until unclickable

**Goal.** The thinking bubble's header (the "🧠 Thinking… ▸" row) must keep a
stable, clickable size as the chat grows.

**Root cause.** The `.thinking-bubble` is a flex item in `#messages`
(`display:flex; flex-direction:column`). It has `overflow:hidden`, which sets
its implicit `min-height`/`min-width` to **0**, so the flex layout is allowed
to compress it as more messages accumulate and the column's cross-axis space is
contended. The header (a flex row with a `flex:1` label) shrinks with it until
it is too small to click.

**Files.**
- [`electron/renderer/styles.css`](../electron/renderer/styles.css) —
  `.thinking-bubble` and `.thinking-bubble-header`.

**Fix.**
1. Add `flex-shrink: 0;` to `.thinking-bubble` so it is never compressed by the
   column flex layout.
2. Give `.thinking-bubble-header` a `min-width` (e.g. `min-width: 140px`) and
   `flex: 0 0 auto` so the icon + label + caret always occupy a clickable
   width.
3. Ensure `#messages` children that should not shrink (`.msg`,
   `.thinking-bubble`, `.msg.tool`) all have `flex-shrink: 0`.

**Steps.**
1. Add `flex-shrink: 0` to `.thinking-bubble`, `.msg`, `.msg.tool`.
2. Add `min-width` + `flex: 0 0 auto` to `.thinking-bubble-header`.
3. Verify: generate a long multi-turn conversation with thinking — every
   thinking header stays the same size and clickable.

---

### Item 6 — Mouse movement doesn't work; in-process alternative to ydotool

**Goal.** Make mouse/keyboard control work, and remove the dependency on the
external `ydotool` program by doing it in-process.

**Root cause.** [`display.ts`](../electron/main/display.ts) shells out to
`ydotool` (client) + `ydotoold` (daemon) for every input action. This fails
when the daemon isn't running, the socket is missing, or `/dev/uinput`
permissions are wrong — and the user reports it "still doesn't work."

**Recommendation: write directly to `/dev/uinput` in-process.** On Linux,
`/dev/uinput` is a character device that accepts binary `input_event` structs
and `uinput` control commands (`UI_SET_EVBIT`, `UI_SET_KEYBIT`,
`UI_DEV_CREATE`, …). Node can open it with `fs.openSync('/dev/uinput',
'O_RDWR')` and `fs.writeSync` the structs (built with `Buffer`). This:
- removes the `ydotoold` daemon and the `ydotool` binary entirely (in-process);
- reuses the **same** `/dev/uinput` permission setup the app already probes
  (the udev rule / `input` group in `setup.ts`), so no new permission model;
- keeps `grim`/portal for screenshots (unchanged).

**Files.**
- New `electron/main/uinput.ts` — an in-process uinput backend:
  - `createDevice()` → opens `/dev/uinput`, sends `UI_SET_EVBIT` (EV_KEY,
    EV_REL, EV_SYN), `UI_SET_KEYBIT` for the keys we use, `UI_SET_RELBIT` for
    REL_X/REL_Y/REL_WHEEL, `UI_DEV_CREATE`; returns the fd.
  - `move(dx, dy)`, `click(button)`, `scroll(dy)`, `type(text)`,
    `key(keycodes)` → write `input_event` structs (`{time_sec, time_usec,
    type, code, value}` = 16 bytes little-endian) + `EV_SYN/SYN_REPORT`.
  - `destroy()` → `UI_DEV_DESTROY` + close fd.
- [`electron/main/display.ts`](../electron/main/display.ts) — make the input
  backend **pluggable**: a `UinputBackend` (new, in-process, primary) and the
  existing ydotool path (fallback). `capabilities().input` is true if either
  works. `cancel()` closes the uinput fd / kills in-flight writes.
- [`electron/shared/types.ts`](../electron/shared/types.ts) — `DisplayBackend`
  interface is unchanged (the tool calls the same methods); only the
  implementation changes.
- [`electron/main/setup.ts`](../electron/main/setup.ts) — the `checkYdotool`
  check becomes `checkUinput` (the in-process path only needs `/dev/uinput`
  access, not the ydotool binary). Keep a ydotool check only if the fallback is
  retained.

**`input_event` struct layout** (for the implementer):
```
struct input_event { struct timeval time; /* 8 bytes */ uint16_t type; uint16_t code; int32_t value; };
```
Write with `Buffer.alloc(16)` and `writeUInt32LE`/`writeUInt16LE`.

**Steps.**
1. Implement `uinput.ts` (device create + event writes + destroy).
2. Wire it into `DisplayBackendImpl` as the primary input backend; keep ydotool
   as a fallback selected by capability probe.
3. Update `setup.ts` checks to reflect the in-process path.
4. Verify: with `/dev/uinput` accessible, `mouse` tool move/click/scroll/type
   work with no ydotool daemon running.

**Risk.** Constructing the uinput structs correctly is fiddly; a wrong
`EV_BIT` set yields a device the compositor ignores. Mitigation: log the
created device name and verify with `libinput list-devices` during
development. Keep ydotool as a documented fallback.

**Multi-agent note.** Subagents with `allowGatedTools` use the same
`DisplayBackend`, so they get the in-process input for free.

---

### Item 7 — Remove in-flight guidance

**Goal.** Delete the in-flight guidance feature entirely (it duplicates queueing).

**Footprint to remove.**
- [`electron/main/agent.ts`](../electron/main/agent.ts): `pendingGuidance`
  field, `addGuidance()`, and the injection block at the top of the loop
  (`if (this.pendingGuidance) { … emit guidance-injected … }`).
- [`electron/main/index.ts`](../electron/main/index.ts): the `task:guidance`
  IPC handler.
- [`electron/shared/types.ts`](../electron/shared/types.ts): the
  `guidance-injected` UIEvent member.
- [`electron/main/preload.ts`](../electron/main/preload.ts): `sendGuidance`.
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js):
  `sendGuidance()`, the `guidanceRow`/`guidanceInput`/`btnGuidanceSend` wiring,
  and the `guidance-injected` case in `onUIEvent`.
- [`electron/renderer/index.html`](../electron/renderer/index.html): the
  `#guidance-row` block.
- [`electron/renderer/styles.css`](../electron/renderer/styles.css):
  `#guidance-row` and `.msg.guidance` rules.

**IMPORTANT — keep the injection point.** The subagent design reuses the
"inject at the next loop boundary" hook for its **mailbox** (async subagent
reports, `send_message`). So do **not** delete the loop-boundary structure —
replace `pendingGuidance` with a general **inbox**:

```ts
// agent.ts — replaces pendingGuidance
private inbox: { from: string; text: string }[] = [];
enqueueInboxMessage(from: string, text: string): void;  // called by subagent mgr / future features
// at the top of each loop iteration:
const drained = this.inbox.splice(0, this.inbox.length);
for (const m of drained) messages.push({ role: 'user', content: `[message from ${m.from}] ${m.text}` });
```

This is a few lines and is exactly the subagent Phase 2 hook. Today the inbox
is simply never populated (guidance is gone), so behavior is "no guidance."

**Steps.**
1. Replace `pendingGuidance` with the `inbox` mechanism in `agent.ts`.
2. Remove the `task:guidance` IPC, `sendGuidance` (preload + renderer), the
   `guidance-injected` UIEvent, and all guidance UI (HTML/CSS/JS).
3. Verify: no guidance row appears; queueing still works; the loop-boundary
   inbox is in place (empty) for future subagent use.

---

### Item 8 — Queued messages break permission prompts

**Goal.** When the user queues a message while an approval prompt is pending,
the prompt must persist (not be lost), and the agent must be told that a message
was queued and the pending command may still run.

**Root cause.** Today the approval banner is a single UI element
(`#approval-banner`) driven by the latest `approval-request`. When the user
queues a message, the busy-prompt flow takes over the UI and the pending
approval is effectively orphaned — the `pendingApprovals` entry stays in the
Map (so the loop is still suspended), but the user has no way to answer it, and
on timeout it auto-denies. The result: the command the agent wanted to run is
denied by timeout, and the queued message runs without the agent knowing the
command may or may not have executed.

**Design (uses the Phase 0 `PermissionGate`).**
1. **Persist the prompt.** The renderer keeps a **stack** of pending
   permission requests (from `gate.listPending()`), not just the latest one.
   Queuing a message does **not** clear the stack. The approval UI shows the
   oldest pending request and a "N more pending" indicator; the user can still
   answer it.
2. **Inform the agent.** When a message is queued while a permission is
   pending, the agent (on its next loop boundary, via the inbox from item 7)
   receives a note:
   `[system] A user message was queued while you were waiting for permission
   on <tool/command>. That command may or may not have been approved. Check
   whether it ran before assuming.`
   Concretely: `queueMessage()` in `agent.ts`, if `gate.listPending().length >
   0`, calls `enqueueInboxMessage('system', <note>)`.
3. **Async handling.** The pending tool call stays suspended on
   `gate.request(...)` until the user answers (or timeout). The queued message
   runs *after* the current task finishes (existing `drainQueue`), so the
   ordering is: finish current task (with the approval resolved) → run queued
   message. The agent's note (step 2) lets it reconcile state when it resumes.

**Files.**
- [`electron/main/permissions.ts`](../electron/main/permissions.ts) (3.1) —
  `listPending()` (already specified).
- [`electron/main/agent.ts`](../electron/main/agent.ts) — `queueMessage()`
  emits the inbox note when a permission is pending.
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) — render
  a stack of pending approvals (not just one); keep the stack across
  queue/interrupt.
- [`electron/shared/types.ts`](../electron/shared/types.ts) — `approval-request`
  / `approval-resolved` events carry the full `PermissionRequest` (so the UI
  can stack them).

**Steps.**
1. Route tool approvals through `PermissionGate` (Phase 0).
2. Renderer: maintain a pending-approval stack; show the oldest + count.
3. `queueMessage()`: if a permission is pending, enqueue the system note.
4. Verify: start a task that triggers an approval; queue a message without
   answering; the approval prompt is still visible; answer it; the queued
   message runs; the agent's note is in its context.

**Multi-agent note.** This is the core of the subagent "approval gates for
subagent tool use" — the same `PermissionGate` + stacked UI, with the banner
labeled by `agentId`.

---

### Item 9 — Real settings window from the Edit menu

**Goal.** A real settings window (not the top-right overlay) accessible from the
Edit menu, exposing **everything** currently set from files.

**Root cause.** Settings today is a small in-window overlay
(`#settings-overlay`) with only thinking-display + speech. There is no native
menu, and most `config.json` fields (LLM, agent, context, MCP, mcpHost,
character) are not editable in the UI at all.

**Files.**
- [`electron/main/menu.ts`](../electron/main/menu.ts) (3.4) — Edit → Settings…
  calls `onOpenSettings`.
- New `electron/renderer/settings.html` + `settings.js` + (reuse
  `styles.css`) — a dedicated settings page loaded in a **separate
  `BrowserWindow`** (or a full-window view in the same window; a separate
  window is cleaner and matches "real settings window").
- [`electron/main/index.ts`](../electron/main/index.ts) — `onOpenSettings`
  creates/focuses the settings window; wire `config:get` / `config:set` (both
  already exist in preload).
- [`electron/main/config.ts`](../electron/main/config.ts) (3.3) — the extended
  schema is what the settings form binds to.

**Settings window sections** (each bound to a `config.json` path, saved via
`config:set`):
1. **LLM** — provider, baseUrl, apiKey, model, contextWindow, temperature,
   presencePenalty, frequencyPenalty, maxTokens, topP (item 16).
2. **Agent** — maxSteps, toolTimeoutMs, approvalTimeoutMs, autonomousMode +
   autonomousToolKinds (item 23).
3. **Context** — strategy, warnThreshold, summarizeKeepRecent,
   imageEvictKeepRecent, imageLimit (item 20 moves imageLimit here).
4. **Chats** — openMode, defaultChatId (item 13).
5. **MCP** — servers list (add/remove/edit), memoryServer.
6. **MCP Host** — enabled, port, token.
7. **Speech** — STT/TTS providers, bins, models, voice, autoRead, openaiApiKey
   (move the existing speech form here).
8. **UI** — thinkingDisplay, contextMeterPosition (item 17), avatars.
9. **Character** — card path / default, link to the Character panel.
10. **Setup** — re-open the setup wizard (item 12), re-run checks.

**Steps.**
1. Build the native menu (3.4) with Edit → Settings….
2. Create the settings window + page; bind each section to `config:get` /
   `config:set`.
3. Move the existing speech + thinking-display forms into the settings window;
   remove the old `#settings-overlay` (or keep it as a quick-access shortcut
   that opens the real window).
4. Verify: every `config.json` field is editable from the settings window and
   persists across restarts.

**Multi-agent note.** The subagent design adds a `subagents` config section
(enabled, maxDepth, maxConcurrent, …) and a `models` map. The settings window's
schema-driven form picks these up automatically once they're added to
`AppConfig` (a later phase).

---

### Item 10 — Attachments show thumbnails/previews in the chat

**Goal.** When a message with attachments is sent, show the image/PDF
thumbnails above the sent text in the user's chat bubble.

**Root cause.** Attachments are shown as chips above the **input**
(`#attachment-chips`), but when sent, the `task-start` UIEvent carries only the
plain text (`message: userMessage`). The parts are folded into the message in
main, but the renderer never receives the preview URLs, so the user bubble shows
text only.

**Files.**
- [`electron/shared/types.ts`](../electron/shared/types.ts) — extend the
  `task-start` event (or add a `message-attachments` field) to carry
  `attachments: { id, name, kind, previewUrl? }[]`.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — `runTask` emits the
  attachment metadata (from `consumeAttachments` / the `AttachmentInfo` store)
  in the `task-start` event.
- [`electron/main/attachments.ts`](../electron/main/attachments.ts) — ensure
  `AttachmentInfo.previewUrl` is available for images (it is) and add a
  lightweight preview for PDFs (first rendered page) so PDFs also get a
  thumbnail.
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) —
  `addMessage('user', …)` renders the attachment thumbnails (images as
  `<img>`, PDFs as a page-1 thumbnail + a "PDF" badge, text files as a file
  chip) above the text.

**Data.** The `task-start` event becomes:
```ts
{ type: 'task-start'; message: string; attachments?: { id: string; name: string; kind: AttachmentKind; previewUrl?: string }[] }
```

**Steps.**
1. Add `previewUrl` for PDFs (render page 1 at low res during processing).
2. Emit attachment metadata in `task-start`.
3. Render thumbnails in the user bubble (reuse the lightbox for full-size).
4. Verify: send a message with an image + a PDF — both show thumbnails above
   the text; clicking opens the lightbox.

**Multi-agent note.** Subagent task briefs can also carry attachments; the same
`task-start` shape (namespaced `agent-*` events in the subagent design) reuses
this.

---

### Item 11 — Paste from clipboard as an attachment

**Goal.** Pasting an image (or file) into the chat input adds it as an
attachment.

**Root cause.** There is no paste handler on the input; only the 📎 button
(`pickFiles`) adds attachments.

**Files.**
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) — add a
  `paste` listener on `#input`.
- [`electron/main/preload.ts`](../electron/main/preload.ts) +
  [`electron/main/index.ts`](../electron/main/index.ts) — new IPC
  `attachments:paste` that accepts pasted content and processes it through the
  same `pickAndProcessFiles` pipeline.
- [`electron/main/attachments.ts`](../electron/main/attachments.ts) — a
  `processPastedContent` entry point.

**Design.**
- **Image paste:** `e.clipboardData.items` → find a `image/*` item →
  `getAsFile()` → read as a data URL → send to main via `attachments:paste`
  with `{ type: 'image', dataUrl, name }`. Main writes it to a temp file and
  runs the existing image pipeline (or processes the data URL directly).
- **File paste:** `e.clipboardData.files` → for each file, send its path via
  `attachments:paste` with `{ type: 'file', path }` (main reads it). Note: on
  some platforms pasted files expose only a path; handle both.
- **Text paste:** default browser behavior (insert text) is preserved — only
  intercept when the clipboard contains an image or file.

**IPC.**
```ts
// preload
pasteAttachment: (payload: { type: 'image'; dataUrl: string; name?: string } | { type: 'file'; path: string })
  => Promise<AttachmentInfo>
```
Main handler writes the image data URL to a temp file (or uses the path) and
calls the existing `processFile`, returning an `AttachmentInfo` that the
renderer adds to `#attachment-chips`.

**Steps.**
1. Add the `paste` listener; detect image/file vs text.
2. Add `attachments:paste` IPC + handler.
3. Add the resulting `AttachmentInfo` to the chip list (same as 📎).
4. Verify: copy an image, paste into the input — a chip appears; send — it's
   attached.

---

### Item 12 — First-run setup wizard (mouse, TTS/STT), AI can run it, tour, re-accessible

**Goal.** On first run, offer to set up auxiliary features (mouse input,
TTS/STT) with fully-working scripts; let the **AI** offer to run setup (and
actually be able to); offer a tour afterwards; make it re-accessible from
settings.

**Root cause.** [`setup.ts`](../electron/main/setup.ts) is **pure** — it runs
checks and returns fix commands but never installs anything. The setup scripts
([`scripts/setup-wayland.sh`](../scripts/setup-wayland.sh),
[`scripts/setup-speech.sh`](../scripts/setup-speech.sh)) exist but the user
reports they don't "fully work with no external work." The AI has no tool to
run setup. There is no tour.

**Files.**
- [`scripts/setup-wayland.sh`](../scripts/setup-wayland.sh) — make it fully
  self-contained: install packages, install the udev rule, add the user to the
  `input` group, reload udev, **and** (with item 6's in-process uinput) verify
  by creating a test uinput device and moving the cursor. Add a `--verify`
  mode that reports PASS/FAIL per step.
- [`scripts/setup-speech.sh`](../scripts/setup-speech.sh) — make it fully
  self-contained: install whisper.cpp + a ggml model, piper + a voice model,
  into `Storage`'s `speech-models/` dir; verify by running a tiny
  transcribe/synthesize.
- New `electron/main/setup-runner.ts` — executes a setup script in a PTY
  (reusing `openTerminalWithCommand`), streams output, and reports completion.
  This is what makes "the AI can run setup" true.
- New tool `setup` (in `electron/main/tools/`) — `setup(feature: 'mouse' |
  'speech' | 'all')` runs the relevant script via the setup-runner and returns
  the result. Approval-gated (it installs packages / needs sudo).
- [`electron/main/index.ts`](../electron/main/index.ts) — register the `setup`
  tool; on first run, after the setup overlay, if the user declines, tell the
  agent (via the system prompt) that setup is available and it can offer to run
  it.
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) — the
  setup overlay gains a "Let the assistant run this" button (calls the `setup`
  tool path) and a "Take a tour" button (a short guided tour highlighting the
  panels).
- Settings window (item 9) → **Setup** section: re-open the wizard, re-run
  checks.

**System-prompt hook.** Add to `buildSystemPrompt`:
```
SETUP: The auxiliary features (mouse control, speech) may not be set up yet.
If the user asks for something that needs them and they are unavailable, offer
to run the setup (you can call the `setup` tool). Do not run setup unless the
user agrees.
```

**Tour.** A lightweight guided tour: a sequence of highlighted panels with a
caption + Next/Skip, driven by `Panels.activate(id)`. Stored as a small array of
`{ panelId, caption }` steps.

**Steps.**
1. Flesh out both setup scripts (self-contained + `--verify`).
2. Add `setup-runner.ts` + the `setup` tool (approval-gated).
3. First-run flow: show wizard → user can run it manually (terminal) **or**
   "Let the assistant run this" → after success, offer the tour.
4. Add the Setup section to the settings window.
5. Verify: on a fresh profile, the wizard offers mouse + speech setup; the AI
   can run it via the `setup` tool; the tour works; settings re-opens it.

**Multi-agent note.** Subagents don't need setup (they inherit the main
process's backends). No change.

---

### Item 13 — Chat entry system (persist chats across runs)

**Goal.** Save past chats across runs; a setting to open the most recent chat;
options for always-new-chat and always-a-specific-default-chat.

**Root cause.** Chat history is in-memory only (`this.history` in
[`agent.ts`](../electron/main/agent.ts)); it is lost on restart. There is no
chat store.

**Files.**
- New `electron/main/chat-store.ts` — the chat persistence module.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — load/save history
  through the store; support switching chats.
- [`electron/main/index.ts`](../electron/main/index.ts) — IPC for chat list /
  open / new / delete; on startup, apply `chats.openMode`.
- [`electron/main/config.ts`](../electron/main/config.ts) (3.3) — `chats`
  section.
- [`electron/shared/types.ts`](../electron/shared/types.ts) — `ChatMeta` type.
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) +
  `index.html` — a chat list (sidebar or a "Chats" panel) to switch/create.

**Data.**
```ts
export interface ChatMeta {
  id: string;
  title: string;          // item 13.1: agent-generated
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  agentId: string;        // 'main' today; per-agent for multi-agent
}
// Stored per chat at Storage.chatPath(id): { meta, messages: ChatMessage[] }
```

**`ChatStore` API.**
```ts
class ChatStore {
  list(): ChatMeta[];                       // sorted by updatedAt desc
  get(id: string): { meta: ChatMeta; messages: ChatMessage[] } | null;
  create(title?: string): ChatMeta;
  appendMessage(id: string, msg: ChatMessage): void;  // updates updatedAt
  setTitle(id: string, title: string): void;
  delete(id: string): void;
  mostRecent(): ChatMeta | null;
}
```

**Startup behavior** (per `chats.openMode`):
- `most-recent` → load `store.mostRecent()` into the agent's history.
- `always-new` → `store.create()`.
- `specific` → load `store.get(chats.defaultChatId)` (or create if missing).

**Agent integration.** `Agent` takes a `chatId` and a `ChatStore`; `runTask`
appends each message to the store. A new-chat action (item 15) creates a new
chat and resets `history`.

**IPC.**
```ts
chatList: () => Promise<ChatMeta[]>
chatOpen: (id: string) => Promise<{ meta, messages }>
chatNew: () => Promise<ChatMeta>
chatDelete: (id: string) => Promise<boolean>
```

**Steps.**
1. Implement `ChatStore` (file-per-chat under `Storage.chatsDir`).
2. Wire the agent to load/save through it; add `chatId` to the agent.
3. On startup, apply `chats.openMode`.
4. Add the chat list UI + IPC.
5. Verify: have a conversation, restart — the most recent chat is restored;
   switch `openMode` to `always-new` — a fresh chat opens; create/switch/delete
   chats from the UI.

**Multi-agent note.** `ChatMeta.agentId` scopes chats per agent. The subagent
design's "fresh context per subagent" is a different thing (subagents don't get
persistent chats), but the per-agent scoping here is the same pattern the
"Agents panel" will use to show each agent's chats.

---

### Item 13.1 — Agent summarizes the chat to produce its title

**Goal.** When a chat is created, the agent generates a short title by
summarizing the chat.

**Files.**
- [`electron/main/chat-store.ts`](../electron/main/chat-store.ts) — a
  `generateTitle(chatId)` that calls `llm.complete()` with a title prompt.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — after the first
  assistant reply in a new (untitled) chat, trigger title generation.
- [`electron/main/llm.ts`](../electron/main/llm.ts) — reuse `complete()`
  (non-streaming).

**Design.** A new chat starts with a placeholder title (e.g. "New chat" or the
first few words of the user message). After the first complete exchange
(user + assistant), if the title is still the placeholder, call:
```
llm.complete([
  { role: 'system', content: 'Given this conversation, produce a concise title (3-6 words) for it. Output only the title.' },
  { role: 'user', content: <transcript of the first exchange> },
])
```
Set the result via `store.setTitle(chatId, title)`. Emit a `chat-titled`
UIEvent so the chat list updates live.

**Steps.**
1. Add `generateTitle` to the store (uses the agent's LLM client).
2. Trigger it after the first exchange in an untitled chat.
3. Emit `chat-titled`; update the chat list UI.
4. Verify: start a chat about a topic — after the first reply, the title
   reflects the topic.

---

### Item 13.2 — Expose chat titles to the model; access other chats (gated)

**Goal.** The model can see the list of chat titles for its agent and can
request to read another chat's content, with an allow/deny/always prompt.

**Files.**
- New tools (in `electron/main/tools/`): `list_chats` and `read_chat`.
- [`electron/main/permissions.ts`](../electron/main/permissions.ts) (3.1) —
  `read_chat` is gated with `kind: 'chat-access'`.
- [`electron/main/chat-store.ts`](../electron/main/chat-store.ts) — the data
  source.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — register the tools;
  include the chat-title list in the system prompt.

**Tools.**
```ts
list_chats: {
  approval: 'none',
  // returns: [{ id, title, updatedAt, messageCount }] for this agent
}
read_chat: {
  approval: 'gated',   // kind: 'chat-access'
  inputSchema: { id: string },
  // returns: the chat's messages (condensed) — only after permission granted
}
```

**Permission.** `read_chat` builds a `PermissionRequest { kind: 'chat-access',
summary: "Read chat '<title>'", rememberKey: id }`. "Always" remembers per
chat id (persisted in `permissions.json`).

**System prompt.** Add to `buildSystemPrompt`:
```
AVAILABLE CHATS (this agent): <title list with ids>
You can call list_chats to refresh, and read_chat(id) to read another chat's
content (this requires the user's permission).
```

**Steps.**
1. Add `list_chats` + `read_chat` tools.
2. Gate `read_chat` via `PermissionGate` (kind `chat-access`).
3. Inject the title list into the system prompt.
4. Verify: ask the agent to recall a past chat — it lists chats, calls
   `read_chat`, the user gets an allow/deny/always prompt, and on allow the
   agent reads it.

**Multi-agent note.** This is the single-agent precursor to the subagent
design's inter-agent communication. `list_chats`/`read_chat` scoped by
`agentId` generalize to "an agent can read its descendants' transcripts" with
the same `PermissionGate`.

---

### Item 14 — Skill creation system (agents create/modify skills, gated)

**Goal.** Agents can create and modify **skills** (reusable capabilities) with
an allow/deny/always permission prompt.

**What is a skill?** A skill is a markdown file in `Storage.skillsDir` that
defines a named, reusable procedure the agent can load into its context.
Format:
```markdown
---
name: git-commit
description: Stage and commit changes with a conventional-commit message.
---
# Git commit
1. Run `git status` …
2. …
```
A skill is **not** executable code — it's an instruction set the agent follows
(loaded as a system-prompt block or a tool result). This keeps it safe and
model-friendly.

**Files.**
- New `electron/main/skills.ts` — the skill store (list/load/save/delete).
- New tools (in `electron/main/tools/`): `list_skills`, `load_skill`,
  `create_skill`, `modify_skill`, `delete_skill`.
- [`electron/main/permissions.ts`](../electron/main/permissions.ts) (3.1) —
  `create_skill` / `modify_skill` / `delete_skill` are gated with
  `kind: 'skill-write'`.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — register the tools;
  list available skills in the system prompt.
- [`electron/main/config.ts`](../electron/main/config.ts) (3.3) — `skills`
  section.

**Tools.**
```ts
list_skills:  { approval: 'none' }   // [{ name, description }]
load_skill:   { approval: 'none' }   // returns the skill body (injected as context)
create_skill: { approval: 'gated' }  // kind: 'skill-write'; writes a new .md
modify_skill: { approval: 'gated' }  // kind: 'skill-write'; edits an existing .md
delete_skill: { approval: 'gated' }  // kind: 'skill-write'
```

**Permission.** Write tools build `PermissionRequest { kind: 'skill-write',
summary: "Create skill 'git-commit'", detail: <body>, rememberKey: name }`.
"Always" remembers per skill name.

**System prompt.** Add:
```
AVAILABLE SKILLS: <name — description list>
You can load_skill(name) to follow a skill, and create_skill/modify_skill to
author new ones (these require the user's permission).
```

**Steps.**
1. Implement `skills.ts` (file-per-skill under `Storage.skillsDir`).
2. Add the five tools; gate the write tools via `PermissionGate`.
3. Inject the skill list into the system prompt.
4. Verify: ask the agent to create a skill — it calls `create_skill`, the user
   gets an allow/deny/always prompt, and on allow the skill file is written and
   appears in `list_skills`.

**Multi-agent note.** Skills are a **generic registry** — the subagent design's
`TierRegistry` can filter which skills a tier sees (e.g. tier ≥ 2 can `load`
but not `create`). The `PermissionGate`'s `agentId` labels the prompt. This is
the "generic tool/skill registry" the multi-agent future needs.

---

### Item 15 — Agent can start a new chat when context is no longer relevant (gated)

**Goal.** The agent can decide to start a fresh chat (resetting context) when
the current context is no longer relevant, with a permission prompt.

**Recommendation: a tool, not a skill.** Starting a new chat is a core agent
lifecycle action (it interacts with the chat store and the agent's history), so
it belongs as a tool. (A skill would just be instructions; the actual reset
needs code.)

**Files.**
- New tool `start_new_chat` (in `electron/main/tools/`).
- [`electron/main/permissions.ts`](../electron/main/permissions.ts) (3.1) —
  gated with `kind: 'new-chat'`.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — the tool's `execute`
  saves the current chat, creates a new one, resets `history`, and notifies.
- [`electron/main/chat-store.ts`](../electron/main/chat-store.ts) — the
  create/save.

**Tool.**
```ts
start_new_chat: {
  approval: 'gated',   // kind: 'new-chat'
  inputSchema: { reason: string },   // why the context is no longer relevant
  // execute: save current chat, store.create(), reset agent history,
  //          emit a 'chat-rotated' UIEvent, return a confirmation
}
```

**Permission.** `PermissionRequest { kind: 'new-chat', summary: "Start a new
chat (reason: <reason>)" }`. No "always" (each new-chat is a fresh decision) —
or optionally remember a per-reason key.

**System prompt.** Add:
```
If the conversation has moved on and the current context is no longer relevant
to what the user is asking, you may call start_new_chat(reason) to begin a
fresh chat (this requires the user's permission). The old chat is saved.
```

**Steps.**
1. Add the `start_new_chat` tool; gate it via `PermissionGate`.
2. On execute: save current chat, create new, reset history, emit
   `chat-rotated`.
3. Renderer: on `chat-rotated`, clear the chat view and show a "Started a new
   chat" notice.
4. Verify: in a long off-topic conversation, the agent offers `start_new_chat`
   — the user gets a prompt; on allow, a fresh chat begins and the old one is
   saved.

**Multi-agent note.** Subagents have fresh context by design and don't rotate
chats; this tool is main-agent-only (filtered out of subagent `TierRegistry`).

---

### Item 16 — Full LLM config in settings (temperature, penalties, etc.)

**Goal.** Expose the full set of LLM sampling/context parameters the server
supports: context limit, context handling near max, temperature, presence
penalty, frequency penalty (DRY), max tokens, etc.

**Root cause.** [`llm.ts`](../electron/main/llm.ts) `chat()` sends **only**
`{ model, messages, tools, stream: true }` — no sampling parameters. So even if
the user set a temperature, it would be ignored.

**Files.**
- [`electron/main/config.ts`](../electron/main/config.ts) (3.3) — add
  `llm.temperature/presencePenalty/frequencyPenalty/maxTokens/topP`.
- [`electron/main/providers.ts`](../electron/main/providers.ts) — extend
  `ResolvedLlmConfig` with the sampling params; `resolveLlmConfig` reads them
  from `cfg.llm`.
- [`electron/main/llm.ts`](../electron/main/llm.ts) — `chat()` passes the
  sampling params to the OpenAI request (only the ones that are set, so
  providers that don't support them aren't broken).
- Settings window (item 9) → **LLM** section — the form fields.

**`chat()` change.**
```ts
const body: any = { model: this.model, messages, tools, stream: true };
if (this.temperature != null) body.temperature = this.temperature;
if (this.presencePenalty != null) body.presencePenalty = this.presencePenalty;
if (this.frequencyPenalty != null) body.frequencyPenalty = this.frequencyPenalty;
if (this.maxTokens != null) body.max_tokens = this.maxTokens;
if (this.topP != null) body.top_p = this.topP;
```

**Context handling near max** is already configurable (`context.strategy`,
`warnThreshold`, etc.) — the settings window just needs to expose it (it's part
of item 9's Context section). "Context limit" = `llm.contextWindow` (already
exists, exposed in settings).

**Steps.**
1. Add the sampling fields to `AppConfig.llm` + defaults.
2. Thread them through `resolveLlmConfig` → `LLMClient` → `chat()`.
3. Add the LLM form fields to the settings window.
4. Verify: set temperature 0 in settings — the request body includes
   `temperature: 0` (check via the provider's logs / a debug echo).

**Multi-agent note.** The subagent design's `LlmProfile` (per-model profiles)
carries the same sampling fields, so `resolveProfile` reuses this. Subagents on
a "fast" model can have different temperature/penalties per profile.

---

### Item 17 — Context status as a small top-left bar with hover text

**Goal.** Move the context-usage indicator from the full-width bottom bar to a
small bar in the top-left corner of the chat, with text on hover.

**Root cause.** `#context-meter` in
[`index.html`](../electron/renderer/index.html) /
[`styles.css`](../electron/renderer/styles.css) is a full-width slim bar above
the input row.

**Files.**
- [`electron/renderer/index.html`](../electron/renderer/index.html) — move
  `#context-meter` into `#messages-wrap` (positioned top-left) or make it a
  fixed overlay in the chat pane's top-left.
- [`electron/renderer/styles.css`](../electron/renderer/styles.css) — restyle
  `#context-meter` as a small top-left bar; add a `:hover` tooltip (the
  used/max text).
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) —
  `updateContextMeter` is unchanged (it updates fill + text); only the
  positioning changes.

**Design.** A small horizontal bar (e.g. 120 px wide, 6 px tall) anchored to
the top-left of the messages area, with the green/yellow/red fill. On hover, a
tooltip shows "12,345 / 32,768 tokens (38%)." The text label is hidden except
on hover (to keep it small).

**Steps.**
1. Reposition `#context-meter` to the top-left of the chat (absolute within
   `#messages-wrap`).
2. Restyle: small bar, hidden text, hover tooltip.
3. Verify: the meter is a small top-left bar; hovering shows the token counts.

---

### Item 18 — Context tab shows thumbnails of files in context

**Goal.** The Context panel shows thumbnails for image files currently in
context.

**Root cause.** `renderContextItems` in
[`renderer.js`](../electron/renderer/renderer.js) shows an icon + name + source
+ size + ✕, but no thumbnail. `ContextItem` has no preview URL.

**Files.**
- [`electron/shared/types.ts`](../electron/shared/types.ts) — add
  `previewUrl?: string` to `ContextItem`.
- [`electron/main/attachments.ts`](../electron/main/attachments.ts) — when
  recording a context item (attachment or screenshot), store a preview URL
  (images: the data URL; PDFs: page-1 thumbnail; screenshots: the image).
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) —
  `renderContextItems` renders the thumbnail (a small `<img>`) next to the
  name.

**Steps.**
1. Add `previewUrl` to `ContextItem`; populate it in `recordContextItem` /
   `consumeAttachments`.
2. Render thumbnails in the context panel.
3. Verify: attach an image + a PDF, open the Context panel — both show
   thumbnails.

**Multi-agent note.** Subagent context is isolated and not shown in the main
Context panel; no change.

---

### Item 19 — Model can unload/reload attachments from context (with notification)

**Goal.** The model can individually unload (free) and reload (restore)
attachments from context for efficiency, and posts a small chat notification
when it does.

**Root cause / existing foundation.** The agent already has
`removeContextItem(id)` (the context panel's ✕) which replaces a context
item's parts with a placeholder, and `contextItemParts` maps item id → part
locations. We extend this into model-callable tools with a **reload** path
(the parts are kept, just swapped out, so they can be restored).

**Files.**
- New tools (in `electron/main/tools/`): `unload_attachment`,
  `reload_attachment`, `list_context`.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — the tools' `execute`
  manipulates `contextItemParts` + the message parts; emit a notification
  UIEvent.
- [`electron/main/attachments.ts`](../electron/main/attachments.ts) — keep the
  original parts around (in the attachment store / `Storage/attachments/`) so
  reload can restore them.
- [`electron/shared/types.ts`](../electron/shared/types.ts) — a
  `context-notification` UIEvent.

**Design.**
- `unload_attachment(id)`: replace the item's parts in the history with a
  placeholder (like the existing ✕), but **keep** the original parts in
  `Storage/attachments/<id>/` (or an in-memory "unloaded" map) so they can be
  reloaded. Emit `{ type: 'context-notification', action: 'unloaded', name }`.
- `reload_attachment(id)`: restore the original parts from storage back into
  the (most recent) message. Emit `{ type: 'context-notification', action:
  'reloaded', name }`.
- `list_context`: returns the current context items (loaded + unloaded) so the
  model knows what it can reload.
- These are **not** approval-gated (they only affect the model's own context,
  not the system) — but they post a notification so the user is aware.

**Notification UI.** A small transient chip in the chat (like the existing
memory-access chip): "📦 Unloaded 'screenshot.png' from context" / "📦 Reloaded
'screenshot.png'."

**Steps.**
1. Keep original parts on unload (storage or in-memory map).
2. Add the three tools; wire them to the agent's context-item machinery.
3. Emit `context-notification`; render the transient chip.
4. Verify: ask the agent to free an old screenshot — it calls
   `unload_attachment`, a chip appears, context usage drops; later ask it to
   look at it again — it calls `reload_attachment`, the image is back.

**Multi-agent note.** Each subagent has its own context, so unload/reload is
per-agent (the tools operate on the calling agent's `contextItemParts`). The
same tools work unchanged.

---

### Item 20 — Move image auto-limit settings to the settings window

**Goal.** The image auto-limit settings (currently in the Context panel) move to
the settings window.

**Root cause.** `buildContextPanel` in
[`renderer.js`](../electron/renderer/renderer.js) includes the image-limit form
(enable/mode/value + Save) which calls `contextSaveSettings`.

**Files.**
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) — remove
  the image-limit form from `buildContextPanel` (the Context panel keeps the
  meter + item list only).
- Settings window (item 9) → **Context** section — add the image-limit form
  (bound to `context.imageLimit` via `config:set`).
- The `context:getSettings` / `context:saveSettings` IPC can be kept (the
  settings window uses `config:get`/`config:set` instead, or reuses these).

**Steps.**
1. Remove the image-limit form from the Context panel.
2. Add it to the settings window's Context section.
3. Verify: the Context panel no longer shows the limit form; the settings
   window does; changing it persists and takes effect.

---

### Item 21 — Tool/skill invocations show up in the chat

**Goal.** Every tool or skill call is visible in the chat window so the user
knows what's happening.

**Current state.** Tool calls **do** show up: `tool-start` sets a status label
("Running tool: X") and `tool-end` calls `addToolMessage` (a dashed monospace
`.msg.tool` bubble with the call + result). So the mechanism exists. The gaps:
(a) it's not obvious/prominent, and (b) **skills** (item 14) don't exist yet, so
skill loads/creations don't show.

**Files.**
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) — make
  `addToolMessage` more prominent (a distinct "🔧 tool" style, always visible,
  with the tool name + a one-line summary + an expandable result).
- [`electron/shared/types.ts`](../electron/shared/types.ts) — ensure
  `tool-start`/`tool-end` carry enough for a good summary (they do: the
  `ToolCall` + `ToolResult`).
- For skills (item 14): `load_skill` / `create_skill` are tools, so they flow
  through the same `tool-start`/`tool-end` path and show up automatically.

**Design.**
- On `tool-start`: show a "🔧 <tool> — <arg summary>" line immediately (so the
  user sees the call as it happens, not just the result).
- On `tool-end`: fill in the result (truncated, expandable).
- Skills: a `load_skill` call shows "📚 Loaded skill 'git-commit'"; a
  `create_skill` shows "✍️ Created skill '…'."

**Steps.**
1. Enhance `addToolMessage` to show the call on `tool-start` (not just the
   result on `tool-end`).
2. Style tool messages distinctly and prominently.
3. Verify: run a task that uses several tools — each call appears in the chat
   as it happens, with its result.

**Multi-agent note.** The subagent design namespaces subagent tool events as
`agent-tool` (per `agentId`); the main chat shows the main agent's tools, and
the Agents panel shows subagent tools. Same rendering, filtered by `agentId`.

---

### Item 22 — Window menu with show/hide buttons for all tabs

**Goal.** The native Window menu has an item per panel to show/hide it
(conventional UI).

**Root cause.** There is no native menu (see 3.4). Panels can only be shown by
clicking their tab or floating them.

**Files.**
- [`electron/main/menu.ts`](../electron/main/menu.ts) (3.4) — Window menu with
  one checkable item per panel.
- [`electron/renderer/docking.js`](../electron/renderer/docking.js) — add
  `Panels.hide(id)` / `Panels.show(id)` (hide = remove from the layout without
  destroying the container; show = re-dock to its last region or center).
- [`electron/main/index.ts`](../electron/main/index.ts) — `onTogglePanel`
  sends an IPC to the renderer to hide/show; the menu item's checked state
  reflects visibility.

**Design.** `Panels.hide(id)` moves the panel to a hidden state (container
kept, not rendered); `Panels.show(id)` restores it to its last region (or
center). The Window menu items are checkable (checked = visible). Toggling
sends `panel:toggle` IPC → renderer calls `Panels.hide/show` → replies with the
new state so the menu check updates.

**Steps.**
1. Add `Panels.hide`/`show` to the docking manager.
2. Add the Window menu items (one per panel, checkable).
3. Wire `onTogglePanel` → IPC → `Panels.hide/show` → menu check update.
4. Verify: Window → uncheck "Memory" — the Memory panel disappears; check it
   again — it reappears in its last spot.

**Multi-agent note.** The Agents panel (subagent design) is just another panel,
so it gets a Window-menu item automatically.

---

### Item 23 — Agent can do successive things without waiting (configurable)

**Goal.** The agent can chain successive actions autonomously without waiting
for the user to respond after each step. Configurable in settings.

**Interpretation.** The agent loop already runs multiple tool calls per task
(up to `maxSteps`) without user input. What's missing is a **continuous /
autonomous mode**: when enabled, the agent (a) auto-approves a configurable set
of lower-risk tools (so it isn't blocked on the approval gate for routine
actions), and (b) is prompted (via the system prompt) to keep going on a
multi-step goal until it's done, rather than stopping to check in.

**Files.**
- [`electron/main/config.ts`](../electron/main/config.ts) (3.3) —
  `agent.autonomousMode` + `agent.autonomousToolKinds`.
- [`electron/main/agent.ts`](../electron/main/agent.ts) — when
  `autonomousMode` is on, `isAutoApproved` returns true for tools in
  `autonomousToolKinds` (in addition to the existing per-command auto-approve).
- [`electron/main/index.ts`](../electron/main/index.ts) — `buildSystemPrompt`
  adds an autonomy instruction when the mode is on.
- Settings window (item 9) → **Agent** section — the toggle + tool list.

**Design.**
- `autonomousMode: false` (default) — current behavior (gated tools always
  prompt).
- `autonomousMode: true` — tools in `autonomousToolKinds` (e.g.
  `['screenshot', 'time', 'list_chats', 'list_skills']`) are auto-approved;
  genuinely dangerous tools (`terminal`, `mouse`) still prompt. The system
  prompt gains: "You are in autonomous mode: work through multi-step tasks
  without stopping to ask the user after each step. Only stop to ask when you
  need a decision that changes direction or when a dangerous action requires
  approval."

**Steps.**
1. Add the config fields + defaults.
2. Extend `isAutoApproved` to honor `autonomousToolKinds` when the mode is on.
3. Add the system-prompt instruction.
4. Add the settings UI.
5. Verify: enable autonomous mode with `screenshot` auto-approved — a
   multi-step task that takes screenshots runs through without prompting for
   each screenshot; a `terminal` call still prompts.

**Multi-agent note.** This maps directly onto the subagent design's
`allowGatedTools` / per-tier policy: subagents are effectively always in an
"autonomous" mode for their allowed tools (that's why tier ≥ 2 has gated tools
filtered out). The `autonomousToolKinds` list is the single-agent analog of the
tier capability matrix.

---

### Item 24 — Status label: "reading" instead of "thinking" when reading a file

**Goal.** When the agent is reading an attachment or file, the status should say
"Reading…" (or "Looking…" for images) instead of "Thinking…".

**Root cause.** On `tool-start`, the status label is set to
`Running tool: <name>`; on `tool-end` it reverts to `Thinking…`. There's no
special-casing for file-reading tools, and the generic "Thinking…" is shown
while the agent processes a file.

**Files.**
- [`electron/renderer/renderer.js`](../electron/renderer/renderer.js) —
  `setStatusLabel` + the `tool-start`/`tool-end` handlers: map known
  file-reading tools to friendlier labels.

**Design.** A tool → status-label map:
```js
const TOOL_STATUS = {
  screenshot: 'Looking at the screen…',
  read_file: 'Reading <name>…',        // if such a tool exists
  // attachments are read via the message, not a tool — but PDF/image
  // processing shows as 'Reading <name>…'
  list_chats: 'Listing chats…',
  load_skill: 'Loading skill…',
  // default: 'Running <tool>…'
};
```
When a tool that reads a file starts, show "Reading <file>…" (derive the file
name from the tool args when present). For images, "Looking at <name>…".

**Steps.**
1. Add the `TOOL_STATUS` map + a helper to extract a file name from args.
2. Use it in the `tool-start` handler.
3. Verify: have the agent read a file — the status shows "Reading
   <file>…", not "Thinking…".

**Multi-agent note.** Subagent tool events (`agent-tool`) can use the same map
in the Agents panel.

---

## 5. Phased roadmap (dependency-ordered)

Phases are ordered so that each phase's dependencies are completed in earlier
phases. A code-mode subtask can execute one phase end-to-end.

### Phase 0 — Foundations (shared abstractions)
**Build once; everything else consumes these.**
- **3.1 Generic permission system** — `permissions.ts`, `PermissionGate`,
  `PermissionRequest`/`PermissionDecision` types; refactor `index.ts`'s
  `pendingApprovals` onto it; persist the allowlist. *(Unlocks 8, 13.2, 14,
  15, 19, 23.)*
- **3.2 Storage layout** — `storage.ts`, all app data dirs, `config.json`
  relocation + migration. *(Unlocks 3, 13, 14, 19.)*
- **3.3 Settings data layer** — extend `AppConfig` schema (llm sampling,
  agent.autonomous, chats, skills, ui.contextMeterPosition). *(Unlocks 9, 16,
  20, 23.)*
- **3.4 Native menu** — `menu.ts`, File/Edit/View/Window menus. *(Unlocks 9,
  22.)*

**Files:** `permissions.ts` (new), `storage.ts` (new), `menu.ts` (new),
`config.ts` (extend), `index.ts` (refactor approval gate, build menu),
`shared/types.ts` (new types), `preload.ts` (no new channels yet).

### Phase 1 — Quick UI fixes (low dependency, fast wins)
- **Item 2** — panel rendering (MCP width + visible error states).
- **Item 4** — autoscroll (scroll after render, rAF).
- **Item 5** — thinking-bubble shrink (flex-shrink: 0 + min-width).
- **Item 17** — context meter to top-left with hover tooltip.
- **Item 7** — remove guidance (replace with the loop-boundary inbox).
- **Item 21** — prominent tool-call display in chat.

**Files:** `styles.css`, `renderer.js`, `index.html`, `agent.ts` (inbox),
`shared/types.ts` (remove `guidance-injected`), `preload.ts` (remove
`sendGuidance`).

### Phase 2 — Settings window + LLM config
- **Item 9** — the real settings window (all sections).
- **Item 16** — LLM sampling params (config → providers → llm → settings UI).
- **Item 20** — move image auto-limit into settings.
- **Item 23** — autonomous mode (config + agent + settings UI).

**Files:** `settings.html`/`settings.js` (new), `index.ts` (settings window),
`llm.ts`, `providers.ts`, `agent.ts` (autonomous approval), `renderer.js`
(remove old overlay form), `config.ts`.

### Phase 3 — Docking engine + Window menu
- **Item 1** — rewrite `docking.js` for arbitrary rows/columns (split tree).
- **Item 22** — Window menu show/hide + `Panels.hide/show`.

**Files:** `docking.js` (rewrite), `styles.css` (split CSS), `menu.ts`
(Window items), `index.ts` (panel:toggle IPC).

### Phase 4 — Attachments & context
- **Item 3** — default character card + copy assets to storage.
- **Item 10** — attachment thumbnails in chat.
- **Item 11** — paste-to-attach.
- **Item 18** — context panel thumbnails.
- **Item 19** — model unload/reload attachments (tools + notification).

**Files:** `personality.ts`, `attachments.ts`, `agent.ts` (unload/reload),
`tools/` (new attachment tools), `renderer.js`, `index.html`, `preload.ts`,
`shared/types.ts`, `characters/default.json` (new).

### Phase 5 — Chat persistence
- **Item 13** — chat store + persistence + open-mode settings + chat list UI.
- **Item 13.1** — agent-generated titles.
- **Item 13.2** — `list_chats` / `read_chat` tools (gated).

**Files:** `chat-store.ts` (new), `agent.ts`, `index.ts`, `tools/` (chat
tools), `renderer.js`, `preload.ts`, `shared/types.ts`.

### Phase 6 — Agent capabilities
- **Item 14** — skill system (store + tools, gated).
- **Item 15** — `start_new_chat` tool (gated).
- **Item 24** — status labels ("reading" / "looking").

**Files:** `skills.ts` (new), `tools/` (skill + new-chat tools), `agent.ts`,
`renderer.js`, `shared/types.ts`.

### Phase 7 — Display & input
- **Item 6** — in-process uinput backend (replace ydotool).

**Files:** `uinput.ts` (new), `display.ts`, `setup.ts`, `shared/types.ts`.

### Phase 8 — Setup & onboarding
- **Item 12** — setup wizard (fleshed-out scripts, `setup` tool, tour,
  settings re-access).

**Files:** `setup-runner.ts` (new), `tools/setup.ts` (new),
`scripts/setup-wayland.sh`, `scripts/setup-speech.sh`, `index.ts`,
`renderer.js`, settings window (Setup section).

**Dependency graph (simplified):**
```
Phase 0 (permissions, storage, config, menu)
   ├──> Phase 1 (UI fixes)            [independent of 0 except item 7 inbox]
   ├──> Phase 2 (settings window)     [needs 0: config schema, menu]
   ├──> Phase 3 (docking + window)    [needs 0: menu]
   ├──> Phase 4 (attachments)         [needs 0: storage]
   ├──> Phase 5 (chats)               [needs 0: storage, permissions]
   ├──> Phase 6 (skills/new-chat)     [needs 0: storage, permissions]
   ├──> Phase 7 (uinput)              [independent]
   └──> Phase 8 (setup)               [needs 0: storage; benefits from 2: settings]
```
Phases 1, 3, 4, 5, 6, 7 are largely independent of each other once Phase 0 is
done and can be parallelized. Phase 2 should precede Phase 8 (settings hosts
the Setup section).

---

## 6. Multi-agent alignment (summary)

The plan is built so the subagent design
([`plans/subagent-design.md`](subagent-design.md)) slots in with minimal
rework:

| This plan builds | Subagent design consumes it as |
|---|---|
| **`PermissionGate`** (3.1) with `PermissionKind` + `agentId` | Per-tier permission policy; labeled approval banners; tier ≥ 2 gated-tool routing |
| **Loop-boundary inbox** (item 7 replacement) | Mailbox: async subagent reports + `send_message` drained at loop boundaries |
| **`ToolRegistry` + skill registry** (item 14) | `TierRegistry` filters tools/skills per tier |
| **`ChatStore` with `agentId`** (item 13) | Per-agent chat scoping; Agents panel shows each agent's chats |
| **Attachment store in `Storage`** (items 3/10/19) | Subagent context isolation reuses the same store, per-agent |
| **`LlmProfile`-ready config** (item 16) | `resolveProfile` + `LLMClientPool` for per-subagent models |
| **`Panels.register`** (unchanged API) | The Agents panel is one more registration |
| **`DisplayBackend`** (item 6, in-process) | Subagents with `allowGatedTools` use the same backend |

**Key principle:** nothing in this plan hard-codes "single agent." The
permission gate, the inbox, the registries, the chat store, and the panel API
are all already parameterized by an agent id or are agent-agnostic, so the
subagent `SubagentManager` (a future phase) can spawn child `Agent` instances
that reuse them without modification.

---

## 7. Risks and open questions

**Risks.**
1. **uinput struct correctness (item 6).** Writing raw `input_event` structs is
   fiddly; a wrong bit-set yields an ignored device. Mitigation: keep ydotool
   as a fallback; verify with `libinput list-devices` during development.
2. **Docking rewrite (item 1).** The split-tree rewrite is the largest single
   change and risks regressions in xterm/chat state preservation. Mitigation:
   preserve the "persistent container element" invariant exactly; migrate
   `v1`→`v2` layouts; test drag/resize/float/dock exhaustively.
3. **`config.json` relocation (3.2).** Moving it out of `process.cwd()` could
   surprise users who edit it by hand. Mitigation: one-time migration + a clear
   log line of the new path; document it in the README.
4. **Settings window scope (item 9).** Exposing *every* config field is large.
   Mitigation: build it schema-driven (iterate `AppConfig` sections) so adding
   a field is a one-line schema change, not a new form.
5. **Approval-stack UI (item 8).** Stacking multiple pending approvals is a new
   UI pattern. Mitigation: start with "show oldest + N more" and refine.

**Open questions (to confirm with the user before/during implementation).**
1. **Item 23 semantics.** Is "successive things without waiting" (a)
   auto-approving routine tools within a task (my interpretation), or (b) the
   agent proactively starting *new* tasks after finishing one without the user
   prompting? The plan implements (a); (b) would be a larger "goal/plan mode."
2. **Item 15 as tool vs skill.** I recommend a tool (it needs code to reset
   history). Confirm the user is okay with that vs. a pure skill.
3. **Item 14 skill format.** I propose markdown instruction files (safe,
   model-friendly). Confirm the user doesn't want executable skills (scripts) —
   which would need a sandbox and is a much bigger safety surface.
4. **Item 13 storage format.** I propose one JSON file per chat. For very long
   chats, a SQLite store would scale better — confirm JSON-per-chat is
   acceptable for the expected chat sizes.
5. **Item 9 window vs view.** I propose a separate `BrowserWindow` for
   settings. Confirm the user wants a separate window vs. a full-window view in
   the main window.
6. **Item 6 fallback.** Keep ydotool as a fallback backend, or remove it
   entirely once uinput works? I recommend keeping it as a documented fallback.

---

*End of plan. Each phase is self-contained enough for a code-mode subtask to
execute without re-reading the whole codebase; the shared abstractions in
Phase 0 are the contract the later phases depend on.*
