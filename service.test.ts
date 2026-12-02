import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, dateToMs } from '../src/shared/engine/date.ts';
import { dayPlan } from '../src/shared/engine/schedule.ts';
import { createMemoryKv } from '../src/shared/memoryKv.ts';
import {
  castVote,
  getArchive,
  getBoard,
  getDayStats,
  getProfile,
  getState,
  getStreakBoard,
  loadPuzzle,
  prepareTomorrow,
  recordStickyComment,
  safeJsonParse,
  setFlairPref,
  stickyCommentFor,
  submit,
  type Env,
  type Kv
} from '../src/shared/service.ts';
import { GENERATOR_VERSION, generatePuzzle } from '../src/shared/engine/generator.ts';
import { RULES_VERSION } from '../src/shared/engine/grid.ts';
import { co, makePuzzle } from './helpers.ts';

function envFor(kv: Kv, name: string | null, date: string, hour = 12): Env {
  return { kv, now: () => dateToMs(date) + hour * 3_600_000, user: { name, avatar: null } };
}

function wrapKv(base: Kv, hooks: Partial<Kv>): Kv {
  return {
    get: hooks.get ?? ((key) => base.get(key)),
    set: hooks.set ?? ((key, value, opts) => base.set(key, value, opts)),
    del: hooks.del ?? ((key) => base.del(key)),
    hGet: hooks.hGet ?? ((key, field) => base.hGet(key, field)),
    hSet: hooks.hSet ?? ((key, values) => base.hSet(key, values)),
    hSetNX: hooks.hSetNX ?? ((key, field, value) => base.hSetNX(key, field, value)),
    hGetAll: hooks.hGetAll ?? ((key) => base.hGetAll(key)),
    hIncrBy: hooks.hIncrBy ?? ((key, field, by) => base.hIncrBy(key, field, by)),
    zAdd: hooks.zAdd ?? ((key, member, score) => base.zAdd(key, member, score)),
    zRem: hooks.zRem ?? ((key, member) => base.zRem(key, member)),
    zRange: hooks.zRange ?? ((key, start, stop, reverse) => base.zRange(key, start, stop, reverse)),
    zRank: hooks.zRank ?? ((key, member) => base.zRank(key, member)),
    zScore: hooks.zScore ?? ((key, member) => base.zScore(key, member))
  };
}

test('state hides the par route until solved', async () => {
  const kv = createMemoryKv();
  const s = await getState(envFor(kv, 'alice', '2026-12-02'), '2026-12-02');
  assert.equal(s.puzzle.solution, undefined);
  assert.equal(s.result, null);
});

test('submit replays the route and ranks only the first solve', async () => {
  const kv = createMemoryKv();
  const date = '2026-12-02';
  const env = envFor(kv, 'alice', date);
  const puzzle = await loadPuzzle(env, date);
  assert.equal(puzzle.generatorVersion, GENERATOR_VERSION);
  const bad = await submit(env, { date, route: 'UUUU', rewinds: 0 });
  assert.equal(bad.accepted, false);

  const good = await submit(env, { date, route: puzzle.solution ?? '', rewinds: 0 });
  assert.equal(good.accepted, true);
  assert.equal(good.ranked, true);
  assert.equal(good.result?.stars, 3);
  assert.equal(good.me?.streak, 1);
  assert.equal(good.day.solvers, 1);

  const again = await submit(env, { date, route: puzzle.solution ?? '', rewinds: 3 });
  assert.equal(again.ranked, false);
  assert.equal(again.day.solvers, 1);
});

test('streak counts consecutive UTC days', async () => {
  const kv = createMemoryKv();
  let date = '2026-12-01';
  let last = 0;
  for (let i = 0; i < 3; i++) {
    const env = envFor(kv, 'bob', date);
    const p = await loadPuzzle(env, date);
    const r = await submit(env, { date, route: p.solution ?? '', rewinds: 1 });
    last = r.me?.streak ?? 0;
    date = addDays(date, 1);
  }
  assert.equal(last, 3);
  // Skipping a day resets the visible streak.
  const later = await getState(envFor(kv, 'bob', addDays(date, 1)), addDays(date, 1));
  assert.equal(later.me?.streak, 0);
});

