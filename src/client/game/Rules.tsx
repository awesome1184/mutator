import { ALL_MUTATIONS, MUTATIONS } from '../../shared/engine/mutations.ts';
import type { MutationId, Puzzle } from '../../shared/engine/types.ts';
import { DIR_ARROW } from '../../shared/engine/grid.ts';
import { interactionNotes } from '../../shared/engine/interactions.ts';
import { Tape } from './Tape.tsx';

export function Rules({ puzzle, seen, ranked = true }: { puzzle: Puzzle; seen: MutationId[]; ranked?: boolean }) {
  const notes = interactionNotes(puzzle.mutations);

  return (
    <div className="rules">
      <p className="lede">Collect two energy cells, then reach the exit. Every plate mixes in a different set of rules.</p>

      <h3>Today’s rules</h3>
      {puzzle.mutations.map((id, k) => (
        <section className="rule" key={id}>
          <Tape id={id} index={k} compact voted={puzzle.communityPick === id} />
          <p>{MUTATIONS[id].short}</p>
          {id === 'INFECTION' && (
            <p className="muted small">Today’s blight spread order: {puzzle.blightOrder.map((d) => DIR_ARROW[d]).join(' ')}</p>
          )}
        </section>
      ))}

      <h3>Controls</h3>
      <dl className="keys">
        <dt>Move</dt>
        <dd>Tap a neighbouring well, swipe, or use the arrow keys or WASD.</dd>
        <dt>Hold</dt>
        <dd>Press Space or the middle control. You stay still, but the board takes its turn.</dd>
        <dt>Undo</dt>
        <dd>Press Z to undo or R to restart. Both are free, but they count toward your score.</dd>
        <dt>Inspect</dt>
        <dd>Hover over a well, or press and hold it, to see what is there.</dd>
      </dl>
      <p className="small muted">Invalid moves do not use a turn. {ranked ? 'Your first solve of the day is the result that counts.' : 'Infinite Mode runs are unranked and do not affect your daily result.'}</p>

      <h3>All mutation rules</h3>
      <p className="small muted">
        Mutations you have solved a puzzle with: {seen.length} of {ALL_MUTATIONS.length}.
      </p>
      <ul className="mutation-guide">
        {ALL_MUTATIONS.map((id) => (
          <li key={id} className={seen.includes(id) ? 'got' : undefined}>
            <span className="mutation-guide-ink" style={{ background: MUTATIONS[id].ink }} />
            <div>
              <strong>{MUTATIONS[id].name}</strong>
              <p>{MUTATIONS[id].short}</p>
            </div>
            {seen.includes(id) && <span className="mutation-seen" aria-label="Solved with this mutation">✓</span>}
          </li>
        ))}
      </ul>

      <h3>Advanced tips</h3>
      <p className="small muted">The details below matter when planning around timing or combining mutations.</p>
      {puzzle.mutations.map((id) => (
        <section className="advanced-rule" key={id}>
          <strong>{MUTATIONS[id].name}</strong>
          <p className="tip">{MUTATIONS[id].tip}</p>
          <details>
            <summary>Exact rule and timing</summary>
            <p>{MUTATIONS[id].rule}</p>
          </details>
        </section>
      ))}

      {notes.length > 0 && (
        <section className="advanced-interactions">
          <h4>Specific interactions today</h4>
          <ul className="notes">
            {notes.map((n) => (
              <li key={n.pair.join('+')}>
                <b>{MUTATIONS[n.pair[0]].name} + {MUTATIONS[n.pair[1]].name}.</b>{' '}
                {n.text}
              </li>
            ))}
          </ul>
        </section>
      )}

      <details className="advanced-order">
        <summary>What happens during a turn</summary>
        <ol className="turn-order">
          <li>You move.</li>
          <li>The echo repeats your previous move and the drone mirrors this one.</li>
          <li>Your tile acts: portal, belt, vent, prism, spring, then ice.</li>
          <li>Charged cells push or pull, then magnets pull.</li>
          <li>Gravity pulls, and the tether snaps you back.</li>
          <li>The pursuer advances one step toward you, if present.</li>
          <li>The board updates: orbits, afterimage, cracks, blight, gears, shuttles, then the exit hatch.</li>
        </ol>
      </details>
    </div>
  );
}
