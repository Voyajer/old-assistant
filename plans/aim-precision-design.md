# Precision Aiming System — Design Document

Status: design only (no implementation). Owner subtask: Architect. Target: an LLM agent that can reliably aim mouse clicks on a Wayland desktop using grid-referenced screenshots and recursive zoom.

---

## 1. Overview

The agent currently sees a raw full-desktop PNG and must guess absolute pixel coordinates — which fails at high resolutions (the codebase itself notes "a full 7680x2160 capture" costs context, [`electron/main/tools/screenshot-region.ts`](electron/main/tools/screenshot-region.ts:2)). This design adds three capabilities:

1. **Grid overlay** — every screenshot the agent sees is rendered with an alphanumeric grid (spreadsheet-style) around its edges: column letters `A..Z, AA..` across the top, row numbers `1..N` down the left. Grid cells are 50–100 screen px.
2. **Coordinate resolution** — a cheap, stateless tool (`resolve_cell`) maps any cell ref (`"B3"`, range `"C4:E6"`) to exact screen-pixel rectangles, relative to either the base (full-screen) frame or the current zoom frame.
3. **Fractal zoom** — `zoom_region` captures any region (by cell ref or raw px), upscales it for legibility, overlays a *new* grid whose cells map back through the parent region, and pushes the frame onto a per-chat zoom stack. Clicks can then be expressed as `(frame, cell)` instead of raw x/y.

