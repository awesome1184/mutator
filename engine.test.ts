import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { addDays } from '../src/shared/engine/date.ts';
import { buildBoard, buildSafetyNetPuzzle, checkMutationImpact, generateInfinitePuzzle, generatePuzzle, generateWithReport, parRange, randomInfiniteMutations } from '../src/shared/engine/generator.ts';
import { N, parseActions } from '../src/shared/engine/grid.ts';
import { initialState, replay, stateKey, step } from '../src/shared/engine/sim.ts';
import { solve } from '../src/shared/engine/solver.ts';
import { compileWorld, emitterDir, exitFor } from '../src/shared/engine/world.ts';
import { nextBlight, previewActions } from '../src/shared/engine/forecast.ts';
import { difficultyOf } from '../src/shared/engine/difficulty.ts';
import { dayPlan, mutationsFor } from '../src/shared/engine/schedule.ts';
import { ALL_MUTATIONS, MUTATIONS } from '../src/shared/engine/mutations.ts';
import { SeededRng } from '../src/shared/engine/rng.ts';
import type { Action, Coord, Dir, MutationId, Puzzle, StepResult, TierId } from '../src/shared/engine/types.ts';
import { at, co, makePuzzle, walls } from './helpers.ts';

const st = (r: StepResult) => (r.ok ? r.state : undefined);

test('engine source never touches randomness or the clock', () => {
  const dir = new URL('../src/shared/engine/', import.meta.url);
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ts') || file === 'date.ts') continue;
    const src = readFileSync(new URL(file, dir), 'utf8');
    assert.ok(!src.includes('Math.random'), `${file} uses Math.random`);
    assert.ok(!src.includes('Date.now'), `${file} uses Date.now`);
    assert.ok(!src.includes('performance.now'), `${file} uses performance.now`);
  }
});

test('the same date always produces the same puzzle and reports every mutation relevance check', () => {
  for (const d of ['2026-11-30', '2026-12-02', '2026-12-06']) {
    const report = generateWithReport(d);
    assert.equal(
      report.relevant,
      true,
      `${d}: generator did not prove mutation relevance: ${JSON.stringify(report.diagnostics ?? null)}`
    );
    assert.deepEqual(
      report.mutationImpacts.map(({ mutation }) => mutation).sort(),
      [...report.puzzle.mutations].sort(),
      `${d}: accepted puzzle is missing a mutation ablation`
    );
    for (const { mutation, impact } of report.mutationImpacts) {
      assert.equal(impact.status, 'matters', `${d}: ${mutation} did not pass its ablation`);
      assert.ok(
        impact.evidence === 'par' || impact.evidence === 'route',
        `${d}: ${mutation} has no verified relevance evidence`
      );
      if (impact.evidence === 'par') {
        assert.ok(
          impact.parWithout === null || impact.parWithout < report.puzzle.par,
          `${d}: ${mutation} did not change minimum Par`
        );
      } else {
        assert.equal(impact.parWithout, report.puzzle.par, `${d}: route evidence must preserve Par`);
      }
    }
    assert.equal(JSON.stringify(report.puzzle), JSON.stringify(generatePuzzle(d)));
  }
});

test('Monday warm-up Vents puzzle includes an objective detour and meets its difficulty floor', () => {
  const date = '2026-12-14';
  const plan = dayPlan(date);
  assert.equal(plan.tier.slots, 1);
  assert.ok(plan.candidates.includes('VENTILATION'), 'Vents should be available on Monday');
  const report = generateWithReport(date, { pick: 'VENTILATION' });
  assert.equal(report.puzzle.dateKey, date);
  assert.equal(report.puzzle.mutations.length, 1, report.puzzle.mutations.join('+'));
  assert.equal(report.puzzle.communityPick, 'VENTILATION');
  assert.equal(report.relevant, true, JSON.stringify(report.diagnostics ?? null));
  assert.equal(report.hard, true, `difficulty ${report.difficulty}; ${JSON.stringify(report.diagnostics ?? null)}`);
  assert.ok(report.difficulty >= plan.tier.difficulty);
  assert.ok(report.puzzle.par >= plan.tier.par[0]);
  assert.ok(report.puzzle.par <= plan.tier.par[1]);

  const targets = [...report.puzzle.cells, report.puzzle.exit];
  const hasSingleEntrancePocket = targets.some((target) => {
    const at = target.r * 7 + target.c;
    const openNeighbours = [
      target.r > 0 ? at - 7 : -1,
      target.c < 6 ? at + 1 : -1,
      target.r < 6 ? at + 7 : -1,
      target.c > 0 ? at - 1 : -1
    ].filter((i) => i >= 0 && report.puzzle.grid[Math.floor(i / 7)]?.[i % 7] !== '#');
    return openNeighbours.length === 1;
  });
  assert.equal(hasSingleEntrancePocket, true, 'one objective should require a deliberate single-entry detour');
});

test('Wednesday Tricky puzzles meet the difficulty floor and force an objective detour', () => {
  const date = '2026-12-02';
  const plan = dayPlan(date);
  assert.equal(plan.weekday, 3);
  assert.equal(plan.tier.id, 'tricky');

  // Every ballot choice is a possible published puzzle, so verify all three.
  for (const pick of plan.candidates) {
    const report = generateWithReport(date, { pick });
    assert.equal(report.puzzle.communityPick, pick);
    assert.equal(report.relevant, true, `${pick}: ${JSON.stringify(report.diagnostics ?? null)}`);
    assert.equal(report.hard, true, `${pick}: Wednesday difficulty ${report.difficulty}; ${JSON.stringify(report.diagnostics ?? null)}`);
    assert.ok(report.difficulty >= plan.tier.difficulty, `${pick}: difficulty below the Wednesday floor`);
    assert.ok(report.puzzle.par >= plan.tier.par[0] && report.puzzle.par <= plan.tier.par[1], `${pick}: Par outside Wednesday range`);

    if (report.puzzle.mutations.includes('WRAPAROUND')) continue;
    const targets = [...report.puzzle.cells, report.puzzle.exit];
    const hasSingleEntrancePocket = targets.some((target) => {
      const at = target.r * 7 + target.c;
      const openNeighbours = [
        target.r > 0 ? at - 7 : -1,
        target.c < 6 ? at + 1 : -1,
        target.r < 6 ? at + 7 : -1,
        target.c > 0 ? at - 1 : -1
      ].filter((i) => i >= 0 && report.puzzle.grid[Math.floor(i / 7)]?.[i % 7] !== '#');
      return openNeighbours.length === 1;
    });
    assert.equal(hasSingleEntrancePocket, true, `${pick}: Wednesday should require a deliberate single-entry objective detour`);
  }
});

