// The authoritative turn resolver. Pure and deterministic: no randomness, no
// clocks, no globals. The server replays submitted routes with this exact code.
//
// Turn order
//   1. Your move (Overclock / Inertia: up to 2 tiles, Phase Shift: through a wall)
//   2. Echo repeats your previous action, Mirror Drone mirrors this one
//   3. Tile effects chain: Portal → Belt → Vent → Prism → Ice
//   4. Charged Cells, then Magnets (each followed by tile effects)
//   5. Gravity (followed by tile effects)
//   6. Tether snap-back
//   7. World: orbits, afterimage, decay, blight, turntables
//   8. Win check: both cells collected and standing on the exit

import { CELLS, chebyshev, colOf, delta, DIRS, manhattan, opposite, rotateDir, rowOf, spinAround, stepIdx, wrapIdx } from './grid.ts';
import type { Action, Dir, GameState, StepEvent, StepResult } from './types.ts';
import {
  activePhaseLayer,
  beamLine,
  cellPosAt,
  closedPolarity,
  emitterDir,
  exitFor,
  shuttleAt,
  shuttleHere,
  floodDepth,
  gravityDir,
  isFloodedAt,
  isOverclock,
  isPhaseShift,
  layerFor,
  portalMode,
  portalPartner,
  ventsActive,
  type BeamLine,
  type Layer,
  type World
} from './world.ts';

const EMPTY_I8 = new Int8Array(CELLS).fill(-1);
const EMPTY_U8 = new Uint8Array(CELLS);
// Scratch flags for once-per-turn tile effects. step() is synchronous, so a
// single shared buffer is safe; touched entries are reset after every step.
const USED = new Uint8Array(CELLS);
const TOUCHED: number[] = [];

function markUsed(i: number, bit: number): boolean {
  const v = USED[i] as number;
  if (v & bit) return false;
  if (v === 0) TOUCHED.push(i);
  USED[i] = v | bit;
  return true;
}

function resetUsed(): void {
  for (const i of TOUCHED) USED[i] = 0;
  TOUCHED.length = 0;
}

export type MassTier = 'light' | 'normal' | 'heavy';

export function massTier(w: World, got: number): MassTier {
  if (!w.has.PAYLOAD_MASS) return 'normal';
  const n = (got & 1) + ((got >> 1) & 1);
  return n === 0 ? 'light' : n === 1 ? 'normal' : 'heavy';
}

export function initialState(w: World): GameState {
  let decay = EMPTY_I8;
  let blight = EMPTY_U8;
  if (w.has.DECAY) decay = new Int8Array(CELLS).fill(-1);
  if (w.has.INFECTION) {
    blight = new Uint8Array(CELLS);
    for (const b of w.blightStart) blight[b] = 1;
  }
  return {
    turn: 0,
    pos: w.start,
    drone: w.droneStart,
    echo: w.echoStart,
    pursuer: w.pursuerStart,
    last: null,
    inertia: null,
    pendingRot: 0,
    prevPos: w.start,
    after: -1,
    doorsOpen: false,
    got: 0,
    cells: w.cellPaths.map((p) => p[0] as number),
    crates: [...w.crateStart],
    paint: 0,
    keys: 0,
    keysTaken: 0,
    locksOpen: 0,
    stuck: false,
    charge: w.chargeMax,
    decay,
    blight,
    solved: false
  };
}

type Ctx = {
  w: World;
  L: Layer;
  turn: number;
  pos: number;
  drone: number;
  echo: number;
  pursuer: number;
  pendingRot: number;
  after: number;
  doorsOpen: boolean;
  got: number;
  cells: number[];
  crates: number[];
  paint: number;
  keys: number;
  keysTaken: number;
  locksOpen: number;
  /** Mud has hold of you: nothing moves you for the rest of this move. */
  mudLocked: boolean;
  enteredMud: boolean;
  decay: Int8Array;
  blight: Uint8Array;
  beam: BeamLine | null;
  flood: number;
  phaseLayer: 0 | 1;
  closedPol: 0 | 1;
  portalUsed: boolean;
  /** Tiles a laser beam crosses this move (Lasers), worked out at the start of the move. */
  lit: Uint8Array | null;
  left: number[];
  events: StepEvent[];
};

type Mover = 'courier' | 'drone' | 'echo' | 'crate' | 'pursuer';

/** Where cell k is now: it orbits by schedule, flees (Skittish) or stays put. */
export function cellAt(w: World, s: { cells: number[]; turn: number }, k: number): number {
  if (w.has.SKITTISH_CELLS) return s.cells[k] as number;
  return cellPosAt(w, k, s.turn);
}

/** Neighbour for anything that moves; wraps around the edges with Wraparound. */
function nb(w: World, i: number, d: Dir): number {
  return w.has.WRAPAROUND ? wrapIdx(i, d) : stepIdx(i, d);
}

function tetherDist(w: World, a: number, b: number): number {
  return chebyshev(a, b, w.has.WRAPAROUND === true);
}

/** Whether `i` can be entered by `who` travelling in direction `dir`. */
function blocked(ctx: Ctx, i: number, dir: Dir | null, who: Mover, sight = false): boolean {
  if (i < 0) return true;
  const L = ctx.L;
  if (L.wall[i]) return true;
  const pg = L.paintGate[i] as number;
  if (pg >= 0 && !(who === 'courier' && ctx.paint === pg + 1)) return true;
  const lk = ctx.w.lockAt[i] as number;
  if (lk >= 0 && !(ctx.locksOpen & (1 << lk)) && !(who === 'courier' && !sight && ctx.keys > 0)) return true;
  // Chasm (Shuttles): only the courier can step onto a shuttle parked there.
  if (ctx.w.chasm[i] && ((who !== 'courier' && who !== 'crate') || !shuttleHere(ctx.w, i, ctx.turn))) return true;
  if ((who === 'courier' || who === 'pursuer') && ctx.lit && ctx.lit[i]) return true;
  if (who !== 'drone' && ctx.drone === i) return true;
  if (who !== 'echo' && ctx.echo === i) return true;
  if (who !== 'courier' && ctx.pos === i) return true;
  if (who !== 'pursuer' && ctx.pursuer === i) return true;
  if (who === 'pursuer') {
    if (ctx.w.isHatch[i]) return true;
    for (let k = 0; k < 2; k++) {
      if (!(ctx.got & (1 << k)) && cellAt(ctx.w, ctx, k) === i) return true;
    }
  }
  if (ctx.after === i) return true;
  if (ctx.crates.length > 0 && ctx.crates.includes(i)) return true;
  const ow = L.oneway[i] as number;
  if (ow >= 0 && (dir === null || DIRS[ow] !== dir)) return true;
  const b = ctx.beam;
  if (b && b.live && (b.axis === 'row' ? rowOf(i) === b.index : colOf(i) === b.index)) return true;
  if (ctx.flood > 0 && isFloodedAt(ctx.w, ctx.turn, i, ctx.flood)) return true;
  const ph = L.phase[i] as number;
  if (ph >= 0 && ph === ctx.phaseLayer) return true;
  const g = L.gate[i] as number;
  if (g >= 0 && g === ctx.closedPol) return true;
  if (L.door[i] && !ctx.doorsOpen) return true;
  if (ctx.decay[i] === 0) return true;
  if (ctx.blight[i]) return true;
  return false;
}

