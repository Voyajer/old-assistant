#!/usr/bin/env node
// Precision aiming — self-test (design §9 task 12). Plain node, no test
// framework. Run AFTER `npm run build` (it exercises the compiled modules in
// dist/main/aim):
//   npm run build && node scripts/aim-selftest.js
//
// Exercises: base-26 label round-trips (0..701), cell/range parsing, adaptive
// grid sizing for common resolutions, cell → rect math round-trips on a
// synthetic 1920x1080 frame, and renders overlay PNGs to /tmp for visual
// inspection.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { PNG } = require('pngjs');

const grid = require('../dist/main/aim/grid.js');
const render = require('../dist/main/aim/render.js');

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log(`  ok  ${name}`);
  } else {
    failures++;
    console.error(`FAIL  ${name}${extra ? ' — ' + extra : ''}`);
  }
}

console.log('== label round-trips (0..701) ==');
let rtOk = true;
for (let i = 0; i <= 701; i++) {
  const label = grid.colToLabel(i);
  if (grid.labelToCol(label) !== i) {
    rtOk = false;
    console.error(`  round-trip failed at ${i} -> ${label}`);
    break;
  }
}
check('colToLabel/labelToCol round-trips 0..701', rtOk);
check('A=0, Z=25, AA=26, ZZ=701', grid.labelToCol('A') === 0 && grid.labelToCol('Z') === 25 && grid.labelToCol('AA') === 26 && grid.labelToCol('ZZ') === 701);
check('labelToCol rejects lowercase/empty (AAA=702 is valid base-26)', grid.labelToCol('b') === null && grid.labelToCol('') === null && grid.labelToCol('AAA') === 702);

console.log('== ref parsing ==');
const b3 = grid.parseCellRef('B3');
check('parseCellRef("B3") = col 1 row 3', b3 && b3.col === 1 && b3.row === 3);
check('parseCellRef rejects "b3"/"B0"/"1B"', !grid.parseCellRef('b3') && !grid.parseCellRef('B0') && !grid.parseCellRef('1B'));
const range = grid.parseRegionRef('E6:C4');
check('parseRegionRef("E6:C4") normalizes to c0=2 r0=4 c1=4 r1=6', range && range.c0 === 2 && range.r0 === 4 && range.c1 === 4 && range.r1 === 6);
const single = grid.parseRegionRef('B3');
check('parseRegionRef("B3") = single-cell span', single && single.c0 === 1 && single.r0 === 3 && single.c1 === 1 && single.r1 === 3);
check('parseRegionRef rejects "B3:E"/"A1:B2:C3"', !grid.parseRegionRef('B3:E') && !grid.parseRegionRef('A1:B2:C3'));

console.log('== adaptive grid sizing (base frames) ==');
for (const [w, h] of [[1920, 1080], [7680, 2160], [3840, 2160], [1366, 768]]) {
  const s = grid.baseImageScale(w, h);
  const g = grid.adaptiveGrid(w, h, s);
  const cellPx = w / g.cols;
  check(
    `${w}x${h}: scale=${s.toFixed(3)} -> ${g.cols}x${g.rows}, cell ~${cellPx.toFixed(1)}px`,
    true
  );
}
{
  const g1080 = grid.adaptiveGrid(1920, 1080, grid.baseImageScale(1920, 1080));
  check('1920x1080 cells ~64px (50..100)', g1080.cellX >= 50 && g1080.cellX <= 100);
  const g4k = grid.adaptiveGrid(7680, 2160, grid.baseImageScale(7680, 2160));
  check('7680x2160 cells clamped to [50,100]', g4k.cellX >= 50 && g4k.cellX <= 100);
}