test('votes decide tomorrow’s community slot, ties go to the first candidate', async () => {
  const kv = createMemoryKv();
  const today = '2026-12-02';
  const tomorrow = addDays(today, 1);
  const plan = dayPlan(tomorrow);
  const second = plan.candidates[1]!;
  await castVote(envFor(kv, 'a', today), second);
  await castVote(envFor(kv, 'b', today), second);
  await castVote(envFor(kv, 'c', today), plan.candidates[0]!);
  const p = await loadPuzzle(envFor(kv, null, tomorrow), tomorrow);
  assert.equal(p.communityPick, second);
  assert.ok(p.mutations.includes(second));
  // Once the puzzle exists, voting is closed.
  const late = await castVote(envFor(kv, 'd', today, 23), plan.candidates[2]!);
  assert.ok('error' in late);
});

test('the future is never served', async () => {
  const kv = createMemoryKv();
  const s = await getState(envFor(kv, null, '2026-12-02'), '2026-12-09');
  assert.equal(s.date, '2026-12-02');
});

test('a puzzle built the day before is the one that gets served', async () => {
  const kv = createMemoryKv();
  const day = '2026-12-07';
  const left = await prepareTomorrow(envFor(kv, null, addDays(day, -1)));
  assert.ok(left >= 0 && left <= dayPlan(day).candidates.length);
  const draftHash = kv.data.hash[`drafts:v${RULES_VERSION}:${day}`];
  assert.ok(draftHash && Object.keys(draftHash).length >= 1);
  const draft = draftHash.none;
  assert.ok(draft);
  const served = await loadPuzzle(envFor(kv, null, day), day);
  assert.equal(JSON.stringify(served), draft);
  assert.equal(JSON.stringify(served), JSON.stringify(generatePuzzle(day)));
  assert.equal(kv.data.hash[`drafts:v${RULES_VERSION}:${day}`], undefined);
});

test('a draft from an older generator is rebuilt before it is served', async () => {
  const kv = createMemoryKv();
  const day = '2026-12-07';
  const oldDraft = { ...generatePuzzle(day) };
  delete oldDraft.generatorVersion;
  kv.data.hash[`drafts:v${RULES_VERSION}:${day}`] = { none: JSON.stringify(oldDraft) };

  await prepareTomorrow(envFor(kv, null, addDays(day, -1)));
  const refreshed = JSON.parse(kv.data.hash[`drafts:v${RULES_VERSION}:${day}`]!.none!) as { generatorVersion?: number };
  assert.equal(refreshed.generatorVersion, GENERATOR_VERSION);
});

test('frozen v8 Rotor puzzles keep their original rules and existing scores', async () => {
  const kv = createMemoryKv();
  const date = '2026-12-08';
  const legacy = makePuzzle({
    v: 8,
    dateKey: date,
    mutations: ['ROTORS'],
    start: co(3, 0),
    cells: [co(3, 2), co(3, 4)],
    exit: co(3, 6),
    rotors: [{ r: 0, c: 0, rot: 1 }],
    par: 6,
    solution: 'RRRRRR'
  });
  const priorResult = {
    date, moves: 6, par: 6, stars: 3, rewinds: 0, clean: true,
    route: 'RRRRRR', at: dateToMs(date) + 60_000
  };
  await kv.set('puzzle:v8:' + date, JSON.stringify(legacy));
  await kv.hSet('results:' + date, { alice: JSON.stringify(priorResult) });
  await kv.hSet('stats:' + date, { solvers: '1', parCount: '1', cleanCount: '1' });
  await kv.hSet('dist:' + date, { '6': '1' });
  await kv.zAdd('board:' + date, 'alice', 600_000_001);

  const alice = await getState(envFor(kv, 'alice', date), date);
  assert.equal(alice.puzzle.v, 8);
  assert.ok(alice.puzzle.mutations.includes('ROTORS'));
  assert.equal(alice.puzzle.solution, 'RRRRRR');
  assert.equal(alice.result?.route, 'RRRRRR');
  assert.equal(alice.day.solvers, 1);
  assert.equal(await kv.get('puzzle:v' + RULES_VERSION + ':' + date), undefined);

  const bob = await getState(envFor(kv, 'bob', date), date);
  assert.equal(bob.puzzle.v, 8);
  assert.equal(bob.puzzle.solution, undefined);
  const solved = await submit(envFor(kv, 'bob', date), { date, route: 'RRRRRR', rewinds: 0 });
  assert.equal(solved.accepted, true);
  assert.equal(solved.ranked, true);
  assert.equal(solved.day.solvers, 2);
  assert.ok(await kv.hGet('results:' + date, 'alice'));
});

