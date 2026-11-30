import { useState } from 'react';

const STEPS = [
  {
    kicker: '01 · MOVE',
    title: 'Move the Courier',
    body: 'Tap a neighbouring well, swipe the plate, or use the arrow keys or WASD. Every valid move advances the world, not just the Courier.',
    note: 'Space or Hold waits for one move while the board keeps moving.'
  },
  {
    kicker: '02 · COLLECT',
    title: 'Pick up both energy cells',
    body: 'Move onto both yellow cells. Some mutations make them orbit, flee, push you away, or pull you closer, so the obvious route may not stay obvious.',
    note: 'The counter under the plate tracks how many cells you have.'
  },
  {
    kicker: '03 · ESCAPE',
    title: 'Reach the open exit',
    body: 'Once both cells are collected, the exit unlocks. Step onto it to finish. Par is the fewest moves needed to solve that exact puzzle.',
    note: 'Undo and Restart are free. They are still counted as tie-breakers.'
  },
  {
    kicker: '04 · ADAPT',
    title: 'Every plate changes the rules',
    body: 'Each daily puzzle combines two mutations, or three on Anomaly days. Read the tape labels, inspect the forecast, and plan around the way those rules interact.',
    note: 'The route shown here is only an example. Mutations can change the board and the path completely.'
  }
] as const;

function AnimatedPlate({ step }: { step: number }) {
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  const route = 'M42 201 L95 201 L148 201 L148 148 L148 95 L201 95 L254 95 L307 95 L360 95 L360 148 L360 201 L360 254 L360 307 L360 360';
  const staticCourier = ['translate(42 201)', 'translate(148 201)', 'translate(360 360)', 'translate(201 148)'][step] ?? 'translate(42 201)';
  const firstCellCollected = reducedMotion && step >= 1;
  const secondCellCollected = reducedMotion && step >= 2;
  const exitUnlocked = reducedMotion && step >= 2;

  return (
    <div className="tutorial-visual" data-step={step}>
      <p className="tutorial-visual-label">THE BASIC LOOP · ANIMATED</p>
      <svg
        className="tutorial-plate"
        viewBox="0 0 420 420"
        role="img"
        aria-label="An animated example: the Courier moves across a seven by seven board, collects two energy cells, and reaches the exit."
      >
        <path d="M16 16H376L404 44V404H16Z" className="tutorial-plate-frame" />
        {Array.from({ length: 49 }, (_, i) => (
          <circle
            key={i}
            cx={42 + (i % 7) * 53}
            cy={42 + Math.floor(i / 7) * 53}
            r="18"
            className="tutorial-well"
          />
        ))}
        <path d={route} className="tutorial-route" />
        <text x="42" y="244" textAnchor="middle" className="tutorial-board-label">START</text>
        <text x="360" y="395" textAnchor="middle" className="tutorial-board-label">EXIT</text>

        <g className={firstCellCollected ? 'tutorial-cell collected' : 'tutorial-cell'} transform="translate(148 201)">
          <rect x="-13" y="-16" width="26" height="32" rx="5" />
          <path d="M3 -12L-7 2h7l-3 12 13-18H3z" />
          {!reducedMotion && (
            <animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.14;0.18;0.96;1" dur="8.4s" repeatCount="indefinite" />
          )}
        </g>
        <g className={secondCellCollected ? 'tutorial-cell collected' : 'tutorial-cell'} transform="translate(254 95)">
          <rect x="-13" y="-16" width="26" height="32" rx="5" />
          <path d="M3 -12L-7 2h7l-3 12 13-18H3z" />
          {!reducedMotion && (
            <animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.44;0.49;0.96;1" dur="8.4s" repeatCount="indefinite" />
          )}
        </g>

        <g className="tutorial-exit" transform="translate(360 360)">
          <rect x="-22" y="-22" width="44" height="44" rx="6" />
          <path d="M-11 13V-5a11 11 0 0 1 22 0v18" className="tutorial-exit-door" />
          <circle cx="7" cy="5" r="2.3" className="tutorial-exit-dot" />
          <g className={exitUnlocked ? 'tutorial-exit-lock is-hidden' : 'tutorial-exit-lock'}>
            <rect x="-6" y="-3" width="12" height="11" rx="2" />
            <path d="M-3 -3v-5a3 3 0 0 1 6 0v5" />
            {!reducedMotion && (
              <animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.47;0.53;0.96;1" dur="8.4s" repeatCount="indefinite" />
            )}
          </g>
          <g className={exitUnlocked ? 'tutorial-exit-open is-visible' : 'tutorial-exit-open'}>
            <path d="M-11 13V-5a11 11 0 0 1 22 0v18" className="tutorial-exit-door" />
            {!reducedMotion && (
              <animate attributeName="opacity" values="0;0;1;1;0" keyTimes="0;0.48;0.54;0.96;1" dur="8.4s" repeatCount="indefinite" />
            )}
          </g>
        </g>

        {step === 0 && <circle cx="42" cy="201" r="27" className="tutorial-focus-ring" />}
        {step === 1 && (
          <>
            <circle cx="148" cy="201" r="24" className="tutorial-focus-ring" />
            <circle cx="254" cy="95" r="24" className="tutorial-focus-ring" />
          </>
        )}
        {step === 2 && <circle cx="360" cy="360" r="30" className="tutorial-focus-ring" />}
        {step === 3 && (
          <g className="tutorial-mutation-markers">
            <circle cx="95" cy="307" r="17" />
            <path d="M95 297v20m-7-7 7 7 7-7" />
            <circle cx="201" cy="148" r="17" />
            <path d="M192 148a9 9 0 0 1 18 0M196 148a5 5 0 0 0 10 0" />
          </g>
        )}

        <g className="tutorial-courier" transform={reducedMotion ? staticCourier : undefined}>
          <circle r="22" className="tutorial-courier-ring" />
          <circle r="16" className="tutorial-courier-core" />
          <path d="M-5 1L0 -7L5 1" className="tutorial-courier-mark" />
          {!reducedMotion && (
            <animateMotion
              dur="8.4s"
              repeatCount="indefinite"
              calcMode="linear"
              path={route}
            />
          )}
        </g>
      </svg>
      <p className="tutorial-visual-caption">Illustrative route · mutations can change the path</p>
    </div>
  );
}

