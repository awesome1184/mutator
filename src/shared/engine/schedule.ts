// Which mutations appear on which day, and how hard the day is.
//
// - Every day has one "community slot". Players vote between three
//   candidates the day before; the winner is spliced into the next puzzle.
// - Every day has a fixed rotating primary. Monday uses a smaller pool of
//   foundational mechanics; Tuesday to Sunday rotate through the full roster.
// - Monday is a lighter two-mutation warm-up; Sunday adds a third mutation.

import { addDays, challengeNumber, weekdayOf } from './date.ts';
import { ALL_MUTATIONS, MUTATIONS } from './mutations.ts';
import { SeededRng } from './rng.ts';
import type { MutationId, TierId } from './types.ts';

export type Tier = {
  id: TierId;
  label: string;
  slots: 1 | 2 | 3;
  par: [number, number];
  /** Extra random walls on top of the layout. */
  walls: [number, number];
  /** Lowest difficulty score (see difficulty.ts) a board may have. */
  difficulty: number;
  /** Early-week days also avoid boards far beyond that, so they stay approachable. */
  maxDifficulty?: number;
};

export const TIERS: Record<number, Tier> = {
  1: { id: 'warmup', label: 'Warm-up', slots: 2, par: [7, 12], walls: [4, 7], difficulty: 4, maxDifficulty: 12 },
  2: { id: 'standard', label: 'Standard', slots: 2, par: [8, 13], walls: [2, 5], difficulty: 5, maxDifficulty: 14 },
  3: { id: 'tricky', label: 'Tricky', slots: 2, par: [9, 15], walls: [3, 6], difficulty: 7 },
  4: { id: 'tricky', label: 'Tricky', slots: 2, par: [10, 16], walls: [3, 6], difficulty: 8 },
  5: { id: 'hard', label: 'Hard', slots: 2, par: [11, 18], walls: [3, 7], difficulty: 9 },
  6: { id: 'expert', label: 'Expert', slots: 2, par: [12, 22], walls: [4, 7], difficulty: 10 },
  0: { id: 'anomaly', label: 'Anomaly', slots: 3, par: [10, 22], walls: [2, 5], difficulty: 9 }
};

/** Catalysts (mutations with hosts) only matter next to a host, so they are never a primary. */
const isCatalyst = (m: MutationId): boolean => (MUTATIONS[m].hosts?.length ?? 0) > 0;
const PRIMARY_POOL: readonly MutationId[] = ALL_MUTATIONS.filter((m) => !isCatalyst(m));

// Monday deliberately pairs two more approachable mechanics. The full roster
// still rotates Tuesday–Sunday, where advanced combinations have more room.
const WARMUP_POOL: readonly MutationId[] = ([
  'CONVEYOR',
  'PORTALS',
  'CRYO_SLICK',
  'MAGNETISM',
  'REFLECTORS',
  'VENTILATION',
  'INERTIA',
  'SPRINGS',
  'CRATES',
  'MUD'
] as MutationId[]).filter((m) => MUTATIONS[m].pool === 'core');

export function isMild(m: MutationId): boolean {
  return MUTATIONS[m].pool === 'mild';
}

export function clashes(a: MutationId, b: MutationId): boolean {
  return !!MUTATIONS[a].clashes?.includes(b) || !!MUTATIONS[b].clashes?.includes(a);
}

function cycleOrder(cycle: number): MutationId[] {
  return new SeededRng(`mutator:cycle:${cycle}`).shuffle(PRIMARY_POOL);
}

function rosterAt(dayIndex: number, offset = 0): MutationId {
  const n = PRIMARY_POOL.length;
  const k = dayIndex + offset;
  const cycle = Math.floor(k / n);
  return cycleOrder(cycle)[((k % n) + n) % n] as MutationId;
}

function warmupRosterAt(dayIndex: number, offset = 0): MutationId {
  const n = WARMUP_POOL.length;
  const k = dayIndex + offset;
  const cycle = Math.floor(k / n);
  const order = new SeededRng(`mutator:warmup-cycle:${cycle}`).shuffle(WARMUP_POOL);
  return order[((k % n) + n) % n] as MutationId;
}

