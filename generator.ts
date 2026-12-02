// Seeded daily board generator.
//
// The only randomness in MUTATOR lives here, and it is fully determined by the
// date and the day's mutations. Every candidate board is solved exhaustively;
// candidate boards are scored for range, difficulty, and mutation relevance.
// A deterministic playability fallback protects publication when quality search fails.

import { CELLS, DIRS, N, chebyshev, colOf, idx, manhattan, parseActions, ringOf, rowOf, stepIdx, toCoord, toIdx, wrapIdx } from './grid.ts';
import { addDays, EPOCH_DATE, weekdayOf } from './date.ts';
import { ALL_MUTATIONS, MUTATIONS } from './mutations.ts';
import { SeededRng } from './rng.ts';
import { dayPlan, mutationsFor, WARMUP_POOL, type DayPlan, type Tier } from './schedule.ts';
import { initialState, replay } from './sim.ts';
import { puzzleDifficultyScore, naiveBest, naivePath } from './difficulty.ts';
import { solve, type SolveResult } from './solver.ts';
import { RULES_VERSION } from './grid.ts';
import type { Action, Coord, Dir, DirTile, MutationId, Puzzle, TierId } from './types.ts';
import { compileWorld } from './world.ts';

export const GENERATOR_VERSION = 9;
// Keep the seeded board layout stream stable across engine-rule upgrades.
// The rules version invalidates stored puzzles; it need not reshuffle every date.
const BOARD_SEED_VERSION = 8;
const ABLATION_MAX_STATES = 160_000;
const FALLBACK_VERIFICATION_BUDGET = 500_000;

export type GenerationProgress = {
  phase: 'building' | 'solving' | 'checking' | 'verifying';
  attempt?: number;
  maxAttempts?: number;
};

type Builder = {
  rng: SeededRng;
  muts: Set<MutationId>;
  order: number[];
  occ: Uint8Array;
  wall: Uint8Array;
  ring: Uint8Array;
  gaps: number[];
  sideOf: (i: number) => number;
};

function claim(b: Builder, pred?: (i: number) => boolean, allowRing = false): number {
  for (const i of b.order) {
    if (b.occ[i] || b.wall[i]) continue;
    if (!allowRing && b.ring[i]) continue;
    if (pred && !pred(i)) continue;
    b.occ[i] = 1;
    return i;
  }
  return -1;
}

const DIR_LIST: readonly Dir[] = DIRS;

function distanceToEdge(i: number, edge: Dir): number {
  if (edge === 'U') return rowOf(i);
  if (edge === 'D') return N - 1 - rowOf(i);
  if (edge === 'L') return colOf(i);
  return N - 1 - colOf(i);
}

function blankPuzzle(dateKey: string, plan: DayPlan, mutations: MutationId[], pick: MutationId | null, seed: string): Puzzle {
  return {
    v: RULES_VERSION,
    generatorVersion: GENERATOR_VERSION,
    dateKey,
    number: plan.number,
    weekday: plan.weekday,
    tier: plan.tier.id,
    mutations,
    communityPick: pick,
    seed,
    grid: [],
    start: { r: 0, c: 0 },
    exit: { r: 0, c: 0 },
    cells: [
      { r: 0, c: 0 },
      { r: 0, c: 0 }
    ],
    orbits: [],
    cracked: [],
    conveyors: [],
    portals: [],
    gates: [],
    doors: [],
    plates: [],
    ice: [],
    magnets: [],
    turntables: [],
    tether: null,
    blight: [],
    blightOrder: ['U', 'R', 'D', 'L'],
    reflectors: [],
    oneWays: [],
    vents: [],
    phaseTiles: [],
    pursuerStart: null,
    crates: [],
    springs: [],
    paintPads: [],
    paintGates: [],
    keys: [],
    locks: [],
    mud: [],
    droneStart: null,
    echoStart: null,
    beam: null,
    flood: null,
    par: 0
  };
}

