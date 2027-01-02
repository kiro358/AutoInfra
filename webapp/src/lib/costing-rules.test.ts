import { describe, it, expect } from 'vitest';
import { priceTakeoff, determineTemplateType, DEFAULT_COSTING } from './costing-rules';
import { TakeoffFacts } from './types';

function emptyFacts(overrides: Partial<TakeoffFacts> = {}): TakeoffFacts {
  return {
    projectName: 'Test',
    jobNumber: '2026-001',
    date: '2026-06-26',
    structures: [],
    catchbasins: [],
    sewers: [],
    watermain: [],
    watermainSpecials: [],
    watermainValves: [],
    confidence: 0.9,
    warnings: [],
    ...overrides,
  };
}

describe('determineTemplateType', () => {
  // SHORT capacities come from constants.ts::TEMPLATE_LAYOUT (asserted against the real
  // template in spreadsheet.test.ts): 38 run rows (14..51; 52-54 are its fee rows),
  // 36 structures (11..46), 6 watermain runs (13..18).
  it('selects LONG when sewer run rows exceed SHORT capacity (38)', () => {
    expect(determineTemplateType(38)).toBe('SHORT');
    expect(determineTemplateType(39)).toBe('LONG');
  });
  it('selects LONG when structures or watermain runs exceed SHORT capacity', () => {
    expect(determineTemplateType(5, 36, 6)).toBe('SHORT');
    expect(determineTemplateType(5, 37, 0)).toBe('LONG');
    expect(determineTemplateType(5, 0, 7)).toBe('LONG');
  });
  it('does not count the standard fee rows against SHORT run capacity', () => {
    const sewers = Array.from({ length: 38 }, (_, i) => ({
      runLabel: `MH${i}-MH${i + 1}`, isLineItem: false, length: 1, pipeDiameter: 300, typeClass: null, slope: null, depth: null,
    }));
    expect(priceTakeoff(emptyFacts({ sewers })).templateType).toBe('SHORT');
  });
});

describe('priceTakeoff — structures', () => {
  it('applies the CBMH / DCBMH material surcharges from the rule table', () => {
    const out = priceTakeoff(
      emptyFacts({
        structures: [
          { description: 'CBMH 1', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null },
          { description: 'DCBMH 2', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null },
        ],
      })
    );
    expect(out.manholes[0].addMaterials).toBe(900);
    expect(out.manholes[1].addMaterials).toBe(1800);
    // DCBMH gets a fixed 1500mm barrel; CBMH with no pipe defaults to 1200mm
    expect(out.manholes[1].diameter).toBe(1500);
    expect(out.manholes[0].diameter).toBe(1200);
  });

  it('PR75: JF/valve/BFP priced as regular manholes; CULTEC stays unpriced', () => {
    const st = (description: string, structureType: 'CHAMBER'|'OGS') => ({
      description, topElevation: null, lowInvert: null, highInvert: null,
      pipeOutDiameter: null, structureType, depth: null, diameter: null,
    });
    const out = priceTakeoff(emptyFacts({ structures: [
      st('JF 4-1-1','OGS'), st('VALVE CHAMBER','CHAMBER'), st('BFP','CHAMBER'), st('CULTEC 150XLHD','CHAMBER'),
    ]}));
    const by = Object.fromEntries(out.manholes.map((m) => [m.description, m]));
    expect(by['JF 4-1-1']).toMatchObject({ diameter: 1200, depth: 3.0 });
    expect(by['VALVE CHAMBER']).toMatchObject({ diameter: 1500, depth: 3.0, addMaterials: 3000, addLE: 3000 });
    expect(by['BFP']).toMatchObject({ diameter: 1500, depth: 3.0 });
    expect(by['CULTEC 150XLHD'].diameter).toBeNull();
    expect(out.withheld?.some((w) => w.entity === 'JF 4-1-1' && w.field === 'depth'
      && w.question.includes('MANHOLE-PROXY'))).toBe(true);
  });

  it('charges drop structures material AND labor', () => {
    const out = priceTakeoff(
      emptyFacts({
        structures: [
          { description: 'MH 3 DROP', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null },
        ],
      })
    );
    expect(out.manholes[0].addMaterials).toBe(3000);
    expect(out.manholes[0].addLE).toBe(3000);
  });

  it('derives depth from top elevation minus lowest invert', () => {
    const out = priceTakeoff(
      emptyFacts({
        structures: [
          { description: 'MH 1', topElevation: 100, lowInvert: 97.5, highInvert: 98, pipeOutDiameter: null, structureType: null, depth: null },
        ],
      })
    );
    expect(out.manholes[0].depth).toBe(2.5);
  });

  it('sizes the manhole barrel from the largest connected sewer', () => {
    const out = priceTakeoff(
      emptyFacts({
        structures: [
          { description: 'MH 1', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null },
        ],
        sewers: [
          { runLabel: 'MH 1-MH 2', isLineItem: false, length: 50, pipeDiameter: 600, typeClass: 2.35, slope: 1.1, depth: 2 },
        ],
      })
    );
    expect(out.manholes[0].pipeOutDiameter).toBe(600);
    expect(out.manholes[0].diameter).toBe(1500); // snapToMHSize(600)
  });
});

