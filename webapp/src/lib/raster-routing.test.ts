import { describe, it, expect } from 'vitest';
import {
  decideRasterRouting,
  isRasterRoutingDisabled,
  jobModelsForRouting,
  RASTER_ROUTE_MODEL,
} from './raster-routing';
import { ROLE_DEFAULT_MODEL } from './model-config';

const pages = (chars: (number | null)[]) => chars.map((c, i) => ({ page: i + 1, textChars: c }));

describe('decideRasterRouting (S13, PR80)', () => {
  it('routes Gerrard-class jobs up (3/7 zero-text final pages)', () => {
    const d = decideRasterRouting(pages([0, 0, 0, 3848, 1200, 1564, 900]), {});
    expect(d.routed).toBe(true);
    expect(d.reason).toBe('raster-class');
    expect(d.zeroTextPages).toEqual([1, 2, 3]);
    expect(d.model).toBe(RASTER_ROUTE_MODEL);
  });

  it('never routes vector-class jobs up (Ultimate: 0 zero-text pages)', () => {
    const d = decideRasterRouting(pages([1772, 5000, 11167, 3000, 2500, 4000, 6000, 2000, 3500]), {});
    expect(d.routed).toBe(false);
    expect(d.reason).toBe('vector-class');
  });

  it('threshold is inclusive at exactly 25% and closed below it', () => {
    expect(decideRasterRouting(pages([0, 100, 100, 100]), {}).routed).toBe(true);
    expect(decideRasterRouting(pages([0, 100, 100, 100, 100]), {}).routed).toBe(false);
  });

  it('unmeasured pages are not raster evidence; no measured pages fails closed', () => {
    expect(decideRasterRouting(pages([null, null]), {}).reason).toBe('no-pages');
    expect(decideRasterRouting(pages([null, 500, 500, 500]), {}).routed).toBe(false);
    expect(decideRasterRouting([], {}).routed).toBe(false);
  });

  it('kill switch and env overrides win over the detector', () => {
    const raster = pages([0, 0, 0, 100]);
    expect(decideRasterRouting(raster, { DISABLE_RASTER_HYDROGEN: '1' }).reason).toBe('disabled');
    expect(decideRasterRouting(raster, { DISABLE_RASTER_HYDROGEN: 'false' }).routed).toBe(true);
    expect(decideRasterRouting(raster, { TRANSCRIPTION_MODEL: 'gemini-4-neon' }).reason).toBe('env-override');
    expect(decideRasterRouting(raster, { EXTRACTION_MODEL: 'gemini-2.5-pro' }).reason).toBe('env-override');
  });

  it('isRasterRoutingDisabled follows the codebase false-y convention', () => {
    expect(isRasterRoutingDisabled({})).toBe(false);
    expect(isRasterRoutingDisabled({ DISABLE_RASTER_HYDROGEN: '' })).toBe(false);
    expect(isRasterRoutingDisabled({ DISABLE_RASTER_HYDROGEN: '0' })).toBe(false);
    expect(isRasterRoutingDisabled({ DISABLE_RASTER_HYDROGEN: 'yes' })).toBe(true);
  });
});

describe('jobModelsForRouting', () => {
  const routed = decideRasterRouting(pages([0, 0, 0, 100]), {});

  it('transcription, single and watermain follow Hydrogen; locator family stays lite', () => {
    const m = jobModelsForRouting(ROLE_DEFAULT_MODEL, routed, {});
    expect(m.transcription).toBe(RASTER_ROUTE_MODEL);
    expect(m.single).toBe(RASTER_ROUTE_MODEL);
    expect(m.watermain).toBe(RASTER_ROUTE_MODEL);
    expect(m.locator).toBe(ROLE_DEFAULT_MODEL.locator);
    expect(m.recheck).toBe(ROLE_DEFAULT_MODEL.recheck);
    expect(m.verify).toBe(ROLE_DEFAULT_MODEL.verify);
  });

  it('explicit WM_MODEL is respected even when routed', () => {
    const base = { ...ROLE_DEFAULT_MODEL, watermain: 'gemini-3.1-flash-lite' };
    const m = jobModelsForRouting(base, routed, { WM_MODEL: 'gemini-3.1-flash-lite' });
    expect(m.watermain).toBe('gemini-3.1-flash-lite');
    expect(m.transcription).toBe(RASTER_ROUTE_MODEL);
  });

  it('unrouted jobs keep base models exactly', () => {
    const d = decideRasterRouting(pages([100, 200]), {});
    expect(jobModelsForRouting(ROLE_DEFAULT_MODEL, d, {})).toEqual(ROLE_DEFAULT_MODEL);
  });
});