export function buildBoard(
  dateKey: string,
  plan: DayPlan,
  mutations: MutationId[],
  pick: MutationId | null,
  seed: string,
  attempt: number
): Puzzle | null {
  const rng = new SeededRng(`${seed}:attempt:${attempt}`);
  const muts = new Set(mutations);
  const has = (m: MutationId): boolean => muts.has(m);
  const tier: Tier = plan.tier;
  const p = blankPuzzle(dateKey, plan, mutations, pick, seed);
  p.blightOrder = rng.shuffle(DIR_LIST);

  const b: Builder = {
    rng,
    muts,
    order: rng.shuffle(Array.from({ length: CELLS }, (_, i) => i)),
    occ: new Uint8Array(CELLS),
    wall: new Uint8Array(CELLS),
    ring: new Uint8Array(CELLS),
    gaps: [],
    sideOf: () => 0
  };
  const setWall = (i: number): void => {
    b.wall[i] = 1;
    b.occ[i] = 1;
  };

  // 1. Tether pylon near the middle.
  let tether = -1;
  if (has('TETHER_PYLON')) {
    tether = claim(b, (i) => rowOf(i) >= 2 && rowOf(i) <= 4 && colOf(i) >= 2 && colOf(i) <= 4);
    if (tether < 0) return null;
    setWall(tether);
    p.tether = toCoord(tether);
  }
  const inZone = (i: number): boolean => tether < 0 || chebyshev(i, tether) <= 2;

  // 2. Turntable hubs with non-overlapping rings.
  const hubs: number[] = [];
  if (has('TURNTABLES')) {
    for (let k = 0; k < 2; k++) {
      const hub = claim(
        b,
        (i) =>
          rowOf(i) >= 1 &&
          rowOf(i) <= N - 2 &&
          colOf(i) >= 1 &&
          colOf(i) <= N - 2 &&
          hubs.every((h) => manhattan(h, i) >= 3) &&
          ringOf(i).every((r) => !b.occ[r] && !b.ring[r])
      );
      if (hub < 0) break;
      setWall(hub);
      hubs.push(hub);
      for (const r of ringOf(hub)) b.ring[r] = 1;
    }
    if (hubs.length === 0) return null;
    p.turntables = hubs.map(toCoord);
  }

  // 3. Layout style. A divider wall with gaps gives gates, doors and
  //    shortcuts something to guard.
  const gatewayMuts: MutationId[] = ['PHASE_GATES', 'BLAST_DOORS', 'ONE_WAY_GATES', 'PHASE_LAYERS', 'PHASE_SHIFT', 'PORTALS', 'PAINT', 'KEYS', 'SPRINGS', 'VENTILATION', 'SHUTTLES', 'MUD'];
  const wantsDivider = mutations.some((m) => gatewayMuts.includes(m));
  // Keys and paint only matter if every way across is guarded, so they nearly always get a divider.
  const sealable = has('KEYS') || has('PAINT') || has('SHUTTLES');
  const canDivide = tether < 0 && hubs.length === 0;
  const phaseGateChoke = has('PHASE_GATES') && canDivide;
  const shuttleDivider = has('SHUTTLES') && canDivide;
  const style = phaseGateChoke || shuttleDivider ? 'divider' : wantsDivider && rng.next() < (sealable ? 0.92 : 0.7) ? 'divider' : rng.next() < 0.35 ? 'pillars' : 'scatter';
  if (style === 'divider' && tether < 0 && hubs.length === 0) {
    const axis = rng.next() < 0.5 ? 'row' : 'col';
    const line = rng.int(2, 5);
    // A shuttle usually is the only way across.
    const gapCount = has('SHUTTLES')
      ? 0
      : phaseGateChoke
        ? 1
        : has('PHASE_SHIFT') && mutations.length === 1
          ? 0
          : has('ONE_WAY_GATES')
            ? rng.int(2, 4)
            : rng.int(1, 3);
    const along = rng.shuffle([0, 1, 2, 3, 4, 5, 6]);
    const gapSet = new Set(along.slice(0, gapCount));
    for (let k = 0; k < N; k++) {
      const i = axis === 'row' ? idx(line, k) : idx(k, line);
      if (gapSet.has(k)) {
        b.gaps.push(i);
      } else {
        setWall(i);
      }
    }
    b.sideOf = (i: number): number => {
      const v = axis === 'row' ? rowOf(i) : colOf(i);
      return v < line ? -1 : v > line ? 1 : 0;
    };
    if (has('SHUTTLES')) {
      // Part of the divider becomes a chasm with a shuttle running along it.
      const len = rng.int(3, 5);
      const runs: number[] = [];
      for (let k0 = 0; k0 + len <= N; k0++) {
        let ok = true;
        for (let k = k0; k < k0 + len; k++) if (gapSet.has(k)) ok = false;
        if (ok) runs.push(k0);
      }
      if (runs.length > 0) {
        const k0 = rng.pick(runs);
        const track: Coord[] = [];
        for (let k = k0; k < k0 + len; k++) {
          const i = axis === 'row' ? idx(line, k) : idx(k, line);
          b.wall[i] = 0;
          track.push(toCoord(i));
        }
        p.shuttles = [rng.next() < 0.5 ? track : track.reverse()];
      }
    }
  } else if (style === 'pillars') {
    for (const [r, c] of [
      [1, 1],
      [1, 5],
      [5, 1],
      [5, 5],
      [3, 3]
    ] as const) {
      const i = idx(r, c);
      if (!b.occ[i] && !b.ring[i] && rng.next() < 0.6) setWall(i);
    }
  }
  if (has('SHUTTLES') && !p.shuttles) {
    // No divider: a short chasm across open floor instead.
    const axis = rng.next() < 0.5 ? 'row' : 'col';
    const line = rng.int(1, N - 1);
    const len = 3;
    const k0 = rng.int(1, N - len);
    const track: Coord[] = [];
    for (let k = k0; k < k0 + len; k++) {
      const i = axis === 'row' ? idx(line, k) : idx(k, line);
      if (b.occ[i] || b.ring[i]) return null;
      b.occ[i] = 1;
      track.push(toCoord(i));
    }
    p.shuttles = [track];
  }
  const notGap = (i: number): boolean => !b.gaps.includes(i);

  // 4. Objectives.
  const start = claim(b, (i) => inZone(i) && notGap(i));
  if (start < 0) return null;
  const startSide = b.sideOf(start);
  // Wednesday's Tricky tier starts separating objectives more aggressively.
  // Tether compresses the usable area, but still allows a four-step spread.
  const hasOrbitRoom = (origin: number): boolean => {
    if (!has('ORBITAL_CELLS')) return true;
    for (const [dr, dc] of [[-1, -1], [-1, 0], [0, -1], [0, 0]] as const) {
      const top = rowOf(origin) + dr;
      const left = colOf(origin) + dc;
      if (top < 0 || left < 0 || top + 1 >= N || left + 1 >= N) continue;
      const loop = [idx(top, left), idx(top, left + 1), idx(top + 1, left + 1), idx(top + 1, left)];
      const extras = loop.filter((j) => j !== origin);
      if (extras.every((j) => !b.occ[j] && !b.wall[j] && !b.ring[j] && !b.gaps.includes(j) && inZone(j))) return true;
    }
    return false;
  };
  const baseSpread = tier.par[0] >= 12 ? 5 : tier.par[0] >= 9 ? 4 : 3;
  const spread = tether >= 0 ? (has('ORBITAL_CELLS') ? Math.min(3, baseSpread) : Math.min(4, baseSpread)) : baseSpread;
  const cellA = claim(b, (i) => inZone(i) && notGap(i) && manhattan(i, start) >= spread && hasOrbitRoom(i));
  if (cellA < 0) return null;
  const cellB = claim(b, (i) => inZone(i) && notGap(i) && manhattan(i, start) >= 3 && manhattan(i, cellA) >= spread && hasOrbitRoom(i));
  if (cellB < 0) return null;
  const exit = claim(
    b,
    (i) =>
      inZone(i) &&
      notGap(i) &&
      manhattan(i, start) >= spread + 1 &&
      manhattan(i, cellA) >= 2 &&
      manhattan(i, cellB) >= 2 &&
      (startSide === 0 || b.sideOf(i) !== startSide)
  );
  if (exit < 0) return null;
  p.start = toCoord(start);
  p.exit = toCoord(exit);
  p.cells = [toCoord(cellA), toCoord(cellB)];
  let floodEdge: Dir | null = null;
  if (has('FLOOD')) {
    const objSafe = DIR_LIST.filter((edge) =>
      [start, exit, cellA, cellB, ...(tether >= 0 ? [tether] : []), ...hubs].every((i) => distanceToEdge(i, edge) >= 2)
    );
    if (objSafe.length === 0) return null;
    const nearObj = objSafe.filter((edge) => [cellA, cellB, start, exit].some((i) => distanceToEdge(i, edge) <= 2));
    floodEdge = rng.pick(nearObj.length > 0 ? nearObj : objSafe);
  }
  const floodSafe = (i: number): boolean => floodEdge === null || distanceToEdge(i, floodEdge) >= 2;
  if (has('HATCHES')) {
    // One or two more hatches, away from the first and from where you start.
    const extra = rng.int(1, 3);
    const spots = [exit];
    for (let k = 0; k < extra; k++) {
      let h = claim(b, (i) => inZone(i) && notGap(i) && floodSafe(i) && manhattan(i, start) >= 3 && spots.every((x) => manhattan(x, i) >= 3));
      if (h < 0) h = claim(b, (i) => inZone(i) && notGap(i) && manhattan(i, start) >= 3 && spots.every((x) => manhattan(x, i) >= 3));
      if (h >= 0) spots.push(h);
    }
    if (spots.length < 2) return null;
    p.hatches = spots.slice(1).map(toCoord);
  }

  // 5. Orbits: a 2x2 loop that includes each cell.
  if (has('ORBITAL_CELLS')) {
    for (const origin of [cellA, cellB]) {
      let chosen: number[] | null = null;
      const offsets = rng.shuffle([
        [-1, -1],
        [-1, 0],
        [0, -1],
        [0, 0]
      ] as const);
      for (const requireFloodSafe of floodEdge !== null ? [true, false] : [false]) {
        for (const [dr, dc] of offsets) {
          const top = rowOf(origin) + dr;
          const left = colOf(origin) + dc;
          if (top < 0 || left < 0 || top + 1 >= N || left + 1 >= N) continue;
          const loop = [idx(top, left), idx(top, left + 1), idx(top + 1, left + 1), idx(top + 1, left)];
          const extras = loop.filter((i) => i !== origin);
          if (extras.some((i) => b.occ[i] || b.wall[i] || b.ring[i] || b.gaps.includes(i) || !inZone(i))) continue;
          if (requireFloodSafe && extras.some((i) => !floodSafe(i))) continue;
          const at = loop.indexOf(origin);
          chosen = loop.slice(at).concat(loop.slice(0, at));
          for (const e of extras) b.occ[e] = 1;
          break;
        }
        if (chosen) break;
      }
      if (!chosen) return null;
      p.orbits.push(chosen.map(toCoord));
    }
  }

  // 6. Mirror drone / echo start opposite the courier where possible.
  const mirrorOf = (i: number): number => idx(N - 1 - rowOf(i), N - 1 - colOf(i));
  if (has('MIRROR_DRONE')) {
    const m = mirrorOf(start);
    let d = -1;
    if (!b.occ[m] && !b.wall[m] && !b.ring[m]) {
      d = m;
      b.occ[m] = 1;
    } else d = claim(b, (i) => i !== exit && manhattan(i, start) >= 3);
    if (d < 0) return null;
    p.droneStart = toCoord(d);
  }
  if (has('ECHO')) {
    let e = claim(b, (i) => i !== exit && manhattan(i, start) >= 3 && manhattan(i, start) <= 6);
    if (e < 0) e = claim(b);
    if (e < 0) return null;
    p.echoStart = toCoord(e);
  }
  if (has('PURSUER')) {
    const hunter = claim(b, (i) => i !== exit && manhattan(i, start) >= 3 && manhattan(i, exit) >= 2);
    if (hunter < 0) return null;
    p.pursuerStart = toCoord(hunter);
  }

  // 7. Portals.
  if (has('PORTALS')) {
    const pads: number[] = [];
    for (let label = 0; label < 4; label++) {
      const pad = claim(b, (i) => notGap(i) && pads.every((q) => manhattan(q, i) >= 2));
      if (pad < 0) return null;
      pads.push(pad);
      p.portals.push({ ...toCoord(pad), label: label as 0 | 1 | 2 | 3 });
    }
  }

  // 8. Features that guard gateways: prefer the divider gaps.
  const claimGateway = (): number => {
    for (const g of b.gaps) {
      if (!b.occ[g]) {
        b.occ[g] = 1;
        return g;
      }
    }
    return claim(b, undefined, true);
  };

  if (has('PHASE_GATES')) {
    const n = rng.int(3, 5);
    for (let k = 0; k < n; k++) {
      const g = k < 2 ? claimGateway() : claim(b, undefined, true);
      if (g >= 0) p.gates.push({ ...toCoord(g), polarity: (k % 2) as 0 | 1 });
    }
  }
  if (has('BLAST_DOORS')) {
    const doors = rng.int(2, 4);
    for (let k = 0; k < doors; k++) {
      const d = k === 0 ? claimGateway() : claim(b, undefined, true);
      if (d >= 0) p.doors.push(toCoord(d));
    }
    for (let k = 0; k < 2; k++) {
      const side = k === 0 ? startSide : -startSide;
      let plate = claim(b, (i) => floodSafe(i) && (side === 0 || b.sideOf(i) === side), true);
      if (plate < 0) plate = claim(b, (i) => side === 0 || b.sideOf(i) === side, true);
      if (plate < 0) plate = claim(b, floodSafe, true);
      if (plate < 0) plate = claim(b, undefined, true);
      if (plate >= 0) p.plates.push(toCoord(plate));
    }
    if (p.doors.length === 0 || p.plates.length === 0) return null;
  }
  if (has('ONE_WAY_GATES')) {
    const n = rng.int(2, 4);
    const sortedGaps = [...b.gaps].sort(
      (a, c) => (manhattan(a, start) + manhattan(a, exit)) - (manhattan(c, start) + manhattan(c, exit))
    );
    let guardedGaps = 0;
    for (let k = 0; k < n; k++) {
      const gapPick = k === 0 ? sortedGaps.find((g) => !b.occ[g]) : undefined;
      const g = gapPick !== undefined ? ((b.occ[gapPick] = 1), gapPick) : k === 0 ? claimGateway() : claim(b, undefined, true);
      if (g < 0) continue;
      const dirs = DIR_LIST.filter((d) => stepIdx(g, d) >= 0);
      let dir = rng.pick(dirs);
      if (b.gaps.includes(g) && startSide !== 0 && guardedGaps + 1 < b.gaps.length) {
        const againstStart = dirs.find((d) => {
          const j = stepIdx(g, d);
          return j >= 0 && b.sideOf(j) === startSide;
        });
        if (againstStart) {
          dir = againstStart;
          guardedGaps++;
        }
      }
      p.oneWays.push({ ...toCoord(g), dir });
    }
  }
  // Wall in a target (the exit or a cell) except for one entrance, and return
  // the entrance, or -1 if the target's surroundings are already in use.
  const pocket = (target: number): number => {
    if (target < 0) return -1;
    const neighbour = (d: Dir): number => has('WRAPAROUND') ? wrapIdx(target, d) : stepIdx(target, d);
    const open = DIR_LIST.map(neighbour).filter((j) => j >= 0 && !b.wall[j]);
    if (open.length < 2 || open.some((j) => b.occ[j] || b.ring[j] || b.gaps.includes(j))) return -1;
    const safeOpen = open.filter(floodSafe);
    if (has('FLOOD') && safeOpen.length === 0) return -1;
    const entrance = rng.pick(safeOpen.length > 0 ? safeOpen : open);
    for (const j of open) if (j !== entrance) setWall(j);
    b.occ[entrance] = 1;
    return entrance;
  };
  // Claim a tile far from the given ones (picked at random among the farthest few).
  const claimFar = (pred: (i: number) => boolean, from: number[]): number => {
    const options = b.order.filter((i) => !b.occ[i] && !b.wall[i] && !b.ring[i] && pred(i));
    if (options.length === 0) return -1;
    const far = (i: number): number => Math.min(...from.map((f) => manhattan(f, i)));
    const top = Math.max(...options.map(far));
    const pickFrom = options.filter((i) => far(i) >= top - 1);
    const i = rng.pick(pickFrom);
    b.occ[i] = 1;
    return i;
  };
  const farSide = (i: number): boolean => startSide === 0 || b.sideOf(i) === -startSide;
  const nearSide = (i: number): boolean => startSide === 0 || b.sideOf(i) === startSide;
  // Pockets are a modest detour on other early-week boards. Mondays always
  // receive one deliberate objective detour because they have only one rule.
  const pocketOdds = tier.id === 'tricky' && !has('WRAPAROUND') ? 1 : tier.id === 'warmup' ? 0.3 : tier.id === 'standard' ? 0.35 : 0.8;
  // The pocket goes round the exit, or round a cell on the far side.
  const pocketTarget = (): number => (rng.next() < 0.5 ? exit : [cellA, cellB].find((c) => farSide(c)) ?? exit);
  // A deliberate dead-end objective is part of the Tricky-tier experience,
  // not merely a chance side effect of Paint or Keys. It forces a route out
  // and back through a single entrance instead of making the board look busy.
  const wantsObjectiveDetour = tier.id === 'warmup' || rng.next() < pocketOdds;

  if (wantsObjectiveDetour && !has('PAINT') && !has('KEYS')) {
    const targets = rng.shuffle([...new Set([pocketTarget(), exit, cellA, cellB])]);
    let pocketed = false;
    for (const target of targets) {
      if (pocket(target) >= 0) {
        pocketed = true;
        break;
      }
    }
    if (!pocketed) return null;
  }

  // Every free gap in the divider
  // has to be earned. Gaps are shared out when both mutations are active.
  const freeGaps = b.gaps.filter((g) => !b.occ[g]);
  const paintGaps = has('PAINT') ? (has('KEYS') ? freeGaps.filter((_, k) => k % 2 === 0) : freeGaps) : [];
  const lockGaps = has('KEYS') ? (has('PAINT') ? freeGaps.filter((_, k) => k % 2 === 1) : freeGaps) : [];
  if (has('PAINT')) {
    const first = rng.int(0, 2) as 0 | 1;
    const gates: { at: number; color: 0 | 1 }[] = paintGaps.map((g, k) => {
      b.occ[g] = 1;
      return { at: g, color: ((first + k) % 2) as 0 | 1 };
    });
    // A pocket in the other colour makes you repaint on the far side.
    const entrance = rng.next() < pocketOdds || gates.length === 0 ? pocket(pocketTarget()) : -1;
    if (entrance >= 0) gates.push({ at: entrance, color: (1 - first) as 0 | 1 });
    if (gates.length === 0) {
      const g = claim(b, undefined, true);
      if (g >= 0) gates.push({ at: g, color: first });
    }
    for (const g of gates) (p.paintGates ??= []).push({ ...toCoord(g.at), color: g.color });
    // The divider's colour is fetched on your own side, the pocket's colour on
    // the far side, each away from the barrier it opens.
    const dividerColors = new Set(gates.filter((g) => g.at !== entrance).map((g) => g.color));
    for (const color of [0, 1] as const) {
      const opens = gates.filter((g) => g.color === color).map((g) => g.at);
      if (opens.length === 0) continue;
      const side = dividerColors.has(color) ? nearSide : farSide;
      let pad = claimFar((i) => side(i) && manhattan(i, start) >= 2, [...opens, start]);
      if (pad < 0) pad = claim(b, (i) => manhattan(i, start) >= 2, true);
      if (pad >= 0) (p.paintPads ??= []).push({ ...toCoord(pad), color });
    }
    if ((p.paintGates ?? []).length === 0 || (p.paintPads ?? []).length === 0) return null;
  }
  if (has('KEYS')) {
    const locks = lockGaps.filter(floodSafe).map((g) => ((b.occ[g] = 1), g));
    const entrance = rng.next() < pocketOdds || locks.length === 0 ? pocket(pocketTarget()) : -1;
    if (entrance >= 0) locks.push(entrance);
    if (locks.length === 0) {
      let extra = claim(b, floodSafe);
      if (extra < 0) extra = claim(b);
      if (extra >= 0) locks.push(extra);
    }
    // One key for each lock you must get through: one on your side for the
    // divider, one anywhere for the pocket. Spares make it a choice.
    const needed = (lockGaps.length > 0 ? 1 : 0) + (entrance >= 0 ? 1 : 0) || 1;
    const keyCount = Math.min(locks.length, needed + (rng.next() < 0.3 ? 1 : 0));
    for (let k = 0; k < keyCount; k++) {
      const side = k === 0 ? nearSide : (): boolean => true;
      let key = claimFar((i) => floodSafe(i) && side(i) && manhattan(i, start) >= 2, [...locks, start]);
      if (key < 0) key = claimFar((i) => side(i) && manhattan(i, start) >= 2, [...locks, start]);
      if (key < 0) key = claim(b, (i) => floodSafe(i) && manhattan(i, start) >= 2);
      if (key < 0) key = claim(b, (i) => manhattan(i, start) >= 2);
      if (key >= 0) (p.keys ??= []).push(toCoord(key));
    }
    for (const l of locks) (p.locks ??= []).push(toCoord(l));
    if ((p.locks ?? []).length === 0 || (p.keys ?? []).length === 0) return null;
  }
  if (has('PHASE_LAYERS')) {
    const n = rng.int(4, 7);
    for (let k = 0; k < n; k++) {
      const t = k < 2 ? claimGateway() : claim(b, undefined, true);
      if (t >= 0) p.phaseTiles.push({ ...toCoord(t), layer: (k % 2) as 0 | 1 });
    }
  }

  // 9. Other tile features.
  if (has('CONVEYOR')) {
    // One chain of 2-3 belts plus a few singles.
    const chainLen = rng.int(2, 4);
    const head = claim(b, undefined, true);
    if (head >= 0) {
      const dir = rng.pick(DIR_LIST);
      let cur = head;
      p.conveyors.push({ ...toCoord(cur), dir });
      for (let k = 1; k < chainLen; k++) {
        const nxt = stepIdx(cur, dir);
        if (nxt < 0 || b.occ[nxt] || b.wall[nxt] || stepIdx(nxt, dir) < 0) break;
        b.occ[nxt] = 1;
        p.conveyors.push({ ...toCoord(nxt), dir });
        cur = nxt;
      }
      if (stepIdx(cur, dir) < 0) p.conveyors.pop();
    }
    const singles = rng.int(2, 4);
    const objectives = [start, cellA, cellB, exit];
    for (let k = 0; k < singles; k++) {
      let c = k === 0
        ? claim(b, (i) => objectives.some((obj) => manhattan(i, obj) <= 2), true)
        : -1;
      if (c < 0) c = claim(b, undefined, true);
      if (c < 0) break;
      const dirs = DIR_LIST.filter((d) => {
        const n2 = stepIdx(c, d);
        return n2 >= 0 && !p.conveyors.some((cv) => idx(cv.r, cv.c) === n2 && stepIdx(n2, cv.dir) === c);
      });
      if (dirs.length) {
        let dir = rng.pick(dirs);
        if (k === 0) {
          const nearest = objectives.reduce((bestObj, obj) =>
            manhattan(c, obj) < manhattan(c, bestObj) ? obj : bestObj
          );
          const away = dirs.filter((d) => {
            const n2 = stepIdx(c, d);
            return n2 >= 0 && manhattan(n2, nearest) > manhattan(c, nearest);
          });
          if (away.length > 0) dir = rng.pick(away);
        }
        p.conveyors.push({ ...toCoord(c), dir });
      }
    }
  }
  if (has('CRYO_SLICK')) {
    // Two patches of ice grown from seeds, preferring forced detours/stops.
    const target = rng.int(5, 9);
    const detourSeed =
      b.gaps.length > 0 || p.oneWays.length > 0
        ? claim(
            b,
            (i) =>
              b.gaps.some((g) => !p.oneWays.some((o) => toIdx(o) === g) && manhattan(g, i) <= 2) ||
              p.oneWays.some((o) => manhattan(toIdx(o), i) <= 2),
            true
          )
        : -1;
    const s1 = detourSeed >= 0 ? detourSeed : claim(b, undefined, true);
    const s2 = claim(b, undefined, true);
    const seeds = [s1, s2].filter((s) => s >= 0);
    const ice: number[] = [...seeds];
    let guard = 0;
    while (ice.length < target && guard++ < 60) {
      const from = rng.pick(ice);
      const nxt = stepIdx(from, rng.pick(DIR_LIST));
      if (nxt < 0 || b.occ[nxt] || b.wall[nxt]) continue;
      b.occ[nxt] = 1;
      ice.push(nxt);
    }
    p.ice = ice.map(toCoord);
  }
  if (has('MAGNETISM')) {
    for (let k = 0; k < 2; k++) {
      let m = claim(b, (i) => floodSafe(i) && rowOf(i) >= 1 && rowOf(i) <= N - 2 && colOf(i) >= 1 && colOf(i) <= N - 2);
      if (m < 0) m = claim(b, (i) => rowOf(i) >= 1 && rowOf(i) <= N - 2 && colOf(i) >= 1 && colOf(i) <= N - 2);
      if (m >= 0) {
        setWall(m);
        p.magnets.push(toCoord(m));
      }
    }
    if (p.magnets.length === 0) return null;
  }
  if (has('INFECTION')) {
    const n = has('DECAY') ? 1 : rng.int(1, 3);
    for (let k = 0; k < n; k++) {
      let s = k === 0
        ? claim(
            b,
            (i) =>
              manhattan(i, start) >= 3 &&
              manhattan(i, exit) >= 2 &&
              ((rowOf(i) >= 2 && rowOf(i) <= 4 && colOf(i) >= 2 && colOf(i) <= 4) ||
                b.gaps.some((g) => manhattan(g, i) <= 2))
          )
        : -1;
      if (s < 0) s = claim(b, (i) => manhattan(i, start) >= 3 && manhattan(i, exit) >= 2);
      if (s >= 0) p.blight.push(toCoord(s));
    }
    if (p.blight.length === 0) return null;
  }
  if (has('REFLECTORS')) {
    const n = rng.int(2, 4);
    for (let k = 0; k < n; k++) {
      const t = claim(b, undefined, true);
      if (t >= 0) p.reflectors.push({ ...toCoord(t), rot: rng.next() < 0.5 ? 1 : -1 });
    }
  }
  if (has('VENTILATION')) {
    // A vent in a doorway blowing back toward your side, so you have to cross on an even move.
    const door = b.gaps.find((g) => !b.occ[g]);
    if (door !== undefined && startSide !== 0) {
      const back = DIR_LIST.find((d) => {
        const j = stepIdx(door, d);
        return j >= 0 && b.sideOf(j) === startSide;
      });
      if (back) {
        b.occ[door] = 1;
        p.vents.push({ ...toCoord(door), dir: back });
      }
    }
    // A short wind tunnel: two or three vents in a row, all blowing the same way.
    const head = claim(b, undefined, true);
    if (head >= 0) {
      const dir = rng.pick(DIR_LIST.filter((d) => stepIdx(head, d) >= 0));
      p.vents.push({ ...toCoord(head), dir });
      let cur = head;
      for (let k = rng.int(1, 3); k > 0; k--) {
        const nx = stepIdx(cur, dir);
        if (nx < 0 || b.occ[nx] || b.wall[nx] || b.ring[nx] || stepIdx(nx, dir) < 0) break;
        b.occ[nx] = 1;
        p.vents.push({ ...toCoord(nx), dir });
        cur = nx;
      }
    }
    for (let k = rng.int(1, 3); k > 0; k--) {
      const t = claim(b, undefined, true);
      if (t < 0) continue;
      const dirs = DIR_LIST.filter((d) => stepIdx(t, d) >= 0);
      p.vents.push({ ...toCoord(t), dir: rng.pick(dirs) });
    }
  }
  if (has('SPRINGS')) {
    const n = rng.int(2, 4);
    for (let k = 0; k < n; k++) {
      let t = claim(
        b,
        (i) =>
          DIR_LIST.some((d) => {
            const mid = stepIdx(i, d);
            const land = mid >= 0 ? stepIdx(mid, d) : -1;
            return mid >= 0 && b.wall[mid] && land >= 0 && !b.wall[land] && !b.occ[land];
          }),
        true
      );
      if (t < 0) t = claim(b, undefined, true);
      if (t >= 0) (p.springs ??= []).push(toCoord(t));
    }
  }
  if (has('MUD')) {
    const n = rng.int(3, 6);
    for (let k = 0; k < n; k++) {
      let t = k === 0 && b.gaps.some((g) => !b.occ[g]) ? claimGateway() : -1;
      if (t < 0 && k === 0) {
        t = claim(b, (i) => manhattan(i, start) >= 1 && rowOf(i) >= 2 && rowOf(i) <= 4 && colOf(i) >= 2 && colOf(i) <= 4, true);
      }
      if (t < 0) t = claim(b, (i) => manhattan(i, start) >= 1, true);
      if (t >= 0) (p.mud ??= []).push(toCoord(t));
    }
  }
  if (has('CRATES') || has('PUCKS')) {
    const n = rng.int(2, 4);
    // With keys about, line a block up with a key so it can be shoved onto it.
    if (has('KEYS') && (p.keys ?? []).length > 0 && rng.next() < 0.7) {
      const key = toIdx(rng.pick(p.keys ?? []));
      const t = claim(
        b,
        (i) =>
          (rowOf(i) === rowOf(key) || colOf(i) === colOf(key)) &&
          manhattan(i, key) >= 2 &&
          manhattan(i, key) <= 4 &&
          rowOf(i) > 0 &&
          rowOf(i) < N - 1 &&
          colOf(i) > 0 &&
          colOf(i) < N - 1 &&
          manhattan(i, start) >= 2,
        true
      );
      if (t >= 0) (p.crates ??= []).push(toCoord(t));
    }
    for (let k = 0; k < n; k++) {
      const t = claim(b, (i) => rowOf(i) > 0 && rowOf(i) < N - 1 && colOf(i) > 0 && colOf(i) < N - 1 && manhattan(i, start) >= 2, true);
      if (t >= 0) (p.crates ??= []).push(toCoord(t));
    }
    if ((p.crates ?? []).length === 0) return null;
  }
  if (has('LASERS')) {
    // One or two emitters on the edge of the board, facing in.
    const n = rng.int(1, 3);
    const edge = (i: number): boolean => (rowOf(i) === 0 || rowOf(i) === N - 1 || colOf(i) === 0 || colOf(i) === N - 1) && manhattan(i, start) >= 2;
    // With blocks about, aim the beam alongside one so it can be pushed in.
    const blocks = (p.crates ?? []).map(toIdx);
    const besideBlock = (i: number): boolean =>
      blocks.some((c) =>
        rowOf(i) === 0 || rowOf(i) === N - 1 ? Math.abs(colOf(i) - colOf(c)) === 1 : Math.abs(rowOf(i) - rowOf(c)) === 1
      );
    for (let k = 0; k < n; k++) {
      let e = blocks.length > 0 && rng.next() < 0.75 ? claim(b, (i) => edge(i) && besideBlock(i)) : -1;
      if (e < 0) e = claim(b, edge);
      if (e < 0) continue;
      const inward: Dir = rowOf(e) === 0 ? 'D' : rowOf(e) === N - 1 ? 'U' : colOf(e) === 0 ? 'R' : 'L';
      setWall(e);
      (p.lasers ??= []).push({ ...toCoord(e), dir: inward });
    }
    if ((p.lasers ?? []).length === 0) return null;
  }
  if (has('LOW_CHARGE')) {
    // A few chargers spread over the board, none right next to the start.
    const n = rng.int(1, 4);
    const placed: number[] = [start];
    for (let k = 0; k < n; k++) {
      let c = claim(b, (i) => notGap(i) && floodSafe(i) && placed.every((x) => manhattan(x, i) >= 3));
      if (c < 0) c = claim(b, (i) => notGap(i) && placed.every((x) => manhattan(x, i) >= 3));
      if (c >= 0) placed.push(c);
    }
    if (placed.length < 2) return null;
    p.chargers = placed.slice(1).map(toCoord);
    p.charge = rng.int(4, 8);
  }
  if (has('PULSE_BEAM')) {
    const axis = rng.next() < 0.5 ? 'row' : 'col';
    const sv = axis === 'row' ? rowOf(start) : colOf(start);
    const ev = axis === 'row' ? rowOf(exit) : colOf(exit);
    const edges = [0, N - 1].filter((n) => n !== sv && n !== ev);
    const s = edges.length ? rng.pick(edges) : sv < 3 ? N - 1 : 0;
    p.beam = { axis, start: s, step: s === 0 ? 1 : -1 };
  }
  if (has('FLOOD')) {
    const protectedTiles = [
      start,
      exit,
      cellA,
      cellB,
      ...(p.hatches ?? []).map(toIdx),
      ...(p.keys ?? []).map(toIdx),
      ...(p.locks ?? []).map(toIdx),
      ...(p.plates ?? []).map(toIdx),
      ...(p.chargers ?? []).map(toIdx),
      ...(tether >= 0 ? [tether] : []),
      ...p.orbits.flat().map(toIdx),
      ...hubs,
      ...p.magnets.map(toIdx)
    ];
    const safe = DIR_LIST.filter((edge) => protectedTiles.every((i) => distanceToEdge(i, edge) >= 2));
    if (safe.length === 0) return null;
    const nearObjective = safe.filter((edge) => [cellA, cellB, start, exit].some((i) => distanceToEdge(i, edge) <= 2));
    p.flood = {
      edge: floodEdge !== null && safe.includes(floodEdge) ? floodEdge : rng.pick(nearObjective.length > 0 ? nearObjective : safe)
    };
  }
  if (has('MAGNETIC_CELLS')) {
    // Give Cell A a braced approach: an open tile backed by a wall.
    for (const d of rng.shuffle(DIR_LIST)) {
      const adj = stepIdx(cellA, d);
      const back = stepIdx(adj, d);
      if (adj < 0 || back < 0 || b.occ[adj] || b.occ[back] || b.ring[adj] || b.ring[back]) continue;
      b.occ[adj] = 1;
      setWall(back);
      break;
    }
  }

  // Turntable rings should carry at least one wall so a spin changes routes.
  for (const hub of hubs) {
    const free = rng.shuffle(ringOf(hub)).find((r) => !b.occ[r] && !b.wall[r]);
    if (free !== undefined) setWall(free);
  }

  // Crates can carry a key one tile farther than the courier can walk in the
  // same number of moves. Build a short, clear push line on the start side of
  // the lock divider so both mutations participate in the optimal solution.
  const crates = p.crates ?? [];
  const keys = p.keys ?? [];
  if (has('CRATES') && has('KEYS') && crates.length > 0 && keys.length > 0) {
    const oldCrate = toIdx(crates[0] as Coord);
    const oldKey = toIdx(keys[0] as Coord);
    b.occ[oldCrate] = 0;
    b.occ[oldKey] = 0;

    let chosen: { crate: number; key: number; path: number[] } | null = null;
    for (const d of rng.shuffle(DIR_LIST)) {
      for (const distance of [3, 4]) {
        const path: number[] = [];
        let cur = start;
        let clear = true;
        for (let n = 0; n < distance; n++) {
          cur = stepIdx(cur, d);
          if (
            cur < 0 ||
            b.wall[cur] ||
            b.occ[cur] ||
            b.ring[cur] ||
            b.gaps.includes(cur) ||
            (startSide !== 0 && b.sideOf(cur) !== startSide)
          ) {
            clear = false;
            break;
          }
          path.push(cur);
        }
        if (clear && path.length === distance) {
          chosen = {
            crate: path[distance - 2] as number,
            key: path[distance - 1] as number,
            path
          };
          break;
        }
      }
      if (chosen) break;
    }

    if (!chosen) {
      b.occ[oldCrate] = 1;
      b.occ[oldKey] = 1;
      return null;
    }
    crates[0] = toCoord(chosen.crate);
    keys[0] = toCoord(chosen.key);
    p.crates = crates;
    p.keys = keys;
    // Reserve the approach as well as both objects from later wall placement.
    for (const i of chosen.path) b.occ[i] = 1;
  }

  // 10. Extra walls, fewer when the mutations already block a lot.
  const blockers = mutations.filter((m) =>
    ['KEYS', 'PAINT', 'MUD', 'CRATES', 'DECAY', 'INFECTION', 'PHASE_GATES', 'BLAST_DOORS', 'TURNTABLES', 'MAGNETISM', 'TETHER_PYLON', 'AFTERIMAGE', 'ECHO', 'ONE_WAY_GATES', 'PULSE_BEAM', 'FLOOD', 'PHASE_LAYERS', 'PURSUER'].includes(m)
  ).length;
  const [wMin, wMax] = tier.walls;
  const extra = Math.max(0, rng.int(wMin, wMax + 1) - blockers - (style === 'divider' ? 3 : 0));
  for (let k = 0; k < extra; k++) {
    const w = claim(b, undefined, true);
    if (w < 0) break;
    setWall(w);
  }

  const grid: string[] = [];
  for (let r = 0; r < N; r++) {
    let row = '';
    for (let c = 0; c < N; c++) row += b.wall[idx(r, c)] ? '#' : '.';
    grid.push(row);
  }
  p.grid = grid;
  return p;
}