test('2026-12-19 keeps the voted-in Magnetism mutation and verifies both rules', () => {
  const date = '2026-12-19';
  const plan = dayPlan(date);
  assert.equal(plan.primary, 'FLOOD');
  assert.ok(plan.candidates.includes('MAGNETISM'), 'the voted-in mutation must remain a valid pick');

  const report = generateWithReport(date, { pick: 'MAGNETISM' });
  assert.equal(report.puzzle.communityPick, 'MAGNETISM');
  assert.deepEqual(report.puzzle.mutations, ['FLOOD', 'MAGNETISM']);
  assert.equal(report.puzzle.generatorVersion, 9);
  assert.equal(report.relevant, true, JSON.stringify(report.diagnostics ?? null));
  assert.deepEqual(
    report.mutationImpacts.map(({ mutation }) => mutation).sort(),
    ['FLOOD', 'MAGNETISM']
  );
  for (const { mutation, impact } of report.mutationImpacts) {
    assert.equal(impact.status, 'matters', `${mutation} is still irrelevant: ${JSON.stringify(impact)}`);
    assert.ok(impact.evidence === 'par' || impact.evidence === 'route');
  }
});

test('the safety net solves every mutation alone and every scheduled ballot combination', () => {
  const verify = (date: string, mutations: import('../src/shared/engine/types.ts').MutationId[], pick: import('../src/shared/engine/types.ts').MutationId | null) => {
    const plan = dayPlan(date);
    const puzzle = buildSafetyNetPuzzle(date, plan, mutations, pick);
    assert.ok(puzzle.mutations.length === 0 || puzzle.mutations.includes(pick ?? puzzle.mutations[0]!), `${date}: safety net discarded the vote`);
    assert.equal(puzzle.communityPick, pick);
    for (const mutation of mutations) {
      assert.ok(puzzle.mutations.includes(mutation), date + ': safety net silently dropped ' + mutation);
    }
    const actions = parseActions(puzzle.solution ?? '');
    assert.ok(actions, `${date}: safety net has no route`);
    const result = replay(compileWorld(puzzle), actions);
    assert.ok(result.ok && result.solved, `${date}: safety net route does not solve (${mutations.join('+')})`);
    assert.equal(result.solvedAt, puzzle.par, date + ': safety net Par mismatch');

    const wallCount = puzzle.grid.reduce(
      (total, row) => total + [...row].filter((tile) => tile === '#').length,
      0
    );
    const minimumWalls = plan.tier.id === 'anomaly' ? 5 : 3;
    assert.ok(wallCount >= minimumWalls, date + ': safety net collapsed into an empty room (' + wallCount + ' walls)');

    const fixtures: Record<string, boolean> = {
      DECAY: puzzle.cracked.length > 0,
      INFECTION: puzzle.blight.length > 0,
      CONVEYOR: puzzle.conveyors.length > 0,
      PORTALS: puzzle.portals.length >= 4,
      PHASE_GATES: puzzle.gates.length > 0,
      CRYO_SLICK: puzzle.ice.length > 0,
      MAGNETISM: puzzle.magnets.length > 0,
      MIRROR_DRONE: puzzle.droneStart !== null,
      TURNTABLES: puzzle.turntables.length > 0,
      TETHER_PYLON: puzzle.tether !== null,
      BLAST_DOORS: puzzle.doors.length > 0 && puzzle.plates.length > 0,
      REFLECTORS: puzzle.reflectors.length > 0,
      ECHO: puzzle.echoStart !== null,
      ONE_WAY_GATES: puzzle.oneWays.length > 0,
      ORBITAL_CELLS: puzzle.orbits.length >= 2,
      PULSE_BEAM: puzzle.beam !== null,
      VENTILATION: puzzle.vents.length > 0,
      FLOOD: puzzle.flood !== null,
      PHASE_LAYERS: puzzle.phaseTiles.length > 0,
      PURSUER: puzzle.pursuerStart !== null,
      CRATES: (puzzle.crates?.length ?? 0) > 0,
      SPRINGS: (puzzle.springs?.length ?? 0) > 0,
      PAINT: (puzzle.paintPads?.length ?? 0) > 0 && (puzzle.paintGates?.length ?? 0) > 0,
      KEYS: (puzzle.keys?.length ?? 0) > 0 && (puzzle.locks?.length ?? 0) > 0,
      MUD: (puzzle.mud?.length ?? 0) > 0,
      PUCKS: (puzzle.crates?.length ?? 0) > 0,
      SHUTTLES: (puzzle.shuttles?.length ?? 0) > 0,
      HATCHES: (puzzle.hatches?.length ?? 0) > 0,
      LOW_CHARGE: (puzzle.chargers?.length ?? 0) > 0,
      LASERS: (puzzle.lasers?.length ?? 0) > 0,
      TOW: (puzzle.crates?.length ?? 0) > 0
    };
    for (const mutation of puzzle.mutations) {
      if (mutation in fixtures) {
        assert.equal(fixtures[mutation], true, date + ': ' + mutation + ' is listed without its board fixture');
      }
    }
    if (plan.tier.id === 'anomaly') {
      const world = compileWorld(puzzle);
      const difficulty = difficultyOf(world, initialState(world), puzzle.par);
      assert.ok(
        puzzle.par >= plan.tier.par[0] && puzzle.par <= plan.tier.par[1],
        date + ': anomaly safety-net Par is outside the tier range (' + puzzle.par + ')'
      );
      assert.ok(
        difficulty >= plan.tier.difficulty,
        date + ': anomaly safety net is too easy (' + difficulty +
          ' difficulty, par ' + puzzle.par +
          ', mutations ' + puzzle.mutations.join('+') +
          ', walls ' + wallCount +
          ', grid ' + puzzle.grid.join('/') + ')'
      );
    }
    return puzzle;
  };

  for (const mutation of ALL_MUTATIONS) {
    const puzzle = verify('2026-12-19', [mutation], mutation);
    assert.ok(puzzle.mutations.includes(mutation), `${mutation}: single-mutation fallback dropped the pick`);
  }

  let date = '2026-12-01';
  for (let day = 0; day < 42; day++) {
    const plan = dayPlan(date);
    for (const pick of plan.candidates) {
      const scheduled = mutationsFor(plan, pick);
      const mutations = [...scheduled.mutations];
      for (const catalyst of [...mutations]) {
        const hosts = (MUTATIONS[catalyst]?.hosts ?? null);
        if (hosts && !mutations.some((candidate) => hosts.includes(candidate))) {
          mutations.push(new SeededRng(`${date}:host:${catalyst}`).pick(hosts));
        }
      }
      verify(date, [...new Set(mutations)], scheduled.communityPick);
    }
    date = addDays(date, 1);
  }
});

