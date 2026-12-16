// Precision aiming — grid math (pure functions, no I/O).
//
// Implements the coordinate system from plans/aim-precision-design.md:
// base-26 column labels (A..Z, then AA..ZZ), decimal rows, cell/range parsing,
// adaptive grid sizing (§3.2), and cell → screen-pixel resolution (§4.2).
// This module is the SINGLE SOURCE OF TRUTH for the math — resolve_cell,
// zoom_region and mouse all resolve through it so they can never drift.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

/** Grid geometry of a frame's displayed image (design §5.1). */
export interface GridGeometry {
  cols: number;
  rows: number;
  /** Screen px per cell along X / Y (float — used unrounded in the math). */
  cellX: number;
  cellY: number;
}

/** A frame on the aim stack: a screen-space region + the grid shown for it. */
export interface AimFrame {
  /** 0 = base (full screen); 1..4 = zoom levels. */
  depth: number;
  /** SCREEN px, global desktop space (the captured image's pixel space). */
  region: Rect;
  cols: number;
  rows: number;
  cellX: number;
  cellY: number;
  /** Human label, e.g. "base" or "B3 @ depth 2". */
  label: string;
}

/** Longest side of the image sent to the model for a BASE frame (§3.2). */
export const BASE_MAX_LONG = 2048;
/** Target long side for ZOOM frames (§3.4 / §5.3). */
export const ZOOM_TARGET_LONG = 1024;

// --- column labels (base-26, Excel-style) ----------------------------------

/** 0 → 'A', 25 → 'Z', 26 → 'AA', … (max practical: ZZ = 701). */
export function colToLabel(index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new Error(`bad column index ${index}`);
  let s = '';
  let n = index;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/** 'A' → 0, 'Z' → 25, 'AA' → 26, … null when the label is not valid. */
export function labelToCol(label: string): number | null {
  if (!/^[A-Z]{1,3}$/.test(label)) return null;
  let n = 0;
  for (const ch of label) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Human label for a cell: col is 0-based, row is 1-based ("B3"). */
export function cellLabel(col: number, row: number): string {
  return `${colToLabel(col)}${row}`;
}

// --- ref parsing -----------------------------------------------------------

/** Parse a single cell id ("B3") → { col (0-based), row (1-based) } or null. */
export function parseCellRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Z]{1,2})([1-9][0-9]*)$/.exec(ref.trim());
  if (!m) return null;
  const col = labelToCol(m[1]);
  if (col === null || col > 701) return null; // ZZ max — far beyond any screen
  return { col, row: parseInt(m[2], 10) };
}

/**
 * Parse a cell id or range ("C4:E6") → normalized index span (start ≤ end on
 * both axes) or null. Grammar: `[A-Z]{1,2}[1-9][0-9]*(:[A-Z]{1,2}[1-9][0-9]*)?`.
 */
export function parseRegionRef(ref: string): { c0: number; r0: number; c1: number; r1: number } | null {
  const t = ref.trim();
  if (t.includes(':')) {
    // Exactly two parts — a third colon ("A1:B2:C3") is not valid grammar.
    const parts = t.split(':');
    if (parts.length !== 2) return null;
    const p1 = parseCellRef(parts[0] ?? '');
    const p2 = parseCellRef(parts[1] ?? '');
    if (!p1 || !p2) return null;
    return {
      c0: Math.min(p1.col, p2.col),
      r0: Math.min(p1.row, p2.row),
      c1: Math.max(p1.col, p2.col),
      r1: Math.max(p1.row, p2.row),
    };
  }
  const p = parseCellRef(t);
  return p ? { c0: p.col, r0: p.row, c1: p.col, r1: p.row } : null;
}

// --- adaptive grid sizing (design §3.2) ------------------------------------

/** Downscale factor for the base frame: min(1, 2048 / long side). */
export function baseImageScale(screenW: number, screenH: number): number {
  const long = Math.max(screenW, screenH);
  return Math.min(1, BASE_MAX_LONG / long);
}

/**
 * Choose the grid geometry for a frame of `frameW × frameH` screen px that
 * will be displayed at `displayScale` displayed-px per screen-px.
 *
 * displayScale ≤ 1 (base frames / large crops): target ~64 SCREEN px cells,
 * hard-clamped toward [50, 100] screen px, with a legibility floor of ~26
 * displayed px — the §3.2 formula verbatim.
 *
 * displayScale > 1 (zoomed regions): the region is already magnified, so
 * target ~64 DISPLAYED px cells instead — that keeps every level of the
 * fractal zoom equally legible (§5.3: "targeting 64px cells of the zoomed
 * region").
 */