/** A copy of the puzzle with one mutation (and its tiles) removed. */
export function ablate(p: Puzzle, m: MutationId): Puzzle {
  const q: Puzzle = { ...p, mutations: p.mutations.filter((x) => x !== m) };
  // Walls that only existed for the mutation (magnets, hubs, pylon) become floor.
  const clear: Coord[] = [];
  if (m === 'MAGNETISM') clear.push(...p.magnets);
  if (m === 'TURNTABLES') clear.push(...p.turntables);
  if (m === 'TETHER_PYLON' && p.tether) clear.push(p.tether);
  if (m === 'LASERS' && p.lasers) clear.push(...p.lasers);
  if (clear.length) {
    q.grid = p.grid.map((row, r) =>
      row
        .split('')
        .map((ch, c) => (clear.some((x) => x.r === r && x.c === c) ? '.' : ch))
        .join('')
    );
  }
  return q;
}


export type MutationImpact = {
  /** "unknown" means the solver hit its state budget; it is never a pass. */
  status: 'matters' | 'irrelevant' | 'unknown';
  /** Removing the mutation changes optimal Par or the optimal movement/state route. */
  evidence?: 'par' | 'route';
  /** Minimum par without the mutation, or null when no solution was found within the original par. */
  parWithout: number | null;
  explored: number;
};

/** Fingerprint only the courier's actions and position/cell progression so unused entities cannot fake relevance. */
function routeSignature(p: Puzzle, path: readonly Action[]): string {
  const trace = replay(compileWorld(p), path);
  if (!trace.ok || !trace.solved) return 'invalid';
  return [
    path.join(''),
    ...trace.states.map((s) => `${s.pos},${s.got}`)
  ].join('|');
}

/**
 * Compares the optimal route with and without one mutation.
 * A search that is cut short is inconclusive, not evidence of impact.
 */
export function checkMutationImpact(
  p: Puzzle,
  mutation: MutationId,
  par: number,
  maxStates = ABLATION_MAX_STATES,
  referencePath?: readonly Action[]
): MutationImpact {
  if (!p.mutations.includes(mutation)) {
    return { status: 'irrelevant', parWithout: par, explored: 0 };
  }
  const without = ablate(p, mutation);
  const result = solve(compileWorld(without), {
    maxDepth: par,
    maxStates: Math.max(1, Math.floor(maxStates))
  });
  if (result.truncated) {
    return { status: 'unknown', parWithout: null, explored: result.explored };
  }
  if (result.solvable && result.par === par) {
    // Test the original winning route directly against the ablated puzzle: if it still
    // solves in the same Par with the identical courier trajectory, the mutation had no impact.
    if (referencePath && routeSignature(p, referencePath) !== routeSignature(without, referencePath)) {
      return { status: 'matters', evidence: 'route', parWithout: result.par, explored: result.explored };
    }
    return { status: 'irrelevant', parWithout: result.par, explored: result.explored };
  }
  return {
    status: 'matters',
    evidence: 'par',
    parWithout: result.solvable ? result.par : null,
    explored: result.explored
  };
}

type Scored = {
  puzzle: Puzzle;
  score: number;
  inRange: boolean;
  relevant: boolean;
  hard: boolean;
  mutationImpacts: { mutation: MutationId; impact: MutationImpact }[];
  /** Difficulty score against the reference players (difficulty.ts). */
  difficulty: number;
  /** How far over par every reference player ends up, added up: a finer signal for climbing. */
  slack: number;
  decayFlat: boolean;
};

type Budget = { left: number; total: number };

/**
 * Decay is only interesting when it breaks the obvious route, so cracked floor
 * is laid along (and especially on the revisited tiles of) the best route of
 * the board without Decay.
 */
function crackEligibility(p: Puzzle): (i: number) => boolean {
  const plain = compileWorld(ablate(p, 'DECAY'));
  const L = plain.layers[0];
  const blocked = new Uint8Array(CELLS);
  const mark = (c: Coord | null | undefined): void => {
    if (c) blocked[c.r * N + c.c] = 1;
  };
  [p.start, p.exit, ...p.cells, ...p.orbits.flat(), ...p.portals, ...p.blight, p.droneStart, p.echoStart, p.tether].forEach(mark);
  for (const hub of plain.hubs) for (const r of ringOf(hub)) blocked[r] = 1;
  return (i: number): boolean => !blocked[i] && !!L && !L.wall[i] && !L.special[i];
}

/** How many times the courier stands on each tile along a route. */
function routeVisits(p: Puzzle, path: string): Uint8Array {
  const w = compileWorld(p);
  const trace = replay(w, parseActions(path) ?? []);
  const visits = new Uint8Array(CELLS);
  for (const evs of trace.events) {
    for (const e of evs) {
      if ('from' in e && 'to' in e && e.t !== 'echo' && e.t !== 'drone' && e.t !== 'orbit') {
        visits[e.to] = (visits[e.to] as number) + 1;
      }
    }
  }
  visits[w.start] = (visits[w.start] as number) + 1;
  return visits;
}

function placeCracks(p: Puzzle, tier: Tier, rng: SeededRng, budget: Budget): boolean {
  if (budget.left <= 0) return false;
  const plain = compileWorld(ablate(p, 'DECAY'));
  const [, hi] = parRange(tier, p.mutations);
  const res = solve(plain, { maxDepth: hi + 2, maxStates: Math.min(20000, Math.floor(budget.left)) });
  budget.left -= res.explored;
  if (!res.solvable) return false;
  const visits = routeVisits(ablate(p, 'DECAY'), res.path.join(''));
  const eligible = crackEligibility(p);

  const revisited: number[] = [];
  const route: number[] = [];
  const others: number[] = [];
  for (let i = 0; i < CELLS; i++) {
    if (!eligible(i)) continue;
    const v = visits[i] as number;
    if (v >= 2) revisited.push(i);
    else if (v === 1) route.push(i);
    else others.push(i);
  }
  // Decay only bites when the obvious route has to cross itself.
  if (revisited.length === 0) return false;
  const picked = new Set<number>(revisited);
  for (const i of rng.shuffle(route)) if (picked.size < 8 && rng.next() < 0.6) picked.add(i);
  for (const i of rng.shuffle(others)) if (picked.size < 12 && rng.next() < 0.35) picked.add(i);
  if (picked.size < 4) return false;
  p.cracked = [...picked].sort((a, b) => a - b).map(toCoord);
  return true;
}

/** Cracks the tiles that the current best route still steps on twice. */
function deepenCracks(p: Puzzle): boolean {
  if (!p.solution) return false;
  const visits = routeVisits(p, p.solution);
  const eligible = crackEligibility(p);
  const have = new Set(p.cracked.map((c) => c.r * N + c.c));
  let added = 0;
  for (let i = 0; i < CELLS; i++) {
    if ((visits[i] as number) >= 2 && eligible(i) && !have.has(i)) {
      have.add(i);
      added++;
    }
  }
  if (added === 0) return false;
  p.cracked = [...have].sort((a, b) => a - b).map(toCoord);
  return true;
}

/** Par range for a tier, tightened when history-heavy mutations explode the search. */
export function parRange(tier: Tier, mutations: readonly MutationId[]): [number, number] {
  const [lo, hi] = tier.par;
  const heavy = mutations.includes('INFECTION');
  return heavy ? [Math.min(lo, 12), Math.min(hi, 18)] : [lo, hi];
}

/**
 * Solve and score a board. While searching, easy boards are dropped once there
 * is a relevant board to fall back on. While climbing (`climb`), every board
 * is solved, but relevance is only checked once a board is hard enough.
 */
function evaluate(
  p: Puzzle,
  tier: Tier,
  budget: Budget,
  best: Scored | null,
  climb = false,
  maxSolveStates = 80_000,
  onProgress?: (progress: GenerationProgress) => void
): Scored | null {
  if (budget.left <= 0) return null;
  const w = compileWorld(p);
  const [lo, hi] = parRange(tier, p.mutations);
  // The reference players estimate how much planning this board requires.
  onProgress?.({ phase: 'solving' });
  const naive = naiveBest(w, initialState(w), hi + 14);
  budget.left -= naive.work;
  // Any difficulty at all needs some player to miss par, so par must sit
  // below the furthest of: the best greedy score, and each planner's.
  const greedyBest = naive.each.slice(0, 3).reduce<number>((m, n) => Math.min(m, n ?? Infinity), Infinity);
  const furthest = Math.max(greedyBest, naive.each[3] ?? Infinity, naive.each[4] ?? Infinity);
  const hardDepth = Math.min(hi, furthest - 1);
  const knownActions = p.solution ? parseActions(p.solution) : null;
  const knownResult: SolveResult | null =
    knownActions && p.par > 0 && hasVerifiedSolution(p)
      ? { solvable: true, par: p.par, path: knownActions, explored: 0, truncated: false }
      : null;
  if (!knownResult && budget.left <= 0) return null;
  let res: SolveResult | null =
    knownResult ??
    (hardDepth >= lo && budget.left > 0
      ? solve(w, { maxDepth: hardDepth, maxStates: Math.min(maxSolveStates, Math.floor(budget.left)) })
      : null);
  if (res && !knownResult) budget.left -= res.explored;
  if (!res || !res.solvable) {
    // Too easy, or too big to search. Only worth pinning down if we have
    // nothing relevant to fall back on.
    if ((best?.relevant && !climb) || budget.left <= 0) return null;
    res = solve(w, { maxDepth: hi + 2, maxStates: Math.min(maxSolveStates, Math.floor(budget.left)) });
    budget.left -= res.explored;
  }
  if (!res.solvable) return null;
  p.par = res.par;
  p.solution = res.path.join('');
  const inRange = res.par >= lo && res.par <= hi;
  const par = res.par;
  const trace = replay(w, res.path);
  const difficulty = puzzleDifficultyScore(w, naive.each, par, trace.events, trace.states);
  const hard = difficulty >= tier.difficulty;
  const withinMax = tier.maxDifficulty === undefined || difficulty <= tier.maxDifficulty;
  const slack = naive.each.reduce<number>((sum, n) => sum + (n === null ? 15 : Math.min(15, n - par)), 0);

  const kinds = new Set<string>();
  for (const evs of trace.events) {
    for (const e of evs) kinds.add(e.t === 'move' ? `move:${e.kind}` : e.t);
  }
  let relevant = inRange && ((hard && withinMax) || (!climb && tier.id !== 'warmup' && withinMax));
  let decayFlat = false;
  const mutationImpacts: { mutation: MutationId; impact: MutationImpact }[] = [];
  // Check every active mutation independently. Only a completed ablation is
  // evidence: an exhausted state budget leaves relevance unproven and rejects
  // this candidate.
  const order = [...p.mutations].sort((a, b) => Number(b === 'DECAY' || b === 'INFECTION') - Number(a === 'DECAY' || a === 'INFECTION'));
  // Ablation removes one mutation at a time and checks whether the best route
  // changes. Report this separately because it is often the longest stage.
  if (relevant) {
    onProgress?.({ phase: 'checking' });
    for (const m of order) {
      if (budget.left <= 0) {
        relevant = false;
        mutationImpacts.push({ mutation: m, impact: { status: 'unknown', parWithout: null, explored: 0 } });
        if (climb) break;
        continue;
      }
      const available = Math.floor(budget.left);
      const ablation = checkMutationImpact(p, m, res.par, Math.min(ABLATION_MAX_STATES, available), res.path);
      budget.left -= ablation.explored;

      const impact: MutationImpact = ablation;
      mutationImpacts.push({ mutation: m, impact });
      if (impact.status !== 'matters') {
        relevant = false;
        if (m === 'DECAY' && impact.status === 'irrelevant') decayFlat = true;
        if (climb) break;
      }
    }
  }

  onProgress?.({ phase: 'verifying' });
  const target = (lo + hi) / 2;
  // In order: par in range, every mutation matters, hard enough, then a
  // bigger gap (up to a point) and a par near the middle of the range.
  const parBonus = mutationImpacts.filter((m) => m.impact.status === 'matters' && m.impact.evidence === 'par').length * 35;
  const score =
    (inRange ? 400 : 0) +
    (relevant ? 200 : 0) +
    (hard && withinMax ? 100 : 0) -
    (!withinMax ? 250 : 0) +
    parBonus +
    Math.min(difficulty, tier.difficulty + 3) * 8 -
    Math.abs(res.par - target) * 2 +
    kinds.size;
  return { puzzle: p, score, inRange, relevant, hard, mutationImpacts, difficulty, slack, decayFlat };
}