export function Tutorial({ onClose, onOpenRules }: { onClose: () => void; onOpenRules: () => void }) {
  const [step, setStep] = useState(0);
  const lesson = STEPS[step] ?? STEPS[0]!;

  return (
    <section className="guided-tutorial" aria-label="How to play MUTATOR">
      <div className="tutorial-layout">
        <AnimatedPlate step={step} />
        <div className="tutorial-copy" aria-live="polite">
          <div className="tutorial-meta">
            <span>{lesson.kicker}</span>
            <span>{step + 1} / {STEPS.length}</span>
          </div>
          <div className="tutorial-progress" aria-hidden="true">
            {STEPS.map((item, i) => <span key={item.kicker} className={i <= step ? 'active' : undefined} />)}
          </div>
          <h3 className="tutorial-title">{lesson.title}</h3>
          <p className="tutorial-body">{lesson.body}</p>
          <p className="tutorial-note">{lesson.note}</p>
          {step === 3 && (
            <div className="tutorial-mutation-examples">
              <div>
                <span className="tutorial-swatch gravity" />
                <span><strong>Gravity</strong><small>Pulls you in a direction that can change.</small></span>
              </div>
              <div>
                <span className="tutorial-swatch portals" />
                <span><strong>Portals</strong><small>Move you to a partner elsewhere on the plate.</small></span>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="tutorial-actions">
        <button type="button" className="btn ghost" onClick={() => setStep((current) => Math.max(0, current - 1))} disabled={step === 0}>
          Back
        </button>
        <button type="button" className="btn" onClick={() => step === STEPS.length - 1 ? onClose() : setStep((current) => Math.min(STEPS.length - 1, current + 1))}>
          {step === STEPS.length - 1 ? 'Start playing' : 'Next step'}
        </button>
        <button type="button" className="link-btn tutorial-rules-link" onClick={onOpenRules}>
          All rules and mutations
        </button>
      </div>
    </section>
  );
}
