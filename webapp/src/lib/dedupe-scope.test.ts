import { describe, it, expect } from 'vitest';
import {
  mergeFingerprintSuffixDuplicates,
  mergePrefixVariantEnumeration,
  mergeIdenticalRows,
  dropImpossibleDiaRows,
  analyzeCbScope,
  classifyHydrantEvidence,
  cbBlockHasContext,
  CbOccurrence,
} from './dedupe-scope';
import { StructureFact } from './types';

const st = (o: Partial<StructureFact> & { description: string }): StructureFact => ({
  topElevation: null, lowInvert: null, highInvert: null, pipeOutDiameter: null,
  structureType: null, depth: null, diameter: null, ...o,
});

describe('PR97 fingerprint+suffix duplicates (132)', () => {
  const mh101 = st({ description: 'MH101', topElevation: 219.13, lowInvert: 215.4, diameter: 2400, depth: 3.73 });
  it('merges the diameter-suffix re-read MH101-2400M into MH 101', () => {
    const out = mergeFingerprintSuffixDuplicates([
      mh101,
      st({ description: 'MH101-2400M', topElevation: 219.13, lowInvert: 215.4, diameter: 2400, depth: 3.73 }),
    ]);
    expect(out.structures.map((s) => s.description)).toEqual(['MH101']);
    expect(out.merged).toHaveLength(1);
  });
  it('merges single-digit-insertion re-reads (CBMH1035, CBMH1032, MH1041)', () => {
    const out = mergeFingerprintSuffixDuplicates([
      st({ description: 'CBMH103', topElevation: 219.7, lowInvert: 216.61, highInvert: 216.64, diameter: 1500, depth: 3.39 }),
      st({ description: 'CBMH1035', topElevation: 219.7, lowInvert: 216.61, highInvert: 216.64, diameter: 1500, depth: 3.39 }),
      st({ description: 'CBMH102', topElevation: 219.3, lowInvert: 216.42, highInvert: 216.45, diameter: 1500, depth: 3.18 }),
      st({ description: 'CBMH1032', topElevation: 219.3, lowInvert: 216.42, highInvert: 216.45, diameter: 1500, depth: 3.18 }),
      st({ description: 'MH104', topElevation: 219.25, lowInvert: 216.14, highInvert: 216.19, diameter: 1500, depth: 3.11 }),
      st({ description: 'MH1041', topElevation: 219.25, lowInvert: 216.14, highInvert: 216.19, diameter: 1500, depth: 3.11 }),
    ]);
    expect(out.structures.map((s) => s.description)).toEqual(['CBMH103', 'CBMH102', 'MH104']);
  });
  it('twin guard: MH101C / MH102C share a fingerprint and both survive', () => {
    const twin = { topElevation: 219.72, lowInvert: 215.7, highInvert: 217.51, diameter: 1200, depth: 4.02 };
    const out = mergeFingerprintSuffixDuplicates([
      st({ description: 'MH101C', ...twin }),
      st({ description: 'MH102C', ...twin }),
    ]);
    expect(out.structures).toHaveLength(2);
    expect(out.merged).toEqual([]);
  });
  it('letter-suffix and different-fingerprint rows never merge', () => {
    const out = mergeFingerprintSuffixDuplicates([
      mh101,
      st({ description: 'MH101A', topElevation: 219.13, lowInvert: 215.4, diameter: 2400, depth: 3.73 }),
      st({ description: 'MH1011', topElevation: 220.0, lowInvert: 215.4, diameter: 2400, depth: 4.6 }),
      st({ description: 'SAN MH1011', topElevation: 219.13, lowInvert: 215.4, diameter: 2400, depth: 3.73 }),
    ]);
    expect(out.structures).toHaveLength(4);
  });
  it('diameter suffix must equal the structure diameter', () => {
    const out = mergeFingerprintSuffixDuplicates([
      mh101,
      st({ description: 'MH101-1800M', topElevation: 219.13, lowInvert: 215.4, diameter: 2400, depth: 3.73 }),
    ]);
    expect(out.structures).toHaveLength(2);
  });
});

