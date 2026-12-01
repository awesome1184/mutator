import './styles.css';
import '@fontsource-variable/archivo/standard.css';
import '@fontsource-variable/archivo/standard-italic.css';

import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { context, navigateToPost, showLoginPrompt, showToast } from '@devvit/web/client';
import type { ArchiveEntry, LeaderboardResponse, Result, StateResponse, SubmitResponse } from '../shared/api.ts';
import { padNumber, prettyDate } from '../shared/engine/date.ts';
import { previewActions } from '../shared/engine/forecast.ts';
import { parseActions } from '../shared/engine/grid.ts';
import { MUTATIONS } from '../shared/engine/mutations.ts';
import { TIERS } from '../shared/engine/schedule.ts';
import type { GenerationProgress } from '../shared/engine/generator.ts';
import type { Action, MutationId, Puzzle, StepEvent, TierId } from '../shared/engine/types.ts';
import { shareText } from '../shared/scoring.ts';
import { getApi, STANDALONE } from './lib/api.ts';
import { play, isMuted, setMuted } from './lib/sound.ts';
import { drop, load, save } from './lib/storage.ts';
import { Board, PAINT_INK } from './game/Board.tsx';
import { Gauge } from './game/Gauge.tsx';
import { MutationInteraction, Tape } from './game/Tape.tsx';
import { Difficulty } from './game/Difficulty.tsx';
import { Wordmark } from './game/Wordmark.tsx';
import { Controls } from './game/Controls.tsx';
import { Forecast } from './game/Forecast.tsx';
import { SoundGlyph } from './game/icons.tsx';
import { ArchivePanel, RanksPanel, ResultPanel, YouPanel } from './game/Panels.tsx';
import { Rules } from './game/Rules.tsx';
import { Tutorial } from './game/Tutorial.tsx';
import { Sheet } from './game/Sheet.tsx';
import { useGame } from './game/useGame.ts';
import InfiniteWorker from './workers/infinite.worker.ts?worker&inline';

type SheetId = 'tutorial' | 'rules' | 'ranks' | 'you' | 'past' | 'result' | 'infinite' | null;
type PendingSolve = { date: string; route: string; rewinds: number };
const pendingKey = (date: string): string => `mutator-pending-solve:${date}`;

function requestedDate(): string | undefined {
  const fromPost = context?.postData?.date;
  if (typeof fromPost === 'string') return fromPost;
  const q = new URLSearchParams(window.location.search).get('date');
  return q ?? undefined;
}

function infiniteSeed(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
}

type InfiniteWorkerRequest = { id: number; tier: TierId; index: number; seed: string };
type InfiniteWorkerResponse =
  | { type: 'progress'; id: number; progress: GenerationProgress }
  | { type: 'result'; id: number; puzzle: Puzzle }
  | { type: 'error'; id: number; message: string };

type InfiniteWorkerTask = { promise: Promise<Puzzle>; cancel: () => void };

function startInfiniteWorker(
  request: InfiniteWorkerRequest,
  onProgress: (progress: GenerationProgress) => void
): InfiniteWorkerTask {
  let settled = false;
  let receivedMessage = false;
  let worker: Worker | null = null;
  let fallbackTimer = 0;
  let resolveResult: (puzzle: Puzzle) => void = () => undefined;
  let rejectResult: (error: Error) => void = () => undefined;
  const promise = new Promise<Puzzle>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const finish = (complete: () => void): void => {
    if (settled) return;
    settled = true;
    window.clearTimeout(fallbackTimer);
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      worker = null;
    }
    complete();
  };

  const runOnMainThread = (): void => {
    if (settled) return;
    fallbackTimer = window.setTimeout(() => {
      void import('../shared/engine/generator.ts')
        .then(({ generateInfinitePuzzle }) => {
          if (settled) return;
          const puzzle = generateInfinitePuzzle(request.tier, request.index, request.seed, onProgress);
          finish(() => resolveResult(puzzle));
        })
        .catch((error) => {
          finish(() => rejectResult(error instanceof Error ? error : new Error(String(error))));
        });
    }, 20);
  };

  try {
    worker = new InfiniteWorker();
    worker.onmessage = (event: MessageEvent<InfiniteWorkerResponse>): void => {
      receivedMessage = true;
      const message = event.data;
      if (message.id !== request.id) return;
      if (message.type === 'progress') {
        onProgress(message.progress);
      } else if (message.type === 'result') {
        finish(() => resolveResult(message.puzzle));
      } else {
        finish(() => rejectResult(new Error(message.message)));
      }
    };
    worker.onerror = (event: ErrorEvent): void => {
      if (!receivedMessage) {
        worker?.terminate();
        worker = null;
        runOnMainThread();
        return;
      }
      finish(() => rejectResult(new Error(event.message || 'The puzzle generator worker stopped unexpectedly.')));
    };
    worker.postMessage(request);
  } catch {
    worker?.terminate();
    worker = null;
    runOnMainThread();
  }

  return {
    promise,
    cancel: () => finish(() => rejectResult(new Error('Puzzle generation cancelled.')))
  };
}

