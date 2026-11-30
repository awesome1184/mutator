import type { CSSProperties } from 'react';
import { MUTATIONS } from '../../shared/engine/mutations.ts';
import { interactionNotes } from '../../shared/engine/interactions.ts';
import type { MutationId } from '../../shared/engine/types.ts';
import { MutationGlyph } from './icons.tsx';

// Strips of labelling tape stuck to the bench, one per mutation. Each strip
// sits at its own slight angle, the way tape never goes on straight.
const TILTS = [-1.6, 1.2, -0.6, 0.9];
const DARK_INK = '#1d1b45';
const WHITE_INK = '#ffffff';

function channel(hex: string, offset: number): number {
  return Number.parseInt(hex.slice(offset, offset + 2), 16);
}

function toHex(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
}

function luminance(hex: string): number {
  const rgb = [channel(hex, 1), channel(hex, 3), channel(hex, 5)].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (rgb[0] ?? 0) + 0.7152 * (rgb[1] ?? 0) + 0.0722 * (rgb[2] ?? 0);
}

function contrast(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function mix(from: string, to: string, amount: number): string {
  return `#${[1, 3, 5].map((offset) => {
    const a = channel(from, offset);
    const b = channel(to, offset);
    return toHex(a + (b - a) * amount);
  }).join('')}`;
}

function accessibleTapeColours(ink: string): { background: string; foreground: string } {
  const whiteContrast = contrast(ink, WHITE_INK);
  const darkContrast = contrast(ink, DARK_INK);
  const foreground = whiteContrast >= darkContrast ? WHITE_INK : DARK_INK;
  const initialContrast = Math.max(whiteContrast, darkContrast);
  if (initialContrast >= 4.5) return { background: ink, foreground };

  // Move the tape label toward the opposite extreme just enough to reach 4.5:1.
  const target = foreground === WHITE_INK ? '#000000' : '#ffffff';
  for (let step = 1; step <= 100; step++) {
    const candidate = mix(ink, target, step / 100);
    if (contrast(candidate, foreground) >= 4.5) return { background: candidate, foreground };
  }
  return { background: target, foreground };
}

type Props = {
  id: MutationId;
  index: number;
  voted?: boolean;
  /** Name only, no rule underneath (narrow screens). */
  compact?: boolean;
  expanded?: boolean;
  onClick?: () => void;
};

export function Tape({ id, index, voted, compact, expanded = false, onClick }: Props) {
  const m = MUTATIONS[id];
  const colours = accessibleTapeColours(m.ink);
  const style = {
    '--mut': m.ink,
    '--mut-label': colours.background,
    '--on-mut': colours.foreground,
    '--tilt': `${TILTS[index % TILTS.length]}deg`
  } as CSSProperties;
  const body = (
    <>
      <span className="tape-strip">
        <MutationGlyph id={id} size={17} />
        <span className="tape-name">{m.name}</span>
        {voted && <span className="tape-note">voted in</span>}
      </span>
      {!compact && <span className="tape-rule">{m.short}</span>}
    </>
  );
  return onClick ? (
    <button
      type="button"
      className={compact ? 'tape compact' : 'tape'}
      style={style}
      onClick={onClick}
      aria-expanded={expanded}
    >
      {body}
    </button>
  ) : (
    <span className={compact ? 'tape compact' : 'tape'} style={style}>
      {body}
    </span>
  );
}

/** A small editorial callout for the most useful interaction in today's pair. */
export function MutationInteraction({ mutations, compact = false }: { mutations: readonly MutationId[]; compact?: boolean }) {
  const [first, second] = mutations;
  if (!first || !second) return null;

  const featured = interactionNotes(mutations)[0];
  const pair = featured?.pair ?? [first, second];
  const title = pair.map((id) => MUTATIONS[id].name).join(' + ');
  const copy = featured?.text ?? `${MUTATIONS[first].short} ${MUTATIONS[second].short}`;

  return (
    <aside className={`interaction-card${compact ? ' compact' : ''}`} aria-label="Today's mutation interaction">
      <p className="interaction-kicker">{featured ? "TODAY'S MUTATION INTERACTION" : "TODAY'S MUTATIONS"}</p>
      <p className="interaction-pair">{title}</p>
      <p className="interaction-copy">{copy}</p>
    </aside>
  );
}
