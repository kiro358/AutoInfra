import { describe, expect, it } from 'vitest';
import {
  BLANK_TILE_INK_MAX_FRACTION,
  isBlankTileSkipDisabled,
  isWmGeometryRouteBEnabled,
  planBlankBatchSkips,
  resolveBatchConcurrency,
  summarizeCallTimings, planPageBatches, transcriptCacheKeyMaterial,
  isValidCachedTranscript, isTranscriptCacheDisabled, isPerPageRoutingDisabled,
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

describe('PR84 S12 Route B shelf gate (restored PR77 #105 condition)', () => {
  it('is off by default and for every value except exact true', () => {
    expect(isWmGeometryRouteBEnabled({})).toBe(false);
    expect(isWmGeometryRouteBEnabled({ ENABLE_WM_GEOMETRY_ROUTE_B: 'false' })).toBe(false);
    expect(isWmGeometryRouteBEnabled({ ENABLE_WM_GEOMETRY_ROUTE_B: '1' })).toBe(false);
    expect(isWmGeometryRouteBEnabled({ ENABLE_WM_GEOMETRY_ROUTE_B: 'TRUE' })).toBe(false);
  });
  it('exact true enables (the re-enable bar path)', () => {
    expect(isWmGeometryRouteBEnabled({ ENABLE_WM_GEOMETRY_ROUTE_B: 'true' })).toBe(true);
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

describe('PR87 perf experiments', () => {
  it('page batches never cross page boundaries, numbering preserved', () => {
    expect(planPageBatches([2,3],[20,6],4)).toEqual([
      {start:0,end:4,page:2},{start:4,end:8,page:2},{start:8,end:12,page:2},
      {start:12,end:16,page:2},{start:16,end:20,page:2},
      {start:20,end:24,page:3},{start:24,end:26,page:3}]);
    expect(planPageBatches([1],[0],4)).toEqual([]);
  });
  it('cache key changes with model/dpi/pages, stable otherwise', () => {
    const base={sourceHash:'h',pages:[2,3],dpiByPage:{2:600,3:600},modelByPage:{2:'a',3:'b'},batchTiles:4,promptHash:'p',version:1};
    expect(transcriptCacheKeyMaterial(base)).toBe(transcriptCacheKeyMaterial({...base}));
    expect(transcriptCacheKeyMaterial({...base,modelByPage:{2:'a',3:'c'}})).not.toBe(transcriptCacheKeyMaterial(base));
    expect(transcriptCacheKeyMaterial({...base,dpiByPage:{2:500,3:600}})).not.toBe(transcriptCacheKeyMaterial(base));
  });
  it('validates cached transcript shape', () => {
    expect(isValidCachedTranscript([{tile:1,blocks:[['x']]}])).toBe(true);
    expect(isValidCachedTranscript([])).toBe(false);
    expect(isValidCachedTranscript([{tile:1,blocks:[[1]]}])).toBe(false);
    expect(isValidCachedTranscript(null)).toBe(false);
  });
  it('kill switches', () => {
    expect(isTranscriptCacheDisabled({})).toBe(false);
    expect(isTranscriptCacheDisabled({DISABLE_TRANSCRIPT_CACHE:'1'})).toBe(true);
    expect(isPerPageRoutingDisabled({DISABLE_PER_PAGE_ROUTING:'true'})).toBe(true);
  });
});
