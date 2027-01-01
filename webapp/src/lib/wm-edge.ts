/**
 * PR91 — deterministic edge following for watermain lengths.
 *
 * Vision tracing (S12 Route B) failed its verdict bar on tracing
 * variance: the model returned a different polyline every run while
 * calibration was solved (spread 0.3-1.0%). This module removes the
 * model from tracing entirely. The model (or text anchors) supplies
 * only node anchor points; the route between anchors is measured on
 * the drawing itself:
 *
 *   Route R (raster): binarize -> Zhang-Suen thinning (skeleton) ->
 *     Dijkstra over skeleton pixels between anchors. Deterministic:
 *     same image + same anchors = same length, every run.
 *   Route V (vector): planar graph over PDF path segments
 *     (cad-geometry polylines), Dijkstra over segment endpoints
 *     snapped within tolerance, edge weight = segment length.
 *
 * Both feed the existing S12 calibration/derive/apply machinery
 * (wm-geometry.ts): routes are GeoPoint polylines in page pixels,
 * references are fact-verified labelled runs measured the same way.
 * Fail-closed: no skeleton path / no graph path -> null -> caller
 * withholds (blank+flag), never invents.
 *
 * Kill switch: DISABLE_WM_EDGE_FOLLOWING (extraction.ts).
 * OpenCV note (PR91 evaluation): @techstark/opencv-js is a multi-MB
 * WASM blob; the operations needed here (threshold, thinning,
 * shortest path) are small and exact in pure TS, so no new runtime
 * dependency is taken. See pr91_evidence.md for measured numbers.
 */
import type { GeoPoint } from './wm-geometry';

export interface GrayImage {
  width: number;
  height: number;
  /** Row-major grayscale 0..255 (0 = black ink). */
  data: Uint8Array;
}

/** Binarize: ink = gray < threshold. Returns row-major 0/1. */
export function binarize(img: GrayImage, threshold = 180): Uint8Array {
  const out = new Uint8Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) out[i] = img.data[i] < threshold ? 1 : 0;
  return out;
}

/**
 * Zhang-Suen thinning to a 1px skeleton. Deterministic, in-place on a
 * copy. Bounded iterations so a pathological image cannot hang a job.
 */
export function thinZhangSuen(binary: Uint8Array, width: number, height: number, maxIter = 200): Uint8Array {
  const img = Uint8Array.from(binary);
  const at = (x: number, y: number) => img[y * width + x];
  let changed = true;
  let iter = 0;
  while (changed && iter++ < maxIter) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      const toClear: number[] = [];
      for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
          if (!at(x, y)) continue;
          const p2 = at(x, y - 1), p3 = at(x + 1, y - 1), p4 = at(x + 1, y),
            p5 = at(x + 1, y + 1), p6 = at(x, y + 1), p7 = at(x - 1, y + 1),
            p8 = at(x - 1, y), p9 = at(x - 1, y - 1);
          const neighbours = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (neighbours < 2 || neighbours > 6) continue;
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let transitions = 0;
          for (let i = 0; i < 8; i++) if (seq[i] === 0 && seq[i + 1] === 1) transitions++;
          if (transitions !== 1) continue;
          if (step === 0) {
            if (p2 * p4 * p6 !== 0) continue;
            if (p4 * p6 * p8 !== 0) continue;
          } else {
            if (p2 * p4 * p8 !== 0) continue;
            if (p2 * p6 * p8 !== 0) continue;
          }
          toClear.push(y * width + x);
        }
      }
      if (toClear.length > 0) {
        changed = true;
        for (const i of toClear) img[i] = 0;
      }
    }
  }
  return img;
}