function pursuerAdjacent(w: World, a: number, b: number): boolean {
  const offset = delta(a, b, w.has.WRAPAROUND === true);
  const dr = Math.abs(offset.dr);
  const dc = Math.abs(offset.dc);
  // v9 used cardinal adjacency. v10 includes diagonals so an edge-side
  // approach does not force the sentinel into the courier's only exit lane.
  return w.puzzle.v >= 10 ? Math.max(dr, dc) <= 1 : dr + dc <= 1;
}

type PursuerPath = { position: number; path: number[] };

/** Resolve movement tiles the sentinel enters, using the courier's tile-effect order. */
function settlePursuerTiles(ctx: Ctx, start: number, travelIn: Dir): PursuerPath {
  const w = ctx.w;
  const L = ctx.L;
  let position = start;
  let travel = travelIn;
  const path = [start];
  const visited = new Set(path);
  const beltsUsed = new Set<number>();
  const ventsUsed = new Set<number>();
  const reflectorsUsed = new Set<number>();
  const springsUsed = new Set<number>();
  const iceUsed = new Set<number>();
  let portalUsed = false;

  const enter = (to: number, dir: Dir): boolean => {
    if (to < 0 || visited.has(to) || blocked(ctx, to, dir, 'pursuer')) return false;
    position = to;
    path.push(to);
    visited.add(to);
    travel = dir;
    return true;
  };

  const seenState = new Set<number>();
  for (let iter = 0; iter < CELLS * 4; iter++) {
    const stateKeyNum = position * 5 + (travel ? DIRS.indexOf(travel) + 1 : 0);
    if (seenState.has(stateKeyNum)) break;
    seenState.add(stateKeyNum);
    if (w.has.MUD && L.mud[position]) break;
    let moved = false;

    if (w.has.PORTALS && !portalUsed) {
      const label = w.portalAt[position] as number;
      if (label >= 0) {
        const destination = w.portalPos[portalPartner(label, portalMode(ctx.turn))] as number;
        if (destination >= 0 && enter(destination, travel)) {
          portalUsed = true;
          moved = true;
        }
      }
    }

    if (w.has.CONVEYOR) {
      const conveyor = L.conv[position] as number;
      if (conveyor >= 0 && !beltsUsed.has(position)) {
        beltsUsed.add(position);
        const dir = DIRS[conveyor] as Dir;
        if (enter(nb(w, position, dir), dir)) moved = true;
      }
    }

    if (w.has.VENTILATION && !moved && ventsActive(ctx.turn)) {
      const vent = L.vent[position] as number;
      if (vent >= 0 && !ventsUsed.has(position)) {
        ventsUsed.add(position);
        const dir = DIRS[vent] as Dir;
        if (enter(nb(w, position, dir), dir)) moved = true;
      }
    }

    if (w.has.REFLECTORS && !moved && travel) {
      const reflector = L.refl[position] as number;
      if (reflector !== 0 && !reflectorsUsed.has(position)) {
        reflectorsUsed.add(position);
        const dir = rotateDir(travel, reflector);
        if (enter(nb(w, position, dir), dir)) moved = true;
      }
    }

    if (w.has.SPRINGS && !moved && travel && L.spring[position] && !springsUsed.has(position)) {
      springsUsed.add(position);
      const mid = nb(w, position, travel);
      const landing = mid >= 0 ? nb(w, mid, travel) : -1;
      if (enter(landing, travel)) moved = true;
    }

    if (w.has.CRYO_SLICK && !moved && travel && L.ice[position] && !iceUsed.has(position)) {
      iceUsed.add(position);
      if (enter(nb(w, position, travel), travel)) moved = true;
    }

    if (!moved) break;
  }

  return { position, path };
}

/** Move the sentinel along the shortest route to a safe one-tile perimeter. */
function advancePursuer(ctx: Ctx): void {
  const start = ctx.pursuer;
  const legacy = ctx.w.puzzle.v < 10;
  if (start < 0 || pursuerAdjacent(ctx.w, start, ctx.pos)) return;

  const seen = new Uint8Array(CELLS);
  const firstDir = new Int8Array(CELLS).fill(-1);
  const queue: number[] = [start];
  seen[start] = 1;
  let chosen = -1;

  for (let head = 0; head < queue.length && chosen < 0; head++) {
    const here = queue[head] as number;
    for (let k = 0; k < DIRS.length; k++) {
      const dir = DIRS[k] as Dir;
      const next = nb(ctx.w, here, dir);
      if (next < 0 || blocked(ctx, next, dir, 'pursuer')) continue;

      const settled = legacy ? { position: next, path: [next] } : settlePursuerTiles(ctx, next, dir);
      const destination = settled.position;
      if (seen[destination]) continue;
      seen[destination] = 1;
      firstDir[destination] = here === start ? k : (firstDir[here] as number);
      if (pursuerAdjacent(ctx.w, destination, ctx.pos)) {
        chosen = firstDir[destination] as number;
        break;
      }
      queue.push(destination);
    }
  }

  if (chosen < 0) return;
  const dir = DIRS[chosen] as Dir;
  const next = nb(ctx.w, start, dir);
  if (next < 0 || blocked(ctx, next, dir, 'pursuer')) return;
  ctx.pursuer = next;
  ctx.events.push({ t: 'pursuer', from: start, to: next });

  if (!legacy) {
    const settled = settlePursuerTiles(ctx, next, dir);
    let from = next;
    for (const to of settled.path.slice(1)) {
      ctx.pursuer = to;
      ctx.events.push({ t: 'pursuer', from, to });
      from = to;
    }
  }
}

function collectAt(ctx: Ctx, at: number): void {
  for (let k = 0; k < 2; k++) {
    const bit = 1 << k;
    if (ctx.got & bit) continue;
    if (cellAt(ctx.w, ctx, k) === at) {
      ctx.got |= bit;
      ctx.events.push({ t: 'collect', index: k, at });
    }
  }
}

function pressPlate(ctx: Ctx, at: number): void {
  if (!ctx.w.has.BLAST_DOORS || !ctx.L.plate[at]) return;
  if (ctx.doorsOpen) {
    // Doors never slam shut on something standing in a doorway.
    const L = ctx.L;
    if (L.door[ctx.pos] || (ctx.drone >= 0 && L.door[ctx.drone]) || (ctx.echo >= 0 && L.door[ctx.echo]) || (ctx.pursuer >= 0 && L.door[ctx.pursuer])) return;
    if (ctx.crates.some((c) => L.door[c])) return;
  }
  ctx.doorsOpen = !ctx.doorsOpen;
  ctx.events.push({ t: 'doors', open: ctx.doorsOpen, at });
}

