import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EPOCH_DATE, addDays, weekdayOf } from '../src/shared/engine/date.ts';
import { generateInfinitePuzzle, publicPuzzle, randomInfiniteMutations } from '../src/shared/engine/generator.ts';
import { dayPlan } from '../src/shared/engine/schedule.ts';
import { initialState, stateKey } from '../src/shared/engine/sim.ts';
import { compileWorld } from '../src/shared/engine/world.ts';
import type { GameState, MutationId, Puzzle } from '../src/shared/engine/types.ts';
import { at, co, makePuzzle } from './helpers.ts';

type PeriodicCase = {
  name: string;
  expectedPeriod: number;
  puzzle: Puzzle;
};

const PERIODIC_CASES: PeriodicCase[] = [
  {
    name: 'PHASE_GATES',
    expectedPeriod: 2,
    puzzle: makePuzzle({ mutations: ['PHASE_GATES'], gates: [{ ...co(3, 1), polarity: 0 }] })
  },
  {
    name: 'OVERCLOCK',
    expectedPeriod: 3,
    puzzle: makePuzzle({ mutations: ['OVERCLOCK'] })
  },
  {
    name: 'PHASE_SHIFT',
    expectedPeriod: 4,
    puzzle: makePuzzle({ mutations: ['PHASE_SHIFT'] })
  },
  {
    name: 'PORTALS',
    expectedPeriod: 6,
    puzzle: makePuzzle({
      mutations: ['PORTALS'],
      portals: [
        { ...co(1, 1), label: 0 },
        { ...co(1, 5), label: 1 }
      ]
    })
  },
  {
    name: 'VENTILATION',
    expectedPeriod: 2,
    puzzle: makePuzzle({ mutations: ['VENTILATION'], vents: [{ ...co(2, 2), dir: 'R' }] })
  },
  {
    name: 'GRAVITY',
    expectedPeriod: 12,
    puzzle: makePuzzle({ mutations: ['GRAVITY'] })
  },
  {
    name: 'LASERS',
    expectedPeriod: 12,
    puzzle: makePuzzle({ mutations: ['LASERS'], lasers: [{ ...co(0, 3), dir: 'D' }] })
  },
  {
    name: 'TURNTABLES',
    expectedPeriod: 12,
    puzzle: makePuzzle({ mutations: ['TURNTABLES'], turntables: [co(2, 2)] })
  },
  {
    name: 'PHASE_LAYERS',
    expectedPeriod: 4,
    puzzle: makePuzzle({ mutations: ['PHASE_LAYERS'], phaseTiles: [{ ...co(2, 2), layer: 0 }] })
  },
  {
    name: 'PULSE_BEAM',
    expectedPeriod: 14,
    puzzle: makePuzzle({ mutations: ['PULSE_BEAM'], beam: { axis: 'row', start: 0, step: 1 } })
  },
  {
    name: 'ORBITAL_CELLS',
    expectedPeriod: 4,
    puzzle: makePuzzle({
      mutations: ['ORBITAL_CELLS'],
      orbits: [[co(2, 2), co(2, 3), co(3, 3), co(3, 2)], [co(3, 4)]]
    })
  },
  {
    name: 'SHUTTLES',
    expectedPeriod: 4,
    puzzle: makePuzzle({
      mutations: ['SHUTTLES'],
      shuttles: [[co(1, 1), co(1, 2), co(1, 3)]]
    })
  },
  {
    name: 'HATCHES',
    expectedPeriod: 6,
    puzzle: makePuzzle({
      mutations: ['HATCHES'],
      hatches: [co(0, 6)]
    })
  }
];

test('stateKey preserves periodic equivalence and non-equivalence across all timed mechanics', () => {
  for (const { name, expectedPeriod, puzzle } of PERIODIC_CASES) {
    const w = compileWorld(puzzle);
    assert.equal(w.period, expectedPeriod, `${name}: expected period ${expectedPeriod}, got ${w.period}`);
    const base = initialState(w);

    for (const turn of [0, 1, 5, 256]) {
      const k0 = stateKey(w, { ...base, turn });
      assert.equal(
        stateKey(w, { ...base, turn: turn + w.period }),
        k0,
        `${name}: turn ${turn} and ${turn + w.period} must share stateKey`
      );
      assert.equal(
        stateKey(w, { ...base, turn: turn + 2 * w.period }),
        k0,
        `${name}: turn ${turn} and ${turn + 2 * w.period} must share stateKey`
      );
      for (let k = 1; k < w.period; k++) {
        assert.notEqual(
          stateKey(w, { ...base, turn: turn + k }),
          k0,
          `${name}: turn ${turn} and ${turn + k} must produce distinct stateKeys`
        );
      }
    }
  }
});