/** Nearest skeleton pixel to a point within maxDist px (BFS rings). */
export function snapToSkeleton(
  skeleton: Uint8Array, width: number, height: number,
  p: GeoPoint, maxDist: number,
): GeoPoint | null {
  const cx = Math.round(p.x), cy = Math.round(p.y);
  let best: GeoPoint | null = null;
  let bestD = Infinity;
  const r = Math.ceil(maxDist);
  for (let y = Math.max(0, cy - r); y <= Math.min(height - 1, cy + r); y++) {
    for (let x = Math.max(0, cx - r); x <= Math.min(width - 1, cx + r); x++) {
      if (!skeleton[y * width + x]) continue;
      const d = Math.hypot(x - p.x, y - p.y);
      if (d < bestD) { bestD = d; best = { x, y }; }
    }
  }
  return bestD <= maxDist ? best : null;
}

export interface EdgePath {
  /** Simplified polyline in image px. */
  points: GeoPoint[];
  /** Path length in px (8-connected, diagonal = sqrt2). */
  lengthPx: number;
  /** Skeleton pixels visited — diagnostics. */
  visited: number;
}

/**
 * Dijkstra over skeleton pixels from a to b (both snapped first).
 * Cost = step length; optional off-skeleton penalty is NOT offered:
 * the path must follow ink or fail (fail-closed). Returns null when
 * either anchor cannot snap or no ink path connects them.
 */
export function followSkeleton(
  skeleton: Uint8Array, width: number, height: number,
  a: GeoPoint, b: GeoPoint, snapMaxDist = 60,
): EdgePath | null {
  const start = snapToSkeleton(skeleton, width, height, a, snapMaxDist);
  const goal = snapToSkeleton(skeleton, width, height, b, snapMaxDist);
  if (!start || !goal) return null;
  const startIdx = start.y * width + start.x;
  const goalIdx = goal.y * width + goal.x;
  if (startIdx === goalIdx) return { points: [start], lengthPx: 0, visited: 1 };

  const dist = new Float64Array(width * height).fill(Infinity);
  const prev = new Int32Array(width * height).fill(-1);
  dist[startIdx] = 0;
  // Binary heap of [dist, idx].
  const heapD: number[] = [0];
  const heapI: number[] = [startIdx];
  const push = (d: number, i: number) => {
    heapD.push(d); heapI.push(i);
    let c = heapD.length - 1;
    while (c > 0) {
      const parent = (c - 1) >> 1;
      if (heapD[parent] <= heapD[c]) break;
      [heapD[parent], heapD[c]] = [heapD[c], heapD[parent]];
      [heapI[parent], heapI[c]] = [heapI[c], heapI[parent]];
      c = parent;
    }
  };
  const pop = (): [number, number] => {
    const topD = heapD[0], topI = heapI[0];
    const lastD = heapD.pop()!, lastI = heapI.pop()!;
    if (heapD.length > 0) {
      heapD[0] = lastD; heapI[0] = lastI;
      let c = 0;
      for (;;) {
        const l = 2 * c + 1, r = l + 1;
        let m = c;
        if (l < heapD.length && heapD[l] < heapD[m]) m = l;
        if (r < heapD.length && heapD[r] < heapD[m]) m = r;
        if (m === c) break;
        [heapD[m], heapD[c]] = [heapD[c], heapD[m]];
        [heapI[m], heapI[c]] = [heapI[c], heapI[m]];
        c = m;
      }
    }
    return [topD, topI];
  };

  let visited = 0;
  const SQRT2 = Math.SQRT2;
  while (heapD.length > 0) {
    const [d, idx] = pop();
    if (d > dist[idx]) continue;
    visited++;
    if (idx === goalIdx) break;
    const x = idx % width, y = (idx / width) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (!skeleton[nIdx]) continue;
        const nd = d + (dx !== 0 && dy !== 0 ? SQRT2 : 1);
        if (nd < dist[nIdx]) {
          dist[nIdx] = nd;
          prev[nIdx] = idx;
          push(nd, nIdx);
        }
      }
    }
  }
  if (!isFinite(dist[goalIdx])) return null;

  const raw: GeoPoint[] = [];
  let cur = goalIdx;
  while (cur !== -1) {
    raw.push({ x: cur % width, y: (cur / width) | 0 });
    if (cur === startIdx) break;
    cur = prev[cur];
  }
  raw.reverse();
  return { points: simplifyPolyline(raw, 2), lengthPx: dist[goalIdx], visited };
}