export type DayPlan = {
  dateKey: string;
  number: number;
  weekday: number;
  tier: Tier;
  /** Fixed rotating mutation (null on single-slot days). */
  primary: MutationId | null;
  /** Sunday's extra fixed mutation. */
  tertiary: MutationId | null;
  /** Three options for the community slot. The first is the default. */
  candidates: MutationId[];
};

export function dayPlan(dateKey: string): DayPlan {
  const number = challengeNumber(dateKey);
  const weekday = weekdayOf(dateKey);
  const tier = TIERS[weekday] as Tier;
  const dayIndex = number - 1;

  const fixed: MutationId[] = [];
  let primary: MutationId | null = null;
  let tertiary: MutationId | null = null;
  if (tier.slots >= 2) {
    primary = tier.id === 'warmup' ? warmupRosterAt(dayIndex) : rosterAt(dayIndex);
    fixed.push(primary);
  }
  if (tier.slots === 3) {
    for (let off = 13; off < 13 + PRIMARY_POOL.length; off++) {
      const t = rosterAt(dayIndex, off);
      // Never two mild mutations in one puzzle.
      const bothMild = primary !== null && isMild(primary) && isMild(t);
      if (t !== primary && !(primary && clashes(primary, t)) && !bothMild) {
        tertiary = t;
        break;
      }
    }
    if (tertiary) fixed.push(tertiary);
  }

  // Keep neighbouring days fresh: avoid yesterday's and tomorrow's primaries.
  const avoid = new Set<MutationId>(fixed);
  const neighbourRoster = tier.id === 'warmup' ? warmupRosterAt : rosterAt;
  avoid.add(neighbourRoster(dayIndex - 1));
  avoid.add(neighbourRoster(dayIndex + 1));

  const hostPresent = (c: MutationId): boolean => fixed.some((m) => MUTATIONS[c].hosts?.includes(m));
  const clash = (m: MutationId): boolean => fixed.some((f) => clashes(f, m));
  // Hidden pools: at most one mild mutation per puzzle.
  const mildTaken = tier.slots === 1 || fixed.some(isMild);
  const candidateSource = tier.id === 'warmup' ? WARMUP_POOL : ALL_MUTATIONS;
  const pool = candidateSource.filter(
    (m) =>
      !avoid.has(m) &&
      !clash(m) &&
      !(mildTaken && isMild(m)) &&
      (!isCatalyst(m) || hostPresent(m)) &&
      !(tier.slots === 1 && isCatalyst(m))
  );
  const rng = new SeededRng(`mutator:candidates:${dateKey}`);
  let candidates = rng.shuffle(pool).slice(0, 3);
  if (tier.slots === 1) {
    // Single-slot days include the roster mutation if it is a core one.
    const rostered = rosterAt(dayIndex);
    if (!isMild(rostered)) candidates = [rostered, ...candidates.filter((m) => m !== rostered)].slice(0, 3);
  }
  // Keep Ventilation available as a Monday vote option when it can coexist
  // with the fixed primary. It is a useful introduction to turn timing.
  if (tier.id === 'warmup' && !fixed.includes('VENTILATION') && !clash('VENTILATION')) {
    candidates = ['VENTILATION' as MutationId, ...candidates.filter((m) => m !== 'VENTILATION')].slice(0, 3);
  }

  return { dateKey, number, weekday, tier, primary, tertiary, candidates };
}

/** The ordered mutation list for a day, given the community pick. */
export function mutationsFor(plan: DayPlan, pick: MutationId | null): { mutations: MutationId[]; communityPick: MutationId } {
  const chosen = pick && plan.candidates.includes(pick) ? pick : (plan.candidates[0] as MutationId);
  const list: MutationId[] = [];
  if (plan.primary) list.push(plan.primary);
  list.push(chosen);
  if (plan.tertiary && !list.includes(plan.tertiary)) list.push(plan.tertiary);
  return { mutations: list, communityPick: chosen };
}

export function tomorrowOf(dateKey: string): string {
  return addDays(dateKey, 1);
}
