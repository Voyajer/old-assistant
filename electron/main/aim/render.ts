// Precision aiming — grid overlay rendering (pngjs, in-process).
//
// Decodes a capture PNG, crops + nearest-neighbor-scales the requested screen
// region to its displayed size, pads gutters for the column/row labels, draws
// low-alpha grid lines over the content, and re-encodes. No system fonts — an
// embedded 8x14 bitmap font (A-Z, 0-9, ':') is scaled with integer factors so
// the output is deterministic across machines (design §3.3 / §3.4).
//
// One function serves both frame kinds: pass region = full screen + a
// downscale (<=1) for the base frame, or region = a sub-rect + an upscale
// (>=1) for a zoom frame. The grid geometry is supplied by adaptiveGrid().

import { PNG } from 'pngjs';
import { Rect, GridGeometry, colToLabel } from './grid';

export interface RenderResult {
  /** The final overlay PNG (gutters + content + grid lines). */
  png: Buffer;
  width: number;
  height: number;
}

const FONT_W = 8;
const FONT_H = 14;

// Embedded 8x14 bitmap font. Each glyph is 14 rows of 8 '1'/'0' chars (row 0
// and 13 are blank padding; most glyphs draw in rows 1..12). Only the glyphs
// the grid needs: A-Z, 0-9, ':'.
const FONT: Record<string, string[]> = {
  A: [
    '00000000', '00111100', '01100110', '01100110', '01100110', '11111111',
    '11000011', '11000011', '11000011', '11000011', '11000011', '11000011',
    '00000000', '00000000',
  ],
  B: [
    '00000000', '11111100', '11000110', '11000110', '11000110', '11111100',
    '11000110', '11000110', '11000110', '11000110', '11000110', '11111100',
    '00000000', '00000000',
  ],
  C: [
    '00000000', '00111100', '01100110', '11000000', '11000000', '11000000',
    '11000000', '11000000', '11000000', '11000000', '11000000', '01100110',
    '00111100', '00000000',
  ],
  D: [
    '00000000', '11111100', '11000110', '11000110', '11000110', '11000110',
    '11000110', '11000110', '11000110', '11000110', '11000110', '11111100',
    '00000000', '00000000',
  ],
  E: [
    '00000000', '11111111', '11000000', '11000000', '11000000', '11111100',
    '11000000', '11000000', '11000000', '11000000', '11000000', '11111111',
    '00000000', '00000000',
  ],
  F: [
    '00000000', '11111111', '11000000', '11000000', '11000000', '11111100',
    '11000000', '11000000', '11000000', '11000000', '11000000', '11000000',
    '00000000', '00000000',
  ],
  G: [
    '00000000', '00111100', '01100110', '11000000', '11000000', '11000000',
    '11011110', '11000110', '11000110', '11000110', '11000110', '01100110',
    '00111100', '00000000',
  ],
  H: [
    '00000000', '11000011', '11000011', '11000011', '11000011', '11111111',
    '11000011', '11000011', '11000011', '11000011', '11000011', '11000011',
    '00000000', '00000000',
  ],
  I: [
    '00000000', '00111100', '00011000', '00011000', '00011000', '00011000',
    '00011000', '00011000', '00011000', '00011000', '00011000', '00111100',
    '00000000', '00000000',
  ],
  J: [
    '00000000', '00111110', '00001100', '00001100', '00001100', '00001100',
    '00001100', '00001100', '00001100', '01101100', '01101100', '00111000',
    '00000000', '00000000',
  ],
  K: [
    '00000000', '11000110', '11001100', '11011000', '11110000', '11011000',
    '11001100', '11000110', '11000000', '11000000', '11000000', '11000000',
    '00000000', '00000000',
  ],
  L: [
    '00000000', '11000000', '11000000', '11000000', '11000000', '11000000',
    '11000000', '11000000', '11000000', '11000000', '11000000', '11111111',
    '00000000', '00000000',
  ],
  M: [
    '00000000', '11000011', '11100111', '11111111', '11011011', '11000011',
    '11000011', '11000011', '11000011', '11000011', '11000011', '11000011',
    '00000000', '00000000',
  ],
  N: [
    '00000000', '11000011', '11100011', '11110011', '11011011', '11001111',
    '11000011', '11000011', '11000011', '11000011', '11000011', '11000011',
    '00000000', '00000000',
  ],
  O: [
    '00000000', '00111100', '01100110', '11000011', '11000011', '11000011',
    '11000011', '11000011', '11000011', '11000011', '11000011', '01100110',
    '00111100', '00000000',
  ],
  P: [
    '00000000', '11111100', '11000110', '11000110', '11000110', '11000110',
    '11111100', '11000000', '11000000', '11000000', '11000000', '11000000',
    '00000000', '00000000',
  ],
  Q: [
    '00000000', '00111100', '01100110', '11000011', '11000011', '11000011',
    '11000011', '11000011', '11000011', '11000111', '01101110', '00111100',
    '00001100', '00000000',
  ],
  R: [
    '00000000', '11111100', '11000110', '11000110', '11000110', '11000110',
    '11111100', '11011000', '11001100', '11000110', '11000011', '11000000',
    '00000000', '00000000',
  ],
  S: [
    '00000000', '01111100', '11000110', '11000000', '11000000', '11000000',
    '01111100', '00000110', '00000110', '00000110', '00000110', '11000110',
    '01111100', '00000000',
  ],
  T: [
    '00000000', '11111111', '00011000', '00011000', '00011000', '00011000',
    '00011000', '00011000', '00011000', '00011000', '00011000', '00011000',
    '00000000', '00000000',
  ],
  U: [
    '00000000', '11000011', '11000011', '11000011', '11000011', '11000011',
    '11000011', '11000011', '11000011', '11000011', '01100110', '00111100',
    '00000000', '00000000',
  ],
  V: [
    '00000000', '11000011', '11000011', '11000011', '01100110', '01100110',
    '01100110', '00111100', '00111100', '00111100', '00011000', '00011000',
    '00000000', '00000000',
  ],
  W: [
    '00000000', '11000011', '11000011', '11000011', '11000011', '11011011',
    '11111111', '11100111', '11000011', '11000011', '11000011', '11000011',
    '00000000', '00000000',
  ],
  X: [
    '00000000', '11000011', '11000011', '01100110', '01100110', '00111100',
    '00011000', '00111100', '01100110', '01100110', '11000011', '11000011',
    '00000000', '00000000',
  ],
  Y: [
    '00000000', '11000011', '11000011', '01100110', '01100110', '00111100',
    '00011000', '00011000', '00011000', '00011000', '00011000', '00011000',
    '00000000', '00000000',
  ],
  Z: [
    '00000000', '11111111', '00000011', '00000110', '00001100', '00011000',
    '00110000', '01100000', '11000000', '00000000', '00000000', '11111111',
    '00000000', '00000000',
  ],
  '0': [
    '00000000', '00111100', '01100110', '11000011', '11000011', '11000011',
    '11000011', '11000011', '11000011', '11000011', '11000011', '01100110',
    '00111100', '00000000',
  ],
  '1': [
    '00000000', '00011000', '00011000', '00011000', '00011000', '00011000',
    '00011000', '00011000', '00011000', '00011000', '00011000', '00111100',
    '00000000', '00000000',
  ],
  '2': [
    '00000000', '00111100', '01100110', '11000010', '00000110', '00001100',
    '00011000', '00110000', '01100000', '11000000', '00000000', '11111111',
    '00000000', '00000000',
  ],
  '3': [
    '00000000', '00111100', '01100110', '11000000', '11000000', '11000000',
    '01111100', '00000110', '00000110', '00000110', '00000110', '01100110',
    '00111100', '00000000',
  ],
  '4': [
    '00000000', '00000110', '00001100', '00011000', '00110000', '11111111',
    '00000110', '00000110', '00000110', '00000110', '00000110', '00000110',
    '00000000', '00000000',
  ],
  '5': [
    '00000000', '11111111', '11000000', '11000000', '11000000', '11111100',
    '00000110', '00000110', '00000110', '00000110', '01100110', '00111100',
    '00000000', '00000000',
  ],
  '6': [
    '00000000', '00111100', '01100000', '11000000', '11000000', '11111100',
    '11000110', '11000110', '11000110', '11000110', '01100110', '00111100',
    '00000000', '00000000',
  ],
  '7': [
    '00000000', '11111111', '00000110', '00000110', '00001100', '00001100',
    '00011000', '00011000', '00110000', '00110000', '01100000', '01100000',
    '11000000', '00000000',
  ],
  '8': [
    '00000000', '00111100', '01100110', '11000011', '11000011', '01100110',
    '00111100', '01100110', '11000011', '11000011', '11000011', '01100110',
    '00111100', '00000000',
  ],
  '9': [
    '00000000', '00111100', '01100110', '11000011', '11000011', '11000011',
    '01100110', '00111100', '00000110', '00000110', '00000110', '00000110',
    '00000000', '00000000',
  ],
  ':': [
    '00000000', '00000000', '00000000', '00000000', '00110000', '00110000',
    '00000000', '00000000', '00110000', '00110000', '00000000', '00000000',
    '00000000', '00000000',
  ],
};