/** Douglas-Peucker simplification (epsilon px). */
export function simplifyPolyline(points: GeoPoint[], epsilon: number): GeoPoint[] {
  if (points.length <= 2) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [s, e] = stack.pop()!;
    const a = points[s], b = points[e];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    let maxD = 0, maxI = -1;
    for (let i = s + 1; i < e; i++) {
      const d = Math.abs((points[i].x - a.x) * dy - (points[i].y - a.y) * dx) / len;
      if (d > maxD) { maxD = d; maxI = i; }
    }
    if (maxD > epsilon && maxI > 0) {
      keep[maxI] = 1;
      stack.push([s, maxI], [maxI, e]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Bend count: direction changes > minAngleDeg on simplified polyline. */
export function countBends(points: GeoPoint[], minAngleDeg = 30): number {
  let bends = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const v1 = { x: points[i].x - points[i - 1].x, y: points[i].y - points[i - 1].y };
    const v2 = { x: points[i + 1].x - points[i].x, y: points[i + 1].y - points[i].y };
    const l1 = Math.hypot(v1.x, v1.y), l2 = Math.hypot(v2.x, v2.y);
    if (l1 === 0 || l2 === 0) continue;
    const cos = Math.max(-1, Math.min(1, (v1.x * v2.x + v1.y * v2.y) / (l1 * l2)));
    if ((Math.acos(cos) * 180) / Math.PI >= minAngleDeg) bends++;
  }
  return bends;
}

// ---------------------------------------------------------------------------
// Route V: planar graph over vector path segments.
// ---------------------------------------------------------------------------

export interface VectorSegment {
  a: GeoPoint;
  b: GeoPoint;
}

/**
 * Build a graph from vector segments (endpoints snapped within
 * snapTol), then Dijkstra between anchor points (snapped to nearest
 * node within anchorMaxDist). Edge weight = segment length in the
 * same units as the input coordinates (PDF pt for cad-geometry).
 * Returns null fail-closed when unconnected.
 */
export function followVectorGraph(
  segments: VectorSegment[],
  a: GeoPoint, b: GeoPoint,
  snapTol = 2, anchorMaxDist = 40,
): EdgePath | null {
  if (segments.length === 0) return null;
  const nodes: GeoPoint[] = [];
  const nodeIndex = (p: GeoPoint): number => {
    for (let i = 0; i < nodes.length; i++) {
      if (Math.abs(nodes[i].x - p.x) <= snapTol && Math.abs(nodes[i].y - p.y) <= snapTol) return i;
    }
    nodes.push({ x: p.x, y: p.y });
    return nodes.length - 1;
  };
  const adj = new Map<number, { to: number; w: number }[]>();
  const addEdge = (u: number, v: number, w: number) => {
    if (!adj.has(u)) adj.set(u, []);
    adj.get(u)!.push({ to: v, w });
  };
  for (const s of segments) {
    const u = nodeIndex(s.a), v = nodeIndex(s.b);
    if (u === v) continue;
    const w = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);
    addEdge(u, v, w);
    addEdge(v, u, w);
  }
  const nearestNode = (p: GeoPoint): number => {
    let best = -1, bestD = Infinity;
    nodes.forEach((n, i) => {
      const d = Math.hypot(n.x - p.x, n.y - p.y);
      if (d < bestD) { bestD = d; best = i; }
    });
    return bestD <= anchorMaxDist ? best : -1;
  };
  const start = nearestNode(a), goal = nearestNode(b);
  if (start < 0 || goal < 0) return null;
  const dist = new Array(nodes.length).fill(Infinity);
  const prev = new Array(nodes.length).fill(-1);
  dist[start] = 0;
  const visitedSet = new Set<number>();
  for (;;) {
    let u = -1, best = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      if (!visitedSet.has(i) && dist[i] < best) { best = dist[i]; u = i; }
    }
    if (u < 0) break;
    if (u === goal) break;
    visitedSet.add(u);
    for (const e of adj.get(u) ?? []) {
      const nd = dist[u] + e.w;
      if (nd < dist[e.to]) { dist[e.to] = nd; prev[e.to] = u; }
    }
  }
  if (!isFinite(dist[goal])) return null;
  const path: GeoPoint[] = [];
  let cur = goal;
  while (cur !== -1) {
    path.push(nodes[cur]);
    if (cur === start) break;
    cur = prev[cur];
  }
  path.reverse();
  return { points: simplifyPolyline(path, snapTol), lengthPx: dist[goal], visited: visitedSet.size };
}