All coordinates are **physical screen pixels** in a single global desktop space (the captured image's pixel space). Resolution from cell → screen px happens entirely in the tool layer; the mouse/uinput layers keep their existing absolute-pixel contract unchanged.

```mermaid
flowchart TD
    A[screenshot tool] --> B[AimState base frame depth 0]
    B --> C[agent reads grid and picks rough cell]
    C --> D[zoom_region with cell ref]
    D --> E[AimState pushes frame depth N]
    E --> F[agent refines to a smaller cell]
    F --> G[resolve_cell returns exact screen px plus center]
    G --> H[mouse click accepts raw x y OR cell ref plus frame]
    H --> I[tool layer resolves to screen px]
    I --> J[display.click to uinput or ydotool unchanged]
    J --> K[screenshot again to verify]
```

---

## 2. Current-State Findings

### 2.1 Screenshot capture
- [`electron/main/tools/screenshot.ts`](electron/main/tools/screenshot.ts:47) — `screenshot` tool calls `ctx.display.screenshot()`, gets a **PNG buffer of the full desktop at native resolution** (no scaling, no grid), writes it to a temp dir (`assistant-shot-*`), records an attachment, and returns `{ok, name, path, size}` text plus a `data:image/png;base64` image part.
- [`electron/main/display.ts`](electron/main/display.ts:367) — capture is `grim <file>` on wlroots (native screencopy; captures the **whole virtual desktop**, all outputs), or an xdg-desktop-portal python helper (`scripts/portal-screenshot.py`) on GNOME/KDE. Returns a raw PNG `Buffer`.
- [`electron/main/tools/screenshot-region.ts`](electron/main/tools/screenshot-region.ts:85) — `screenshot_region` captures the full desktop then **crops via external processes** (ImageMagick → ffmpeg → PIL, first success wins). It already contains a hand-rolled `pngDimensions()` header reader ([line 63](electron/main/tools/screenshot-region.ts:63)) and clamps regions to capture bounds. No grid overlay, no zoom state.
- There is **no image library in npm dependencies** — all pixel manipulation today shells out to system binaries.

### 2.2 Mouse / input
- [`electron/main/tools/mouse.ts`](electron/main/tools/mouse.ts:12) — `mouse` tool takes raw absolute `x`, `y` (top-left origin), approval-gated, calls `ctx.display.moveMouse/click/scroll/typeText`.
- [`electron/main/display.ts`](electron/main/display.ts:398) — `moveMouse`/`click` prefer the in-process uinput backend, falling back to `ydotool mousemove --absolute X Y`. Coordinates are rounded to integers.
- [`electron/main/uinput.ts`](electron/main/uinput.ts:213) — absolute virtual mouse via raw `/dev/uinput` writes (koffi FFI for the ioctls). **The ABS_X/ABS_Y ranges are fixed at device creation** from `detectScreen()` ([line 324](electron/main/uinput.ts:324)), which runs `xrandr` and **falls back to 1920×1080** when unavailable. `moveMouse` clamps coordinates into that range ([line 216](electron/main/uinput.ts:216)).
- [`electron/main/systeminfo.ts`](electron/main/systeminfo.ts:164) — the system context block reports total desktop resolution from `xrandr` (e.g. "7680x2160"), confirming multi-monitor virtual-desktop sizing is in play.

### 2.3 Tool plumbing
- [`electron/shared/types.ts`](electron/shared/types.ts:112) — `Tool { name, description, inputSchema, approval, execute(input, ctx) }`; `ToolContext` ([line 135](electron/shared/types.ts:135)) carries `display`, `pty`, `memory`, `contextTools` — a natural home for a new per-chat `aim` state handle.
- [`electron/main/registry.ts`](electron/main/registry.ts:7) — flat `ToolRegistry` map; tools are registered per chat in `buildToolRegistry()` ([`electron/main/index.ts`](electron/main/index.ts:504)). Factory-built tools receive a `ToolBind` closure for chat-scoped state (the pattern used by screenshot attachments, tasks, chats).
- System prompt is assembled in `buildSystemPrompt()` ([`electron/main/index.ts`](electron/main/index.ts:297)) — base instructions first, then persona/memory/context blocks. Agent-facing usage guidance for aiming belongs in the base block.
- Token accounting treats every image part as a flat 1500 tokens ([`electron/main/tokens.ts`](electron/main/tokens.ts:14)) — so oversized full-res captures are under-counted; another reason to downscale before sending images to the model.

### 2.4 Key invariants / risks discovered
- **Coordinate space = captured PNG pixel space.** grim outputs physical pixels of the whole virtual desktop; uinput ABS ranges should match that. The xrandr/1920×1080 fallback in `uinput.ts` is a real mismatch risk on pure Wayland (Xwayland `xrandr` may report only one output, or nothing).
- **No DPR concept on this stack** — Wayland has no separate logical/physical space for input; "scale" only appears when *we* downscale the image for the model. The design keeps an explicit `imageScale` factor so cell math always works in screen px.
- Zoom state must be **region-based, not pixel-based**: a frame stores a screen rect + grid geometry, never image bytes, so re-captures after clicks/mouse moves are always fresh.

---

## 3. Grid Overlay Design

### 3.1 Cell size and label scheme
- **Cell size: target 64 screen px, hard-clamped to [50, 100] screen px**, chosen adaptively so labels stay legible in the *downscaled* image the model actually sees (see 3.2). The last column/row may be partial (grid uses `ceil`).
- **Columns:** `A..Z`, then `AA, AB, …` (Excel-style base-26; index 0 → A, 25 → Z, 26 → AA). Max practical: ZZ = 701 columns — far beyond any screen.
- **Rows:** decimal numbers starting at 1.
- **Cell id grammar:** `[A-Z]{1,2}[1-9][0-9]*` (e.g. `B3`). **Range grammar:** `<cell>:<cell>` (e.g. `C4:E6`), normalized so start ≤ end in both axes.

### 3.2 Display scaling (why we downscale)
Vision models downsample large images to ~1500–2000 px on the long side regardless of what we send; sending a 7680×2160 base64 PNG also bloats context and is under-counted by `tokens.ts`. So:

- `MAX_LONG = 2048` (longest side of the image sent to the model).
- `imageScale s = min(1, MAX_LONG / max(screenW, screenH))`; displayed image is `round(W*s) × round(H*s)` (nearest-neighbor crop-free downscale — see 3.4 for how this is produced without a resampler).

**Adaptive cell rule** (keeps both constraints: 50–100 screen px *and* ≥ ~26 px in the model's view):
```
cols0 = round(W / 64)                      // target 64 screen px
imgCell = (W*s) / cols0                    // cell size in displayed-image px
if imgCell < 26:                           // ultra-wide: too small to read
    cols = max(round((W*s) / 32), floor(W / 100))   // fewer columns, up to 100px cells
else if imgCell > 64:                      // small screen: densify
    cols = min(round(W / 50), round((W*s) / 28))    // down to 50px cells
else:
    cols = cols0
rows = ceil(H / (W / cols))                // square-ish cells; cellH = H/rows
cellScreenX = W / cols   (reported as float, used unrounded in math)
cellScreenY = H / rows
```
Examples: 1920×1080 → s=0.833, ~64px cells, 30 cols × 17 rows, image cell ≈ 53 px (legible). 7680×2160 → s≈0.267, 100px cells, 77 cols × 22 rows, image cell ≈ 26–27 px (readable; deeper precision comes from zoom, which is the whole point of the fractal design).

### 3.3 Layout and rendering
The overlay is drawn **outside** the content by padding a larger canvas — screen pixels are never obscured:

```
+----------------------------------+
| A   B   C   D   E   F  ...       |  <- top gutter (column letters)
+----------------------------------+
| 1 |                              |
| 2 |        SCREEN CONTENT       |  <- content area = scaled screenshot,
| 3 |           (untouched)        |     grid lines drawn on top at low alpha
| ..|                              |
+----------------------------------+
```
- Left gutter width = max row-label width + 8 px padding; top gutter height = font height + 8 px. Gutters filled with solid `#f5f5f5`; content area border 1 px `#999`.
- Grid lines: vertical/horizontal 1 px lines at cell boundaries, color `#000` at alpha ~70/255 (visible on light and dark content). Drawn only inside the content area.
- Labels centered in each gutter slot, color `#111`, bold-ish via 2× horizontal glyph scaling when font scale ≥ 2.
- **Font:** embedded 8×14 bitmap glyphs for `A–Z`, `0–9`, `:`, drawn with integer scaling (`fontPx = clamp(round(imgCell / 3), 12, 42)` → scale factor). No system fonts required → deterministic across machines. (pngjs's built-in 8×16 font is fixed-size and too small at high zoom-out; a tiny embedded raster font is ~150 lines and removes that dependency on pngjs's text API entirely.)

### 3.4 Rendering pipeline in the main process
- Decode the capture PNG with **pngjs** (`PNG.sync.read(buffer)`), manipulate the raw RGBA buffer, re-encode (`PNG.sync.write`).
- Downscale: since we must also crop (zoom frames) and pad (gutters), implement a small **nearest-neighbor sampler** over the decoded buffer (`srcW×srcH → dstW×dstH` crop+scale in one pass). Nearest-neighbor is fine for UI screenshots (text stays crisp-ish, no ringing), is trivially correct, and avoids pulling in a resampling library.
- Zoom frames additionally **upscale** small regions: `zoomScale = clamp(round(1024 / max(regionW*s, regionH*s)), 1, 8)` chosen so the zoomed image's long side lands near ~1024 px — big enough that a new 64px-cell grid yields ≥ ~26 px image cells again. This is what makes recursion legible at any depth.
- Cost: decode + nearest-neighbor pass + re-encode for ≤ 4 Mpx ≈ well under 300 ms on modest hardware; pngjs is pure JS with zero native code.

### 3.5 New dependency: `pngjs`
**Recommendation: add `pngjs` (^7) as the only new dependency.** Justification:
- Pure JavaScript, no native build → no Electron ABI rebuild risk (the project already avoids native builds; `node-pty`/`koffi` are prebuilt).
- Needed for decode+encode in-process. Alternatives considered: *sharp* — excellent but a large native binary with per-Electron-version prebuilds; *jimp* — pure JS but heavier and maintenance-stagnant; *shell out to ImageMagick* (like the existing cropper) — works for crop/scale but text rendering depends on system fonts and adds process-spawn failure modes for what is now a core, always-on path. pngjs is the pragmatic middle: one small dep, fully deterministic.
- `screenshot_region`'s external croppers remain untouched (they work); only the aiming path moves in-process.

---

## 4. Coordinate Resolution Tool Spec

### 4.1 `resolve_cell` (new tool, approval `none`)
Pure math over the AimState — no capture, no image, sub-millisecond. Lets the agent get exact pixels for a cell at any frame without spending a screenshot.

**Input schema:**
```json
{
  "type": "object",
  "properties": {
    "ref": {
      "type": "string",
      "description": "Cell id (\"B3\") or range (\"C4:E6\")."
    },
    "at": {
      "type": "string",
      "enum": ["current", "base"],
      "description": "Which frame to resolve against. \"current\" = top of the zoom stack (default), \"base\" = full screen."
    }
  },
  "required": ["ref"],
  "additionalProperties": false
}
```

**Output (text part, JSON):**
```json
{
  "ok": true,
  "frame": { "depth": 2, "region": { "x": 1500, "y": 400, "w": 640, "h": 480 } },
  "cell": { "x": 1623, "y": 512, "w": 86, "h": 86 },
  "center": { "x": 1666, "y": 555 },
  "summary": "Cell B3 in zoom frame depth 2 (screen region x1500 y400 640x480) = screen rect x1623 y512 86x86; click point (1666, 555)."
}
```
Errors: unknown label (`"QZ9" is out of range — valid columns A..ZZ, rows 1..22 for this frame"`), empty stack with `at=current` and no base yet (`"No screenshot taken yet — call screenshot first"`).

### 4.2 Math (single source of truth)
For frame `F = { region: R, cols, rows }` and cell `(c, r)` (0-based column index, 1-based row number):
```
cellW = R.w / F.cols ; cellH = R.h / F.rows
x0 = floor(R.x + c * cellW) ; y0 = floor(R.y + (r-1) * cellH)
x1 = ceil(R.x + (c+1) * cellW) ; y1 = ceil(R.y + r * cellH)
rect = { x: x0, y: y0, w: max(1, x1-x0), h: max(1, y1-y0) }
center = { x: round((x0+x1)/2), y: round((y0+y1)/2) }
```
Ranges take the min/max over their index spans. The same function is used by `zoom_region` (to find what to capture) and `mouse` (to resolve click targets) — one module, no drift.

---

## 5. Zoom & Fractal Mapping Design

### 5.1 AimState (per chat)
New module `electron/main/aim/state.ts`, exposed on the tool context as `ctx.aim` (added to [`ToolContext`](electron/shared/types.ts:135)). Created per chat in `buildToolRegistry()` ([`electron/main/index.ts`](electron/main/index.ts:504)) so concurrent chats never share zoom stacks; a `start_new_chat` rotation gets a fresh state automatically.

```ts
interface AimFrame {
  depth: number;                 // 0 = base (full screen)
  region: { x: number; y: number; w: number; h: number };  // SCREEN px, global space
  cols: number; rows: number;    // grid geometry of the image that was shown
  cellX: number; cellY: number;  // screen px per cell (float)
  label: string;                 // human label, e.g. "base" or "zoom@B3"
}
interface AimState {
  frames: AimFrame[];            // stack; frames[0] is base
  lastCapture: { at: number; png: Buffer; w: number; h: number } | null;  // TTL cache
  getScreenSize(): { w: number; h: number };   // from last capture (source of truth)
}
```
- **Max depth: 4.** Deeper requests return an error suggesting raw coordinates (by then a cell is a few px and the agent has sub-pixel-level information).
- **Minimum zoom region: 32×32 screen px.** Smaller → error: "region is 18x12 px — too small to grid; use resolve_cell center or click with raw coordinates."
- `zoom_region` pushes a frame; it does **not** pop previous frames (the agent can always go back via `at:"base"` or re-zoom an earlier cell). `screenshot({ reset_zoom: true })` clears the stack to base. The stack is cheap (a few numbers per frame).
- **Screenshots while zoomed:** every capture tool call takes a *fresh full-desktop capture* and crops in-memory to the requested region — frames store regions, never pixels, so nothing goes stale between calls.
- **Capture TTL cache:** `zoom_region`/`resolve_cell` may reuse `lastCapture` if it is < 3 s old (avoids double grim/portal round-trips when the agent screenshots then immediately zooms). Any input action (`mouse`) invalidates the cache.

### 5.2 Mapping back through the parent
Because each frame's `region` is stored in **global screen px** (computed at push time from its parent frame + cell math), mapping a deep cell to screen px never walks the chain at query time — it's one rectangle lookup. The chain exists only for provenance/labels: `"depth 3, zoomed from B7 of depth 2, which was K9 of base"`.

### 5.3 `zoom_region` tool (new, approval `none`)
**Input:**
```json
{
  "type": "object",
  "properties": {
    "region": {
      "type": "string",
      "description": "Cell id or range in the CURRENT zoom frame (e.g. \"B3\" or \"C4:E6\")."
    },
    "at": { "type": "string", "enum": ["current", "base"], "description": "Frame that 'region' refers to (default current)." },
    "reset": { "type": "boolean", "description": "Clear the zoom stack first." }
  },
  "required": ["region"],
  "additionalProperties": false
}
```
**Behavior:** resolve `region` → screen rect; capture full desktop (or TTL cache); crop+upscale to ~1024 px long side; draw the new grid (same adaptive rule, targeting 64px cells of the *zoomed* region); push frame; return image + JSON:
```json
{
  "ok": true,
  "depth": 3,
  "region_screen": { "x": 1623, "y": 512, "w": 86, "h": 86 },
  "image": { "w": 1024, "h": 1024, "zoom": 11.9 },
  "grid": { "cols": 14, "rows": 14, "cell_screen_x": 6.1, "cell_screen_y": 6.1 },
  "parent": "B3 @ depth 2",
  "summary": "Zoomed to cell B3 (depth 2) = screen rect x1623 y512 86x86. New grid: 14x14 cells of ~6 screen px each."
}
```

---

## 6. Click Integration

**Resolution happens in the tool layer** (`tools/mouse.ts`), never in `uinput.ts`/`display.ts` — the display backend keeps its absolute-pixel contract, so ydotool fallback and uinput stay untouched (beyond the screen-size fix in §9).

### 6.1 Extended `mouse` input schema
```json
{
  "type": "object",
  "properties": {
    "action": { "type": "string", "enum": ["move", "click", "scroll", "type"] },
    "x": { "type": "number" },
    "y": { "type": "number" },
    "cell": { "type": "string", "description": "Alternative to x/y: cell id in a frame, e.g. \"B3\"." },
    "at": { "type": "string", "enum": ["current", "base"], "description": "Frame for 'cell' (default current)." },
    "point": { "type": "string", "enum": ["center", "top-left", "top-right", "bottom-left", "bottom-right"], "description": "Which point of the cell to target (default center)." },
    "button": { "type": "string", "enum": ["left", "right"] },
    "scroll": { "type": "number" },
    "text": { "type": "string" },
    "approval_wait_seconds": { "type": "number" }
  },
  "required": ["action"],
  "additionalProperties": false
}
```
- For `move`/`click`: exactly one of `{x,y}` or `{cell, at?}` (validation error if both/neither). The tool resolves via the shared cell math to `(px, py)` and proceeds as today.
- The approval prompt text includes the resolved coordinates *and* the cell ref (`"Click left at screen (1666, 555) — cell B3 @ depth 2"`), so the human approver sees both.
- `scroll`/`type` unchanged (they act at the current cursor position).

### 6.2 `screenshot` tool extension
```json
{ "grid": { "type": "boolean", "description": "Draw the aiming grid (default true)." },
  "reset_zoom": { "type": "boolean" } }
```
Returns image + JSON `{ screen:{w,h}, image:{w,h,scale}, grid:{cols,rows,cell_screen_x,cell_screen_y}, depth:0, summary }`. The base frame is (re)registered in AimState on every full screenshot. `grid:false` restores today's behavior for non-aiming uses.

---

## 7. Agent Workflow Guidance

Text block to append to the base instructions in [`buildSystemPrompt()`](electron/main/index.ts:297):

```
AIMING (click accuracy):
Every screenshot you take has a grid around its edges: column letters A..Z, AA.. across the top; row numbers 1..N down the left. Each cell covers about 50-100 screen pixels.
Workflow for any click:
1. Call screenshot to see the screen with its grid.
2. Identify the target's rough cell (e.g. "B3"). If unsure, zoom in first instead of guessing.
3. Call zoom_region(region:"B3") to get a magnified view with its own grid (each new grid maps back to the screen automatically). Repeat up to 4 levels until the target is clearly inside one small cell.
4. Aim: call mouse(action:"click", cell:"<cell>", at:"current") — or resolve_cell(ref:"<cell>") first if you want to see/verify the exact pixel rectangle before clicking. You may also pass raw x/y from resolve_cell's output.
5. Always take another screenshot after a click to verify the result; if it missed, zoom into the same area and retry with a finer cell.
Rules: never invent coordinates — every x/y you use must come from resolve_cell or a prior tool result. Cells at the grid edge are partial; prefer cells fully inside the image. If a region is too small to zoom (error), click the cell center instead. Use at:"base" to refer back to the full-screen grid at any time.
```

---

## 8. Edge Cases & Risks

| Case | Handling |
|---|---|
| **Multi-monitor** | grim captures the whole virtual desktop into one image; all math is in that global space and uinput ABS ranges cover it (after §9 fix). If capture dimensions ≠ xrandr total, `resolve_cell`/`screenshot` output carries a `warning` field. Per-monitor addressing is out of scope. |
| **HiDPI / fractional scaling** | No logical/physical split exists on this stack — both capture and input are physical px, so `imageScale=1` at the OS level. The only "scale" is our own display downscale, which is tracked explicitly in every frame's metadata. If a future backend introduces DPR, the single place to adjust is the cell math module (§4.2). |
| **uinput ABS range mismatch** (xrandr fallback 1920×1080) | Fixed by §9 task: screen size is taken from the actual capture PNG; uinput device is recreated when it changes. Until then, clicks beyond the detected range are silently clamped — the top accuracy risk found in code review. |
| **Stale zoom after UI changes** | Frames store regions only and every image is a fresh capture, so geometry stays valid; content may move. Mitigation is procedural: workflow step 5 (re-screenshot to verify) plus a `note` in zoom output ("region coordinates are stable, but re-verify before clicking if the screen changed"). |
| **Cells at grid edges** | `rows = ceil(H/cellH)`; partial last column/row render normally and resolve correctly via floor/ceil bounds (§4.2). Prompt guidance steers the agent to interior cells when possible. |
| **Deep zoom into tiny regions** | Hard minimum 32×32 screen px per frame, max depth 4; errors tell the agent to use cell-center clicks or raw coordinates. |
| **Label ambiguity** (e.g. "B13" vs "B1"+"3") | Single-token grammar `[A-Z]{1,2}[0-9]+`; ranges always `cell:cell`. Parser rejects anything else with the valid range for that frame. |
| **Performance / cost** | One extra PNG decode+encode per screenshot (~<300 ms), negligible vs capture time; 3 s capture TTL avoids double captures; images sent to the model are capped at 2048/1024 px long side, *reducing* context bytes vs today's full-res base64. |
| **pngjs decode failure** (portal returns odd PNG) | Fall back to returning the raw capture with a `warning` and no grid (agent can still use raw coordinates); never block the screenshot on overlay errors. |
| **Portal permission prompt** on first GNOME/KDE capture | Unchanged from today; documented in tool description already. |

---

## 9. Implementation Breakdown (for Code mode)

Ordered tasks; each is independently reviewable. No task modifies files outside its list.

1. **Add dependency.** `package.json` — add `"pngjs": "^7"` to dependencies (+ `@types/pngjs` not needed; pngjs ships types? verify — if not, add a small local `declarations/pngjs.d.ts`). Run install.
2. **Grid math module.** New `electron/main/aim/grid.ts` — label encode/decode (base-26 cols, numeric rows), cell/range parsing, `resolveCell(frame, ref)` → screen rect + center (§4.2), adaptive grid sizing (§3.2), validation errors with frame bounds in messages. Pure functions, no I/O.
3. **Render module.** New `electron/main/aim/render.ts` — pngjs decode; nearest-neighbor crop+scale; gutter padding; grid lines; embedded 8×14 bitmap font (A–Z, 0–9, `:`) with integer scaling; returns `{ png: Buffer, gridMeta }`. Export a pure `renderGrid(pngBuf, screenW, screenH, region, gridMeta)` for reuse by both screenshot and zoom.
4. **Aim state.** New `electron/main/aim/state.ts` — `AimFrame`/`AimState` (§5.1), push/reset/max-depth/min-region rules, TTL capture cache, invalidation hook.
5. **Wire state into context.** [`electron/shared/types.ts`](electron/shared/types.ts:135) — add optional `aim?: AimState` to `ToolContext`; [`electron/main/index.ts`](electron/main/index.ts:504) — create one per chat in `buildToolRegistry()` and pass via ToolContext construction; register the mouse invalidation hook.
6. **Extend screenshot tool.** [`electron/main/tools/screenshot.ts`](electron/main/tools/screenshot.ts:27) — `grid` (default true) + `reset_zoom` inputs; render overlay via module 3; register base frame; return structured metadata JSON (§6.2); keep attachment behavior.
7. **Zoom tool.** New `electron/main/tools/zoom-region.ts` — `zoom_region` per §5.3 (fresh capture or TTL cache, in-process crop+upscale via modules 2–3, push frame, image + JSON output). Register in [`buildToolRegistry`](electron/main/index.ts:504).
8. **Resolve tool.** New `electron/main/tools/resolve-cell.ts` — `resolve_cell` per §4.1 (pure math, no capture). Register in [`buildToolRegistry`](electron/main/index.ts:504).
9. **Extend mouse tool.** [`electron/main/tools/mouse.ts`](electron/main/tools/mouse.ts:21) — add `cell`/`at`/`point` inputs, validation (exactly one of x/y vs cell), resolution via module 2, include resolved coords + cell ref in the approval prompt text and result message.
10. **Fix uinput screen size.** [`electron/main/uinput.ts`](electron/main/uinput.ts:324) — add `setScreenSize(w,h)` that recreates the device when ranges change; [`electron/main/display.ts`](electron/main/display.ts:367) — after each successful capture, compare PNG dims to the backend's known size and push updates (and expose in `DisplayBackend` via a small optional method or callback). This removes the 1920×1080 fallback risk for real multi-monitor setups.
11. **System prompt guidance.** [`electron/main/index.ts`](electron/main/index.ts:302) — append the §7 aiming block to the base instructions array.
12. **Self-test script.** New `scripts/aim-selftest.js` (plain node, no test framework in this repo) — exercises grid math round-trips (cell→rect→label), renders a synthetic 1920×1080 and 7680×2160 image with the overlay to `/tmp` for visual inspection, and prints the cell sizes chosen by the adaptive rule.
13. **Manual verification checklist** (no CI in repo): take screenshot → confirm grid legible; `resolve_cell` B3 matches visible grid; `zoom_region` twice; `mouse click cell:...` lands on target at 1080p and (if available) multi-monitor; approval prompt shows resolved coords.

Dependencies between tasks: 2 → 3,4,7,8,9; 4 → 5 → 6,7,9; 10 is independent; 11, 12, 13 last.

---

## 10. Out of Scope
- Drag-and-drop / right-drag gestures (mouse tool stays move/click/scroll/type).
- Per-monitor capture or window-manager integration (xdotool window geometry remains a separate `screenshot_region` feature).
- OCR-based target detection — the design is deliberately "agent looks at pixels", not template matching.
- Persisting zoom state across app restarts (per-chat, in-memory only).
