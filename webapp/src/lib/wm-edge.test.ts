import { describe, expect, it } from 'vitest';
import {
  binarize, thinZhangSuen, followSkeleton, followVectorGraph, countBends,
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