describe('priceTakeoff — sewers', () => {
  it('prices insulation / connection / wye add-ons and appends standard fees', () => {
    const out = priceTakeoff(
      emptyFacts({
        sewers: [
          { runLabel: 'MH1-MH2/INS', isLineItem: false, length: 10, pipeDiameter: 300, typeClass: 2.35, slope: 1.1, depth: 2 },
          { runLabel: 'MH2-MH3 CONN', isLineItem: false, length: 5, pipeDiameter: 300, typeClass: 2.35, slope: 1.1, depth: 2 },
          { runLabel: 'WYE 1', isLineItem: false, length: 3, pipeDiameter: 200, typeClass: 1.3, slope: 1.1, depth: 2 },
        ],
      })
    );
    expect(out.sewers[0]).toMatchObject({ addMaterials: 1000, addLE: 500 }); // SME $100/$50 per m
    expect(out.sewers[1]).toMatchObject({ addMaterials: 500, addLE: 250 });
    expect(out.sewers[2]).toMatchObject({ addMaterials: 880, addLE: 0 });

    const fees = out.sewers.slice(3).map((s) => s.runLabel);
    expect(fees).toEqual(['VIDEO ($15/m)', 'LAYOUT', 'AS BUILT']);
    const video = out.sewers.find((s) => s.runLabel.includes('VIDEO'))!;
    expect(video.addMaterials).toBe(18 * 15); // SME $15/m
  });

  it('prices an extracted fee line item in place instead of duplicating it', () => {
    const out = priceTakeoff(
      emptyFacts({
        sewers: [
          { runLabel: 'MH1-MH2', isLineItem: false, length: 10, pipeDiameter: 300, typeClass: null, slope: null, depth: null },
          { runLabel: 'VIDEO', isLineItem: true, length: null, pipeDiameter: null, typeClass: null, slope: null, depth: null },
        ],
      })
    );
    expect(out.sewers.map((s) => s.runLabel)).toEqual(['MH 1-MH 2', 'VIDEO', 'LAYOUT', 'AS BUILT']);
    expect(out.sewers[1].addMaterials).toBe(10 * DEFAULT_COSTING.standardFees.videoPerM);
  });

  it('adds no fee rows when there are no sewers', () => {
    expect(priceTakeoff(emptyFacts()).sewers).toHaveLength(0);
  });
});

