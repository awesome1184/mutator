// How hard a board is for someone who doesn't plan ahead.
//
// The naive player looks a few moves ahead (the landing previews show one)
// and picks whichever move leaves the shortest walk to the remaining cells and
// the exit. Walks are measured on the board as it looks right now: walls,
// pits, blight, water, closed doors, locks they can't open and barriers of the
// wrong colour count as solid, but they will make one stop on the way for a
// key, a paint splash or a door plate if that opens a shorter walk. Belts and
// portals they can see are used as shortcuts. Everything else is treated as
// plain floor. They never return to a state they have already been in.
//
// Two planners do the same but keep the 4 or 12 most promising lines going at
// once. If these players can match par, the board is easy to figure out
// whatever its mutations are. difficultyScore turns how far over par each one
// ends up into the number the generator aims for.
import { ACTIONS, CELLS, colOf, delta, DIRS, parseActions, rotateDir, rowOf, stepIdx, wrapIdx } from './grid.ts';
import { cellAt, laserBeams, massTier, replay, step, stateKey } from './sim.ts';
import type { Dir, GameState, MutationId, StepEvent } from './types.ts';
import {
  activePhaseLayer,
  beamLine,
  closedPolarity,
  exitFor,
  gravityDir,
  HATCH_PERIOD,
  isFloodedAt,
  layerFor,
  portalMode,
  portalPartner,
  shuttleHere,
  turnsUntil,
  ventsActive,
  type Layer,
  type World
} from './world.ts';

const FAR = 60;
/** Steps and walk measurements done so far, so callers can charge them to a budget. */
let work = 0;
/** walkLeft results for the current naiveBest call, keyed by state. */
let memo = new Map<string | number, number>();

type Walk = {
  solid: Uint8Array;
  delay: Uint8Array;
  L: Layer;
  mode: 0 | 1;
  exit: number;
  turn: number;
  got: number;
};

const SLIDE_USED = new Uint8Array(CELLS);
const SLIDE_TOUCHED: number[] = [];

function markSlide(i: number, bit: number): boolean {
  const v = SLIDE_USED[i] as number;
  if (v & bit) return false;
  if (v === 0) SLIDE_TOUCHED.push(i);
  SLIDE_USED[i] = v | bit;
  return true;
}

function resetSlide(): void {
  for (const i of SLIDE_TOUCHED) SLIDE_USED[i] = 0;
  SLIDE_TOUCHED.length = 0;
}

function tetherDist(w: World, a: number, b: number): number {
  const { dr, dc } = delta(a, b, w.has.WRAPAROUND === true);
  return Math.max(Math.abs(dr), Math.abs(dc));
}

function walkModel(w: World, s: GameState): Walk {
  const L = layerFor(w, s.turn);
  const solid = new Uint8Array(CELLS);
  const delay = new Uint8Array(CELLS);
  const lit = w.emitters.length > 0 ? laserBeams(w, s).lit : null;
  const closed = closedPolarity(s.turn);
  const layer = activePhaseLayer(s.turn);
  const beam = beamLine(w, s.turn);
  for (let i = 0; i < CELLS; i++) {
    if (lit && lit[i]) {
      solid[i] = 1;
      continue;
    }
    if (L.wall[i] === 1 || s.decay[i] === 0 || s.blight[i] === 1) solid[i] = 1;
    else if (i !== s.pos && (s.after === i || s.drone === i || s.echo === i || s.pursuer === i)) solid[i] = 1;
    else if (w.has.FLOOD && isFloodedAt(w, s.turn, i)) solid[i] = 1;
    else if (L.door[i] && !s.doorsOpen) solid[i] = 1;
    else if ((w.lockAt[i] as number) >= 0 && !(s.locksOpen & (1 << (w.lockAt[i] as number))) && s.keys === 0) solid[i] = 1;
    else if ((L.paintGate[i] as number) >= 0 && s.paint !== (L.paintGate[i] as number) + 1) solid[i] = 1;
    else if (w.chasm[i] && !shuttleHere(w, i, s.turn)) solid[i] = 1;
    else {
      let wait = 0;
      if (w.has.PHASE_GATES && (L.gate[i] as number) >= 0 && L.gate[i] === closed) wait = Math.max(wait, 1);
      if (w.has.PHASE_LAYERS && (L.phase[i] as number) >= 0 && L.phase[i] === layer) {
        wait = Math.max(wait, turnsUntil(s.turn, 4, layer === 0 ? 2 : 0));
      }
      if (beam && beam.live && (beam.axis === 'row' ? rowOf(i) === beam.index : colOf(i) === beam.index)) {
        wait = Math.max(wait, 1);
      }
      if ((w.has.CRATES || w.has.PUCKS) && s.crates.includes(i)) {
        wait = Math.max(wait, 1);
      }
      delay[i] = wait;
    }
  }
  return { solid, delay, L, mode: portalMode(s.turn), exit: exitFor(w, s.turn), turn: s.turn, got: s.got };
}

