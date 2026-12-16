import { Tool } from '../../shared/types';
import { APPROVAL_WAIT_SECONDS_PROPERTY } from '../permissions';
import { resolveCellRef, cellPoint, normalizePoint } from '../aim/grid';

/**
 * M3: mouse tool. Controls the user's REAL mouse/keyboard via ydotool/uinput.
 * Approval-gated: it moves the real cursor, so every call goes through the
 * approval banner (allow / deny / auto-approve).
 *
 * Coordinates are absolute screen pixels (top-left origin). The LLM should
 * call the screenshot tool first to see where to click.
 *
 * Precision aiming (design §6.1): move/click also accept a grid cell ref
 * (`cell`, optional `at` frame + `point`) as an alternative to raw x/y — the
 * tool layer resolves it to screen px via the shared aim math, so uinput /
 * ydotool keep their absolute-pixel contract unchanged. Every successful
 * action invalidates the per-chat capture cache (the screen may have changed).
 */
export const mouseTool: Tool = {
  name: 'mouse',
  description:
    'Control the real mouse and keyboard. Coordinates are absolute screen pixels (top-left = 0,0). ' +
    'Actions: "move" (x, y) moves the cursor; "click" (x, y, button=left|right) moves then clicks; ' +
    '"scroll" (scroll=dy, positive = down) scrolls the wheel at the current position; ' +
    '"type" (text) types a string at the current focus. ' +
    'For move/click you may pass a grid cell instead of x/y: cell="B3" (optionally with at:"current"|"base" and ' +
    'point=center|top-left|top-right|bottom-left|bottom-right) — the cell is resolved to screen pixels from the ' +
    'latest screenshot/zoom. IMPORTANT: use the screenshot tool first to see the screen and pick a cell or ' +
    'coordinates, and take another screenshot after to verify the result. This moves the user\'s real cursor.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['move', 'click', 'scroll', 'type'],
        description: 'The action to perform.',
      },
      x: { type: 'number', description: 'Absolute X pixel (for move/click).' },
      y: { type: 'number', description: 'Absolute Y pixel (for move/click).' },
      cell: {
        type: 'string',
        description: 'Alternative to x/y for move/click: a grid cell id from the latest screenshot/zoom, e.g. "B3".',
      },
      at: {
        type: 'string',
        enum: ['current', 'base'],
        description: "Frame that 'cell' refers to (default current).",
      },
      point: {
        type: 'string',
        enum: ['center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'],
        description: "Which point of the cell to target (default center).",
      },
      button: {
        type: 'string',
        enum: ['left', 'right'],
        description: 'Mouse button for click (default: left).',
      },
      scroll: {
        type: 'number',
        description: 'Wheel delta for scroll (positive = down, negative = up).',
      },
      text: { type: 'string', description: 'String to type (for type).' },
      approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
    },
    required: ['action'],
    additionalProperties: false,
  },
  approval: 'gated',
  async execute(input: any, ctx) {
    const display = ctx.display;
    if (!display) {
      return { content: 'Mouse tool unavailable: no display backend in this context.', isError: true };
    }
    const caps = display.capabilities();
    if (!caps.input) {
      return { content: caps.inputDetail || 'Mouse/keyboard input is unavailable on this system.', isError: true };
    }

    const action = typeof input?.action === 'string' ? input.action : '';
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

    try {
      switch (action) {
        case 'move':
        case 'click': {
          // Exactly one of {x,y} or {cell} (design §6.1).
          const x = num(input?.x);
          const y = num(input?.y);
          const cell = typeof input?.cell === 'string' ? input.cell.trim() : '';
          let px: number;
          let py: number;
          let targetNote = '';
          if (x !== null && y !== null) {
            if (cell) {
              return { content: 'Pass exactly one of x/y or cell — not both.', isError: true };
            }
            px = x;
            py = y;
          } else if (cell) {
            const aim = ctx.aim;
            if (!aim) {
              return {
                content: 'Cell targeting needs the aiming system (no aim state in this context). Use raw x/y.',
                isError: true,
              };
            }
            try {
              const frame = aim.frameFor(input?.at === 'base' ? 'base' : 'current');
              const { rect } = resolveCellRef(frame, cell);
              const p = cellPoint(rect, normalizePoint(input?.point));
              px = p.x;
              py = p.y;
              targetNote = ` (cell ${cell} @ depth ${frame.depth})`;
            } catch (e: any) {
              return { content: e?.message ?? String(e), isError: true };
            }
          } else {
            return {
              content: `${action} requires either numeric "x" and "y", or a grid "cell" from the latest screenshot.`,
              isError: true,
            };
          }

          if (action === 'move') {
            await display.moveMouse(px, py);
            // Any input action may change the screen — drop the capture cache.
            ctx.aim?.invalidate();
            return { content: `Moved cursor to (${Math.round(px)}, ${Math.round(py)})${targetNote}.` };
          }
          const button = input?.button === 'right' ? 'right' : 'left';
          await display.click(px, py, button);
          ctx.aim?.invalidate();
          return { content: `Clicked ${button} at (${Math.round(px)}, ${Math.round(py)})${targetNote}.` };
        }
        case 'scroll': {
          const dy = num(input?.scroll);
          if (dy === null) return { content: 'scroll requires numeric "scroll" (positive = down).', isError: true };
          await display.scroll(dy);
          ctx.aim?.invalidate();
          return { content: `Scrolled ${dy > 0 ? 'down' : 'up'} by ${Math.abs(Math.round(dy))}.` };
        }
        case 'type': {
          const text = typeof input?.text === 'string' ? input.text : '';
          if (!text) return { content: 'type requires a non-empty "text" string.', isError: true };
          await display.typeText(text);
          ctx.aim?.invalidate();
          return { content: `Typed ${text.length} character(s).` };
        }
        default:
          return { content: `Unknown action "${action}". Use move, click, scroll, or type.`, isError: true };
      }
    } catch (e: any) {
      return { content: `Mouse action failed: ${e?.message ?? e}`, isError: true };
    }
  },
};