/** Picks up the key on tile `at`, if there is one, for you (whoever reached it). */
function takeKey(ctx: Ctx, at: number): void {
  const key = ctx.w.keyAt[at] as number;
  if (key >= 0 && !(ctx.keysTaken & (1 << key))) {
    ctx.keysTaken |= 1 << key;
    ctx.keys += 1;
    ctx.events.push({ t: 'key', at });
  }
}

/** Moves the courier into `to`, recording the event and applying arrival effects. */
function courierEnter(ctx: Ctx, to: number, ev: StepEvent): void {
  ctx.left.push(ctx.pos);
  ctx.events.push(ev);
  if (ctx.w.has.WRAPAROUND && ev.t !== 'portal' && manhattan(ctx.pos, to) > 2) ctx.events.push({ t: 'wrap', from: ctx.pos, to });
  ctx.pos = to;
  collectAt(ctx, to);
  pressPlate(ctx, to);
  const w = ctx.w;
  takeKey(ctx, to);
  const lock = w.lockAt[to] as number;
  if (lock >= 0 && !(ctx.locksOpen & (1 << lock)) && ctx.keys > 0) {
    ctx.keys -= 1;
    ctx.locksOpen |= 1 << lock;
    ctx.events.push({ t: 'unlock', at: to });
  }
  const pad = ctx.L.paintPad[to] as number;
  if (pad >= 0 && ctx.paint !== pad + 1) {
    ctx.paint = pad + 1;
    ctx.events.push({ t: 'paint', color: pad, at: to });
  }
  if (ctx.L.mud[to]) {
    ctx.mudLocked = true;
    ctx.enteredMud = true;
    ctx.events.push({ t: 'mud', at: to });
  }
}

/** Whether a crate can be moved into `to` (a pit counts: the crate fills it). */
function crateCanEnter(ctx: Ctx, to: number, d: Dir): boolean {
  const w = ctx.w;
  const L = ctx.L;
  if (to < 0 || ctx.crates.includes(to)) return false;
  if (w.isHatch[to] || ctx.cells.includes(to) || to === ctx.pos || to === ctx.echo || to === ctx.drone || to === ctx.pursuer) return false;
  if (w.chargerAt[to]) return false;
  if ((L.vent[to] as number) >= 0) return false;
  if (!w.has.SKITTISH_CELLS && w.has.ORBITAL_CELLS && w.cellTiles[to]) return false;
  if (ctx.decay[to] === 0) return true;
  return !blocked(ctx, to, d, 'crate');
}

function moveCrate(ctx: Ctx, from: number, to: number): 'moved' | 'filled' {
  ctx.crates = ctx.crates.filter((c) => c !== from);
  ctx.events.push({ t: 'crate', from, to });
  if (ctx.decay[to] === 0) {
    // The crate drops into the pit and turns it into solid floor.
    ctx.decay[to] = -2;
    ctx.events.push({ t: 'fill', at: to });
    return 'filled';
  }
  ctx.crates = [...ctx.crates, to].sort((a, b) => a - b);
  pressPlate(ctx, to);
  // A pushed block that lands on a key scoops it up for you.
  takeKey(ctx, to);
  return 'moved';
}

/**
 * Walking into a crate pushes it one tile. A pushed crate then behaves like
 * any object: it slides on ice, rides belts and warps through portals.
 */
function pushCrate(ctx: Ctx, at: number, d: Dir): boolean {
  const w = ctx.w;
  const L = ctx.L;
  const first = nb(w, at, d);
  if (!crateCanEnter(ctx, first, d)) return false;
  if (moveCrate(ctx, at, first) === 'filled') return true;
  let cur = first;
  let travel: Dir = d;
  let warped = false;
  const beltsUsed = new Set<number>();
  const turned = new Set<number>();
  const sprung = new Set<number>();
  const seenState = new Set<number>();
  for (let iter = 0; iter < CELLS * 4; iter++) {
    const stateKeyNum = cur * 5 + (travel ? DIRS.indexOf(travel) + 1 : 0);
    if (seenState.has(stateKeyNum)) break;
    seenState.add(stateKeyNum);
    // Mud stops anything dead.
    if (w.has.MUD && L.mud[cur]) break;
    // Shuttles catch any pushed or sliding block so it rides at end of turn.
    if (w.chasm[cur]) break;
    if (w.has.PORTALS && !warped && (w.portalAt[cur] as number) >= 0) {
      const dest = w.portalPos[portalPartner(w.portalAt[cur] as number, portalMode(ctx.turn))] as number;
      warped = true;
      if (dest >= 0 && crateCanEnter(ctx, dest, travel) && ctx.decay[dest] !== 0) {
        moveCrate(ctx, cur, dest);
        cur = dest;
        continue;
      }
    }
    const cv = L.conv[cur] as number;
    if (w.has.CONVEYOR && cv >= 0 && !beltsUsed.has(cur)) {
      beltsUsed.add(cur);
      const bd = DIRS[cv] as Dir;
      const nxt = nb(w, cur, bd);
      if (crateCanEnter(ctx, nxt, bd)) {
        if (moveCrate(ctx, cur, nxt) === 'filled') return true;
        cur = nxt;
        travel = bd;
        continue;
      }
    }
    // A prism turns a moving block and sends it one tile the new way.
    if (w.has.REFLECTORS && L.refl[cur] && !turned.has(cur)) {
      turned.add(cur);
      const nd = rotateDir(travel, L.refl[cur] as number);
      const nxt = nb(w, cur, nd);
      if (crateCanEnter(ctx, nxt, nd)) {
        if (moveCrate(ctx, cur, nxt) === 'filled') return true;
        cur = nxt;
        travel = nd;
        continue;
      }
    }
    // A spring throws a block two tiles onward, over whatever is between.
    if (w.has.SPRINGS && L.spring[cur] && !sprung.has(cur)) {
      sprung.add(cur);
      const mid = nb(w, cur, travel);
      const land = mid >= 0 ? nb(w, mid, travel) : -1;
      if (land >= 0 && crateCanEnter(ctx, land, travel)) {
        if (moveCrate(ctx, cur, land) === 'filled') return true;
        cur = land;
        continue;
      }
    }
    // Pucks keep sliding until something stops them; crates only slide on ice.
    if (w.has.PUCKS || (w.has.CRYO_SLICK && L.ice[cur])) {
      const nxt = nb(w, cur, travel);
      if (crateCanEnter(ctx, nxt, travel)) {
        if (moveCrate(ctx, cur, nxt) === 'filled') return true;
        cur = nxt;
        continue;
      }
    }
    break;
  }
  return true;
}

