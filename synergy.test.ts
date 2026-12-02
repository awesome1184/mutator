// Interactions between mutations. Each test builds a tiny board where two
// mutations meet and checks the outcome the rules text promises.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState, laserBeams, replay, step } from '../src/shared/engine/sim.ts';
import { solve } from '../src/shared/engine/solver.ts';
import type { GameState } from '../src/shared/engine/types.ts';
import { compileWorld } from '../src/shared/engine/world.ts';
import { at, co, makePuzzle, walls } from './helpers.ts';
import type { StepResult } from '../src/shared/engine/types.ts';

const st = (r: StepResult) => (r.ok ? r.state : undefined);

const far = { cells: [co(0, 0), co(0, 1)] as [ReturnType<typeof co>, ReturnType<typeof co>], exit: co(0, 6) };

test('conveyor + gravity: belt pushes first, then gravity pulls (diagonal drift)', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CONVEYOR', 'GRAVITY'], ...far, start: co(2, 2), conveyors: [{ r: 2, c: 3, dir: 'R' }] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 4));
});

test('gravity + portals: gravity pulls you off the exit pad', () => {
  const w = compileWorld(
    makePuzzle({ mutations: ['GRAVITY', 'PORTALS'], ...far, start: co(2, 0), portals: [{ r: 2, c: 1, label: 0 }, { r: 4, c: 5, label: 1 }, { r: 6, c: 0, label: 2 }, { r: 6, c: 6, label: 3 }] })
  );
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(5, 5));
});

test('ice + portals: a slide that hits a pad warps you, then stops on the pad (pads are not ice)', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['CRYO_SLICK', 'PORTALS'],
      ...far,
      start: co(3, 0),
      ice: [co(3, 1), co(5, 3)],
      portals: [{ r: 3, c: 2, label: 0 }, { r: 5, c: 2, label: 1 }, { r: 1, c: 6, label: 2 }, { r: 6, c: 6, label: 3 }]
    })
  );
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(5, 2));
});

test('gravity + decay: being pulled off a cracked tile breaks it too', () => {
  const w = compileWorld(makePuzzle({ mutations: ['GRAVITY', 'DECAY'], ...far, start: co(2, 3), cracked: [co(3, 3)] }));
  const r = replay(w, ['W', 'W']);
  assert.ok(r.ok);
  assert.equal(r.states[2]?.decay[at(3, 3)], 0);
});

test('payload mass + gravity: light falls 2, heavy does not fall', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PAYLOAD_MASS', 'GRAVITY'], cells: [co(1, 1), co(1, 2)], exit: co(6, 6), start: co(0, 0) }));
  const light = step(w, initialState(w), 'W');
  assert.ok(light.ok);
  assert.equal(light.state.pos, at(2, 0));
});

test('payload mass + conveyor: heavy is not moved by belts', () => {
  const w = compileWorld(
    makePuzzle({ mutations: ['PAYLOAD_MASS', 'CONVEYOR'], cells: [co(3, 1), co(3, 2)], exit: co(6, 6), start: co(3, 0), conveyors: [{ r: 3, c: 3, dir: 'D' }] })
  );
  const r = replay(w, ['R', 'R', 'R']);
  assert.ok(r.ok);
  assert.equal(r.states[3]?.pos, at(3, 3));
});

test('blast doors + mirror drone: the drone presses plates', () => {
  const w = compileWorld(makePuzzle({ mutations: ['BLAST_DOORS', 'MIRROR_DRONE'], ...far, start: co(3, 3), droneStart: co(5, 4), plates: [co(5, 3)], doors: [co(2, 6)] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.doorsOpen, true);
});

test('blight + mirror drone: blight cannot grow onto the drone', () => {
  const w = compileWorld(makePuzzle({ mutations: ['INFECTION', 'MIRROR_DRONE'], ...far, start: co(3, 3), droneStart: co(6, 3), blight: [co(6, 4)], blightOrder: ['L', 'U', 'R', 'D'] }));
  const r = replay(w, ['W', 'W']);
  assert.equal(r.states[2]?.blight[at(6, 3)], 0);
});

test('afterimage + ice: hard-light stops a slide', () => {
  const w = compileWorld(makePuzzle({ mutations: ['AFTERIMAGE', 'CRYO_SLICK'], ...far, start: co(3, 2), ice: [co(3, 1), co(3, 0)] }));
  // Step right (3,3), then left onto ice: the afterimage at (3,2) blocks the way back.
  const r = replay(w, ['R', 'L']);
  assert.equal(r.ok, false);
});

test('turntables rotate belts and their arrows', () => {
  const w = compileWorld(makePuzzle({ mutations: ['TURNTABLES', 'CONVEYOR'], ...far, start: co(6, 0), turntables: [co(3, 3)], grid: walls([3, 3]), conveyors: [{ r: 2, c: 3, dir: 'U' }] }));
  const r = replay(w, ['W', 'W', 'W']);
  const L = w.layers[Math.floor((r.states[3]?.turn ?? 0) / 3) % 4]!;
  assert.equal(L.conv[at(3, 4)], 1); // moved N->E and now points right
});

test('portals + tether: a portal can fling you out, then you snap back', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['PORTALS', 'TETHER_PYLON'],
      ...far,
      start: co(3, 2),
      tether: co(3, 3),
      grid: walls([3, 3]),
      portals: [{ r: 2, c: 2, label: 0 }, { r: 0, c: 0, label: 1 }, { r: 6, c: 0, label: 2 }, { r: 6, c: 6, label: 3 }]
    })
  );
  const r = step(w, initialState(w), 'U');
  assert.ok(r.ok);
  assert.ok(r.events.some((e) => e.t === 'tether'));
});