function canEnterTile(w: World, m: Walk, from: number, to: number, dir: Dir, jump: boolean): boolean {
  if (to < 0 || m.solid[to]) return false;
  if (w.has.ONE_WAY_GATES && (m.L.oneway[to] as number) >= 0 && DIRS[m.L.oneway[to] as number] !== dir) return false;
  if (!jump && w.tether >= 0 && tetherDist(w, to, w.tether) > Math.max(2, tetherDist(w, from, w.tether))) return false;
  return true;
}

/** Resolve visible tile-effect chaining (portals, conveyors, vents, prisms, springs, ice, mud). */
function slideTile(
  w: World,
  m: Walk,
  entry: number,
  dirIn: Dir,
  baseCost: number,
  onTouch: (tile: number, cost: number) => void
): { at: number; cost: number } {
  const wrap = w.has.WRAPAROUND === true;
  const nb = (p: number, d: Dir): number => (wrap ? wrapIdx(p, d) : stepIdx(p, d));
  let cur = entry;
  let travel = dirIn;
  let cost = baseCost;
  let portalUsed = false;
  let mudStopped = false;
  onTouch(cur, cost);

  try {
    for (let iter = 0; iter < 16; iter++) {
      if (w.has.MUD && m.L.mud[cur]) {
        cost += 1;
        mudStopped = true;
        break;
      }
      let moved = false;
      if (w.has.PORTALS && !portalUsed) {
        const label = w.portalAt[cur] as number;
        if (label >= 0) {
          const dest = w.portalPos[portalPartner(label, m.mode)] as number;
          if (canEnterTile(w, m, cur, dest, travel, true)) {
            portalUsed = true;
            cost += m.delay[dest] as number;
            cur = dest;
            onTouch(cur, cost);
            moved = true;
          }
        }
      }
      if (w.has.CONVEYOR) {
        const cv = m.L.conv[cur] as number;
        if (cv >= 0 && markSlide(cur, 1)) {
          const tier = massTier(w, m.got);
          const pushes = tier === 'light' ? 2 : tier === 'heavy' ? 0 : 1;
          const bd = DIRS[cv] as Dir;
          for (let k = 0; k < pushes; k++) {
            const nxt = nb(cur, bd);
            if (!canEnterTile(w, m, cur, nxt, bd, true)) break;
            cost += m.delay[nxt] as number;
            cur = nxt;
            travel = bd;
            onTouch(cur, cost);
            moved = true;
            if ((m.L.conv[cur] as number) >= 0) break;
            if (w.has.PORTALS && !portalUsed && (w.portalAt[cur] as number) >= 0) break;
          }
        }
      }
      if (w.has.VENTILATION && !moved && ventsActive(m.turn)) {
        const v = m.L.vent[cur] as number;
        if (v >= 0 && markSlide(cur, 2)) {
          const vd = DIRS[v] as Dir;
          const nxt = nb(cur, vd);
          if (canEnterTile(w, m, cur, nxt, vd, true)) {
            cost += m.delay[nxt] as number;
            cur = nxt;
            travel = vd;
            onTouch(cur, cost);
            moved = true;
          }
        }
      }
      if (w.has.REFLECTORS && !moved) {
        const rf = m.L.refl[cur] as number;
        if (rf !== 0 && markSlide(cur, 4)) {
          const nd = rotateDir(travel, rf);
          const nxt = nb(cur, nd);
          if (canEnterTile(w, m, cur, nxt, nd, true)) {
            cost += m.delay[nxt] as number;
            cur = nxt;
            travel = nd;
            onTouch(cur, cost);
            moved = true;
          }
        }
      }
      if (w.has.SPRINGS && !moved && m.L.spring[cur] && markSlide(cur, 8)) {
        const mid = nb(cur, travel);
        const land = mid >= 0 ? nb(mid, travel) : -1;
        if (canEnterTile(w, m, cur, land, travel, true)) {
          cost += m.delay[land] as number;
          cur = land;
          onTouch(cur, cost);
          moved = true;
        }
      }
      if (w.has.CRYO_SLICK && !moved && m.L.ice[cur]) {
        const nxt = nb(cur, travel);
        if (canEnterTile(w, m, cur, nxt, travel, true)) {
          cost += m.delay[nxt] as number;
          cur = nxt;
          onTouch(cur, cost);
          moved = true;
        }
      }
      if (!moved) break;
    }
    if (!mudStopped && w.tether >= 0 && tetherDist(w, cur, w.tether) > 2) {
      const { dr, dc } = delta(cur, w.tether, wrap);
      const back: Dir = Math.abs(dr) >= Math.abs(dc) ? (dr > 0 ? 'D' : 'U') : dc > 0 ? 'R' : 'L';
      const snap = nb(cur, back);
      if (canEnterTile(w, m, cur, snap, back, true)) {
        cur = snap;
        onTouch(cur, cost);
      }
    }
  } finally {
    resetSlide();
  }
  return { at: cur, cost };
}

