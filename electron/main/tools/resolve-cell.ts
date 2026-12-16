import { Tool } from '../../shared/types';
import { resolveCellRef } from '../aim/grid';

/**
 * Precision aiming (design §4.1): resolve_cell — pure math over the per-chat
 * AimState. Maps a cell id ("B3") or range ("C4:E6") in a frame to an exact
 * screen-pixel rectangle + center, without taking a capture. approval 'none'.
 */
export const resolveCellTool: Tool = {
  name: 'resolve_cell',
  description:
    'Resolve a grid cell reference from the aiming system to exact screen pixels (no screenshot needed). ' +
    'ref is a cell id like "B3" or a range like "C4:E6"; at selects the frame: ' +
    '"current" = top of the zoom stack (default), "base" = full screen. ' +
    'Returns the screen-pixel rectangle, its center point, and which frame it was resolved in. ' +
    'Use this to verify exact pixels before a mouse click.',
  inputSchema: {
    type: 'object',
    properties: {
      ref: {
        type: 'string',
        description: 'Cell id ("B3") or range ("C4:E6").',
      },
      at: {
        type: 'string',
        enum: ['current', 'base'],
        description:
          'Which frame to resolve against. "current" = top of the zoom stack (default), "base" = full screen.',
      },
    },
    required: ['ref'],
    additionalProperties: false,
  },
  approval: 'none',
  async execute(input: any, ctx) {
    const aim = ctx.aim;
    if (!aim) {
      return { content: 'resolve_cell unavailable: no aim state in this context.', isError: true };
    }
    const ref = typeof input?.ref === 'string' ? input.ref.trim() : '';
    if (!ref) return { content: 'resolve_cell requires a "ref" like "B3" or "C4:E6".', isError: true };
    const at: 'current' | 'base' = input?.at === 'base' ? 'base' : 'current';
    try {
      const frame = aim.frameFor(at);
      const { rect, center } = resolveCellRef(frame, ref);
      const structured = {
        ok: true,
        frame: { depth: frame.depth, region: frame.region },
        cell: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
        center: { x: center.x, y: center.y },
        summary:
          `Cell ${ref} in ${at === 'base' ? 'base' : 'zoom frame'} depth ${frame.depth} ` +
          `(screen region x${frame.region.x} y${frame.region.y} ${frame.region.w}x${frame.region.h}) = ` +
          `screen rect x${rect.x} y${rect.y} ${rect.w}x${rect.h}; click point (${center.x}, ${center.y}).`,
      };
      return { content: JSON.stringify(structured) };
    } catch (e: any) {
      return { content: e?.message ?? String(e), isError: true };
    }
  },
};