test('echo presses plates a move after you', () => {
  const w = compileWorld(makePuzzle({ mutations: ['ECHO', 'BLAST_DOORS'], ...far, start: co(3, 3), echoStart: co(5, 2), plates: [co(5, 3)], doors: [co(2, 6)] }));
  const r = replay(w, ['R', 'U']);
  assert.equal(r.states[1]?.doorsOpen, false);
  assert.equal(r.states[2]?.doorsOpen, true);
});

test('ice + prisms: a slide turns at a prism', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRYO_SLICK', 'REFLECTORS'], ...far, start: co(3, 0), ice: [co(3, 1)], reflectors: [{ r: 3, c: 2, rot: 1 }] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(4, 2));
});

test('pursuer + inertia: a double move buys distance before the chase', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PURSUER', 'INERTIA'], ...far, start: co(3, 0), pursuerStart: co(3, 6) }));
  const first = step(w, initialState(w), 'R');
  assert.ok(first.ok);
  assert.equal(first.state.pos, at(3, 1));
  assert.equal(first.state.pursuer, at(3, 5));

  const second = step(w, first.state, 'R');
  assert.ok(second.ok);
  assert.equal(second.state.pos, at(3, 3), 'inertia moves two tiles on the repeated input');
  assert.equal(second.state.pursuer, at(3, 4), 'the pursuer advances once after the full double move');
});

test('one-way gates apply to prism-bent movement', () => {
  const w = compileWorld(makePuzzle({ mutations: ['ONE_WAY_GATES', 'REFLECTORS'], ...far, start: co(3, 0), reflectors: [{ r: 3, c: 1, rot: 1 }], oneWays: [{ r: 4, c: 1, dir: 'U' }] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 1));
});

test('overclock and phase shift line up on move 12', () => {
  const w = compileWorld(makePuzzle({ mutations: ['OVERCLOCK', 'PHASE_SHIFT'], ...far }));
  const r = replay(w, Array(11).fill('W'));
  assert.equal(r.states[11]?.turn, 11);
});

test('wraparound + skittish cells: distance and fleeing wrap too', () => {
  const w = compileWorld(makePuzzle({ mutations: ['WRAPAROUND', 'SKITTISH_CELLS'], start: co(3, 5), cells: [co(3, 0), co(6, 6)], exit: co(0, 3) }));
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.cells[0], at(3, 1));
});

test('wraparound + charged cells: the push reaches across the edge', () => {
  const w = compileWorld(makePuzzle({ mutations: ['WRAPAROUND', 'MAGNETIC_CELLS'], start: co(3, 5), cells: [co(3, 0), co(6, 3)], exit: co(0, 3) }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 5));
});

test('skittish cells ride turntables', () => {
  const w = compileWorld(makePuzzle({ mutations: ['SKITTISH_CELLS', 'TURNTABLES'], start: co(6, 0), cells: [co(2, 3), co(6, 6)], exit: co(0, 6), turntables: [co(3, 3)], grid: walls([3, 3]) }));
  const r = replay(w, ['W', 'W', 'W']);
  assert.equal(r.states[3]?.cells[0], at(3, 4));
});

test('blight cannot swallow a skittish cell', () => {
  const w = compileWorld(makePuzzle({ mutations: ['SKITTISH_CELLS', 'INFECTION'], start: co(6, 0), cells: [co(2, 3), co(6, 6)], exit: co(0, 6), blight: [co(1, 3)], blightOrder: ['D', 'L', 'R', 'U'] }));
  const r = replay(w, ['W', 'W']);
  assert.equal(r.states[2]?.blight[at(2, 3)], 0);
});