const QUEUE = new Int16Array(CELLS * 16);

function distances(w: World, m: Walk, from: number): { stop: Int16Array; touch: Int16Array } {
  const stop = new Int16Array(CELLS).fill(FAR);
  const touch = new Int16Array(CELLS).fill(FAR);
  stop[from] = 0;
  touch[from] = 0;
  QUEUE[0] = from;
  let tail = 1;
  const wrap = w.has.WRAPAROUND === true;
  const recordTouch = (tile: number, cost: number): void => {
    if ((touch[tile] as number) > cost) touch[tile] = cost;
  };
  for (let h = 0; h < tail; h++) {
    const i = QUEUE[h] as number;
    const base = stop[i] as number;
    for (let k = 0; k < 4; k++) {
      const dir = DIRS[k] as (typeof DIRS)[number];
      const j = wrap ? wrapIdx(i, dir) : stepIdx(i, dir);
      if (!canEnterTile(w, m, i, j, dir, false)) continue;
      const stepCost = base + 1 + (m.delay[j] as number);
      const settled = slideTile(w, m, j, dir, stepCost, recordTouch);
      if ((stop[settled.at] as number) > settled.cost) {
        stop[settled.at] = settled.cost;
        if (tail < QUEUE.length) QUEUE[tail++] = settled.at;
      }
    }
  }
  return { stop, touch };
}

function exitDistance(w: World, m: Walk, stop: Int16Array, turnOffset = 0): number {
  if (w.hatches.length <= 1) return stop[m.exit] as number;
  let best = FAR;
  const cycle = HATCH_PERIOD * w.hatches.length;
  for (const h of w.hatches) {
    const d = stop[h] as number;
    if (d >= FAR) continue;
    const arriveTurn = m.turn + turnOffset + d;
    for (let wait = 0; wait < cycle; wait++) {
      if (exitFor(w, arriveTurn + wait) === h) {
        best = Math.min(best, d + wait);
        break;
      }
    }
  }
  return best;
}

/** Shortest walk from `from` through every tile in `left` (at most two) and on to the exit. */
function tour(w: World, m: Walk, from: number, left: number[], here = distances(w, m, from)): number {
  if (left.length === 0) return exitDistance(w, m, here.stop);
  if (left.length === 1) {
    const a = left[0] as number;
    const da = here.touch[a] as number;
    if (da >= FAR) return FAR;
    const mAfter = w.has.PAYLOAD_MASS ? { ...m, got: 3 } : m;
    return da + exitDistance(w, mAfter, distances(w, mAfter, a).stop, da);
  }
  const [a, b] = left as [number, number];
  const da = here.touch[a] as number;
  const db = here.touch[b] as number;
  const mAfterA = w.has.PAYLOAD_MASS ? { ...m, got: m.got | 1 } : m;
  const mAfterB = w.has.PAYLOAD_MASS ? { ...m, got: m.got | 2 } : m;
  const mBoth = w.has.PAYLOAD_MASS ? { ...m, got: 3 } : m;
  const fa = da < FAR ? distances(w, mAfterA, a) : null;
  const fb = db < FAR ? distances(w, mAfterB, b) : null;
  const faExit = w.has.PAYLOAD_MASS && fa ? distances(w, mBoth, a) : fa;
  const fbExit = w.has.PAYLOAD_MASS && fb ? distances(w, mBoth, b) : fb;
  const viaAB =
    fa && fbExit
      ? da + (fa.touch[b] as number) + exitDistance(w, mBoth, fbExit.stop, da + (fa.touch[b] as number))
      : FAR;
  const viaBA =
    fb && faExit
      ? db + (fb.touch[a] as number) + exitDistance(w, mBoth, faExit.stop, db + (fb.touch[a] as number))
      : FAR;
  return Math.min(viaAB, viaBA);
}
/**
 * Length of the shortest walk through the remaining cells to the exit, on
 * the board as it is now. Like a person would, the naive player also
 * considers one detour first: to a key, a paint splash or a door plate.
 */
export function walkLeft(w: World, s: GameState): number {
  if (s.solved) return 0;
  const key = stateKey(w, s);
  const known = memo.get(key);
  if (known !== undefined) return known;
  const v = measure(w, s);
  memo.set(key, v);
  return v;
}