test('frozen v9 puzzles are served without regenerating under v10 rules', async () => {
  const kv = createMemoryKv();
  const date = '2026-12-09';
  const legacy = makePuzzle({ v: 9, dateKey: date, mutations: ['PURSUER'], pursuerStart: co(0, 2) });
  await kv.set('puzzle:v9:' + date, JSON.stringify(legacy));
  const loaded = await loadPuzzle(envFor(kv, null, date), date);
  assert.equal(loaded.v, 9);
  assert.ok(loaded.mutations.includes('PURSUER'));
  assert.equal(await kv.get('puzzle:v' + RULES_VERSION + ':' + date), undefined);
});

test('missing frozen puzzle caches never reattach old scores to a regenerated board', async () => {
  const kv = createMemoryKv();
  const date = '2026-12-10';
  await kv.hSet('results:' + date, { alice: JSON.stringify({ date, moves: 6 }) });
  await assert.rejects(
    () => loadPuzzle(envFor(kv, null, date), date),
    /historical scores exist but its puzzle cache is missing/
  );
});

test('getStreakBoard pages through lapsed entries and prunes expired streaks', async () => {
  const kv = createMemoryKv();
  const today = '2026-12-05';
  const env = envFor(kv, null, today);
  for (let i = 1; i <= 35; i++) {
    const name = `lapsed_${i}`;
    await kv.zAdd('streaks', name, 100 - i);
    await kv.hSet(`user:${name}`, { last: '2026-11-01', streak: String(100 - i) });
  }
  await kv.zAdd('streaks', 'active_user', 5);
  await kv.hSet('user:active_user', { last: today, streak: '5' });

  const board = await getStreakBoard(env, 10);
  assert.equal(board.length, 1);
  assert.equal(board[0]?.name, 'active_user');
  assert.equal(board[0]?.streak, 5);
  assert.equal(await kv.zScore('streaks', 'lapsed_1'), undefined, 'expired streak should be pruned');
});

test('sticky thread comment recording and retrieval preserves dedicated reply thread', async () => {
  const kv = createMemoryKv();
  const date = '2026-12-06';
  assert.equal(await stickyCommentFor(kv, date), null);
  await recordStickyComment(kv, date, 't1_sticky123');
  assert.equal(await stickyCommentFor(kv, date), 't1_sticky123');
});

test('getArchive batches lookups across dates', async () => {
  const kv = createMemoryKv();
  const env = envFor(kv, null, '2026-12-05');
  await loadPuzzle(env, '2026-12-05');
  await loadPuzzle(env, '2026-12-04');
  const archive = await getArchive(env, 3);
  assert.equal(archive.length, 2);
});