describe('priceTakeoff — catchbasins, watermain', () => {
  it('fills CB defaults, drops zero-quantity groups, and sets labor rates', () => {
    const out = priceTakeoff(
      emptyFacts({
        catchbasins: [
          { type: 'SINGLE_CB', quantity: 2, wallThickness: null, depth: null },
          { type: 'DOUBLE_CB', quantity: 0, wallThickness: null, depth: null },
        ],
      })
    );
    expect(out.catchbasins.groups).toHaveLength(1);
    expect(out.catchbasins.groups[0]).toMatchObject({
      type: 'SINGLE_CB',
      wallThickness: DEFAULT_COSTING.catchbasin.defaultWallThickness,
      depth: DEFAULT_COSTING.catchbasin.defaultDepth,
      addMaterials: 900,
    });
    expect(out.catchbasins.laborRates).toEqual(DEFAULT_COSTING.laborRates);
  });

  it('warns about a watermain run with no length, without mutating the input facts', () => {
    const input = emptyFacts({
      warnings: ['upstream'],
      watermain: [{ sizeAndType: '200mm PVC', length: 0, pipeDiameter: 200, ocSc: 1.1, avgCover: 1.8 }],
    });
    const out = priceTakeoff(input);
    expect(out.warnings[0]).toBe('upstream');
    expect(out.warnings.some((w) => /200mm PVC.*length not found.*TBD/.test(w))).toBe(true);
    expect(input.warnings).toEqual(['upstream']);
  });

  it('applies watermain special/valve cost defaults', () => {
    const out = priceTakeoff(
      emptyFacts({
        watermainSpecials: [{ specialName: '200mm Bend', quantity: 2 }],
        watermainValves: [{ valveSize: '200mm GV', quantity: 1 }],
      })
    );
    expect(out.watermainSpecials[0]).toMatchObject({ anodeCost: 100, costEach: 0 });
    expect(out.watermainValves[0]).toMatchObject({ boxCost: 285, anodeCost: 150, laborPerValve: 150 });
  });
});

describe('priceTakeoff — stated manhole size (460 Bayly St E)', () => {
  const base = { description: 'MH 10', topElevation: 89.45, lowInvert: 85.02, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null };
  const facts = (diameter: number | null) => ({
    projectName: 'P', jobNumber: '', date: '', confidence: 1, warnings: [], catchbasins: [], sewers: [],
    watermain: [], watermainSpecials: [], watermainValves: [], structures: [{ ...base, diameter }],
  });
  it('uses a stated size that is a real manhole size', () => {
    expect(priceTakeoff(facts(2400)).manholes[0].diameter).toBe(2400);
  });
  it('rejects a misread size and warns', () => {
    const r = priceTakeoff(facts(180));
    expect(r.manholes[0].diameter).toBe(1200);
    expect(r.warnings.some((w) => w.includes('180mm'))).toBe(true);
  });
});