function measure(w: World, s: GameState): number {
  work += 3;
  if (w.has.LOW_CHARGE && s.charge <= 0) return FAR;
  const stuckPenalty = s.stuck ? 1 : 0;
  const availCharge = s.charge - stuckPenalty;
  if (w.has.LOW_CHARGE && availCharge < 0) return FAR;
  const m = walkModel(w, s);
  const left: number[] = [];
  for (const k of [0, 1]) if (!(s.got & (1 << k))) left.push(cellAt(w, s, k));
  const here = distances(w, m, s.pos);
  let best = tour(w, m, s.pos, left, here);
  // Low Charge: a walk longer than the charge left needs a stop at a charger
  // (a cell would refill you too, but the tour already counts those).
  if (w.has.LOW_CHARGE && best + stuckPenalty > s.charge) {
    let canRefill = left.some((c) => (here.touch[c] as number) <= availCharge);
    if (!canRefill) {
      for (let i = 0; i < CELLS; i++) {
        if (w.chargerAt[i] && (here.stop[i] as number) <= availCharge) {
          canRefill = true;
          break;
        }
      }
    }
    if (!canRefill) return FAR;
  }
  if (w.has.PAINT || w.has.KEYS || w.has.BLAST_DOORS || w.has.LOW_CHARGE) {
    const detour = (at: number, after: GameState): void => {
      const d = here.stop[at] as number;
      if (d >= FAR || d >= best) return;
      best = Math.min(best, d + tour(w, walkModel(w, after), at, left));
    };
    for (let i = 0; i < CELLS; i++) {
      if (w.has.PAINT && (m.L.paintPad[i] as number) >= 0 && s.paint !== (m.L.paintPad[i] as number) + 1) {
        detour(i, { ...s, paint: (m.L.paintPad[i] as number) + 1 });
      }
      if (w.has.KEYS && (w.keyAt[i] as number) >= 0 && !(s.keysTaken & (1 << (w.keyAt[i] as number)))) {
        detour(i, { ...s, keys: s.keys + 1 });
      }
      if (w.has.BLAST_DOORS && m.L.plate[i] === 1) {
        detour(i, { ...s, doorsOpen: !s.doorsOpen });
      }
      if (w.has.LOW_CHARGE && w.chargerAt[i] && (here.stop[i] as number) <= availCharge) {
        detour(i, { ...s, charge: w.chargeMax });
      }
    }
  }
  return best >= FAR ? FAR : best + stuckPenalty;
}

function lookahead(w: World, s: GameState, depth: number): number {
  if (s.solved) return 0;
  let best = walkLeft(w, s);
  if (depth <= 0) return best;
  for (const a of ACTIONS) {
    const r = step(w, s, a);
    work++;
    if (!r.ok) continue;
    best = Math.min(best, r.state.solved ? 0 : lookahead(w, r.state, depth - 1));
    if (best === 0) break;
  }
  return best;
}

/**
 * Moves the naive player needs, or null if they get stuck or pass `cap`.
 * `look` is how many moves ahead they consider.
 */
export function naiveMoves(w: World, start: GameState, look: number, cap: number, trail?: number[]): number | null {
  let s = start;
  const visited = new Set<string | number>([stateKey(w, s)]);
  while (s.turn < cap) {
    let best: GameState | null = null;
    let bestScore = Infinity;
    for (const a of ACTIONS) {
      const r = step(w, s, a);
      if (!r.ok) continue;
      if (r.state.solved) return r.state.turn;
      if (visited.has(stateKey(w, r.state))) continue;
      // Holding still is the last resort.
      const score = lookahead(w, r.state, look - 1) + (a === 'W' ? 0.5 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = r.state;
      }
    }
    if (!best) return null;
    visited.add(stateKey(w, best));
    s = best;
    trail?.push(s.pos);
  }
  return null;
}

/**
 * A player who keeps the `width` most promising lines of play going at once
 * (judged by moves made plus walk left) instead of committing to one. Closer
 * to how a person weighs a few plans. Returns moves to solve, or null.
 */
export function beamMoves(w: World, start: GameState, width: number, cap: number): number | null {
  let layer: GameState[] = [start];
  const seen = new Set<string | number>([stateKey(w, start)]);
  while ((layer[0] as GameState).turn < cap) {
    const next: { s: GameState; h: number }[] = [];
    for (const s of layer) {
      for (const a of ACTIONS) {
        const r = step(w, s, a);
        work++;
        if (!r.ok) continue;
        if (r.state.solved) return r.state.turn;
        const key = stateKey(w, r.state);
        if (seen.has(key)) continue;
        seen.add(key);
        const gotCount = (r.state.got & 1) + ((r.state.got >> 1) & 1);
        next.push({ s: r.state, h: walkLeft(w, r.state) + (a === 'W' ? 0.5 : 0) - gotCount * 0.05 });
      }
    }
    if (next.length === 0) return null;
    // A stable sort keeps ties in a fixed order.
    next.sort((x, y) => x.h - y.h);
    layer = next.slice(0, width).map((x) => x.s);
  }
  return null;
}

/** The reference players: greedy with 1, 2 and 3 moves of lookahead, then beams 4 and 12 wide. */
export const PLAYERS = 5;

/**
 * How the naive player does with 1, 2 and 3 moves of lookahead (`each`, null
 * where they get stuck or pass `cap`), and the best of those (`moves`).
 * `work` is a rough count of the effort spent, comparable to solver states.
 */