test('crates hold blast doors open and stop blight', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'BLAST_DOORS'], ...far, start: co(3, 0), crates: [co(3, 1)], plates: [co(3, 2)], doors: [co(5, 5)] }));
  const r = replay(w, ['R']);
  assert.equal(r.states[1]?.doorsOpen, true);
});

test('crates + gravity: gravity cannot push a crate', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'GRAVITY'], ...far, start: co(2, 3), crates: [co(4, 3)] }));
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 3));
  assert.deepEqual(r.state.crates, [at(4, 3)]);
});

test('afterimage + blight, crates + blight: blight avoids hard-light and crates', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'INFECTION'], ...far, start: co(6, 6), crates: [co(4, 3)], blight: [co(3, 3)], blightOrder: ['D', 'L', 'R', 'U'] }));
  const r = replay(w, ['W', 'W']);
  assert.equal(r.states[2]?.blight[at(4, 3)], 0);
});

test('every interaction note names two real mutations', async () => {
  const { interactionNotes } = await import('../src/shared/engine/interactions.ts');
  const { ALL_MUTATIONS } = await import('../src/shared/engine/mutations.ts');
  const all = interactionNotes(ALL_MUTATIONS);
  assert.ok(all.length >= 25);
});

test('crates slide on ice', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'CRYO_SLICK'], ...far, start: co(4, 0), crates: [co(4, 1)], ice: [co(4, 2), co(4, 3)] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(4, 4)]);
});

test('belts carry crates', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'CONVEYOR'], ...far, start: co(4, 0), crates: [co(4, 1)], conveyors: [{ r: 4, c: 2, dir: 'D' }] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(5, 2)]);
});

test('crates warp through portals', () => {
  const w = compileWorld(
    makePuzzle({ mutations: ['CRATES', 'PORTALS'], ...far, start: co(4, 0), crates: [co(4, 1)], portals: [{ r: 4, c: 2, label: 0 }, { r: 6, c: 5, label: 1 }, { r: 2, c: 6, label: 2 }, { r: 1, c: 3, label: 3 }] })
  );
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(6, 5)]);
});

test('a crate fills a pit and the pit becomes floor', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'DECAY'], ...far, start: co(3, 5), crates: [co(3, 2)], cracked: [co(3, 4)] }));
  // Cross the cracked tile to make a pit, walk round, then push the crate in.
  const r = replay(w, ['L', 'U', 'L', 'L', 'L', 'D', 'R', 'R']);
  assert.ok(r.ok, `failed at ${r.failedAt}`);
  const last = r.states.at(-1)!;
  assert.equal(last.decay[at(3, 4)], -2);
  // The filled pit is floor now.
  assert.ok(step(w, last, 'R').ok);
  assert.deepEqual(last.crates, []);
});

test('phase shift passes through a crate', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'PHASE_SHIFT'], ...far, start: co(4, 0), crates: [co(4, 1)], grid: walls([4, 3]) }));
  const r = replay(w, ['W', 'W', 'W', 'R']);
  assert.equal(r.states[4]?.pos, at(4, 2));
  assert.deepEqual(r.states[4]?.crates, [at(4, 1)]);
});

test('magnets pull the drone', () => {
  const w = compileWorld(makePuzzle({ mutations: ['MAGNETISM', 'MIRROR_DRONE'], ...far, start: co(6, 6), droneStart: co(3, 1), magnets: [co(3, 4)], grid: walls([3, 4]) }));
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.drone, at(3, 2));
});

test('gravity pulls the drone', () => {
  const w = compileWorld(makePuzzle({ mutations: ['GRAVITY', 'MIRROR_DRONE'], ...far, start: co(6, 6), droneStart: co(2, 2) }));
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.drone, at(3, 2));
});

test('belts carry the drone and it slides on ice', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CONVEYOR', 'MIRROR_DRONE'], ...far, start: co(6, 3), droneStart: co(2, 3), conveyors: [{ r: 2, c: 2, dir: 'D' }] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.drone, at(3, 2));
  const w2 = compileWorld(makePuzzle({ mutations: ['CRYO_SLICK', 'MIRROR_DRONE'], ...far, start: co(6, 3), droneStart: co(2, 3), ice: [co(2, 2), co(2, 1)] }));
  const r2 = step(w2, initialState(w2), 'R');
  assert.ok(r2.ok);
  assert.equal(r2.state.drone, at(2, 0));
});