/**
 * Geodesic following for dashed linework (proposed WM is commonly
 * dashed — skeleton has gaps, followSkeleton correctly fails).
 * A* over grayscale: step cost = stepLen * (1 + penalty * (gray/255)^2),
 * so the path hugs ink and bridges dash gaps at the narrowest point.
 * Deterministic. Returns geometric length (sum of step lengths along
 * chosen path), NOT the penalized cost. Fail-closed: if the mean
 * off-ink fraction of the path exceeds maxOffInkFraction, the route
 * is not really drawn there -> null.
 */
export function followGeodesic(
  imgIn: GrayImage,
  aIn: GeoPoint, bIn: GeoPoint,
  opts: { penalty?: number; maxOffInkFraction?: number; inkThreshold?: number } = {},
): (EdgePath & { offInkFraction: number }) | null {
  // PR93 perf: crop to segment bbox + margin. Full-sheet distance
  // arrays per segment (8.4M px) made anchor-pruning trials blow up
  // live job time; ink routes stay near the segment chord.
  const M = 160;
  const x0 = Math.max(0, Math.floor(Math.min(aIn.x, bIn.x) - M));
  const y0 = Math.max(0, Math.floor(Math.min(aIn.y, bIn.y) - M));
  const x1 = Math.min(imgIn.width, Math.ceil(Math.max(aIn.x, bIn.x) + M));
  const y1 = Math.min(imgIn.height, Math.ceil(Math.max(aIn.y, bIn.y) + M));
  if (x1 - x0 < imgIn.width || y1 - y0 < imgIn.height) {
    const w = x1 - x0, h = y1 - y0;
    const data = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      data.set(imgIn.data.subarray((y0 + y) * imgIn.width + x0, (y0 + y) * imgIn.width + x1), y * w);
    const r = followGeodesic({ width: w, height: h, data },
      { x: aIn.x - x0, y: aIn.y - y0 }, { x: bIn.x - x0, y: bIn.y - y0 }, opts);
    if (!r) return null;
    return { ...r, points: r.points.map((p) => ({ x: p.x + x0, y: p.y + y0 })) };
  }
  const img = imgIn, a = aIn, b = bIn;
  const penalty = opts.penalty ?? 8;
  const maxOff = opts.maxOffInkFraction ?? 0.45;
  const inkT = opts.inkThreshold ?? 180;
  const { width, height, data } = img;
  const start = { x: Math.round(a.x), y: Math.round(a.y) };
  const goal = { x: Math.round(b.x), y: Math.round(b.y) };
  if (start.x < 0 || start.y < 0 || start.x >= width || start.y >= height) return null;
  if (goal.x < 0 || goal.y < 0 || goal.x >= width || goal.y >= height) return null;
  const startIdx = start.y * width + start.x;
  const goalIdx = goal.y * width + goal.x;
  const dist = new Float64Array(width * height).fill(Infinity);
  const prev = new Int32Array(width * height).fill(-1);
  const closed = new Uint8Array(width * height);
  dist[startIdx] = 0;
  const heur = (idx: number) => Math.hypot((idx % width) - goal.x, ((idx / width) | 0) - goal.y);
  const heapF: number[] = [heur(startIdx)];
  const heapI: number[] = [startIdx];
  const push = (f: number, i: number) => {
    heapF.push(f); heapI.push(i);
    let c = heapF.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (heapF[p] <= heapF[c]) break;
      [heapF[p], heapF[c]] = [heapF[c], heapF[p]];
      [heapI[p], heapI[c]] = [heapI[c], heapI[p]];
      c = p;
    }
  };
  const pop = (): number => {
    const top = heapI[0];
    const lastF = heapF.pop()!, lastI = heapI.pop()!;
    if (heapF.length > 0) {
      heapF[0] = lastF; heapI[0] = lastI;
      let c = 0;
      for (;;) {
        const l = 2 * c + 1, r = l + 1;
        let m = c;
        if (l < heapF.length && heapF[l] < heapF[m]) m = l;
        if (r < heapF.length && heapF[r] < heapF[m]) m = r;
        if (m === c) break;
        [heapF[m], heapF[c]] = [heapF[c], heapF[m]];
        [heapI[m], heapI[c]] = [heapI[c], heapI[m]];
        c = m;
      }
    }
    return top;
  };
  let visited = 0;
  const SQRT2 = Math.SQRT2;
  // PR93 perf guard: off-ink merged-segment trials otherwise explore
  // the whole crop (live Keele hang >20min). Fail closed past cap.
  const maxVisited = 500_000;
  while (heapF.length > 0) {
    const idx = pop();
    if (closed[idx]) continue;
    closed[idx] = 1;
    visited++;
    if (visited > maxVisited) return null;
    if (idx === goalIdx) break;
    const x = idx % width, y = (idx / width) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (closed[nIdx]) continue;
        const step = dx !== 0 && dy !== 0 ? SQRT2 : 1;
        const g = data[nIdx] / 255;
        const nd = dist[idx] + step * (1 + penalty * g * g);
        if (nd < dist[nIdx]) {
          dist[nIdx] = nd;
          prev[nIdx] = idx;
          push(nd + heur(nIdx), nIdx);
        }
      }
    }
  }
  if (!isFinite(dist[goalIdx])) return null;
  const raw: GeoPoint[] = [];
  let cur = goalIdx;
  let lengthPx = 0;
  let offInk = 0;
  while (cur !== -1) {
    raw.push({ x: cur % width, y: (cur / width) | 0 });
    if (data[cur] >= inkT) offInk++;
    if (cur === startIdx) break;
    const p = prev[cur];
    if (p === -1) return null;
    lengthPx += Math.hypot((cur % width) - (p % width), ((cur / width) | 0) - ((p / width) | 0));
    cur = p;
  }
  raw.reverse();
  const offInkFraction = raw.length > 0 ? offInk / raw.length : 1;
  if (offInkFraction > maxOff) return null;
  return { points: simplifyPolyline(raw, 2), lengthPx, visited, offInkFraction };
}

