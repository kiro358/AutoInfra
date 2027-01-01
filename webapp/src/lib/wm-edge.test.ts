import { describe, expect, it } from 'vitest';
import {
  binarize, thinZhangSuen, followSkeleton, followVectorGraph, countBends,
  extendAnchorAlongInk, measureAnchoredRoute,
  type GrayImage,
} from './wm-edge';

function img(width: number, height: number, ink: (x: number, y: number) => boolean): GrayImage {
  const data = new Uint8Array(width * height).fill(255);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) if (ink(x, y)) data[y * width + x] = 0;
  return { width, height, data };
}

describe('wm-edge Route R (raster skeleton following)', () => {
  it('measures an L-shaped thick line deterministically', () => {
    // Horizontal bar y=20..24 x=10..110, vertical bar x=106..110 y=20..80.
    const g = img(140, 100, (x, y) =>
      (y >= 20 && y <= 24 && x >= 10 && x <= 110) ||
      (x >= 106 && x <= 110 && y >= 20 && y <= 80));
    const skel = thinZhangSuen(binarize(g), g.width, g.height);
    const path = followSkeleton(skel, g.width, g.height, { x: 10, y: 22 }, { x: 108, y: 80 });
    expect(path).not.toBeNull();
    // Centreline ~98 horizontal + ~58 vertical = ~156.
    expect(path!.lengthPx).toBeGreaterThan(145);
    expect(path!.lengthPx).toBeLessThan(168);
    expect(countBends(path!.points)).toBe(1);
    // Deterministic: identical repeat.
    const again = followSkeleton(skel, g.width, g.height, { x: 10, y: 22 }, { x: 108, y: 80 });
    expect(again!.lengthPx).toBe(path!.lengthPx);
  });

  it('fails closed when ink does not connect anchors', () => {
    const g = img(100, 60, (x, y) =>
      (y >= 10 && y <= 12 && x >= 5 && x <= 40) ||
      (y >= 40 && y <= 42 && x >= 60 && x <= 95));
    const skel = thinZhangSuen(binarize(g), g.width, g.height);
    expect(followSkeleton(skel, g.width, g.height, { x: 5, y: 11 }, { x: 95, y: 41 })).toBeNull();
  });

  it('fails closed when anchor has no ink within snap distance', () => {
    const g = img(100, 60, (x, y) => y >= 10 && y <= 12 && x >= 5 && x <= 95);
    const skel = thinZhangSuen(binarize(g), g.width, g.height);
    expect(followSkeleton(skel, g.width, g.height, { x: 50, y: 55 }, { x: 95, y: 11 }, 10)).toBeNull();
  });
});

describe('wm-edge Route V (vector graph following)', () => {
  it('follows snapped segments and measures length', () => {
    const segs = [
      { a: { x: 0, y: 0 }, b: { x: 100, y: 0 } },
      { a: { x: 101, y: 1 }, b: { x: 100, y: 60 } },
      { a: { x: 0, y: 50 }, b: { x: 40, y: 50 } }, // disconnected decoy
    ];
    const path = followVectorGraph(segs, { x: 2, y: 2 }, { x: 99, y: 58 });
    expect(path).not.toBeNull();
    expect(path!.lengthPx).toBeGreaterThan(155);
    expect(path!.lengthPx).toBeLessThan(165);
  });

  it('fails closed on disconnected graph', () => {
    const segs = [
      { a: { x: 0, y: 0 }, b: { x: 10, y: 0 } },
      { a: { x: 100, y: 100 }, b: { x: 110, y: 100 } },
    ];
    expect(followVectorGraph(segs, { x: 0, y: 0 }, { x: 110, y: 100 })).toBeNull();
  });
});

