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
  img: GrayImage,
  a: GeoPoint, b: GeoPoint,
  opts: { penalty?: number; maxOffInkFraction?: number; inkThreshold?: number } = {},
): (EdgePath & { offInkFraction: number }) | null {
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
  while (heapF.length > 0) {
    const idx = pop();
    if (closed[idx]) continue;
    closed[idx] = 1;
    visited++;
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
}

/**
 * Measure a route/reference through ordered anchor points by geodesic
 * ink-following between consecutive anchors. Any segment failing
 * (off-ink) fails the whole measurement — fail-closed.
 */
export function measureAnchoredRoute(
  img: GrayImage,
  anchors: GeoPoint[],
  opts: { penalty?: number; maxOffInkFraction?: number } = {},
): AnchoredMeasurement | null {
  if (anchors.length < 2) return null;
  const points: GeoPoint[] = [];
  let lengthPx = 0;
  let maxOff = 0;
  for (let i = 1; i < anchors.length; i++) {
    const seg = followGeodesic(img, anchors[i - 1], anchors[i], opts);
    if (!seg) return null;
    lengthPx += seg.lengthPx;
    maxOff = Math.max(maxOff, seg.offInkFraction);
    for (const p of seg.points) {
      const last = points[points.length - 1];
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 1) points.push(p);
    }
  }
  const simplified = simplifyPolyline(points, 10);
  let fitted = 0;
  for (let i = 1; i < simplified.length; i++)
    fitted += Math.hypot(simplified[i].x - simplified[i-1].x, simplified[i].y - simplified[i-1].y);
  return {
    points: simplified,
    // Segment-fitted length: raw ink path wanders (+12% on speckled
    // trench, pr91 prototype); DP-simplified polyline is the measure.
    lengthPx: fitted,
    bends: countBends(simplified),
    maxOffInkFraction: maxOff,
    segments: anchors.length - 1,
  };
}
