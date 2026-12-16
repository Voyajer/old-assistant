import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChatAttachmentRef, Tool } from '../../shared/types';
import { nextAttachmentId } from '../attachments';
import { baseImageScale, adaptiveGrid, pngDimensions } from '../aim/grid';
import { renderGridOverlay } from '../aim/render';

/**
 * M3: screenshot tool. Captures the current desktop and returns it as an
 * image content part so the LLM can actually see the screen. Read-only, so
 * approval is 'none'.
 *
 * Item 11: the capture is written to a temp file and recorded in the chat's
 * attachments (name + path + size) via deps.addAttachment, so the chat record
 * carries where the image came from. The tool result also carries a short text
 * part with the path so the assistant can see it directly (no list_context).
 *
 * Precision aiming (design §6.2): the capture is downscaled to <= 2048 px long
 * side and rendered with an alphanumeric grid overlay (grid:true, the default)
 * so the model can aim by cell ref instead of guessing pixels. The base frame
 * is (re)registered in the per-chat AimState on every full screenshot;
 * reset_zoom clears the zoom stack first. The attachment always stores the RAW
 * full-resolution capture (the durable source); only the image sent to the
 * model is downscaled/overlaid. grid:false restores today's raw behavior.
 */
export interface ScreenshotToolsDeps {
  /**
   * Add an attachment ref (name + path) to the current chat so the chat record
   * carries where the content came from. Wired to index.ts (pushes to
   * currentChat.attachments + schedules a save).
   */
  addAttachment: (ref: ChatAttachmentRef) => void;
}

/** Build the screenshot tool. */
export function createScreenshotTool(deps: ScreenshotToolsDeps): { screenshotTool: Tool } {
  const screenshotTool: Tool = {
    name: 'screenshot',
    description:
      'Capture the current desktop screen as an image and return it so you can see it. ' +
      'Use this to see what is on screen before and after GUI actions (clicking, typing, opening apps). ' +
      'By default the image carries a grid around its edges (columns A..Z/AA.. across the top, rows 1..N down ' +
      'the left; each cell ~50-100 screen px) — use it with zoom_region / resolve_cell / mouse(cell=...) to aim precisely. ' +
      'Set grid:false for a plain screenshot, or reset_zoom:true to clear any active zoom stack. ' +
      'Returns the screenshot as an image you can view. ' +
      'On GNOME/KDE the compositor may show a permission prompt for the first capture — that is expected.',
    inputSchema: {
      type: 'object',
      properties: {
        grid: {
          type: 'boolean',
          description: 'Draw the aiming grid overlay (default true).',
        },
        reset_zoom: {
          type: 'boolean',
          description: 'Clear the zoom stack first (back to the full-screen frame).',
        },
      },
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input, ctx) {
      const display = ctx.display;
      if (!display) {
        return { content: 'Screenshot tool unavailable: no display backend in this context.', isError: true };
      }
      const caps = display.capabilities();
      if (!caps.screenshot) {
        return { content: caps.screenshotDetail || 'Screenshot is unavailable on this system.', isError: true };
      }
      const grid = input?.grid !== false; // default true
      try {
        const png = await display.screenshot();
        const dims = pngDimensions(png);
        if (!dims) throw new Error('Capture is not a decodable PNG.');

        // Item 11: write the RAW capture to a temp file so the chat record
        // carries a real path (the durable source for reload/re-inject).
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'assistant-shot-'));
        const outPath = path.join(tmpDir, 'screenshot-' + Date.now().toString(36) + '.png');
        await fs.promises.writeFile(outPath, png);
        const id = nextAttachmentId();
        const name = path.basename(outPath);
        deps.addAttachment({ id, name, kind: 'image', size: png.length, path: outPath });

        // Precision aiming: (re)register the base frame + cache the capture.
        let imageToSend: Buffer = png;
        const structured: Record<string, unknown> = { ok: true, name, path: outPath, size: png.length, attachmentId: id };
        if (ctx.aim) {
          const aim = ctx.aim;
          if (input?.reset_zoom === true) aim.reset();
          const hadZooms = aim.frames.length > 1;
          const base = aim.registerBase(dims.width, dims.height);
          aim.setCapture(png, dims.width, dims.height);
          structured.screen = { w: dims.width, h: dims.height };
          structured.depth = 0;
          if (grid) {
            const scale = baseImageScale(dims.width, dims.height);
            const g = adaptiveGrid(dims.width, dims.height, scale);
            try {
              imageToSend = renderGridOverlay(png, base.region, scale, g).png;
              structured.image = { w: Math.round(dims.width * scale), h: Math.round(dims.height * scale), scale: Number(scale.toFixed(4)) };
              structured.grid = {
                cols: g.cols,
                rows: g.rows,
                cell_screen_x: Number(g.cellX.toFixed(2)),
                cell_screen_y: Number(g.cellY.toFixed(2)),
              };
            } catch (e: any) {
              // Never block the screenshot on overlay errors (design §8): fall
              // back to the raw image with a warning.
              structured.warning = `Grid overlay failed (${e?.message ?? e}); returning the raw capture — use raw coordinates.`;
            }
          } else {
            structured.image = { w: dims.width, h: dims.height, scale: 1 };
          }
          if (hadZooms && aim.frames.length <= 1) {
            structured.warning = 'Screen size changed since the last capture — the zoom stack was reset to the full-screen frame.';
          }
          const gridMeta = structured.grid as { cols: number; rows: number } | undefined;
          structured.summary =
            `Full screen ${dims.width}x${dims.height} captured` +
            (gridMeta
              ? `; grid of ${gridMeta.cols}x${gridMeta.rows} cells (~${Math.round(base.cellX)} px each).`
              : '; no grid.');
        }

        return {
          content: [
            { type: 'text', text: JSON.stringify(structured) },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${imageToSend.toString('base64')}` } },
          ],
        };
      } catch (e: any) {
        return { content: `Screenshot failed: ${e?.message ?? e}`, isError: true };
      }
    },
  };

  return { screenshotTool };
}
