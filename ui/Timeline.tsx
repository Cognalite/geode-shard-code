import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Badge, HtmlArtifactFrame, Icon, IconButton, Markdown, Notice, SettingsIcon, Spinner, TableScroll, useCopyStatus } from '@geode/ui';
import { HARNESS_NAMES, type DelegationRecord, type GeodeDelegationRecord, type PendingRequestRecord, type ThreadRecord, type TimelineEventRecord, type TurnRecord } from '../shared/types';
import { formatDuration, formatMcpLabel } from './format';
import GeodeDelegateCard from './GeodeDelegateCard';
import { ChevronIcon, PaperclipIcon } from './icons';
import PromptRail, { railPrompts, type RailPrompt } from './PromptRail';
import type { ThreadDetail } from './state';
import { forkThread } from './store';

export interface TimelineProps {
  thread: ThreadRecord;
  detail: ThreadDetail;
  onOpenFile?(path: string): void;
  onOpenPreview?(event: TimelineEventRecord): void;
  renderDelegation?(event: TimelineEventRecord, delegation: DelegationRecord | undefined): ReactNode;
}

type ToolKind = 'shell' | 'read' | 'edit' | 'mcp' | 'tool';
interface ToolItem { id: string; kind: ToolKind; name: string; title: string; command?: string; path?: string; input?: Record<string, unknown>; output?: string; error?: boolean; done: boolean; diff?: string }
type Block =
  | { type: 'text'; id: string; text: string }
  | { type: 'reasoning'; id: string; text: string }
  | { type: 'tools'; id: string; items: ToolItem[] }
  | { type: 'event'; id: string; event: TimelineEventRecord };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const commandOf = (input: Record<string, unknown> | undefined): string | undefined => {
  const c = input?.command ?? input?.cmd ?? input?.CommandLine;
  return Array.isArray(c) ? c.map(String).join(' ') : str(c);
};
const pathOf = (input: Record<string, unknown> | undefined) => str(input?.file_path) ?? str(input?.filePath) ?? str(input?.path) ?? str(input?.Path) ?? str(input?.TargetFile) ?? str(input?.AbsolutePath) ?? str(input?.notebook_path);
const toolLabel = (item: ToolItem) => item.kind === 'shell' ? (item.command ?? item.title) : item.kind === 'mcp' ? formatMcpLabel(item.name, item.input) : item.title;

function toolKind(name: string, input?: Record<string, unknown>): ToolKind {
  if (/^(?:Run\s+)?mcp[_:]|^mcp__|mcp|geode-code:|geode_(?:discover|call)_tool/i.test(name)) return 'mcp';
  if (commandOf(input) || /bash|shell|command|exec|terminal|run/i.test(name)) return 'shell';
  if (/edit|write|patch|filechange|create|delete|apply/i.test(name)) return 'edit';
  if (/read|view|grep|glob|search|list|^ls$|find|fetch/i.test(name)) return 'read';
  return 'tool';
}

function unwrapToolOutput(raw: string | undefined): string | undefined {
  if (!raw) return raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.output === 'string') return parsed.output;
    } catch {}
  }
  return raw;
}

function inputDiff(input: Record<string, unknown> | undefined): string | undefined {
  const before = str(input?.old_string), after = typeof input?.new_string === 'string' ? input.new_string : str(input?.content);
  if (before === undefined && after === undefined) return undefined;
  return [...(before ? before.split('\n').map(l => `-${l}`) : []), ...(after ? after.split('\n').map(l => `+${l}`) : [])].join('\n');
}