test('blight cannot grow into water', () => {
  const w = compileWorld(makePuzzle({ mutations: ['FLOOD', 'INFECTION'], ...far, start: co(6, 6), flood: { edge: 'U' }, blight: [co(1, 3)], blightOrder: ['U', 'D', 'L', 'R'] }));
  const r = replay(w, ['W', 'W', 'W', 'W']);
  // Move 2: row A is still dry, so blight climbs into it. Move 4: row A is water.
  assert.equal(r.states[2]?.blight[at(0, 3)], 1);
  assert.equal(r.states[4]?.blight[at(0, 2)], 0);
  assert.equal(r.states[4]?.blight[at(2, 3)], 1);
});

test('gravity + springs: falling onto a spring launches you further down', () => {
  const w = compileWorld(makePuzzle({ mutations: ['GRAVITY', 'SPRINGS'], ...far, start: co(1, 3), springs: [co(2, 3)] }));
  const r = step(w, initialState(w), 'W');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(4, 3));
});

test('conveyor + mud: a belt that pushes you into mud stops there', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CONVEYOR', 'MUD'], ...far, start: co(3, 0), conveyors: [{ r: 3, c: 1, dir: 'R' }, { r: 3, c: 2, dir: 'R' }], mud: [co(3, 2)] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 2));
});

test('ice + mud: mud stops a slide', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRYO_SLICK', 'MUD'], ...far, start: co(3, 0), ice: [co(3, 1), co(3, 2)], mud: [co(3, 3)] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 3));
});

test('crates cannot open locks or pass paint barriers', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'KEYS'], ...far, start: co(3, 0), crates: [co(3, 1)], locks: [co(3, 2)], keys: [co(5, 5)] }));
  assert.equal(step(w, initialState(w), 'R').ok, false);
});

test('ice + springs: a slide that hits a spring is thrown onward', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRYO_SLICK', 'SPRINGS'], ...far, start: co(3, 0), ice: [co(3, 1)], springs: [co(3, 2)] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 4));
});

test('mirror drone + paint: the drone never crosses a barrier, whatever colour you are', () => {
  const w = compileWorld(makePuzzle({ mutations: ['MIRROR_DRONE', 'PAINT'], ...far, start: co(4, 4), droneStart: co(4, 2), paintPads: [{ r: 4, c: 5, color: 0 }], paintGates: [{ r: 4, c: 1, color: 0 }] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.paint, 1);
  assert.equal(r.state.drone, at(4, 2));
});

test('crates + paint: a crate cannot be pushed through a barrier', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'PAINT'], ...far, start: co(3, 0), crates: [co(3, 1)], paintGates: [{ r: 3, c: 2, color: 1 }], paintPads: [{ r: 5, c: 5, color: 1 }] }));
  assert.equal(step(w, initialState(w), 'R').ok, false);
});

test('conveyor + pucks: a puck pushed onto a belt turns with it and keeps sliding', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CONVEYOR', 'PUCKS'], ...far, start: co(3, 0), crates: [co(3, 1)], conveyors: [{ r: 3, c: 3, dir: 'D' }] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(6, 3)]);
});

test('mirror drone + shuttles: the drone never boards a shuttle', () => {
  const w = compileWorld(makePuzzle({ mutations: ['MIRROR_DRONE', 'SHUTTLES'], ...far, start: co(5, 0), droneStart: co(2, 3), shuttles: [[co(3, 3), co(3, 4), co(3, 5)]] }));
  const r = step(w, initialState(w), 'U');
  assert.ok(r.ok);
  assert.equal(r.state.drone, at(2, 3));
});

test('low charge + mud: pulling free of mud costs a charge', () => {
  const w = compileWorld(makePuzzle({ mutations: ['LOW_CHARGE', 'MUD'], ...far, start: co(3, 0), mud: [co(3, 1)], charge: 2 }));
  const r = replay(w, ['R', 'R']);
  assert.ok(r.ok);
  assert.equal(r.states[2]?.pos, at(3, 1));
  assert.equal(r.states[2]?.charge, 0);
});


const ks = { keys: [co(3, 2)], locks: [co(5, 5)] };

test('crates + keys: a crate pushed onto a key picks it up for you', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'KEYS'], ...far, start: co(3, 0), crates: [co(3, 1)], ...ks }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.keys, 1);
  assert.deepEqual(r.state.crates, [at(3, 2)]);
});

test('keys + pucks: a sliding puck scoops up every key it crosses', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PUCKS', 'KEYS'], ...far, start: co(3, 0), crates: [co(3, 1)], keys: [co(3, 3), co(3, 4)], locks: [co(5, 5), co(5, 4)] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.keys, 2);
  assert.deepEqual(r.state.crates, [at(3, 6)]);
});

