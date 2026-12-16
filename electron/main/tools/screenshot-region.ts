// screenshot_region: capture a specific area or window instead of the full
// desktop (saves context vs. a full 7680x2160 capture).
//
// Registered in createAgent() (index.ts). approval: 'none' (read-only).
//
//   screenshot_region(x?, y?, width?, height?, window_title?) -> { ok, path, width, height }
//
// Behavior:
//  - Reuses the existing capture mechanism (ctx.display.screenshot() — the same
//    grim/portal path as tools/screenshot.ts) to get the full desktop, then
//    crops to the requested region.
//  - (a) Explicit pixel region: pass x, y, width, height.
//  - (b) Window by title: pass window_title — the window matching the title is
//    found and its bounds captured (best-effort via xdotool on X11; on Wayland
//    there is no window-geometry tool, so a clear error directs to pixel coords).
//  - If neither is given, a clear error is returned.
//  - The cropped image is written to a temp file (the returned `path`) and added
//    to the chat's attachments (name + path), like the existing screenshot tool.
//    The image is also returned as an image part so the LLM can see it (the
//    agent loop auto-records it as a context item).
//
// Cropping tries ImageMagick (magick/convert), then ffmpeg, then PIL — the first
// that produces a non-empty output wins.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { ChatAttachmentRef, ContentPart, Tool, ToolContext } from '../../shared/types';

interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotRegionToolsDeps {
  /**
   * Add an attachment ref (name + path) to the current chat so the chat record
   * carries where the image came from. Wired to index.ts.
   */
  addAttachment: (ref: ChatAttachmentRef) => void;
}

const CROP_TIMEOUT_MS = 30_000;
const XDO_TIMEOUT_MS = 10_000;

/** Run a command, resolving with { ok, stdout, stderr } (never rejects). */
function run(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout ? String(stdout) : '',
        stderr: stderr ? String(stderr) : '',
      });
    });
  });
}

