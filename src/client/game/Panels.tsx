import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ArchiveEntry, BoardEntry, DayStats, LeaderboardResponse, Profile, Result, StreakEntry, VoteInfo } from '../../shared/api.ts';
import { padNumber, prettyDate } from '../../shared/engine/date.ts';
import { MUTATIONS } from '../../shared/engine/mutations.ts';
import type { MutationId, Puzzle } from '../../shared/engine/types.ts';
import { verdict } from '../../shared/scoring.ts';
import { courierWaypoints } from '../../shared/engine/forecast.ts';
import { colOf, parseActions, rowOf, toIdx } from '../../shared/engine/grid.ts';
import { replay } from '../../shared/engine/sim.ts';
import { compileWorld } from '../../shared/engine/world.ts';
import { clientNow } from '../lib/api.ts';
import { MutationGlyph } from './icons.tsx';

export function Stars({ n, size = 22 }: { n: number; size?: number }) {
  return (
    <span className="stars" aria-label={`${n} of 3`}>
      {[0, 1, 2].map((k) => (
        <svg key={k} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" className={k < n ? 'star on' : 'star'} />
        </svg>
      ))}
    </span>
  );
}

export function Countdown({ at }: { at: number }) {
  const [now, setNow] = useState(clientNow());
  useEffect(() => {
    const t = window.setInterval(() => setNow(clientNow()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  const ms = Math.max(0, at - now);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return <span>{h > 0 ? `${h}h ${m}m` : `${m}m`}</span>;
}

function ordinal(n: number): string {
  const t = n % 100;
  if (t >= 11 && t <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

export function Histogram({ day, par, mine }: { day: DayStats; par: number; mine: number | null }) {
  const keys = Object.keys(day.dist)
    .map(Number)
    .filter((k) => day.dist[String(k)])
    .sort((a, b) => a - b);
  if (keys.length === 0) return null;
  const lo = Math.min(par, ...keys);
  const hi = Math.max(...keys, mine ?? 0, lo + 7);
  const span: number[] = [];
  for (let k = lo; k <= Math.min(hi, lo + 14); k++) span.push(k);
  const max = Math.max(...span.map((k) => day.dist[String(k)] ?? 0), 1);
  return (
    <figure className="histo">
      <figcaption>
        How {day.solvers === 1 ? 'the 1 solver' : `the ${day.solvers} solvers`} did
      </figcaption>
      <div className="histo-bars">
        {span.map((k) => {
          const v = day.dist[String(k)] ?? 0;
          return (
            <div key={k} className={`hb${k === mine ? ' mine' : ''}${k === par ? ' par' : ''}`}>
              <span className="hb-n">{v || ''}</span>
              <span className="hb-bar" style={{ height: `${Math.max(v ? 8 : 2, (v / max) * 100)}%` }} />
              <span className="hb-k">{k}</span>
            </div>
          );
        })}
      </div>
    </figure>
  );
}

export function BoardRows({ rows, me }: { rows: BoardEntry[]; me: string | null }) {
  if (rows.length === 0) return <p className="muted">Nobody has solved this one yet.</p>;
  return (
    <ol className="ranks">
      {rows.map((r) => (
        <li key={r.name} className={r.name === me ? 'me' : undefined}>
          <span className="rk">{r.rank}</span>
          {r.avatar ? <img src={r.avatar} alt="" className="av" /> : <span className="av blank" />}
          <span className="nm">u/{r.name}</span>
          <span className="mv">{r.moves}</span>
          <span className="rw" title="undos and restarts">
            {r.rewinds === 0 ? 'clean' : `${r.rewinds} rw`}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function StreakRows({ rows, me }: { rows: StreakEntry[]; me: string | null }) {
  if (rows.length === 0) return <p className="muted">No streaks running yet.</p>;
  return (
    <ol className="ranks">
      {rows.map((r) => (
        <li key={r.name} className={r.name === me ? 'me' : undefined}>
          <span className="rk">{r.rank}</span>
          {r.avatar ? <img src={r.avatar} alt="" className="av" /> : <span className="av blank" />}
          <span className="nm">u/{r.name}</span>
          <span className="mv">{r.streak}</span>
          <span className="rw">days</span>
        </li>
      ))}
    </ol>
  );
}

export function Vote({ vote, onVote, busy }: { vote: VoteInfo; onVote: (m: MutationId) => void; busy: boolean }) {
  const total = Object.values(vote.tallies).reduce((a, b) => a + b, 0);
  return (
    <section className="vote">
      <h3>Splice tomorrow’s mutation</h3>
      <p className="muted">
        {vote.open ? 'The most votes by midnight UTC goes into tomorrow’s puzzle.' : 'Voting has closed for tomorrow.'}
      </p>
      <div className="vote-options">
        {vote.candidates.map((m) => {
          const v = vote.tallies[m] ?? 0;
          const share = total ? Math.round((v / total) * 100) : 0;
          const mine = vote.mine === m;
          return (
            <button
              key={m}
              type="button"
              className={`vote-opt${mine ? ' mine' : ''}`}
              disabled={!vote.open || busy}
              onClick={() => onVote(m)}
              style={{ ['--mut' as string]: MUTATIONS[m].ink, ['--share' as string]: `${vote.mine ? share : 0}%` }}
              aria-pressed={mine}
            >
              <span className="vo-fill" />
              <MutationGlyph id={m} size={18} />
              <span className="vo-name">{MUTATIONS[m].name}</span>
              {vote.mine && <span className="vo-pct">{share}%</span>}
              <span className="vo-short">{MUTATIONS[m].short}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** The route you took, traced over the starting board. */
export function RouteMap({ puzzle, route }: { puzzle: Puzzle; route: string }) {
  const actions = parseActions(route) ?? [];
  const w = compileWorld(puzzle);
  const r = replay(w, actions);
  const at = (i: number): string => `${colOf(i) * 10 + 5},${rowOf(i) * 10 + 5}`;
  const segments: number[][] = [];
  let seg: number[] = [w.start];
  const jumps: [number, number][] = [];
  for (const evs of r.events) {
    for (const p of courierWaypoints(evs)) {
      if (p.jump) {
        jumps.push([seg[seg.length - 1] as number, p.to]);
        segments.push(seg);
        seg = [p.to];
      } else seg.push(p.to);
    }
  }
  segments.push(seg);
  return (
    <svg className="route-map" viewBox="-2 -2 74 74" role="img" aria-label="Your route">
      <rect x="-1" y="-1" width="72" height="72" rx="3" className="rm-plate" />
      {puzzle.grid.map((row, rr) =>
        row.split('').map((ch, cc) =>
          ch === '#' ? (
            <rect key={`${rr}-${cc}`} x={cc * 10 + 1} y={rr * 10 + 1} width="8" height="8" rx="1.5" className="rm-wall" />
          ) : (
            <circle key={`${rr}-${cc}`} cx={cc * 10 + 5} cy={rr * 10 + 5} r="3.3" className="rm-well" />
          )
        )
      )}
      <rect x={colOf(toIdx(puzzle.exit)) * 10 + 2} y={rowOf(toIdx(puzzle.exit)) * 10 + 2} width="6" height="6" rx="1" className="rm-exit" />
      {jumps.map(([a, b], k) => (
        <polyline key={`j${k}`} points={`${at(a)} ${at(b)}`} className="rm-jump" />
      ))}
      {segments.map((sg, k) => (
        <polyline key={k} points={sg.map(at).join(' ')} className="rm-path" />
      ))}
      <circle cx={colOf(w.start) * 10 + 5} cy={rowOf(w.start) * 10 + 5} r="2.6" className="rm-start" />
    </svg>
  );
}

type ResultProps = {
  puzzle: Puzzle;
  result: Result;
  practice: boolean;
  official: Result | null;
  me: Profile | null;
  day: DayStats;
  myRank: number | null;
  vote: VoteInfo | null;
  nextAt: number;
  loggedIn: boolean;
  onVote: (m: MutationId) => void;
  voting: boolean;
  onComment: () => void;
  onCopy: () => void;
  onWatchPar: () => void;
  onPractice: () => void;
  onLogin: () => void;
  onRanks: () => void;
};


function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function downloadResultCard(svg: SVGSVGElement | null, number: number): void {
  if (!svg) return;
  const source = new XMLSerializer().serializeToString(svg);
  const svgBlob = new Blob([source], { type: 'image/svg+xml;charset=utf-8' });
  const svgUrl = URL.createObjectURL(svgBlob);
  const baseName = `mutator-${padNumber(number)}-result`;

  const saveFallback = (): void => {
    downloadBlob(svgBlob, `${baseName}.svg`);
    URL.revokeObjectURL(svgUrl);
  };

  const image = new Image();
  image.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 630;
    const context = canvas.getContext('2d');
    if (!context) {
      saveFallback();
      return;
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    try {
      canvas.toBlob((png) => {
        if (png) downloadBlob(png, `${baseName}.png`);
        else downloadBlob(svgBlob, `${baseName}.svg`);
        URL.revokeObjectURL(svgUrl);
      }, 'image/png');
    } catch {
      saveFallback();
    }
  };
  image.onerror = saveFallback;
  image.src = svgUrl;
}

export function ResultPanel(p: ResultProps) {
  const r = p.result;
  const cardRef = useRef<SVGSVGElement>(null);
  const saveCard = (): void => downloadResultCard(cardRef.current, p.puzzle.number);
  const mutationGap = 18;
  const mutationCount = Math.max(p.puzzle.mutations.length, 1);
  const mutationChipWidth = Math.min(326, (1040 - mutationGap * (mutationCount - 1)) / mutationCount);
  const mutationRowWidth = mutationCount * mutationChipWidth + mutationGap * (mutationCount - 1);

  return (
    <div className="result">
      <figure className="result-share">
        <svg
          ref={cardRef}
          className="result-card-art"
          width="1200"
          height="630"
          viewBox="0 0 1200 630"
          role="img"
          aria-label={`MUTATOR puzzle ${p.puzzle.number}: ${r.moves} moves, par ${r.par}, ${r.stars} stars.`}
          xmlns="http://www.w3.org/2000/svg"
        >
          <rect width="1200" height="630" fill="#3d45c2" />
          <circle cx="1090" cy="55" r="220" fill="#ffffff" fillOpacity=".07" />
          <circle cx="80" cy="610" r="175" fill="#171b73" fillOpacity=".12" />
          <rect x="28" y="28" width="1144" height="574" rx="14" fill="#f7f8fc" />

          <text x="84" y="112" fill="#1d1b45" fontFamily="Arial, sans-serif" fontSize="58" fontWeight="900" letterSpacing="-2">MUTATOR</text>
          <text x="86" y="154" fill="#565a83" fontFamily="Arial, sans-serif" fontSize="22" fontWeight="700">
            DAILY PLATE #{padNumber(p.puzzle.number)} · {prettyDate(p.puzzle.dateKey).toUpperCase()}
          </text>
          <path d="M84 184H1116" stroke="#d6dbef" strokeWidth="2" />

          <text
            x="220"
            y="350"
            textAnchor="middle"
            fill="#3d45c2"
            fontFamily="Arial, sans-serif"
            fontSize={r.moves >= 1000 ? 112 : r.moves >= 100 ? 142 : r.moves >= 10 ? 164 : 184}
            fontWeight="900"
            letterSpacing="-5"
          >{r.moves}</text>
          <text x="220" y="402" textAnchor="middle" fill="#565a83" fontFamily="Arial, sans-serif" fontSize="23" fontWeight="800" letterSpacing="4">MOVES</text>

          <path d="M405 218V464" stroke="#d6dbef" strokeWidth="3" />
          <text x="562" y="260" textAnchor="middle" fill="#565a83" fontFamily="Arial, sans-serif" fontSize="23" fontWeight="800" letterSpacing="3">PAR</text>
          <text x="562" y="354" textAnchor="middle" fill="#1d1b45" fontFamily="Arial, sans-serif" fontSize="104" fontWeight="900">{r.par}</text>
          <text x="562" y="411" textAnchor="middle" fill="#3d45c2" fontFamily="Arial, sans-serif" fontSize="24" fontWeight="800">{verdict(r.moves, r.par, r.clean).toUpperCase()}</text>
          <g transform="translate(512 458)">
            {[0, 1, 2].map((k) => (
              <circle key={k} cx={k * 38 + 12} cy="0" r="12" fill={k < r.stars ? "#f2b200" : "none"} stroke="#8a6500" strokeWidth="3" />
            ))}
          </g>

          <path d="M720 218V464" stroke="#d6dbef" strokeWidth="3" />
          <rect x="760" y="220" width="356" height="252" rx="18" fill="#eef0fb" />
          <text x="938" y="270" textAnchor="middle" fill="#565a83" fontFamily="Arial, sans-serif" fontSize="18" fontWeight="800" letterSpacing="2">THE ROUTE</text>
          <path d="M870 352H890 M970 352H1002" fill="none" stroke="#aab2d4" strokeWidth="6" strokeLinecap="round" />

          <circle cx="835" cy="352" r="36" fill="#fff0bd" stroke="#c58b00" strokeWidth="4" />
          <rect x="823" y="337" width="24" height="31" rx="4" fill="#f2b200" stroke="#8a6500" strokeWidth="3" />
          <rect x="830" y="330" width="10" height="8" rx="2" fill="#8a6500" />
          <path d="M838 341L829 354H837L832 364L844 349H836Z" fill="#ffffff" />

          <circle cx="930" cy="352" r="36" fill="#fff0bd" stroke="#c58b00" strokeWidth="4" />
          <rect x="918" y="337" width="24" height="31" rx="4" fill="#f2b200" stroke="#8a6500" strokeWidth="3" />
          <rect x="925" y="330" width="10" height="8" rx="2" fill="#8a6500" />
          <path d="M933 341L924 354H932L927 364L939 349H931Z" fill="#ffffff" />

          <rect x="1010" y="306" width="58" height="92" rx="8" fill="#25235a" stroke="#3d45c2" strokeWidth="4" />
          <rect x="1019" y="315" width="40" height="83" rx="4" fill="#3d45c2" />
          <path d="M1033 354H1050 M1043 346L1051 354L1043 362" fill="none" stroke="#ffffff" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="1027" cy="354" r="3" fill="#f2b200" />

          <path d="M84 486H1116" stroke="#d6dbef" strokeWidth="2" />
          <text x="600" y="510" textAnchor="middle" fill="#565a83" fontFamily="Arial, sans-serif" fontSize="14" fontWeight="800" letterSpacing="2">TODAY'S MUTATIONS</text>
          {p.puzzle.mutations.map((m, i) => (
            <g
              key={m}
              transform={`translate(${(1200 - mutationRowWidth) / 2 + i * (mutationChipWidth + mutationGap)} 522)`}
            >
              <rect width={mutationChipWidth} height="48" rx="7" fill="#ffffff" stroke="#d6dbef" strokeWidth="2" />
              <rect width="10" height="48" rx="5" fill={MUTATIONS[m].ink} />
              <text
                x="26"
                y="31"
                textLength={Math.max(24, mutationChipWidth - 46)}
                lengthAdjust="spacingAndGlyphs"
                fill="#1d1b45"
                fontFamily="Arial, sans-serif"
                fontSize="21"
                fontWeight="700"
              >{MUTATIONS[m].name}</text>
            </g>
          ))}
          <text x="1116" y="589" textAnchor="end" fill="#565a83" fontFamily="Arial, sans-serif" fontSize="14" fontWeight="700" letterSpacing="1.8">TWO CELLS. ONE EXIT.</text>
        </svg>
        <figcaption className="result-share-caption">Your MUTATOR result, ready to save and share.</figcaption>
      </figure>
      <p className="result-line">
        {r.moves} moves against a par of {r.par}
        {r.rewinds === 0 ? ', with no undos.' : `, with ${r.rewinds} ${r.rewinds === 1 ? 'undo' : 'undos'}.`}
        {p.myRank ? ` ${ordinal(p.myRank)} of ${p.day.solvers} today.` : ''}
      </p>
      <RouteMap puzzle={p.puzzle} route={r.route} />

      {p.practice && p.official && (
        <p className="note">
          Practice run. Your counted result today is {p.official.moves} moves.
        </p>
      )}

      {p.me && p.me.streak > 0 && (
        <p className="streak-line">
          <strong>{p.me.streak}</strong>-day streak{p.me.best > p.me.streak ? `. Your best is ${p.me.best}.` : '.'}
        </p>
      )}
      {!p.loggedIn && (
        <button type="button" className="btn ghost" onClick={p.onLogin}>
          Log in to keep a streak
        </button>
      )}

      <Histogram day={p.day} par={r.par} mine={p.official?.moves ?? r.moves} />

      <div className="result-actions">
        <button type="button" className="btn ghost" onClick={saveCard}>
          Save result image
        </button>
        {p.loggedIn ? (
          <button type="button" className="btn" onClick={p.onComment}>
            Post my result as a comment
          </button>
        ) : (
          <button type="button" className="btn" onClick={p.onCopy}>
            Copy result
          </button>
        )}
        {p.loggedIn && (
          <button type="button" className="btn ghost" onClick={p.onCopy}>
            Copy result
          </button>
        )}
      </div>
      <div className="result-links">
        <button type="button" className="link-btn" onClick={p.onWatchPar}>
          Watch a par route
        </button>
        <button type="button" className="link-btn" onClick={p.onPractice}>
          Play again for practice
        </button>
        <button type="button" className="link-btn" onClick={p.onRanks}>
          See today’s scores
        </button>
      </div>

      {p.vote && <Vote vote={p.vote} onVote={p.onVote} busy={p.voting} />}

      <p className="muted next-in">
        Puzzle #{padNumber(p.puzzle.number + 1)} unlocks in <Countdown at={p.nextAt} />.
      </p>
    </div>
  );
}

export function RanksPanel({ data, me, loading }: { data: LeaderboardResponse | null; me: string | null; loading: boolean }) {
  const [tab, setTab] = useState<'day' | 'streak'>('day');
  return (
    <div className="ranks-panel">
      <div className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'day'} onClick={() => setTab('day')}>
          This puzzle
        </button>
        <button type="button" role="tab" aria-selected={tab === 'streak'} onClick={() => setTab('streak')}>
          Streaks
        </button>
      </div>
      {loading && !data ? <p className="muted">Loading…</p> : null}
      {data && tab === 'day' && <BoardRows rows={data.day} me={me} />}
      {data && tab === 'streak' && <StreakRows rows={data.streaks} me={me} />}
      <p className="muted small">Ranked by moves, then fewest undos and restarts, then who finished first.</p>
    </div>
  );
}

type YouProps = { me: Profile | null; flairBusy: boolean; onFlair: (on: boolean) => void; loggedIn: boolean; children?: ReactNode };

export function YouPanel({ me, flairBusy, onFlair, loggedIn, children }: YouProps) {
  if (!me || !loggedIn)
    return (
      <div className="you">
        <p className="you-line">Log in on Reddit to keep your record and a streak.</p>
        {children}
      </div>
    );
  return (
    <div className="you">
      {me.solved === 0 ? (
        <p className="you-line">Nothing solved yet. Your record starts with today’s plate.</p>
      ) : (
        <p className="you-line">
          You have solved <b>{me.solved}</b> {me.solved === 1 ? 'plate' : 'plates'}, <b>{me.parCount}</b> of them on par.{' '}
          {me.streak > 0 ? (
            <>
              Your streak is <b>{me.streak}</b> {me.streak === 1 ? 'day' : 'days'}
              {me.best > me.streak ? <>, and your best was {me.best}.</> : ', your best yet.'}
            </>
          ) : (
            <>No streak running. Your best was {me.best} {me.best === 1 ? 'day' : 'days'}.</>
          )}
        </p>
      )}
      <label className="toggle">
        <input type="checkbox" checked={me.flair} disabled={flairBusy} onChange={(e) => onFlair(e.target.checked)} />
        <span>Show my streak as user flair in this community</span>
      </label>
      {children}
    </div>
  );
}

export function ArchivePanel({ days, current, onOpen }: { days: ArchiveEntry[] | null; current: string; onOpen: (d: ArchiveEntry) => void }) {
  if (!days) return <p className="muted">Loading…</p>;
  if (days.length === 0) return <p className="muted">No earlier puzzles yet.</p>;
  return (
    <ul className="archive">
      {days.map((d) => (
        <li key={d.date}>
          <button type="button" onClick={() => onOpen(d)} disabled={d.date === current}>
            <span className="ar-no">#{padNumber(d.number)}</span>
            <span className="ar-date">{prettyDate(d.date)}</span>
            <span className="ar-muts">
              {d.mutations.map((m) => (
                <span key={m} style={{ color: MUTATIONS[m].ink }} title={MUTATIONS[m].name}>
                  <MutationGlyph id={m} size={15} />
                </span>
              ))}
            </span>
            <span className="ar-me">{d.myStars ? <Stars n={d.myStars} size={12} /> : d.date === current ? 'open' : 'unplayed'}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