/** Merge streamed text, reasoning and tool rows into the blocks the timeline renders. */
export function buildBlocks(events: readonly TimelineEventRecord[]): Block[] {
  const blocks: Block[] = [];
  const tools = new Map<string, ToolItem>();
  const last = () => blocks[blocks.length - 1];
  const toolGroup = (id: string) => {
    const tail = last();
    if (tail?.type === 'tools') return tail;
    const group: Block = { type: 'tools', id, items: [] };
    blocks.push(group);
    return group;
  };
  for (const event of events) {
    const p = event.payload;
    switch (event.kind) {
      case 'text_delta':
      case 'text': {
        const tail = last(), text = String(p.text ?? '');
        if (tail?.type === 'text') tail.text += text; else blocks.push({ type: 'text', id: event.id, text });
        break;
      }
      case 'reasoning': {
        const tail = last(), text = String(p.text ?? '');
        if (tail?.type === 'reasoning') tail.text += text; else blocks.push({ type: 'reasoning', id: event.id, text });
        break;
      }
      case 'tool_call': {
        const name = str(p.name) ?? 'tool', input = record(p.input), kind = toolKind(name, input);
        const item: ToolItem = { id: str(p.callId) ?? event.id, kind, name, title: str(p.title) ?? name, command: commandOf(input), path: pathOf(input), input, done: false, diff: kind === 'edit' ? inputDiff(input) : undefined };
        tools.set(item.id, item);
        toolGroup(event.id).items.push(item);
        break;
      }
      case 'tool_result': {
        const item = tools.get(str(p.callId) ?? ''), output = unwrapToolOutput(str(p.output));
        if (item) { item.output = output; item.error = p.error === true; item.done = true; }
        else toolGroup(event.id).items.push({ id: event.id, kind: toolKind(str(p.name) ?? ''), name: str(p.name) ?? 'tool', title: str(p.name) ?? 'Tool result', output, error: p.error === true, done: true });
        break;
      }
      case 'file_diff': {
        const path = str(p.path) ?? 'file', group = toolGroup(event.id);
        let existing: ToolItem | undefined;
        for (let i = group.items.length - 1; i >= 0; i--) if (group.items[i]!.kind === 'edit' && group.items[i]!.path === path) { existing = group.items[i]; break; }
        if (existing) existing.diff = str(p.diff) ?? existing.diff;
        else group.items.push({ id: event.id, kind: 'edit', name: 'file_diff', title: str(p.kind) === 'add' ? 'Created' : str(p.kind) === 'delete' ? 'Deleted' : 'Edited', path, diff: str(p.diff), done: true });
        break;
      }
      default:
        blocks.push({ type: 'event', id: event.id, event });
    }
  }
  return blocks;
}

function groupSummary(items: ToolItem[]): string {
  let shell = 0, read = 0, edit = 0, mcp = 0, other = 0;
  for (const item of items) {
    if (item.kind === 'edit') edit++; else if (item.kind === 'read') read++; else if (item.kind === 'shell') shell++; else if (item.kind === 'mcp') mcp++; else other++;
  }
  const parts = [
    edit && `edited ${edit} ${edit === 1 ? 'file' : 'files'}`,
    read && `read ${read} ${read === 1 ? 'item' : 'items'}`,
    shell && `ran ${shell} ${shell === 1 ? 'command' : 'commands'}`,
    mcp && `${mcp} MCP ${mcp === 1 ? 'call' : 'calls'}`,
    other && `${other} ${other === 1 ? 'tool' : 'tools'}`,
  ].filter(Boolean) as string[];
  const text = parts.join(', ');
  return text ? text[0]!.toUpperCase() + text.slice(1) : '';
}

function FileLink({ path, onOpenFile }: { path: string; onOpenFile?(path: string): void }) {
  const name = path.split(/[\\/]/).pop() || path;
  return onOpenFile
    ? <button type="button" className="cm-file cm-file-link" title={`Open ${path}`} onClick={() => onOpenFile(path)}>{name}</button>
    : <code className="cm-file" title={path}>{name}</code>;
}

const DIFF_PREVIEW = 40;
const OUTPUT_PREVIEW = 4000;