// ------------------------------------------------------------------ climbing
//
// When no board from the search is hard enough, the best one is nudged a tile
// at a time (a wall added or removed, a feature moved or turned, a cell or the
// exit moved) and a nudge is kept if it brings the board closer.

const MOVABLE = [
  'cracked',
  'conveyors',
  'portals',
  'gates',
  'doors',
  'plates',
  'ice',
  'blight',
  'reflectors',
  'oneWays',
  'vents',
  'phaseTiles',
  'crates',
  'springs',
  'paintPads',
  'paintGates',
  'keys',
  'locks',
  'mud',
  'hatches',
  'chargers'
] as const;

function perturb(src: Puzzle, rng: SeededRng, path: readonly number[]): Puzzle | null {
  const p = JSON.parse(JSON.stringify(src)) as Puzzle;
  delete p.solution;
  const grid = p.grid.map((row) => row.split(''));
  const wallAt = (i: number): boolean => grid[rowOf(i)]?.[colOf(i)] === '#';
  const setGrid = (i: number, ch: string): void => {
    (grid[rowOf(i)] as string[])[colOf(i)] = ch;
  };
  const occ = new Uint8Array(CELLS);
  const fixed = new Uint8Array(CELLS);
  const mark = (c: Coord | null | undefined): void => {
    if (c) occ[toIdx(c)] = 1;
  };
  mark(p.start);
  mark(p.exit);
  p.cells.forEach(mark);
  mark(p.droneStart);
  mark(p.echoStart);
  mark(p.pursuerStart);
  for (const k of MOVABLE) for (const t of p[k] ?? []) mark(t);
  for (const m of p.magnets) fixed[toIdx(m)] = 1;
  for (const h of p.turntables) {
    fixed[toIdx(h)] = 1;
    for (const d of DIRS) {
      const j = stepIdx(toIdx(h), d);
      if (j >= 0) fixed[j] = 1;
    }
  }
  if (p.tether) fixed[toIdx(p.tether)] = 1;
  for (const o of p.orbits) for (const c of o) fixed[toIdx(c)] = 1;
  for (const t of p.shuttles ?? []) for (const c of t) fixed[toIdx(c)] = 1;
  for (const t of p.lasers ?? []) fixed[toIdx(t)] = 1;
  const free: number[] = [];
  for (let i = 0; i < CELLS; i++) if (!occ[i] && !fixed[i] && !wallAt(i)) free.push(i);
  if (free.length === 0) return null;
  // Most nudges land on the naive player's route: that is where a change
  // can turn the obvious way into a wrong one.
  const onPath = free.filter((i) => path.includes(i));
  const spot = (): number => (onPath.length > 0 && rng.next() < 0.7 ? rng.pick(onPath) : rng.pick(free));
  const to = (): Coord => toCoord(spot());

  const lists = MOVABLE.filter((k) => (p[k] ?? []).length > 0);
  const aimed = (['conveyors', 'oneWays', 'vents', 'reflectors'] as const).filter((k) => p[k].length > 0);
  const tetherIdx = p.tether ? toIdx(p.tether) : -1;
  const inTether = (i: number): boolean => tetherIdx < 0 || chebyshev(i, tetherIdx) <= 2;
  const safeFromFlood = (i: number): boolean => !p.flood || distanceToEdge(i, p.flood.edge) >= 2;
  const pickFiltered = (pool: number[]): number => {
    const onFiltered = pool.filter((i) => path.includes(i));
    return onFiltered.length > 0 && rng.next() < 0.7 ? rng.pick(onFiltered) : rng.pick(pool);
  };
  const op = rng.int(0, 8);
  if (op === 0) {
    setGrid(spot(), '#');
  } else if (op === 1) {
    const walls: number[] = [];
    for (let i = 0; i < CELLS; i++) if (wallAt(i) && !fixed[i]) walls.push(i);
    if (walls.length === 0) return null;
    setGrid(rng.pick(walls), '.');
  } else if (op === 2 && lists.length > 0) {
    const listKey = rng.pick(lists);
    const needsFloodSafe = listKey === 'hatches' || listKey === 'keys' || listKey === 'locks' || listKey === 'plates' || listKey === 'chargers';
    const valid = free.filter((i) => inTether(i) && (!needsFloodSafe || safeFromFlood(i)));
    if (valid.length === 0) return null;
    const list = p[listKey] as Coord[];
    const k = rng.int(0, list.length);
    list[k] = { ...(list[k] as Coord), ...toCoord(pickFiltered(valid)) };
  } else if (op === 3 && aimed.length > 0) {
    const key = rng.pick(aimed);
    if (key === 'reflectors') {
      const t = rng.pick(p[key]);
      t.rot = t.rot === 1 ? -1 : 1;
    } else {
      rng.pick(p[key]).dir = rng.pick(DIRS);
    }
  } else if (op === 4 && !p.mutations.includes('ORBITAL_CELLS')) {
    const valid = free.filter((i) => inTether(i) && safeFromFlood(i));
    if (valid.length === 0) return null;
    const which = rng.int(0, 3);
    const c = toCoord(rng.pick(valid));
    if (which === 2) p.exit = c;
    else p.cells[which] = c;
  } else if (op === 5 && (p.echoStart || p.droneStart)) {
    // The echo and drone are movable puzzle features too. Without this nudge,
    // hill-climbing can reject them as irrelevant but cannot move them into a
    // useful plate, key, beam or route interaction.
    const moveEcho = !!p.echoStart && (!p.droneStart || rng.next() < 0.5);
    if (moveEcho) p.echoStart = to();
    else if (p.droneStart) p.droneStart = to();
    else return null;
  } else if (op === 6 && p.magnets.length > 0) {
    // A magnet only matters when its pull intersects a route. Move one beside
    // a clear line from a tile the naive route actually visits.
    const routeTiles = new Set(path);
    const placements: number[] = [];
    for (const from of routeTiles) {
      if (from < 0 || from >= CELLS || wallAt(from)) continue;
      for (const d of DIRS) {
        let at = from;
        for (let distance = 1; distance < N; distance++) {
          at = stepIdx(at, d);
          if (at < 0 || wallAt(at) || occ[at] || fixed[at]) break;
          if (distance >= 2 && !routeTiles.has(at)) placements.push(at);
        }
      }
    }
    if (placements.length === 0) return null;
    const k = rng.int(0, p.magnets.length);
    const old = toIdx(p.magnets[k] as Coord);
    const destination = rng.pick(placements);
    setGrid(old, '.');
    p.magnets[k] = toCoord(destination);
    setGrid(destination, '#');
  } else if (op === 7 && p.flood) {
    // Try other safe edges, preferring the one that would close the most
    // tiles on the current route after the water begins to rise.
    const protectedCoords: Coord[] = [
      p.start,
      p.exit,
      ...p.cells,
      ...(p.hatches ?? []),
      ...(p.keys ?? []),
      ...(p.locks ?? []),
      ...(p.plates ?? []),
      ...(p.chargers ?? []),
      ...(p.tether ? [p.tether] : []),
      ...p.orbits.flat(),
      ...p.turntables,
      ...p.magnets
    ];
    const safe = DIR_LIST.filter((edge) =>
      protectedCoords.every((c) => distanceToEdge(toIdx(c), edge) >= 2)
    );
    const alternatives = safe.filter((edge) => edge !== p.flood?.edge);
    if (alternatives.length === 0) return null;
    const exposure = (edge: Dir): number =>
      path.reduce((sum, tile, turn) => {
        const depth = Math.min(2, Math.floor(turn / 3));
        return sum + (depth > 0 && distanceToEdge(tile, edge) < depth ? 1 : 0);
      }, 0);
    const scores = alternatives.map((edge) => ({ edge, score: exposure(edge) }));
    const bestExposure = Math.max(...scores.map((s) => s.score));
    const choices = bestExposure > 0 ? scores.filter((s) => s.score === bestExposure).map((s) => s.edge) : alternatives;
    p.flood = { ...p.flood, edge: rng.pick(choices) };
  } else {
    setGrid(spot(), '#');
  }
  p.grid = grid.map((row) => row.join(''));
  return p;
}

/** Lexicographic progress while climbing: in range, hard and relevant, gap, par near the middle. */
function climbKey(s: Scored, tier: Tier, target: number): number[] {
  const over = tier.maxDifficulty !== undefined ? Math.max(0, s.difficulty - tier.maxDifficulty) : 0;
  return [s.inRange ? 1 : 0, s.hard && s.relevant ? 1 : 0, -over, Math.min(s.difficulty, tier.difficulty + 3), s.slack, -Math.abs(s.puzzle.par - target)];
}

function compareKeys(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) {
    if ((a[i] as number) !== (b[i] as number)) return (a[i] as number) > (b[i] as number) ? 1 : -1;
  }
  return 0;
}

function atLeast(a: number[], b: number[]): boolean {
  return compareKeys(a, b) >= 0;
}

export const climbStats = { steps: 0, accepted: 0, budgetAtStart: 0, startSlack: 0, endSlack: 0, maxSlackSeen: 0 };

function climb(
  start: Scored,
  tier: Tier,
  mutations: readonly MutationId[],
  budget: Budget,
  rng: SeededRng,
  steps: number,
  onProgress?: (progress: GenerationProgress) => void
): Scored {
  climbStats.steps = 0;
  climbStats.accepted = 0;
  climbStats.budgetAtStart = budget.left;
  climbStats.startSlack = start.slack;
  climbStats.maxSlackSeen = start.slack;
  const [lo, hi] = parRange(tier, mutations);
  const target = (lo + hi) / 2;
  let cur = start;
  let best = start;
  let path: number[] = [];
  let pathOf: Puzzle | null = null;
  for (let k = 0; k < steps && budget.left > 0; k++) {
    if (pathOf !== cur.puzzle) {
      const w = compileWorld(cur.puzzle);
      path = naivePath(w, initialState(w), cur.puzzle.par + 14);
      budget.left -= path.length * 40;
      pathOf = cur.puzzle;
    }
    const q = perturb(cur.puzzle, rng, path);
    if (!q) continue;
    climbStats.steps++;
    const sc = evaluate(q, tier, budget, null, true, 80_000, onProgress);
    if (!sc) continue;
    climbStats.maxSlackSeen = Math.max(climbStats.maxSlackSeen, sc.slack);
    // Ties are accepted so the search can cross flat ground.
    if (atLeast(climbKey(sc, tier, target), climbKey(cur, tier, target))) {
      cur = sc;
      climbStats.accepted++;
    }
    if (cur.score > best.score) best = cur;
    const curWithinMax = tier.maxDifficulty === undefined || cur.difficulty <= tier.maxDifficulty;
    if (cur.hard && curWithinMax && cur.relevant && cur.inRange) break;
  }
  climbStats.endSlack = cur.slack;
  return best;
}