test('concurrent loadPuzzle cold-cache calls generate once and stale owner cannot delete newer lock', async () => {
  const base = createMemoryKv();
  const date = '2026-12-11';
  const lockKey = `lock:puzzle:${date}`;
  const puzzleKey = `puzzle:v${RULES_VERSION}:${date}`;
  const draftsKey = `drafts:v${RULES_VERSION}:${date}`;

  let lockAcquireCount = 0;
  let puzzleWriteCount = 0;
  let draftDelCount = 0;

  const kv = wrapKv(base, {
    async set(key, value, opts) {
      const res = await base.set(key, value, opts);
      if (key === lockKey && res) lockAcquireCount++;
      if (key === puzzleKey) puzzleWriteCount++;
      return res;
    },
    async hGetAll(key) {
      if (key === `votes:${date}`) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return base.hGetAll(key);
    },
    async del(key) {
      if (key === draftsKey) draftDelCount++;
      return base.del(key);
    }
  });

  const env = envFor(kv, null, date);
  const [p1, p2] = await Promise.all([loadPuzzle(env, date), loadPuzzle(env, date)]);
  assert.deepEqual(p1, p2);
  assert.equal(lockAcquireCount, 1);
  assert.equal(puzzleWriteCount, 1);
  assert.equal(draftDelCount, 1);

  // Simulate lock expiry and takeover by a different owner while loadPuzzle is mid-flight.
  const base2 = createMemoryKv();
  const date2 = '2026-12-12';
  const lockKey2 = `lock:puzzle:${date2}`;
  const draftsKey2 = `drafts:v${RULES_VERSION}:${date2}`;
  let lockDelCount = 0;

  const kv2 = wrapKv(base2, {
    async del(key) {
      if (key === draftsKey2) {
        await base2.del(lockKey2);
        await base2.set(lockKey2, 'fresh-owner', { nx: true, exMs: 30_000 });
      }
      if (key === lockKey2) lockDelCount++;
      return base2.del(key);
    }
  });

  await loadPuzzle(envFor(kv2, null, date2), date2);
  assert.equal(lockDelCount, 0);
  assert.equal(await base2.get(lockKey2), 'fresh-owner');

  // Verify TTL expiry allows a fresh owner to acquire the lock after expiration.
  await base2.set('lock:ttl-check', 'stale-owner', { nx: true, exMs: 5 });
  assert.equal(await base2.set('lock:ttl-check', 'early-contender', { nx: true, exMs: 30_000 }), null);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(await base2.set('lock:ttl-check', 'new-owner', { nx: true, exMs: 30_000 }), 'OK');
});