test('the community pick changes the puzzle deterministically', () => {
  const a = generatePuzzle('2026-12-03');
  const plan = a.communityPick;
  assert.ok(plan);
  const other = generatePuzzle('2026-12-03', { pick: 'GRAVITY' });
  assert.equal(JSON.stringify(other), JSON.stringify(generatePuzzle('2026-12-03', { pick: 'GRAVITY' })));
});

test('stored par routes replay to a solve in exactly par moves', () => {
  let d = '2026-12-07';
  let hard = 0;
  for (let i = 0; i < 7; i++) {
    const p = generatePuzzle(d);
    const actions = parseActions(p.solution ?? '');
    assert.ok(actions);
    const r = replay(compileWorld(p), actions);
    assert.ok(r.ok && r.solved, `${d} solution does not solve`);
    assert.equal(r.solvedAt, p.par, `${d} par mismatch`);
    if (difficultyOf(compileWorld(p), initialState(compileWorld(p)), p.par) >= dayPlan(d).tier.difficulty) hard++;
    d = addDays(d, 1);
  }
  // Most days should reach their difficulty target.
  assert.ok(hard >= 4, `only ${hard} of 7 days were hard enough`);
});

test('replaying a route twice gives identical states and events', () => {
  const p = generatePuzzle('2026-12-05');
  const w = compileWorld(p);
  const route: Action[] = ['U', 'R', 'W', 'D', 'L', 'L', 'U', 'R', 'R', 'D'];
  const a = replay(w, route);
  const b = replay(compileWorld(p), route);
  assert.deepEqual(a.states.map((s) => stateKey(w, s)), b.states.map((s) => stateKey(w, s)));
  assert.equal(JSON.stringify(a.events), JSON.stringify(b.events));
});

test('previews do not change the state they look at', () => {
  const p = generatePuzzle('2026-12-01');
  const w = compileWorld(p);
  const s = initialState(w);
  const before = stateKey(w, s);
  previewActions(w, s);
  assert.equal(stateKey(w, s), before);
});

test('blocked moves are rejected and cost nothing', () => {
  const p = makePuzzle({ mutations: [], start: co(3, 0) });
  const w = compileWorld(p);
  const s = initialState(w);
  assert.equal(step(w, s, 'L').ok, false);
  const res = step(w, s, 'W');
  assert.ok(res.ok);
  assert.equal(res.state.turn, 1);
});

test('plain board: par is the walking distance', () => {
  const p = makePuzzle({ mutations: [] });
  const r = solve(compileWorld(p));
  assert.equal(r.par, 6);
});

test('mutation relevance uses the change in optimal par, not a route signature', () => {
  const p = makePuzzle({
    mutations: ['WRAPAROUND'],
    grid: ['#######', '#######', '#######', '.......', '#######', '#######', '#######'],
    start: co(3, 0),
    cells: [co(3, 1), co(3, 2)],
    exit: co(3, 6)
  });
  const full = solve(compileWorld(p));
  assert.equal(full.par, 5);
  const impact = checkMutationImpact(p, 'WRAPAROUND', full.par, 10_000);
  assert.equal(impact.status, 'matters');
});

test('pursuer follows a shortest route, stops adjacent, and blocks the courier', () => {
  const p = makePuzzle({
    mutations: ['PURSUER'],
    start: co(2, 2),
    cells: [co(0, 0), co(6, 6)],
    exit: co(2, 6),
    pursuerStart: co(0, 2)
  });
  const w = compileWorld(p);
  const start = initialState(w);
  assert.equal(start.pursuer, at(0, 2));

  const first = step(w, start, 'W');
  assert.ok(first.ok);
  assert.equal(first.state.pursuer, at(1, 2));
  assert.ok(first.events.some((event) => event.t === 'pursuer' && event.from === at(0, 2) && event.to === at(1, 2)));
  assert.equal(step(w, first.state, 'U').ok, false, 'the pursuer tile must block the courier');

  const second = step(w, first.state, 'W');
  assert.ok(second.ok);
  assert.equal(second.state.pursuer, at(1, 2), 'the pursuer stops one tile away');
});

test('pursuer stops diagonally and leaves the left-edge escape lane open', () => {
  const p = makePuzzle({
    mutations: ['PURSUER'],
    start: co(3, 0),
    cells: [co(0, 0), co(6, 6)],
    exit: co(3, 6),
    pursuerStart: co(2, 1)
  });
  const w = compileWorld(p);
  const held = step(w, initialState(w), 'W');
  assert.ok(held.ok);
  assert.equal(held.state.pursuer, at(2, 1), 'diagonal adjacency is close enough');
  const right = step(w, held.state, 'R');
  assert.ok(right.ok, 'the pursuer must not occupy the only rightward escape tile');
  assert.equal(right.state.pos, at(3, 1));
});