/** The drone is a physical robot: belts and ice move it after it arrives. */
function droneSettle(ctx: Ctx, travelIn: Dir): void {
  const w = ctx.w;
  const L = ctx.L;
  let travel = travelIn;
  const beltsUsed = new Set<number>();
  const seenState = new Set<number>();
  for (let iter = 0; iter < CELLS * 4 && ctx.drone >= 0; iter++) {
    const p = ctx.drone;
    const stateKeyNum = p * 5 + (travel ? DIRS.indexOf(travel) + 1 : 0);
    if (seenState.has(stateKeyNum)) break;
    seenState.add(stateKeyNum);
    if (w.has.MUD && L.mud[p]) break;
    const cv = L.conv[p] as number;
    let d: Dir | null = null;
    if (w.has.CONVEYOR && cv >= 0 && !beltsUsed.has(p)) {
      beltsUsed.add(p);
      d = DIRS[cv] as Dir;
    } else if (w.has.CRYO_SLICK && L.ice[p]) {
      d = travel;
    }
    if (!d) break;
    const nxt = nb(w, p, d);
    if (blocked(ctx, nxt, d, 'drone')) break;
    ctx.events.push({ t: 'drone', from: p, to: nxt });
    ctx.drone = nxt;
    travel = d;
    pressPlate(ctx, nxt);
    takeKey(ctx, nxt);
  }
}

function droneStep(ctx: Ctx, d: Dir): boolean {
  const tgt = nb(ctx.w, ctx.drone, d);
  if (blocked(ctx, tgt, d, 'drone')) return false;
  ctx.events.push({ t: 'drone', from: ctx.drone, to: tgt });
  ctx.drone = tgt;
  pressPlate(ctx, tgt);
  takeKey(ctx, tgt);
  droneSettle(ctx, d);
  return true;
}

function resolveTileEffects(ctx: Ctx, travelIn: Dir | null): void {
  const w = ctx.w;
  const L = ctx.L;
  let travel = travelIn;
  const seenState = new Set<number>();
  for (let iter = 0; iter < CELLS * 4; iter++) {
    if (ctx.mudLocked) break;
    const stateKeyNum = ctx.pos * 5 + (travel ? DIRS.indexOf(travel) + 1 : 0);
    if (seenState.has(stateKeyNum)) break;
    seenState.add(stateKeyNum);
    let moved = false;
    const here = ctx.pos;

    if (w.has.PORTALS && !ctx.portalUsed) {
      const label = w.portalAt[here] as number;
      if (label >= 0) {
        const dest = w.portalPos[portalPartner(label, portalMode(ctx.turn))] as number;
        if (dest >= 0 && !blocked(ctx, dest, travel, 'courier')) {
          ctx.portalUsed = true;
          courierEnter(ctx, dest, { t: 'portal', from: here, to: dest });
          moved = true;
        }
      }
    }

    if (w.has.CONVEYOR) {
      const p = ctx.pos;
      const cv = L.conv[p] as number;
      if (cv >= 0 && markUsed(p, 1)) {
        const tier = massTier(w, ctx.got);
        const pushes = tier === 'light' ? 2 : tier === 'heavy' ? 0 : 1;
        const d = DIRS[cv] as Dir;
        for (let k = 0; k < pushes; k++) {
          const nxt = nb(w, ctx.pos, d);
          if (blocked(ctx, nxt, d, 'courier')) break;
          courierEnter(ctx, nxt, { t: 'conveyor', from: ctx.pos, to: nxt });
          if (ctx.mudLocked) break;
          travel = d;
          moved = true;
          if ((L.conv[ctx.pos] as number) >= 0) break;
          if (w.has.PORTALS && !ctx.portalUsed && (w.portalAt[ctx.pos] as number) >= 0) break;
        }
      }
    }

    if (w.has.VENTILATION && !moved && ventsActive(ctx.turn)) {
      const p = ctx.pos;
      const v = L.vent[p] as number;
      if (v >= 0 && markUsed(p, 2)) {
        const d = DIRS[v] as Dir;
        const nxt = nb(w, p, d);
        if (!blocked(ctx, nxt, d, 'courier')) {
          courierEnter(ctx, nxt, { t: 'vent', from: p, to: nxt });
          travel = d;
          moved = true;
        }
      }
    }

    if (w.has.REFLECTORS && !moved && travel) {
      const p = ctx.pos;
      const rf = L.refl[p] as number;
      if (rf !== 0 && markUsed(p, 4)) {
        const d = rotateDir(travel, rf);
        const nxt = nb(w, p, d);
        if (!blocked(ctx, nxt, d, 'courier')) {
          courierEnter(ctx, nxt, { t: 'reflect', from: p, to: nxt });
          travel = d;
          moved = true;
        }
      }
    }

    if (w.has.ROTORS && !moved) {
      const rotor = L.rotor[ctx.pos] as number;
      if (rotor !== 0 && markUsed(ctx.pos, 8)) {
        ctx.pendingRot = rotor;
        ctx.events.push({ t: 'rotor', at: ctx.pos, rot: rotor });
      }
    }

    if (w.has.SPRINGS && !moved && travel && L.spring[ctx.pos] && markUsed(ctx.pos, 16)) {
      // A spring throws you two tiles onward, over whatever is in between.
      const p = ctx.pos;
      const land = nb(w, nb(w, p, travel), travel);
      if (land >= 0 && !blocked(ctx, land, travel, 'courier')) {
        courierEnter(ctx, land, { t: 'spring', from: p, to: land });
        moved = true;
      }
    }

    if (w.has.CRYO_SLICK && !moved && travel && L.ice[ctx.pos]) {
      const p = ctx.pos;
      const nxt = nb(w, p, travel);
      if (!blocked(ctx, nxt, travel, 'courier')) {
        courierEnter(ctx, nxt, { t: 'slide', from: p, to: nxt });
        moved = true;
      }
    }

    if (!moved) break;
  }
}

function chargedCells(ctx: Ctx): Dir | null {
  const w = ctx.w;
  const wrap = w.has.WRAPAROUND === true;
  let movedDir: Dir | null = null;
  if (!(ctx.got & 1)) {
    const c0 = cellAt(w, ctx, 0);
    const { dr, dc } = delta(c0, ctx.pos, wrap);
    if (Math.abs(dr) + Math.abs(dc) === 1) {
      const away: Dir = dr === -1 ? 'U' : dr === 1 ? 'D' : dc === -1 ? 'L' : 'R';
      const tgt = nb(w, ctx.pos, away);
      if (!blocked(ctx, tgt, away, 'courier')) {
        courierEnter(ctx, tgt, { t: 'repel', from: ctx.pos, to: tgt });
        movedDir = away;
      }
    }
  }
  if (!(ctx.got & 2)) {
    const c1 = cellAt(w, ctx, 1);
    const p = ctx.pos;
    const { dr, dc } = delta(p, c1, wrap);
    let pull: Dir | null = null;
    if (dr === 0 && dc !== 0 && Math.abs(dc) <= 2) pull = dc > 0 ? 'R' : 'L';
    else if (dc === 0 && dr !== 0 && Math.abs(dr) <= 2) pull = dr > 0 ? 'D' : 'U';
    if (pull) {
      const tgt = nb(w, p, pull);
      if (!blocked(ctx, tgt, pull, 'courier')) {
        courierEnter(ctx, tgt, { t: 'attract', from: p, to: tgt });
        movedDir = pull;
      }
    }
  }
  return movedDir;
}

