import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  difficultyOf,
  difficultyScore,
  naiveMoves,
  planningDifficultyOf,
  puzzleDifficultyScore,
  walkLeft
} from '../src/shared/engine/difficulty.ts';
import { TIERS } from '../src/shared/engine/schedule.ts';
import { initialState } from '../src/shared/engine/sim.ts';
import { solve } from '../src/shared/engine/solver.ts';
import type { StepEvent } from '../src/shared/engine/types.ts';
import { compileWorld } from '../src/shared/engine/world.ts';
import { at, co, makePuzzle, walls } from './helpers.ts';

test('a straight walk is easy: every reference player matches par', () => {
  const w = compileWorld(makePuzzle({ mutations: [] }));
  const par = solve(w).par;
  assert.equal(par, 6);
  assert.equal(naiveMoves(w, initialState(w), 1, 20), 6);
  assert.equal(difficultyOf(w, initialState(w), par), 0);
});

test('a single errand (a plate for a door) is easy to figure out', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['BLAST_DOORS'],
      grid: walls([0, 5], [1, 5]),
      exit: co(0, 6),
      doors: [co(1, 6)],
      plates: [co(6, 0)],
      start: co(3, 3),
      cells: [co(3, 4), co(3, 2)]
    })
  );
  const par = solve(w).par;
  assert.ok(difficultyOf(w, initialState(w), par) <= 1);
});

test('the naive player is deterministic', () => {
  const w = compileWorld(makePuzzle({ mutations: ['GRAVITY'], start: co(0, 0), cells: [co(6, 6), co(0, 6)], exit: co(6, 0) }));
  const par = solve(w).par;
  assert.equal(difficultyOf(w, initialState(w), par), difficultyOf(w, initialState(w), par));
});

test('waiting one move at a closed phase gate does not inflate difficulty', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['PHASE_GATES'],
      grid: walls([0, 3], [1, 3], [2, 3], [4, 3], [5, 3], [6, 3]),
      start: co(3, 2),
      cells: [co(3, 4), co(3, 5)],
      exit: co(3, 6),
      gates: [{ r: 3, c: 3, polarity: 0 }]
    })
  );
  const par = solve(w).par;
  assert.equal(par, 5);
  assert.equal(naiveMoves(w, initialState(w), 1, 20), 5);
  assert.equal(difficultyOf(w, initialState(w), par), 0);
});

test('low-charge planner avoids zero-charge dead states and reaches chargers', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['LOW_CHARGE'],
      start: co(3, 0),
      cells: [co(3, 3), co(3, 5)],
      exit: co(3, 6),
      chargers: [co(3, 2)],
      charge: 2
    })
  );
  const par = solve(w).par;
  assert.equal(par, 6);
  assert.equal(naiveMoves(w, initialState(w), 2, 20), 6);
  assert.equal(difficultyOf(w, initialState(w), par), 0);
});

test('multi-rule difficulty counts only mechanics exercised on the verified route', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['CRYO_SLICK', 'SPRINGS'],
      ice: [co(3, 1)],
      springs: [co(3, 2)]
    })
  );
  const par = 6;
  const unused: StepEvent[][] = [[]];
  const used: StepEvent[][] = [[
    { t: 'slide', from: at(3, 0), to: at(3, 1) },
    { t: 'spring', from: at(3, 1), to: at(3, 2) }
  ]];

  const greedyEach = [6, 6, 6, 6, 6];
  assert.equal(difficultyScore(greedyEach, par), 0);
  assert.equal(puzzleDifficultyScore(w, greedyEach, par, unused, []), 0);
  assert.equal(puzzleDifficultyScore(w, greedyEach, par, used, []), 0);

  const trappedEach = [8, 8, 8, 6, 6];
  const base = difficultyScore(trappedEach, par);
  assert.equal(base, 2);
  assert.equal(puzzleDifficultyScore(w, trappedEach, par, unused, []), base);
  assert.equal(puzzleDifficultyScore(w, trappedEach, par, used, []), base + Math.min(2, 2));
});