test('stateKey for FLOOD distinguishes turns 0..6 and saturates at turn >= 6', () => {
  const w = compileWorld(makePuzzle({ mutations: ['FLOOD'], flood: { edge: 'U' } }));
  assert.equal(w.hasFlood, true);
  assert.equal(w.period, 1);
  const base = initialState(w);

  const earlyKeys = new Set<string | number>();
  for (let turn = 0; turn <= 6; turn++) {
    earlyKeys.add(stateKey(w, { ...base, turn }));
  }
  assert.equal(earlyKeys.size, 7, 'turns 0..6 must all have distinct stateKeys under FLOOD');

  const k6 = stateKey(w, { ...base, turn: 6 });
  assert.equal(stateKey(w, { ...base, turn: 7 }), k6);
  assert.equal(stateKey(w, { ...base, turn: 20 }), k6);
  assert.equal(stateKey(w, { ...base, turn: 256 }), k6);
  assert.equal(stateKey(w, { ...base, turn: 257 }), k6);
});

test('stateKey always preserves non-periodic evolving state across full periodic cycles', () => {
  // INFECTION blight
  {
    const w = compileWorld(makePuzzle({ mutations: ['INFECTION'], blight: [co(1, 1)] }));
    const s0 = initialState(w);
    const sCycleSame: GameState = { ...s0, turn: w.period, blight: s0.blight.slice() };
    assert.equal(stateKey(w, sCycleSame), stateKey(w, s0));

    const extraBlight = s0.blight.slice();
    extraBlight[at(1, 2)] = 1;
    const sBlighted: GameState = { ...s0, turn: w.period, blight: extraBlight };
    assert.notEqual(stateKey(w, sBlighted), stateKey(w, s0));
  }

  // DECAY cracked / collapsed / filled
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['DECAY', 'PHASE_GATES'],
        cracked: [co(2, 2)],
        gates: [{ ...co(3, 1), polarity: 0 }]
      })
    );
    const s0 = initialState(w);
    const cracked = s0.decay.slice();
    cracked[at(2, 2)] = 1;
    const collapsed = s0.decay.slice();
    collapsed[at(2, 2)] = 0;
    const filled = s0.decay.slice();
    filled[at(2, 2)] = -2;

    const keys = new Set([
      stateKey(w, s0),
      stateKey(w, { ...s0, turn: w.period, decay: cracked }),
      stateKey(w, { ...s0, turn: w.period, decay: collapsed }),
      stateKey(w, { ...s0, turn: w.period, decay: filled })
    ]);
    assert.equal(keys.size, 4);
  }

  // CRATES positions
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['CRATES', 'PHASE_GATES'],
        crates: [co(2, 2)],
        gates: [{ ...co(3, 1), polarity: 0 }]
      })
    );
    const s0 = initialState(w);
    const sMoved: GameState = { ...s0, turn: w.period, crates: [at(2, 3)] };
    assert.notEqual(stateKey(w, sMoved), stateKey(w, s0));
  }

  // KEYS
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['KEYS', 'PHASE_GATES'],
        keys: [co(1, 1)],
        locks: [co(1, 5)],
        gates: [{ ...co(3, 1), polarity: 0 }]
      })
    );
    const s0 = initialState(w);
    const sPicked: GameState = { ...s0, turn: w.period, keys: 1, keysTaken: 1, locksOpen: 0 };
    const sUnlocked: GameState = { ...s0, turn: w.period, keys: 0, keysTaken: 1, locksOpen: 1 };
    const keys = new Set([stateKey(w, s0), stateKey(w, sPicked), stateKey(w, sUnlocked)]);
    assert.equal(keys.size, 3);
  }

  // PAINT
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['PAINT', 'PHASE_GATES'],
        paintPads: [{ ...co(1, 1), color: 0 }],
        paintGates: [{ ...co(1, 5), color: 0 }],
        gates: [{ ...co(3, 1), polarity: 0 }]
      })
    );
    const s0 = initialState(w);
    const sColor1: GameState = { ...s0, turn: w.period, paint: 1 };
    const sColor2: GameState = { ...s0, turn: w.period, paint: 2 };
    const keys = new Set([stateKey(w, s0), stateKey(w, sColor1), stateKey(w, sColor2)]);
    assert.equal(keys.size, 3);
  }

  // LOW_CHARGE
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['LOW_CHARGE', 'PHASE_GATES'],
        chargers: [co(1, 1)],
        charge: 6,
        gates: [{ ...co(3, 1), polarity: 0 }]
      })
    );
    const s0 = initialState(w);
    const sDrained: GameState = { ...s0, turn: w.period, charge: 3 };
    assert.notEqual(stateKey(w, sDrained), stateKey(w, s0));
  }
});