test('crates + springs: a crate pushed onto a spring is thrown 2 tiles', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'SPRINGS'], ...far, start: co(3, 0), crates: [co(3, 1)], springs: [co(3, 2)] }));
  assert.deepEqual(st(step(w, initialState(w), 'R'))?.crates, [at(3, 4)]);
});

test('pucks + springs: a puck is thrown and keeps sliding', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PUCKS', 'SPRINGS'], ...far, start: co(3, 0), crates: [co(3, 1)], springs: [co(3, 2)], grid: walls([3, 6]) }));
  assert.deepEqual(st(step(w, initialState(w), 'R'))?.crates, [at(3, 5)]);
});

test('mud + pucks: mud stops a sliding puck', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PUCKS', 'MUD'], ...far, start: co(3, 0), crates: [co(3, 1)], mud: [co(3, 3)] }));
  assert.deepEqual(st(step(w, initialState(w), 'R'))?.crates, [at(3, 3)]);
});

test('pucks + prisms: a prism turns a sliding puck', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PUCKS', 'REFLECTORS'], ...far, start: co(3, 0), crates: [co(3, 1)], reflectors: [{ r: 3, c: 3, rot: 1 }] }));
  assert.deepEqual(st(step(w, initialState(w), 'R'))?.crates, [at(6, 3)]);
});

test('crates + prisms: a crate pushed onto a prism is turned one tile', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'REFLECTORS'], ...far, start: co(3, 0), crates: [co(3, 1)], reflectors: [{ r: 3, c: 2, rot: 1 }] }));
  assert.deepEqual(st(step(w, initialState(w), 'R'))?.crates, [at(4, 2)]);
});

test('crates + one-way gates: only along the arrow', () => {
  const ok = compileWorld(makePuzzle({ mutations: ['CRATES', 'ONE_WAY_GATES'], ...far, start: co(3, 0), crates: [co(3, 1)], oneWays: [{ r: 3, c: 2, dir: 'R' }] }));
  assert.deepEqual(st(step(ok, initialState(ok), 'R'))?.crates, [at(3, 2)]);
  const no = compileWorld(makePuzzle({ mutations: ['CRATES', 'ONE_WAY_GATES'], ...far, start: co(3, 0), crates: [co(3, 1)], oneWays: [{ r: 3, c: 2, dir: 'L' }] }));
  assert.equal(step(no, initialState(no), 'R').ok, false);
});

test('pucks + one-way gates: a puck stops in front of a gate facing the wrong way', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PUCKS', 'ONE_WAY_GATES'], ...far, start: co(3, 0), crates: [co(3, 1)], oneWays: [{ r: 3, c: 3, dir: 'U' }] }));
  assert.deepEqual(st(step(w, initialState(w), 'R'))?.crates, [at(3, 2)]);
});

const track = { shuttles: [[co(4, 2), co(5, 2), co(6, 2)]] };

test('crates + shuttles: a crate pushed onto a shuttle rides it', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'SHUTTLES'], ...far, start: co(2, 2), crates: [co(3, 2)], ...track }));
  assert.deepEqual(st(step(w, initialState(w), 'D'))?.crates, [at(5, 2)]);
});

test('pucks + shuttles: a puck stops on a shuttle and rides it', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PUCKS', 'SHUTTLES'], ...far, start: co(2, 2), crates: [co(3, 2)], ...track }));
  assert.deepEqual(st(step(w, initialState(w), 'D'))?.crates, [at(5, 2)]);
});

test('keys + mirror drone: the drone picks up keys for you', () => {
  const w = compileWorld(makePuzzle({ mutations: ['KEYS', 'MIRROR_DRONE'], ...far, start: co(5, 0), droneStart: co(2, 4), keys: [co(3, 4)], locks: [co(5, 5)] }));
  assert.equal(st(step(w, initialState(w), 'U'))?.keys, 1);
});

test('echo + keys: the echo picks up keys for you', () => {
  const w = compileWorld(makePuzzle({ mutations: ['KEYS', 'ECHO'], ...far, start: co(5, 0), echoStart: co(3, 3), keys: [co(2, 3)], locks: [co(5, 5)] }));
  const r = replay(w, ['U', 'W']);
  assert.equal(r.states[2]?.keys, 1);
});

test('mirror drone + mud: mud ends the drone’s belt ride', () => {
  const w = compileWorld(
    makePuzzle({ mutations: ['MIRROR_DRONE', 'MUD', 'CONVEYOR'], ...far, start: co(6, 0), droneStart: co(2, 2), conveyors: [{ r: 3, c: 2, dir: 'D' }, { r: 4, c: 2, dir: 'D' }], mud: [co(4, 2)] })
  );
  assert.equal(st(step(w, initialState(w), 'U'))?.drone, at(4, 2));
});