/** Fill a solid rect in an RGBA buffer with (r,g,b,255), clamped to bounds. */
function fillRect(
  data: Buffer,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
): void {
  const x1 = Math.min(width, x0 + w);
  const y1 = Math.min(height, y0 + h);
  for (let y = Math.max(0, y0); y < y1; y++) {
    for (let x = Math.max(0, x0); x < x1; x++) {
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
}

/** Blit `text` starting at (x0,y0) using per-bit rects of pxW x pxH. */
function blitText(
  data: Buffer,
  width: number,
  height: number,
  x0: number,
  y0: number,
  text: string,
  pxW: number,
  pxH: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let ci = 0; ci < text.length; ci++) {
    const glyph = FONT[text[ci]];
    if (!glyph) continue; // unknown char — skip (labels are always A-Z/0-9)
    const gx = x0 + ci * FONT_W * pxW;
    for (let ry = 0; ry < FONT_H; ry++) {
      const rowBits = glyph[ry];
      for (let cx = 0; cx < FONT_W; cx++) {
        if (rowBits[cx] !== '1') continue;
        fillRect(data, width, height, gx + cx * pxW, y0 + ry * pxH, pxW, pxH, r, g, b);
      }
    }
  }
}

/** Blit `text` centered on (cx,cy). */
function blitTextCentered(
  data: Buffer,
  width: number,
  height: number,
  cx: number,
  cy: number,
  text: string,
  pxW: number,
  pxH: number,
  r: number,
  g: number,
  b: number,
): void {
  const textW = text.length * FONT_W * pxW;
  const x0 = Math.round(cx - textW / 2);
  const y0 = Math.round(cy - (FONT_H * pxH) / 2);
  blitText(data, width, height, x0, y0, text, pxW, pxH, r, g, b);
}

/**
 * Render a grid overlay for one frame. `srcPng` is the full-desktop capture;
 * `region` is the screen rect to show (full screen for base, a sub-rect for a
 * zoom); `displayScale` maps screen px → displayed px (<1 downscales the base
 * frame, >1 upscales a zoom region); `grid` is the frame's grid geometry.
 * Throws if the source is not a decodable PNG (callers fall back to raw).
 */
export function renderGridOverlay(
  srcPng: Buffer,
  region: Rect,
  displayScale: number,
  grid: GridGeometry,
): RenderResult {
  const src = PNG.sync.read(srcPng); // throws on a bad PNG
  const srcW = src.width;
  const srcH = src.height;

  // Clamp the region into the source (defensive — regions are already clamped
  // upstream, but a capture resize between calls could shift things).
  const rx = Math.max(0, Math.min(srcW - 1, Math.round(region.x)));
  const ry = Math.max(0, Math.min(srcH - 1, Math.round(region.y)));
  const rw = Math.max(1, Math.min(region.w, srcW - rx));
  const rh = Math.max(1, Math.min(region.h, srcH - ry));

  const dstW = Math.max(1, Math.round(rw * displayScale));
  const dstH = Math.max(1, Math.round(rh * displayScale));

  // Font sizing from the displayed cell size (design §3.3).
  const cellPxX = dstW / grid.cols;
  const fontPx = Math.max(12, Math.min(42, Math.round(cellPxX / 3)));
  const scale = Math.max(1, Math.round(fontPx / FONT_H));
  const bold = scale >= 2; // 2x horizontal glyph thickness when scaled up
  const pxW = bold ? scale * 2 : scale;
  const pxH = scale;
  const glyphW = FONT_W * pxW;
  const glyphH = FONT_H * pxH;

  // Gutter layout (design §3.3): left = widest row label + 8px, top = font + 8px.
  const maxRowLabelChars = String(grid.rows).length;
  const leftGutter = maxRowLabelChars * glyphW + 8;
  const topGutter = glyphH + 8;
  const totalW = leftGutter + dstW;
  const totalH = topGutter + dstH;

  // Nearest-neighbor sample the region into the content buffer (crop+scale in
  // one pass — no resampler, crisp for UI screenshots).
  const content = Buffer.alloc(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy++) {
    const sy = ry + Math.min(rh - 1, Math.floor((dy / dstH) * rh));
    const sRowBase = sy * srcW * 4;
    const dRowBase = dy * dstW * 4;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = rx + Math.min(rw - 1, Math.floor((dx / dstW) * rw));
      const si = sRowBase + sx * 4;
      const di = dRowBase + dx * 4;
      content[di] = src.data[si];
      content[di + 1] = src.data[si + 1];
      content[di + 2] = src.data[si + 2];
      content[di + 3] = src.data[si + 3];
    }
  }

  // Output canvas: fill everything with the gutter color (#f5f5f5).
  const out = Buffer.alloc(totalW * totalH * 4);
  for (let i = 0; i < totalW * totalH; i++) {
    out[i * 4] = 245;
    out[i * 4 + 1] = 245;
    out[i * 4 + 2] = 245;
    out[i * 4 + 3] = 255;
  }

  // Paste the content into (leftGutter, topGutter).
  for (let dy = 0; dy < dstH; dy++) {
    const sOff = dy * dstW * 4;
    const dOff = ((topGutter + dy) * totalW + leftGutter) * 4;
    content.copy(out, dOff, sOff, sOff + dstW * 4);
  }

  // Interior grid lines: 1px black at alpha ~70/255 (design §3.3). Blending with
  // black = v' = round(v * (255-70)/255). Drawn only inside the content area.
  const blend = (v: number): number => Math.round((v * (255 - 70)) / 255);
  for (let i = 1; i < grid.cols; i++) {
    const x = leftGutter + Math.round((i * dstW) / grid.cols);
    for (let y = topGutter; y < topGutter + dstH; y++) {
      const idx = (y * totalW + x) * 4;
      out[idx] = blend(out[idx]);
      out[idx + 1] = blend(out[idx + 1]);
      out[idx + 2] = blend(out[idx + 2]);
    }
  }
  for (let j = 1; j < grid.rows; j++) {
    const y = topGutter + Math.round((j * dstH) / grid.rows);
    for (let x = leftGutter; x < leftGutter + dstW; x++) {
      const idx = (y * totalW + x) * 4;
      out[idx] = blend(out[idx]);
      out[idx + 1] = blend(out[idx + 1]);
      out[idx + 2] = blend(out[idx + 2]);
    }
  }

  // Content border: 1px #999 around the content area.
  const B = 153;
  fillRect(out, totalW, totalH, leftGutter, topGutter, dstW, 1, B, B, B); // top
  fillRect(out, totalW, totalH, leftGutter, topGutter + dstH - 1, dstW, 1, B, B, B); // bottom
  fillRect(out, totalW, totalH, leftGutter, topGutter, 1, dstH, B, B, B); // left
  fillRect(out, totalW, totalH, leftGutter + dstW - 1, topGutter, 1, dstH, B, B, B); // right

  // Column labels (top gutter), centered in each slot. Color #111.
  for (let i = 0; i < grid.cols; i++) {
    const cx = leftGutter + ((i + 0.5) * dstW) / grid.cols;
    blitTextCentered(out, totalW, totalH, cx, topGutter / 2, colToLabel(i), pxW, pxH, 17, 17, 17);
  }
  // Row labels (left gutter), centered in each slot. Rows are 1-based.
  for (let j = 0; j < grid.rows; j++) {
    const cy = topGutter + ((j + 0.5) * dstH) / grid.rows;
    blitTextCentered(out, totalW, totalH, leftGutter / 2, cy, String(j + 1), pxW, pxH, 17, 17, 17);
  }

  const png = new PNG({ width: totalW, height: totalH });
  png.data = out;
  return { png: PNG.sync.write(png), width: totalW, height: totalH };
}