test('partial submit failure and idempotent retry completes missing updates without double-counting', async () => {
  const base = createMemoryKv();
  const date = '2026-12-13';
  const puzzle = await loadPuzzle(envFor(base, 'alice', date), date);

  // Case 1: Fail after results is written, before stats/board/dist/streaks/profile finish.
  let failStats = true;
  const kvAlice = wrapKv(base, {
    async hIncrBy(key, field, by) {
      if (failStats && (key === `stats:${date}` || key === `dist:${date}`)) {
        throw new Error('simulated KV failure during stats write');
      }
      return base.hIncrBy(key, field, by);
    }
  });

  const envAlice = envFor(kvAlice, 'alice', date);
  await assert.rejects(
    () => submit(envAlice, { date, route: puzzle.solution ?? '', rewinds: 0 }),
    /simulated KV failure/
  );
  failStats = false;
  assert.ok(await base.hGet(`results:${date}`, 'alice'));
  assert.equal((await getDayStats(envAlice, date)).solvers, 0);
  assert.equal((await getBoard(envAlice, date, puzzle.par)).top.length, 0);
  assert.equal((await getProfile(envAlice, 'alice')).solved, 0);
  assert.equal(await base.zScore('streaks', 'alice'), undefined);

  const aliceRetry = await submit(envAlice, { date, route: puzzle.solution ?? '', rewinds: 0 });
  assert.equal(aliceRetry.accepted, true);
  assert.equal(aliceRetry.ranked, true);
  assert.equal(aliceRetry.day.solvers, 1);
  assert.equal(aliceRetry.day.parCount, 1);
  assert.equal(aliceRetry.day.cleanCount, 1);
  assert.equal(aliceRetry.day.dist[String(puzzle.par)], 1);
  assert.equal(aliceRetry.board.top.length, 1);
  assert.equal(aliceRetry.board.top[0]?.name, 'alice');
  assert.equal(aliceRetry.me?.solved, 1);
  assert.equal(aliceRetry.me?.streak, 1);
  assert.equal(await base.zScore('streaks', 'alice'), 1);

  // Case 2: Fail after stats/board/dist are applied, before profile finishes.
  let failProfile = true;
  const kvBob = wrapKv(base, {
    async hSet(key, values) {
      if (failProfile && key === 'user:bob') {
        failProfile = false;
        throw new Error('simulated KV failure during profile write');
      }
      return base.hSet(key, values);
    }
  });

  const envBob = envFor(kvBob, 'bob', date);
  await assert.rejects(
    () => submit(envBob, { date, route: puzzle.solution ?? '', rewinds: 0 }),
    /simulated KV failure/
  );
  assert.equal((await getDayStats(envBob, date)).solvers, 2);
  assert.equal((await getProfile(envBob, 'bob')).solved, 0);

  const bobRetry = await submit(envBob, { date, route: puzzle.solution ?? '', rewinds: 0 });
  assert.equal(bobRetry.accepted, true);
  assert.equal(bobRetry.ranked, true);
  assert.equal(bobRetry.day.solvers, 2);
  assert.equal(bobRetry.day.dist[String(puzzle.par)], 2);
  assert.equal(bobRetry.me?.solved, 1);
  assert.equal(bobRetry.me?.streak, 1);
  assert.equal(await base.zScore('streaks', 'bob'), 1);

  // Subsequent retry does not double-increment stats or profile.
  const bobThird = await submit(envBob, { date, route: puzzle.solution ?? '', rewinds: 0 });
  assert.equal(bobThird.ranked, false);
  assert.equal(bobThird.day.solvers, 2);
  assert.equal(bobThird.me?.solved, 1);
});

test('concurrent submit and setFlairPref do not clobber flair or lose solved/stars increments', async () => {
  const base = createMemoryKv();
  const date = '2026-12-14';
  const puzzle = await loadPuzzle(envFor(base, null, date), date);

  // Order 1: submit acquires user lock first while setFlairPref contends.
  const kv1 = wrapKv(base, {
    async hSet(key, values) {
      if (key === 'user:alice' && 'solved' in values) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return base.hSet(key, values);
    }
  });
  const envAlice = envFor(kv1, 'alice', date);
  const [sub1, flair1] = await Promise.all([
    submit(envAlice, { date, route: puzzle.solution ?? '', rewinds: 0 }),
    setFlairPref(envAlice, true)
  ]);
  assert.equal(sub1.accepted, true);
  assert.equal(flair1?.flair, true);
  const aliceProfile = await getProfile(envAlice, 'alice');
  assert.equal(aliceProfile.flair, true);
  assert.equal(aliceProfile.solved, 1);
  assert.equal(aliceProfile.stars, 3);

  // Order 2: setFlairPref acquires user lock first while submit contends.
  const kv2 = wrapKv(base, {
    async hSet(key, values) {
      if (key === 'user:bob' && 'flair' in values) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return base.hSet(key, values);
    }
  });
  const envBob = envFor(kv2, 'bob', date);
  const [flair2, sub2] = await Promise.all([
    setFlairPref(envBob, true),
    submit(envBob, { date, route: puzzle.solution ?? '', rewinds: 0 })
  ]);
  assert.equal(flair2?.flair, true);
  assert.equal(sub2.accepted, true);
  const bobProfile = await getProfile(envBob, 'bob');
  assert.equal(bobProfile.flair, true);
  assert.equal(bobProfile.solved, 1);
  assert.equal(bobProfile.stars, 3);
});