/** The direction a magnet would pull something standing at p, or null. */
function magnetDir(ctx: Ctx, p: number, who: Mover): Dir | null {
  for (const mag of ctx.w.magnets) {
    let d: Dir | null = null;
    if (rowOf(p) === rowOf(mag) && p !== mag) d = colOf(mag) > colOf(p) ? 'R' : 'L';
    else if (colOf(p) === colOf(mag) && p !== mag) d = rowOf(mag) > rowOf(p) ? 'D' : 'U';
    if (!d) continue;
    let clear = true;
    for (let t = stepIdx(p, d); t >= 0 && t !== mag; t = stepIdx(t, d)) {
      if (blocked(ctx, t, d, who, true)) {
        clear = false;
        break;
      }
    }
    if (!clear) continue;
    const nxt = stepIdx(p, d);
    if (nxt === mag || blocked(ctx, nxt, d, who)) continue;
    return d;
  }
  return null;
}

function magnetPull(ctx: Ctx): Dir | null {
  const p = ctx.pos;
  const d = magnetDir(ctx, p, 'courier');
  if (!d) return null;
  const nxt = stepIdx(p, d);
  courierEnter(ctx, nxt, { t: 'magnet', from: p, to: nxt });
  return d;
}

export function step(w: World, s: GameState, action: Action): StepResult {
  try {
    return stepInner(w, s, action);
  } finally {
    resetUsed();
  }
}