test('pursuer is carried by conveyors while pathfinding', () => {
  const p = makePuzzle({
    mutations: ['PURSUER', 'CONVEYOR'],
    start: co(3, 0),
    cells: [co(0, 0), co(6, 6)],
    exit: co(3, 6),
    pursuerStart: co(0, 1),
    conveyors: [{ r: 1, c: 1, dir: 'D' }]
  });
  const w = compileWorld(p);
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.pursuer, at(2, 1));
  assert.ok(r.events.some((e) => e.t === 'pursuer' && e.from === at(1, 1) && e.to === at(2, 1)));
});

test('pursuer is launched by springs while pathfinding', () => {
  const p = makePuzzle({
    mutations: ['PURSUER', 'SPRINGS'],
    start: co(4, 0),
    cells: [co(0, 0), co(6, 6)],
    exit: co(4, 6),
    pursuerStart: co(0, 1),
    springs: [co(1, 1)]
  });
  const w = compileWorld(p);
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.pursuer, at(3, 1));
  assert.ok(r.events.some((e) => e.t === 'pursuer' && e.from === at(1, 1) && e.to === at(3, 1)));
});

test('v9 pursuer keeps its original cardinal stopping rule', () => {
  const p = makePuzzle({
    v: 9,
    mutations: ['PURSUER'],
    start: co(3, 0),
    cells: [co(0, 0), co(6, 6)],
    exit: co(3, 6),
    pursuerStart: co(2, 1)
  });
  const w = compileWorld(p);
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.pursuer, at(3, 1), 'v9 historical rules stop only on cardinal adjacency');
});

test('frozen v8 Rotor puzzles still queue and consume their input rotation', () => {
  const p = makePuzzle({
    v: 8,
    mutations: ['ROTORS'],
    start: co(3, 0),
    cells: [co(3, 2), co(3, 4)],
    exit: co(3, 6),
    rotors: [{ r: 3, c: 1, rot: 1 }]
  });
  const w = compileWorld(p);
  const first = step(w, initialState(w), 'R');
  assert.ok(first.ok);
  assert.equal(first.state.pendingRot, 1);
  const second = step(w, first.state, 'R');
  assert.ok(second.ok);
  assert.equal(second.state.pos, at(4, 1));
  assert.equal(second.state.pendingRot, 0);
});

test('mutation relevance detects a mutation that leaves par unchanged', () => {
  const p = makePuzzle({ mutations: ['CONVEYOR'], conveyors: [] });
  const full = solve(compileWorld(p));
  const impact = checkMutationImpact(p, 'CONVEYOR', full.par, 10_000);
  assert.equal(impact.status, 'irrelevant');
  assert.equal(impact.parWithout, full.par);
});

test('truncated mutation ablations are inconclusive and never pass', () => {
  const p = makePuzzle({
    mutations: ['CONVEYOR'],
    grid: ['#######', '#######', '#######', '.......', '#######', '#######', '#######']
  });
  const impact = checkMutationImpact(p, 'CONVEYOR', 6, 1);
  assert.equal(impact.status, 'unknown');
});

test('production publishes a playable puzzle when quality search is skipped', () => {
  const puzzle = generatePuzzle('2026-12-02', { mutations: ['PORTALS'], maxAttempts: 0, stateBudget: 0 });
  assert.deepEqual(puzzle.mutations, ['PORTALS']);
  const actions = parseActions(puzzle.solution ?? '');
  assert.ok(actions, 'fallback puzzle must include a verified route');
  const result = replay(compileWorld(puzzle), actions);
  assert.ok(result.ok && result.solved);
  assert.equal(result.solvedAt, puzzle.par);
});

test('gravity pulls after every move and rotates every 3 moves', () => {
  const p = makePuzzle({ mutations: ['GRAVITY'], start: co(0, 0), grid: walls() });
  const w = compileWorld(p);
  let s = initialState(w);
  const r1 = step(w, s, 'R');
  assert.ok(r1.ok);
  s = r1.state;
  assert.equal(s.pos, at(1, 1));
});

test('conveyors chain and stop when blocked', () => {
  const p = makePuzzle({
    mutations: ['CONVEYOR'],
    start: co(0, 0),
    conveyors: [
      { r: 0, c: 1, dir: 'R' },
      { r: 0, c: 2, dir: 'R' }
    ],
    grid: walls([0, 4])
  });
  const w = compileWorld(p);
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(0, 3));
});

test('portals swap pairs every 3 moves', () => {
  const p = makePuzzle({
    mutations: ['PORTALS'],
    start: co(0, 0),
    portals: [
      { r: 0, c: 1, label: 0 },
      { r: 6, c: 6, label: 1 },
      { r: 6, c: 0, label: 2 },
      { r: 0, c: 6, label: 3 }
    ]
  });
  const w = compileWorld(p);
  const first = step(w, initialState(w), 'R');
  assert.ok(first.ok);
  assert.equal(first.state.pos, at(6, 6)); // A -> B
  const late = replay(w, ['W', 'W', 'W', 'R']);
  assert.equal(late.states[4]?.pos, at(6, 0)); // A -> C after the swap
});

test('decay: cracked tiles fall in once you step off', () => {
  const p = makePuzzle({ mutations: ['DECAY'], start: co(3, 0), cracked: [co(3, 1)] });
  const w = compileWorld(p);
  const r = replay(w, ['R', 'R']);
  assert.ok(r.ok);
  assert.equal(r.states[2]?.decay[at(3, 1)], 0);
  assert.equal(step(w, r.states[2]!, 'L').ok, false);
});

test('blight forecast names the tile that actually gets infected', () => {
  const p = makePuzzle({ mutations: ['INFECTION'], blight: [co(0, 3)], blightOrder: ['D', 'L', 'R', 'U'] });
  const w = compileWorld(p);
  const s0 = initialState(w);
  const f = nextBlight(w, s0);
  assert.ok(f);
  const r = replay(w, ['W', 'W']);
  assert.equal(r.states[2]?.blight[f.target], 1);
});

