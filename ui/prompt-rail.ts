import type { AttachmentRef, TimelineEventRecord, TurnRecord } from '../shared/types';

export interface RailPrompt {
  id: string;
  seq: number;
  label: string;
  size: number;
}

const BAR_MIN = 4;
const BAR_MAX = 18;

/**
 * A prompt's one-line preview matching Chat Mode's `promptPreview`: quoted (`>`) context and
 * markdown link syntax removed, emphasis/code marks stripped, whitespace collapsed, at most 120
 * characters. Falls back to attachment names when text is empty.
 */
export function promptPreview(text: string, attachments: readonly Pick<AttachmentRef, 'name'>[] = []): string {
  const clean = (value: string) => value.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_#]+/g, '').replace(/\s+/g, ' ').trim();
  const own = clean(text.split('\n').filter(line => !line.trimStart().startsWith('>')).join(' '));
  const preview = own || clean(text.replace(/^\s*>\s?/gm, ''));
  if (preview) return preview.length > 120 ? `${preview.slice(0, 119)}…` : preview;
  return attachments.map(file => file.name).join(', ');
}

/** Approximate character volume of a turn (user prompt + assistant prose, reasoning, and tool work). */
export function turnExchangeSize(turn: TurnRecord, events: readonly TimelineEventRecord[]): number {
  let size = turn.userText.length;
  for (const event of events) {
    const p = event.payload;
    switch (event.kind) {
      case 'text_delta':
      case 'text':
      case 'reasoning':
      case 'notice':
        if (typeof p.text === 'string') size += p.text.length;
        break;
      case 'tool_call': {
        const name = typeof p.title === 'string' ? p.title : typeof p.name === 'string' ? p.name : '';
        size += name.length + 120;
        break;
      }
      case 'file_diff':
        size += (typeof p.diff === 'string' ? Math.min(p.diff.length, 2000) : 0) + 120;
        break;
      case 'delegation':
      case 'geode_delegation':
      case 'html_render':
      case 'present_table':
        size += 200;
        break;
      default:
        break;
    }
  }
  return size;
}

/** One rail bar per turn in the thread. */
export function railPrompts(turns: readonly TurnRecord[], groups: ReadonlyMap<string | null, readonly TimelineEventRecord[]>): RailPrompt[] {
  return turns.map(turn => ({
    id: turn.id,
    seq: turn.seq,
    label: promptPreview(turn.userText, turn.attachments) || 'Empty prompt',
    size: turnExchangeSize(turn, groups.get(turn.id) ?? []),
  }));
}

/** Bar length in px: each exchange's size, log-scaled across this thread (4–18px). */
export function barLengths(sizes: readonly number[]): number[] {
  if (!sizes.length) return [];
  const logs = sizes.map(size => Math.log1p(Math.max(0, size)));
  const low = Math.min(...logs);
  const high = Math.max(...logs);
  return logs.map(value => (high - low < 1e-6 ? (BAR_MIN + BAR_MAX) / 2 : BAR_MIN + (BAR_MAX - BAR_MIN) * (value - low) / (high - low)));
}