export function adaptiveGrid(frameW: number, frameH: number, displayScale: number): GridGeometry {
  const imgW = Math.max(1, Math.round(frameW * displayScale));
  const imgH = Math.max(1, Math.round(frameH * displayScale));

  let cols: number;
  if (displayScale <= 1) {
    // Base-frame rule (§3.2): target 64 screen px cells.
    const cols0 = Math.max(1, Math.round(frameW / 64));
    const imgCell = imgW / cols0; // cell size in displayed-image px
    if (imgCell < 26) {
      // ultra-wide: too small to read — fewer columns (up to 100 px cells)
      cols = Math.max(1, Math.max(Math.round(imgW / 32), Math.floor(frameW / 100)));
    } else if (imgCell > 64) {
      // small screen: densify (down to 50 px cells)
      cols = Math.max(1, Math.min(Math.round(frameW / 50), Math.round(imgW / 28)));
    } else {
      cols = cols0;
    }
  } else {
    // Zoom frame: target ~64 displayed px per cell.
    cols = Math.max(1, Math.round(imgW / 64));
  }
  cols = Math.max(1, Math.min(cols, Math.floor(frameW)));
  if (displayScale <= 1) {
    // Hard-clamp the base-frame cell size to [50, 100] screen px (design §3.1).
    // The formula above targets this band, but its ultra-wide branch can
    // overshoot by a pixel or two — nudge the column count back inside it.
    const cx = frameW / cols;
    if (cx > 100) cols = Math.min(Math.floor(frameW), Math.ceil(frameW / 100));
    else if (cx < 50) cols = Math.max(1, Math.floor(frameW / 50));
  }

  const cellX = frameW / cols;
  let rows: number;
  if (displayScale <= 1) {
    // Square-ish cells (§3.2): rows = ceil(H / (W / cols)).
    rows = Math.max(1, Math.ceil(frameH / cellX));
  } else {
    rows = Math.max(1, Math.round(imgH / 64));
  }
  rows = Math.max(1, Math.min(rows, Math.floor(frameH)));

  return { cols, rows, cellX, cellY: frameH / rows };
}

/**
 * Scale factor for a zoom region so the displayed image's long side lands
 * near ~1024 px (§3.4). Capped at 16 so nearest-neighbor upscaling of tiny
 * regions stays sane — note: the design's clamp(…,1,8) contradicts its own
 * §5.3 example (86 px region → 1024 px image = 11.9×); 16 matches the
 * example while still bounding pixelation. See completion summary.
 */
export function zoomScaleFor(region: Rect): number {
  const long = Math.max(region.w, region.h);
  if (long <= 0) return 1;
  return Math.min(16, Math.max(1, Math.round(ZOOM_TARGET_LONG / long)));
}

// --- cell → screen-px resolution (design §4.2 — single source of truth) ----

/**
 * Resolve a cell id / range in `frame` to a screen-pixel rect + center.
 * Throws (with the frame's valid bounds in the message) when the ref is not
 * parseable or falls outside the frame's grid.
 */
export function resolveCellRef(
  frame: AimFrame,
  ref: string
): { rect: Rect; center: Point; span: { c0: number; r0: number; c1: number; r1: number } } {
  const span = parseRegionRef(ref);
  if (!span) {
    throw new Error(
      `"${ref}" is not a valid cell or range. Valid cells for this frame: columns ` +
        `${colToLabel(0)}..${colToLabel(frame.cols - 1)}, rows 1..${frame.rows} (e.g. "${cellLabel(1, 3)}", ` +
        `or a range like "C4:E6").`
    );
  }
  if (span.c0 >= frame.cols || span.r0 > frame.rows || span.c1 >= frame.cols || span.r1 > frame.rows) {
    throw new Error(
      `"${ref}" is out of range — valid columns ${colToLabel(0)}..${colToLabel(frame.cols - 1)}, ` +
        `rows 1..${frame.rows} for this frame.`
    );
  }
  const R = frame.region;
  const cellW = R.w / frame.cols;
  const cellH = R.h / frame.rows;
  const x0 = Math.floor(R.x + span.c0 * cellW);
  const y0 = Math.floor(R.y + (span.r0 - 1) * cellH);
  const x1 = Math.ceil(R.x + (span.c1 + 1) * cellW);
  const y1 = Math.ceil(R.y + span.r1 * cellH);
  const rect: Rect = { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  const center: Point = { x: Math.round((x0 + x1) / 2), y: Math.round((y0 + y1) / 2) };
  return { rect, center, span };
}

export type CellPoint = 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

/** Coerce an unknown value to a CellPoint (default "center"). */
export function normalizePoint(v: unknown): CellPoint {
  return v === 'top-left' || v === 'top-right' || v === 'bottom-left' || v === 'bottom-right' ? v : 'center';
}

/** Pick the targeted point of a cell rect (for mouse clicks). */
export function cellPoint(rect: Rect, which: CellPoint): Point {
  switch (which) {
    case 'top-left':
      return { x: rect.x, y: rect.y };
    case 'top-right':
      return { x: rect.x + rect.w - 1, y: rect.y };
    case 'bottom-left':
      return { x: rect.x, y: rect.y + rect.h - 1 };
    case 'bottom-right':
      return { x: rect.x + rect.w - 1, y: rect.y + rect.h - 1 };
    case 'center':
    default:
      return { x: Math.round((rect.x * 2 + rect.w) / 2), y: Math.round((rect.y * 2 + rect.h) / 2) };
  }
}

// --- small shared helpers ---------------------------------------------------

/** Read width/height from a PNG buffer's IHDR chunk (null when not a PNG). */
export function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Clamp a screen rect into the capture bounds (defensive). */
export function clampRect(r: Rect, w: number, h: number): Rect {
  const x = Math.max(0, Math.min(w - 1, Math.round(r.x)));
  const y = Math.max(0, Math.min(h - 1, Math.round(r.y)));
  return { x, y, w: Math.max(1, Math.min(r.w, w - x)), h: Math.max(1, Math.min(r.h, h - y)) };
}