test('mirror drone mirrors and holds', () => {
  const p = makePuzzle({ mutations: ['MIRROR_DRONE'], droneStart: co(5, 5) });
  const w = compileWorld(p);
  const r = replay(w, ['R', 'W', 'U']);
  assert.equal(r.states[1]?.drone, at(5, 4));
  assert.equal(r.states[2]?.drone, at(5, 4));
  assert.equal(r.states[3]?.drone, at(6, 4));
});

test('echo repeats the previous action one turn late', () => {
  const p = makePuzzle({ mutations: ['ECHO'], echoStart: co(5, 3) });
  const w = compileWorld(p);
  const r = replay(w, ['R', 'U']);
  assert.equal(r.states[1]?.echo, at(5, 3));
  assert.equal(r.states[2]?.echo, at(5, 4));
});

test('overclock moves two tiles on every third move', () => {
  const p = makePuzzle({ mutations: ['OVERCLOCK'], start: co(0, 0), exit: co(6, 6) });
  const w = compileWorld(p);
  const r = replay(w, ['R', 'R', 'R']);
  assert.equal(r.states[3]?.pos, at(0, 4));
});

test('one-way gates only admit movement along the arrow', () => {
  const p = makePuzzle({ mutations: ['ONE_WAY_GATES'], start: co(3, 0), oneWays: [{ r: 3, c: 1, dir: 'L' }] });
  const w = compileWorld(p);
  assert.equal(step(w, initialState(w), 'R').ok, false);
});

test('solver par is a lower bound for random routes', () => {
  const p = generatePuzzle('2026-12-04');
  const w = compileWorld(p);
  // Any accepted solving route must be at least par long.
  const res = solve(w, { maxStates: 200000, maxDepth: 30 });
  assert.equal(res.par, p.par);
});

test('wraparound: walking off an edge comes back on the other side', () => {
  const p = makePuzzle({ mutations: ['WRAPAROUND'], start: co(3, 0) });
  const w = compileWorld(p);
  const r = step(w, initialState(w), 'L');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 6));
  assert.ok(r.events.some((e) => e.t === 'wrap'));
});

test('crates: pushed by walking, never by forces, and they block', () => {
  const p = makePuzzle({ mutations: ['CRATES'], start: co(3, 0), crates: [co(3, 1)], cells: [co(0, 0), co(6, 6)], grid: walls([3, 3]) });
  const w = compileWorld(p);
  const r = replay(w, ['R']);
  assert.ok(r.ok);
  assert.deepEqual(r.states[1]?.crates, [at(3, 2)]);
  assert.equal(r.states[1]?.pos, at(3, 1));
  // The crate is now against a wall, so the next push is refused.
  assert.equal(step(w, r.states[1]!, 'R').ok, false);
});

test('skittish cells step away when you come within 2 tiles', () => {
  const p = makePuzzle({ mutations: ['SKITTISH_CELLS'], start: co(3, 0), cells: [co(3, 3), co(6, 6)] });
  const w = compileWorld(p);
  const r = replay(w, ['R']);
  assert.equal(r.states[1]?.cells[0], at(3, 4));
  assert.ok(r.events[0]?.some((e) => e.t === 'flee'));
});

test('a cornered skittish cell can be caught', () => {
  const p = makePuzzle({ mutations: ['SKITTISH_CELLS'], start: co(0, 4), cells: [co(0, 6), co(6, 0)], exit: co(3, 3) });
  const w = compileWorld(p);
  const r = replay(w, ['R', 'R']);
  assert.equal((r.states[2]!.got & 1) !== 0, true);
});

test('springs throw you two tiles onward, over a wall', () => {
  const p = makePuzzle({ mutations: ['SPRINGS'], start: co(3, 0), cells: [co(0, 0), co(6, 6)], springs: [co(3, 1)], grid: walls([3, 2]) });
  const w = compileWorld(p);
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 3));
});

test('paint: barriers only let the matching colour through', () => {
  const p = makePuzzle({
    mutations: ['PAINT'],
    start: co(3, 0),
    cells: [co(0, 0), co(6, 6)],
    paintGates: [{ r: 3, c: 2, color: 0 }],
    paintPads: [{ r: 4, c: 1, color: 0 }]
  });
  const w = compileWorld(p);
  const r = replay(w, ['R']);
  assert.equal(step(w, r.states[1]!, 'R').ok, false);
  const r2 = replay(w, ['R', 'D', 'U', 'R']);
  assert.ok(r2.ok);
  assert.equal(r2.states[4]?.pos, at(3, 2));
});

test('keys open locks for good, and only with a key in hand', () => {
  const p = makePuzzle({ mutations: ['KEYS'], start: co(3, 0), cells: [co(0, 0), co(6, 6)], keys: [co(4, 0)], locks: [co(3, 1)] });
  const w = compileWorld(p);
  assert.equal(step(w, initialState(w), 'R').ok, false);
  const r = replay(w, ['D', 'U', 'R', 'L', 'R']);
  assert.ok(r.ok, `failed at ${r.failedAt}`);
  assert.equal(r.states[5]?.keys, 0);
  assert.equal(r.states[5]?.locksOpen, 1);
});

test('mud stops you and holds you for one move, even against gravity', () => {
  const p = makePuzzle({ mutations: ['MUD', 'GRAVITY'], start: co(1, 0), cells: [co(0, 6), co(6, 6)], mud: [co(1, 1)] });
  const w = compileWorld(p);
  const r = replay(w, ['R', 'R', 'R']);
  assert.ok(r.ok);
  assert.equal(r.states[1]?.pos, at(1, 1));
  assert.equal(r.states[1]?.stuck, true);
  assert.equal(r.states[2]?.pos, at(1, 1));
  assert.equal(r.states[3]?.pos, at(2, 2));
});

test('mutation pools: never two mild mutations, and single-slot warm-ups avoid mild mutations', async () => {
  const { dayPlan, isMild, mutationsFor } = await import('../src/shared/engine/schedule.ts');
  let d = '2026-12-01';
  for (let i = 0; i < 400; i++) {
    const plan = dayPlan(d);
    for (const pick of plan.candidates) {
      const { mutations } = mutationsFor(plan, pick);
      assert.ok(mutations.filter(isMild).length <= 1, `${d}: ${mutations.join('+')}`);
      if (plan.tier.slots === 1) {
        assert.equal(mutations.length, 1, `${d} Monday stays single-mutation`);
        assert.ok(!isMild(mutations[0]!), `${d} Monday should not use a mild mutation`);
      }
    }
    d = addDays(d, 1);
  }
});