export function naiveBest(w: World, start: GameState, cap: number): { moves: number | null; each: (number | null)[]; work: number } {
  work = 0;
  memo = new Map();
  const each = [...[1, 2, 3].map((look) => naiveMoves(w, start, look, cap)), ...[4, 12].map((width) => beamMoves(w, start, width, cap))];
  memo = new Map();
  const done = each.filter((n): n is number => n !== null);
  return { moves: done.length ? Math.min(...done) : null, each, work: Math.ceil(work * 1.5) };
}

/** The tiles the best greedy player stands on, in order (their whole route if they get stuck). */
export function naivePath(w: World, start: GameState, cap: number): number[] {
  memo = new Map();
  let best: number[] = [];
  let bestMoves = Infinity;
  for (const look of [1, 2, 3]) {
    const trail: number[] = [];
    const n = naiveMoves(w, start, look, cap, trail) ?? cap + 1;
    if (n < bestMoves) {
      bestMoves = n;
      best = trail;
    }
  }
  memo = new Map();
  return best;
}

/**
 * One number for how hard a board is to figure out, from how far over par
 * each reference player ends up: the best greedy player counts once (up to
 * 6), the 4-wide planner twice and the 12-wide planner three times (each up
 * to 4). 0 means a greedy walk finds par; above 10 or so, planning a few
 * lines ahead doesn't find it either.
 */
export function difficultyScore(each: readonly (number | null)[], par: number): number {
  const over = (n: number | null | undefined, cap: number): number => (n === null || n === undefined ? cap : Math.min(cap, Math.max(0, n - par)));
  const greedy = Math.min(over(each[0], 6), over(each[1], 6), over(each[2], 6));
  return greedy + 2 * over(each[3], 4) + 3 * over(each[4], 4);
}

type CourierMoveEvent = Extract<
  StepEvent,
  {
    t:
      | 'move'
      | 'portal'
      | 'conveyor'
      | 'vent'
      | 'reflect'
      | 'slide'
      | 'repel'
      | 'attract'
      | 'magnet'
      | 'gravity'
      | 'tether'
      | 'spinRide'
      | 'spring'
      | 'wrap'
      | 'ride';
  }
>;

function isCourierMoveEvent(event: StepEvent): event is CourierMoveEvent {
  switch (event.t) {
    case 'move':
    case 'portal':
    case 'conveyor':
    case 'vent':
    case 'reflect':
    case 'slide':
    case 'repel':
    case 'attract':
    case 'magnet':
    case 'gravity':
    case 'tether':
    case 'spinRide':
    case 'spring':
    case 'wrap':
    case 'ride':
      return true;
    default:
      return false;
  }
}

function tileChangedInLayer(base: Layer, cur: Layer, p: number): boolean {
  return (
    base.wall[p] !== cur.wall[p] ||
    base.conv[p] !== cur.conv[p] ||
    base.ice[p] !== cur.ice[p] ||
    base.gate[p] !== cur.gate[p] ||
    base.door[p] !== cur.door[p] ||
    base.plate[p] !== cur.plate[p] ||
    base.refl[p] !== cur.refl[p] ||
    base.oneway[p] !== cur.oneway[p] ||
    base.vent[p] !== cur.vent[p] ||
    base.phase[p] !== cur.phase[p] ||
    base.rotor[p] !== cur.rotor[p] ||
    base.spring[p] !== cur.spring[p] ||
    base.paintPad[p] !== cur.paintPad[p] ||
    base.paintGate[p] !== cur.paintGate[p] ||
    base.mud[p] !== cur.mud[p]
  );
}

function inMagnetLOS(w: World, layer: Layer, s: GameState, pos: number): boolean {
  if (pos < 0 || w.magnets.length === 0) return false;
  const closed = closedPolarity(s.turn);
  const phase = activePhaseLayer(s.turn);
  for (const mag of w.magnets) {
    let d: Dir | null = null;
    if (rowOf(pos) === rowOf(mag) && pos !== mag) d = colOf(mag) > colOf(pos) ? 'R' : 'L';
    else if (colOf(pos) === colOf(mag) && pos !== mag) d = rowOf(mag) > rowOf(pos) ? 'D' : 'U';
    if (!d) continue;
    let clear = true;
    for (let t = stepIdx(pos, d); t >= 0 && t !== mag; t = stepIdx(t, d)) {
      if (
        layer.wall[t] ||
        (layer.door[t] && !s.doorsOpen) ||
        (layer.gate[t] as number) === closed ||
        (layer.phase[t] as number) === phase ||
        s.crates.includes(t) ||
        s.decay[t] === 0 ||
        s.blight[t] === 1
      ) {
        clear = false;
        break;
      }
    }
    if (clear) return true;
  }
  return false;
}

