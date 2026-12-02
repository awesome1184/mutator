// Game service: storage-agnostic business logic. The Devvit server runs it on
// Redis; the standalone web build runs the same code on localStorage.

import type {
  ArchiveEntry,
  BoardEntry,
  DayStats,
  LeaderboardResponse,
  Profile,
  Result,
  StateResponse,
  StreakEntry,
  SubmitRequest,
  SubmitResponse,
  VoteInfo
} from './api.ts';
import { addDays, dateToMs, dayDiff, EPOCH_DATE, isDateKey, msUntilNextDay, todayKey } from './engine/date.ts';
import { GENERATOR_VERSION, generatePuzzle, publicPuzzle } from './engine/generator.ts';
import { parseActions, RULES_VERSION } from './engine/grid.ts';
import { ALL_MUTATIONS } from './engine/mutations.ts';
import { dayPlan } from './engine/schedule.ts';
import { replay } from './engine/sim.ts';
import type { MutationId, Puzzle } from './engine/types.ts';
import { compileWorld } from './engine/world.ts';
import { starsFor } from './scoring.ts';

export type Kv = {
  get(key: string): Promise<string | undefined | null>;
  set(key: string, value: string, opts?: { nx?: boolean; exMs?: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  hGet(key: string, field: string): Promise<string | undefined | null>;
  hSet(key: string, values: Record<string, string>): Promise<unknown>;
  hSetNX(key: string, field: string, value: string): Promise<number>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hIncrBy(key: string, field: string, by: number): Promise<number>;
  zAdd(key: string, member: string, score: number): Promise<unknown>;
  zRem(key: string, member: string): Promise<unknown>;
  /** Members ordered by ascending score (or descending when reverse). */
  zRange(key: string, start: number, stop: number, reverse?: boolean): Promise<{ member: string; score: number }[]>;
  zRank(key: string, member: string): Promise<number | undefined | null>;
  zScore(key: string, member: string): Promise<number | undefined | null>;
};

export type Env = {
  kv: Kv;
  now: () => number;
  user: { name: string | null; avatar: string | null };
  /** Optional avatar lookup (Reddit snoovatars). */
  avatars?: (names: string[]) => Promise<Record<string, string | null>>;
};

const MIN_PUZZLE_VERSION = 8;
const LEGACY_PUZZLE_VERSIONS: readonly number[] = Array.from(
  { length: Math.max(0, RULES_VERSION - MIN_PUZZLE_VERSION) },
  (_, i) => RULES_VERSION - 1 - i
);

export const LOCK_TTL_MS = 30_000;
const PREPARE_BUDGET_MS = 15_000;
const MAX_STREAK_COUNT = 50;
const MAX_STREAK_PAGES = 5;
const MAX_STREAK_SCANNED = 200;

const K = {
  puzzleVersion: (v: number, d: string) => `puzzle:v${v}:${d}`,
  puzzle: (d: string) => `puzzle:v${RULES_VERSION}:${d}`,
  /** Puzzles built ahead of time, one per possible vote outcome. */
  drafts: (d: string) => `drafts:v${RULES_VERSION}:${d}`,
  results: (d: string) => `results:${d}`,
  board: (d: string) => `board:${d}`,
  stats: (d: string) => `stats:${d}`,
  dist: (d: string) => `dist:${d}`,
  statsApplied: (d: string) => `stats-applied:${d}`,
  profileApplied: (d: string) => `profile-applied:${d}`,
  votes: (d: string) => `votes:${d}`,
  voters: (d: string) => `voters:${d}`,
  user: (n: string) => `user:${n}`,
  streaks: 'streaks',
  days: 'days',
  dayPost: 'day-post',
  dayComment: 'day-comment'
};

export function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function lockOwner(env: Env): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${env.now()}-${Math.random().toString(36).slice(2)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function releaseLock(env: Env, lockKey: string, owner: string, acquiredAt: number): Promise<void> {
  if (env.now() - acquiredAt < LOCK_TTL_MS - 1_000 && (await env.kv.get(lockKey)) === owner) {
    await env.kv.del(lockKey);
  }
}

async function acquireLock(env: Env, lockKey: string, owner: string, exMs = LOCK_TTL_MS, attempts = 10): Promise<number | null> {
  const firstAt = env.now();
  if (await env.kv.set(lockKey, owner, { nx: true, exMs })) return firstAt;
  for (let i = 0; i < attempts; i++) {
    await sleep(30 * (i + 1));
    const attemptAt = env.now();
    if (await env.kv.set(lockKey, owner, { nx: true, exMs })) return attemptAt;
  }
  return null;
}

/** Only drafts created by the current, verified generator may be served. */
function currentGeneratorDraft(raw: string | null | undefined): Puzzle | null {
  const puzzle = safeJsonParse<Puzzle>(raw);
  return puzzle && puzzle.generatorVersion === GENERATOR_VERSION ? puzzle : null;
}

// ---------------------------------------------------------------------------
// Puzzles
// ---------------------------------------------------------------------------

async function readFrozenPuzzle(kv: Kv, date: string): Promise<Puzzle | null> {
  for (const version of [RULES_VERSION, ...LEGACY_PUZZLE_VERSIONS]) {
    const raw = await kv.get(K.puzzleVersion(version, date));
    const puzzle = safeJsonParse<Puzzle>(raw);
    if (puzzle && puzzle.v === version) return puzzle;
  }
  return null;
}

async function hasFrozenPuzzle(kv: Kv, date: string): Promise<boolean> {
  return (await readFrozenPuzzle(kv, date)) !== null;
}

export async function communityPick(kv: Kv, date: string): Promise<MutationId | null> {
  const plan = dayPlan(date);
  const tallies = await kv.hGetAll(K.votes(date));
  let best: MutationId | null = null;
  let bestVotes = 0;
  // Candidate order breaks ties, so the outcome never depends on timing.
  for (const m of plan.candidates) {
    const v = Number(tallies[m] ?? 0);
    if (v > bestVotes) {
      best = m;
      bestVotes = v;
    }
  }
  return best;
}

/** Loads a frozen puzzle, retaining the exact engine rules that created it. */
export async function loadPuzzle(env: Env, date: string): Promise<Puzzle> {
  const cached = await readFrozenPuzzle(env.kv, date);
  if (cached) {
    await env.kv.zAdd(K.days, date, cached.number);
    return cached;
  }

  const lockKey = `lock:puzzle:${date}`;
  const owner = lockOwner(env);
  let acquiredAt = env.now();
  let acquired = Boolean(await env.kv.set(lockKey, owner, { nx: true, exMs: LOCK_TTL_MS }));
  if (!acquired) {
    for (let attempt = 0; attempt < 10; attempt++) {
      await sleep(50 * (attempt + 1));
      const ready = await readFrozenPuzzle(env.kv, date);
      if (ready) {
        await env.kv.zAdd(K.days, date, ready.number);
        return ready;
      }
      acquiredAt = env.now();
      acquired = Boolean(await env.kv.set(lockKey, owner, { nx: true, exMs: LOCK_TTL_MS }));
      if (acquired) break;
    }
  }
  if (!acquired) {
    throw new Error(`Puzzle load lock was not acquired for ${date}`);
  }

  try {
    const raced = await readFrozenPuzzle(env.kv, date);
    if (raced) {
      await env.kv.zAdd(K.days, date, raced.number);
      return raced;
    }

    const [results, stats, dist, board] = await Promise.all([
      env.kv.hGetAll(K.results(date)),
      env.kv.hGetAll(K.stats(date)),
      env.kv.hGetAll(K.dist(date)),
      env.kv.zRange(K.board(date), 0, 0)
    ]);
    if (Object.keys(results).length || Object.keys(stats).length || Object.keys(dist).length || board.length) {
      throw new Error("Cannot regenerate frozen puzzle " + date + ": historical scores exist but its puzzle cache is missing.");
    }
    const pick = await communityPick(env.kv, date);
    const draft = currentGeneratorDraft(await env.kv.hGet(K.drafts(date), pick ?? 'none'));
    const puzzle = draft ?? generatePuzzle(date, { pick });
    await env.kv.set(K.puzzle(date), JSON.stringify(puzzle), { nx: true });
    const stored = await env.kv.get(K.puzzle(date));
    const final = safeJsonParse<Puzzle>(stored) ?? puzzle;
    await env.kv.zAdd(K.days, date, final.number);
    await env.kv.del(K.drafts(date));
    return final;
  } finally {
    await releaseLock(env, lockKey, owner, acquiredAt);
  }
}

/**
 * Builds tomorrow's possible puzzles (one per vote outcome) within a bounded
 * runtime budget so the daily post doesn't wait on the generator. Returns how
 * many are still to build.
 */
export async function prepareTomorrow(env: Env): Promise<number> {
  const date = addDays(todayKey(env.now()), 1);
  const picks: (MutationId | null)[] = [null, ...dayPlan(date).candidates];
  const lockKey = `lock:prepare:${date}`;
  const owner = lockOwner(env);
  const acquiredAt = env.now();
  if (!(await env.kv.set(lockKey, owner, { nx: true, exMs: LOCK_TTL_MS }))) {
    const have = await env.kv.hGetAll(K.drafts(date));
    return picks.filter((m) => !currentGeneratorDraft(have[m ?? 'none'])).length;
  }

  try {
    const have = await env.kv.hGetAll(K.drafts(date));
    const missing = picks.filter((m) => !currentGeneratorDraft(have[m ?? 'none']));
    if (missing.length === 0) return 0;

    const startedAt = env.now();
    let built = 0;
    for (const next of missing) {
      const remainingMs = PREPARE_BUDGET_MS - (env.now() - startedAt);
      if (built > 0 && remainingMs < 3_000) break;
      const stateBudget = Math.min(2_800_000, Math.max(1_200_000, Math.floor(remainingMs * 180)));
      await env.kv.hSet(K.drafts(date), {
        [next ?? 'none']: JSON.stringify(generatePuzzle(date, { pick: next, stateBudget }))
      });
      built++;
    }
    return missing.length - built;
  } finally {
    await releaseLock(env, lockKey, owner, acquiredAt);
  }
}

export function resolveDate(env: Env, requested: unknown): string {
  const today = todayKey(env.now());
  if (!isDateKey(requested)) return today;
  // Never serve the future; never serve before the epoch.
  if (dayDiff(requested, today) < 0) return today;
  if (dayDiff(EPOCH_DATE, requested) < 0) return today;
  return requested;
}

// ---------------------------------------------------------------------------
// Profiles, stats, boards
// ---------------------------------------------------------------------------

function emptyProfile(): Profile {
  return { solved: 0, stars: 0, parCount: 0, cleanCount: 0, streak: 0, best: 0, last: null, seen: [], flair: false };
}

export async function getProfile(env: Env, name: string): Promise<Profile> {
  const raw = await env.kv.hGetAll(K.user(name));
  const p = emptyProfile();
  if (!raw || Object.keys(raw).length === 0) return p;
  p.solved = Number(raw.solved ?? 0);
  p.stars = Number(raw.stars ?? 0);
  p.parCount = Number(raw.parCount ?? 0);
  p.cleanCount = Number(raw.cleanCount ?? 0);
  p.best = Number(raw.best ?? 0);
  p.last = raw.last || null;
  p.flair = raw.flair === '1';
  const parsedSeen = safeJsonParse<MutationId[]>(raw.seen);
  p.seen = Array.isArray(parsedSeen) ? parsedSeen : [];
  const today = todayKey(env.now());
  const streak = Number(raw.streak ?? 0);
  p.streak = p.last && dayDiff(p.last, today) <= 1 ? streak : 0;
  return p;
}

async function saveProfile(env: Env, name: string, p: Profile): Promise<void> {
  await env.kv.hSet(K.user(name), {
    solved: String(p.solved),
    stars: String(p.stars),
    parCount: String(p.parCount),
    cleanCount: String(p.cleanCount),
    streak: String(p.streak),
    best: String(p.best),
    last: p.last ?? '',
    seen: JSON.stringify(p.seen)
  });
}

export async function getDayStats(env: Env, date: string): Promise<DayStats> {
  const [stats, dist] = await Promise.all([env.kv.hGetAll(K.stats(date)), env.kv.hGetAll(K.dist(date))]);
  return {
    solvers: Number(stats.solvers ?? 0),
    parCount: Number(stats.parCount ?? 0),
    cleanCount: Number(stats.cleanCount ?? 0),
    dist: Object.fromEntries(Object.entries(dist).map(([k, v]) => [k, Number(v)]))
  };
}

/** Lower is better: moves, then rewinds, then how early in the day. */
function boardScore(r: Result): number {
  const minutes = Math.max(0, Math.min(99_999, Math.floor((r.at - dateToMs(r.date)) / 60_000)));
  return r.moves * 1e8 + Math.min(r.rewinds, 999) * 1e5 + minutes;
}

function decodeScore(score: number): { moves: number; rewinds: number } {
  const moves = Math.floor(score / 1e8);
  const rewinds = Math.floor((score - moves * 1e8) / 1e5);
  return { moves, rewinds };
}

async function withAvatars<T extends { name: string; avatar: string | null }>(env: Env, rows: T[]): Promise<T[]> {
  if (!env.avatars || rows.length === 0) return rows;
  try {
    const map = await env.avatars(rows.map((r) => r.name));
    return rows.map((r) => ({ ...r, avatar: map[r.name] ?? null }));
  } catch {
    return rows;
  }
}

export async function getBoard(env: Env, date: string, par: number, count = 10): Promise<{ top: BoardEntry[]; mine: BoardEntry | null }> {
  const rows = await env.kv.zRange(K.board(date), 0, count - 1);
  let top: BoardEntry[] = rows.map((row, i) => {
    const { moves, rewinds } = decodeScore(row.score);
    return { rank: i + 1, name: row.member, moves, rewinds, stars: starsFor(moves, par), avatar: null };
  });
  top = await withAvatars(env, top);
  let mine: BoardEntry | null = null;
  const name = env.user.name;
  if (name) {
    const [rank, score] = await Promise.all([env.kv.zRank(K.board(date), name), env.kv.zScore(K.board(date), name)]);
    if (rank !== undefined && rank !== null && score !== undefined && score !== null) {
      const { moves, rewinds } = decodeScore(score);
      mine = { rank: rank + 1, name, moves, rewinds, stars: starsFor(moves, par), avatar: env.user.avatar };
    }
  }
  return { top, mine };
}

export async function getStreakBoard(env: Env, count = 10): Promise<StreakEntry[]> {
  const limit = Math.max(0, Math.min(MAX_STREAK_COUNT, Math.floor(Number(count) || 0)));
  if (limit === 0) return [];
  const today = todayKey(env.now());
  const out: StreakEntry[] = [];
  const stale: string[] = [];
  const page = Math.min(MAX_STREAK_SCANNED, Math.max(25, limit * 3));
  let scanned = 0;
  for (let pageIdx = 0, start = 0; pageIdx < MAX_STREAK_PAGES && scanned < MAX_STREAK_SCANNED && out.length < limit; pageIdx++, start += page) {
    const stop = start + Math.min(page, MAX_STREAK_SCANNED - scanned) - 1;
    const rows = await env.kv.zRange(K.streaks, start, stop, true);
    if (rows.length === 0) break;
    scanned += rows.length;
    const lasts = await Promise.all(rows.map((row) => env.kv.hGet(K.user(row.member), 'last')));
    for (let i = 0; i < rows.length && out.length < limit; i++) {
      const row = rows[i]!;
      const last = lasts[i];
      if (!last || dayDiff(last, today) > 1) {
        stale.push(row.member);
        continue;
      }
      out.push({ rank: out.length + 1, name: row.member, streak: row.score, avatar: null });
    }
    if (rows.length < page) break;
  }
  if (stale.length > 0) await Promise.all(stale.map((member) => env.kv.zRem(K.streaks, member)));
  return withAvatars(env, out);
}

// ---------------------------------------------------------------------------
// Voting for tomorrow's community slot
// ---------------------------------------------------------------------------

export async function getVote(env: Env, viewingDate: string): Promise<VoteInfo | null> {
  const today = todayKey(env.now());
  if (viewingDate !== today) return null;
  const forDate = addDays(today, 1);
  const plan = dayPlan(forDate);
  const [tallies, mine, frozen] = await Promise.all([
    env.kv.hGetAll(K.votes(forDate)),
    env.user.name ? env.kv.hGet(K.voters(forDate), env.user.name) : Promise.resolve(null),
    hasFrozenPuzzle(env.kv, forDate)
  ]);
  const clean: Record<string, number> = {};
  for (const m of plan.candidates) clean[m] = Number(tallies[m] ?? 0);
  return {
    forDate,
    candidates: plan.candidates,
    tallies: clean,
    mine: mine && plan.candidates.includes(mine as MutationId) ? (mine as MutationId) : null,
    open: !frozen
  };
}

export async function castVote(env: Env, mutation: string): Promise<VoteInfo | { error: string }> {
  const name = env.user.name;
  if (!name) return { error: 'Log in to vote.' };
  const today = todayKey(env.now());
  const forDate = addDays(today, 1);
  const plan = dayPlan(forDate);
  if (!ALL_MUTATIONS.includes(mutation as MutationId) || !plan.candidates.includes(mutation as MutationId)) {
    return { error: 'That mutation is not on the ballot.' };
  }
  if (await hasFrozenPuzzle(env.kv, forDate)) return { error: 'Voting has closed.' };
  const prev = await env.kv.hGet(K.voters(forDate), name);
  if (prev !== mutation) {
    if (prev && plan.candidates.includes(prev as MutationId)) await env.kv.hIncrBy(K.votes(forDate), prev, -1);
    await env.kv.hIncrBy(K.votes(forDate), mutation, 1);
    await env.kv.hSet(K.voters(forDate), { [name]: mutation });
  }
  return (await getVote(env, today)) as VoteInfo;
}

// ---------------------------------------------------------------------------
// State + submit
// ---------------------------------------------------------------------------

async function getResult(env: Env, date: string): Promise<Result | null> {
  if (!env.user.name) return null;
  const raw = await env.kv.hGet(K.results(date), env.user.name);
  return safeJsonParse<Result>(raw);
}

export async function getState(env: Env, requestedDate: unknown): Promise<StateResponse> {
  const date = resolveDate(env, requestedDate);
  const puzzle = await loadPuzzle(env, date);
  const name = env.user.name;
  const [me, result, day, vote] = await Promise.all([
    name ? getProfile(env, name) : Promise.resolve(null),
    getResult(env, date),
    getDayStats(env, date),
    getVote(env, date)
  ]);
  const board = await getBoard(env, date, puzzle.par);
  return {
    type: 'state',
    date,
    today: todayKey(env.now()),
    nextAt: env.now() + msUntilNextDay(env.now()),
    puzzle: result ? puzzle : publicPuzzle(puzzle),
    user: { name, avatar: env.user.avatar },
    me,
    result,
    day,
    board,
    vote
  };
}

export async function submit(env: Env, req: SubmitRequest): Promise<SubmitResponse> {
  const date = resolveDate(env, req.date);
  const puzzle = await loadPuzzle(env, date);
  const actions = typeof req.route === 'string' && req.route.length <= 200 ? parseActions(req.route) : null;
  const fail = async (error: string): Promise<SubmitResponse> => ({
    type: 'submit',
    accepted: false,
    ranked: false,
    result: null,
    me: env.user.name ? await getProfile(env, env.user.name) : null,
    day: await getDayStats(env, date),
    board: await getBoard(env, date, puzzle.par),
    puzzle: null,
    error
  });
  if (!actions) return fail('That route could not be read.');

  // The server never trusts the client: it replays the exact route.
  const rep = replay(compileWorld(puzzle), actions);
  if (!rep.ok || !rep.solved || rep.solvedAt !== actions.length) return fail('That route does not solve the puzzle.');

  const moves = actions.length;
  const rewinds = Math.max(0, Math.min(9999, Math.floor(Number(req.rewinds) || 0)));
  const now = env.now();
  const result: Result = {
    date,
    moves,
    par: puzzle.par,
    stars: starsFor(moves, puzzle.par),
    rewinds,
    clean: rewinds === 0,
    route: req.route,
    at: now
  };

  const name = env.user.name;
  if (!name) {
    // Logged-out players still get a result, it just is not stored.
    return {
      type: 'submit',
      accepted: true,
      ranked: false,
      result,
      me: null,
      day: await getDayStats(env, date),
      board: await getBoard(env, date, puzzle.par),
      puzzle
    };
  }

  const submitLockKey = `lock:submit:${date}:${name}`;
  const submitOwner = lockOwner(env);
  const submitAcquiredAt = await acquireLock(env, submitLockKey, submitOwner);
  if (submitAcquiredAt === null) {
    return fail('Submission is already in progress. Please try again.');
  }

  let official = result;
  let ranked = false;
  let me: Profile | null = null;

  try {
    const inserted = (await env.kv.hSetNX(K.results(date), name, JSON.stringify(result))) === 1;
    if (!inserted) {
      const prior = await env.kv.hGet(K.results(date), name);
      const parsedPrior = safeJsonParse<Result>(prior);
      if (parsedPrior) official = parsedPrior;
    }

    const zScore = !inserted ? await env.kv.zScore(K.board(date), name) : null;
    const onBoard = !inserted && zScore !== undefined && zScore !== null;
    if (onBoard) {
      await env.kv.hSet(K.statsApplied(date), { [name]: '1' });
    } else if ((await env.kv.hGet(K.statsApplied(date), name)) !== '1') {
      await Promise.all([
        env.kv.hIncrBy(K.stats(date), 'solvers', 1),
        official.moves <= puzzle.par ? env.kv.hIncrBy(K.stats(date), 'parCount', 1) : Promise.resolve(0),
        official.clean ? env.kv.hIncrBy(K.stats(date), 'cleanCount', 1) : Promise.resolve(0),
        env.kv.hIncrBy(K.dist(date), String(official.moves), 1)
      ]);
      await env.kv.zAdd(K.board(date), name, boardScore(official));
      await env.kv.hSet(K.statsApplied(date), { [name]: '1' });
      ranked = true;
    }

    const userLockKey = `lock:user:${name}`;
    const userOwner = lockOwner(env);
    const userAcquiredAt = await acquireLock(env, userLockKey, userOwner);
    if (userAcquiredAt === null) {
      return fail('Profile update is busy. Please try again.');
    }

    try {
      me = await getProfile(env, name);
      if ((await env.kv.hGet(K.profileApplied(date), name)) !== '1') {
        const today = todayKey(official.at);
        if (date === today) {
          if (me.last === today) {
            // already counted
          } else if (me.last && dayDiff(me.last, today) === 1) {
            me.streak += 1;
          } else {
            me.streak = 1;
          }
          me.last = today;
          me.best = Math.max(me.best, me.streak);
          await env.kv.zAdd(K.streaks, name, me.streak);
        }
        me.solved += 1;
        me.stars += official.stars;
        if (official.moves <= puzzle.par) me.parCount += 1;
        if (official.clean) me.cleanCount += 1;
        for (const m of puzzle.mutations) if (!me.seen.includes(m)) me.seen.push(m);
        await saveProfile(env, name, me);
        await env.kv.hSet(K.profileApplied(date), { [name]: '1' });
        me = await getProfile(env, name);
        ranked = true;
      }
    } finally {
      await releaseLock(env, userLockKey, userOwner, userAcquiredAt);
    }

    if (inserted) ranked = true;
  } finally {
    await releaseLock(env, submitLockKey, submitOwner, submitAcquiredAt);
  }

  return {
    type: 'submit',
    accepted: true,
    ranked,
    result: official,
    me,
    day: await getDayStats(env, date),
    board: await getBoard(env, date, puzzle.par),
    puzzle
  };
}

export async function setFlairPref(env: Env, on: boolean): Promise<Profile | null> {
  const name = env.user.name;
  if (!name) return null;
  const lockKey = `lock:user:${name}`;
  const owner = lockOwner(env);
  const acquiredAt = await acquireLock(env, lockKey, owner);
  if (acquiredAt === null) {
    throw new Error('Profile update is busy. Please try again.');
  }
  try {
    await env.kv.hSet(K.user(name), { flair: on ? '1' : '0' });
    return await getProfile(env, name);
  } finally {
    await releaseLock(env, lockKey, owner, acquiredAt);
  }
}

export async function getLeaderboard(env: Env, requestedDate: unknown): Promise<LeaderboardResponse> {
  const date = resolveDate(env, requestedDate);
  const puzzle = await loadPuzzle(env, date);
  const [board, streaks] = await Promise.all([getBoard(env, date, puzzle.par, 25), getStreakBoard(env, 10)]);
  return { type: 'leaderboard', date, day: board.top, streaks };
}

// ---------------------------------------------------------------------------
// Posts and archive
// ---------------------------------------------------------------------------

export async function recordPost(kv: Kv, date: string, postId: string): Promise<void> {
  await kv.hSet(K.dayPost, { [date]: postId });
}

export async function postFor(kv: Kv, date: string): Promise<string | null> {
  return (await kv.hGet(K.dayPost, date)) ?? null;
}

export async function recordStickyComment(kv: Kv, date: string, commentId: string): Promise<void> {
  await kv.hSet(K.dayComment, { [date]: commentId });
}

export async function stickyCommentFor(kv: Kv, date: string): Promise<string | null> {
  return (await kv.hGet(K.dayComment, date)) ?? null;
}

export async function getArchive(env: Env, count = 21): Promise<ArchiveEntry[]> {
  const today = todayKey(env.now());
  const dates = Array.from({ length: Math.max(0, count) }, (_, k) => addDays(today, -k)).filter(
    (date) => dayDiff(EPOCH_DATE, date) >= 0
  );
  if (dates.length === 0) return [];
  const [posts, dayRows] = await Promise.all([env.kv.hGetAll(K.dayPost), env.kv.zRange(K.days, 0, -1)]);
  const knownDays = new Set(dayRows.map((row) => row.member));
  const activeDates = dates.filter((date) => knownDays.has(date));
  if (activeDates.length === 0) return [];
  const puzzles = await Promise.all(activeDates.map((date) => readFrozenPuzzle(env.kv, date)));
  const entries: (ArchiveEntry | null)[] = await Promise.all(
    activeDates.map(async (date, idx): Promise<ArchiveEntry | null> => {
      const p = puzzles[idx];
      if (!p) return null;
      const [solvers, mine] = await Promise.all([
        env.kv.hGet(K.stats(date), 'solvers'),
        env.user.name ? env.kv.hGet(K.results(date), env.user.name) : Promise.resolve(null)
      ]);
      const parsedMine = safeJsonParse<Result>(mine);
      return {
        date,
        number: p.number,
        mutations: p.mutations,
        postId: posts[date] ?? null,
        solvers: Number(solvers ?? 0),
        myStars: parsedMine ? parsedMine.stars : null
      };
    })
  );
  return entries.filter((e): e is ArchiveEntry => e !== null);
}

/** The app's daily recap comment for the previous day. */
export async function recapText(env: Env, date: string): Promise<string | null> {
  const p = await readFrozenPuzzle(env.kv, date);
  if (!p) return null;
  const stats = await getDayStats(env, date);
  if (stats.solvers === 0) return null;
  const rows = await env.kv.zRange(K.board(date), 0, 2);
  const pct = Math.round((stats.parCount / stats.solvers) * 100);
  const lines = [
    `**Yesterday's lab notes (#${p.number})**`,
    '',
    `${stats.solvers} solved it. ${pct}% matched par (${p.par}). ${stats.cleanCount} did it without a single rewind.`
  ];
  if (rows.length) lines.push('', `First to the top of the board: ${rows.map((r) => `u/${r.member}`).join(', ')}.`);
  return lines.join('\n');
}