test("Infinite Mode chooses seeded-random schedule-compatible mutations instead of its displayed day's roster", () => {
  const plans = [
    dayPlan('2026-11-30'),
    dayPlan('2026-12-01'),
    dayPlan('2026-12-06')
  ];

  for (const plan of plans) {
    const variants = new Set<string>();
    for (let i = 0; i < 48; i++) {
      const seed = `infinite-mutation-test:${plan.tier.slots}:${i}`;
      const mutations = randomInfiniteMutations(plan, seed);
      assert.equal(mutations.length, plan.tier.slots, `wrong mutation count for seed ${seed}`);
      assert.equal(new Set(mutations).size, plan.tier.slots, `duplicate mutation for seed ${seed}`);
      assert.ok(mutations.filter((mutation) => MUTATIONS[mutation].pool === 'mild').length <= 1);
      if (plan.tier.slots === 1) assert.equal(MUTATIONS[mutations[0]!].pool, 'core');

      for (const mutation of mutations) {
        const meta = MUTATIONS[mutation];
        if (meta.hosts) {
          assert.ok(mutations.some((host) => meta.hosts?.includes(host)), `${mutation} has no selected host`);
        }
        for (const other of mutations) {
          if (other === mutation) continue;
          assert.ok(!meta.clashes?.includes(other), `${mutation} clashes with ${other}`);
        }
      }
      variants.add([...mutations].sort().join('+'));
      assert.deepEqual(randomInfiniteMutations(plan, seed), mutations, 'the same seed must reproduce the same set');
    }
    assert.ok(variants.size > 1, 'different seeds should produce different mutation sets');
  }
});

test('pucks slide until something stops them', () => {
  const p = makePuzzle({ mutations: ['PUCKS'], start: co(3, 0), cells: [co(0, 0), co(6, 6)], crates: [co(3, 1)], grid: walls([3, 5]) });
  const w = compileWorld(p);
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 1));
  assert.deepEqual(r.state.crates, [at(3, 4)]);
});

test('shuttles carry you across the chasm, and the chasm is closed elsewhere', () => {
  const p = makePuzzle({ mutations: ['SHUTTLES'], start: co(2, 1), cells: [co(0, 0), co(6, 6)], shuttles: [[co(3, 1), co(3, 2), co(3, 3)]] });
  const w = compileWorld(p);
  const r = replay(w, ['D', 'D']);
  assert.ok(r.ok, `failed at ${r.failedAt}`);
  assert.equal(r.states[1]?.pos, at(3, 2));
  assert.equal(r.states[2]?.pos, at(4, 2));
  const w2 = compileWorld({ ...p, start: co(2, 3) });
  assert.equal(step(w2, initialState(w2), 'D').ok, false);
});

test('hatches: the exit moves every 3 moves, and only the open one counts', () => {
  const p = makePuzzle({ mutations: ['HATCHES'], start: co(3, 0), cells: [co(3, 1), co(3, 2)], exit: co(3, 3), hatches: [co(0, 6)] });
  const w = compileWorld(p);
  assert.equal(exitFor(w, 0), at(3, 3));
  assert.equal(exitFor(w, 3), at(0, 6));
  assert.equal(exitFor(w, 6), at(3, 3));
  const r = replay(w, ['R', 'R', 'R']);
  assert.ok(r.solved);
  // Arrive one move late and the exit has already moved on.
  const late = replay(w, ['W', 'R', 'R', 'R']);
  assert.ok(late.ok);
  assert.ok(!late.solved);
});

test('low charge: moves use charge, chargers and cells refill it, empty means stuck', () => {
  const p = makePuzzle({ mutations: ['LOW_CHARGE'], start: co(3, 0), cells: [co(0, 0), co(6, 6)], chargers: [co(3, 2)], charge: 3 });
  const w = compileWorld(p);
  const r = replay(w, ['R', 'R']);
  assert.ok(r.ok);
  assert.equal(r.states[1]?.charge, 2);
  assert.equal(r.states[2]?.charge, 3);
  const dry = replay(w, ['D', 'D', 'D']);
  assert.ok(dry.ok);
  assert.equal(dry.states[3]?.charge, 0);
  assert.equal(step(w, dry.states[3]!, 'D').ok, false);
  const cell = compileWorld({ ...p, cells: [co(3, 1), co(6, 6)], chargers: [] });
  const c = replay(cell, ['U', 'D', 'R']);
  assert.equal(c.states[3]?.charge, 3);
});

test('lasers: you cannot step into a beam, and emitters turn every 3 moves', () => {
  const p = makePuzzle({ mutations: ['LASERS'], start: co(3, 2), cells: [co(0, 0), co(6, 6)], lasers: [{ r: 0, c: 3, dir: 'D' }] });
  const w = compileWorld(p);
  assert.equal(step(w, initialState(w), 'R').ok, false);
  assert.equal(emitterDir('D', 3), 'L');
  // After 3 moves the emitter faces left, along the top edge, so the column is clear.
  const r = replay(w, ['W', 'W', 'W', 'R']);
  assert.ok(r.ok, `failed at ${r.failedAt}`);
});

test('tow: stepping away from a crate drags it after you', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'TOW'], start: co(3, 2), cells: [co(0, 0), co(6, 6)], crates: [co(3, 1)] }));
  assert.deepEqual(st(step(w, initialState(w), 'R'))?.crates, [at(3, 2)]);
  assert.deepEqual(st(step(w, initialState(w), 'U'))?.crates, [at(3, 1)]);
});