function buzz(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // not supported
  }
}

function RingsGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="3.5 2.5" />
      <path d="M12 16V8M8.5 11.5L12 8l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function soundFor(events: StepEvent[], drained = false): void {
  if (events.some((e) => e.t === 'solved')) return play('win');
  if (drained) return play('drained');
  if (events.some((e) => e.t === 'charge')) return play('charge');
  if (events.some((e) => e.t === 'ride')) return play('ride');
  if (events.some((e) => e.t === 'collect')) return play('cell');
  if (events.some((e) => e.t === 'portal')) return play('warp');
  if (events.some((e) => e.t === 'spring')) return play('spring');
  if (events.some((e) => e.t === 'unlock' || e.t === 'key')) return play('unlock');
  if (events.some((e) => e.t === 'mud' || e.t === 'stuck')) return play('squelch');
  if (events.some((e) => e.t === 'doors')) return play('door');
  if (events.some((e) => e.t === 'collapse')) return play('crack');
  if (events.some((e) => e.t === 'conveyor' || e.t === 'vent' || e.t === 'magnet' || e.t === 'repel' || e.t === 'attract')) return play('push');
  if (events.some((e) => e.t === 'gravity')) return play('fall');
  play('step');
}

function App() {
  const [data, setData] = useState<StateResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [date, setDate] = useState<string | undefined>(requestedDate);

  const loadState = useCallback(async (d?: string) => {
    setError(null);
    try {
      const api = await getApi();
      // Let the loading screen paint before a puzzle is generated in the page.
      if (STANDALONE) await new Promise((r) => window.setTimeout(r, 40));
      const s = await api.state(d);
      setData(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadState(date);
  }, [date, loadState]);

  if (error) {
    return (
      <main className="app center">
        <div className="loading">
          <p>The puzzle didn’t load: {error}</p>
          <button type="button" className="btn" onClick={() => void loadState(date)}>
            Try again
          </button>
        </div>
      </main>
    );
  }
  if (!data) {
    return (
      <main className="app center">
        <div className="loading" aria-live="polite">
          <PlateMark />
          <p>Preparing today’s plate…</p>
        </div>
      </main>
    );
  }
  return <Game key={data.date} initial={data} onOpenDate={setDate} />;
}

function PlateMark() {
  return (
    <svg className="plate-mark" width="64" height="64" viewBox="0 0 64 64" aria-hidden="true">
      <path d="M6 6h44l8 8v44H6z" className="pm-plate" />
      {[0, 1, 2].map((r) =>
        [0, 1, 2].map((c) => <circle key={`${r}${c}`} cx={18 + c * 14} cy={18 + r * 14} r="5" className={r === 1 && c === 1 ? 'pm-me' : 'pm-well'} />)
      )}
    </svg>
  );
}

function Game({ initial, onOpenDate }: { initial: StateResponse; onOpenDate: (d: string) => void }) {
  const [data, setData] = useState(initial);
  const [puzzle, setPuzzle] = useState<Puzzle>(initial.puzzle);
  const [sheet, setSheet] = useState<SheetId>(initial.result ? 'result' : null);
  const [practice, setPractice] = useState(!!initial.result);
  const [lastResult, setLastResult] = useState<Result | null>(initial.result);
  const [submitting, setSubmitting] = useState(false);
  const [voting, setVoting] = useState(false);
  const [ranks, setRanks] = useState<LeaderboardResponse | null>(null);
  const [past, setPast] = useState<ArchiveEntry[] | null>(null);
  const [focus, setFocus] = useState<Action | null>(null);
  const [expandedMutation, setExpandedMutation] = useState<MutationId | null>(null);
  const [muted, setMutedState] = useState(isMuted());
  const [showLandings, setShowLandings] = useState(load('mutator-landings', true));
  const [hintSeen, setHintSeen] = useState(load('mutator-hint-seen', false));
  const [replaying, setReplaying] = useState(false);
  const [flairBusy, setFlairBusy] = useState(false);
  const [info, setInfo] = useState<string | null>(null);
  const [infinite, setInfinite] = useState<{ tier: TierId; index: number } | null>(null);
  const [infiniteResult, setInfiniteResult] = useState<{ moves: number; rewinds: number } | null>(null);
  const [generatingInfinite, setGeneratingInfinite] = useState(false);
  const [infiniteProgress, setInfiniteProgress] = useState<GenerationProgress>({ phase: 'building' });
  const reducedMotion = useMemo(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false, []);
  const loggedIn = !!data.user.name;
  const solvedOfficially = !!data.result;

  const onSolved = useCallback(
    async (route: string, rewinds: number) => {
      if (infinite) {
        setInfiniteResult({ moves: route.length, rewinds });
        return;
      }
      // Preserve the route before any network call: login can reload the WebView
      // and a transient request failure must not destroy an anonymous solve.
      if (!loggedIn && !practice && !STANDALONE) {
        save(pendingKey(data.date), { date: data.date, route, rewinds } satisfies PendingSolve);
      }
      setSubmitting(true);
      try {
        const api = await getApi();
        const res: SubmitResponse = await api.submit({ date: data.date, route, rewinds });
        if (!res.accepted || !res.result) {
          showToast(res.error ?? 'That solve was not accepted.');
          return;
        }
        setData((d) => ({
          ...d,
          me: res.me ?? d.me,
          day: res.day,
          board: res.board,
          result: res.ranked || !d.result ? res.result : d.result
        }));
        if (res.puzzle) setPuzzle(res.puzzle);
        setLastResult(res.ranked ? res.result : { ...res.result, moves: route.length, rewinds, clean: rewinds === 0, route });
        window.setTimeout(() => setSheet('result'), reducedMotion ? 400 : 1500);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'Could not save your solve.');
      } finally {
        setSubmitting(false);
      }
    },
    [data.date, reducedMotion, infinite, loggedIn, practice]
  );

  const game = useGame(puzzle, practice, onSolved);
  const { world, run, state } = game;
  const previews = useMemo(() => previewActions(world, state), [world, state]);
  const pendingUploadRef = useRef<string | null>(null);

  useEffect(() => {
    if (!loggedIn || infinite || STANDALONE) return;
    const key = pendingKey(data.date);
    if (data.result) {
      drop(key);
      return;
    }
    const pending = load<PendingSolve | null>(key, null);
    if (!pending || pending.date !== data.date || pendingUploadRef.current === data.date) return;

    pendingUploadRef.current = data.date;
    void (async () => {
      let uploaded = false;
      try {
        const api = await getApi();
        const res: SubmitResponse = await api.submit({
          date: pending.date,
          route: pending.route,
          rewinds: pending.rewinds
        });
        if (!res.accepted || !res.result) {
          showToast(res.error ?? 'Your saved solve could not be submitted yet.');
          return;
        }

        // Only delete the local recovery record after server confirmation.
        drop(key);
        const actions = parseActions(pending.route);
        if (actions) game.load(actions, pending.rewinds);
        setData((d) => ({
          ...d,
          me: res.me ?? d.me,
          day: res.day,
          board: res.board,
          result: res.result
        }));
        setLastResult(res.result);
        setPractice(true);
        setSheet('result');
        showToast('Your solve was saved to your account.');
        uploaded = true;
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Could not save your pending solve.');
      } finally {
        if (!uploaded) pendingUploadRef.current = null;
      }
    })();
  }, [loggedIn, data.date, data.result, infinite, game.load]);
  const infiniteGenerationRef = useRef(0);
  const infiniteWorkerRef = useRef<InfiniteWorkerTask | null>(null);
  const dailySnapshotRef = useRef<{ puzzle: Puzzle; practice: boolean; lastResult: Result | null; sheet: SheetId } | null>(null);

  useEffect(() => () => {
    infiniteGenerationRef.current++;
    infiniteWorkerRef.current?.cancel();
    infiniteWorkerRef.current = null;
  }, []);

  const loadInfinite = async (tier: TierId, index: number): Promise<void> => {
    if (generatingInfinite) return;
    const generationId = ++infiniteGenerationRef.current;
    const enteringFromDaily = infinite === null;
    if (enteringFromDaily) dailySnapshotRef.current = { puzzle, practice, lastResult, sheet };
    setGeneratingInfinite(true);
    setInfiniteProgress({ phase: 'building' });
    setSheet(null);
    // Let the loading card paint before the worker begins its search.
    await new Promise<void>((resolve) => window.setTimeout(resolve, 40));
    if (generationId !== infiniteGenerationRef.current) return;
    try {
      const task = startInfiniteWorker(
        { id: generationId, tier, index, seed: infiniteSeed() },
        (progress) => {
          if (generationId === infiniteGenerationRef.current) setInfiniteProgress(progress);
        }
      );
      infiniteWorkerRef.current = task;
      const nextPuzzle = await task.promise;
      if (infiniteWorkerRef.current === task) infiniteWorkerRef.current = null;
      if (generationId !== infiniteGenerationRef.current) return;
      setInfinite({ tier, index });
      setPuzzle(nextPuzzle);
      setPractice(false);
      setLastResult(null);
      setInfiniteResult(null);
      setExpandedMutation(null);
      setFocus(null);
      setInfo(null);
      setReplaying(false);
    } catch (e) {
      if (generationId === infiniteGenerationRef.current) {
        infiniteWorkerRef.current = null;
        if (enteringFromDaily) dailySnapshotRef.current = null;
        showToast(e instanceof Error ? e.message : 'Could not generate an Infinite Mode puzzle.');
      }
    } finally {
      if (generationId === infiniteGenerationRef.current) setGeneratingInfinite(false);
    }
  };

  const returnToDaily = (): void => {
    infiniteGenerationRef.current++;
    infiniteWorkerRef.current?.cancel();
    infiniteWorkerRef.current = null;
    const daily = dailySnapshotRef.current;
    dailySnapshotRef.current = null;
    setInfinite(null);
    setPuzzle(daily?.puzzle ?? initial.puzzle);
    setPractice(daily?.practice ?? !!initial.result);
    setLastResult(daily ? daily.lastResult : initial.result);
    setInfiniteResult(null);
    setGeneratingInfinite(false);
    setExpandedMutation(null);
    setFocus(null);
    setInfo(null);
    setReplaying(false);
    setSheet(daily ? daily.sheet : initial.result ? 'result' : null);
  };

  const act = useCallback(
    (a: Action) => {
      if (state.solved || replaying || sheet || generatingInfinite) return;
      if (expandedMutation) setExpandedMutation(null);
      const res = game.move(a);
      if (!res.ok) {
        play('bump');
        buzz(12);
      } else {
        soundFor(res.events, world.has.LOW_CHARGE === true && !!res.state && res.state.charge <= 0 && !res.state.solved);
        if (res.events.some((e) => e.t === 'solved')) buzz([20, 40, 20, 40, 60]);
        else if (res.events.some((e) => e.t === 'collect')) buzz([10, 30, 10]);
      }
      if (!hintSeen && res.ok) {
        setHintSeen(true);
        save('mutator-hint-seen', true);
      }
    },
    [state.solved, replaying, sheet, game, hintSeen, generatingInfinite, expandedMutation]
  );

  const undo = useCallback(() => {
    if (replaying || generatingInfinite) return;
    if (game.undo()) play('undo');
  }, [game, replaying, generatingInfinite]);
  const restart = useCallback(() => {
    if (replaying || generatingInfinite) return;
    if (game.restart()) {
      if (infinite) setInfiniteResult(null);
      play('undo');
    }
  }, [game, replaying, generatingInfinite, infinite]);

  // Keyboard.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && expandedMutation) {
        setExpandedMutation(null);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (sheet) return;
      const k = e.key.toLowerCase();
      const map: Record<string, Action> = { arrowup: 'U', w: 'U', arrowdown: 'D', s: 'D', arrowleft: 'L', a: 'L', arrowright: 'R', d: 'R', ' ': 'W', '.': 'W' };
      const a = map[k];
      if (a) {
        e.preventDefault();
        act(a);
      } else if (k === 'z' || k === 'backspace' || k === 'u') {
        e.preventDefault();
        undo();
      } else if (k === 'r') {
        restart();
      } else if (k === '?') {
        setSheet('rules');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [act, undo, restart, sheet, expandedMutation]);

  // Sheets that need data.
  useEffect(() => {
    if (sheet === 'ranks') {
      void getApi()
        .then((api) => api.leaderboard(data.date))
        .then(setRanks)
        .catch(() => setRanks(null));
    }
    if (sheet === 'past') {
      void getApi()
        .then((api) => api.archive())
        .then((r) => setPast(r.days))
        .catch(() => setPast([]));
    }
  }, [sheet, data.date]);

  const watchPar = (): void => {
    const route = parseActions(puzzle.solution ?? '');
    if (!route) return;
    setSheet(null);
    setPractice(true);
    setReplaying(true);
    game.load([]);
    let k = 0;
    const tick = (): void => {
      k++;
      game.load(route.slice(0, k));
      if (k < route.length) window.setTimeout(tick, reducedMotion ? 120 : 520);
      else window.setTimeout(() => setReplaying(false), 600);
    };
    window.setTimeout(tick, 500);
  };

  const startPractice = (): void => {
    setSheet(null);
    setPractice(true);
    game.restart();
  };

  const vote = async (m: MutationId): Promise<void> => {
    setVoting(true);
    try {
      const api = await getApi();
      const v = await api.vote(m);
      setData((d) => ({ ...d, vote: v }));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Vote failed.');
    } finally {
      setVoting(false);
    }
  };

  const comment = async (): Promise<void> => {
    try {
      const api = await getApi();
      const r = await api.comment(data.date);
      showToast(r.message);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Could not post the comment.');
    }
  };

  const copy = async (): Promise<void> => {
    const r = data.result ?? lastResult;
    if (!r) return;
    const text = shareText({ number: puzzle.number, mutations: puzzle.mutations, moves: r.moves, par: r.par, clean: r.clean });
    try {
      await navigator.clipboard.writeText(text);
      showToast('Result copied. The route stays secret.');
    } catch {
      showToast(text);
    }
  };

  const flair = async (on: boolean): Promise<void> => {
    setFlairBusy(true);
    try {
      const api = await getApi();
      const r = await api.flair(on);
      showToast(r.message);
      if (r.ok) setData((d) => (d.me ? { ...d, me: { ...d.me, flair: on } } : d));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Could not change flair.');
    } finally {
      setFlairBusy(false);
    }
  };

  const openDay = (d: ArchiveEntry): void => {
    setSheet(null);
    if (!STANDALONE && d.postId) {
      navigateToPost(d.postId as `t3_${string}`);
      return;
    }
    onOpenDate(d.date);
  };

  const tier = TIERS[puzzle.weekday];
  const cellsGot = ((state.got & 1) !== 0 ? 1 : 0) + ((state.got & 2) !== 0 ? 1 : 0);
  const isPast = data.date !== data.today;
  const shownResult = infinite ? null : lastResult ?? data.result;
  const firstVisit = !hintSeen && run.route.length === 0 && !replaying;
  const outOfCharge = world.has.LOW_CHARGE === true && state.charge <= 0 && !state.solved;
  const note = replaying
    ? 'Watching the par route.'
    : outOfCharge
      ? 'Out of charge. Undo to keep going.'
      : practice
        ? isPast && !solvedOfficially
          ? `Playing ${prettyDate(data.date)}.`
          : 'Practice run. Your first solve is the one that counts.'
        : null;

  return (
    <main className="app">
      <header className="top">
        <div className="brand">
          <Wordmark weekday={puzzle.weekday} ink={MUTATIONS[puzzle.mutations[0] ?? 'GRAVITY'].ink} />
          <p className="issue">
            <span className="issue-no">{infinite ? `INFINITE #${padNumber(infinite.index)}` : `#${padNumber(puzzle.number)}`}</span>
            <span className="issue-date">{infinite ? 'Random puzzle' : prettyDate(puzzle.dateKey)}</span>
            {tier && <Difficulty tier={tier.id} label={tier.label} />}
            {infinite ? (
              <button type="button" className="mode-btn" onClick={returnToDaily}>Daily puzzle</button>
            ) : (
              <button type="button" className="mode-btn" onClick={() => setSheet('infinite')}>Infinite mode</button>
            )}
          </p>
        </div>
        <nav className="top-nav" aria-label="Menu">
          <button type="button" onClick={() => setSheet('tutorial')}>
            <span className="wide-only">How to play</span>
            <span className="narrow-only">Tutorial</span>
          </button>
          {!infinite && (
            <>
              <button type="button" onClick={() => setSheet('ranks')}>Scores</button>
              <button type="button" onClick={() => setSheet('you')}>You</button>
              <button type="button" onClick={() => setSheet('past')}>Past</button>
            </>
          )}
          <button
            type="button"
            className={`icon-btn${showLandings ? ' on' : ''}`}
            aria-label={showLandings ? 'Hide landing rings' : 'Show landing rings'}
            aria-pressed={showLandings}
            title="Landing rings"
            onClick={() => {
              setShowLandings(!showLandings);
              save('mutator-landings', !showLandings);
            }}
          >
            <RingsGlyph />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={muted ? 'Turn sound on' : 'Turn sound off'}
            onClick={() => {
              setMuted(!muted);
              setMutedState(!muted);
            }}
          >
            <SoundGlyph on={!muted} />
          </button>
        </nav>
      </header>

      <section className="tapes" aria-label={infinite ? "Puzzle mutations" : "Today’s mutations"}>
        {puzzle.mutations.map((m, k) => (
          <Tape
            key={m}
            id={m}
            index={k}
            voted={puzzle.communityPick === m}
            expanded={expandedMutation === m}
            onClick={() => setExpandedMutation((current) => (current === m ? null : m))}
          />
        ))}
        {expandedMutation && (
          <aside className="mutation-detail" aria-live="polite">
            <div className="mutation-detail-head">
              <strong>{MUTATIONS[expandedMutation].name}</strong>
              <button type="button" onClick={() => setExpandedMutation(null)} aria-label="Close mutation details">
                Close
              </button>
            </div>
            <p>{MUTATIONS[expandedMutation].short}</p>
            <button type="button" className="link-btn" onClick={() => setSheet('rules')}>
              Tutorial and advanced tips
            </button>
          </aside>
        )}
      </section>

      <section className="stage">
        <div className="board-area">
          <Board
            world={world}
            state={state}
            events={run.events}
            tick={run.tick}
            bumps={run.bumps}
            lastDir={state.last}
            bumpDir={run.lastDir}
            previews={previews}
            showLandings={showLandings && !replaying}
            focus={focus}
            reducedMotion={reducedMotion}
            hint={firstVisit}
            onAction={act}
            onInspect={setInfo}
          />
        </div>
        <Gauge moves={state.turn} par={puzzle.par} cells={cellsGot}>
          {world.has.KEYS && (
            <span className="g-extra" aria-label={`${state.keys} ${state.keys === 1 ? 'key' : 'keys'} held`}>
              <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">
                <circle cx="6" cy="7" r="4" fill="none" stroke="currentColor" strokeWidth="2.2" />
                <path d="M10 7h10M17 7v4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
              </svg>
              {state.keys}
            </span>
          )}
          {world.has.PAINT && (
            <span className="g-extra" title={state.paint === 1 ? 'You are green' : state.paint === 2 ? 'You are violet' : 'No paint yet'}>
              <i className="g-paint" style={{ background: state.paint ? PAINT_INK[state.paint - 1] : 'transparent' }} />
            </span>
          )}
          {world.has.LOW_CHARGE && (
            <span className={state.charge <= 1 ? 'g-extra g-low' : 'g-extra'} aria-label={`${state.charge} charge left`}>
              <svg width="20" height="12" viewBox="0 0 20 12" aria-hidden="true">
                <rect x="1" y="1" width="16" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
                <rect x="3" y="3" width={(12 * state.charge) / Math.max(1, world.chargeMax)} height="6" fill="currentColor" />
                <path d="M18.5 4.5v3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              {state.charge}
            </span>
          )}
        </Gauge>
        <Caption text={info} fallback={firstVisit ? 'Pick up both cells, then reach the exit.' : 'Tap a well to see what is in it.'} />
      </section>

      <section className="side">
        {(note || (state.solved && shownResult)) && (
          <p className="run-note">
            {note}
            {state.solved && shownResult && (
              <button type="button" className="link-btn" onClick={() => setSheet('result')}>
                See result
              </button>
            )}
          </p>
        )}
        <MutationInteraction mutations={puzzle.mutations} />
        <Forecast world={world} turn={state.turn} />
        <Controls
          world={world}
          state={state}
          previews={previews}
          canUndo={run.route.length > 0}
          disabled={state.solved || replaying || submitting || generatingInfinite}
          restartDisabled={(!infinite && state.solved) || replaying || submitting || generatingInfinite}
          onAction={act}
          onUndo={undo}
          onRestart={restart}
          onFocus={setFocus}
        />
        {infinite && infiniteResult && (
          <section className="infinite-complete" aria-live="polite">
            <p className="infinite-kicker">PLATE {padNumber(infinite.index)} COMPLETE</p>
            <p className="infinite-score">
              {infiniteResult.moves} moves <span>·</span> par {puzzle.par}
            </p>
            <p className="muted small">
              {infiniteResult.moves <= puzzle.par ? 'Solved on par.' : `${infiniteResult.moves - puzzle.par} over par.`}
              {infiniteResult.rewinds > 0 ? ` ${infiniteResult.rewinds} undos or restarts.` : ' No undos or restarts.'}
            </p>
            <div className="infinite-actions">
              <button type="button" className="btn" onClick={() => void loadInfinite(infinite.tier, infinite.index + 1)}>
                Next puzzle
              </button>
              <button type="button" className="btn ghost" onClick={() => setSheet('infinite')}>
                New puzzle
              </button>
              <button type="button" className="btn ghost" onClick={returnToDaily}>Daily puzzle</button>
            </div>
          </section>
        )}
      </section>

      {sheet === 'tutorial' && (
        <Sheet title="How to play" onClose={() => setSheet(null)} wide>
          <Tutorial onClose={() => setSheet(null)} onOpenRules={() => setSheet('rules')} />
        </Sheet>
      )}
      {sheet === 'rules' && (
        <Sheet title="Rules & mutations" onClose={() => setSheet(null)} wide>
          <Rules puzzle={puzzle} seen={data.me?.seen ?? []} ranked={!infinite} />
        </Sheet>
      )}
      {sheet === 'infinite' && (
        <Sheet title={infinite ? 'Generate a new puzzle' : 'Infinite mode'} onClose={() => setSheet(null)}>
          <InfinitePicker
            onStart={(tierId) => void loadInfinite(tierId, infinite && infinite.tier === tierId ? infinite.index + 1 : 1)}
            disabled={generatingInfinite}
          />
        </Sheet>
      )}
      {sheet === 'ranks' && !infinite && (
        <Sheet title={`Scores for #${padNumber(puzzle.number)}`} onClose={() => setSheet(null)}>
          <RanksPanel data={ranks} me={data.user.name} loading={!ranks} />
        </Sheet>
      )}
      {sheet === 'you' && !infinite && (
        <Sheet title={data.user.name ? `u/${data.user.name}` : 'You'} onClose={() => setSheet(null)}>
          <YouPanel me={data.me} loggedIn={loggedIn} flairBusy={flairBusy} onFlair={(on) => void flair(on)}>
            <section className="settings">
              <h3>On this device</h3>
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={!muted}
                  onChange={(e) => {
                    setMuted(!e.target.checked);
                    setMutedState(!e.target.checked);
                  }}
                />
                <span>Sound</span>
              </label>
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={showLandings}
                  onChange={(e) => {
                    setShowLandings(e.target.checked);
                    save('mutator-landings', e.target.checked);
                  }}
                />
                <span>Landing rings: show where each move would put you</span>
              </label>
            </section>
          </YouPanel>
        </Sheet>
      )}
      {sheet === 'past' && !infinite && (
        <Sheet title="Past puzzles" onClose={() => setSheet(null)}>
          <ArchivePanel days={past} current={data.date} onOpen={openDay} />
        </Sheet>
      )}
      {sheet === 'result' && shownResult && (
        <Sheet title={`Solved in ${shownResult.moves}`} onClose={() => setSheet(null)}>
          <ResultPanel
            puzzle={puzzle}
            result={shownResult}
            practice={!!lastResult && !!data.result && lastResult.at !== data.result.at}
            official={data.result}
            me={data.me}
            day={data.day}
            myRank={data.board.mine?.rank ?? null}
            vote={data.vote}
            nextAt={data.nextAt}
            loggedIn={loggedIn}
            onVote={(m) => void vote(m)}
            voting={voting}
            onComment={() => void comment()}
            onCopy={() => void copy()}
            onWatchPar={watchPar}
            onPractice={startPractice}
            onLogin={() => showLoginPrompt()}
            onRanks={() => setSheet('ranks')}
          />
        </Sheet>
      )}
      {generatingInfinite && <InfiniteGenerationStatus progress={infiniteProgress} />}
      <Toasts />
    </main>
  );
}

const GENERATION_PHASES: { id: GenerationProgress['phase']; label: string }[] = [
  { id: 'building', label: 'Building the board' },
  { id: 'solving', label: 'Solving the puzzle' },
  { id: 'checking', label: 'Checking mutation interactions' },
  { id: 'verifying', label: 'Verifying difficulty' }
];

function InfiniteGenerationStatus({ progress }: { progress: GenerationProgress }) {
  const active = GENERATION_PHASES.findIndex((phase) => phase.id === progress.phase);
  return (
    <div className="infinite-generating" role="status" aria-live="polite">
      <div className="infinite-generating-head">
        <span className="infinite-spinner" aria-hidden="true" />
        <div>
          <strong>Generating a fresh puzzle</strong>
          <p>{GENERATION_PHASES[active]?.label ?? 'Preparing the puzzle'}</p>
        </div>
      </div>
      <ol className="infinite-generation-phases" aria-label="Generation stages">
        {GENERATION_PHASES.map((phase, index) => (
          <li
            key={phase.id}
            className={index < active ? 'complete' : index === active ? 'active' : undefined}
            aria-current={index === active ? 'step' : undefined}
          >
            <span>{index < active ? '✓' : String(index + 1)}</span>
            {phase.label}
          </li>
        ))}
      </ol>
      {progress.attempt !== undefined && (
        <p className="infinite-generation-attempt">
          Candidate {progress.attempt} of {progress.maxAttempts ?? '—'}
        </p>
      )}
    </div>
  );
}

/** The line under the plate: what a well holds, or a nudge when nothing is pointed at. */
function Caption({ text, fallback }: { text: string | null; fallback: string }) {
  const m = text ? /^([A-G][1-7]): (.*)$/s.exec(text) : null;
  return (
    <p className={text ? 'caption' : 'caption idle'} aria-live="polite">
      {m ? (
        <>
          <span className="well-id">{m[1]}</span>
          {m[2]}
        </>
      ) : (
        (text ?? fallback)
      )}
    </p>
  );
}

const INFINITE_DIFFICULTIES: { id: TierId; name: string; description: string }[] = [
  { id: 'warmup', name: 'Warm-up', description: 'A gentler introduction.' },
  { id: 'standard', name: 'Standard', description: 'A balanced daily-style puzzle.' },
  { id: 'tricky', name: 'Tricky', description: 'More planning and tighter routes.' },
  { id: 'hard', name: 'Hard', description: 'A demanding route with fewer easy moves.' },
  { id: 'expert', name: 'Expert', description: 'Complex combinations and precise timing.' },
  { id: 'anomaly', name: 'Anomaly', description: 'Three mutations at once.' }
];

function InfinitePicker({ onStart, disabled }: { onStart: (tier: TierId) => void; disabled: boolean }) {
  const [selected, setSelected] = useState<TierId>('standard');
  const chosen = INFINITE_DIFFICULTIES.find((d) => d.id === selected) ?? INFINITE_DIFFICULTIES[1]!;

  return (
    <div className="infinite-picker">
      <p className="muted">Choose a difficulty. Each plate is generated randomly and uses the same difficulty targets as the daily puzzles.</p>
      <div className="infinite-options" role="group" aria-label="Infinite Mode difficulty">
        {INFINITE_DIFFICULTIES.map((difficulty) => (
          <button
            key={difficulty.id}
            type="button"
            className={selected === difficulty.id ? 'infinite-option selected' : 'infinite-option'}
            aria-pressed={selected === difficulty.id}
            onClick={() => setSelected(difficulty.id)}
          >
            <span className="infinite-option-name">{difficulty.name}</span>
            <span className="infinite-option-description">{difficulty.description}</span>
          </button>
        ))}
      </div>
      <button type="button" className="btn" disabled={disabled} onClick={() => onStart(selected)}>
        Generate {chosen.name} puzzle
      </button>
    </div>
  );
}

/** Standalone builds show toasts in-page; on Reddit the platform does it. */
function Toasts() {
  const [msg, setMsg] = useState<string | null>(null);
  const timer = useRef(0);
  useEffect(() => {
    const on = (e: Event): void => {
      setMsg((e as CustomEvent<string>).detail);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setMsg(null), 2600);
    };
    window.addEventListener('mutator-toast', on);
    return () => window.removeEventListener('mutator-toast', on);
  }, []);
  return msg ? (
    <div className="toast" role="status">
      {msg}
    </div>
  ) : null;
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>
);
