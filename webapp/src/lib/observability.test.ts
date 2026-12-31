import { describe, expect, it, vi } from 'vitest';
import {
  buildDebugBundle,
  classifyFailure,
  estimateModelCosts,
  isDebugBundleDisabled,
  logEvent,
  noteStage,
  recordDecision,
  specialistKillSwitchState,
  withJobDebug,
} from './observability';
import { processResponseCodec, DEBUG_BLOB } from './job-persistence';
import type { ExtractionResult, TakeoffFacts } from './types';

describe('classifyFailure taxonomy', () => {
  it('classifies the loud failure classes', () => {
    expect(classifyFailure(new Error('Job watchdog timeout after 1800000 ms.'))).toBe('watchdog-timeout');
    expect(classifyFailure(new Error('NOT_FOUND: model gemini-x'))).toBe('model-not-found');
    expect(classifyFailure(new Error('RESOURCE_EXHAUSTED 429 quota'))).toBe('model-rate-limit');
    expect(classifyFailure(new Error('Invalid PDF header'))).toBe('pdf-parse');
    expect(classifyFailure(new Error('Transcription tile 4 failed'))).toBe('tile-failure');
    expect(classifyFailure(new Error('something else'))).toBe('execution-error');
  });
});

describe('estimateModelCosts', () => {
  it('prices known models and refuses to guess unknown ones', () => {
    const est = estimateModelCosts({
      'gemini-3.5-flash-lite': {
        model: 'gemini-3.5-flash-lite',
        promptTokens: 1_000_000,
        outputTokens: 100_000,
        thoughtsTokens: 0,
        totalTokens: 1_100_000,
        llmCalls: 10,
      },
    });
    expect(est.perModel[0].estimatedUsd).toBeCloseTo(0.3 + 0.25);
    expect(est.totalEstimatedUsd).toBeCloseTo(0.55);
    const unknown = estimateModelCosts({
      mystery: {
        model: 'mystery',
        promptTokens: 1,
        outputTokens: 1,
        thoughtsTokens: 0,
        totalTokens: 2,
        llmCalls: 1,
      },
    });
    expect(unknown.perModel[0].estimatedUsd).toBeNull();
    expect(unknown.totalEstimatedUsd).toBeNull();
  });
});