describe('PR92 terminal anchor extension', () => {
  it('extends a short anchor west to the T-junction with the existing main', () => {
    // Existing main vertical x=20; proposed pipe horizontal y=50 x=20..200.
    const g = img(240, 120, (x, y) =>
      (x >= 19 && x <= 21 && y >= 10 && y <= 90) ||
      (y >= 49 && y <= 51 && x >= 20 && x <= 200));
    const ext = extendAnchorAlongInk(g, { x: 90, y: 50 }, { x: 200, y: 50 });
    expect(ext).not.toBeNull();
    expect(ext!.point.x).toBeLessThan(35);
    expect(ext!.extensionPx).toBeGreaterThan(40);
  });
  it('rejects extension that runs past the bound (no terminus)', () => {
    const g = img(600, 120, (x, y) => y >= 49 && y <= 51 && x >= 0 && x <= 590);
    expect(extendAnchorAlongInk(g, { x: 300, y: 50 }, { x: 590, y: 50 })).toBeNull();
  });
  it('measureAnchoredRoute extends termini and reports extensionPx', () => {
    const g = img(320, 140, (x, y) =>
      (x >= 19 && x <= 21 && y >= 10 && y <= 110) ||
      (y >= 69 && y <= 71 && x >= 20 && x <= 260) ||
      (x >= 259 && x <= 261 && y >= 30 && y <= 70));
    const m = measureAnchoredRoute(g, [{ x: 90, y: 70 }, { x: 260, y: 70 }]);
    expect(m).not.toBeNull();
    expect(m!.extensionPx.start).toBeGreaterThan(40);
    expect(m!.lengthPx).toBeGreaterThan(220);
    const noExt = measureAnchoredRoute(g, [{ x: 90, y: 70 }, { x: 260, y: 70 }],
      { extendTermini: false });
    expect(noExt!.lengthPx).toBeLessThan(m!.lengthPx);
  });
});

describe('PR93 tee junction snap + anchor pruning', () => {
  // Main horizontal y=50 x=10..300; branch vertical x=100 y=50..160.
  const teeImg = () => img(340, 200, (x, y) =>
    (y >= 49 && y <= 51 && x >= 10 && x <= 300) ||
    (x >= 99 && x <= 101 && y >= 50 && y <= 160));
  it('snaps a misplaced tee anchor (east on main) west to true junction', () => {
    // Branch parallels main eastward from true tee x=100; model tee
    // anchor misplaced east at x=170, interior anchors further east.
    const m = measureAnchoredRoute(teeImg(),
      [{ x: 170, y: 50 }, { x: 260, y: 50 }, { x: 300, y: 50 }],
      { extendStartMode: 'junction', extendEnd: false });
    expect(m).not.toBeNull();
    expect(m!.extensionPx.start).toBeGreaterThan(40);
    expect(m!.points[0].x).toBeLessThan(115);
  });
  it('does not extend a tee already at the junction into the main', () => {
    const m = measureAnchoredRoute(teeImg(),
      [{ x: 100, y: 50 }, { x: 100, y: 160 }],
      { extendStartMode: 'junction', extendEnd: false });
    expect(m).not.toBeNull();
    expect(m!.extensionPx.start).toBe(0);
    expect(m!.lengthPx).toBeLessThan(130);
  });
  it('junction-only never accepts a dash terminus', () => {
    const g = img(340, 120, (x, y) => y >= 49 && y <= 51 && x >= 60 && x <= 300);
    expect(extendAnchorAlongInk(g, { x: 170, y: 50 }, { x: 300, y: 50 }, 200,
      { junctionOnly: true })).toBeNull();
  });
  it('prunes a misplaced interior anchor forcing a detour', () => {
    // Straight pipe y=50; decoy spur up at x=150 (other linework).
    const g = img(340, 160, (x, y) =>
      (y >= 49 && y <= 51 && x >= 10 && x <= 300) ||
      (x >= 149 && x <= 151 && y >= 10 && y <= 50));
    const m = measureAnchoredRoute(g,
      [{ x: 10, y: 50 }, { x: 150, y: 12 }, { x: 300, y: 50 }],
      { extendTermini: false });
    expect(m).not.toBeNull();
    // Without pruning ~290+76=366; pruned straight ~290.
    expect(m!.lengthPx).toBeLessThan(320);
    expect(m!.segments).toBe(1);
  });
  it('keeps a real bend anchor (removal leaves ink / no saving)', () => {
    const g = img(340, 200, (x, y) =>
      (y >= 49 && y <= 51 && x >= 10 && x <= 200) ||
      (x >= 199 && x <= 201 && y >= 50 && y <= 160));
    const m = measureAnchoredRoute(g,
      [{ x: 10, y: 50 }, { x: 200, y: 50 }, { x: 200, y: 160 }],
      { extendTermini: false });
    expect(m).not.toBeNull();
    expect(m!.lengthPx).toBeGreaterThan(280);
  });
});