export const MiniDiff = memo(function MiniDiff({ diff }: { diff: string }) {
  const [all, setAll] = useState(false);
  const { lines, added, removed } = useMemo(() => {
    const filtered = diff.split('\n').filter(l => !/^(diff --git|index |--- |\+\+\+ )/.test(l));
    let add = 0, del = 0;
    for (const l of filtered) { if (l.startsWith('+')) add++; else if (l.startsWith('-')) del++; }
    return { lines: filtered, added: add, removed: del };
  }, [diff]);
  const shown = all ? lines : lines.slice(0, DIFF_PREVIEW);
  return <div className="cm-diff" aria-label={`${added} lines added, ${removed} removed`}>
    <pre>{shown.map((line, i) => <span key={i} data-line={line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : undefined}>{line || ' '}{'\n'}</span>)}</pre>
    {lines.length > DIFF_PREVIEW && <button type="button" className="cm-link" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${lines.length} lines`}</button>}
  </div>;
});

const Collapse = ({ open, children }: { open: boolean; children: ReactNode }) => (
  <div className="cm-collapse" data-open={open || undefined}><div className="cm-collapse-inner">{open && children}</div></div>
);

function ToolRow({ item, onOpenFile }: { item: ToolItem; onOpenFile?(path: string): void }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const { status: copyStatus, copy } = useCopyStatus(1500);
  const copied = copyStatus === 'Copied';
  const icon = item.kind === 'shell' ? <Icon name="terminal" /> : item.kind === 'mcp' ? <SettingsIcon name="plug" /> : <Icon name="file" />;
  const label = toolLabel(item);
  const inlineEditDiff = item.kind === 'edit' && !!item.diff;
  const hasBody = !!(item.output || (!inlineEditDiff && item.diff) || (item.kind !== 'shell' && item.kind !== 'edit' && item.input && Object.keys(item.input).length));
  const output = open && item.output && !full && item.output.length > OUTPUT_PREVIEW ? `${item.output.slice(0, OUTPUT_PREVIEW)}\n…` : item.output;
  return <li className="cm-tool" data-kind={item.kind} data-error={item.error || undefined}>
    <div className="cm-tool-line">
      <button type="button" className="cm-tool-toggle" aria-expanded={hasBody ? open : undefined} disabled={!hasBody} onClick={() => setOpen(!open)}>
        <span className="cm-tool-icon">{icon}</span>
        <span className="cm-tool-label">{item.kind === 'shell' ? <code>{label}</code> : label}</span>
        {!item.done && <Spinner size="small" label="Running" />}
        {item.error && <Badge tone="danger">Failed</Badge>}
        {hasBody && <ChevronIcon open={open} />}
      </button>
      {item.path && <FileLink path={item.path} onOpenFile={onOpenFile} />}
    </div>
    {inlineEditDiff && <MiniDiff diff={item.diff!} />}
    {hasBody && <Collapse open={open}>
      <div className="cm-tool-body">
        {!inlineEditDiff && item.diff && <MiniDiff diff={item.diff} />}
        {item.kind !== 'shell' && item.kind !== 'edit' && item.input && <pre className="cm-pre">{JSON.stringify(item.input, null, 2)}</pre>}
        {output && (item.kind === 'shell' ? (
          <div className="cm-pre-wrap">
            <IconButton className="cm-copy-btn" label={copied ? 'Copied' : 'Copy output'} title={copied ? 'Copied' : 'Copy output'}
              icon={<Icon name={copied ? 'check' : 'copy'} />} onClick={() => { const t = item.output || item.command || ''; if (t) void copy(t, 'Copied', ''); }} />
            <pre className="cm-pre" data-error={item.error || undefined}>{output}</pre>
          </div>
        ) : <pre className="cm-pre" data-error={item.error || undefined}>{output}</pre>)}
        {item.output && item.output.length > OUTPUT_PREVIEW && <button type="button" className="cm-link" onClick={() => setFull(!full)}>{full ? 'Show less' : 'Show full output'}</button>}
      </div>
    </Collapse>}
  </li>;
}

function ToolGroup({ items, onOpenFile }: { items: ToolItem[]; onOpenFile?(path: string): void }) {
  const [open, setOpen] = useState(items.length <= 3);
  let activeItem: ToolItem | undefined, failedCount = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (!activeItem && !items[i]!.done) activeItem = items[i];
    if (items[i]!.error) failedCount++;
  }
  if (items.length <= 3) return <ul className="cm-tools">{items.map(item => <ToolRow key={item.id} item={item} onOpenFile={onOpenFile} />)}</ul>;
  return <div className="cm-tool-group">
    <button type="button" className="cm-tool-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="cm-tool-label">{groupSummary(items)}{!open && activeItem ? ` · ${toolLabel(activeItem)}` : ''}</span>
      {!open && failedCount > 0 && <Badge tone="danger">{failedCount} failed</Badge>}
      {activeItem && <Spinner size="small" label="Running" />}
      <ChevronIcon open={open} />
    </button>
    <Collapse open={open}><ul className="cm-tools">{items.map(item => <ToolRow key={item.id} item={item} onOpenFile={onOpenFile} />)}</ul></Collapse>
  </div>;
}

const ProseBlock = memo(function ProseBlock({ text }: { text: string }) {
  return <div className="cm-prose"><Markdown>{text}</Markdown></div>;
});

function LiveWorkingBar({ startedAt, harness }: { startedAt: number; harness: keyof typeof HARNESS_NAMES }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <p className="cm-working cm-live-footer" role="status">
    <Spinner size="small" />
    <span>Working · {formatDuration(Math.max(0, now - startedAt), '0s')} · {HARNESS_NAMES[harness] ?? harness}</span>
  </p>;
}

function Reasoning({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  return <div className="cm-reasoning">
    <button type="button" className="cm-tool-toggle" aria-expanded={open} onClick={() => setOpen(!open)}><span>{live ? 'Thinking…' : 'Thought'}</span><ChevronIcon open={open} /></button>
    <Collapse open={open}><div className="cm-reasoning-body"><Markdown>{text}</Markdown></div></Collapse>
  </div>;
}

function TableCard({ event }: { event: TimelineEventRecord }) {
  const { title, columns, rows } = event.payload as { title?: string; columns?: string[]; rows?: string[][] };
  if (!Array.isArray(columns) || !columns.length || !Array.isArray(rows)) return null;
  return <figure className="cm-table-card">
    {title && <figcaption>{title}</figcaption>}
    <TableScroll className="cm-table-scroll">
      <table className="cm-table">
        <thead><tr>{columns.map((col, i) => <th key={i}>{col}</th>)}</tr></thead>
        <tbody>{rows.map((row, r) => <tr key={r}>{columns.map((_c, c) => <td key={c}>{row[c] ?? ''}</td>)}</tr>)}</tbody>
      </table>
    </TableScroll>
  </figure>;
}

function HtmlCard({ event, onOpenPreview }: { event: TimelineEventRecord; onOpenPreview?(event: TimelineEventRecord): void }) {
  const { artifactId, title, url, height } = event.payload as { artifactId?: string; title?: string; url?: string; height?: number };
  const [frameHeight, setFrameHeight] = useState(typeof height === 'number' ? height : 420);
  if (!artifactId || !url) return null;
  return <figure className="cm-html">
    <figcaption><span>{title ?? 'Visual'}</span>{onOpenPreview && <button type="button" className="cm-link" onClick={() => onOpenPreview(event)}>Open in preview</button>}</figcaption>
    <div className="cm-html-frame" style={{ height: Math.min(Math.max(frameHeight, 80), 2000) }}><HtmlArtifactFrame artifactId={artifactId} title={title ?? 'Visual'} url={url} onHeight={setFrameHeight} /></div>
  </figure>;
}

function DefaultDelegationCard({ event, delegation }: { event: TimelineEventRecord; delegation?: DelegationRecord }) {
  const p = event.payload as { title?: string; harness?: keyof typeof HARNESS_NAMES; status?: string };
  const status = delegation?.status ?? p.status ?? 'working', harness = delegation?.harness ?? p.harness;
  const tone = status === 'failed' ? 'danger' : status === 'cancelled' ? 'neutral' : status === 'working' ? 'accent' : 'success';
  const label = status === 'working' ? 'Working' : status === 'result_available' ? 'Done' : status === 'failed' ? 'Failed' : 'Cancelled';
  return <div className="cm-delegation">
    <Badge tone={tone} dot>{label}</Badge>
    <span className="sidebar-chat-title">{delegation?.title ?? p.title ?? 'Delegated task'}</span>
    {harness && <span className="cm-muted">{HARNESS_NAMES[harness] ?? harness}</span>}
    {delegation?.summary && <p className="cm-muted">{delegation.summary}</p>}
  </div>;
}

function requestLine(event: TimelineEventRecord, requests: readonly PendingRequestRecord[]): ReactNode {
  const p = event.payload as { requestId?: string; toolName?: string; title?: string; label?: string; questions?: { question?: string }[] };
  const request = requests.find(e => e.id === p.requestId && !e.childThreadId);
  const status = request?.status ?? 'pending', decision = (request?.response as { decision?: string } | null | undefined)?.decision;
  const subject = event.kind === 'approval' ? `Permission: ${p.title ?? p.toolName ?? 'tool'}` : event.kind === 'question' ? `Question: ${p.questions?.[0]?.question ?? 'asked'}` : `Secret requested: ${p.label ?? 'value'}`;
  const outcome = status === 'pending' ? 'waiting for you' : status === 'cancelled' ? 'cancelled' : decision === 'deny' ? 'denied' : decision === 'allow_session' ? 'allowed for session' : decision === 'allow_once' ? 'allowed once' : 'answered';
  return <p className="cm-request-line" data-status={status}>{subject} — {outcome}</p>;
}

function CopyAction({ text, testId, label }: { text: string; testId: string; label: string }) {
  const { status, copy } = useCopyStatus(2500);
  const copied = status === 'Copied';
  return <>
    <button type="button" data-testid={testId} aria-label={copied ? 'Copied' : label} title={status || label}
      onClick={() => void copy(text, 'Copied', 'Copy failed. Try again.')}><Icon name={copied ? 'check' : 'copy'} /></button>
    {status && <span role="status">{status}</span>}
  </>;
}

function UserMessage({ turn }: { turn: TurnRecord }) {
  return <div className="cm-user-wrap">
    <div className="cm-user">
      {turn.userText && <p>{turn.userText}</p>}
      {turn.attachments.length > 0 && <ul className="cm-chips">{turn.attachments.map(item => <li key={item.id} className="cm-chip"><PaperclipIcon /><span>{item.name}</span></li>)}</ul>}
    </div>
    {turn.userText && <div className="cm-message-links cm-user-links"><CopyAction text={turn.userText} testId="turn-user-copy" label="Copy message" /></div>}
  </div>;
}

function TurnFooter({ thread, turn, answerText }: { thread: ThreadRecord; turn: TurnRecord; answerText: string }) {
  const [forking, setForking] = useState(false);
  const duration = turn.finishedAt ? formatDuration(turn.finishedAt - turn.startedAt) : null;
  const status = turn.status === 'stopped' ? 'Stopped' : turn.status === 'interrupted' ? 'Interrupted' : null;
  const meta = [status, duration].filter(Boolean).join(' · ');
  const canFork = !thread.parentThreadId;
  if (!meta && !answerText && !canFork) return null;
  return <div className="cm-message-links cm-turn-links">
    {meta && <span className="cm-turn-duration" data-testid="turn-duration" title="Time taken">{meta}</span>}
    {answerText && <CopyAction text={answerText} testId="turn-copy" label="Copy response" />}
    {canFork && <button type="button" data-testid="turn-fork" aria-label="Fork from here" title="Fork from here" disabled={forking}
      onClick={() => { if (!forking) { setForking(true); void forkThread(thread.id, turn.seq).finally(() => setForking(false)); } }}><Icon name="fork" /></button>}
  </div>;
}

const TurnView = memo(function TurnView({ turn, events, live, requests, delegations, geodeDelegations, thread, onOpenFile, onOpenPreview, renderDelegation }: {
  turn: TurnRecord | null; events: readonly TimelineEventRecord[]; live: boolean; requests: readonly PendingRequestRecord[];
  delegations: readonly DelegationRecord[]; geodeDelegations: readonly GeodeDelegationRecord[]; thread: ThreadRecord;
  onOpenFile?(path: string): void; onOpenPreview?(event: TimelineEventRecord): void;
  renderDelegation?(event: TimelineEventRecord, delegation: DelegationRecord | undefined): ReactNode;
}) {
  const { switchEvents, blocks, answerText } = useMemo(() => {
    const sw: TimelineEventRecord[] = [], body: TimelineEventRecord[] = [];
    for (const ev of events) {
      if (ev.kind === 'notice' && (ev.payload as { kind?: string }).kind === 'cli_switch') sw.push(ev); else body.push(ev);
    }
    const bl = buildBlocks(body);
    const ans = bl.filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text').map(b => b.text).join('\n\n').trim();
    return { switchEvents: sw, blocks: bl, answerText: ans };
  }, [events]);
  const lastIndex = blocks.length - 1;

  return <article className="cm-turn" data-turn-id={turn?.id} data-live={live ? 'true' : undefined} aria-label={turn ? `Turn ${turn.seq}` : 'Thread notes'}>
    {switchEvents.map(ev => <div key={ev.id} className="cm-switch-divider" role="status"><span>{String((ev.payload as { text?: string }).text ?? 'Switched CLI')}</span></div>)}
    {turn && (turn.userText || turn.attachments.length > 0) && <UserMessage turn={turn} />}
    {blocks.map((block, index) => {
      if (block.type === 'text') return <ProseBlock key={block.id} text={block.text} />;
      if (block.type === 'reasoning') return <Reasoning key={block.id} text={block.text} live={live && index === lastIndex} />;
      if (block.type === 'tools') return <ToolGroup key={block.id} items={block.items} onOpenFile={onOpenFile} />;
      const { event } = block;
      if (event.kind === 'html_render') return <HtmlCard key={event.id} event={event} onOpenPreview={onOpenPreview} />;
      if (event.kind === 'present_table') return <TableCard key={event.id} event={event} />;
      if (event.kind === 'delegation') {
        const delegation = delegations.find(e => e.id === (event.payload as { delegationId?: string }).delegationId);
        return <div key={event.id}>{renderDelegation ? renderDelegation(event, delegation) : <DefaultDelegationCard event={event} delegation={delegation} />}</div>;
      }
      if (event.kind === 'geode_delegation') {
        const gdel = geodeDelegations.find(e => e.id === (event.payload as { delegationId?: string }).delegationId);
        return <div key={event.id}><GeodeDelegateCard parentThreadId={thread.id} event={event} delegation={gdel} /></div>;
      }
      if (event.kind === 'approval' || event.kind === 'question' || event.kind === 'secret_request') return <div key={event.id}>{requestLine(event, requests)}</div>;
      const notice = event.payload as { text?: string; level?: string };
      return notice.level === 'error' ? <Notice key={event.id} tone="error">{notice.text ?? 'Something went wrong.'}</Notice> : <p key={event.id} className="cm-notice" data-level={notice.level}>{notice.text}</p>;
    })}
    {live && turn && <LiveWorkingBar startedAt={turn.startedAt} harness={thread.harness} />}
    {turn?.status === 'failed' && turn.error && !events.some(ev => ev.kind === 'notice' && (ev.payload as { text?: string }).text === turn.error) && <Notice tone="error">{turn.error}</Notice>}
    {turn && !live && <TurnFooter thread={thread} turn={turn} answerText={answerText} />}
  </article>;
});

const EMPTY_EVENTS: readonly TimelineEventRecord[] = [];
const isSortedBySeq = <T extends { seq: number }>(list: readonly T[]) => {
  for (let i = 1; i < list.length; i++) if (list[i]!.seq < list[i - 1]!.seq) return false;
  return true;
};

/** Place each event under its turn; events without a turn join the turn running when they arrived. */
export function eventsByTurn(turns: readonly TurnRecord[], events: readonly TimelineEventRecord[]): Map<string | null, TimelineEventRecord[]> {
  const ordered = isSortedBySeq(turns) ? turns : [...turns].sort((a, b) => a.seq - b.seq);
  const turnIds = new Set(ordered.map(t => t.id));
  const sortedEvents = isSortedBySeq(events) ? events : [...events].sort((a, b) => a.seq - b.seq);
  const groups = new Map<string | null, TimelineEventRecord[]>();
  for (const event of sortedEvents) {
    let key = event.turnId;
    if (!key || !turnIds.has(key)) {
      key = null;
      for (let i = ordered.length - 1; i >= 0; i--) if (ordered[i]!.startedAt <= event.createdAt) { key = ordered[i]!.id; break; }
    }
    let list = groups.get(key);
    if (!list) { list = []; groups.set(key, list); }
    list.push(event);
  }
  return groups;
}

export default function Timeline({ thread, detail, onOpenFile, onOpenPreview, renderDelegation }: TimelineProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const railNavigation = useRef(0);
  const cancelJump = useRef<(() => void) | undefined>(undefined);
  const prevGroups = useRef<Map<string | null, TimelineEventRecord[]>>(new Map());
  const [showJump, setShowJump] = useState(false);

  const turns = useMemo(() => (isSortedBySeq(detail.turns) ? detail.turns : [...detail.turns].sort((a, b) => a.seq - b.seq)), [detail.turns]);
  const groups = useMemo(() => {
    const next = eventsByTurn(turns, detail.events);
    for (const [k, list] of next) {
      const prev = prevGroups.current.get(k);
      if (prev && prev.length === list.length && prev[prev.length - 1] === list[list.length - 1]) next.set(k, prev);
    }
    prevGroups.current = next;
    return next;
  }, [turns, detail.events]);
  const prompts = useMemo(() => railPrompts(turns, groups), [turns, groups]);

  const lastEvent = detail.events[detail.events.length - 1];
  const signature = `${thread.id}:${turns.length}:${detail.events.length}:${lastEvent?.id}:${String(lastEvent?.payload.text ?? '').length}`;
  const streaming = thread.status === 'running' || turns.some(t => t.status === 'running');

  useLayoutEffect(() => {
    cancelJump.current?.();
    railNavigation.current = 0;
    pinned.current = true;
    setShowJump(false);
  }, [thread.id]);
  useEffect(() => () => cancelJump.current?.(), []);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (node && pinned.current && !railNavigation.current) node.scrollTop = node.scrollHeight;
  }, [signature]);

  const syncScrollState = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
    pinned.current = atBottom;
    const shouldShow = !atBottom && node.scrollHeight > node.clientHeight + 96;
    setShowJump(c => (c === shouldShow ? c : shouldShow));
  }, []);

  const handleScroll = () => {
    if (railNavigation.current) return;
    syncScrollState();
  };

  const jumpToBottom = () => {
    const node = scroller.current;
    if (!node) return;
    cancelJump.current?.();
    railNavigation.current = 0;
    pinned.current = true;
    setShowJump(false);
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    node.scrollTo({ top: node.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  };

  const jumpToTurn = useCallback((prompt: RailPrompt): Promise<void> => {
    const node = scroller.current;
    if (!node) return Promise.resolve();
    const locate = () => node.querySelector<HTMLElement>(`.cm-turn[data-turn-id="${CSS.escape(prompt.id)}"]`);
    if (!locate()) return Promise.resolve();
    cancelJump.current?.();
    const token = ++railNavigation.current;
    pinned.current = false;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const target = () => {
      const element = locate();
      if (!element) return undefined;
      const top = node.scrollTop + element.getBoundingClientRect().top - node.getBoundingClientRect().top - 24;
      return Math.max(0, Math.min(top, node.scrollHeight - node.clientHeight));
    };
    let sent = target();
    if (sent === undefined) {
      railNavigation.current = 0;
      syncScrollState();
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      let last = node.scrollTop;
      let lastRange = node.scrollHeight - node.clientHeight;
      let frame = 0;
      let timer: ReturnType<typeof setTimeout>;
      const ac = new AbortController();
      const passive = { passive: true, signal: ac.signal };
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        ac.abort();
        if (cancelJump.current === cancel) cancelJump.current = undefined;
      };
      const finish = () => {
        cleanup();
        if (railNavigation.current === token) {
          railNavigation.current = 0;
          syncScrollState();
        }
        done();
      };
      const cancel = () => {
        cleanup();
        if (railNavigation.current === token) railNavigation.current = 0;
        done();
      };
      const clamped = () => {
        const range = node.scrollHeight - node.clientHeight;
        return range < lastRange && Math.abs(node.scrollTop - range) <= 1;
      };
      const movedAway = () => !clamped() && Math.abs(node.scrollTop - sent!) > Math.abs(last - sent!) + 16;
      const onScroll = () => {
        if (railNavigation.current !== token) return;
        if (movedAway()) { finish(); return; }
        last = node.scrollTop;
        lastRange = node.scrollHeight - node.clientHeight;
      };
      const settle = (attempt: number) => {
        clearTimeout(timer);
        node.removeEventListener('scrollend', onEnd);
        if (railNavigation.current !== token) { cleanup(); done(); return; }
        if (movedAway()) { finish(); return; }
        const top = target();
        if (top !== undefined && Math.abs(node.scrollTop - top) > 2 && attempt < 4) {
          sent = top;
          node.scrollTop = top;
          last = node.scrollTop;
          lastRange = node.scrollHeight - node.clientHeight;
          frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => settle(attempt + 1)); });
          return;
        }
        finish();
      };
      const onEnd = () => settle(0);
      cancelJump.current = cancel;
      node.addEventListener('scroll', onScroll, passive);
      node.addEventListener('wheel', finish, passive);
      node.addEventListener('touchstart', finish, passive);
      node.addEventListener('pointerdown', event => { if (event.target === node) finish(); }, { signal: ac.signal });
      node.addEventListener('scrollend', onEnd, { signal: ac.signal });
      node.scrollTo({ top: sent, behavior: reduced ? 'auto' : 'smooth' });
      timer = setTimeout(onEnd, reduced ? 50 : 1500);
    });
  }, [syncScrollState]);

  const loose = groups.get(null) ?? EMPTY_EVENTS;
  return <div className="cm-timeline-wrap">
    <div className="cm-timeline" ref={scroller} role="log" aria-live="polite" aria-relevant="additions" aria-label={`${thread.title} timeline`} onScroll={handleScroll}>
      <div className="cm-timeline-column">
        {!turns.length && !loose.length && <p className="cm-timeline-empty">No messages yet. Send one below to start.</p>}
        {loose.length > 0 && <TurnView turn={null} events={loose} live={false} requests={detail.pendingRequests} delegations={detail.delegations} geodeDelegations={detail.geodeDelegations ?? []} thread={thread} onOpenFile={onOpenFile} onOpenPreview={onOpenPreview} renderDelegation={renderDelegation} />}
        {turns.map(turn => <TurnView key={turn.id} turn={turn} events={groups.get(turn.id) ?? EMPTY_EVENTS} live={turn.status === 'running'} requests={detail.pendingRequests} delegations={detail.delegations} geodeDelegations={detail.geodeDelegations ?? []} thread={thread} onOpenFile={onOpenFile} onOpenPreview={onOpenPreview} renderDelegation={renderDelegation} />)}
      </div>
    </div>
    <PromptRail prompts={prompts} scrollerRef={scroller} onNavigate={jumpToTurn} streaming={streaming} />
    {showJump && <button type="button" className="cm-jump-bottom" data-streaming={streaming || undefined}
      aria-label={streaming ? 'Jump to new activity' : 'Jump to latest message'} title={streaming ? 'New activity' : 'Jump to latest'} onClick={jumpToBottom}><Icon name="send" /></button>}
  </div>;
}