function stepInner(w: World, s: GameState, action: Action): StepResult {
  if (s.solved) return { ok: false, reason: 'Already solved' };
  if (w.has.LOW_CHARGE && s.charge <= 0) return { ok: false, reason: 'Out of charge' };
  const turn = s.turn;
  const L = layerFor(w, turn);
  const hold = action === 'W';
  const moveDir: Dir | null = hold ? null : s.pendingRot ? rotateDir(action as Dir, s.pendingRot) : (action as Dir);

  const ctx: Ctx = {
    w,
    L,
    turn,
    pos: s.pos,
    drone: s.drone,
    echo: s.echo,
    pursuer: s.pursuer,
    pendingRot: hold || s.stuck ? s.pendingRot : 0,
    after: s.after,
    doorsOpen: s.doorsOpen,
    got: s.got,
    cells: [...s.cells],
    crates: [...s.crates],
    paint: s.paint,
    keys: s.keys,
    keysTaken: s.keysTaken,
    locksOpen: s.locksOpen,
    mudLocked: s.stuck,
    enteredMud: false,
    decay: w.has.DECAY ? s.decay.slice() : s.decay,
    blight: w.has.INFECTION ? s.blight.slice() : s.blight,
    beam: beamLine(w, turn),
    flood: floodDepth(w, turn),
    phaseLayer: activePhaseLayer(turn),
    closedPol: closedPolarity(turn),
    portalUsed: false,
    lit: w.emitters.length > 0 ? litTiles(w, s) : null,
    left: [],
    events: []
  };

  // 1. Voluntary movement.
  if (s.stuck) {
    // Pulling free of mud takes the whole move.
    ctx.events.push({ t: 'stuck', at: ctx.pos });
  } else if (hold || !moveDir) {
    ctx.events.push({ t: 'hold', at: ctx.pos });
  } else {
    const overclock = w.has.OVERCLOCK === true && isOverclock(turn);
    const inertia = w.has.INERTIA === true && s.inertia === moveDir;
    const phaseNow = w.has.PHASE_SHIFT === true && isPhaseShift(turn);
    const steps = overclock || inertia ? 2 : 1;
    const kind = overclock ? 'overclock' : inertia ? 'inertia' : 'walk';
    let moved = false;
    for (let k = 0; k < steps; k++) {
      const from = ctx.pos;
      const nxt = nb(w, from, moveDir);
      if (nxt < 0) break;
      if (w.tether >= 0 && tetherDist(w, nxt, w.tether) > Math.max(2, tetherDist(w, from, w.tether))) break;
      if ((L.wall[nxt] || ctx.crates.includes(nxt)) && phaseNow && k === 0) {
        const beyond = nb(w, nxt, moveDir);
        const leash = w.tether >= 0 && beyond >= 0 && tetherDist(w, from, w.tether) <= 2 && tetherDist(w, beyond, w.tether) > 2;
        if (beyond >= 0 && !leash && !blocked(ctx, beyond, moveDir, 'courier')) {
          courierEnter(ctx, beyond, { t: 'move', from, to: beyond, kind: 'phase' });
          moved = true;
          break;
        }
      }
      // Crates: walking into one pushes it a tile, if the tile beyond is free.
      if (ctx.crates.includes(nxt) && !pushCrate(ctx, nxt, moveDir)) break;
      if (blocked(ctx, nxt, moveDir, 'courier')) break;
      courierEnter(ctx, nxt, { t: 'move', from, to: nxt, kind: k === 0 && kind === 'inertia' ? 'walk' : kind });
      if ((L.oneway[nxt] as number) >= 0) ctx.events.push({ t: 'oneway', at: nxt });
      // Tow: a crate or puck right behind you follows into the tile you left.
      if (w.has.TOW && k === 0) {
        const behind = nb(w, from, opposite(moveDir));
        if (behind >= 0 && ctx.crates.includes(behind) && crateCanEnter(ctx, from, moveDir)) {
          moveCrate(ctx, behind, from);
          ctx.events.push({ t: 'tow', from: behind, to: from });
        }
      }
      moved = true;
      if (ctx.mudLocked) break;
      if (steps === 2 && k === 0) {
        const mid = ctx.pos;
        resolveTileEffects(ctx, moveDir);
        if (ctx.mudLocked || ctx.pos !== mid) break;
      }
    }
    if (!moved) return { ok: false, reason: 'blocked' };
  }

  // 2. Echo (repeats the previous action) and Mirror Drone (mirrors this one).
  if (w.has.ECHO && ctx.echo >= 0 && s.last && s.last !== 'W') {
    const d = s.last as Dir;
    const tgt = nb(w, ctx.echo, d);
    if (!blocked(ctx, tgt, d, 'echo')) {
      ctx.events.push({ t: 'echo', from: ctx.echo, to: tgt });
      ctx.echo = tgt;
      pressPlate(ctx, tgt);
      takeKey(ctx, tgt);
    }
  }
  const moved = s.stuck ? null : moveDir;
  if (w.has.MIRROR_DRONE && ctx.drone >= 0 && moved) {
    droneStep(ctx, opposite(moved));
  }

  // 3. Tile effects on the tile you walked into.
  if (moved) resolveTileEffects(ctx, moved);

  // 4. Charged cells, then magnets.
  if (w.has.MAGNETIC_CELLS && !ctx.mudLocked) {
    const d = chargedCells(ctx);
    if (d) resolveTileEffects(ctx, d);
  }
  if (w.has.MAGNETISM && massTier(w, ctx.got) !== 'heavy' && !ctx.mudLocked) {
    const d = magnetPull(ctx);
    if (d) resolveTileEffects(ctx, d);
  }
  if (w.has.MAGNETISM && w.has.MIRROR_DRONE && ctx.drone >= 0) {
    const d = magnetDir(ctx, ctx.drone, 'drone');
    if (d) droneStep(ctx, d);
  }

  // 5. Gravity.
  if (w.has.GRAVITY) {
    const tier = massTier(w, ctx.got);
    const falls = tier === 'light' ? 2 : tier === 'heavy' ? 0 : 1;
    const gd = gravityDir(turn);
    for (let k = 0; k < falls && !ctx.mudLocked; k++) {
      const tgt = nb(w, ctx.pos, gd);
      if (blocked(ctx, tgt, gd, 'courier')) break;
      courierEnter(ctx, tgt, { t: 'gravity', from: ctx.pos, to: tgt });
      resolveTileEffects(ctx, gd);
    }
    if (w.has.MIRROR_DRONE && ctx.drone >= 0) droneStep(ctx, gd);
  }

  // 6. Tether snap-back.
  if (w.tether >= 0 && !ctx.mudLocked && tetherDist(w, ctx.pos, w.tether) > 2) {
    const { dr, dc } = delta(ctx.pos, w.tether, w.has.WRAPAROUND === true);
    const d: Dir = Math.abs(dr) >= Math.abs(dc) ? (dr > 0 ? 'D' : 'U') : dc > 0 ? 'R' : 'L';
    const tgt = nb(w, ctx.pos, d);
    if (!blocked(ctx, tgt, d, 'courier')) {
      courierEnter(ctx, tgt, { t: 'tether', from: ctx.pos, to: tgt });
    }
  }

  // The pursuer moves after all courier-driven forces have settled.
  if (w.has.PURSUER) advancePursuer(ctx);

  // 7. The world advances.
  const next = turn + 1;
  const pos0 = ctx.pos;

  if (w.has.ORBITAL_CELLS && !w.has.SKITTISH_CELLS) {
    for (let k = 0; k < 2; k++) {
      if (ctx.got & (1 << k)) continue;
      const from = cellPosAt(w, k, turn);
      const to = cellPosAt(w, k, next);
      if (from !== to) ctx.events.push({ t: 'orbit', index: k, from, to });
    }
  }

  if (w.has.SKITTISH_CELLS) fleeCells(ctx, pos0);

  let after = -1;
  if (w.has.AFTERIMAGE && s.prevPos >= 0) {
    const cand = s.prevPos;
    if (cand !== pos0 && cand !== ctx.drone && cand !== ctx.echo && cand !== ctx.pursuer && !w.isHatch[cand] && !ctx.crates.includes(cand)) {
      after = cand;
      ctx.events.push({ t: 'after', at: cand });
    }
  }

  if (w.has.DECAY) {
    // Cracked tiles hold for one crossing: they fall in once you are off them.
    for (const l of ctx.left) {
      if (l === pos0 || !canCrumble(w, l)) continue;
      if (ctx.decay[l] === -1) ctx.decay[l] = 1;
    }
    for (let i = 0; i < CELLS; i++) {
      const v = ctx.decay[i] as number;
      if (v <= 0) continue;
      const nv = v - 1;
      if (nv === 0 && (i === pos0 || i === ctx.drone || i === ctx.echo || i === ctx.pursuer || ctx.crates.includes(i))) {
        ctx.decay[i] = 1;
        continue;
      }
      ctx.decay[i] = nv;
      if (nv === 0) ctx.events.push({ t: 'collapse', at: i });
    }
  }

  if (w.has.INFECTION && next % 2 === 0) {
    const target = blightTarget(w, ctx.L, ctx.blight, ctx.decay, pos0, ctx.drone, ctx.echo, after, ctx.doorsOpen, next, ctx.crates, ctx.pursuer);
    if (target >= 0) {
      ctx.blight[target] = 1;
      ctx.events.push({ t: 'blight', at: target });
    }
  }

  let pos = pos0;
  if (w.hubs.length > 0 && next % 3 === 0) {
    for (const hub of w.hubs) {
      const np = spinAround(hub, pos);
      if (np !== pos) {
        ctx.events.push({ t: 'spinRide', from: pos, to: np });
        pos = np;
      }
      ctx.drone = spinAround(hub, ctx.drone);
      ctx.echo = spinAround(hub, ctx.echo);
      ctx.pursuer = spinAround(hub, ctx.pursuer);
      after = spinAround(hub, after);
      if (ctx.crates.length) ctx.crates = ctx.crates.map((c) => spinAround(hub, c)).sort((a, b) => a - b);
      if (w.has.SKITTISH_CELLS) ctx.cells = ctx.cells.map((c) => spinAround(hub, c));
      const ring = [stepIdx(hub, 'U'), stepIdx(hub, 'R'), stepIdx(hub, 'D'), stepIdx(hub, 'L')];
      if (w.has.DECAY) {
        const vals = ring.map((p) => ctx.decay[p] as number);
        ring.forEach((p, k) => (ctx.decay[p] = vals[(k + 3) % 4] as number));
      }
      if (w.has.INFECTION) {
        const vals = ring.map((p) => ctx.blight[p] as number);
        ring.forEach((p, k) => (ctx.blight[p] = vals[(k + 3) % 4] as number));
      }
      ctx.events.push({ t: 'spin', hub });
    }
  }

  const checkCollectEnd = (at: number): void => {
    for (let k = 0; k < 2; k++) {
      const bit = 1 << k;
      if (ctx.got & bit) continue;
      const cellPos = w.has.ORBITAL_CELLS && !w.has.SKITTISH_CELLS ? cellPosAt(w, k, next) : (ctx.cells[k] as number);
      if (cellPos === at) {
        ctx.got |= bit;
        ctx.events.push({ t: 'collect', index: k, at });
      }
    }
  };

  // Cells swung or shifted onto your tile (or already there after turntables) are caught.
  checkCollectEnd(pos);

  // Shuttles move one tile along their tracks, carrying you if you are aboard.
  for (let k = 0; k < w.tracks.length; k++) {
    const from = shuttleAt(w, k, turn);
    const to = shuttleAt(w, k, next);
    if (from === to) continue;
    ctx.events.push({ t: 'shuttle', index: k, from, to });
    if (ctx.crates.includes(from)) {
      ctx.crates = ctx.crates.map((c) => (c === from ? to : c)).sort((a, b) => a - b);
      ctx.events.push({ t: 'crate', from, to });
    }
    if (pos === from) {
      ctx.events.push({ t: 'ride', from, to });
      pos = to;
    }
  }

  // Orbiting, skittish, or static cells reached by riding a shuttle are caught.
  checkCollectEnd(pos);

  // The exit you were aiming at is the one shown before this move.
  const solved = ctx.got === 3 && pos === exitFor(w, turn);
  if (solved) ctx.events.push({ t: 'solved' });
  if (!solved && w.hatches.length > 1) {
    const a = exitFor(w, turn);
    const b = exitFor(w, next);
    if (a !== b) ctx.events.push({ t: 'hatch', from: a, to: b });
  }

  // Low Charge: every move uses a charge; a charger or a fresh cell fills you up.
  let charge = s.charge;
  if (w.has.LOW_CHARGE) {
    const fresh = ctx.got !== s.got;
    if (w.chargerAt[pos] || fresh) {
      charge = w.chargeMax;
      if (w.chargerAt[pos]) ctx.events.push({ t: 'charge', at: pos });
    } else {
      charge = s.charge - 1;
    }
  }

  return {
    ok: true,
    events: ctx.events,
    state: {
      turn: next,
      pos,
      drone: ctx.drone,
      echo: ctx.echo,
      pursuer: ctx.pursuer,
      last: moved ?? 'W',
      inertia: w.has.INERTIA && moved ? moved : null,
      pendingRot: ctx.pendingRot,
      prevPos: pos,
      after,
      doorsOpen: ctx.doorsOpen,
      got: ctx.got,
      cells: ctx.cells,
      crates: ctx.crates,
      paint: ctx.paint,
      keys: ctx.keys,
      keysTaken: ctx.keysTaken,
      locksOpen: ctx.locksOpen,
      stuck: ctx.enteredMud && !s.stuck,
      charge,
      decay: ctx.decay,
      blight: ctx.blight,
      solved
    }
  };
}