/** Read PNG dimensions from a buffer (null if not a PNG / too short). */
function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  // PNG signature is 8 bytes; the IHDR chunk follows: length(4) + 'IHDR'(4) +
  // width(4, big-endian) + height(4, big-endian).
  if (buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** True when the file exists and is non-empty. */
function nonEmpty(p: string): boolean {
  try {
    return fs.existsSync(p) && fs.statSync(p).size > 0;
  } catch {
    return false;
  }
}

/**
 * Crop `fullPath` to `region` and write the result to `outPath`. Tries
 * ImageMagick (magick, then convert), then ffmpeg, then PIL. Returns true on
 * success (a non-empty output file).
 */
async function cropPng(fullPath: string, region: Region, outPath: string): Promise<boolean> {
  // 1. ImageMagick.
  for (const cmd of ['magick', 'convert']) {
    const r = await run(
      cmd,
      [fullPath, '-crop', `${region.width}x${region.height}+${region.x}+${region.y}`, '+repage', outPath],
      CROP_TIMEOUT_MS
    );
    if (r.ok && nonEmpty(outPath)) return true;
  }
  // 2. ffmpeg.
  const ff = await run(
    'ffmpeg',
    ['-y', '-loglevel', 'error', '-i', fullPath, '-vf', `crop=${region.width}:${region.height}:${region.x}:${region.y}`, outPath],
    CROP_TIMEOUT_MS
  );
  if (ff.ok && nonEmpty(outPath)) return true;
  // 3. PIL.
  const py =
    'from PIL import Image\n' +
    `img = Image.open(${JSON.stringify(fullPath)})\n` +
    `box = (${region.x}, ${region.y}, ${region.x + region.width}, ${region.y + region.height})\n` +
    `img.crop(box).save(${JSON.stringify(outPath)})\n`;
  const pil = await run('python3', ['-c', py], CROP_TIMEOUT_MS);
  if (pil.ok && nonEmpty(outPath)) return true;
  return false;
}

/**
 * Best-effort window bounds by title via xdotool (X11 only). Returns null when
 * xdotool is unavailable, finds no matching window, or the geometry cannot be
 * parsed (e.g. on Wayland, where xdotool cannot query window geometry).
 */
async function windowBoundsByTitle(title: string): Promise<Region | null> {
  const search = await run('xdotool', ['search', '--name', title], XDO_TIMEOUT_MS);
  if (!search.ok) return null;
  const ids = search.stdout.trim().split(/\s+/).filter(Boolean);
  if (ids.length === 0) return null;
  // Use the last (most recently focused) matching window.
  const id = ids[ids.length - 1];
  const geo = await run('xdotool', ['getwindowgeometry', id], XDO_TIMEOUT_MS);
  if (!geo.ok) return null;
  const pos = geo.stdout.match(/Position:\s*(-?\d+),\s*(-?\d+)/);
  const size = geo.stdout.match(/Window size:\s*(\d+)x(\d+)/);
  if (!pos || !size) return null;
  return {
    x: Math.max(0, parseInt(pos[1], 10)),
    y: Math.max(0, parseInt(pos[2], 10)),
    width: parseInt(size[1], 10),
    height: parseInt(size[2], 10),
  };
}

/** Clamp a region to the full screenshot bounds (null if it does not intersect). */
function clampRegion(region: Region, full: { width: number; height: number }): Region | null {
  const x = Math.max(0, Math.round(region.x));
  const y = Math.max(0, Math.round(region.y));
  const right = Math.min(full.width, Math.round(region.x + region.width));
  const bottom = Math.min(full.height, Math.round(region.y + region.height));
  const width = right - x;
  const height = bottom - y;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/** Build the screenshot_region tool. */
export function createScreenshotRegionTools(deps: ScreenshotRegionToolsDeps): { screenshotRegionTool: Tool } {
  const screenshotRegionTool: Tool = {
    name: 'screenshot_region',
    description:
      'Capture a specific area of the screen (instead of the full desktop) and return it as an image. ' +
      'Pass either an explicit pixel region (x, y, width, height) OR a window_title to capture that window. ' +
      'Returns {ok, path, width, height} and the cropped image. Use this to see a specific part of the screen ' +
      'without the context cost of a full-screen capture.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Left edge of the region in pixels (with y, width, height).' },
        y: { type: 'number', description: 'Top edge of the region in pixels (with x, width, height).' },
        width: { type: 'number', description: 'Region width in pixels (with x, y, height).' },
        height: { type: 'number', description: 'Region height in pixels (with x, y, width).' },
        window_title: {
          type: 'string',
          description: 'Optional: capture the window whose title matches this (instead of a pixel region).',
        },
      },
      additionalProperties: false,
    },
    approval: 'none',
    async execute(
      input: { x?: number; y?: number; width?: number; height?: number; window_title?: string },
      ctx: ToolContext
    ): Promise<{ content: string | ContentPart[]; isError?: boolean }> {
      const display = ctx.display;
      if (!display) {
        return { content: 'Screenshot tool unavailable: no display backend in this context.', isError: true };
      }
      const caps = display.capabilities();
      if (!caps.screenshot) {
        return { content: caps.screenshotDetail || 'Screenshot is unavailable on this system.', isError: true };
      }

      // Determine the requested region.
      let label = 'region';
      const hasPixel =
        typeof input?.x === 'number' &&
        typeof input?.y === 'number' &&
        typeof input?.width === 'number' &&
        typeof input?.height === 'number';
      const hasTitle = typeof input?.window_title === 'string' && input.window_title.trim().length > 0;
      if (!hasPixel && !hasTitle) {
        return {
          content:
            'screenshot_region needs either a pixel region (x, y, width, height) or a window_title. ' +
            'Pass one of those to capture a specific area.',
          isError: true,
        };
      }
      let region: Region;
      if (hasPixel) {
        region = {
          x: input.x as number,
          y: input.y as number,
          width: input.width as number,
          height: input.height as number,
        };
      } else {
        // hasTitle is true (guaranteed by the guard above).
        label = `window "${input.window_title}"`;
        const found = await windowBoundsByTitle(input.window_title as string);
        if (!found) {
          return {
            content:
              `Could not find the bounds of a window titled "${input.window_title}". ` +
              'On Wayland there is no window-geometry tool available — pass explicit pixel coordinates ' +
              '(x, y, width, height) instead, or use the full-screen screenshot tool.',
            isError: true,
          };
        }
        region = found;
      }

      // Capture the full desktop (reuses the existing grim/portal mechanism).
      let full: Buffer;
      try {
        full = await display.screenshot();
      } catch (e: any) {
        return { content: `Screenshot failed: ${e?.message ?? e}`, isError: true };
      }
      const dims = pngDimensions(full);
      if (!dims) {
        return { content: 'Screenshot did not produce a valid PNG.', isError: true };
      }
      const clamped = clampRegion(region, dims);
      if (!clamped) {
        return {
          content: `The requested region (${region.x},${region.y} ${region.width}x${region.height}) does not ` +
            `intersect the screen (${dims.width}x${dims.height}).`,
          isError: true,
        };
      }

      // Write the full capture to a temp file, crop it, and keep the crop.
      const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'assistant-shot-'));
      const fullPath = path.join(tmpDir, 'full.png');
      const outPath = path.join(tmpDir, 'region.png');
      try {
        await fs.promises.writeFile(fullPath, full);
        const ok = await cropPng(fullPath, clamped, outPath);
        if (!ok) {
          return {
            content:
              'Could not crop the screenshot (no working cropper found — tried ImageMagick, ffmpeg, and PIL). ' +
              'Use the full-screen screenshot tool instead.',
            isError: true,
          };
        }
        const cropped = await fs.promises.readFile(outPath);
        const b64 = cropped.toString('base64');
        const name = `screenshot-${label.replace(/[^a-z0-9]+/gi, '-')}-${Date.now().toString(36)}.png`;
        // Add the cropped image to the chat's attachments (name + path + size).
        deps.addAttachment({ id: 'shot-' + Date.now().toString(36), name, kind: 'image', size: cropped.length, path: outPath });
        const structured = { ok: true, path: outPath, width: clamped.width, height: clamped.height };
        return {
          content: [
            { type: 'text', text: JSON.stringify(structured) },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
          ],
        };
      } finally {
        // Clean up the full capture (keep the crop, which is the attachment).
        try {
          fs.rmSync(fullPath, { force: true });
        } catch {
          /* ignore */
        }
      }
    },
  };

  return { screenshotRegionTool };
}