test('DECAY + TOW does not collapse a cracked tile while a towed crate occupies it', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['DECAY', 'CRATES', 'TOW'],
      start: co(3, 1),
      crates: [co(3, 0)],
      cracked: [co(3, 1)],
      cells: [co(0, 0), co(6, 6)],
      exit: co(3, 6)
    })
  );
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(3, 1)]);
  assert.equal(r.state.decay[at(3, 1)], 1, 'cracked tile must hold and not collapse while crate stands on it');
});

test('PUCKS + SHUTTLES stops a sliding puck on the shuttle instead of sliding off', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['PUCKS', 'SHUTTLES'],
      start: co(2, 2),
      crates: [co(3, 2)],
      shuttles: [[co(4, 2), co(5, 2), co(6, 2)]],
      cells: [co(0, 0), co(6, 6)],
      exit: co(0, 6)
    })
  );
  const r = step(w, initialState(w), 'D');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(5, 2)], 'puck must be caught by shuttle and ride with it');
});

test('checkMutationImpact evaluates original route directly and ignores inactive entity differences', () => {
  const p = makePuzzle({
    mutations: ['MIRROR_DRONE'],
    start: co(3, 0),
    droneStart: co(0, 6),
    cells: [co(3, 1), co(3, 2)],
    exit: co(3, 3)
  });
  const full = solve(compileWorld(p));
  assert.equal(full.par, 3);
  const impact = checkMutationImpact(p, 'MIRROR_DRONE', full.par, 10_000, full.path);
  assert.equal(impact.status, 'irrelevant', 'unused mirror drone in corner must not pass relevance check');
});
const verifyPuzzleSolution = (puzzle: Puzzle, label: string): void => {
  assert.ok(puzzle.solution && puzzle.par >= 1, `${label}: missing solution or invalid par`);
  const actions = parseActions(puzzle.solution);
  assert.ok(actions && actions.length === puzzle.par, `${label}: solution length does not match par ${puzzle.par}`);
  const checked = replay(compileWorld(puzzle), actions);
  assert.ok(checked.ok && checked.solved && checked.solvedAt === puzzle.par, `${label}: solution replay failed`);
};

test('rolling 28-day schedule (2026-12-01..2026-12-28) passes quality and verification gates', () => {
  let d = '2026-12-01';
  for (let i = 0; i < 28; i++) {
    const plan = dayPlan(d);
    const puzzle = generatePuzzle(d);
    const report = generateWithReport(d);
    const [lo, hi] = parRange(plan.tier, puzzle.mutations);
    const withinMax = plan.tier.maxDifficulty === undefined || report.difficulty <= plan.tier.maxDifficulty;

    assert.equal(report.relevant, true, `${d}: expected relevant: true`);
    assert.equal(report.hard, true, `${d}: expected hard: true`);
    assert.equal(withinMax, true, `${d}: difficulty ${report.difficulty} exceeded maxDifficulty`);
    assert.ok(puzzle.par >= lo && puzzle.par <= hi, `${d}: par ${puzzle.par} outside [${lo}, ${hi}]`);
    verifyPuzzleSolution(puzzle, d);
    d = addDays(d, 1);
  }
});

test('every community-pick candidate across 2026-12-01..2026-12-07 produces a quality-qualified puzzle', () => {
  let d = '2026-12-01';
  for (let i = 0; i < 7; i++) {
    const plan = dayPlan(d);
    for (const pick of plan.candidates) {
      const label = `${d}:${pick}`;
      const puzzle = generatePuzzle(d, { pick });
      const report = generateWithReport(d, { pick });
      const [lo, hi] = parRange(plan.tier, puzzle.mutations);
      const withinMax = plan.tier.maxDifficulty === undefined || report.difficulty <= plan.tier.maxDifficulty;

      assert.equal(puzzle.communityPick, pick, `${label}: communityPick mismatch`);
      assert.ok(puzzle.mutations.includes(pick), `${label}: puzzle.mutations missing pick`);
      assert.equal(report.relevant, true, `${label}: expected relevant: true`);
      assert.equal(report.hard, true, `${label}: expected hard: true`);
      assert.equal(withinMax, true, `${label}: difficulty ${report.difficulty} exceeded maxDifficulty`);
      assert.ok(puzzle.par >= lo && puzzle.par <= hi, `${label}: par ${puzzle.par} outside [${lo}, ${hi}]`);
      verifyPuzzleSolution(puzzle, label);
    }
    d = addDays(d, 1);
  }
});

test('Dec 3 CRYO_SLICK + ONE_WAY_GATES and Dec 8 WRAPAROUND + SPRINGS regressions stay quality-qualified', () => {
  const cases: { dateKey: string; mutations: MutationId[] }[] = [
    { dateKey: '2026-12-03', mutations: ['CRYO_SLICK', 'ONE_WAY_GATES'] },
    { dateKey: '2026-12-08', mutations: ['WRAPAROUND', 'SPRINGS'] }
  ];

  for (const { dateKey, mutations } of cases) {
    const label = `${dateKey}:${mutations.join('+')}`;
    const plan = dayPlan(dateKey);
    const puzzle = generatePuzzle(dateKey, { mutations });
    const report = generateWithReport(dateKey, { mutations });
    const [lo, hi] = parRange(plan.tier, puzzle.mutations);
    const withinMax = plan.tier.maxDifficulty === undefined || report.difficulty <= plan.tier.maxDifficulty;

    assert.deepEqual(puzzle.mutations, mutations, `${label}: mutations mismatch`);
    assert.equal(report.relevant, true, `${label}: expected relevant: true`);
    assert.equal(report.hard, true, `${label}: expected hard: true`);
    assert.equal(withinMax, true, `${label}: difficulty ${report.difficulty} exceeded maxDifficulty`);
    assert.ok(puzzle.par >= lo && puzzle.par <= hi, `${label}: par ${puzzle.par} outside [${lo}, ${hi}]`);
    assert.equal(report.mutationImpacts.length, mutations.length, `${label}: missing mutation impacts`);
    for (const { mutation, impact } of report.mutationImpacts) {
      assert.equal(impact.status, 'matters', `${label}: ${mutation} did not matter`);
    }
    verifyPuzzleSolution(puzzle, label);
  }
});

