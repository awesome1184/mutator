import { test } from 'node:test';
import assert from 'node:assert/strict';
import { difficultyOf, naiveMoves } from '../src/shared/engine/difficulty.ts';
import { initialState } from '../src/shared/engine/sim.ts';
import { solve } from '../src/shared/engine/solver.ts';
import { compileWorld } from '../src/shared/engine/world.ts';
import { co, makePuzzle, walls } from './helpers.ts';

test('a straight walk is easy: every reference player matches par', () => {
  const w = compileWorld(makePuzzle({ mutations: [] }));
  const par = solve(w).par;
  assert.equal(par, 6);
  assert.equal(naiveMoves(w, initialState(w), 1, 20), 6);
  assert.equal(difficultyOf(w, initialState(w), par), 0);
});

test('a single errand (a plate for a door) is easy to figure out', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['BLAST_DOORS'],
      grid: walls([0, 5], [1, 5]),
      exit: co(0, 6),
      doors: [co(1, 6)],
      plates: [co(6, 0)],
      start: co(3, 3),
      cells: [co(3, 4), co(3, 2)]
    })
  );
  const par = solve(w).par;
  assert.ok(difficultyOf(w, initialState(w), par) <= 1);
});

test('the naive player is deterministic', () => {
  const w = compileWorld(makePuzzle({ mutations: ['GRAVITY'], start: co(0, 0), cells: [co(6, 6), co(0, 6)], exit: co(6, 0) }));
  const par = solve(w).par;
  assert.equal(difficultyOf(w, initialState(w), par), difficultyOf(w, initialState(w), par));
});

test('waiting one move at a closed phase gate does not inflate difficulty', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['PHASE_GATES'],
      grid: walls([0, 3], [1, 3], [2, 3], [4, 3], [5, 3], [6, 3]),
      start: co(3, 2),
      cells: [co(3, 4), co(3, 5)],
      exit: co(3, 6),
      gates: [{ r: 3, c: 3, polarity: 0 }]
    })
  );
  const par = solve(w).par;
  assert.equal(par, 5);
  assert.equal(naiveMoves(w, initialState(w), 1, 20), 5);
  assert.equal(difficultyOf(w, initialState(w), par), 0);
});

test('low-charge planner avoids zero-charge dead states and reaches chargers', () => {
  const w = compileWorld(
    makePuzzle({
      mutations: ['LOW_CHARGE'],
      start: co(3, 0),
      cells: [co(3, 3), co(3, 5)],
      exit: co(3, 6),
      chargers: [co(3, 2)],
      charge: 2
    })
  );
  const par = solve(w).par;
  assert.equal(par, 6);
  assert.equal(naiveMoves(w, initialState(w), 2, 20), 6);
  assert.equal(difficultyOf(w, initialState(w), par), 0);
});
