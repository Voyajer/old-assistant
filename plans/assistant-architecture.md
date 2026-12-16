# Assistant — Architecture Plan

A desktop assistant that controls the computer like a human: terminal, vision, mouse — driven by a local LLM, with MCP host+client, long-term memory, and a character-card personality.

## Confirmed decisions

| Area | Decision |
|---|---|
| Stack | TypeScript / Node.js. Electron main process = agent runtime; renderer = UI only |
| LLM | Local, OpenAI-compatible endpoint (LM Studio / llama.cpp), config-driven, provider-agnostic |
| Display | Wayland: `ydotool` for input (kernel uinput), `grim` for screenshots |
| MCP | Host is first-class; Client is a clean, swappable module |
| Emergency stop | Global hotkey only — must work even if the UI is frozen |
| Memory | MCP memory server from day one (knowledge-graph / vector), server choice config-driven |

## Architecture

```mermaid
flowchart TB
    subgraph Main[Electron Main Process]
        AL[Agent Loop]
        LC[LLM Client - OpenAI compatible]
        TR[Tool Registry]
        TERM[Terminal Tool - node-pty]
        SS[Screenshot Tool - grim]
        MOUSE[Mouse Tool - ydotool]
        SYS[System Info]
        AG[Approval Gate]
        ES[Emergency Stop - global hotkey]
        MCH[MCP Host]
        MCC[MCP Client]
    end
    subgraph UI[Renderer]
        CHAT[Chat Pane]
        TUI[Terminal Pane - tabs]
        APR[Approval Buttons]
        SET[Settings]
    end
    LM[LM Studio - qwen3.8]
    MEM[Memory MCP Server]
    EXT[External MCP Servers]
    OTHER[Other Apps]

    AL --> LC
    LC --> LM
    AL --> TR
    TR --> TERM
    TR --> SS
    TR --> MOUSE
    TR --> SYS
    TR --> MCC
    MCC --> MEM
    MCC --> EXT
    TERM --> AG
    MOUSE --> AG
    AG --> APR
    ES --> AL
    MCH --> OTHER
    CHAT <--> AL
    TUI <--> TERM
    SET --> LC
```

## Modules (main process unless noted)

1. **Agent loop** — assembles the system prompt (base + system context + character card + memory recall), runs the LLM tool-call loop, streams to the UI, checks the stop flag between every step.
2. **LLM client** — OpenAI-compatible, streaming, tool calls, AbortController for cancellation.
3. **Tool registry** — one interface (name, description, JSON schema, execute) for all tools; native + MCP-client tools are unified so the LLM sees a single tool list.
   - `terminal` — node-pty sessions, approval-gated
   - `screenshot` — grim → base64 → vision context
   - `mouse` / `keyboard` — ydotool, approval-gated by default
   - `system_info` — uname -a, os-release, package summary, compositor
   - `memory` — via MCP client
4. **Approval gate** — loop pauses, IPC to UI, user picks allow / deny / auto-approve (per command or for the session).
5. **Display backend** — compositor detection (GNOME / KDE / wlroots), grim wrapper, ydotool + ydotoold lifecycle, /dev/uinput permission check with clear diagnostics.
6. **Emergency stop** — global hotkey registered in the main process → sets stop flag, aborts in-flight LLM request, cancels pending input actions, notifies UI. Fallback if the compositor lacks portal hotkey support: a small /dev/input listener helper.
7. **MCP client** — connects to configured servers (memory + others), registers their tools in the registry.
8. **MCP host** — exposes the assistant's own tools (terminal, screenshot, mouse, memory) to other apps.
9. **Memory policy** — recall at session start and on relevant queries; save on explicit user instruction or LLM decision.
10. **Personality** — character card V2 (chara_card_v2 JSON) loaded from a file, merged into the system prompt.
11. **UI (renderer)** — vertical split: tabbed terminal (xterm.js) on top, chat on bottom; approval banner with allow/deny/auto-approve; settings (LLM endpoint, MCP servers, hotkey, character card).

## Key risks

1. **uinput permissions** (biggest) — /dev/uinput access needs a udev rule or group membership. Mitigation: early spike, setup script, clear diagnostics.
2. **Global hotkey on Wayland** — depends on compositor xdg-desktop-portal support. Mitigation: runtime probe + /dev/input fallback.
3. **Local model tool-calling reliability** — verify LM Studio + qwen3.8 tool calls early; fallback to a JSON-in-text protocol.
4. **Screenshots on GNOME/KDE** — portal may prompt per capture. Mitigation: detect compositor, document, prefer wlroots where possible.

## Agent loop / tool registry (detailed)

### Tool interface (native + MCP-client tools unified)

```ts
interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;   // JSON Schema
  approval: 'none' | 'gated';
  execute(input: any, ctx: ToolContext): Promise<ToolResult>;
}

interface ToolContext {
  pty: PtyManager;
  display: DisplayBackend;
  memory: MemoryClient;
  stop: StopFlag;
  emit: (e: UIEvent) => void;
}

interface ToolResult {
  content: string | ContentPart[];  // text or image parts (screenshots)
  isError?: boolean;                // fed back to LLM for self-correction
}
```

- Registry = `Map<string, Tool>`; `list()` emits OpenAI tool-calling format.
- MCP-client tools wrapped at startup: name prefixed `${server}__${tool.name}`, `execute` delegates to `client.callTool`.
- MCP host exposes the same registry; host calls flow through the same execute + approval gate.

### Loop

- `runTask(userMessage)`: build messages (system prompt + history), then loop up to MAX_STEPS (25).
- Each iteration: check stop flag → LLM chat (streaming, AbortController) → if tool_calls: for each call, check stop flag, pass approval gate if gated, execute with timeout, append tool result → continue. Else final text → done.
- Emergency stop: hotkey sets stop flag + aborts in-flight request. Flag checked at every loop boundary and before every tool call.
- Approval = `await` on a Promise resolved by IPC reply from the UI. Timeout (N s) defaults to deny.
- Auto-approve granularity: exact command match, tool-level, session-wide; in-memory allowlist, optionally persisted.
- Tool errors returned as `isError: true` so the LLM self-corrects.

### Context management

- In-memory conversation; summarize older turns when approaching the context limit.
- Screenshots enter context only when the screenshot tool is called (image content parts).
- System prompt = base + system context (uname, os-release, packages, compositor) + character card + memory recall.

### Concurrency

- One active task at a time. New user message while running: interrupt (default) or queue.

## Phases

M0 scaffold → M1 agent loop + chat → M2 terminal + approval → M3 display backend → M4 emergency stop → M5 system context → M6 MCP client + memory → M7 MCP host → M8 personality → M9 onboarding/setup → M10 integration + docs
