import { describe, expect, it } from 'vitest';
import {
  BLANK_TILE_INK_MAX_FRACTION,
  isBlankTileSkipDisabled,
  isWmGeometryRouteBEnabled,
  planBlankBatchSkips,
  resolveBatchConcurrency,
  summarizeCallTimings,
} from './perf-wins';

describe('PR84 resolveBatchConcurrency', () => {
  it('defaults to 6 when unset (deploy.yml does not set it, so this is prod)', () => {
    expect(resolveBatchConcurrency({})).toBe(6);
  });
  it('env override wins, including the revert-to-3 path', () => {
    expect(resolveBatchConcurrency({ BATCH_CONCURRENCY: '3' })).toBe(3);
    expect(resolveBatchConcurrency({ BATCH_CONCURRENCY: '8' })).toBe(8);
  });
  it('garbage / zero / negative fall back to the default', () => {
    expect(resolveBatchConcurrency({ BATCH_CONCURRENCY: 'abc' })).toBe(6);
    expect(resolveBatchConcurrency({ BATCH_CONCURRENCY: '0' })).toBe(6);
    expect(resolveBatchConcurrency({ BATCH_CONCURRENCY: '-2' })).toBe(6);
  });
});

describe('PR90 S12 Route B v2 gate (default on, kill switch)', () => {
  it('is on by default (v2 verdict-bar live proof path)', () => {
    expect(isWmGeometryRouteBEnabled({})).toBe(true);
    expect(isWmGeometryRouteBEnabled({ ENABLE_WM_GEOMETRY_ROUTE_B: 'true' })).toBe(true);
  });
  it('kill switch and explicit false shelve it', () => {
    expect(isWmGeometryRouteBEnabled({ ENABLE_WM_GEOMETRY_ROUTE_B: 'false' })).toBe(false);
    expect(isWmGeometryRouteBEnabled({ DISABLE_WM_GEOMETRY_ROUTE_B: 'true' })).toBe(false);
    expect(isWmGeometryRouteBEnabled({ DISABLE_WM_GEOMETRY_ROUTE_B: '1' })).toBe(false);
    expect(isWmGeometryRouteBEnabled({ DISABLE_WM_GEOMETRY_ROUTE_B: 'false' })).toBe(true);
  });
});

describe('PR84 blank-tile batch skip', () => {
  const blank = 0;
  const inked = 0.03; // census minimum on a nonzero-block tile was 3.18%
  it('threshold sits far below the census minimum ink', () => {
    expect(BLANK_TILE_INK_MAX_FRACTION).toBeLessThan(0.0318 / 100);
  });
  it('skips only whole all-blank batches, preserving other batch indexes', () => {
    const plan = planBlankBatchSkips(
      [inked, inked, inked, inked, blank, blank, blank, blank, inked, blank, blank, blank],
      4,
      false,
    );
    expect([...plan.skipBatches]).toEqual([1]);
    expect(plan.skippedTiles).toBe(4);
    expect(plan.blankTiles).toBe(7);
  });
  it('a partial last batch can skip; unknown ink never skips (fail-open)', () => {
    expect([...planBlankBatchSkips([inked, blank, blank], 4, false).skipBatches]).toEqual([]);
    expect([...planBlankBatchSkips([blank, blank], 4, false).skipBatches]).toEqual([0]);
    expect([...planBlankBatchSkips([null, null, null, null], 4, false).skipBatches]).toEqual([]);
    expect(planBlankBatchSkips(null, 4, false).skipBatches.size).toBe(0);
  });
  it('kill switch disables skipping but still counts blank tiles', () => {
    const plan = planBlankBatchSkips([blank, blank, blank, blank], 4, true);
    expect(plan.skipBatches.size).toBe(0);
    expect(plan.blankTiles).toBe(4);
    expect(isBlankTileSkipDisabled({ DISABLE_BLANK_TILE_SKIP: '1' })).toBe(true);
    expect(isBlankTileSkipDisabled({ DISABLE_BLANK_TILE_SKIP: 'false' })).toBe(false);
    expect(isBlankTileSkipDisabled({})).toBe(false);
  });
  it('census shape: dense zero-yield tiles (ink >= 3%) never skip', () => {
    const keelePage3 = Array.from({ length: 20 }, () => 0.045);
    const plan = planBlankBatchSkips(keelePage3, 4, false);
    expect(plan.skipBatches.size).toBe(0);
    expect(plan.blankTiles).toBe(0);
  });
});

describe('PR84 call timing summary', () => {
  it('aggregates per role with max duration', () => {
    const s = summarizeCallTimings([
      { role: 'transcription', model: 'm', durationMs: 100, promptTokens: 1, outputTokens: 1, thoughtsTokens: 0, tiles: 4 },
      { role: 'transcription', model: 'm', durationMs: 300, promptTokens: 1, outputTokens: 1, thoughtsTokens: 0, tiles: 4 },
      { role: 'locator', model: 'm', durationMs: 50, promptTokens: 1, outputTokens: 1, thoughtsTokens: 0 },
    ]);
    expect(s.calls).toBe(3);
    expect(s.totalDurationMs).toBe(450);
    expect(s.byRole.transcription).toEqual({ calls: 2, durationMs: 400, maxDurationMs: 300 });
    expect(summarizeCallTimings(undefined).calls).toBe(0);
  });
});