function fallbackPuzzle(dateKey: string, plan: DayPlan, mutations: MutationId[], pick: MutationId | null, seed: string): Puzzle {
  // An open room with pillars. Always solvable for every mutation mix we ship.
  const p = blankPuzzle(dateKey, plan, mutations, pick, seed);
  const has = (m: MutationId): boolean => mutations.includes(m);
  const grid = [
    '.......',
    '.#...#.',
    '.......',
    '...#...',
    '.......',
    '.#...#.',
    '.......'
  ].map((row) => row.split(''));

  const compact = plan.tier.par[1] <= 15 || has('TETHER_PYLON') || has('MAGNETIC_CELLS') || has('FLOOD');
  if (compact) {
    p.start = { r: 2, c: 1 };
    p.cells = [
      { r: 1, c: 3 },
      { r: 4, c: 2 }
    ];
    p.exit = { r: 3, c: 4 };
  } else {
    p.start = { r: 3, c: 1 };
    p.cells = [
      { r: 0, c: 3 },
      { r: 6, c: 3 }
    ];
    p.exit = { r: 3, c: 5 };
  }

  // This trio needs three interacting systems, not three labels on an open
  // board: leave the flooded starting edge, cross the magnetic choke point,
  // then herd the two moving cells on the far side.
  const skittishMagnetic = has('SKITTISH_CELLS') && has('MAGNETISM') && has('FLOOD') && !has('PORTALS');
  if (skittishMagnetic) {
    // Two winding branches meet beyond a central magnetic choke point.
    // Flooding the left edge makes the first crossing a commitment; the
    // skittish targets can flee along their branch instead of being pinned.
    const custom = [
      '###...#',
      '##....#',
      '##.....',
      '...#.#.',
      '##.....',
      '##....#',
      '###...#'
    ];
    for (let r = 0; r < N; r++) grid[r] = (custom[r] as string).split('');
    p.start = { r: 3, c: 0 };
    p.cells = [
      { r: 1, c: 4 },
      { r: 5, c: 4 }
    ];
    p.exit = { r: 3, c: 6 };
  }

  if (mutations.length === 3 && has('SKITTISH_CELLS') && has('GRAVITY') && has('FLOOD')) {
    p.grid = ['##.....', '.....#.', '.......', '...#...', '.#.....', '.##....', '...#...'];
    p.start = { r: 2, c: 2 };
    p.cells = [
      { r: 4, c: 4 },
      { r: 2, c: 6 }
    ];
    p.exit = { r: 6, c: 4 };
    p.flood = { edge: 'U' };
    return p;
  }

  if (mutations.length === 3 && has('PUCKS') && has('PULSE_BEAM') && has('PORTALS')) {
    p.grid = ['.#...#.', '#.#....', '####.##', '.......', '......#', '.......', '#......'];
    p.start = { r: 3, c: 0 };
    p.cells = [
      { r: 5, c: 4 },
      { r: 0, c: 4 }
    ];
    p.exit = { r: 0, c: 2 };
    p.crates = [
      { r: 4, c: 5 },
      { r: 1, c: 4 },
      { r: 4, c: 3 }
    ];
    p.portals = [
      { r: 3, c: 6, label: 0 },
      { r: 5, c: 5, label: 1 },
      { r: 1, c: 6, label: 2 },
      { r: 3, c: 2, label: 3 }
    ];
    p.beam = { axis: 'col', start: 6, step: -1 };
    return p;
  }

  if (mutations.length === 3 && has('REFLECTORS') && has('VENTILATION') && has('MUD')) {
    p.grid = ['...#...', '..##...', '..##...', '...#...', '.......', '...#...', '...#.#.'];
    p.start = { r: 5, c: 0 };
    p.cells = [
      { r: 0, c: 2 },
      { r: 4, c: 2 }
    ];
    p.exit = { r: 6, c: 4 };
    p.reflectors = [
      { r: 2, c: 0, rot: 1 },
      { r: 6, c: 0, rot: -1 }
    ];
    p.vents = [
      { r: 4, c: 3, dir: 'L' },
      { r: 2, c: 1, dir: 'D' },
      { r: 3, c: 1, dir: 'D' },
      { r: 4, c: 1, dir: 'D' },
      { r: 6, c: 1, dir: 'L' },
      { r: 4, c: 0, dir: 'R' }
    ];
    p.mud = [
      { r: 4, c: 4 },
      { r: 0, c: 4 },
      { r: 2, c: 6 },
      { r: 5, c: 2 },
      { r: 4, c: 6 }
    ];
    return p;
  }

  if (mutations.length === 3 && has('TURNTABLES') && has('REFLECTORS') && has('DECAY')) {
    p.grid = ['...#..#', '.##....', '#.#....', '...#.##', '#.##..#', '#..#..#', '###...#'];
    p.start = { r: 6, c: 3 };
    p.cells = [
      { r: 0, c: 4 },
      { r: 5, c: 5 }
    ];
    p.exit = { r: 5, c: 2 };
    p.reflectors = [
      { r: 0, c: 1, rot: -1 },
      { r: 6, c: 5, rot: -1 }
    ];
    p.turntables = [
      { r: 3, c: 5 },
      { r: 1, c: 1 }
    ];
    p.cracked = [
      { r: 0, c: 0 },
      { r: 0, c: 2 },
      { r: 1, c: 4 },
      { r: 1, c: 5 },
      { r: 0, c: 5 },
      { r: 2, c: 6 },
      { r: 3, c: 0 },
      { r: 3, c: 1 },
      { r: 3, c: 2 },
      { r: 4, c: 1 },
      { r: 5, c: 4 },
      { r: 6, c: 4 }
    ];
    return p;
  }

  if (mutations.length === 3 && has('SKITTISH_CELLS') && has('PORTALS') && has('FLOOD')) {
    p.grid = ['......#', '.#...#.', '....#..', '.......', '.......', '..#..#.', '.#.....'];
    p.start = { r: 0, c: 0 };
    p.cells = [
      { r: 4, c: 3 },
      { r: 2, c: 5 }
    ];
    p.exit = { r: 0, c: 5 };
    p.portals = [
      { r: 1, c: 4, label: 0 },
      { r: 6, c: 0, label: 1 },
      { r: 4, c: 2, label: 2 },
      { r: 1, c: 2, label: 3 }
    ];
    p.flood = { edge: 'D' };
    return p;
  }

  if (mutations.length === 2 && has('SHUTTLES') && has('PHASE_GATES')) {
    p.grid = ['..#....', '..#...#', '.......', '.##....', '..#....', '..#.#..', '..#....'];
    p.start = { r: 2, c: 0 };
    p.cells = [
      { r: 4, c: 0 },
      { r: 0, c: 5 }
    ];
    p.exit = { r: 0, c: 6 };
    p.shuttles = [[{ r: 2, c: 1 }, { r: 2, c: 2 }, { r: 2, c: 3 }]];
    p.gates = [
      { r: 3, c: 5, polarity: 0 },
      { r: 3, c: 0, polarity: 0 }
    ];
    return p;
  }

  // A one-way gate blocks the short central crossing. The ice patch on the
  // detour forces a committed slide so both mechanics alter Par and planning.
  if (mutations.length === 2 && has('CRYO_SLICK') && has('ONE_WAY_GATES')) {
    p.grid = ['..#...#', '.#.....', '#.#.#.#', '.......', '..#..#.', '.......', '.#.....'];
    p.start = { r: 4, c: 1 };
    p.cells = [
      { r: 6, c: 2 },
      { r: 5, c: 2 }
    ];
    p.exit = { r: 4, c: 0 };
    p.oneWays = [{ r: 6, c: 3, dir: 'L' }];
    p.ice = [
      { r: 5, c: 2 },
      { r: 0, c: 1 },
      { r: 6, c: 6 }
    ];
    return p;
  }

  // Springs skip the central wall while wraparound joins the opposite edges.
  if (mutations.length === 2 && has('WRAPAROUND') && has('SPRINGS')) {
    p.grid = ['......#', '..#....', '.....##', '.....#.', '#......', '...#..#', '.#...##'];
    p.start = { r: 6, c: 4 };
    p.cells = [
      { r: 0, c: 5 },
      { r: 4, c: 1 }
    ];
    p.exit = { r: 0, c: 3 };
    p.springs = [
      { r: 4, c: 4 },
      { r: 4, c: 1 }
    ];
    return p;
  }

  if (mutations.length === 2 && has('ONE_WAY_GATES') && has('VENTILATION')) {
    p.grid = ['..##...', '.......', '.#.#...', '.......', '#..#.#.', '...#...', '...#...'];
    p.start = { r: 3, c: 2 };
    p.cells = [
      { r: 6, c: 4 },
      { r: 2, c: 2 }
    ];
    p.exit = { r: 3, c: 0 };
    p.oneWays = [
      { r: 1, c: 3, dir: 'L' },
      { r: 3, c: 3, dir: 'R' },
      { r: 3, c: 5, dir: 'U' },
      { r: 0, c: 5, dir: 'R' }
    ];
    p.vents = [
      { r: 3, c: 6, dir: 'R' },
      { r: 2, c: 0, dir: 'D' },
      { r: 5, c: 1, dir: 'D' },
      { r: 0, c: 0, dir: 'U' },
      { r: 2, c: 6, dir: 'L' },
      { r: 2, c: 4, dir: 'D' }
    ];
    return p;
  }

  if (mutations.length === 2 && has('KEYS') && has('CONVEYOR')) {
    p.grid = ['......#', '.#..###', '....#..', '.#....#', '....#..', '......#', '...#..#'];
    p.start = { r: 4, c: 3 };
    p.cells = [
      { r: 3, c: 0 },
      { r: 2, c: 0 }
    ];
    p.exit = { r: 5, c: 1 };
    p.keys = [{ r: 6, c: 1 }];
    p.locks = [{ r: 4, c: 2 }];
    p.conveyors = [
      { r: 3, c: 0, dir: 'U' },
      { r: 5, c: 2, dir: 'L' }
    ];
    return p;
  }

  if (mutations.length === 2 && has('FLOOD') && has('HATCHES')) {
    p.grid = ['..#....', '#...#..', '....#..', '.#.#..#', '.......', '.......', '.......'];
    p.start = { r: 6, c: 1 };
    p.cells = [
      { r: 5, c: 4 },
      { r: 0, c: 4 }
    ];
    p.exit = { r: 6, c: 3 };
    p.flood = { edge: 'R' };
    p.hatches = [
      { r: 5, c: 1 },
      { r: 0, c: 1 }
    ];
    return p;
  }

  if (mutations.length === 2 && has('FLOOD') && has('BLAST_DOORS')) {
    p.grid = ['.#.....', '.......', '##.....', '....#..', '.#.....', '.#....#', '.......'];
    p.start = { r: 6, c: 3 };
    p.cells = [
      { r: 4, c: 4 },
      { r: 2, c: 4 }
    ];
    p.exit = { r: 6, c: 4 };
    p.flood = { edge: 'R' };
    p.doors = [
      { r: 4, c: 2 },
      { r: 2, c: 3 }
    ];
    p.plates = [
      { r: 0, c: 3 },
      { r: 6, c: 1 }
    ];
    return p;
  }

  if (mutations.length === 2 && has('FLOOD') && has('LOW_CHARGE')) {
    p.grid = ['.......', '.#..#..', '.......', '.####..', '.#.....', '.#.....', '.......'];
    p.start = { r: 1, c: 0 };
    p.cells = [
      { r: 1, c: 2 },
      { r: 0, c: 0 }
    ];
    p.exit = { r: 5, c: 4 };
    p.flood = { edge: 'R' };
    p.chargers = [{ r: 6, c: 2 }];
    p.charge = 8;
    return p;
  }

  if (mutations.length === 2 && has('FLOOD') && has('TETHER_PYLON')) {
    p.grid = ['.......', '.#..#..', '.......', '..###..', '..#....', '.......', '.......'];
    p.start = { r: 2, c: 2 };
    p.cells = [
      { r: 1, c: 3 },
      { r: 4, c: 4 }
    ];
    p.exit = { r: 3, c: 1 };
    p.flood = { edge: 'R' };
    p.tether = { r: 3, c: 3 };
    return p;
  }

  if (mutations.length === 2 && has('ORBITAL_CELLS') && has('FLOOD')) {
    p.grid = ['.......', '#......', '....#..', '......#', '......#', '#..#...', '.......'];
    p.start = { r: 3, c: 1 };
    p.cells = [
      { r: 1, c: 5 },
      { r: 4, c: 1 }
    ];
    p.exit = { r: 3, c: 3 };
    p.orbits = [
      [{ r: 1, c: 5 }, { r: 1, c: 6 }, { r: 2, c: 6 }, { r: 2, c: 5 }],
      [{ r: 4, c: 1 }, { r: 4, c: 2 }, { r: 5, c: 2 }, { r: 5, c: 1 }]
    ];
    p.flood = { edge: 'R' };
    return p;
  }

  if (mutations.length === 2 && has('TETHER_PYLON') && has('ORBITAL_CELLS')) {
    p.grid = ['.......', '.......', '.......', '.#.#...', '...#...', '...#...', '.......'];
    p.start = { r: 3, c: 2 };
    p.cells = [
      { r: 1, c: 1 },
      { r: 4, c: 4 }
    ];
    p.exit = { r: 1, c: 3 };
    p.orbits = [
      [{ r: 1, c: 1 }, { r: 1, c: 2 }, { r: 2, c: 2 }, { r: 2, c: 1 }],
      [{ r: 4, c: 4 }, { r: 4, c: 5 }, { r: 5, c: 5 }, { r: 5, c: 4 }]
    ];
    p.tether = { r: 3, c: 3 };
    return p;
  }

  if (mutations.length === 2 && has('PHASE_LAYERS') && has('SPRINGS')) {
    p.grid = ['.....#.', '..#....', '...#...', '.....#.', '#..#...', '.#...#.', '.......'];
    p.start = { r: 4, c: 2 };
    p.cells = [
      { r: 0, c: 2 },
      { r: 0, c: 6 }
    ];
    p.exit = { r: 0, c: 3 };
    p.springs = [
      { r: 0, c: 2 },
      { r: 5, c: 2 }
    ];
    p.phaseTiles = [
      { r: 2, c: 2, layer: 0 },
      { r: 1, c: 1, layer: 1 },
      { r: 6, c: 1, layer: 0 }
    ];
    return p;
  }

  if (mutations.length === 2 && has('SPRINGS') && has('FLOOD')) {
    p.grid = ['...#...', '.#.#...', '...#...', '...#...', '...##..', '.......', '...#...'];
    p.start = { r: 4, c: 1 };
    p.cells = [
      { r: 5, c: 5 },
      { r: 3, c: 5 }
    ];
    p.exit = { r: 3, c: 2 };
    p.springs = [
      { r: 1, c: 2 },
      { r: 3, c: 2 }
    ];
    p.flood = { edge: 'U' };
    return p;
  }

  if (mutations.length === 2 && has('CONVEYOR') && has('PAINT')) {
    p.grid = ['.#.....', '#......', '.#.....', '#####.#', '.......', '......#', '#......'];
    p.start = { r: 5, c: 2 };
    p.cells = [
      { r: 1, c: 3 },
      { r: 4, c: 5 }
    ];
    p.exit = { r: 1, c: 1 };
    p.conveyors = [
      { r: 6, c: 1, dir: 'R' },
      { r: 6, c: 2, dir: 'R' },
      { r: 6, c: 3, dir: 'R' },
      { r: 4, c: 1, dir: 'L' },
      { r: 4, c: 0, dir: 'D' }
    ];
    p.paintPads = [
      { r: 1, c: 6, color: 0 },
      { r: 6, c: 5, color: 1 }
    ];
    p.paintGates = [
      { r: 3, c: 5, color: 1 },
      { r: 1, c: 2, color: 0 }
    ];
    return p;
  }

  if (mutations.length === 2 && has('PHASE_GATES') && has('MIRROR_DRONE')) {
    p.grid = ['...##..', '.#.#...', '.......', '...#...', '...##..', '...#...', '..##...'];
    p.start = { r: 4, c: 0 };
    p.cells = [
      { r: 3, c: 2 },
      { r: 3, c: 4 }
    ];
    p.exit = { r: 3, c: 5 };
    p.gates = [
      { r: 2, c: 3, polarity: 0 },
      { r: 6, c: 5, polarity: 1 },
      { r: 5, c: 2, polarity: 0 }
    ];
    p.droneStart = { r: 2, c: 5 };
    return p;
  }

  if (mutations.length === 1 && has('CRYO_SLICK')) {
    p.grid = ['..##...', '.#.....', '.......', '#.#.#..', '.#.....', '.#.....', '.#.#...'];
    p.start = { r: 0, c: 6 };
    p.cells = [
      { r: 3, c: 1 },
      { r: 4, c: 3 }
    ];
    p.exit = { r: 2, c: 0 };
    p.ice = [
      { r: 4, c: 5 },
      { r: 1, c: 0 },
      { r: 4, c: 3 },
      { r: 3, c: 3 }
    ];
    return p;
  }

  if (mutations.length === 1 && has('CONVEYOR')) {
    p.grid = ['....#..', '.......', '.......', '....#.#', '.......', '.......', '.#.....'];
    p.start = { r: 1, c: 6 };
    p.cells = [
      { r: 4, c: 1 },
      { r: 2, c: 3 }
    ];
    p.exit = { r: 1, c: 0 };
    p.conveyors = [
      { r: 4, c: 1, dir: 'R' },
      { r: 2, c: 3, dir: 'R' },
      { r: 4, c: 4, dir: 'U' }
    ];
    return p;
  }

  // Dec 13 Anomaly fallback: pucks, paint gates, and portals all constrain the route.
  if (mutations.length === 3 && has('PUCKS') && has('PAINT') && has('PORTALS')) {
    p.grid = ['#.#....', '#.#.#..', '.###...', '..#....', '..#....', '.......', '#.#....'];
    p.start = { r: 4, c: 4 };
    p.cells = [
      { r: 4, c: 0 },
      { r: 2, c: 6 }
    ];
    p.exit = { r: 2, c: 0 };
    p.crates = [
      { r: 4, c: 1 },
      { r: 1, c: 3 }
    ];
    p.paintPads = [
      { r: 6, c: 1, color: 0 },
      { r: 0, c: 6, color: 1 }
    ];
    p.paintGates = [
      { r: 5, c: 2, color: 1 },
      { r: 3, c: 0, color: 0 }
    ];
    p.portals = [
      { r: 3, c: 1, label: 0 },
      { r: 0, c: 4, label: 1 },
      { r: 6, c: 3, label: 2 },
      { r: 1, c: 6, label: 3 }
    ];
    return p;
  }

  // Dec 19 fallback: flood forces a longer detour while hatches gate the return route.
  if (mutations.length === 2 && has('FLOOD') && has('HATCHES')) {
    p.grid = ['.......', '...#...', '...#...', '...#...', '....#..', '.......', '....#..'];
    p.start = { r: 4, c: 1 };
    p.cells = [
      { r: 3, c: 4 },
      { r: 4, c: 2 }
    ];
    p.exit = { r: 6, c: 1 };
    p.flood = { edge: 'R' };
    p.hatches = [{ r: 6, c: 2 }];
    return p;
  }

  // The Anomaly pick combines reflector turns, mud stops, and wraparound access.
  if (mutations.length === 3 && has('REFLECTORS') && has('MUD') && has('WRAPAROUND')) {
    p.grid = ['...#...', '......#', '..#..#.', '.....#.', '#......', '.......', '....#..'];
    p.start = { r: 0, c: 5 };
    p.cells = [
      { r: 4, c: 2 },
      { r: 4, c: 6 }
    ];
    p.exit = { r: 5, c: 2 };
    p.reflectors = [
      { r: 4, c: 2, rot: 1 },
      { r: 2, c: 1, rot: -1 },
      { r: 1, c: 5, rot: 1 }
    ];
    p.mud = [
      { r: 6, c: 0 },
      { r: 4, c: 1 }
    ];
    return p;
  }

  if (has('ORBITAL_CELLS')) {
    if (compact) {
      p.orbits = [
        [
          { r: 1, c: 3 },
          { r: 1, c: 4 },
          { r: 2, c: 4 },
          { r: 2, c: 3 }
        ],
        [
          { r: 4, c: 2 },
          { r: 5, c: 2 },
          { r: 5, c: 3 },
          { r: 4, c: 3 }
        ]
      ];
    } else {
      p.orbits = [
        [
          { r: 0, c: 3 },
          { r: 0, c: 4 },
          { r: 1, c: 4 },
          { r: 1, c: 3 }
        ],
        [
          { r: 6, c: 3 },
          { r: 5, c: 3 },
          { r: 5, c: 2 },
          { r: 6, c: 2 }
        ]
      ];
    }
  }

  const reserved = new Uint8Array(CELLS);
  const wallUsed = new Uint8Array(CELLS);
  const isWall = (i: number): boolean => grid[rowOf(i)]?.[colOf(i)] === '#';
  const reserve = (c: Coord | null | undefined): void => {
    if (c) reserved[toIdx(c)] = 1;
  };
  for (let i = 0; i < CELLS; i++) if (isWall(i)) reserved[i] = 1;
  reserve(p.start);
  reserve(p.exit);
  p.cells.forEach(reserve);
  p.orbits.flat().forEach(reserve);

  // Determine flood edge early (for non-skittishMagnetic) so critical fixtures stay safe.
  if (has('FLOOD')) {
    if (skittishMagnetic) {
      p.flood = { edge: 'L' };
    } else {
      const baseProtected = [p.start, p.exit, ...p.cells, ...p.orbits.flat()];
      const safeEdges = DIR_LIST.filter((edge) => baseProtected.every((c) => distanceToEdge(toIdx(c), edge) >= 2));
      p.flood = { edge: safeEdges.includes('R') ? 'R' : (safeEdges[0] ?? 'R') };
    }
  }

  const floodSafe = (i: number): boolean => !p.flood || skittishMagnetic || distanceToEdge(i, p.flood.edge) >= 2;
  const objectives = [p.start, p.exit, ...p.cells, ...p.orbits.flat()];

  // Wall-mounted features (turntables, tether, magnets, lasers)
  const claimWallFeature = (preferred: Coord[], pred?: (i: number) => boolean): Coord => {
    for (const c of preferred) {
      const i = toIdx(c);
      if (!wallUsed[i] && isWall(i) && (!pred || pred(i))) {
        wallUsed[i] = 1;
        reserved[i] = 1;
        return c;
      }
    }
    for (let i = 0; i < CELLS; i++) {
      if (!wallUsed[i] && isWall(i) && (!pred || pred(i))) {
        wallUsed[i] = 1;
        reserved[i] = 1;
        return toCoord(i);
      }
    }
    for (let i = 0; i < CELLS; i++) {
      if (!reserved[i] && (!pred || pred(i))) {
        (grid[rowOf(i)] as string[])[colOf(i)] = '#';
        wallUsed[i] = 1;
        reserved[i] = 1;
        return toCoord(i);
      }
    }
    return preferred[0] as Coord;
  };

  if (has('TURNTABLES')) {
    const hub = claimWallFeature([{ r: 3, c: 3 }], (i) => rowOf(i) >= 1 && rowOf(i) <= N - 2 && colOf(i) >= 1 && colOf(i) <= N - 2 && floodSafe(i));
    p.turntables = [hub];
    for (const r of ringOf(toIdx(hub))) reserved[r] = 1;
  }
  if (has('TETHER_PYLON')) {
    const tetherCoord = claimWallFeature(
      [{ r: 3, c: 3 }, { r: 3, c: 2 }, { r: 2, c: 3 }],
      (i) => objectives.every((o) => chebyshev(i, toIdx(o)) <= 2) && floodSafe(i)
    );
    p.tether = tetherCoord;
  }
  const tetherIdx = p.tether ? toIdx(p.tether) : -1;
  const inZone = (i: number): boolean => tetherIdx < 0 || chebyshev(i, tetherIdx) <= 2;

  if (has('MAGNETISM')) {
    const mag = skittishMagnetic
      ? claimWallFeature([{ r: 3, c: 3 }])
      : claimWallFeature([{ r: 1, c: 1 }, { r: 1, c: 5 }, { r: 5, c: 1 }, { r: 5, c: 5 }], (i) => inZone(i) && floodSafe(i));
    p.magnets = [mag];
  }
  if (has('LASERS')) {
    const laser = claimWallFeature(
      [{ r: 2, c: 0 }, { r: 0, c: 2 }, { r: 2, c: 6 }, { r: 6, c: 2 }],
      (i) => (rowOf(i) === 0 || rowOf(i) === N - 1 || colOf(i) === 0 || colOf(i) === N - 1) && manhattan(i, toIdx(p.start)) >= 2
    );
    const li = toIdx(laser);
    const inward: Dir = rowOf(li) === 0 ? 'D' : rowOf(li) === N - 1 ? 'U' : colOf(li) === 0 ? 'R' : 'L';
    p.lasers = [{ ...laser, dir: inward }];
  }

  const claimFallback = (preferred: Coord[], pred?: (i: number) => boolean): Coord => {
    for (const c of preferred) {
      const i = toIdx(c);
      if (!reserved[i] && !isWall(i) && inZone(i) && (!pred || pred(i))) {
        reserved[i] = 1;
        return c;
      }
    }
    for (let i = 0; i < CELLS; i++) {
      if (!reserved[i] && !isWall(i) && inZone(i) && (!pred || pred(i))) {
        reserved[i] = 1;
        return toCoord(i);
      }
    }
    for (let i = 0; i < CELLS; i++) {
      if (!reserved[i] && !isWall(i) && (!pred || pred(i))) {
        reserved[i] = 1;
        return toCoord(i);
      }
    }
    return preferred[0] as Coord;
  };

  if (has('CONVEYOR')) {
    const c1 = claimFallback([{ r: 2, c: 2 }, { r: 3, c: 2 }]);
    const c2 = claimFallback([{ r: 4, c: 4 }, { r: 4, c: 3 }]);
    p.conveyors = [{ ...c1, dir: 'R' }, { ...c2, dir: 'L' }];
  }
  if (has('PORTALS')) {
    p.portals = [
      { ...claimFallback([{ r: 1, c: 2 }]), label: 0 },
      { ...claimFallback([{ r: 1, c: 4 }]), label: 1 },
      { ...claimFallback([{ r: 5, c: 2 }]), label: 2 },
      { ...claimFallback([{ r: 5, c: 4 }]), label: 3 }
    ];
  }
  if (has('PHASE_GATES')) {
    p.gates = [
      { ...claimFallback([{ r: 2, c: 3 }]), polarity: 0 },
      { ...claimFallback([{ r: 4, c: 3 }]), polarity: 1 }
    ];
  }
  if (has('BLAST_DOORS')) {
    p.doors = [claimFallback([{ r: 3, c: 4 }, { r: 3, c: 2 }])];
    p.plates = [claimFallback([{ r: 2, c: 1 }, { r: 1, c: 2 }], floodSafe)];
  }
  if (has('CRYO_SLICK')) {
    p.ice = [
      claimFallback([{ r: 2, c: 4 }, { r: 2, c: 3 }]),
      claimFallback([{ r: 2, c: 5 }, { r: 1, c: 2 }]),
      claimFallback([{ r: 4, c: 1 }, { r: 5, c: 2 }])
    ];
  }
  if (has('INFECTION')) p.blight = [claimFallback([{ r: 6, c: 6 }, { r: 5, c: 4 }])];
  if (has('DECAY')) {
    p.cracked = [
      claimFallback([{ r: 2, c: 1 }, { r: 2, c: 2 }]),
      claimFallback([{ r: 4, c: 1 }, { r: 4, c: 3 }]),
      claimFallback([{ r: 2, c: 5 }, { r: 1, c: 4 }]),
      claimFallback([{ r: 4, c: 5 }, { r: 5, c: 4 }])
    ];
  }
  if (has('REFLECTORS') && has('VENTILATION') && has('MUD')) {
    p.reflectors = [{ ...claimFallback([{ r: 4, c: 3 }]), rot: 1 }];
    p.vents = [{ ...claimFallback([{ r: 2, c: 4 }]), dir: 'R' }];
    p.mud = [claimFallback([{ r: 4, c: 5 }, { r: 3, c: 5 }])];
  } else {
    if (has('REFLECTORS')) p.reflectors = [{ ...claimFallback([{ r: 4, c: 2 }, { r: 4, c: 3 }]), rot: 1 }];
    if (has('VENTILATION')) p.vents = [{ ...claimFallback([{ r: 3, c: 2 }, { r: 2, c: 4 }]), dir: 'U' }];
    if (has('MUD')) p.mud = [claimFallback([{ r: 4, c: 4 }, { r: 4, c: 5 }])];
  }
  if (has('ONE_WAY_GATES')) p.oneWays = [{ ...claimFallback([{ r: 2, c: 3 }, { r: 3, c: 2 }]), dir: 'R' }];
  if (has('PHASE_LAYERS')) {
    p.phaseTiles = [
      { ...claimFallback([{ r: 3, c: 2 }]), layer: 0 },
      { ...claimFallback([{ r: 3, c: 4 }, { r: 2, c: 3 }]), layer: 1 }
    ];
  }
  if (has('PURSUER')) p.pursuerStart = claimFallback([{ r: 1, c: 3 }, { r: 1, c: 4 }]);
  if (has('CRATES') || has('PUCKS')) {
    p.crates = [claimFallback([{ r: 4, c: 3 }, { r: 3, c: 2 }], (i) => rowOf(i) > 0 && rowOf(i) < N - 1 && colOf(i) > 0 && colOf(i) < N - 1)];
  }
  if (has('SPRINGS')) p.springs = [claimFallback([{ r: 4, c: 2 }, { r: 3, c: 1 }])];
  if (has('PAINT')) {
    p.paintPads = [{ ...claimFallback([{ r: 2, c: 1 }, { r: 1, c: 2 }]), color: 0 }];
    p.paintGates = [{ ...claimFallback([{ r: 3, c: 4 }, { r: 2, c: 3 }]), color: 0 }];
  }
  if (has('KEYS')) {
    p.keys = [claimFallback([{ r: 4, c: 1 }, { r: 3, c: 1 }], floodSafe)];
    p.locks = [claimFallback([{ r: 2, c: 5 }, { r: 2, c: 4 }], floodSafe)];
  }
  if (has('SHUTTLES')) {
    const t1 = claimFallback([{ r: 1, c: 6 }, { r: 2, c: 6 }, { r: 0, c: 5 }]);
    const t2 = claimFallback([{ r: 2, c: 6 }, { r: 3, c: 6 }, { r: 0, c: 6 }]);
    const t3 = claimFallback([{ r: 3, c: 6 }, { r: 4, c: 6 }, { r: 1, c: 6 }]);
    p.shuttles = [[t1, t2, t3]];
  }
  if (has('HATCHES')) {
    p.hatches = [
      claimFallback([{ r: 0, c: 4 }, { r: 0, c: 5 }, { r: 1, c: 2 }], floodSafe),
      claimFallback([{ r: 5, c: 4 }, { r: 6, c: 5 }, { r: 4, c: 1 }], floodSafe)
    ];
  }
  if (has('LOW_CHARGE')) {
    p.chargers = [claimFallback([{ r: 5, c: 3 }, { r: 2, c: 2 }], floodSafe)];
    p.charge = 8;
  }
  if (has('MIRROR_DRONE')) p.droneStart = claimFallback([{ r: 0, c: 6 }, { r: 5, c: 5 }]);
  if (has('ECHO')) p.echoStart = claimFallback([{ r: 6, c: 0 }, { r: 5, c: 0 }]);
  if (has('PULSE_BEAM')) p.beam = { axis: 'col', start: 0, step: 1 };

  p.grid = grid.map((row) => row.join(''));
  return p;
}