function canGravityFall(w: World, layer: Layer, s: GameState, pos: number): boolean {
  if (pos < 0) return false;
  const gd = gravityDir(s.turn);
  const nxt = w.has.WRAPAROUND ? wrapIdx(pos, gd) : stepIdx(pos, gd);
  if (nxt < 0) return false;
  if (layer.wall[nxt] || s.decay[nxt] === 0 || s.blight[nxt] === 1) return false;
  if (layer.door[nxt] && !s.doorsOpen) return false;
  if ((layer.gate[nxt] as number) === closedPolarity(s.turn)) return false;
  if ((layer.phase[nxt] as number) === activePhaseLayer(s.turn)) return false;
  if (s.crates.includes(nxt) || s.drone === nxt || s.echo === nxt || s.pursuer === nxt || s.after === nxt) return false;
  if (w.chasm[nxt] && !shuttleHere(w, nxt, s.turn)) return false;
  return true;
}

/**
 * Mutations contribute to cognitive load only when their mechanics actually
 * occur on the verified solution route. This prevents unused rule labels from
 * making an otherwise trivial board pass the difficulty gate.
 */
function routeMutationEvidence(
  w: World,
  events: readonly (readonly StepEvent[])[],
  states: readonly GameState[]
): Set<MutationId> {
  const active = new Set(w.puzzle.mutations);
  const used = new Set<MutationId>();
  const mark = (mutation: MutationId): void => {
    if (active.has(mutation)) used.add(mutation);
  };
  const wrap = w.has.WRAPAROUND === true;
  const nb = (p: number, d: Dir): number => (wrap ? wrapIdx(p, d) : stepIdx(p, d));
  const baseLayer = w.layers[0] as Layer;

  if (w.has.LOW_CHARGE && events.length > w.chargeMax) mark('LOW_CHARGE');

  for (let i = 0; i < events.length; i++) {
    const turn = states[i]?.turn ?? i;
    const layer = layerFor(w, turn);
    const before = states[i];
    const after = states[i + 1];
    const beam = beamLine(w, turn);
    const stepEvents = events[i] ?? [];

    let overclockMoves = 0;
    let conveyorCount = 0;
    let gravityCount = 0;
    let hasMagnetEvent = false;
    let hasHold = false;
    const crateEvents: Extract<StepEvent, { t: 'crate' }>[] = [];

    for (const event of stepEvents) {
      if (isCourierMoveEvent(event)) {
        if (w.has.PHASE_GATES && (layer.gate[event.to] as number) >= 0) mark('PHASE_GATES');
        if (w.has.PHASE_LAYERS && (layer.phase[event.to] as number) >= 0) mark('PHASE_LAYERS');
        if (w.has.FLOOD && (isFloodedAt(w, turn, event.from) || isFloodedAt(w, turn, event.to, 2))) mark('FLOOD');
        if (w.has.SHUTTLES && (w.chasm[event.from] === 1 || w.chasm[event.to] === 1)) mark('SHUTTLES');
        if (w.has.TURNTABLES && w.hubs.length > 0 && tileChangedInLayer(baseLayer, layer, event.to)) mark('TURNTABLES');
        if (w.has.ONE_WAY_GATES && (layer.oneway[event.to] as number) >= 0) mark('ONE_WAY_GATES');
      }

      switch (event.t) {
        case 'move':
          if (event.kind === 'overclock') overclockMoves++;
          if (event.kind === 'inertia') mark('INERTIA');
          if (event.kind === 'phase') mark('PHASE_SHIFT');
          break;
        case 'portal':
          mark('PORTALS');
          break;
        case 'conveyor':
          conveyorCount++;
          mark('CONVEYOR');
          break;
        case 'vent':
          mark('VENTILATION');
          break;
        case 'reflect':
          mark('REFLECTORS');
          break;
        case 'slide':
          mark('CRYO_SLICK');
          break;
        case 'repel':
        case 'attract':
          mark('MAGNETIC_CELLS');
          break;
        case 'magnet':
          hasMagnetEvent = true;
          mark('MAGNETISM');
          break;
        case 'gravity':
          gravityCount++;
          mark('GRAVITY');
          break;
        case 'tether':
          mark('TETHER_PYLON');
          break;
        case 'spinRide':
          mark('TURNTABLES');
          break;
        case 'rotor':
          mark('ROTORS');
          break;
        case 'oneway':
          mark('ONE_WAY_GATES');
          break;
        case 'doors':
          mark('BLAST_DOORS');
          if (after?.drone === event.at) mark('MIRROR_DRONE');
          if (after?.echo === event.at) mark('ECHO');
          if (after?.crates.includes(event.at)) mark('CRATES');
          break;
        case 'flee':
          mark('SKITTISH_CELLS');
          break;
        case 'crate':
          crateEvents.push(event);
          break;
        case 'fill':
          mark('CRATES');
          mark('DECAY');
          break;
        case 'spring':
          mark('SPRINGS');
          break;
        case 'paint':
          mark('PAINT');
          break;
        case 'key':
          mark('KEYS');
          if (after?.drone === event.at) mark('MIRROR_DRONE');
          if (after?.echo === event.at) mark('ECHO');
          if (after?.crates.includes(event.at)) mark('CRATES');
          break;
        case 'unlock':
          mark('KEYS');
          break;
        case 'mud':
        case 'stuck':
          mark('MUD');
          break;
        case 'wrap':
          mark('WRAPAROUND');
          break;
        case 'ride':
          mark('SHUTTLES');
          break;
        case 'charge':
          mark('LOW_CHARGE');
          break;
        case 'tow':
          mark('TOW');
          break;
        case 'collect':
          if (
            w.has.ORBITAL_CELLS &&
            (w.cellPaths[event.index]?.length ?? 1) >= 2 &&
            (event.at !== w.cellPaths[event.index]?.[0] || before?.pos === event.at)
          ) {
            mark('ORBITAL_CELLS');
          }
          break;
        case 'hold':
          hasHold = true;
          if (w.has.PULSE_BEAM && beam?.live) {
            const distance = beam.axis === 'row'
              ? Math.abs(rowOf(event.at) - beam.index)
              : Math.abs(colOf(event.at) - beam.index);
            if (distance <= 1) mark('PULSE_BEAM');
          }
          if (w.has.HATCHES && w.hatches.length > 1 && w.isHatch[event.at]) mark('HATCHES');
          if (
            w.has.PHASE_GATES &&
            DIRS.some((dir) => {
              const nxt = nb(event.at, dir);
              return nxt >= 0 && (layer.gate[nxt] as number) === closedPolarity(turn);
            })
          ) {
            mark('PHASE_GATES');
          }
          if (
            w.has.PHASE_LAYERS &&
            DIRS.some((dir) => {
              const nxt = nb(event.at, dir);
              return nxt >= 0 && (layer.phase[nxt] as number) === activePhaseLayer(turn);
            })
          ) {
            mark('PHASE_LAYERS');
          }
          break;
        case 'solved':
          if (w.has.HATCHES && w.hatches.length > 1 && exitFor(w, turn) !== w.exit) mark('HATCHES');
          break;
        default:
          break;
      }
    }

    if (overclockMoves >= 2) mark('OVERCLOCK');
    if (crateEvents.length > 0) {
      mark('CRATES');
      if (
        crateEvents.length >= 2 &&
        crateEvents.slice(1).some(
          (e) =>
            layer.ice[e.from] === 0 &&
            (layer.conv[e.from] as number) < 0 &&
            layer.refl[e.from] === 0 &&
            layer.spring[e.from] === 0 &&
            w.chasm[e.from] === 0
        )
      ) {
        mark('PUCKS');
      }
    }

    // State-based evidence for mechanics that constrain movement or interact via entities.
    if (before && w.has.LASERS && w.emitters.length > 0) {
      const lit = laserBeams(w, before).lit;
      if (
        hasHold &&
        DIRS.some((dir) => {
          const next = stepIdx(before.pos, dir);
          return next >= 0 && lit[next] === 1;
        })
      ) {
        mark('LASERS');
      }
      if (before.drone >= 0 || before.echo >= 0 || before.after >= 0 || before.crates.length > 0) {
        const litBare = laserBeams(w, { ...before, drone: -1, echo: -1, crates: [], after: -1 }).lit;
        if (before.drone >= 0 && litBare[before.drone] === 1) {
          mark('LASERS');
          mark('MIRROR_DRONE');
        }
        if (before.echo >= 0 && litBare[before.echo] === 1) {
          mark('LASERS');
          mark('ECHO');
        }
        if (before.after >= 0 && litBare[before.after] === 1) {
          mark('LASERS');
          mark('AFTERIMAGE');
        }
        if (before.crates.some((c) => litBare[c] === 1)) {
          mark('LASERS');
          mark('CRATES');
        }
      }
    }

    if (before && w.has.BLAST_DOORS && before.doorsOpen) {
      if (before.crates.some((c) => layer.door[c] === 1)) {
        mark('BLAST_DOORS');
        mark('CRATES');
      }
      if (before.drone >= 0 && layer.door[before.drone] === 1) {
        mark('BLAST_DOORS');
        mark('MIRROR_DRONE');
      }
      if (before.echo >= 0 && layer.door[before.echo] === 1) {
        mark('BLAST_DOORS');
        mark('ECHO');
      }
      if (before.after >= 0 && layer.door[before.after] === 1) {
        mark('BLAST_DOORS');
        mark('AFTERIMAGE');
      }
    }

    if (
      before &&
      w.has.FLOOD &&
      (isFloodedAt(w, turn, before.pos) ||
        DIRS.some((dir) => {
          const nxt = nb(before.pos, dir);
          return nxt >= 0 && isFloodedAt(w, turn, nxt);
        }))
    ) {
      mark('FLOOD');
    }

    if (before && w.has.TETHER_PYLON && w.tether >= 0 && tetherDist(w, before.pos, w.tether) === 2) {
      if (
        DIRS.some((dir) => {
          const nxt = nb(before.pos, dir);
          return nxt >= 0 && layer.wall[nxt] === 0 && tetherDist(w, nxt, w.tether) > 2;
        })
      ) {
        mark('TETHER_PYLON');
      }
    }

    if (before && w.has.PAYLOAD_MASS) {
      const tier = massTier(w, before.got);
      if (tier === 'light' && (conveyorCount >= 2 || gravityCount >= 2)) {
        mark('PAYLOAD_MASS');
      } else if (tier === 'heavy') {
        const posAfterMove = after?.pos ?? before.pos;
        const onConveyor =
          ((layer.conv[before.pos] as number) >= 0 ||
            stepEvents.some((e) => isCourierMoveEvent(e) && (layer.conv[e.to] as number) >= 0)) &&
          conveyorCount === 0;
        const gravityBlockedByMass =
          w.has.GRAVITY &&
          gravityCount === 0 &&
          (canGravityFall(w, layer, before, posAfterMove) || canGravityFall(w, layer, before, before.pos));
        const magnetBlockedByMass =
          w.has.MAGNETISM &&
          !hasMagnetEvent &&
          (inMagnetLOS(w, layer, before, posAfterMove) || inMagnetLOS(w, layer, before, before.pos));
        if (onConveyor || gravityBlockedByMass || magnetBlockedByMass) {
          mark('PAYLOAD_MASS');
        }
      } else if (tier === 'normal' && (before.got === 1 || before.got === 2)) {
        if (conveyorCount > 0 || gravityCount > 0 || hasMagnetEvent) {
          mark('PAYLOAD_MASS');
        }
      }
    }

    if (before && w.has.PURSUER && before.pursuer >= 0) {
      const { dr, dc } = delta(before.pos, before.pursuer, wrap);
      if (Math.max(Math.abs(dr), Math.abs(dc)) <= 2) mark('PURSUER');
    }

    if (before && w.has.AFTERIMAGE && before.after >= 0) {
      if (DIRS.some((dir) => nb(before.pos, dir) === before.after) || (w.has.DECAY && before.decay[before.after] === 1)) {
        mark('AFTERIMAGE');
      }
    }

    if (
      before &&
      w.has.DECAY &&
      ((before.decay[before.pos] as number) > 0 ||
        DIRS.some((dir) => {
          const nxt = nb(before.pos, dir);
          return nxt >= 0 && before.decay[nxt] === 0;
        }))
    ) {
      mark('DECAY');
    }

    if (
      before &&
      w.has.INFECTION &&
      DIRS.some((dir) => {
        const nxt = nb(before.pos, dir);
        return nxt >= 0 && before.blight[nxt] === 1;
      })
    ) {
      mark('INFECTION');
    }

    if (before && w.has.MIRROR_DRONE && before.drone >= 0) {
      if (DIRS.some((dir) => nb(before.pos, dir) === before.drone) || (w.has.DECAY && before.decay[before.drone] === 1)) {
        mark('MIRROR_DRONE');
      }
    }

    if (before && w.has.ECHO && before.echo >= 0) {
      if (DIRS.some((dir) => nb(before.pos, dir) === before.echo) || (w.has.DECAY && before.decay[before.echo] === 1)) {
        mark('ECHO');
      }
    }
  }

  return used;
}