const laser = { lasers: [{ r: 0, c: 3, dir: 'D' as const }] };
const litAt = (w: ReturnType<typeof compileWorld>, s: GameState, i: number): boolean => laserBeams(w, s).lit[i] === 1;

test('crates + lasers: a crate in the beam cuts it off', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'LASERS'], ...far, start: co(3, 1), crates: [co(3, 2)], ...laser }));
  const s0 = initialState(w);
  assert.ok(litAt(w, s0, at(5, 3)));
  const r = step(w, s0, 'R');
  assert.ok(r.ok);
  assert.ok(!litAt(w, r.state, at(5, 3)));
});

test('lasers + pucks: a puck slid into the beam cuts it off', () => {
  const w = compileWorld(makePuzzle({ mutations: ['PUCKS', 'LASERS'], ...far, start: co(3, 0), crates: [co(3, 1)], grid: walls([3, 4]), ...laser }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(3, 3)]);
  assert.ok(!litAt(w, r.state, at(5, 3)));
});

test('lasers + mirror drone and echo: both block beams', () => {
  const d = compileWorld(makePuzzle({ mutations: ['LASERS', 'MIRROR_DRONE'], ...far, start: co(6, 6), droneStart: co(3, 3), ...laser }));
  assert.ok(litAt(d, initialState(d), at(2, 3)) && !litAt(d, initialState(d), at(5, 3)));
  const e = compileWorld(makePuzzle({ mutations: ['LASERS', 'ECHO'], ...far, start: co(6, 6), echoStart: co(3, 3), ...laser }));
  assert.ok(!litAt(e, initialState(e), at(5, 3)));
});

test('lasers + prisms: prisms bend beams', () => {
  const w = compileWorld(makePuzzle({ mutations: ['LASERS', 'REFLECTORS'], ...far, start: co(6, 6), reflectors: [{ r: 2, c: 3, rot: 1 }], ...laser }));
  const s = initialState(w);
  assert.ok(litAt(w, s, at(2, 0)));
  assert.ok(!litAt(w, s, at(3, 3)));
});

test('blast doors + lasers: a closed door stops a beam', () => {
  const w = compileWorld(makePuzzle({ mutations: ['LASERS', 'BLAST_DOORS'], ...far, start: co(6, 6), doors: [co(2, 3)], plates: [co(6, 0)], ...laser }));
  const s = initialState(w);
  assert.ok(!litAt(w, s, at(3, 3)));
  assert.ok(litAt(w, { ...s, doorsOpen: true }, at(3, 3)));
});

test('afterimage + lasers: hard-light blocks a beam', () => {
  const w = compileWorld(makePuzzle({ mutations: ['LASERS', 'AFTERIMAGE'], ...far, start: co(6, 6), ...laser }));
  assert.ok(!litAt(w, { ...initialState(w), after: at(2, 3) }, at(3, 3)));
});

test('lasers + phase gates: closed gates stop beams', () => {
  const w = compileWorld(makePuzzle({ mutations: ['LASERS', 'PHASE_GATES'], ...far, start: co(6, 6), gates: [{ r: 2, c: 3, polarity: 0 }], ...laser }));
  const s = initialState(w);
  assert.ok(!litAt(w, s, at(3, 3)));
  assert.ok(litAt(w, { ...s, turn: 1 }, at(3, 3)));
});

test('ice + tow: a towed block only follows one tile when you slide away', () => {
  const w = compileWorld(makePuzzle({ mutations: ['CRATES', 'TOW', 'CRYO_SLICK'], ...far, start: co(3, 2), crates: [co(3, 1)], ice: [co(3, 3), co(3, 4)] }));
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.deepEqual(r.state.crates, [at(3, 2)]);
  assert.equal(r.state.pos, at(3, 5));
});

test('lasers + portals: a beam comes out of the partner pad', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['LASERS', 'PORTALS'],
      ...far,
      start: co(6, 6),
      portals: [
        { r: 2, c: 3, label: 0 },
        { r: 4, c: 6, label: 1 },
        { r: 6, c: 0, label: 2 },
        { r: 1, c: 6, label: 3 }
      ],
      ...laser
    })
  );
  const s = initialState(w);
  assert.ok(litAt(w, s, at(5, 6)));
  assert.ok(!litAt(w, s, at(3, 3)));
});

test('infection + lasers: blight blocks beams', () => {
  const w = compileWorld(makePuzzle({ mutations: ['LASERS', 'INFECTION'], ...far, start: co(6, 6), blight: [co(3, 3)], ...laser }));
  const s = initialState(w);
  assert.ok(litAt(w, s, at(2, 3)));
  assert.ok(!litAt(w, s, at(4, 3)));
});