describe('debug bundle', () => {
  it('carries events, decisions, timings, blanks and cost', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const bundle = await withJobDebug('job-1', 'keele.pdf', async (ctx) => {
      noteStage('extracting');
      logEvent('INFO', 'extraction.done', { structures: 3 });
      recordDecision({
        kind: 'drop',
        reason: 'non-structure-feature',
        detail: 'Dropped heading',
        count: 1,
        labels: ['GENERAL NOTES'],
      });
      noteStage('pricing');
      const facts = {
        projectName: 'Keele',
        jobNumber: '',
        date: '',
        structures: [],
        catchbasins: [],
        sewers: [],
        watermain: [],
        watermainSpecials: [],
        watermainValves: [],
        confidence: 0.5,
        warnings: [],
        transcript: [{ tile: 1, blocks: [['MH 1']] }],
        cost: {
          promptTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          llmCalls: 1,
          tiles: 1,
          dpi: 200,
          byModel: {
            'gemini-3.5-flash-lite': {
              model: 'gemini-3.5-flash-lite',
              promptTokens: 10,
              outputTokens: 5,
              thoughtsTokens: 0,
              totalTokens: 15,
              llmCalls: 1,
            },
          },
        },
      } as unknown as TakeoffFacts;
      const extraction = {
        projectName: 'Keele',
        jobNumber: '',
        date: '',
        templateType: 'LONG',
        manholes: [
          { description: 'CULTEC 150XLHD' },
          { description: 'JF 4' },
          { description: 'VALVE CHAMBER' },
          { description: 'MH 1' },
        ],
        catchbasins: {},
        sewers: [],
        watermain: [],
        watermainSpecials: [],
        watermainValves: [],
        confidence: 0.5,
        warnings: ['w1'],
        withheld: [
          {
            entity: 'CULTEC 150XLHD',
            field: 'price',
            kind: 'withheld',
            question: 'enter supplier price',
            defaultApplied: null,
          },
        ],
      } as unknown as ExtractionResult;
      return buildDebugBundle({
        ctx,
        status: 'completed',
        facts,
        extraction,
        workbookSummaryCells: { J30: 142429 },
      });
    });
    spy.mockRestore();
    expect(bundle.jobId).toBe('job-1');
    expect(bundle.events.some((e) => e.event === 'extraction.done' && e.jobId === 'job-1')).toBe(true);
    expect(bundle.decisions[0].reason).toBe('non-structure-feature');
    expect(bundle.stageTimings.map((t) => t.stage)).toEqual(['extracting', 'pricing']);
    expect(bundle.transcript?.[0].blocks[0][0]).toBe('MH 1');
    expect(bundle.pricing?.blankPriceRows.map((r) => r.description)).toEqual(['CULTEC 150XLHD']);
    expect(bundle.pricing?.proxyPricedRows.map((r) => r.description)).toEqual(['JF 4', 'VALVE CHAMBER']);
    expect(bundle.workbook.summaryCells.J30).toBe(142429);
    expect(bundle.modelUsage.estimate.totalEstimatedUsd).not.toBeNull();
    expect(bundle.specialists.killSwitches['S11-chamber-ogs'].killSwitchEnv).toBe('DISABLE_CHAMBER_OGS');
    expect(bundle.howToDebug.length).toBeGreaterThan(3);
  });

  it('kill switch semantics match the codebase convention', () => {
    expect(isDebugBundleDisabled({})).toBe(false);
    expect(isDebugBundleDisabled({ DISABLE_DEBUG_BUNDLE: '1' })).toBe(true);
    expect(isDebugBundleDisabled({ DISABLE_DEBUG_BUNDLE: 'false' })).toBe(false);
    expect(specialistKillSwitchState({ DISABLE_CHAMBER_OGS: '1' })['S11-chamber-ogs'].disabled).toBe(true);
  });

  it('codec splits debug bundle into debug.json blob and rejoins', () => {
    const split = processResponseCodec.split({
      projectId: 'x',
      extraction: {} as ExtractionResult,
      xlsxBase64: Buffer.from('xlsx').toString('base64'),
      quoteBase64: Buffer.from('docx').toString('base64'),
      status: 'completed',
      debugBundle: { schema: 1, jobId: 'x' },
    });
    expect(Object.keys(split.blobs)).toContain(DEBUG_BLOB);
    expect(JSON.stringify(split.json)).not.toContain('debugBundle');
    const joined = processResponseCodec.join(split.json, {
      'workbook.xlsx': split.blobs['workbook.xlsx'].body,
      'quote.docx': split.blobs['quote.docx'].body,
      [DEBUG_BLOB]: split.blobs[DEBUG_BLOB].body,
    });
    expect((joined.debugBundle as { jobId: string }).jobId).toBe('x');
    // Legacy results without a bundle still join.
    const legacy = processResponseCodec.join(split.json, {
      'workbook.xlsx': split.blobs['workbook.xlsx'].body,
      'quote.docx': split.blobs['quote.docx'].body,
    });
    expect(legacy.debugBundle).toBeUndefined();
  });
});

import { reconcileTakeoff } from './reconcile';

describe('score neutrality', () => {
  it('reconcile output is byte-identical with and without a debug context', async () => {
    const facts = {
      projectName: 'X',
      jobNumber: '',
      date: '',
      structures: [
        { description: 'MH 1', topElevation: 100, lowInvert: 98, highInvert: null, diameter: 1200, depth: null },
        { description: 'MH 1', topElevation: null, lowInvert: null, highInvert: null, diameter: null, depth: null },
        { description: 'GENERAL NOTES', topElevation: null, lowInvert: null, highInvert: null, diameter: null, depth: null },
      ],
      catchbasins: [],
      sewers: [],
      watermain: [],
      watermainSpecials: [],
      watermainValves: [],
      confidence: 0.5,
      warnings: [],
    } as unknown as TakeoffFacts;
    const plain = reconcileTakeoff(structuredClone(facts));
    const withCtx = await withJobDebug('job-2', 'x.pdf', async (ctx) => {
      const out = reconcileTakeoff(structuredClone(facts));
      expect(ctx.decisions.length).toBeGreaterThan(0);
      return out;
    });
    expect(JSON.stringify(withCtx)).toBe(JSON.stringify(plain));
  });
});