export type GenerateOptions = {
  /** The community-voted mutation for the day (validated against the plan). */
  pick?: MutationId | null;
  /** Override the mutation list (used by tests and the archive tools). */
  mutations?: MutationId[];
  maxAttempts?: number;
  stateBudget?: number;
  /** Optional unique seed for non-daily puzzle streams. */
  seed?: string;
  /** Reports real work stages to an optional UI or worker observer. */
  onProgress?: (progress: GenerationProgress) => void;
};

export type GenerateReport = {
  puzzle: Puzzle;
  relevant: boolean;
  hard: boolean;
  difficulty: number;
  /** Completed relevance checks for every mutation in an accepted puzzle. */
  mutationImpacts: { mutation: MutationId; impact: MutationImpact }[];
  fallback: boolean;
  attempts: number;
  statesUsed: number;
  diagnostics?: {
    fallbackPar: number;
    inRange: boolean;
    mutationImpacts: { mutation: MutationId; impact: MutationImpact }[];
    fallbackSolved: boolean;
    mutations: MutationId[];
    bestCandidate: null | {
      par: number;
      inRange: boolean;
      hard: boolean;
      relevant: boolean;
      mutationImpacts: { mutation: MutationId; impact: MutationImpact }[];
    };
  };
};

function hasVerifiedSolution(puzzle: Puzzle): boolean {
  if (!puzzle.solution || puzzle.par < 1) return false;
  const actions = parseActions(puzzle.solution);
  if (!actions || actions.length !== puzzle.par) return false;
  const checked = replay(compileWorld(puzzle), actions);
  return checked.ok && checked.solved && checked.solvedAt === puzzle.par;
}

/**
 * Last-resort playable board. The normal generator and authored fallback both
 * get first refusal. This layout family strips optional hazards, keeps all
 * scheduled mutation IDs and the voted pick, and verifies the actual route
 * against the real engine before returning it.
 *
 * The two cells sit in opposite corners. Cell A has a brace wall so Magnetic
 * Cells can be collected; the corners also prevent Skittish Cells escaping.
 * All other mutation pieces are intentionally omitted only in this emergency
 * path, while global rules (Gravity, Inertia, Overclock, etc.) remain active.
 */
function transformSafetyPuzzle(source: Puzzle, turns: number, mirror: boolean): Puzzle {
  const puzzle = JSON.parse(JSON.stringify(source)) as Puzzle;
  const mapCoord = (coord: Coord): Coord => {
    let r = coord.r;
    let c = coord.c;
    if (mirror) c = N - 1 - c;
    for (let i = 0; i < turns; i++) {
      const oldR = r;
      r = c;
      c = N - 1 - oldR;
    }
    return { r, c };
  };
  const mapDir = (dir: Dir): Dir => {
    let next = dir;
    if (mirror) {
      const reflected: Record<Dir, Dir> = { U: 'U', R: 'L', D: 'D', L: 'R' };
      next = reflected[next];
    }
    const clockwise: Record<Dir, Dir> = { U: 'R', R: 'D', D: 'L', L: 'U' };
    for (let i = 0; i < turns; i++) next = clockwise[next];
    return next;
  };
  const mapCoords = (items: Coord[]): Coord[] => items.map(mapCoord);
  const mapDirectional = (items: DirTile[]): DirTile[] =>
    items.map((item) => ({ ...mapCoord(item), dir: mapDir(item.dir) }));

  const grid = Array.from({ length: N }, () => Array.from({ length: N }, () => '.'));
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      const at = mapCoord({ r, c });
      (grid[at.r] as string[])[at.c] = puzzle.grid[r]?.[c] ?? '.';
    }
  }
  puzzle.grid = grid.map((row) => row.join(''));
  puzzle.start = mapCoord(puzzle.start);
  puzzle.exit = mapCoord(puzzle.exit);
  puzzle.cells = [mapCoord(puzzle.cells[0]), mapCoord(puzzle.cells[1])];
  puzzle.orbits = puzzle.orbits.map(mapCoords);
  puzzle.cracked = mapCoords(puzzle.cracked);
  puzzle.conveyors = mapDirectional(puzzle.conveyors);
  puzzle.portals = puzzle.portals.map((item) => ({ ...mapCoord(item), label: item.label }));
  puzzle.gates = puzzle.gates.map((item) => ({ ...mapCoord(item), polarity: item.polarity }));
  puzzle.doors = mapCoords(puzzle.doors);
  puzzle.plates = mapCoords(puzzle.plates);
  puzzle.ice = mapCoords(puzzle.ice);
  puzzle.magnets = mapCoords(puzzle.magnets);
  puzzle.turntables = mapCoords(puzzle.turntables);
  puzzle.tether = puzzle.tether ? mapCoord(puzzle.tether) : null;
  puzzle.blight = mapCoords(puzzle.blight);
  puzzle.blightOrder = puzzle.blightOrder.map(mapDir);
  puzzle.reflectors = puzzle.reflectors.map((item) => ({
    ...mapCoord(item),
    rot: mirror ? (item.rot === 1 ? -1 : 1) : item.rot
  }));
  puzzle.oneWays = mapDirectional(puzzle.oneWays);
  puzzle.vents = mapDirectional(puzzle.vents);
  puzzle.phaseTiles = puzzle.phaseTiles.map((item) => ({ ...mapCoord(item), layer: item.layer }));
  puzzle.pursuerStart = puzzle.pursuerStart ? mapCoord(puzzle.pursuerStart) : null;
  if (puzzle.crates) puzzle.crates = mapCoords(puzzle.crates);
  if (puzzle.springs) puzzle.springs = mapCoords(puzzle.springs);
  if (puzzle.paintPads) puzzle.paintPads = puzzle.paintPads.map((item) => ({ ...mapCoord(item), color: item.color }));
  if (puzzle.paintGates) puzzle.paintGates = puzzle.paintGates.map((item) => ({ ...mapCoord(item), color: item.color }));
  if (puzzle.keys) puzzle.keys = mapCoords(puzzle.keys);
  if (puzzle.locks) puzzle.locks = mapCoords(puzzle.locks);
  if (puzzle.mud) puzzle.mud = mapCoords(puzzle.mud);
  if (puzzle.hatches) puzzle.hatches = mapCoords(puzzle.hatches);
  if (puzzle.shuttles) puzzle.shuttles = puzzle.shuttles.map(mapCoords);
  if (puzzle.chargers) puzzle.chargers = mapCoords(puzzle.chargers);
  if (puzzle.lasers) puzzle.lasers = mapDirectional(puzzle.lasers);
  puzzle.droneStart = puzzle.droneStart ? mapCoord(puzzle.droneStart) : null;
  puzzle.echoStart = puzzle.echoStart ? mapCoord(puzzle.echoStart) : null;
  if (puzzle.rotors) {
    puzzle.rotors = puzzle.rotors.map((item) => ({
      ...mapCoord(item),
      rot: mirror ? (item.rot === 1 ? -1 : 1) : item.rot
    }));
  }

  if (puzzle.beam) {
    let origin = puzzle.beam.axis === 'row'
      ? { r: puzzle.beam.start, c: 0 }
      : { r: 0, c: puzzle.beam.start };
    let vector: { dr: -1 | 0 | 1; dc: -1 | 0 | 1 } = puzzle.beam.axis === 'row'
      ? { dr: puzzle.beam.step, dc: 0 }
      : { dr: 0, dc: puzzle.beam.step };
    if (mirror) {
      origin = { r: origin.r, c: N - 1 - origin.c };
      vector = { dr: vector.dr, dc: (-vector.dc) as -1 | 0 | 1 };
    }
    for (let i = 0; i < turns; i++) {
      origin = { r: origin.c, c: N - 1 - origin.r };
      vector = { dr: vector.dc, dc: (-vector.dr) as -1 | 0 | 1 };
    }
    const axis = vector.dr !== 0 ? 'row' : 'col';
    puzzle.beam = {
      axis,
      start: axis === 'row' ? origin.r : origin.c,
      step: (axis === 'row' ? vector.dr : vector.dc) as 1 | -1
    };
  }
  if (puzzle.flood) puzzle.flood = { edge: mapDir(puzzle.flood.edge) };
  delete puzzle.solution;
  puzzle.par = 0;
  return puzzle;
}