/**
 * Planning mistakes are the main difficulty signal. A bounded rule-load bonus
 * is added only when the board already clears the zero-planning-trap threshold
 * (`base > 0`) and multiple mechanics are exercised on the verified solution.
 */
export function puzzleDifficultyScore(
  w: World,
  each: readonly (number | null)[],
  par: number,
  events: readonly (readonly StepEvent[])[] = [],
  states: readonly GameState[] = []
): number {
  const base = difficultyScore(each, par);
  if (base <= 0) return 0;
  const mutations = w.puzzle.mutations;
  if (mutations.length < 2) return base;
  const used = routeMutationEvidence(w, events, states);
  const ruleLoad = Math.min(used.size, 2);
  return base + ruleLoad;
}

/** Planning difficulty alone, independent of mutation count or rule load. */
export function planningDifficultyOf(w: World, start: GameState, par: number): number {
  return difficultyScore(naiveBest(w, start, par + 14).each, par);
}

/** The difficulty score of a board whose par is known. */
export function difficultyOf(
  w: World,
  start: GameState,
  par: number,
  events?: readonly (readonly StepEvent[])[],
  states?: readonly GameState[]
): number {
  const each = naiveBest(w, start, par + 14).each;
  if (events !== undefined) {
    return puzzleDifficultyScore(w, each, par, events, states ?? []);
  }
  const actions = w.puzzle.solution ? parseActions(w.puzzle.solution) : null;
  const trace = actions ? replay(w, actions) : null;
  return puzzleDifficultyScore(
    w,
    each,
    par,
    trace?.ok ? trace.events : [],
    trace?.ok ? trace.states : []
  );
}