test('one-rule tutorials do not gain difficulty merely for triggering their mechanic', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRYO_SLICK'], ice: [co(3, 1)] }));
  const each = [6, 6, 6, 6, 6];
  const events: StepEvent[][] = [[{ t: 'slide', from: 21, to: 22 }]];
  assert.equal(puzzleDifficultyScore(w, each, 6, events, []), difficultyScore(each, 6));
});

// P0 regression tests

test('P0: greedy-solvable puzzles with 2 or 3 credited mutations score 0 and cannot pass standard, tricky, or anomaly gates', () => {
  const each = [6, 6, 6, 6, 6];
  const par = 6;

  const twoRule = compileWorld(
    makePuzzle({
      mutations: ['CRYO_SLICK', 'SPRINGS'],
      ice: [co(3, 1)],
      springs: [co(3, 2)]
    })
  );
  const twoEvents: StepEvent[][] = [[
    { t: 'slide', from: at(3, 0), to: at(3, 1) },
    { t: 'spring', from: at(3, 1), to: at(3, 2) }
  ]];
  const twoScore = puzzleDifficultyScore(twoRule, each, par, twoEvents, []);
  assert.equal(twoScore, 0);

  const threeRule = compileWorld(
    makePuzzle({
      mutations: ['CRYO_SLICK', 'SPRINGS', 'PORTALS'],
      ice: [co(3, 1)],
      springs: [co(3, 2)],
      portals: [
        { r: 3, c: 3, label: 0 },
        { r: 3, c: 5, label: 0 }
      ]
    })
  );
  const threeEvents: StepEvent[][] = [[
    { t: 'slide', from: at(3, 0), to: at(3, 1) },
    { t: 'spring', from: at(3, 1), to: at(3, 2) },
    { t: 'portal', from: at(3, 3), to: at(3, 5) }
  ]];
  const threeScore = puzzleDifficultyScore(threeRule, each, par, threeEvents, []);
  assert.equal(threeScore, 0);

  const standardMin = TIERS[2]?.difficulty ?? 5;
  const trickyMinA = TIERS[3]?.difficulty ?? 6;
  const trickyMinB = TIERS[4]?.difficulty ?? 7;
  const anomalyMin = TIERS[0]?.difficulty ?? 9;
  for (const score of [twoScore, threeScore]) {
    assert.ok(score < standardMin);
    assert.ok(score < trickyMinA);
    assert.ok(score < trickyMinB);
    assert.ok(score < anomalyMin);
  }

  const solvedPar = solve(twoRule).par;
  const s0 = initialState(twoRule);
  assert.equal(planningDifficultyOf(twoRule, s0, solvedPar), 0);
  assert.equal(difficultyOf(twoRule, s0, solvedPar), 0);
});

test('P0: VENTILATION single-mutation puzzle with base === 0 scores 0 (no 3.5 bypass)', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['VENTILATION'],
      vents: [{ r: 3, c: 1, dir: 'R' }],
      start: co(3, 0),
      cells: [co(3, 2), co(3, 4)],
      exit: co(3, 6)
    })
  );
  const each = [6, 6, 6, 6, 6];
  const events: StepEvent[][] = [[{ t: 'vent', from: at(3, 1), to: at(3, 2) }]];
  assert.equal(puzzleDifficultyScore(w, each, 6, events, []), 0);

  const par = solve(w).par;
  const s0 = initialState(w);
  assert.equal(planningDifficultyOf(w, s0, par), 0);
  assert.equal(difficultyOf(w, s0, par), 0);
});

// P1 regression tests: route evidence