console.log('== cell math round-trips (synthetic 1920x1080 frame) ==');
{
  const s = grid.baseImageScale(1920, 1080);
  const g = grid.adaptiveGrid(1920, 1080, s);
  const frame = { depth: 0, region: { x: 0, y: 0, w: 1920, h: 1080 }, cols: g.cols, rows: g.rows, cellX: g.cellX, cellY: g.cellY, label: 'base' };
  // Every cell in the frame resolves to a rect fully inside the screen and
  // with a center inside that rect.
  let allInside = true;
  for (let c = 0; c < g.cols && allInside; c++) {
    for (let r = 1; r <= g.rows && allInside; r++) {
      const { rect, center } = grid.resolveCellRef(frame, grid.cellLabel(c, r));
      if (rect.x < 0 || rect.y < 0 || rect.x + rect.w > 1920 || rect.y + rect.h > 1080) allInside = false;
      if (center.x < rect.x || center.x >= rect.x + rect.w || center.y < rect.y || center.y >= rect.y + rect.h) allInside = false;
    }
  }
  check(`all ${g.cols * g.rows} cells resolve inside the screen with valid centers`, allInside);

  // Spot-check B3 (design §4.2 example math): x0=floor(c*W/cols), etc.
  const b3r = grid.resolveCellRef(frame, 'B3');
  const cw = 1920 / g.cols;
  const chh = 1080 / g.rows;
  check(
    'B3 rect matches floor/ceil math',
    b3r.rect.x === Math.floor(cw) && b3r.rect.y === Math.floor(chh * 2) && b3r.rect.w === Math.max(1, Math.ceil(2 * cw) - Math.floor(cw)) && b3r.rect.h === Math.max(1, Math.ceil(3 * chh) - Math.floor(2 * chh)),
    JSON.stringify(b3r.rect)
  );
  const lastCol = grid.colToLabel(g.cols - 1);
  const edge = grid.resolveCellRef(frame, `${lastCol}${g.rows}`);
  check('bottom-right cell ends exactly at screen edge', edge.rect.x + edge.rect.w === 1920 && edge.rect.y + edge.rect.h === 1080, JSON.stringify(edge.rect));

  // Ranges span the union of their cells.
  const span = grid.resolveCellRef(frame, `B3:${grid.colToLabel(4)}5`);
  check('range B3:E5 spans columns B..E and rows 3..5', span.rect.x === Math.floor(cw) && span.rect.y === Math.floor(2 * chh) && span.rect.w === Math.max(1, Math.ceil(5 * cw) - Math.floor(cw)));

  // Out-of-range errors carry the frame bounds.
  let threw = '';
  try {
    grid.resolveCellRef(frame, 'ZZ99');
  } catch (e) {
    threw = e.message;
  }
  check('out-of-range ref throws with valid bounds', threw.includes(`rows 1..${g.rows}`), threw);
}

console.log('== zoom scale ==');
check('86px region -> 12x (design example ~11.9)', grid.zoomScaleFor({ x: 0, y: 0, w: 86, h: 86 }) === 12);
check('4000px region -> 1x', grid.zoomScaleFor({ x: 0, y: 0, w: 4000, h: 1000 }) === 1);
check('32px region capped at 16x', grid.zoomScaleFor({ x: 0, y: 0, w: 32, h: 32 }) === 16);

console.log('== render (synthetic PNGs to /tmp) ==');
function makeGradientPng(w, h) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      png.data[i] = Math.round((x / w) * 255); // R across
      png.data[i + 1] = Math.round((y / h) * 255); // G down
      png.data[i + 2] = 128;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-selftest-'));
  const full = makeGradientPng(1920, 1080);

  // Base frame overlay.
  const s = grid.baseImageScale(1920, 1080);
  const g = grid.adaptiveGrid(1920, 1080, s);
  const baseOut = render.renderGridOverlay(full, { x: 0, y: 0, w: 1920, h: 1080 }, s, g);
  const baseFile = path.join(tmp, 'base-1920x1080.png');
  fs.writeFileSync(baseFile, baseOut.png);
  check(`base overlay renders (${baseOut.width}x${baseOut.height})`, baseOut.width > 1920 && baseOut.height > 1080, `${baseOut.width}x${baseOut.height}`);

  // Zoom frame: a B3-sized region upscaled.
  const frame = { depth: 0, region: { x: 0, y: 0, w: 1920, h: 1080 }, cols: g.cols, rows: g.rows, cellX: g.cellX, cellY: g.cellY, label: 'base' };
  const b3 = grid.resolveCellRef(frame, 'B3');
  const zscale = grid.zoomScaleFor(b3.rect);
  const zg = grid.adaptiveGrid(b3.rect.w, b3.rect.h, zscale);
  const zoomOut = render.renderGridOverlay(full, b3.rect, zscale, zg);
  const zoomFile = path.join(tmp, 'zoom-B3.png');
  fs.writeFileSync(zoomFile, zoomOut.png);
  check(`zoom overlay renders (~1024px long side)`, Math.max(zoomOut.width, zoomOut.height) >= 512, `${zoomOut.width}x${zoomOut.height}`);

  // Decode both back to confirm they are valid PNGs with the expected dims.
  const re1 = PNG.sync.read(fs.readFileSync(baseFile));
  check('base overlay decodes back', re1.width === baseOut.width && re1.height === baseOut.height);
  const re2 = PNG.sync.read(fs.readFileSync(zoomFile));
  check('zoom overlay decodes back', re2.width === zoomOut.width && re2.height === zoomOut.height);

  // Bad input must throw (the screenshot tool falls back to raw on this).
  let threw = false;
  try {
    render.renderGridOverlay(Buffer.from('not a png'), { x: 0, y: 0, w: 10, h: 10 }, 1, { cols: 2, rows: 2, cellX: 5, cellY: 5 });
  } catch {
    threw = true;
  }
  check('render throws on undecodable PNG', threw);

  console.log(`\nRendered for visual inspection:\n  ${baseFile}\n  ${zoomFile}`);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