test('stateKey works cleanly for turn >= 256 on both numeric and string key worlds', () => {
  const numericWorld = compileWorld(
    makePuzzle({
      mutations: ['PULSE_BEAM', 'LOW_CHARGE', 'KEYS', 'PAINT'],
      beam: { axis: 'row', start: 0, step: 1 },
      chargers: [co(1, 1)],
      charge: 6,
      keys: [co(2, 1)],
      locks: [co(2, 5)],
      paintPads: [{ ...co(4, 1), color: 0 }],
      paintGates: [{ ...co(4, 5), color: 0 }]
    })
  );
  const stringWorld = compileWorld(
    makePuzzle({
      mutations: ['DECAY', 'INFECTION', 'CRATES', 'GRAVITY'],
      cracked: [co(2, 2)],
      blight: [co(1, 1)],
      crates: [co(4, 2)]
    })
  );

  for (const w of [numericWorld, stringWorld]) {
    const base = initialState(w);
    const seen = new Set<string | number>();
    for (let offset = 0; offset < w.period; offset++) {
      const k = stateKey(w, { ...base, turn: 256 + offset });
      if (typeof k === 'number') {
        assert.ok(Number.isSafeInteger(k), `numeric stateKey must be a safe integer, got ${k}`);
      } else {
        assert.ok(k.length > 0, 'string stateKey must be non-empty');
      }
      seen.add(k);
    }
    assert.equal(seen.size, w.period);
    assert.equal(stateKey(w, { ...base, turn: 256 + 100 * w.period }), stateKey(w, { ...base, turn: 256 }));
  }
});

test('publicPuzzle strips solution completely so puzzle.solution === undefined', () => {
  const full = makePuzzle({
    mutations: ['GRAVITY'],
    par: 6,
    solution: 'RRRRRR'
  });
  const stripped = publicPuzzle(full);
  assert.equal(stripped.solution, undefined);
  assert.equal('solution' in stripped, false);
  assert.equal(stripped.par, 6);
  assert.equal(stripped.dateKey, full.dateKey);
  assert.deepEqual(stripped.mutations, full.mutations);
  assert.equal(full.solution, 'RRRRRR', 'publicPuzzle must not mutate the input puzzle');
});

test('generateInfinitePuzzle is anchored to EPOCH_DATE and independent of wall-clock time', () => {
  const origDateNow = Date.now;
  let baseline: Puzzle;
  try {
    Date.now = () => Date.parse('2026-06-15T12:00:00Z');
    baseline = generateInfinitePuzzle('warmup', 1, 'epoch-anchor-seed');

    Date.now = () => Date.parse('2031-11-29T23:59:59Z');
    const shifted = generateInfinitePuzzle('warmup', 1, 'epoch-anchor-seed');

    assert.deepEqual(shifted, baseline);
  } finally {
    Date.now = origDateNow;
  }

  // Warmup maps to Monday (weekday 1); week 1 from EPOCH_DATE ('2026-01-01', Thursday) is '2026-01-12'.
  const expectedOffset = (1 - weekdayOf(EPOCH_DATE) + 7) % 7;
  assert.equal(baseline.dateKey, addDays(EPOCH_DATE, expectedOffset + 7));
  assert.equal(baseline.weekday, 1);
  assert.equal(baseline.tier, 'warmup');
  assert.equal(baseline.communityPick, null);
});

test('randomInfiniteMutations for warmup does not disproportionately select VENTILATION', () => {
  const plan = dayPlan('2026-01-12');
  assert.equal(plan.tier.id, 'warmup');
  assert.equal(plan.tier.slots, 1);

  const totalSeeds = 30;
  let ventilationCount = 0;
  for (let i = 0; i < totalSeeds; i++) {
    const picked: MutationId[] = randomInfiniteMutations(plan, `warmup-dist-seed-${i}`);
    assert.equal(picked.length, 1);
    if (picked[0] === 'VENTILATION') ventilationCount++;
  }
  assert.ok(
    ventilationCount / totalSeeds < 0.25,
    `expected VENTILATION in < 25% of 30 warmup seeds, got ${ventilationCount}/${totalSeeds}`
  );
});

test('generateInfinitePuzzle tricky tier maps deterministically to both Wednesday (3) and Thursday (4)', () => {
  const wedFirst = generateInfinitePuzzle('tricky', 1, 'seed-0');
  const wedSecond = generateInfinitePuzzle('tricky', 1, 'seed-0');
  assert.equal(wedFirst.weekday, 3);
  assert.equal(weekdayOf(wedFirst.dateKey), 3);
  assert.equal(wedFirst.tier, 'tricky');
  assert.deepEqual(wedSecond, wedFirst);

  const thuFirst = generateInfinitePuzzle('tricky', 1, 'seed-3');
  const thuSecond = generateInfinitePuzzle('tricky', 1, 'seed-3');
  assert.equal(thuFirst.weekday, 4);
  assert.equal(weekdayOf(thuFirst.dateKey), 4);
  assert.equal(thuFirst.tier, 'tricky');
  assert.deepEqual(thuSecond, thuFirst);
});