describe('PR97 prefix-variant enumeration merge (056; legit pair 146)', () => {
  it('drops the rim-only bare variant beside the priced SAN form', () => {
    const out = mergePrefixVariantEnumeration([
      st({ description: 'SAN MH 3C', topElevation: 209.62, lowInvert: 204.87, depth: 4.75 }),
      st({ description: 'MH 3C', topElevation: 209.62 }),
    ]);
    expect(out.structures.map((s) => s.description)).toEqual(['SAN MH 3C']);
  });
  it('drops a field-empty SAN/CTL variant beside the priced bare form', () => {
    const out = mergePrefixVariantEnumeration([
      st({ description: 'MH11', topElevation: 185.54, lowInvert: 182.65, depth: 2.89, diameter: 1200 }),
      st({ description: 'CTL MH 11' }),
      st({ description: 'MH 1', topElevation: 292.3, lowInvert: 290.15, depth: 2.15 }),
      st({ description: 'SAN MH 1' }),
    ]);
    expect(out.structures.map((s) => s.description)).toEqual(['MH11', 'MH 1']);
  });
  it('legit-pair guard: both-priced storm+sanitary twins survive (146)', () => {
    const out = mergePrefixVariantEnumeration([
      st({ description: 'SAN MH 6', topElevation: 89.77, lowInvert: 85.53, depth: 4.24 }),
      st({ description: 'MH 6', topElevation: 91.02, lowInvert: 87.89, depth: 3.13, diameter: 1800 }),
    ]);
    expect(out.structures).toHaveLength(2);
    expect(out.merged).toEqual([]);
  });
  it('enumeration row beside two priced forms is ambiguous and stays', () => {
    const out = mergePrefixVariantEnumeration([
      st({ description: 'SAN MH 6', topElevation: 89.77, lowInvert: 85.53, depth: 4.24 }),
      st({ description: 'MH 6', topElevation: 91.02, lowInvert: 87.89, depth: 3.13 }),
      st({ description: 'CTL MH 6' }),
    ]);
    expect(out.structures).toHaveLength(3);
  });
});

describe('PR97 identical rows + impossible diameter', () => {
  it('merges identical hydrant rows to max qty (063: 1+1, truth 1)', () => {
    const out = mergeIdenticalRows(
      [{ specialName: 'HYDRANT ASSEMBLY', quantity: 1 }, { specialName: 'HYDRANT ASSEMBLY', quantity: 1 }],
      (r) => r.specialName,
    );
    expect(out.rows).toEqual([{ specialName: 'HYDRANT ASSEMBLY', quantity: 1 }]);
  });
  it('merges duplicate tee rows to max, keeps distinct fittings', () => {
    const out = mergeIdenticalRows(
      [
        { specialName: '150 TEE', quantity: 1 }, { specialName: '300 TEE', quantity: 1 },
        { specialName: '150 TEE', quantity: 2 },
      ],
      (r) => r.specialName,
    );
    expect(out.rows).toEqual([
      { specialName: '150 TEE', quantity: 2 }, { specialName: '300 TEE', quantity: 1 },
    ]);
  });
  it('drops 15*11.25 BEND (angle read as diameter), keeps 50mm fittings', () => {
    const out = dropImpossibleDiaRows(
      [
        { specialName: '15*11.25 BEND', quantity: 1 },
        { specialName: '50*90 BEND', quantity: 1 },
        { specialName: '200*11.25 BEND', quantity: 1 },
        { specialName: '200*15 TEE', quantity: 1 },
        { specialName: 'HYDRANT ASSEMBLY', quantity: 1 },
      ],
      (r) => r.specialName,
    );
    expect(out.rows.map((r) => r.specialName)).toEqual(['50*90 BEND', '200*11.25 BEND', 'HYDRANT ASSEMBLY']);
    expect(out.dropped).toEqual(['15*11.25 BEND', '200*15 TEE']);
  });
});

const occ = (o: Partial<CbOccurrence> & { key: string }): CbOccurrence => ({
  type: 'SINGLE_CB', num: parseInt(o.key.replace(/\D/g, ''), 10) || null,
  form: 'plain', status: 'bare', context: false, cluster: 'tile 1', ...o,
});

describe('PR97 CB scope — plain enumeration (129)', () => {
  const enumeration = Array.from({ length: 40 }, (_, i) => occ({ key: `CB${i + 1}`, cluster: 'tile 11' }));
  const context = [1, 2, 4, 5, 6].map((n) => occ({ key: `CB${n}`, context: true, cluster: 'tile 22' }));
  it('demotes bare-only labels, keeps the invert/grate-context subset (truth 5)', () => {
    const a = analyzeCbScope([...enumeration, ...context]);
    expect(a.caps.get('SINGLE_CB')).toBe(5);
    expect(a.excluded.get('SINGLE_CB')!.size).toBe(35);
    expect(a.excluded.get('SINGLE_CB')!.has('CB3')).toBe(true); // T/G-only is not context
  });
  it('no context subset, no demotion', () => {
    const a = analyzeCbScope(enumeration);
    expect(a.excluded.size).toBe(0);
  });
  it('legit large site with context on every label is untouched (156 shape)', () => {
    const legit = Array.from({ length: 13 }, (_, i) => occ({ key: `CB${i + 1}`, context: true, cluster: 'tile 1' }));
    const a = analyzeCbScope(legit);
    expect(a.excluded.size).toBe(0);
  });
  it('short or sparse bare clusters do not fire (079 shape: 8 at 0.33)', () => {
    const sparse = [2, 5, 9, 11, 14, 18, 21, 25].map((n) => occ({ key: `CB${n}`, cluster: 'tile 5' }));
    const a = analyzeCbScope([...sparse, occ({ key: 'CB2', context: true, cluster: 'tile 2' })]);
    expect(a.excluded.size).toBe(0);
  });
  it('cbBlockHasContext: invert/grate yes, T/G-only no', () => {
    expect(cbBlockHasContext(['CB 1', '600x600mm', '257.88', 'NW 256.55'])).toBe(true);
    expect(cbBlockHasContext(['CB4', 'LID. 276.51', 'INV. 275.35'])).toBe(true);
    expect(cbBlockHasContext(['CB 3', 'T/G 259.17'])).toBe(false);
    expect(cbBlockHasContext(['CB 7'])).toBe(false);
  });
});

