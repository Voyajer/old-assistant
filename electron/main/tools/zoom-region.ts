import { Tool } from '../../shared/types';
import { resolveCellRef, zoomScaleFor, clampRect, pngDimensions } from '../aim/grid';
import { renderGridOverlay } from '../aim/render';

/**
 * Precision aiming (design §5.3): zoom_region — capture the full desktop (or
 * reuse a < 3 s TTL cache), crop + upscale the requested cell/range to ~1024 px
 * long side, draw a fresh grid over it, push the frame onto the per-chat zoom
 * stack, and return the image + grid metadata. approval 'none' (read-only).
 */
export const zoomRegionTool: Tool = {
  name: 'zoom_region',
  description:
    'Zoom into a region of the screen for precise aiming. Takes a cell ref ("B3") or range ("C4:E6") ' +
    'in a frame (at:"current" default / "base"), captures that area, magnifies it (~1024 px long side), ' +
    'and returns the image with its OWN grid — each new grid maps back to screen pixels automatically. ' +
    'Use up to 4 levels deep: screenshot → zoom_region → zoom_region → click a small cell. ' +
    'reset:true clears the zoom stack first.',
  inputSchema: {
    type: 'object',
    properties: {
      region: {
        type: 'string',
        description: 'Cell id or range in the frame (e.g. "B3" or "C4:E6").',
      },
      at: {
        type: 'string',
        enum: ['current', 'base'],
        description: "Frame that 'region' refers to (default current).",
      },
      reset: {
        type: 'boolean',
        description: 'Clear the zoom stack first.',
      },
    },
    required: ['region'],
    additionalProperties: false,
  },
  approval: 'none',
  async execute(input: any, ctx) {
    const aim = ctx.aim;
    if (!aim) {
      return { content: 'zoom_region unavailable: no aim state in this context.', isError: true };
    }
    const display = ctx.display;
    if (!display || !display.capabilities().screenshot) {
      return { content: 'zoom_region needs a working screenshot backend.', isError: true };
    }
    const ref = typeof input?.region === 'string' ? input.region.trim() : '';
    if (!ref) return { content: 'zoom_region requires a "region" like "B3" or "C4:E6".', isError: true };
    const at: 'current' | 'base' = input?.at === 'base' ? 'base' : 'current';

    try {
      if (input?.reset === true) aim.reset();
      const frame = aim.frameFor(at);
      const { rect } = resolveCellRef(frame, ref);
      // Clamp into the known capture bounds (defensive).
      const size = aim.getScreenSize();
      const region = size ? clampRect(rect, size.w, size.h) : rect;

      // Fresh full-desktop capture, or the TTL cache (any mouse action invalidates it).
      let png: Buffer;
      const cached = aim.freshCapture();
      if (cached) {
        png = cached.png;
      } else {
        png = await display.screenshot();
        const dims = pngDimensions(png);
        if (!dims) throw new Error('Capture is not a decodable PNG.');
        aim.setCapture(png, dims.width, dims.height);
      }

      // Push the frame first (validates depth/min-size), then render its grid.
      const zoomFrame = aim.pushZoom(region, ref);
      const scale = zoomScaleFor(zoomFrame.region);
      let imagePng: Buffer;
      try {
        const rendered = renderGridOverlay(png, zoomFrame.region, scale, {
          cols: zoomFrame.cols,
          rows: zoomFrame.rows,
          cellX: zoomFrame.cellX,
          cellY: zoomFrame.cellY,
        });
        imagePng = rendered.png;
      } catch (e: any) {
        // Never leave a frame whose image we could not produce.
        aim.frames.pop();
        throw e;
      }

      const imgW = Math.max(1, Math.round(zoomFrame.region.w * scale));
      const imgH = Math.max(1, Math.round(zoomFrame.region.h * scale));
      const structured = {
        ok: true,
        depth: zoomFrame.depth,
        region_screen: zoomFrame.region,
        image: { w: imgW, h: imgH, zoom: Number(scale.toFixed(2)) },
        grid: {
          cols: zoomFrame.cols,
          rows: zoomFrame.rows,
          cell_screen_x: Number(zoomFrame.cellX.toFixed(2)),
          cell_screen_y: Number(zoomFrame.cellY.toFixed(2)),
        },
        parent: frame.label === 'base' ? ref : `${ref} @ depth ${frame.depth}`,
        summary:
          `Zoomed to ${ref} (depth ${frame.depth}) = screen rect x${zoomFrame.region.x} y${zoomFrame.region.y} ` +
          `${zoomFrame.region.w}x${zoomFrame.region.h}. New grid: ${zoomFrame.cols}x${zoomFrame.rows} cells of ~` +
          `${Math.round(zoomFrame.cellX)} screen px each. Region coordinates are stable, but re-verify with a ` +
          'screenshot before clicking if the screen may have changed.',
      };
      return {
        content: [
          { type: 'text', text: JSON.stringify(structured) },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${imagePng.toString('base64')}` } },
        ],
      };
    } catch (e: any) {
      return { content: e?.message ?? String(e), isError: true };
    }
  },
};