/**
 * Skittish cells: an uncollected cell within 2 tiles of you steps one tile
 * directly away, along the longer axis first, if it has room.
 */
function fleeCells(ctx: Ctx, you: number): void {
  const w = ctx.w;
  const L = ctx.L;
  for (let k = 0; k < 2; k++) {
    if (ctx.got & (1 << k)) continue;
    const c = ctx.cells[k] as number;
    const { dr, dc } = delta(you, c, w.has.WRAPAROUND === true);
    if (Math.abs(dr) + Math.abs(dc) > 2) continue;
    const vert: Dir | null = dr > 0 ? 'D' : dr < 0 ? 'U' : null;
    const horiz: Dir | null = dc > 0 ? 'R' : dc < 0 ? 'L' : null;
    const order = (Math.abs(dr) >= Math.abs(dc) ? [vert, horiz] : [horiz, vert]).filter((d): d is Dir => d !== null);
    for (const d of order) {
      const to = nb(w, c, d);
      if (to < 0 || to === you || w.isHatch[to] || to === ctx.drone || to === ctx.echo || to === ctx.pursuer) continue;
      if (ctx.cells.includes(to) || ctx.crates.includes(to)) continue;
      if (L.wall[to] || L.special[to] || (w.portalAt[to] as number) >= 0) continue;
      if (ctx.decay[to] === 0 || ctx.blight[to] || ctx.after === to) continue;
      if (ctx.flood > 0 && isFloodedAt(w, ctx.turn, to, ctx.flood)) continue;
      ctx.cells[k] = to;
      ctx.events.push({ t: 'flee', index: k, from: c, to });
      break;
    }
  }
}

/** Cracked floor that crumbles under Decay. */
export function canCrumble(w: World, i: number): boolean {
  return i >= 0 && w.fragile[i] === 1;
}

function canBlight(w: World, L: Layer, i: number): boolean {
  if (i < 0) return false;
  if (L.wall[i] || L.special[i] || w.cellTiles[i]) return false;
  if (i === w.start || w.isHatch[i]) return false;
  if ((w.portalAt[i] as number) >= 0) return false;
  return true;
}

/**
 * The tile blight will claim when it next spreads. Sources are scanned in
 * reading order (top-left first) and each tries the day's spread order.
 */
export function blightTarget(
  w: World,
  L: Layer,
  blight: Uint8Array,
  decay: Int8Array,
  pos: number,
  drone: number,
  echo: number,
  after: number,
  doorsOpen: boolean,
  spreadTurn: number,
  crates: readonly number[] = [],
  pursuer = -1
): number {
  const closed = closedPolarity(spreadTurn);
  for (let src = 0; src < CELLS; src++) {
    if (!blight[src]) continue;
    for (const d of w.blightOrder) {
      const cand = stepIdx(src, d);
      if (cand < 0 || blight[cand]) continue;
      if (cand === pos || cand === drone || cand === echo || cand === pursuer || cand === after || crates.includes(cand)) continue;
      if (w.has.FLOOD && isFloodedAt(w, spreadTurn, cand)) continue;
      if (decay[cand] === 0) continue;
      const g = L.gate[cand] as number;
      if (w.has.PHASE_GATES && g >= 0 && g === closed) continue;
      if (w.has.BLAST_DOORS && L.door[cand] && !doorsOpen) continue;
      if (!canBlight(w, L, cand)) continue;
      return cand;
    }
  }
  return -1;
}

export type Replay = {
  ok: boolean;
  /** States after each accepted action; states[0] is the initial state. */
  states: GameState[];
  events: StepEvent[][];
  /** Index of the first rejected action, or -1. */
  failedAt: number;
  solved: boolean;
  /** Turn on which the puzzle was solved (moves used), or -1. */
  solvedAt: number;
};

export function replay(w: World, actions: readonly Action[]): Replay {
  const states: GameState[] = [initialState(w)];
  const events: StepEvent[][] = [];
  let solvedAt = -1;
  for (let i = 0; i < actions.length; i++) {
    const cur = states[states.length - 1] as GameState;
    if (cur.solved) return { ok: false, states, events, failedAt: i, solved: true, solvedAt };
    const res = step(w, cur, actions[i] as Action);
    if (!res.ok) return { ok: false, states, events, failedAt: i, solved: false, solvedAt };
    states.push(res.state);
    events.push(res.events);
    if (res.state.solved) solvedAt = res.state.turn;
  }
  const last = states[states.length - 1] as GameState;
  return { ok: true, states, events, failedAt: -1, solved: last.solved, solvedAt };
}