describe('priceTakeoff — withheld & provenance (PR 8)', () => {
  it('records CB wall/depth defaults as withheld items, values unchanged', () => {
    const out = priceTakeoff(emptyFacts({
      catchbasins: [{ type: 'SINGLE_CB', quantity: 3, wallThickness: null, depth: null }],
    }));
    expect(out.catchbasins.groups[0].wallThickness).toBe(4);
    expect(out.catchbasins.groups[0].depth).toBe(2.2);
    const items = (out.withheld ?? []).filter((w) => w.entity.includes('SINGLE_CB'));
    expect(items.map((w) => w.field).sort()).toEqual(['depth', 'wallThickness']);
    expect(items.every((w) => w.kind === 'defaulted')).toBe(true);
    expect(items.find((w) => w.field === 'wallThickness')!.defaultApplied).toEqual({
      value: 4, source: expect.stringContaining('costing-rules'),
    });
  });

  it('records nothing for CB groups whose wall/depth were read', () => {
    const out = priceTakeoff(emptyFacts({
      catchbasins: [{ type: 'SINGLE_CB', quantity: 1, wallThickness: 6, depth: 3.1 }],
    }));
    expect(out.catchbasins.groups[0].wallThickness).toBe(6);
    expect((out.withheld ?? []).filter((w) => w.entity.includes('SINGLE_CB'))).toHaveLength(0);
  });

  it('records watermain ocSc/avgCover defaults; stated values pass through unrecorded', () => {
    const out = priceTakeoff(emptyFacts({
      watermain: [
        { sizeAndType: '200mm PVC', length: 50, pipeDiameter: 200, ocSc: null, avgCover: null },
        { sizeAndType: '300mm PVC', length: 20, pipeDiameter: 300, ocSc: 2.1, avgCover: 2.4 },
      ],
    }));
    expect(out.watermain[0].ocSc).toBe(1.1);
    expect(out.watermain[0].avgCover).toBe(1.8);
    expect(out.watermain[1].ocSc).toBe(2.1);
    const items = out.withheld ?? [];
    expect(items.filter((w) => w.entity === '200mm PVC').map((w) => w.field).sort()).toEqual(['avgCover', 'ocSc']);
    expect(items.filter((w) => w.entity === '300mm PVC')).toHaveLength(0);
  });

  it('classifies manhole diameter provenance: stated / derived / DCBMH convention / fallback invention', () => {
    const out = priceTakeoff(emptyFacts({
      structures: [
        { description: 'MH 1', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null, diameter: 1800 },
        { description: 'MH 2', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null },
        { description: 'DCBMH 3', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null },
        { description: 'MH 4', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null },
      ],
      sewers: [
        { runLabel: 'MH4-MH5', isLineItem: false, length: 10, pipeDiameter: 700, typeClass: null, slope: null, depth: null },
      ],
    }));
    const byEntity = (e: string) => (out.withheld ?? []).filter((w) => w.entity === e && w.field === 'diameter');
    expect(byEntity('MH 1')).toHaveLength(0);                                    // stated on the drawing
    expect(byEntity('MH 2')).toEqual([expect.objectContaining({ kind: 'defaulted', defaultApplied: { value: 1200, source: expect.stringContaining('snapToMHSize') } })]);
    expect(byEntity('DCBMH 3')).toEqual([expect.objectContaining({ kind: 'defaulted', defaultApplied: { value: 1500, source: expect.stringContaining('DCBMH') } })]);
    expect(byEntity('MH 4')).toEqual([expect.objectContaining({ kind: 'derived', defaultApplied: { value: 1800, source: expect.stringContaining('snapToMHSize') } })]);
    expect(out.manholes.map((m) => m.diameter)).toEqual([1800, 1200, 1500, 1800]);
  });

  it('records depth computed from rim − invert as derived', () => {
    const out = priceTakeoff(emptyFacts({
      structures: [{ description: 'MH 1', topElevation: 100, lowInvert: 96.5, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null, diameter: 1200 }],
    }));
    expect(out.manholes[0].depth).toBe(3.5);
    expect((out.withheld ?? []).filter((w) => w.field === 'depth')).toEqual([
      expect.objectContaining({ kind: 'derived', defaultApplied: { value: 3.5, source: expect.stringContaining('topElevation') } }),
    ]);
  });

  it('carries fact withheld through, dedupes repeats with a count, and passes fact source to priced rows', () => {
    const item = { entity: '200mm PVC', field: 'length', kind: 'withheld' as const, question: 'Length?', defaultApplied: null };
    const src = { method: 'transcript' as const, tile: 3, evidence: 'STMH 1' };
    const out = priceTakeoff(emptyFacts({
      structures: [{ description: 'STMH 1', topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null, structureType: null, depth: null, diameter: 1200, source: src }],
      withheld: [item, { ...item }, { ...item }],
    }));
    expect(out.manholes[0].source).toEqual(src);
    const carried = (out.withheld ?? []).filter((w) => w.field === 'length');
    expect(carried).toHaveLength(1);
    expect(carried[0].question).toContain('[3 callouts]');
  });

  it('legacy facts (no source, no withheld) price to identical numbers as annotated facts', () => {
    const base = emptyFacts({
      structures: [{ description: 'MH 1', topElevation: 100, lowInvert: 97, highInvert: null, pipeOutDiameter: 300, structureType: null, depth: null }],
      catchbasins: [{ type: 'DOUBLE_CB', quantity: 2, wallThickness: null, depth: null }],
      sewers: [{ runLabel: 'MH1-MH2', isLineItem: false, length: 30, pipeDiameter: 300, typeClass: null, slope: 1, depth: null }],
      watermain: [{ sizeAndType: '200mm PVC', length: 40, pipeDiameter: 200, ocSc: null, avgCover: null }],
    });
    const annotated = structuredClone(base);
    annotated.structures[0].source = { method: 'text-layer', page: 2, evidence: 'MH 1' };
    annotated.sewers[0].source = { method: 'schedule', page: 2, evidence: 'MH1 | MH2 | 30' };
    annotated.watermain[0].source = { method: 'text-layer', page: 3, evidence: '200mm PVC WM' };
    annotated.withheld = [{ entity: 'X', field: 'length', kind: 'withheld', question: 'q', defaultApplied: null }];
    // 'confidence'/'confidenceFactors' are stripped alongside the annotations
    // themselves: since PR 9 the score is DERIVED from the annotations
    // (signal-based — unprovenanced legacy facts score lower), so it differs
    // by design. The invariant under test is that no PRICED number changes.
    const strip = (o: unknown) => JSON.parse(JSON.stringify(o, (k, v) => (k === 'source' || k === 'withheld' || k === 'confidence' || k === 'confidenceFactors' ? undefined : v)));
    expect(strip(priceTakeoff(annotated))).toEqual(strip(priceTakeoff(base)));
    expect(priceTakeoff(annotated).confidence).toBeGreaterThan(priceTakeoff(base).confidence);
    expect(priceTakeoff(base).withheld!.length).toBeGreaterThan(0); // defaults recorded even for legacy facts
  });
});