/**
 * Add a small, deterministic maze to the authored fallback. Every mutation
 * fixture is reserved before walls are placed, and one objective is normally
 * given a single entrance so the route cannot be reduced to three straight
 * walks between the start, cells and exit.
 */
function addSafetyMaze(
  source: Puzzle,
  seed: string,
  variant: number,
  targetWalls: number,
  pocketCount = 1
): Puzzle {
  const puzzle = source;
  const rng = new SeededRng(seed + ':safety-maze:' + variant);
  const grid = puzzle.grid.map((row) => row.split(''));
  const reserved = new Uint8Array(CELLS);
  const neighbour = (at: number, dir: Dir): number =>
    puzzle.mutations.includes('WRAPAROUND') ? wrapIdx(at, dir) : stepIdx(at, dir);
  const mark = (coord: Coord | null | undefined): void => {
    if (!coord) return;
    reserved[toIdx(coord)] = 1;
  };
  const markMany = (items: readonly Coord[] | undefined): void => {
    for (const item of items ?? []) mark(item);
  };

  mark(puzzle.start);
  mark(puzzle.exit);
  markMany(puzzle.cells);
  markMany(puzzle.orbits.flat());
  markMany(puzzle.cracked);
  markMany(puzzle.conveyors);
  markMany(puzzle.portals);
  markMany(puzzle.gates);
  markMany(puzzle.doors);
  markMany(puzzle.plates);
  markMany(puzzle.ice);
  markMany(puzzle.magnets);
  markMany(puzzle.turntables);
  mark(puzzle.tether);
  markMany(puzzle.blight);
  markMany(puzzle.reflectors);
  // Reserve effect destinations as well as the fixtures themselves. Otherwise
  // the maze can wall off a vent's push or every possible reflector exit.
  for (const vent of puzzle.vents) {
    const landing = neighbour(toIdx(vent), vent.dir);
    if (landing >= 0) reserved[landing] = 1;
  }
  for (const reflector of puzzle.reflectors) {
    for (const dir of DIR_LIST) {
      const landing = neighbour(toIdx(reflector), dir);
      if (landing >= 0) reserved[landing] = 1;
    }
  }
  markMany(puzzle.oneWays);
  markMany(puzzle.vents);
  markMany(puzzle.phaseTiles);
  const opposite: Record<Dir, Dir> = { U: 'D', R: 'L', D: 'U', L: 'R' };
  // A one-way gate needs both its permitted approach and its exit kept open.
  for (const gate of puzzle.oneWays) {
    const at = toIdx(gate);
    for (const dir of [opposite[gate.dir], gate.dir]) {
      const lane = neighbour(at, dir);
      if (lane >= 0) reserved[lane] = 1;
    }
  }
  // Ice needs at least one tile to slide onto; otherwise the safety maze can
  // turn every slick patch into decorative floor.
  for (const tile of puzzle.ice) {
    const at = toIdx(tile);
    for (const dir of DIR_LIST) {
      const landing = neighbour(at, dir);
      if (landing >= 0) reserved[landing] = 1;
    }
  }
  // Springs jump two tiles in the travel direction. Reserve only 1 valid
  // jump axis so the maze can still place walls around the other directions.
  for (const spring of puzzle.springs ?? []) {
    const at = toIdx(spring);
    const axisDir = DIR_LIST.find((dir) => {
      const approach = neighbour(at, opposite[dir]);
      const mid = neighbour(at, dir);
      const landing = mid >= 0 ? neighbour(mid, dir) : -1;
      return (
        approach >= 0 &&
        landing >= 0 &&
        grid[rowOf(approach)]?.[colOf(approach)] === '.' &&
        grid[rowOf(landing)]?.[colOf(landing)] === '.'
      );
    });
    if (axisDir) {
      const approach = neighbour(at, opposite[axisDir]);
      const landing = neighbour(neighbour(at, axisDir), axisDir);
      if (approach >= 0) reserved[approach] = 1;
      if (landing >= 0) reserved[landing] = 1;
    }
  }
  mark(puzzle.pursuerStart);
  markMany(puzzle.crates);
  markMany(puzzle.springs);
  markMany(puzzle.paintPads);
  markMany(puzzle.paintGates);
  markMany(puzzle.keys);
  markMany(puzzle.locks);
  markMany(puzzle.mud);
  markMany(puzzle.hatches);
  markMany(puzzle.shuttles?.flat());
  markMany(puzzle.chargers);
  markMany(puzzle.lasers);
  mark(puzzle.droneStart);
  mark(puzzle.echoStart);
  for (const hub of puzzle.turntables) {
    for (const slot of ringOf(toIdx(hub))) reserved[slot] = 1;
  }

  // Put stationary objectives in small single-entry pockets. Moving cells
  // must retain escape routes; penning a Skittish Cell makes it trivial to trap.
  let pocketsAdded = 0;
  const pocketTargets = puzzle.mutations.includes('SKITTISH_CELLS')
    ? [puzzle.exit]
    : [...puzzle.cells, puzzle.exit];
  const targets = rng.shuffle(pocketTargets);
  for (const target of targets) {
    const targetAt = toIdx(target);
    const neighbours = DIR_LIST.map((dir) => neighbour(targetAt, dir)).filter((i) => i >= 0);
    if (neighbours.length < 3) continue;
    if (neighbours.some((i) => reserved[i] || grid[rowOf(i)]?.[colOf(i)] !== '.')) continue;
    let entrance = rng.pick(neighbours);
    if (puzzle.mutations.includes('MAGNETIC_CELLS') && toIdx(target) === toIdx(puzzle.cells[0])) {
      // Choose the approach with a wall immediately behind the courier.
      // That wall absorbs the cell's repulsion and makes the + cell collectable.
      for (const dir of DIRS) {
        const candidate = neighbour(toIdx(target), dir);
        const backstop = candidate >= 0 ? neighbour(candidate, dir) : -1;
        if (
          candidate >= 0 &&
          neighbours.includes(candidate) &&
          backstop >= 0 &&
          grid[rowOf(backstop)]?.[colOf(backstop)] === '#'
        ) {
          entrance = candidate;
          break;
        }
      }
    }
    for (const i of neighbours) {
      if (i !== entrance) (grid[rowOf(i)] as string[])[colOf(i)] = '#';
    }
    pocketsAdded++;
    if (pocketsAdded >= pocketCount) break;
  }

  let wallCount = grid.reduce((sum, row) => sum + row.filter((ch) => ch === '#').length, 0);
  const candidates = rng.shuffle(
    Array.from({ length: CELLS }, (_, i) => i).filter(
      (i) => !reserved[i] && grid[rowOf(i)]?.[colOf(i)] === '.'
    )
  );
  while (wallCount < targetWalls && candidates.length > 0) {
    const i = candidates.pop() as number;
    (grid[rowOf(i)] as string[])[colOf(i)] = '#';
    wallCount++;
  }

  puzzle.grid = grid.map((row) => row.join(''));
  return puzzle;
}

/**
 * Last-resort playable board. Unlike the old open-room rescue, this path keeps
 * every selected mutation's actual pieces, then tests several deterministic
 * maze layouts. If the full set cannot be solved, it degrades to the voted
 * mutation rather than pretending that omitted mechanics are active.
 */
export function buildSafetyNetPuzzle(
  dateKey: string,
  plan: DayPlan,
  mutations: MutationId[],
  pick: MutationId | null,
  seed = dateKey + ':v' + BOARD_SEED_VERSION + ':safety',
  opts?: { budget?: Budget; skipSearch?: boolean }
): Puzzle {
  const defaultBudget = plan.tier.id === 'anomaly' ? 1_200_000 : FALLBACK_VERIFICATION_BUDGET;
  const budget: Budget = opts?.budget ?? { left: defaultBudget, total: defaultBudget };
  const completeMutations = Array.from(new Set(mutations));
  // A catalyst is not a playable mutation by itself. Preserve the same host
  // invariant here as in generateWithReport(), including direct test callers.
  for (const catalyst of [...completeMutations]) {
    const hosts = MUTATIONS[catalyst]?.hosts;
    if (hosts && !completeMutations.some((mutation) => hosts.includes(mutation))) {
      completeMutations.push(new SeededRng(seed + ':host:' + catalyst).pick(hosts));
    }
  }
  const keptPick = pick && completeMutations.includes(pick) ? pick : pick ?? completeMutations[0] ?? null;
  // Never rescue a three-mutation puzzle by silently discarding two of its
  // rules. Search alternate layouts with the complete normalized mutation set.
  const sets: MutationId[][] = [completeMutations];

  const wallTargets = plan.tier.id === 'anomaly'
    ? ([34, 32, 30, 28, 26, 24, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7] as const)
    : ([16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5] as const);
  const pocketCount = plan.tier.id === 'anomaly' ? 3 : plan.tier.difficulty >= 7 ? 2 : 1;
  const minimumWalls = plan.tier.id === 'anomaly' ? 5 : 3;
  const withinMax = (difficulty: number): boolean => plan.tier.maxDifficulty === undefined || difficulty <= plan.tier.maxDifficulty;
  let best: { puzzle: Puzzle; score: number } | null = null;
  let bestAnomaly: { puzzle: Puzzle; score: number } | null = null;

  for (const active of sets) {
    const selectedMutations = keptPick
      ? (active.includes(keptPick) ? active : [keptPick])
      : active;
    const activeMutations = Array.from(new Set(selectedMutations));
    // Also normalize the pick-only and last-resort sets. A catalyst must
    // never survive without its host just because a fallback branch removed it.
    for (const catalyst of [...activeMutations]) {
      const hosts = MUTATIONS[catalyst]?.hosts;
      if (hosts && !activeMutations.some((mutation) => hosts.includes(mutation))) {
        activeMutations.push(new SeededRng(seed + ':host:' + catalyst).pick(hosts));
      }
    }
    const base = fallbackPuzzle(dateKey, plan, activeMutations, pick, seed);
    let bestForSet: { puzzle: Puzzle; score: number } | null = null;

    const wallTargetFloor = !opts?.skipSearch && plan.tier.id === 'anomaly' ? Math.floor(budget.total * 0.65) : 0;
    for (let variant = -1; variant < wallTargets.length && (variant === -1 ? budget.left > 0 : budget.left > wallTargetFloor); variant++) {
      const candidate = variant === -1
        ? { ...base, grid: [...base.grid] }
        : addSafetyMaze(
            transformSafetyPuzzle(base, variant % 4, variant >= 4 && !activeMutations.includes('TURNTABLES')),
            seed + ':' + activeMutations.join('+'),
            variant,
            wallTargets[variant] as number,
            pocketCount
          );
      const [lo, hi] = parRange(plan.tier, candidate.mutations);
      const result = solve(compileWorld(candidate), { maxDepth: hi, maxStates: Math.min(500_000, Math.floor(budget.left)) });
      budget.left -= result.explored;
      if (!result.solvable || result.truncated) continue;
      candidate.par = result.par;
      candidate.solution = result.path.join('');
      if (!hasVerifiedSolution(candidate)) continue;
      const wallCount = candidate.grid.reduce(
        (total, row) => total + [...row].filter((tile) => tile === '#').length,
        0
      );
      if (wallCount < minimumWalls) continue;
      if (budget.left <= 0) {
        if (!bestForSet) bestForSet = { puzzle: candidate, score: 0 };
        break;
      }

      const world = compileWorld(candidate);
      const trace = replay(world, result.path);
      const naive = naiveBest(world, initialState(world), hi + 14);
      budget.left -= naive.work;
      const difficulty = puzzleDifficultyScore(
        world,
        naive.each,
        candidate.par,
        trace.events,
        trace.states
      );
      const inRange = candidate.par >= lo && candidate.par <= hi;
      const hard = difficulty >= plan.tier.difficulty;
      let relevant = candidate.mutations.length === 0;
      if (candidate.mutations.length > 0) {
        relevant = true;
        for (const mutation of candidate.mutations) {
          if (budget.left <= 0) {
            relevant = false;
            break;
          }
          const impact = checkMutationImpact(
            candidate,
            mutation,
            candidate.par,
            Math.min(ABLATION_MAX_STATES, 100_000, Math.floor(budget.left)),
            result.path
          );
          budget.left -= impact.explored;
          if (impact.status !== 'matters') {
            relevant = false;
            break;
          }
        }
      }

      // Hardness comes first. Among equally hard layouts, prefer the
      // denser maze instead of rewarding a long but obvious straight route.
      const score =
        (hard && withinMax(difficulty) ? 1_000_000 : 0) +
        (relevant ? 500_000 : 0) +
        (inRange ? 200_000 : 0) +
        Math.min(difficulty, 30) * 10_000 +
        wallCount * 100 +
        Math.min(candidate.par, hi) +
        candidate.mutations.length;
      if (!bestForSet || score > bestForSet.score) bestForSet = { puzzle: candidate, score };
      if (plan.tier.id === 'anomaly' && relevant && hard && withinMax(difficulty) && inRange && budget.left > 0) {
        const directNaive = naiveBest(world, initialState(world), candidate.par + 14);
        budget.left -= directNaive.work;
        const directDifficulty = puzzleDifficultyScore(
          world,
          directNaive.each,
          candidate.par,
          trace.events,
          trace.states
        );
        if (
          directDifficulty >= plan.tier.difficulty &&
          (!bestAnomaly || score > bestAnomaly.score)
        ) bestAnomaly = { puzzle: candidate, score };
      }
      if (relevant && hard && withinMax(difficulty) && inRange) return candidate;
    }

    if (bestForSet && (!best || bestForSet.score > best.score)) best = bestForSet;

    if (!opts?.skipSearch && budget.left > 0 && (plan.tier.id === 'anomaly' || !bestForSet || bestForSet.score < 1_700_000)) {
      const searchAttempts = 120;
      let randomBest: Scored | null = null;
      for (let attempt = 0; attempt < searchAttempts && budget.left > 0; attempt++) {
        const board = buildBoard(
          dateKey,
          plan,
          activeMutations,
          pick,
          seed + ':safety-search',
          attempt
        );
        if (!board) continue;
        if (
          activeMutations.includes('DECAY') &&
          !placeCracks(board, plan.tier, new SeededRng(seed + ':safety-cracks:' + attempt), budget)
        ) continue;
        const scored = evaluate(
          board,
          plan.tier,
          budget,
          randomBest,
          false,
          80_000
        );
        if (!scored) continue;
        const scoredWalls = scored.puzzle.grid.reduce(
          (total, row) => total + [...row].filter((tile) => tile === '#').length,
          0
        );
        if (scoredWalls < minimumWalls) continue;
        if (!randomBest || scored.score > randomBest.score) randomBest = scored;
        if (scored.relevant && scored.hard && withinMax(scored.difficulty) && scored.inRange) return scored.puzzle;
      }
      if (randomBest && budget.left > 0 && (!randomBest.relevant || !randomBest.hard || !withinMax(randomBest.difficulty) || !randomBest.inRange)) {
        const climbed = climb(
          randomBest,
          plan.tier,
          activeMutations,
          budget,
          new SeededRng(seed + ':safety-climb:' + activeMutations.join('+')),
          80
        );
        const climbedWalls = climbed.puzzle.grid.reduce(
          (total, row) => total + [...row].filter((tile) => tile === '#').length,
          0
        );
        if (climbedWalls >= minimumWalls && climbed.score > randomBest.score) randomBest = climbed;
        if (randomBest.relevant && randomBest.hard && withinMax(randomBest.difficulty) && randomBest.inRange) return randomBest.puzzle;
      }
      if (randomBest) {
        const randomWalls = randomBest.puzzle.grid.reduce(
          (total, row) => total + [...row].filter((tile) => tile === '#').length,
          0
        );
        const randomScore =
          (randomBest.hard && withinMax(randomBest.difficulty) ? 1_000_000 : 0) +
          (randomBest.relevant ? 500_000 : 0) +
          (randomBest.inRange ? 200_000 : 0) +
          Math.min(randomBest.difficulty, 30) * 10_000 +
          randomWalls * 100 +
          Math.min(randomBest.puzzle.par, 22) +
          randomBest.puzzle.mutations.length;
        if (
          plan.tier.id === 'anomaly' &&
          randomBest.relevant &&
          randomBest.hard &&
          randomBest.inRange &&
          withinMax(randomBest.difficulty) &&
          budget.left > 0
        ) {
          const randomWorld = compileWorld(randomBest.puzzle);
          const randomTrace = replay(randomWorld, parseActions(randomBest.puzzle.solution ?? '') ?? []);
          const directNaive = naiveBest(randomWorld, initialState(randomWorld), randomBest.puzzle.par + 14);
          budget.left -= directNaive.work;
          const directDifficulty = puzzleDifficultyScore(
            randomWorld,
            directNaive.each,
            randomBest.puzzle.par,
            randomTrace.events,
            randomTrace.states
          );
          if (
            directDifficulty >= plan.tier.difficulty &&
            (!bestAnomaly || randomScore > bestAnomaly.score)
          ) bestAnomaly = { puzzle: randomBest.puzzle, score: randomScore };
        }
        if (!best || randomScore > best.score) best = { puzzle: randomBest.puzzle, score: randomScore };
      }
    }
  }

  if (plan.tier.id === 'anomaly' && bestAnomaly) {
    const [lo, hi] = parRange(plan.tier, bestAnomaly.puzzle.mutations);
    const world = compileWorld(bestAnomaly.puzzle);
    const trace = replay(world, parseActions(bestAnomaly.puzzle.solution ?? '') ?? []);
    const difficulty = puzzleDifficultyScore(
      world,
      naiveBest(world, initialState(world), hi + 14).each,
      bestAnomaly.puzzle.par,
      trace.events,
      trace.states
    );
    if (
      hasVerifiedSolution(bestAnomaly.puzzle) &&
      difficulty >= plan.tier.difficulty &&
      withinMax(difficulty) &&
      bestAnomaly.puzzle.par >= lo &&
      bestAnomaly.puzzle.par <= hi
    ) return bestAnomaly.puzzle;
  }
  if (best && plan.tier.id !== 'anomaly') return best.puzzle;
  const explain = (candidate: Puzzle | null): null | {
    par: number;
    inRange: boolean;
    tierDifficulty: number;
    directDifficulty: number;
    mutations: MutationId[];
    grid: string[];
  } => {
    if (!candidate) return null;
    const [lo, hi] = parRange(plan.tier, candidate.mutations);
    const world = compileWorld(candidate);
    const trace = replay(world, parseActions(candidate.solution ?? '') ?? []);
    return {
      par: candidate.par,
      inRange: candidate.par >= lo && candidate.par <= hi,
      tierDifficulty: puzzleDifficultyScore(world, naiveBest(world, initialState(world), hi + 14).each, candidate.par, trace.events, trace.states),
      directDifficulty: puzzleDifficultyScore(world, naiveBest(world, initialState(world), candidate.par + 14).each, candidate.par, trace.events, trace.states),
      mutations: [...candidate.mutations],
      grid: [...candidate.grid]
    };
  };
  throw new Error(
    'Safety-net invariant failed for ' + dateKey + ' (' + (keptPick ?? 'no community pick') + '): ' +
    JSON.stringify({ best: explain(best?.puzzle ?? null), bestAnomaly: explain(bestAnomaly?.puzzle ?? null) })
  );
}