export interface AnchoredMeasurement {
  points: GeoPoint[];
  lengthPx: number;
  bends: number;
  maxOffInkFraction: number;
  segments: number;
  /** PR92: terminal anchor extension along ink, px per end (0 = none). */
  extensionPx: { start: number; end: number };
}

/** Nearest ink pixel (gray < 180) within maxDist, or the point itself. */
export function snapToInk(img: GrayImage, p: GeoPoint, maxDist = 35): GeoPoint {
  const r = Math.ceil(maxDist);
  const cx = Math.round(p.x), cy = Math.round(p.y);
  let best: GeoPoint | null = null;
  let bestD = Infinity;
  for (let y = Math.max(0, cy - r); y <= Math.min(img.height - 1, cy + r); y++) {
    for (let x = Math.max(0, cx - r); x <= Math.min(img.width - 1, cx + r); x++) {
      if (img.data[y * img.width + x] >= 180) continue;
      const d = Math.hypot(x - p.x, y - p.y);
      if (d < bestD) { bestD = d; best = { x, y }; }
    }
  }
  return best && bestD <= maxDist ? best : p;
}

/**
 * PR92 — extend a terminal anchor along ink to the true terminus.
 *
 * Live Keele (PR91 #120): 150mm measured 37m both runs vs desired 43m
 * with calibration spread 1.0-2.2% — anchors stop short (property
 * line / valve chamber instead of the tapping sleeve on the existing
 * main; building wall instead of the riser). The model names the
 * terminus kind correctly but places the point inside the route.
 *
 * Walk the skeleton in a local window from the anchor, heading away
 * from the route interior, bridging dash gaps in a forward cone.
 * Accept only a genuine terminus: ink ends, or a T-junction with no
 * straight continuation (pipe meeting the existing main / riser
 * stub), within maxExtendPx. Crossings (sewer/property lines crossing
 * the route) have a straight continuation and are walked through.
 * Hitting the bound, losing the ink, or reversing rejects the
 * extension (returns null) — fail-closed, anchor unchanged.
 */