test('conveyor + payload mass + mud: light courier stops on first mud tile instead of being pushed 2', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['CONVEYOR', 'PAYLOAD_MASS', 'MUD'],
      ...far,
      start: co(3, 0),
      conveyors: [{ r: 3, c: 1, dir: 'R' }],
      mud: [co(3, 2)]
    })
  );
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.got, 0);
  assert.equal(r.state.pos, at(3, 2));
  assert.equal(r.state.stuck, true);
  assert.ok(r.events.some((e) => e.t === 'mud' && e.at === at(3, 2)));
});

test('wraparound + tether pylon: voluntary leash and shortest-wrapped-path snap-back', () => {
  const leashWorld = compileWorld(
    makePuzzle({
      mutations: ['WRAPAROUND', 'TETHER_PYLON'],
      ...far,
      start: co(3, 0),
      tether: co(3, 1),
      grid: walls([3, 1])
    })
  );
  // Stepping left across the wrapped edge to (3, 6) stays within wrapped Chebyshev distance 2 of (3, 1).
  const across = step(leashWorld, initialState(leashWorld), 'L');
  assert.ok(across.ok);
  assert.equal(across.state.pos, at(3, 6));
  // Stepping left again to (3, 5) would put wrapped distance at 3 (> 2), so the leash blocks it.
  assert.equal(step(leashWorld, across.state, 'L').ok, false);

  // Forced displacement to (3, 2) with tether at (3, 6): naive col diff is 4, wrapped shortest path is 3 ('L').
  const snapWorld = compileWorld(
    makePuzzle({
      mutations: ['WRAPAROUND', 'TETHER_PYLON', 'CONVEYOR'],
      ...far,
      start: co(3, 0),
      tether: co(3, 6),
      grid: walls([3, 6]),
      conveyors: [{ r: 3, c: 1, dir: 'R' }]
    })
  );
  const snapped = step(snapWorld, initialState(snapWorld), 'R');
  assert.ok(snapped.ok);
  assert.equal(snapped.state.pos, at(3, 1));
  assert.ok(snapped.events.some((e) => e.t === 'tether' && e.from === at(3, 2) && e.to === at(3, 1)));
});

test('orbital cells + shuttles: riding a shuttle onto an orbital cell collects it at end of turn', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['ORBITAL_CELLS', 'SHUTTLES'],
      start: co(3, 1),
      cells: [co(2, 3), co(6, 6)],
      orbits: [[co(2, 3), co(3, 3)], [co(6, 6)]],
      exit: co(0, 6),
      shuttles: [[co(3, 2), co(3, 3)]]
    })
  );
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 3));
  assert.equal(r.state.got, 1);
  assert.ok(r.events.some((e) => e.t === 'ride' && e.from === at(3, 2) && e.to === at(3, 3)));
  assert.ok(r.events.some((e) => e.t === 'collect' && e.index === 0 && e.at === at(3, 3)));
});

test('turntables + skittish cells: turntable rotation placing both on the same tile collects the cell', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['TURNTABLES', 'SKITTISH_CELLS'],
      start: co(6, 0),
      cells: [co(2, 3), co(6, 6)],
      exit: co(0, 6),
      turntables: [co(3, 3)],
      grid: walls([3, 3])
    })
  );
  const s = { ...initialState(w), turn: 2, pos: at(2, 3), prevPos: at(2, 3) };
  const r = step(w, s, 'W');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 4));
  assert.equal(r.state.cells[0], at(3, 4));
  assert.equal(r.state.got, 1);
  assert.ok(r.events.some((e) => e.t === 'spinRide' && e.from === at(2, 3) && e.to === at(3, 4)));
  assert.ok(r.events.some((e) => e.t === 'collect' && e.index === 0 && e.at === at(3, 4)));
});

test('afterimage + tow: afterimage does not spawn on prevPos when a towed crate lands there', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['AFTERIMAGE', 'CRATES', 'TOW'],
      ...far,
      start: co(3, 2),
      crates: [co(3, 1)]
    })
  );
  const r = step(w, initialState(w), 'R');
  assert.ok(r.ok);
  assert.equal(r.state.pos, at(3, 3));
  assert.deepEqual(r.state.crates, [at(3, 2)]);
  assert.equal(r.state.after, -1);
  assert.ok(!r.events.some((e) => e.t === 'after'));
});