/**
 * Generate an unranked, random puzzle at a selected daily difficulty.
 * The synthetic date selects the same tier profile used by the daily schedule;
 * the independent seed makes each Infinite Mode plate a fresh board.
 */
const INFINITE_WEEKDAY: Record<TierId, number> = {
  warmup: 1,
  standard: 2,
  tricky: 3,
  hard: 5,
  expert: 6,
  anomaly: 0
};
/**
 * Select a seeded-random mutation set from the existing schedule's valid
 * combinations. Sampling another date with the same weekday preserves the
 * tier's mutation count and all schedule compatibility rules, without making
 * Infinite Mode follow the fixed mutation rotation for its displayed number.
 */
export function randomInfiniteMutations(plan: DayPlan, seed: string): MutationId[] {
  const rng = new SeededRng(`${seed}:mutation-set`);
  if (plan.tier.slots === 1) {
    return [rng.pick(WARMUP_POOL)];
  }
  // A long same-weekday window samples the full rotating roster and candidate pool.
  const sampleDate = addDays(plan.dateKey, rng.int(1, 521) * 7);
  const samplePlan = dayPlan(sampleDate);
  const pick = rng.pick(samplePlan.candidates);
  return mutationsFor(samplePlan, pick).mutations;
}

export function generateInfinitePuzzle(
  tier: TierId,
  sequence: number,
  randomSeed: string,
  onProgress?: (progress: GenerationProgress) => void
): Puzzle {
  const anchor = EPOCH_DATE;
  const week = Math.max(1, Math.floor(sequence));
  const targetWeekday =
    tier === 'tricky'
      ? (new SeededRng(`mutator:infinite:tricky:${week}:${randomSeed}`).next() < 0.5 ? 3 : 4)
      : INFINITE_WEEKDAY[tier];
  const weekdayOffset = (targetWeekday - weekdayOf(anchor) + 7) % 7;
  const dateKey = addDays(anchor, weekdayOffset + week * 7);
  const seed = `mutator:infinite:${tier}:${dateKey}:${randomSeed}`;
  const plan = dayPlan(dateKey);
  const maxRerolls = 6;
  let lastErr: unknown;
  for (let reroll = 0; reroll < maxRerolls; reroll++) {
    const attemptSeed = reroll === 0 ? seed : `${seed}:reroll:${reroll}`;
    const mutations = randomInfiniteMutations(plan, attemptSeed);
    try {
      const puzzle = generatePuzzle(dateKey, {
        mutations,
        seed: attemptSeed,
        maxAttempts: 60,
        stateBudget: 1_200_000,
        ...(onProgress ? { onProgress } : {})
      });
      // Infinite Mode does not use the daily community ballot.
      puzzle.communityPick = null;
      return puzzle;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export function generatePuzzle(dateKey: string, opts: GenerateOptions = {}): Puzzle {
  const report = generateWithReport(dateKey, opts);
  const plan = dayPlan(dateKey);
  const withinMax = (difficulty: number): boolean =>
    plan.tier.maxDifficulty === undefined || difficulty <= plan.tier.maxDifficulty;
  opts.onProgress?.({ phase: 'verifying' });
  if (
    hasVerifiedSolution(report.puzzle) &&
    report.relevant &&
    report.hard &&
    withinMax(report.difficulty) &&
    report.diagnostics?.inRange !== false
  ) return report.puzzle;
  throw new Error(
    'No quality-qualified puzzle for ' + dateKey + ' (' + report.puzzle.mutations.join('+') + '): ' +
    JSON.stringify({
      par: report.puzzle.par,
      verified: hasVerifiedSolution(report.puzzle),
      relevant: report.relevant,
      hard: report.hard,
      difficulty: report.difficulty,
      inRange: report.diagnostics?.inRange ?? null,
      mutationImpacts: report.mutationImpacts,
      diagnostics: report.diagnostics
    })
  );
}

export function generateWithReport(dateKey: string, opts: GenerateOptions = {}): GenerateReport {
  const plan = dayPlan(dateKey);
  let mutations: MutationId[];
  let communityPick: MutationId | null = null;
  if (opts.mutations) {
    mutations = [...opts.mutations];
  } else {
    const m = mutationsFor(plan, opts.pick ?? null);
    mutations = m.mutations;
    communityPick = m.communityPick;
  }
  // A catalyst needs something to act on.
  for (const c of [...mutations]) {
    const hosts = MUTATIONS[c]?.hosts;
    if (hosts && !mutations.some((m) => hosts.includes(m))) {
      mutations.push(new SeededRng(`${dateKey}:host:${c}`).pick(hosts));
    }
  }
  mutations = mutations.filter((m) => ALL_MUTATIONS.includes(m));
  // Orbiting and skittish cells cannot both drive the cells.
  if (mutations.includes('ORBITAL_CELLS') && mutations.includes('SKITTISH_CELLS')) {
    mutations = mutations.filter((m) => m !== 'SKITTISH_CELLS');
  }

  const seed = opts.seed ?? `${dateKey}:v${BOARD_SEED_VERSION}:${mutations.join('+')}`;
  const maxAttempts = opts.maxAttempts ?? 120;
  // A fixed state budget (not a clock) keeps generation deterministic.
  const primaryBudget = opts.stateBudget ?? 2_800_000;
  const totalBudget = primaryBudget + FALLBACK_VERIFICATION_BUDGET;
  const budget: Budget = { left: totalBudget, total: totalBudget };
  const safetyReserve = budget.total >= 100_000 ? Math.min(350_000, Math.floor(budget.total * 0.15)) : 0;
  let best: Scored | null = null;
  let bestChecked: Scored | null = null;
  let bestVerified: Scored | null = null;
  const found: Scored[] = [];
  let acceptedCount = 0;
  let attempt = 0;
  // The search stops with some budget left over for climbing and safety-net verification.
  for (; attempt < maxAttempts && budget.left > Math.max(safetyReserve, FALLBACK_VERIFICATION_BUDGET + primaryBudget * 0.45); attempt++) {
    opts.onProgress?.({ phase: 'building', attempt: attempt + 1, maxAttempts });
    const board = buildBoard(dateKey, plan, mutations, communityPick, seed, attempt);
    if (!board) continue;
    if (mutations.includes('DECAY') && !placeCracks(board, plan.tier, new SeededRng(`${seed}:cracks:${attempt}`), budget)) continue;
    let scored = evaluate(board, plan.tier, budget, best, false, 80_000, opts.onProgress);
    for (let round = 0; round < 3 && scored && scored.decayFlat && budget.left > 0; round++) {
      if (!deepenCracks(board)) break;
      scored = evaluate(board, plan.tier, budget, best, false, 80_000, opts.onProgress);
    }
    if (!scored) continue;
    if (!best || scored.score > best.score) best = scored;
    if (scored.mutationImpacts.length && (!bestChecked || scored.score > bestChecked.score)) bestChecked = scored;
    const withinMax = plan.tier.maxDifficulty === undefined || scored.difficulty <= plan.tier.maxDifficulty;
    // Only accept candidates that satisfy relevance, Par range, and the tier difficulty window.
    if (scored.relevant && scored.hard && withinMax && scored.inRange && scored.puzzle.par >= 4 && (!bestVerified || scored.score > bestVerified.score)) {
      bestVerified = scored;
    }
    if (scored.inRange) found.push(scored);
    if (scored.relevant && scored.hard && withinMax && scored.inRange) {
      acceptedCount++;
      // Prefer the better of two good boards, but settle for one when the
      // search is getting expensive.
      if (acceptedCount >= 2 || budget.left < Math.max(safetyReserve, FALLBACK_VERIFICATION_BUDGET + primaryBudget * 0.5)) break;
    }
  }
  const bestWithinMax = best ? (plan.tier.maxDifficulty === undefined || best.difficulty <= plan.tier.maxDifficulty) : false;
  if (best && !(best.relevant && best.hard && bestWithinMax && best.inRange)) {
    // Climb from the three most promising boards, sharing what's left.
    const [lo, hi] = parRange(plan.tier, mutations);
    const target = (lo + hi) / 2;
    const starts = found
      .slice()
      .sort((a, b) => compareKeys(climbKey(b, plan.tier, target), climbKey(a, plan.tier, target)))
      .slice(0, 3);
    if (starts.length === 0) starts.push(best);
    const rng = new SeededRng(`${seed}:climb`);
    const climbFloor = Math.max(safetyReserve, FALLBACK_VERIFICATION_BUDGET);
    for (let k = 0; k < starts.length && budget.left > climbFloor; k++) {
      const climbAvailable = Math.max(0, budget.left - climbFloor);
      const slice = Math.floor(climbAvailable / (starts.length - k));
      if (slice <= 0) break;
      const share: Budget = { left: slice, total: slice };
      const top = climb(starts[k] as Scored, plan.tier, mutations, share, rng, 60, opts.onProgress);
      budget.left -= slice - share.left;
      if (top.score > best.score) best = top;
      const withinMax = plan.tier.maxDifficulty === undefined || top.difficulty <= plan.tier.maxDifficulty;
      if (top.relevant && top.hard && withinMax && top.inRange && top.puzzle.par >= 4 && (!bestVerified || top.score > bestVerified.score)) {
        bestVerified = top;
      }
      if (bestVerified) break;
    }
  }
  if (bestVerified) {
    return {
      puzzle: bestVerified.puzzle,
      relevant: true,
      hard: bestVerified.hard,
      difficulty: bestVerified.difficulty,
      mutationImpacts: bestVerified.mutationImpacts,
      fallback: false,
      attempts: attempt,
      statesUsed: budget.total - budget.left
    };
  }

  // The emergency layout is not trusted by default. Run the same relevance
  // proof against it; production only accepts it when every mutation passes.
  opts.onProgress?.({ phase: 'building' });
  const fb = fallbackPuzzle(dateKey, plan, mutations, communityPick, seed);
  const fbAvailable = Math.max(0, budget.left - safetyReserve);
  const fbShare: Budget = { left: fbAvailable, total: fbAvailable };
  const fallbackScored = fbAvailable > 0 ? evaluate(fb, plan.tier, fbShare, null, false, Math.min(300_000, fbAvailable), opts.onProgress) : null;
  budget.left -= fbAvailable - fbShare.left;
  const fbWithinMax = fallbackScored ? (plan.tier.maxDifficulty === undefined || fallbackScored.difficulty <= plan.tier.maxDifficulty) : false;
  if (fallbackScored?.relevant && fallbackScored.hard && fbWithinMax && fallbackScored.inRange) {
    return {
      puzzle: fb,
      relevant: fallbackScored.relevant,
      hard: fallbackScored.hard,
      difficulty: fallbackScored.difficulty,
      mutationImpacts: fallbackScored.mutationImpacts,
      fallback: true,
      attempts: attempt,
      statesUsed: budget.total - budget.left,
      diagnostics: {
        fallbackPar: fallbackScored.puzzle.par,
        inRange: fallbackScored.inRange,
        mutations: [...mutations],
        mutationImpacts: fallbackScored.mutationImpacts,
        fallbackSolved: true,
        bestCandidate: bestChecked
          ? {
              par: bestChecked.puzzle.par,
              inRange: bestChecked.inRange,
              hard: bestChecked.hard,
              relevant: bestChecked.relevant,
              mutationImpacts: bestChecked.mutationImpacts
            }
          : null
      }
    };
  }

  // The authored emergency board can still be blocked by a difficult
  // combination of globally active rules. Switch to the verified safety-net
  // family, which keeps the complete mutation set whenever it can solve it.
  opts.onProgress?.({ phase: 'solving' });
  let safety = buildSafetyNetPuzzle(dateKey, plan, mutations, communityPick, seed, { budget, skipSearch: attempt > 0 });
  opts.onProgress?.({ phase: 'verifying' });
  let safetyScored = budget.left > 0 ? evaluate(
    safety,
    plan.tier,
    budget,
    null,
    false,
    300_000,
    opts.onProgress
  ) : null;
  const isQualityQualified = (scored: Scored | null): scored is Scored => {
    if (!scored) return false;
    const withinMax = plan.tier.maxDifficulty === undefined || scored.difficulty <= plan.tier.maxDifficulty;
    return scored.relevant && scored.hard && withinMax && scored.inRange &&
      scored.puzzle.par >= 4 && hasVerifiedSolution(scored.puzzle);
  };

  // Use the same final-rescue seed for both report and production generation.
  // Never run a second final-rescue search after the shared budget is exhausted.
  if (!isQualityQualified(safetyScored) && budget.left > 0) {
    const rescue = buildSafetyNetPuzzle(
      dateKey,
      plan,
      safety.mutations,
      safety.communityPick,
      safety.seed + ':final-rescue',
      { budget, skipSearch: true }
    );
    const rescueScored = budget.left > 0 ? evaluate(
      rescue,
      plan.tier,
      budget,
      null,
      false,
      300_000,
      opts.onProgress
    ) : null;
    if (isQualityQualified(rescueScored)) {
      safety = rescue;
      safetyScored = rescueScored;
    }
  }

  const safetyPuzzle = safetyScored?.puzzle ?? safety;
  const safetyWithinMax = safetyScored
    ? (plan.tier.maxDifficulty === undefined || safetyScored.difficulty <= plan.tier.maxDifficulty)
    : false;
  const knownSafetyImpacts = new Map((safetyScored?.mutationImpacts ?? []).map((entry) => [entry.mutation, entry.impact]));
  const safetyPath = parseActions(safety.solution ?? '') ?? [];
  const safetyMutationImpacts = safety.mutations.map((mutation) => {
    const known = knownSafetyImpacts.get(mutation);
    if (known) return { mutation, impact: known };
    if (budget.left <= 0) return { mutation, impact: { status: 'unknown' as const, parWithout: null, explored: 0 } };
    const impact = checkMutationImpact(
      safety,
      mutation,
      safety.par,
      Math.min(ABLATION_MAX_STATES, 100_000, Math.floor(budget.left)),
      safetyPath
    );
    budget.left -= impact.explored;
    return { mutation, impact };
  });
  const safetyRelevant = safetyMutationImpacts.length === safety.mutations.length &&
    safetyMutationImpacts.every((entry) => entry.impact.status === 'matters') &&
    safetyWithinMax &&
    (safetyScored?.inRange ?? false);
  return {
    puzzle: safetyPuzzle,
    relevant: safetyRelevant,
    hard: (safetyScored?.hard && safetyWithinMax) ?? false,
    difficulty: safetyScored?.difficulty ?? 0,
    mutationImpacts: safetyMutationImpacts,
    fallback: true,
    attempts: attempt,
    statesUsed: budget.total - budget.left,
    diagnostics: {
      fallbackPar: safetyPuzzle.par,
      inRange: safetyScored?.inRange ?? false,
      mutations: [...safetyPuzzle.mutations],
      mutationImpacts: safetyMutationImpacts,
      fallbackSolved: hasVerifiedSolution(safetyPuzzle),
      bestCandidate: bestChecked
        ? {
            par: bestChecked.puzzle.par,
            inRange: bestChecked.inRange,
            hard: bestChecked.hard,
            relevant: bestChecked.relevant,
            mutationImpacts: bestChecked.mutationImpacts
          }
        : null
    }
  };
}

/** Strip the answer before sending a puzzle to someone who has not solved it. */
export function publicPuzzle(p: Puzzle): Puzzle {
  const { solution: _solution, ...rest } = p;
  return rest;
}

export { dayPlan };