describe('PR97 CB scope — EX-hash schedule (094; PROP hash survives 069)', () => {
  const exHash = [1, 2, 3, 4, 5, 7, 9, 10, 11, 12, 13, 14, 16].map((n) =>
    occ({ key: `CB${n}`, form: 'hash', status: 'existing', cluster: 'tile 37' }));
  const bareHash = Array.from({ length: 16 }, (_, i) =>
    occ({ key: `CB${i + 1}`, form: 'hash', cluster: 'tile 43' }));
  const plan = [occ({ key: 'CB1', context: true }), occ({ key: 'CB2', context: true }), occ({ key: 'CB3A', context: true })];
  it('excludes hash-only labels, keeps non-hash plan labels (truth 3)', () => {
    const a = analyzeCbScope([...exHash, ...bareHash, ...plan]);
    expect(a.caps.get('SINGLE_CB')).toBe(3);
    expect(a.excluded.get('SINGLE_CB')!.has('CB16')).toBe(true);
    expect(a.excluded.get('SINGLE_CB')!.has('CB1')).toBe(false);
  });
  it('proposed hash labels survive (069 PROP. CB#1/#2)', () => {
    const a = analyzeCbScope([
      ...exHash, ...bareHash,
      occ({ key: 'CB1', form: 'hash', status: 'proposed', context: true }),
      occ({ key: 'CB2', form: 'hash', status: 'proposed', context: true }),
    ]);
    expect(a.excluded.get('SINGLE_CB')!.has('CB1')).toBe(false);
    expect(a.excluded.get('SINGLE_CB')!.has('CB2')).toBe(false);
  });
  it('small EX-hash overlap does not fire', () => {
    const a = analyzeCbScope([
      occ({ key: 'CB5', form: 'hash', status: 'existing' }),
      occ({ key: 'CB5', form: 'hash' }),
      occ({ key: 'CB6', form: 'hash' }),
    ]);
    expect(a.excluded.size).toBe(0);
  });
});

describe('PR97 hydrant evidence (058/069/108 drop; 154/179/063 keep)', () => {
  it('EX-only evidence drops (058)', () => {
    expect(classifyHydrantEvidence(['EX. HYDRANT'])).toBe('existing-only');
  });
  it('removal-and-reinstatement note stays removal evidence (069)', () => {
    expect(classifyHydrantEvidence([
      'EXISTING FIRE HYDRANT TO BE REMOVED AND REINSTATED TO SUIT NEW ISLAND. ' +
      'CONTRACTOR TO CUT EXISTING WATER SERVICE LINE AND REINSTATE NEW HYDRANT IN PROPOSED LOCATION.',
      'EX. HYDRANT',
    ])).toBe('existing-only');
  });
  it('EX + TO BE REMOVED drops; hydrant-tee reference is not evidence (108)', () => {
    expect(classifyHydrantEvidence([
      'EX. HYDRANT | TO BE REMOVED',
      'EX. WTM TO BE REMOVED AND CAPPED AT HYDRANT TEE',
    ])).toBe('existing-only');
  });
  it('testing-source note is not inventory evidence — no-evidence keeps (154)', () => {
    expect(classifyHydrantEvidence(['Ex. FIRE HYDRANT | SOURCE OF WATER FOR | WATERMAIN TESTING'])).toBe('none');
  });
  it('new + existing keeps (179 scope project, not exact-droppable)', () => {
    expect(classifyHydrantEvidence(['New FIRE HYDRANT | + VALVE & BOX', 'Ex.FIRE HYDRANT'])).toBe('proposed');
  });
  it('PR hydrant and hydrant leads are proposed evidence (063/079)', () => {
    expect(classifyHydrantEvidence(['PR FIRE HYDRANT'])).toBe('proposed');
    expect(classifyHydrantEvidence(['13.64m-150mmØ PVC HYDRANT LEAD'])).toBe('proposed');
  });
  it('no hydrant blocks is no-evidence, never existing-only (policy, not exact)', () => {
    expect(classifyHydrantEvidence(['200mmØ PVC WATERMAIN'])).toBe('none');
    expect(classifyHydrantEvidence([])).toBe('none');
  });
});