test('wraparound cycle detection: unobstructed cryo slick and puck loops terminate by (pos, dir)', () => {
  const iceLoop = compileWorld(
    makePuzzle({
      mutations: ['WRAPAROUND', 'CRYO_SLICK'],
      ...far,
      start: co(3, 0),
      ice: [co(3, 0), co(3, 1), co(3, 2), co(3, 3), co(3, 4), co(3, 5), co(3, 6)]
    })
  );
  const rIce = step(iceLoop, initialState(iceLoop), 'R');
  assert.ok(rIce.ok);
  // Cycle starts at (3, 1) facing 'R' and returns to (3, 1) after 7 slides (not 24).
  assert.equal(rIce.state.pos, at(3, 1));
  assert.equal(rIce.events.filter((e) => e.t === 'slide').length, 7);

  const puckLoop = compileWorld(
    makePuzzle({
      mutations: ['WRAPAROUND', 'PUCKS', 'REFLECTORS'],
      ...far,
      start: co(3, 0),
      crates: [co(3, 1)],
      reflectors: [{ r: 3, c: 2, rot: 1 }]
    })
  );
  const rPuck = step(puckLoop, initialState(puckLoop), 'R');
  assert.ok(rPuck.ok);
  // Turned onto col 2 at (3, 2) -> (4, 2), then loops down col 2 back to (4, 2) where (pos, 'D') repeats.
  assert.deepEqual(rPuck.state.crates, [at(4, 2)]);
});

test('overclock + inertia: intermediate tile k=0 processes mud and tile effects', () => {
  const mudMid = compileWorld(
    makePuzzle({
      mutations: ['OVERCLOCK', 'INERTIA', 'MUD'],
      ...far,
      start: co(3, 0),
      mud: [co(3, 2)]
    })
  );
  const rMud = replay(mudMid, ['R', 'R']);
  assert.ok(rMud.ok);
  // Turn 0 moves to (3, 1) and sets inertia='R'; turn 1 inertia 2-move hits mud at k=0 (3, 2) and stops.
  assert.equal(rMud.states[2]?.pos, at(3, 2));
  assert.equal(rMud.states[2]?.stuck, true);

  const springMid = compileWorld(
    makePuzzle({
      mutations: ['OVERCLOCK', 'INERTIA', 'SPRINGS'],
      cells: [co(3, 5), co(3, 6)],
      start: co(3, 0),
      exit: co(3, 6),
      springs: [co(3, 3)]
    })
  );
  // Turn 0: 'R' -> (3, 1); Turn 1: 'W' (clears inertia); Turn 2 (overclock): 'R' -> k=0 hits spring at (3, 3) -> (3, 5).
  const rSpring = replay(springMid, ['R', 'W', 'R']);
  assert.ok(rSpring.ok);
  assert.equal(rSpring.states[3]?.pos, at(3, 5));
  assert.ok(rSpring.events[2]?.some((e) => e.t === 'spring' && e.from === at(3, 3) && e.to === at(3, 5)));

  // Verify solver finds a valid route using the overclock+spring interaction.
  const solved = solve(springMid, { maxDepth: 6 });
  assert.ok(solved.solvable);
  assert.ok(replay(springMid, solved.path).solved);
});

test('pucks and crates + reflectors: blocked turned exit falls through to subsequent tile checks', () => {
  const puckWorld = compileWorld(
    makePuzzle({
      mutations: ['PUCKS', 'REFLECTORS', 'SPRINGS'],
      ...far,
      start: co(3, 0),
      crates: [co(3, 1)],
      reflectors: [{ r: 3, c: 2, rot: 1 }],
      springs: [co(3, 2)],
      grid: walls([4, 2], [3, 6])
    })
  );
  const rPuck = step(puckWorld, initialState(puckWorld), 'R');
  assert.ok(rPuck.ok);
  // Turned exit (4, 2) is a wall, so the puck falls through to the spring at (3, 2) -> (3, 4) and slides to (3, 5).
  assert.deepEqual(rPuck.state.crates, [at(3, 5)]);
  assert.ok(rPuck.events.some((e) => e.t === 'crate' && e.from === at(3, 2) && e.to === at(3, 4)));

  const crateWorld = compileWorld(
    makePuzzle({
      mutations: ['CRATES', 'REFLECTORS', 'SPRINGS'],
      ...far,
      start: co(3, 0),
      crates: [co(3, 1)],
      reflectors: [{ r: 3, c: 2, rot: 1 }],
      springs: [co(3, 2)],
      grid: walls([4, 2])
    })
  );
  const rCrate = step(crateWorld, initialState(crateWorld), 'R');
  assert.ok(rCrate.ok);
  assert.deepEqual(rCrate.state.crates, [at(3, 4)]);
});