describe('priceTakeoff — derivations (PR 11: drop, typeClass)', () => {
  const struct = (over: Record<string, unknown> = {}) => ({
    description: 'MH 1', topElevation: null, lowInvert: null, highInvert: null,
    pipeOutDiameter: null, structureType: null, depth: null, ...over,
  }) as never;
  const dropItems = (out: ReturnType<typeof priceTakeoff>) =>
    (out.withheld ?? []).filter((w) => w.field === 'drop');

  it('derives drop = highInvert − lowInvert and records it as derived', () => {
    const out = priceTakeoff(emptyFacts({ structures: [struct({ lowInvert: 100.2, highInvert: 100.5 })] }));
    expect(out.manholes[0].drop).toBe(0.3);
    const items = dropItems(out);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('derived');
    expect(items[0].defaultApplied).toEqual({ value: 0.3, source: 'derived: highInvert − lowInvert' });
  });

  it('derives a zero drop when the inverts agree', () => {
    const out = priceTakeoff(emptyFacts({ structures: [struct({ lowInvert: 100.2, highInvert: 100.2 })] }));
    expect(out.manholes[0].drop).toBe(0);
    expect(dropItems(out)[0].kind).toBe('derived');
  });

  it('leaves drop blank and asks when the inverts contradict (high below low)', () => {
    const out = priceTakeoff(emptyFacts({ structures: [struct({ lowInvert: 101, highInvert: 100.5 })] }));
    expect(out.manholes[0].drop).toBeNull();
    const items = dropItems(out);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('withheld');
    expect(items[0].defaultApplied).toBeNull();
    expect(items[0].question).toContain('contradict');
  });

  it('leaves drop blank and asks when an invert is missing', () => {
    const onlyLow = priceTakeoff(emptyFacts({ structures: [struct({ lowInvert: 100.2 })] }));
    expect(onlyLow.manholes[0].drop).toBeNull();
    expect(dropItems(onlyLow)[0].kind).toBe('withheld');
    expect(dropItems(onlyLow)[0].question).toContain('high invert was not read');
    const neither = priceTakeoff(emptyFacts({ structures: [struct({})] }));
    expect(neither.manholes[0].drop).toBeNull();
    expect(dropItems(neither)[0].question).toContain('neither invert was read');
  });

  const run = (over: Record<string, unknown> = {}) => ({
    runLabel: 'MH1-MH2', isLineItem: false, length: 30, pipeDiameter: 300,
    typeClass: null, slope: 1, depth: null, ...over,
  }) as never;
  const tcItems = (out: ReturnType<typeof priceTakeoff>) =>
    (out.withheld ?? []).filter((w) => w.field === 'typeClass');

  it('derives an unstated typeClass from the diameter census table', () => {
    const out = priceTakeoff(emptyFacts({ sewers: [run({ pipeDiameter: 300 }), run({ runLabel: 'MH2-MH3', pipeDiameter: 600 })] }));
    expect(out.sewers[0].typeClass).toBe(2.35);
    expect(out.sewers[1].typeClass).toBe(1.3);
    const items = tcItems(out);
    expect(items).toHaveLength(2);
    expect(items.every((w) => w.kind === 'derived')).toBe(true);
    expect(items[0].defaultApplied?.source).toContain('98% agreement');
    expect(items[1].defaultApplied?.source).toContain('53% agreement');
  });

  it('PR94: an SDR rating misread as the class (35) is re-derived, recorded', () => {
    const out = priceTakeoff(emptyFacts({ sewers: [run({ typeClass: 35 })] }));
    expect(out.sewers[0].typeClass).toBe(2.35);
    expect(tcItems(out).some((w) => /outside the template's 1\.x\/2\.x class range/.test(w.question))).toBe(true);
  });

  it('PR94: a non-positive stated sewer depth falls back instead of erroring', () => {
    const out = priceTakeoff(emptyFacts({ sewers: [run({ depth: 0 })] }));
    expect(out.sewers[0].depth).toBe(1.5);
  });

  it('never overwrites a stated typeClass and records nothing for it', () => {
    const out = priceTakeoff(emptyFacts({ sewers: [run({ typeClass: 1.4 })] }));
    expect(out.sewers[0].typeClass).toBe(1.4);
    expect(tcItems(out)).toHaveLength(0);
  });

  it('leaves the class blank and asks when the diameter is outside the table', () => {
    const out = priceTakeoff(emptyFacts({ sewers: [run({ pipeDiameter: 1200 })] }));
    expect(out.sewers[0].typeClass).toBeNull();
    const items = tcItems(out);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('withheld');
    expect(items[0].defaultApplied).toBeNull();
  });

  it('does not derive for line items or diameter-less runs', () => {
    const out = priceTakeoff(emptyFacts({
      sewers: [
        run({ runLabel: 'VIDEO', isLineItem: true, pipeDiameter: 300 }),
        run({ runLabel: 'MH3-MH4', pipeDiameter: null }),
      ],
    }));
    expect(out.sewers[0].typeClass).toBeNull();
    expect(out.sewers[1].typeClass).toBeNull();
    expect(tcItems(out)).toHaveLength(0);
  });
});

describe('PR95 exact-formula batch', () => {
  it('tracer corrected to full WM length (template formula)', () => {
    const out = priceTakeoff(emptyFacts({
      watermain: [{ sizeAndType: '150mm', length: 80, pipeDiameter: 150, ocSc: null, avgCover: null }],
      watermainSpecials: [{ specialName: 'TRACER', quantity: 40 }],
    }));
    expect(out.watermainSpecials.find((s) => s.specialName === 'TRACER')?.quantity).toBe(80);
    expect(out.watermain[0].avgCover).toBe(1.8); // corpus-exact 205/205
  });
  it('CB depth default 2.2m (corpus-exact 133/133)', () => {
    const out = priceTakeoff(emptyFacts({
      catchbasins: [{ type: 'SINGLE_CB', quantity: 2, wallThickness: null, depth: null }],
    }));
    expect(out.catchbasins.groups[0].depth).toBe(2.2);
  });
});