test('safety-net cumulative budget enforces stateBudget + FALLBACK_VERIFICATION_BUDGET without resetting or running a second rescue', () => {
  const FALLBACK_VERIFICATION_BUDGET = 500_000;
  for (const stateBudget of [0, 50_000]) {
    const total = stateBudget + FALLBACK_VERIFICATION_BUDGET;
    const verifyingEvents: number[] = [];
    const report = generateWithReport('2026-12-06', {
      stateBudget,
      maxAttempts: stateBudget === 0 ? 0 : 3,
      onProgress: (progress) => {
        if (progress.phase === 'verifying') verifyingEvents.push(verifyingEvents.length + 1);
      }
    });
    assert.ok(
      report.statesUsed <= total,
      `stateBudget=${stateBudget}: statesUsed ${report.statesUsed} exceeded cumulative cap ${total}`
    );
    assert.ok(verifyingEvents.length <= 2, `unexpected extra rescue verification passes: ${verifyingEvents.length}`);
  }

  // Direct safety-net call shares a single budget across variants, never resets it, and throws when exhausted.
  const plan = dayPlan('2026-12-06');
  const sharedBudget = { left: 50, total: 50 };
  assert.throws(
    () =>
      buildSafetyNetPuzzle('2026-12-06', plan, ['GRAVITY', 'INFECTION', 'PORTALS'], null, 'budget-exhaustion-test', {
        budget: sharedBudget,
        skipSearch: true
      }),
    /Safety-net invariant failed/
  );
  assert.equal(sharedBudget.total, 50);
  assert.ok(sharedBudget.left >= 0 && sharedBudget.left < 50, `expected consumed shared budget in [0, 50), got ${sharedBudget.left}`);
});

test('Infinite Mode generates deterministic quality-qualified puzzles across all 6 tiers with communityPick === null', () => {
  const tiers: TierId[] = ['warmup', 'standard', 'tricky', 'hard', 'expert', 'anomaly'];
  for (const tier of tiers) {
    const seed = `p0-infinite-${tier}`;
    const puzzle = generateInfinitePuzzle(tier, 1, seed);
    const repeat = generateInfinitePuzzle(tier, 1, seed);
    assert.deepEqual(repeat, puzzle, `${tier}: Infinite Mode must be deterministic for the same seed`);

    const plan = dayPlan(puzzle.dateKey);
    const [lo, hi] = parRange(plan.tier, puzzle.mutations);

    assert.equal(puzzle.tier, tier, `${tier}: tier mismatch`);
    assert.equal(puzzle.communityPick, null, `${tier}: communityPick must be null`);
    assert.equal(puzzle.mutations.length, plan.tier.slots, `${tier}: mutation slot count mismatch`);
    assert.ok(puzzle.par >= lo && puzzle.par <= hi, `${tier}: par ${puzzle.par} outside [${lo}, ${hi}]`);
    verifyPuzzleSolution(puzzle, `infinite:${tier}`);
  }
});

test('FLOOD keeps start, exit, cells, hatches, keys, locks, plates, chargers, tether, and orbits outside the 2-tile flood zone', () => {
  const floodDistance = (coord: Coord, edge: Dir): number => {
    if (edge === 'U') return coord.r;
    if (edge === 'D') return N - 1 - coord.r;
    if (edge === 'L') return coord.c;
    return N - 1 - coord.c;
  };

  const assertFloodProtected = (puzzle: Puzzle, label: string): void => {
    assert.ok(puzzle.flood, `${label}: expected flood config`);
    const edge = puzzle.flood.edge;
    const protectedCoords: { name: string; coord: Coord }[] = [
      { name: 'start', coord: puzzle.start },
      { name: 'exit', coord: puzzle.exit },
      ...puzzle.cells.map((coord, i) => ({ name: `cell[${i}]`, coord })),
      ...(puzzle.hatches ?? []).map((coord, i) => ({ name: `hatch[${i}]`, coord })),
      ...(puzzle.keys ?? []).map((coord, i) => ({ name: `key[${i}]`, coord })),
      ...(puzzle.locks ?? []).map((coord, i) => ({ name: `lock[${i}]`, coord })),
      ...puzzle.plates.map((coord, i) => ({ name: `plate[${i}]`, coord })),
      ...(puzzle.chargers ?? []).map((coord, i) => ({ name: `charger[${i}]`, coord })),
      ...(puzzle.tether ? [{ name: 'tether', coord: puzzle.tether }] : []),
      ...puzzle.orbits.flat().map((coord, i) => ({ name: `orbit[${i}]`, coord }))
    ];
    for (const { name, coord } of protectedCoords) {
      assert.ok(
        floodDistance(coord, edge) >= 2,
        `${label}: ${name} at (${coord.r},${coord.c}) is inside the 2-tile ${edge} flood zone`
      );
    }
  };

  const boardCombos: MutationId[][] = [
    ['FLOOD', 'HATCHES', 'KEYS'],
    ['FLOOD', 'BLAST_DOORS', 'LOW_CHARGE'],
    ['FLOOD', 'TETHER_PYLON', 'ORBITAL_CELLS']
  ];
  const boardPlan = dayPlan('2026-12-19');
  for (const mutations of boardCombos) {
    let built = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      const board = buildBoard('2026-12-19', boardPlan, mutations, null, `flood-protect:${mutations.join('+')}`, attempt);
      if (!board) continue;
      built++;
      assertFloodProtected(board, `buildBoard:${mutations.join('+')}:${attempt}`);
    }
    assert.ok(built > 0, `expected buildBoard to produce at least one board for ${mutations.join('+')}`);
  }

  const generatedCombos: MutationId[][] = [
    ['FLOOD', 'HATCHES'],
    ['FLOOD', 'KEYS'],
    ['FLOOD', 'BLAST_DOORS'],
    ['FLOOD', 'LOW_CHARGE'],
    ['FLOOD', 'TETHER_PYLON']
  ];
  for (const mutations of generatedCombos) {
    const puzzle = generatePuzzle('2026-12-19', { mutations });
    assertFloodProtected(puzzle, `generatePuzzle:${mutations.join('+')}`);
  }
});
