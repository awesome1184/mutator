import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateInfinitePuzzle, publicPuzzle } from '../src/shared/engine/generator.ts';
import { chebyshev, idx } from '../src/shared/engine/grid.ts';
import { createMemoryKv } from '../src/shared/memoryKv.ts';
import { postFor, recordPost, safeJsonParse } from '../src/shared/service.ts';

function readRepoFile(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

test('service helpers: safeJsonParse handles null, empty, malformed, and valid JSON', () => {
  assert.equal(safeJsonParse<{ stars: number }>(null), null);
  assert.equal(safeJsonParse<{ stars: number }>(undefined), null);
  assert.equal(safeJsonParse<{ stars: number }>(''), null);
  assert.equal(safeJsonParse<{ stars: number }>('{not valid json'), null);
  assert.deepEqual(safeJsonParse<{ stars: number }>('{"stars":3}'), { stars: 3 });
});

test('service helpers: postFor returns mapped postId for a date and null when absent', async () => {
  const kv = createMemoryKv();
  assert.equal(await postFor(kv, '2026-12-02'), null);
  await recordPost(kv, '2026-12-02', 't3_abc123');
  assert.equal(await postFor(kv, '2026-12-02'), 't3_abc123');
});

test('api routes: readJson returns 400 on malformed JSON and /comment resolves postFor(env.kv, date)', () => {
  const src = readRepoFile('src/server/routes/api.ts');

  // readJson helper catches malformed JSON and returns { ok: false }
  assert.match(
    src,
    /async function readJson<T>\([\s\S]*?await c\.req\.json<[\s\S]*?return \{ ok: true, value: value as T \}[\s\S]*?catch[\s\S]*?return \{ ok: false \}/
  );

  // All JSON POST handlers reject invalid JSON with HTTP 400
  for (const route of ['/submit', '/vote', '/flair']) {
    const routeStart = src.indexOf(`api.post('${route}'`);
    assert.ok(routeStart >= 0, `expected route ${route}`);
    const routeSlice = src.slice(routeStart, routeStart + 300);
    assert.match(routeSlice, /await readJson<[^>]+>\(c\)/);
    assert.match(routeSlice, /if \(!parsed\.ok\) return fail\(c, 'Invalid JSON body\.', 400\)/);
  }

  // /splash and /comment use safeJsonParse instead of unguarded JSON.parse
  assert.equal(src.includes('JSON.parse('), false);
  assert.match(src, /safeJsonParse<\{ stars: number \}>\(raw\)/);

  // /comment uses requestedDate(c) and postFor(env.kv, date) when resolving the target post
  const commentStart = src.indexOf("api.post('/comment'");
  assert.ok(commentStart >= 0, 'expected /comment route');
  const commentSlice = src.slice(commentStart);
  assert.match(commentSlice, /const date = resolveDate\(env, requestedDate\(c\)\)/);
  assert.match(commentSlice, /safeJsonParse<\{ moves: number; par: number; clean: boolean; route: string \}>\(raw\)/);
  assert.match(commentSlice, /const mappedPostId = await postFor\(env\.kv, date\)/);
  assert.match(commentSlice, /const targetPostId = mappedPostId \?\? \(!postDate \|\| postDate === date \? postId : undefined\)/);
});

test('infinite worker: imports publicPuzzle and strips solution from posted result', () => {
  const src = readRepoFile('src/client/workers/infinite.worker.ts');
  assert.match(src, /import \{[^}]*\bpublicPuzzle\b[^}]*\} from '\.\.\/\.\.\/shared\/engine\/generator\.[jt]s'/);
  assert.match(src, /workerScope\.postMessage\(\{\s*type:\s*'result',\s*id:\s*request\.id,\s*puzzle:\s*publicPuzzle\(puzzle\)\s*\}\)/);

  const generated = generateInfinitePuzzle('warmup', 1, 'worker-strip-test');
  assert.ok(typeof generated.solution === 'string' && generated.solution.length > 0);
  const stripped = publicPuzzle(generated);
  assert.equal(stripped.solution, undefined);
  assert.equal(stripped.par, generated.par);
});

test('client game: removes runOnMainThread and cleans up worker timeout, onmessageerror, and loadInfinite state', () => {
  const src = readRepoFile('src/client/game.tsx');

  // Main-thread fallback is gone
  assert.equal(src.includes('runOnMainThread'), false);

  // Worker timeout, error handlers, and termination cleanup exist
  assert.match(src, /const INFINITE_WORKER_TIMEOUT_MS = \d[\d_]*;/);
  assert.match(src, /window\.setTimeout\([\s\S]*?INFINITE_WORKER_TIMEOUT_MS\s*\)/);
  assert.match(src, /worker\.onmessageerror\s*=/);
  assert.match(src, /worker\.terminate\(\)/);
  assert.match(src, /window\.clearTimeout\(timer\)/);

  // loadInfinite snapshots sheet, restores it in catch, and resets generatingInfinite in finally
  const loadStart = src.indexOf('const loadInfinite =');
  assert.ok(loadStart >= 0, 'expected loadInfinite');
  const loadEnd = src.indexOf('const returnToDaily =', loadStart);
  assert.ok(loadEnd > loadStart, 'expected returnToDaily after loadInfinite');
  const loadSlice = src.slice(loadStart, loadEnd);

  assert.match(loadSlice, /dailySnapshotRef\.current = \{ puzzle, practice, lastResult, sheet \}/);
  assert.match(loadSlice, /catch\s*\([^)]*\)\s*\{[\s\S]*?const priorSheet = dailySnapshotRef\.current\?\.sheet \?\? 'infinite';[\s\S]*?setSheet\(priorSheet\);/);
  assert.match(loadSlice, /finally\s*\{[\s\S]*?setGeneratingInfinite\(false\)/);
});

test('grid chebyshev: computes wraparound distance on the 7x7 torus when wrap is true', () => {
  // Horizontal edge wrap: (0,0) -> (0,6) is 6 without wrap, 1 with wrap
  assert.equal(chebyshev(idx(0, 0), idx(0, 6)), 6);
  assert.equal(chebyshev(idx(0, 0), idx(0, 6), true), 1);

  // Diagonal opposite corners: (0,0) <-> (6,6) and (6,0) <-> (0,6) are distance 1 with wrap
  assert.equal(chebyshev(idx(0, 0), idx(6, 6), false), 6);
  assert.equal(chebyshev(idx(0, 0), idx(6, 6), true), 1);
  assert.equal(chebyshev(idx(6, 0), idx(0, 6), true), 1);

  // Mid-span wrap: (3,0) -> (3,4) is 4 without wrap, 3 (max torus 1D distance) with wrap
  assert.equal(chebyshev(idx(3, 0), idx(3, 4), false), 4);
  assert.equal(chebyshev(idx(3, 0), idx(3, 4), true), 3);

  // Distances <= N/2 are unchanged by wrap
  assert.equal(chebyshev(idx(0, 0), idx(3, 3), false), 3);
  assert.equal(chebyshev(idx(0, 0), idx(3, 3), true), 3);

  // Same cell is distance 0
  assert.equal(chebyshev(idx(2, 5), idx(2, 5), true), 0);
});
