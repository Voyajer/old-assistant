// Precision aiming — per-chat aim state (design §5.1).
//
// A small frame stack that maps cell refs to screen-pixel rectangles. Frames
// store GEOMETRY ONLY (a screen rect + grid dims), never pixels, so a capture
// taken later is always fresh and the math can never go stale. One AimState
// per chat (created in createChatAgent / per group participant); concurrent
// chats never share zoom stacks.

import {
  AimFrame,
  Rect,
  Point,
  adaptiveGrid,
  baseImageScale,
  resolveCellRef,
  cellPoint,
  normalizePoint,
  zoomScaleFor,
} from './grid';

/** Hard cap on the zoom stack (design §5.1: "Max depth: 4"). */
export const MAX_ZOOM_DEPTH = 4;
/** Minimum zoom region side in screen px (design §5.1). */
export const MIN_ZOOM_REGION_PX = 32;
/** A capture may be reused by zoom/resolve for this long (design §5.1). */
export const CAPTURE_TTL_MS = 3000;

interface CaptureCache {
  at: number;
  png: Buffer;
  w: number;
  h: number;
}

export class AimState {
  /** Frame stack; frames[0] is the base (full screen, depth 0). */
  frames: AimFrame[] = [];
  private lastCapture: CaptureCache | null = null;

  // --- frame management ------------------------------------------------------

  /**
   * (Re)register the base (depth 0) frame for a full-screen capture of
   * `w × h` screen px. Zoom frames are kept only when the screen size is
   * unchanged (their regions must stay inside the capture).
   */
  registerBase(w: number, h: number): AimFrame {
    const scale = baseImageScale(w, h);
    const grid = adaptiveGrid(w, h, scale);
    const base: AimFrame = {
      depth: 0,
      region: { x: 0, y: 0, w, h },
      cols: grid.cols,
      rows: grid.rows,
      cellX: grid.cellX,
      cellY: grid.cellY,
      label: 'base',
    };
    const prev = this.frames[0];
    if (!prev || prev.region.w !== w || prev.region.h !== h) {
      // New screen or a resolution change: old zoom regions may be out of
      // bounds — drop them (the agent re-zooms as needed).
      this.frames = [base];
    } else {
      this.frames[0] = base;
    }
    return base;
  }

  /**
   * Push a zoom frame for `region` (screen px) on top of the current frame.
   * `parentRef` is the cell ref that produced the region (for provenance).
   * Throws when the stack is empty, at max depth, or the region is too small.
   */
  pushZoom(region: Rect, parentRef: string): AimFrame {
    const top = this.current();
    if (!top) throw new Error('No screenshot taken yet — call screenshot first.');
    if (top.depth >= MAX_ZOOM_DEPTH) {
      throw new Error(
        `Already at maximum zoom depth ${MAX_ZOOM_DEPTH} — a cell is only a few screen px now. ` +
          'Use resolve_cell to get the center, or click with raw coordinates.'
      );
    }
    if (region.w < MIN_ZOOM_REGION_PX || region.h < MIN_ZOOM_REGION_PX) {
      throw new Error(
        `Region is ${Math.round(region.w)}x${Math.round(region.h)} px — too small to grid; ` +
          'use resolve_cell center or click with raw coordinates.'
      );
    }
    const scale = zoomScaleFor(region);
    const grid = adaptiveGrid(region.w, region.h, scale);
    const frame: AimFrame = {
      depth: top.depth + 1,
      region: {
        x: Math.round(region.x),
        y: Math.round(region.y),
        w: Math.max(1, Math.round(region.w)),
        h: Math.max(1, Math.round(region.h)),
      },
      cols: grid.cols,
      rows: grid.rows,
      cellX: grid.cellX,
      cellY: grid.cellY,
      label: `${parentRef} @ depth ${top.depth}`,
    };
    this.frames.push(frame);
    return frame;
  }

  /** Clear the zoom stack, keeping only the base frame (reset_zoom). */
  reset(): void {
    const base = this.frames[0];
    this.frames = base ? [base] : [];
  }

  current(): AimFrame | null {
    return this.frames[this.frames.length - 1] ?? null;
  }

  base(): AimFrame | null {
    return this.frames[0] ?? null;
  }

  /** Resolve 'current'/'base' to a frame (throws when no screenshot yet). */
  frameFor(at: 'current' | 'base'): AimFrame {
    const f = at === 'base' ? this.base() : this.current();
    if (!f) throw new Error('No screenshot taken yet — call screenshot first.');
    return f;
  }

  // --- capture TTL cache ------------------------------------------------------

  setCapture(png: Buffer, w: number, h: number): void {
    this.lastCapture = { at: Date.now(), png, w, h };
  }

  /** The cached capture when younger than CAPTURE_TTL_MS, else null. */
  freshCapture(): CaptureCache | null {
    const c = this.lastCapture;
    if (c && Date.now() - c.at < CAPTURE_TTL_MS) return c;
    return null;
  }

  /** Invalidate the cache — any mouse/input action may change the screen. */
  invalidate(): void {
    this.lastCapture = null;
  }

  /** Screen size from the base frame / last capture (source of truth). */
  getScreenSize(): { w: number; h: number } | null {
    const b = this.base();
    if (b) return { w: b.region.w, h: b.region.h };
    if (this.lastCapture) return { w: this.lastCapture.w, h: this.lastCapture.h };
    return null;
  }

  // --- approval-prompt enrichment ----------------------------------------------

  /**
   * A human-readable summary for the approval banner when a `mouse` move/click
   * targets a cell ref (design §6.1): "Click left at screen (1666, 555) — cell
   * B3 @ depth 2". Returns null when the call is not a cell-targeted move/click
   * or the ref cannot be resolved (the generic summary is used then).
   */
  mouseApprovalSummary(toolName: string, args: any): string | null {
    if (toolName !== 'mouse') return null;
    const action = typeof args?.action === 'string' ? args.action : '';
    if (action !== 'move' && action !== 'click') return null;
    const cell = typeof args?.cell === 'string' ? args.cell.trim() : '';
    if (!cell) return null;
    try {
      const frame = this.frameFor(args?.at === 'base' ? 'base' : 'current');
      const { rect } = resolveCellRef(frame, cell);
      const p: Point = cellPoint(rect, normalizePoint(args?.point));
      const verb = action === 'click' ? `Click ${args?.button === 'right' ? 'right' : 'left'}` : 'Move';
      return `${verb} at screen (${p.x}, ${p.y}) — cell ${cell} @ depth ${frame.depth}`;
    } catch {
      return null;
    }
  }
}