test('getStreakBoard stops within bounded pages and scans when many lapsed streaks exist', async () => {
  const base = createMemoryKv();
  const today = '2026-12-15';

  for (let i = 1; i <= 250; i++) {
    const name = `lapsed_${i}`;
    await base.zAdd('streaks', name, 1000 - i);
    await base.hSet(`user:${name}`, { last: '2026-11-01', streak: String(1000 - i) });
  }
  await base.zAdd('streaks', 'active_bottom', 1);
  await base.hSet('user:active_bottom', { last: today, streak: '1' });

  let zRangeCalls = 0;
  let scannedUsers = 0;
  const kv = wrapKv(base, {
    async zRange(key, start, stop, reverse) {
      if (key === 'streaks') zRangeCalls++;
      return base.zRange(key, start, stop, reverse);
    },
    async hGet(key, field) {
      if (key.startsWith('user:') && field === 'last') scannedUsers++;
      return base.hGet(key, field);
    }
  });

  const board = await getStreakBoard(envFor(kv, null, today), 10);
  assert.equal(board.length, 0);
  assert.ok(zRangeCalls <= 5, `expected <= 5 pages, got ${zRangeCalls}`);
  assert.ok(scannedUsers <= 200, `expected <= 200 scanned users, got ${scannedUsers}`);
  assert.equal(zRangeCalls, 5);
  assert.equal(scannedUsers, 150);
  assert.equal(await base.zScore('streaks', 'lapsed_1'), undefined);
  assert.equal(await base.zScore('streaks', 'active_bottom'), 1);
});

test('getArchive skips puzzle:v* reads for pre-epoch or non-indexed dates', async () => {
  const base = createMemoryKv();
  const today = '2026-01-03';
  await loadPuzzle(envFor(base, null, today), today);
  // Even if a pre-epoch date is present in the days index, getArchive must ignore it.
  await base.zAdd('days', '2025-12-31', 0);

  const puzzleGetKeys: string[] = [];
  const kv = wrapKv(base, {
    async get(key) {
      if (key.startsWith('puzzle:v')) puzzleGetKeys.push(key);
      return base.get(key);
    }
  });

  const archive = await getArchive(envFor(kv, null, today), 10);
  assert.equal(archive.length, 1);
  assert.equal(archive[0]?.date, '2026-01-03');
  assert.ok(puzzleGetKeys.length > 0);
  assert.ok(
    puzzleGetKeys.every((key) => key.endsWith(':2026-01-03')),
    `unexpected puzzle reads: ${puzzleGetKeys.join(', ')}`
  );
});

test('safeJsonParse resilience: corrupted JSON in results or drafts does not crash getState, getArchive, loadPuzzle, or prepareTomorrow', async () => {
  assert.equal(safeJsonParse('{corrupted'), null);

  const kv = createMemoryKv();
  const date = '2026-12-16';
  await loadPuzzle(envFor(kv, null, date), date);
  await kv.hSet(`results:${date}`, { alice: '{not-valid-json' });

  const state = await getState(envFor(kv, 'alice', date), date);
  assert.equal(state.result, null);
  assert.equal(state.puzzle.solution, undefined);

  const archive = await getArchive(envFor(kv, 'alice', date), 3);
  assert.equal(archive.length, 1);
  assert.equal(archive[0]?.date, date);
  assert.equal(archive[0]?.myStars, null);

  const tomorrow = addDays(date, 1);
  await kv.hSet(`drafts:v${RULES_VERSION}:${tomorrow}`, { none: '{corrupted-draft-json' });
  await prepareTomorrow(envFor(kv, null, date));
  const rebuilt = safeJsonParse<{ generatorVersion?: number }>(
    await kv.hGet(`drafts:v${RULES_VERSION}:${tomorrow}`, 'none')
  );
  assert.equal(rebuilt?.generatorVersion, GENERATOR_VERSION);

  const dayAfter = addDays(tomorrow, 1);
  await kv.hSet(`drafts:v${RULES_VERSION}:${dayAfter}`, { none: '{corrupted-draft-json' });
  const loaded = await loadPuzzle(envFor(kv, null, dayAfter), dayAfter);
  assert.equal(loaded.dateKey, dayAfter);
});
