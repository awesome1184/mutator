import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, dateToMs } from '../src/shared/engine/date.ts';
import { dayPlan } from '../src/shared/engine/schedule.ts';
import { createMemoryKv } from '../src/shared/memoryKv.ts';
import { castVote, getArchive, getStreakBoard, getState, loadPuzzle, prepareTomorrow, recordStickyComment, stickyCommentFor, submit, type Env } from '../src/shared/service.ts';
import { GENERATOR_VERSION, generatePuzzle } from '../src/shared/engine/generator.ts';
import { RULES_VERSION } from '../src/shared/engine/grid.ts';
import { co, makePuzzle } from './helpers.ts';

function envFor(kv: ReturnType<typeof createMemoryKv>, name: string | null, date: string, hour = 12): Env {
  return { kv, now: () => dateToMs(date) + hour * 3_600_000, user: { name, avatar: null } };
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
  assert.equal(left, dayPlan(day).candidates.length);
  const draft = kv.data.hash[`drafts:v${RULES_VERSION}:${day}`]?.none;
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