test('P1: incidental periodic events without route interaction do not add ruleLoad', () => {
  const each = [8, 8, 8, 6, 6];
  const par = 6;
  const base = difficultyScore(each, par);
  assert.equal(base, 2);

  // ORBITAL_CELLS: orbit tick without collecting a moved orbital cell
  {
    const w = compileWorld(makePuzzle({ mutations: ['ORBITAL_CELLS', 'CRYO_SLICK'], orbits: [[co(3, 2), co(2, 2)]] }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'orbit', index: 0, from: at(3, 2), to: at(2, 2) }]], [s]), base);
  }

  // TURNTABLES: spin tick without spinRide or courier stepping onto a rotated tile
  {
    const w = compileWorld(makePuzzle({ mutations: ['TURNTABLES', 'CRYO_SLICK'], turntables: [co(1, 1)] }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'spin', hub: at(1, 1) }]], [s]), base);
  }

  // SHUTTLES: shuttle movement without riding or crossing chasm
  {
    const w = compileWorld(makePuzzle({ mutations: ['SHUTTLES', 'CRYO_SLICK'], shuttles: [[co(0, 0), co(0, 1)]] }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'shuttle', index: 0, from: at(0, 0), to: at(0, 1) }]], [s]), base);
  }

  // HATCHES: hatch rotation without holding on a hatch or exiting via alternate hatch
  {
    const w = compileWorld(makePuzzle({ mutations: ['HATCHES', 'CRYO_SLICK'], hatches: [co(0, 6)] }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'hatch', from: at(3, 6), to: at(0, 6) }]], [s]), base);
  }

  // AFTERIMAGE: afterimage placement far from courier
  {
    const w = compileWorld(makePuzzle({ mutations: ['AFTERIMAGE', 'CRYO_SLICK'], start: co(3, 0) }));
    const s = { ...initialState(w), pos: at(3, 0), after: at(0, 6) };
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'after', at: at(0, 6) }]], [s]), base);
  }

  // INFECTION: blight spread far from courier
  {
    const w = compileWorld(makePuzzle({ mutations: ['INFECTION', 'CRYO_SLICK'], start: co(3, 0), blight: [co(6, 6)] }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'blight', at: at(6, 5) }]], [s]), base);
  }

  // DECAY: cracked tile collapse far from courier
  {
    const w = compileWorld(makePuzzle({ mutations: ['DECAY', 'CRYO_SLICK'], start: co(3, 0), cracked: [co(6, 6)] }));
    const s = initialState(w);
    s.decay[at(6, 6)] = 0;
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'collapse', at: at(6, 6) }]], [s]), base);
  }

  // PURSUER: pursuer movement outside Chebyshev distance 2
  {
    const w = compileWorld(makePuzzle({ mutations: ['PURSUER', 'CRYO_SLICK'], start: co(0, 0), pursuerStart: co(6, 6) }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'pursuer', from: at(6, 6), to: at(6, 5) }]], [s]), base);
  }

  // ECHO: echo movement far from courier without hitting plate/key/laser/door
  {
    const w = compileWorld(makePuzzle({ mutations: ['ECHO', 'CRYO_SLICK'], start: co(0, 0), echoStart: co(6, 6) }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'echo', from: at(6, 6), to: at(6, 5) }]], [s]), base);
  }

  // MIRROR_DRONE: drone movement far from courier without hitting plate/key/laser/door
  {
    const w = compileWorld(makePuzzle({ mutations: ['MIRROR_DRONE', 'CRYO_SLICK'], start: co(0, 0), droneStart: co(6, 6) }));
    const s = initialState(w);
    assert.equal(puzzleDifficultyScore(w, each, par, [[{ t: 'drone', from: at(6, 6), to: at(6, 5) }]], [s]), base);
  }
});

test('P1: FLOOD marks route evidence when adjacent to flooded tile or entering flood zone', () => {
  const each = [8, 8, 8, 6, 6];
  const par = 6;
  const base = difficultyScore(each, par);
  const w = compileWorld(makePuzzle({ mutations: ['FLOOD', 'CRYO_SLICK'], flood: { edge: 'L' } }));

  // Adjacent to flooded column 0 at turn 3
  const adjacentState = { ...initialState(w), turn: 3, pos: at(3, 1) };
  const adjacentEvents: StepEvent[][] = [[{ t: 'move', from: at(3, 1), to: at(3, 2), kind: 'walk' }]];
  assert.equal(puzzleDifficultyScore(w, each, par, adjacentEvents, [adjacentState]), base + 1);

  // Entering future flood zone (depth 2) at turn 0
  const zoneState = { ...initialState(w), turn: 0, pos: at(3, 2) };
  const zoneEvents: StepEvent[][] = [[{ t: 'move', from: at(3, 2), to: at(3, 1), kind: 'walk' }]];
  assert.equal(puzzleDifficultyScore(w, each, par, zoneEvents, [zoneState]), base + 1);
});

