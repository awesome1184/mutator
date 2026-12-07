import './styles.css';
import '@fontsource-variable/archivo/standard.css';
import '@fontsource-variable/archivo/standard-italic.css';

import { StrictMode, useEffect, useState, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { context, requestExpandedMode } from '@devvit/web/client';
import { padNumber, prettyDate } from '../shared/engine/date.ts';
import { MUTATIONS } from '../shared/engine/mutations.ts';
import { TIERS } from '../shared/engine/schedule.ts';

import { getApi, type SplashResponse } from './lib/api.ts';
import { Difficulty } from './game/Difficulty.tsx';
import { MutationInteraction, Tape } from './game/Tape.tsx';
import { Stars } from './game/Panels.tsx';
import { Wordmark } from './game/Wordmark.tsx';

function requestedDate(): string | undefined {
  const fromPost = context?.postData?.date;
  if (typeof fromPost === 'string') return fromPost;
  return new URLSearchParams(window.location.search).get('date') ?? undefined;
}

/**
 * A small, deliberately unmodified board that teaches the game's core loop:
 * collect both energy cells, then reach the exit. The route is illustrative,
 * deterministic, and independent of today's mutation pair.
 */
function DemoPlate() {
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  // Keep every well and the Courier safely inside the clipped notepad,
  // including the folded top-right corner and the lower/right edges.
  const grid = [60, 150, 240, 330, 420];
  const route = 'M60 240 L150 240 L240 240 L240 150 L240 60 L330 60 L420 60 L420 150 L420 240 L420 330 L420 420';
  return (
    <div className="demo-preview">
      <svg className="demo-plate" viewBox="0 0 500 500" role="img" aria-label="A small board where the Courier collects two energy cells and reaches the exit.">
        <defs>
          <clipPath id="demo-paper-clip">
            <path d="M18 18H448L482 52V482H18Z" />
          </clipPath>
        </defs>
        <path d="M18 18H448L482 52V482H18Z" className="demo-frame" />
        <g clipPath="url(#demo-paper-clip)">
          {Array.from({ length: 25 }, (_, i) => {
            const x = grid[i % 5];
            const y = grid[Math.floor(i / 5)];
            return <circle key={i} cx={x} cy={y} r="32" className="demo-well" />;
          })}
          <path d={route} className="demo-route" />
          <text x="60" y="300" textAnchor="middle" className="demo-label">START</text>

        <g className="demo-cell">
          <rect x="220" y="216" width="40" height="48" rx="7" />
          <path d="M244 223L231 243h9l-4 14 17-22h-10z" />
          {!reducedMotion && (
            <animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.18;0.22;0.96;1" dur="8.4s" repeatCount="indefinite" />
          )}
        </g>
        <g className="demo-cell">
          <rect x="400" y="36" width="40" height="48" rx="7" />
          <path d="M424 43L411 63h9l-4 14 17-22h-10z" />
          {!reducedMotion && (
            <animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.58;0.62;0.96;1" dur="8.4s" repeatCount="indefinite" />
          )}
        </g>

        <g className="demo-exit">
          <rect x="393" y="393" width="54" height="54" rx="7" />
          <path d="M408 435V414a12 12 0 0124 0v21" />
          <circle cx="426" cy="424" r="2.5" />
        </g>
        <text x="420" y="465" textAnchor="middle" className="demo-label">EXIT</text>

        <g className="demo-courier" transform={reducedMotion ? 'translate(60 240)' : undefined}>
          <circle r="31" className="demo-courier-ring">
            {!reducedMotion && <animate attributeName="r" values="29;32;29" dur="1.5s" repeatCount="indefinite" />}
          </circle>
          <circle r="24" className="demo-courier-core" />
          <path d="M-7 0L0 -10L7 0" className="demo-courier-mark" />
          {!reducedMotion && (
            <animateMotion
              dur="8.4s"
              repeatCount="indefinite"
              calcMode="paced"
              rotate="auto"
              path={route}
            />
          )}
        </g>
        </g>
      </svg>
      <p className="demo-caption">THE BASIC LOOP · NO MUTATIONS</p>
    </div>
  );
}

function Splash() {
  const [data, setData] = useState<SplashResponse | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    void getApi()
      .then((api) => api.splash(requestedDate()))
      .then(setData)
      .catch(() => setError(true));
  }, []);

  const open = (e: MouseEvent<HTMLButtonElement>): void => {
    requestExpandedMode(e.nativeEvent, 'game', { title: 'MUTATOR' });
  };

  const p = data?.puzzle;
  const tier = p ? TIERS[p.weekday] : undefined;
  const pctPar = data && data.solvers > 0 ? Math.round((data.parCount / data.solvers) * 100) : null;
  return (
    <main className="splash">
      <header className="sp-head">
        {p ? <Wordmark weekday={p.weekday} ink={MUTATIONS[p.mutations[0] ?? 'GRAVITY'].ink} /> : <h1 className="wordmark">MUTATOR</h1>}
        {p && (
          <p className="issue">
            <span className="issue-no">#{padNumber(p.number)}</span>
            <span className="issue-date">{prettyDate(p.dateKey)}</span>
            {tier && <Difficulty tier={tier.id} label={tier.label} />}
          </p>
        )}
      </header>

      {p ? (
        <div className="sp-body">
          <DemoPlate />
          <div className="sp-copy">
            <div className="sp-intro">
              <p className="sp-kicker">THE DAILY GRID PUZZLE</p>
              <p className="sp-headline">Two cells. One exit.</p>
            </div>
            <div className="tapes">
              {p.mutations.map((m, k) => (
                <Tape key={m} id={m} index={k} voted={p.communityPick === m} />
              ))}
            </div>
            <MutationInteraction mutations={p.mutations} compact />
            <p className="sp-stats">
              Par {p.par}. {data?.solvers ? `${data.solvers} solved so far` : 'Nobody has solved it yet'}
              {pctPar !== null ? `, ${pctPar}% of them on par.` : '.'}
            </p>
          </div>
        </div>
      ) : (
        <div className="sp-body sp-wait">{error ? <p>Couldn’t load today’s plate. Tap play to try again.</p> : <p>Loading today’s plate…</p>}</div>
      )}

      <footer className="sp-foot">
        {data?.stars ? (
          <span className="sp-me">
            <Stars n={data.stars} size={14} /> solved
            {data.streak > 1 ? `, ${data.streak} days running` : ''}
          </span>
        ) : data && data.streak > 0 ? (
          <span className="sp-me">{data.streak}-day streak. Keep it going.</span>
        ) : (
          <span className="sp-me">A new plate every day at 00:00 UTC.</span>
        )}
        <button type="button" className="pad play" onClick={open}>
          {data?.stars ? 'See results' : data?.date && data.date !== data.today ? 'Play this day' : 'Play'}
        </button>
      </footer>
    </main>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <Splash />
  </StrictMode>
);