/** Deterministic fingerprint of a state (used by the solver and tests). */
type BeamState = Pick<GameState, 'turn' | 'pos' | 'drone' | 'echo' | 'pursuer' | 'crates' | 'after' | 'doorsOpen' | 'blight' | 'locksOpen'>;

/**
 * Laser beams (Lasers) as they stand: each runs from its emitter until
 * something solid stops it, turning at prisms. Returns the lit tiles and,
 * for drawing, the path of each beam.
 */
export function laserBeams(w: World, s: BeamState): { lit: Uint8Array; paths: number[][] } {
  const lit = new Uint8Array(CELLS);
  const paths: number[][] = [];
  const L = layerFor(w, s.turn);
  const layer = activePhaseLayer(s.turn);
  const closed = closedPolarity(s.turn);
  const solid = (i: number): boolean =>
    L.wall[i] === 1 ||
    i === s.pos ||
    i === s.drone ||
    i === s.echo ||
    i === s.pursuer ||
    i === s.after ||
    s.crates.includes(i) ||
    (L.door[i] === 1 && !s.doorsOpen) ||
    (L.phase[i] as number) === layer ||
    (L.gate[i] as number) === closed ||
    s.blight[i] === 1 ||
    ((w.lockAt[i] as number) >= 0 && !(s.locksOpen & (1 << (w.lockAt[i] as number))));
  for (const e of w.emitters) {
    let d = emitterDir(e.dir, s.turn);
    let i = e.at;
    let path = [e.at];
    let warped = false;
    for (let n = 0; n < CELLS * 2; n++) {
      const j = stepIdx(i, d);
      if (j < 0 || solid(j)) break;
      lit[j] = 1;
      path.push(j);
      i = j;
      const rf = L.refl[j] as number;
      if (w.has.REFLECTORS && rf) d = rotateDir(d, rf);
      // A beam that enters a portal comes out of its partner, same direction.
      const label = w.portalAt[j] as number;
      if (w.has.PORTALS && label >= 0 && !warped) {
        const dest = w.portalPos[portalPartner(label, portalMode(s.turn))] as number;
        if (dest >= 0 && !solid(dest)) {
          warped = true;
          paths.push(path);
          lit[dest] = 1;
          path = [dest];
          i = dest;
        }
      }
    }
    paths.push(path);
  }
  return { lit, paths };
}

function litTiles(w: World, s: BeamState): Uint8Array {
  return laserBeams(w, s).lit;
}

const ACTION_CODE: Record<string, number> = { U: 1, R: 2, D: 3, L: 4, W: 5 };

/**
 * Whether every part of the state fits in one safe integer (52 bits) for this
 * world. Number keys hash much faster than strings; search results are the same.
 */
const NUMERIC = new WeakMap<World, boolean>();

function numericKeys(w: World): boolean {
  let v = NUMERIC.get(w);
  if (v === undefined) {
    v = fitsNumber(w);
    NUMERIC.set(w, v);
  }
  return v;
}

function fitsNumber(w: World): boolean {
  if (w.has.DECAY || w.has.INFECTION || w.has.CRATES || w.has.PUCKS || w.has.SKITTISH_CELLS) return false;
  if (w.keyAt.some((k) => k >= 4) || w.lockAt.some((k) => k >= 4)) return false;
  const periodBits = w.period > 1 ? Math.ceil(Math.log2(Math.max(1, w.period))) : 0;
  const floodBits = w.hasFlood ? 3 : 0;
  const bits =
    periodBits + floodBits + 41 + (w.has.AFTERIMAGE ? 6 : 0) + (w.has.PAINT ? 2 : 0) + (w.has.KEYS ? 11 : 0) + (w.has.MUD ? 1 : 0) + (w.has.LOW_CHARGE ? 4 : 0);
  return bits <= 52;
}

export function stateKey(w: World, s: GameState): string | number {
  const phaseTurn = w.period > 1 ? s.turn % w.period : 0;
  const floodStage = w.hasFlood ? Math.min(6, s.turn) : 0;
  if (numericKeys(w)) {
    // Mixed-radix packing; each field has a fixed range.
    let k = phaseTurn;
    if (w.hasFlood) k = k * 7 + floodStage;
    k = k * 64 + s.pos; // 6
    k = k * 4 + s.got; // 2
    k = k * 64 + (s.drone + 1); // 6
    k = k * 64 + (s.echo + 1); // 6
    k = k * 64 + (s.pursuer + 1); // 6
    k = k * 8 + (s.last ? (ACTION_CODE[s.last] as number) : 0); // 3
    k = k * 8 + (s.inertia ? (ACTION_CODE[s.inertia] as number) : 0); // 3
    k = k * 4 + (s.pendingRot + 1); // 2
    k = k * 64 + (s.after + 1); // 6
    k = k * 2 + (s.doorsOpen ? 1 : 0); // 1
    if (w.has.AFTERIMAGE) k = k * 64 + (s.prevPos + 1); // 6
    if (w.has.PAINT) k = k * 4 + s.paint; // 2
    if (w.has.KEYS) k = ((k * 8 + s.keys) * 16 + s.keysTaken) * 16 + s.locksOpen; // 11
    if (w.has.MUD) k = k * 2 + (s.stuck ? 1 : 0); // 1
    if (w.has.LOW_CHARGE) k = k * 16 + s.charge; // 4
    return k;
  }
  let k =
    phaseTurn +
    (w.hasFlood ? 'f' + floodStage : '') +
    ',' + s.pos + ',' + s.got + ',' + s.drone + ',' + s.echo + ',' + s.pursuer + ',' + (s.last ?? '-') + (s.inertia ?? '-') + s.pendingRot +
    ',' + s.after + (s.doorsOpen ? 'o' : 'c');
  if (w.has.AFTERIMAGE) k += ',' + s.prevPos;
  if (w.has.SKITTISH_CELLS) k += ',c' + s.cells.join('.');
  if (w.has.CRATES || w.has.PUCKS) k += ',x' + s.crates.join('.');
  if (w.has.LOW_CHARGE) k += ',q' + s.charge;
  if (w.has.PAINT) k += ',p' + s.paint;
  if (w.has.KEYS) k += ',k' + s.keys + '.' + s.keysTaken + '.' + s.locksOpen;
  if (w.has.MUD) k += s.stuck ? ',m' : '';
  if (w.has.DECAY) {
    k += '|';
    const d = s.decay;
    for (let i = 0; i < CELLS; i++) {
      const v = d[i] as number;
      if (v >= 0 || v === -2) k += String.fromCharCode(48 + i, 48 + v);
    }
  }
  if (w.has.INFECTION) {
    k += '|';
    const b = s.blight;
    for (let i = 0; i < CELLS; i++) if (b[i]) k += String.fromCharCode(48 + i);
  }
  return k;
}