test('P1: PAYLOAD_MASS marks route evidence for light double-push, heavy belt immunity, and normal tier across >1 turn', () => {
  const each = [8, 8, 8, 6, 6];
  const par = 6;
  const base = difficultyScore(each, par);
  const w = compileWorld(
    makePuzzle({
      mutations: ['PAYLOAD_MASS', 'CONVEYOR'],
      conveyors: [{ r: 3, c: 1, dir: 'R' }]
    })
  );

  // Light tier (got === 0): 1 conveyor push only credits CONVEYOR; 2 pushes also credits PAYLOAD_MASS
  const lightState = { ...initialState(w), got: 0, pos: at(3, 0) };
  const singlePush: StepEvent[][] = [[
    { t: 'move', from: at(3, 0), to: at(3, 1), kind: 'walk' },
    { t: 'conveyor', from: at(3, 1), to: at(3, 2) }
  ]];
  const doublePush: StepEvent[][] = [[
    { t: 'move', from: at(3, 0), to: at(3, 1), kind: 'walk' },
    { t: 'conveyor', from: at(3, 1), to: at(3, 2) },
    { t: 'conveyor', from: at(3, 2), to: at(3, 3) }
  ]];
  assert.equal(puzzleDifficultyScore(w, each, par, singlePush, [lightState]), base + 1);
  assert.equal(puzzleDifficultyScore(w, each, par, doublePush, [lightState]), base + 2);

  // Heavy tier (got === 3): stepping onto a conveyor with 0 pushes credits PAYLOAD_MASS immunity
  const heavyState = { ...initialState(w), got: 3, pos: at(3, 0) };
  const heavyEvents: StepEvent[][] = [[{ t: 'move', from: at(3, 0), to: at(3, 1), kind: 'walk' }]];
  assert.equal(puzzleDifficultyScore(w, each, par, heavyEvents, [heavyState]), base + 1);

  // Normal tier (got === 1) on a later turn (> 1 turn) credits PAYLOAD_MASS alongside CONVEYOR
  const turn0 = { ...initialState(w), turn: 0, got: 0, pos: at(3, 0) };
  const turn1 = { ...initialState(w), turn: 1, got: 1, pos: at(3, 0) };
  const multiTurnEvents: StepEvent[][] = [
    [{ t: 'move', from: at(3, 0), to: at(3, 0), kind: 'walk' }],
    [
      { t: 'move', from: at(3, 0), to: at(3, 1), kind: 'walk' },
      { t: 'conveyor', from: at(3, 1), to: at(3, 2) }
    ]
  ];
  assert.equal(puzzleDifficultyScore(w, each, par, multiTurnEvents, [turn0, turn1]), base + 2);
});

test('P1: TETHER_PYLON marks route evidence at voluntary leash boundary without snap-back', () => {
  const each = [8, 8, 8, 6, 6];
  const par = 6;
  const base = difficultyScore(each, par);
  const w = compileWorld(
    makePuzzle({
      mutations: ['TETHER_PYLON', 'CRYO_SLICK'],
      tether: co(3, 3)
    })
  );
  const boundaryState = { ...initialState(w), pos: at(3, 5) };
  const events: StepEvent[][] = [[{ t: 'move', from: at(3, 5), to: at(3, 4), kind: 'walk' }]];
  assert.equal(puzzleDifficultyScore(w, each, par, events, [boundaryState]), base + 1);
});