export function extendAnchorAlongInk(
  img: GrayImage,
  anchor: GeoPoint,
  interior: GeoPoint,
  maxExtendPx = 160,
  opts: { junctionOnly?: boolean } = {},
): { point: GeoPoint; extensionPx: number; reason: 'terminus' | 'junction' } | null {
  const dx = anchor.x - interior.x, dy = anchor.y - interior.y;
  const dl = Math.hypot(dx, dy);
  if (dl < 20) return null;
  let heading = { x: dx / dl, y: dy / dl };
  const half = maxExtendPx + 60;
  const x0 = Math.max(0, Math.floor(anchor.x - half));
  const y0 = Math.max(0, Math.floor(anchor.y - half));
  const x1 = Math.min(img.width, Math.ceil(anchor.x + half));
  const y1 = Math.min(img.height, Math.ceil(anchor.y + half));
  const w = x1 - x0, h = y1 - y0;
  if (w < 10 || h < 10) return null;
  const crop: GrayImage = { width: w, height: h, data: new Uint8Array(w * h) };
  for (let y = 0; y < h; y++)
    crop.data.set(img.data.subarray((y0 + y) * img.width + x0, (y0 + y) * img.width + x1), y * w);
  const skeleton = thinZhangSuen(binarize(crop), w, h);
  const startLocal = snapToSkeleton(skeleton, w, h, { x: anchor.x - x0, y: anchor.y - y0 }, 35);
  if (!startLocal) return null;
  // PR93 junctionOnly (tee snap): if the anchor already sits at a
  // degree>=3 skeleton junction it IS the tee — extending would walk
  // into the shared main. Only a misplaced tee (plain line ink)
  // extends, and only a junction accepts (never a dash terminus).
  if (opts.junctionOnly) {
    // Exact snapped pixel only: a +-6px window false-positived on
    // dashed linework/text near the misplaced tee (Keele PR93 live:
    // 50mm ext start 0 both runs, length stuck 28m).
    let n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const px = startLocal.x + dx, py = startLocal.y + dy;
      if (px >= 0 && py >= 0 && px < w && py < h && skeleton[py * w + px]) n++;
    }
    if (n >= 3) return null;
  }
  let cur = startLocal;
  const visited = new Set<number>([cur.y * w + cur.x]);
  let travelled = 0;
  const neighbours = (p: GeoPoint): GeoPoint[] => {
    const out: GeoPoint[] = [];
    for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
      if (ox === 0 && oy === 0) continue;
      const nx = p.x + ox, ny = p.y + oy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      if (skeleton[ny * w + nx]) out.push({ x: nx, y: ny });
    }
    return out;
  };
  for (let step = 0; step < maxExtendPx * 2; step++) {
    const all = neighbours(cur);
    const fresh = all.filter((n) => !visited.has(n.y * w + n.x));
    const aligned = fresh
      .map((n) => {
        const vx = n.x - cur.x, vy = n.y - cur.y;
        const vl = Math.hypot(vx, vy) || 1;
        return { n, vl, align: (vx * heading.x + vy * heading.y) / vl };
      })
      .sort((a, b) => b.align - a.align);
    const straight = aligned.find((a) => a.align > 0.7);
    // T-junction terminus: side ink exists but nothing continues
    // straight — the pipe meets a main/wall here. Only after real
    // travel, so a crossing at the anchor itself does not stop us.
    if (travelled >= (opts.junctionOnly ? 15 : 40) &&
        (opts.junctionOnly ? all.length >= 3 : all.length === 3)) {
      return {
        point: { x: cur.x + x0, y: cur.y + y0 },
        extensionPx: travelled,
        reason: 'junction',
      };
    }
    const next = aligned.find((a) => a.align > 0.25);
    if (!next) {
      // Dash gap: search a forward cone for the next skeleton pixel.
      let gap: GeoPoint | null = null;
      let gapD = Infinity;
      for (let oy = -45; oy <= 45; oy++) for (let ox = -45; ox <= 45; ox++) {
        const nx = cur.x + ox, ny = cur.y + oy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (!skeleton[ny * w + nx] || visited.has(ny * w + nx)) continue;
        const d = Math.hypot(ox, oy);
        if (d < 4 || d > 45) continue;
        if ((ox * heading.x + oy * heading.y) / d < 0.8) continue;
        if (d < gapD) { gapD = d; gap = { x: nx, y: ny }; }
      }
      if (!gap) {
        // Ink truly ends. PR93: junctionOnly (tee snap) never accepts
        // a terminus — a dash end is not a tee.
        if (!opts.junctionOnly && travelled >= 25) {
          return {
            point: { x: cur.x + x0, y: cur.y + y0 },
            extensionPx: travelled,
            reason: 'terminus',
          };
        }
        return null;
      }
      travelled += gapD;
      if (travelled > maxExtendPx) return null;
      cur = gap;
      visited.add(cur.y * w + cur.x);
      continue;
    }
    travelled += next.vl;
    if (travelled > maxExtendPx) return null;
    const vx = next.n.x - cur.x, vy = next.n.y - cur.y;
    const vl = Math.hypot(vx, vy) || 1;
    // Smooth heading so a bend in the tail can be followed, but a
    // reversal onto a parallel line cannot.
    heading = {
      x: heading.x * 0.85 + (vx / vl) * 0.15,
      y: heading.y * 0.85 + (vy / vl) * 0.15,
    };
    const hl = Math.hypot(heading.x, heading.y) || 1;
    heading = { x: heading.x / hl, y: heading.y / hl };
    cur = next.n;
    visited.add(cur.y * w + cur.x);
  }
  return null;
}