test('P1: forced-movement and entity-mediated interactions mark route evidence', () => {
  const each = [8, 8, 8, 6, 6];
  const par = 6;
  const base = difficultyScore(each, par);

  // PHASE_GATES via conveyor
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['PHASE_GATES', 'CONVEYOR'],
        gates: [{ r: 3, c: 2, polarity: 0 }],
        conveyors: [{ r: 3, c: 1, dir: 'R' }]
      })
    );
    const events: StepEvent[][] = [[
      { t: 'move', from: at(3, 0), to: at(3, 1), kind: 'walk' },
      { t: 'conveyor', from: at(3, 1), to: at(3, 2) }
    ]];
    assert.equal(puzzleDifficultyScore(w, each, par, events, [initialState(w)]), base + 2);
  }

  // PHASE_GATES via portal
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['PHASE_GATES', 'PORTALS'],
        gates: [{ r: 3, c: 5, polarity: 0 }],
        portals: [
          { r: 3, c: 1, label: 0 },
          { r: 3, c: 5, label: 0 }
        ]
      })
    );
    const events: StepEvent[][] = [[
      { t: 'move', from: at(3, 0), to: at(3, 1), kind: 'walk' },
      { t: 'portal', from: at(3, 1), to: at(3, 5) }
    ]];
    assert.equal(puzzleDifficultyScore(w, each, par, events, [initialState(w)]), base + 2);
  }

  // CRATES blocking laser
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['LASERS', 'CRATES'],
        lasers: [{ r: 0, c: 3, dir: 'D' }],
        crates: [co(2, 3)]
      })
    );
    const s = { ...initialState(w), pos: at(6, 0), crates: [at(2, 3)] };
    assert.equal(puzzleDifficultyScore(w, each, par, [[]], [s]), base + 2);
  }

  // MIRROR_DRONE blocking laser
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['LASERS', 'MIRROR_DRONE'],
        lasers: [{ r: 0, c: 3, dir: 'D' }],
        droneStart: co(2, 3)
      })
    );
    const s = { ...initialState(w), pos: at(6, 0), drone: at(2, 3) };
    assert.equal(puzzleDifficultyScore(w, each, par, [[]], [s]), base + 2);
  }

  // CRATES holding blast door open
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['BLAST_DOORS', 'CRATES'],
        doors: [co(3, 3)],
        plates: [co(1, 1)],
        crates: [co(3, 3)]
      })
    );
    const s = { ...initialState(w), pos: at(6, 0), doorsOpen: true, crates: [at(3, 3)] };
    assert.equal(puzzleDifficultyScore(w, each, par, [[]], [s]), base + 2);
  }

  // MIRROR_DRONE holding blast door open
  {
    const w = compileWorld(
      makePuzzle({
        mutations: ['BLAST_DOORS', 'MIRROR_DRONE'],
        doors: [co(3, 3)],
        plates: [co(1, 1)],
        droneStart: co(3, 3)
      })
    );
    const s = { ...initialState(w), pos: at(6, 0), doorsOpen: true, drone: at(3, 3) };
    assert.equal(puzzleDifficultyScore(w, each, par, [[]], [s]), base + 2);
  }
});

test('P1: canEnterTile and slideTile stay consistent across WRAPAROUND + TETHER_PYLON', () => {
  // Wrapping across the left edge stays within tether distance 2 of (3, 0)
  const wrapTether = compileWorld(
    makePuzzle({
      mutations: ['WRAPAROUND', 'TETHER_PYLON'],
      tether: co(3, 0),
      start: co(3, 0),
      cells: [co(3, 6), co(3, 5)],
      exit: co(3, 6)
    })
  );
  const s0 = initialState(wrapTether);
  const par = solve(wrapTether).par;
  assert.equal(par, 3);
  assert.equal(walkLeft(wrapTether, s0), par);
  assert.equal(naiveMoves(wrapTether, s0, 1, 20), par);
  assert.equal(difficultyOf(wrapTether, s0, par), 0);

  // Ice slide across wrap edge beyond tether distance 2 snaps back to (3, 6)
  const wrapSlideTether = compileWorld(
    makePuzzle({
      mutations: ['WRAPAROUND', 'TETHER_PYLON', 'CRYO_SLICK'],
      tether: co(3, 1),
      ice: [co(3, 6)],
      start: co(3, 0),
      cells: [co(3, 1), co(3, 6)],
      exit: co(3, 6)
    })
  );
  const s1 = initialState(wrapSlideTether);
  const parSlide = solve(wrapSlideTether).par;
  assert.equal(parSlide, 3);
  assert.equal(walkLeft(wrapSlideTether, s1), parSlide);
  assert.equal(naiveMoves(wrapSlideTether, s1, 1, 20), parSlide);
  assert.equal(difficultyOf(wrapSlideTether, s1, parSlide), 0);
});