/**
 * Measure a route/reference through ordered anchor points by geodesic
 * ink-following between consecutive anchors. Any segment failing
 * (off-ink) fails the whole measurement — fail-closed.
 *
 * PR92: anchors snap to ink; terminal anchors extend along ink to
 * the true terminus (extendAnchorAlongInk); length is segment-fitted
 * per anchor segment with anchor vertices preserved — whole-route
 * DP simplification cut corners at bend anchors and biased Keele
 * short, while raw ink path wanders (+12%, pr91 prototype).
 */
export function measureAnchoredRoute(
  img: GrayImage,
  anchorsIn: GeoPoint[],
  opts: { penalty?: number; maxOffInkFraction?: number; extendTermini?: boolean; extendStart?: boolean; extendEnd?: boolean; simplifyEpsilon?: number; extendStartMode?: 'terminus' | 'junction' } = {},
): AnchoredMeasurement | null {
  if (anchorsIn.length < 2) return null;
  const anchors = anchorsIn.map((p) => snapToInk(img, p));
  const extensionPx = { start: 0, end: 0 };
  if (opts.extendTermini !== false) {
    const interiorFor = (fromStart: boolean): GeoPoint => {
      const term = fromStart ? anchors[0] : anchors[anchors.length - 1];
      const seq = fromStart ? anchors.slice(1) : anchors.slice(0, -1).reverse();
      return seq.find((p) => Math.hypot(p.x - term.x, p.y - term.y) >= 50) ?? seq[0];
    };
    if (opts.extendStart !== false) {
      // PR93: branch service starting at its tee extends junction-only
      // (snap misplaced tee to true ink junction, cap 200px); a tee
      // already at a junction does not extend into the shared main.
      const junction = opts.extendStartMode === 'junction';
      const extStart = extendAnchorAlongInk(img, anchors[0], interiorFor(true),
        junction ? 200 : 160, { junctionOnly: junction });
      if (extStart) { anchors[0] = extStart.point; extensionPx.start = extStart.extensionPx; }
    }
    if (opts.extendEnd !== false) {
      const extEnd = extendAnchorAlongInk(img, anchors[anchors.length - 1], interiorFor(false));
      if (extEnd) { anchors[anchors.length - 1] = extEnd.point; extensionPx.end = extEnd.extensionPx; }
    }
  }
  const measureCore = (pts: GeoPoint[]): AnchoredMeasurement | null => {
    const points: GeoPoint[] = [];
    let fitted = 0;
    let maxOff = 0;
    for (let i = 1; i < pts.length; i++) {
      const seg = followGeodesic(img, pts[i - 1], pts[i], opts);
      if (!seg) return null;
      maxOff = Math.max(maxOff, seg.offInkFraction);
      const segFit = simplifyPolyline(seg.points, opts.simplifyEpsilon ?? 10);
      for (let j = 1; j < segFit.length; j++)
        fitted += Math.hypot(segFit[j].x - segFit[j - 1].x, segFit[j].y - segFit[j - 1].y);
      for (const p of segFit) {
        const last = points[points.length - 1];
        if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 1) points.push(p);
      }
    }
    return {
      points,
      lengthPx: fitted,
      bends: countBends(simplifyPolyline(points, 20)),
      maxOffInkFraction: maxOff,
      segments: pts.length - 1,
      extensionPx,
    };
  };
  let current = anchors;
  let best = measureCore(current);
  if (!best) return null;
  // PR93 anchor pruning (overshoot guard): a misplaced interior anchor
  // forces an out-and-back detour (Keele run2 150mm 52m vs run1 44m,
  // same extension/calibration). Drop an interior anchor only when
  // the neighbour-to-neighbour geodesic still follows ink AND fitted
  // length falls >8% and >30px — a real bend anchor cannot be removed
  // without either leaving ink or barely changing length.
  // Trials measure ONLY the merged neighbour segment (whole-route
  // re-measure per anchor blew up live job time); suspect prefilter:
  // via-anchor straight distance must exceed direct by >25%.
  const segFitted = (a: GeoPoint, b: GeoPoint): number | null => {
    const seg = followGeodesic(img, a, b, opts);
    if (!seg) return null;
    const fit = simplifyPolyline(seg.points, opts.simplifyEpsilon ?? 10);
    let len = 0;
    for (let j = 1; j < fit.length; j++)
      len += Math.hypot(fit[j].x - fit[j - 1].x, fit[j].y - fit[j - 1].y);
    return len;
  };
  for (let iter = 0; iter < 3 && current.length > 2; iter++) {
    let dropIdx = -1;
    let dropSaving = 0;
    for (let i = 1; i < current.length - 1; i++) {
      const a = current[i - 1], b = current[i], c = current[i + 1];
      const left = segFitted(a, b);
      const right = segFitted(b, c);
      if (left === null || right === null) continue;
      // Detour suspect only: fitted via-anchor vs direct chord.
      const direct = Math.hypot(c.x - a.x, c.y - a.y);
      if (left + right < direct * 1.12 + 30) continue;
      const merged = segFitted(a, c);
      if (merged === null) continue;
      const saving = left + right - merged;
      if (saving > Math.max(30, best.lengthPx * 0.08) && saving > dropSaving) {
        dropIdx = i; dropSaving = saving;
      }
    }
    if (dropIdx < 0) break;
    current = current.filter((_, j) => j !== dropIdx);
    const m = measureCore(current);
    if (!m) break;
    best = m;
  }
  return best;
}
