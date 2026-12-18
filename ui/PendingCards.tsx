import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Badge, Button, Card, Checkbox, Field, Notice, TextField } from '@geode/ui';
import type { PendingRequestRecord } from '../shared/types';
import { errorMessage } from './format';
import { respondToRequest } from './store';

interface Question {
  id: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[];
}

function useResponder(request: PendingRequestRecord) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (response: Record<string, unknown>) => {
    setBusy(true); setError('');
    try { await respondToRequest(request, response); }
    catch (reason) { setError(errorMessage(reason)); setBusy(false); }
  };
  return { busy, error, send };
}

function Shell({ request, title, label, children }: { request: PendingRequestRecord; title: ReactNode; label: string; children: ReactNode }) {
  const geodeTitle = typeof (request.payload as { geodeTitle?: unknown }).geodeTitle === 'string'
    ? (request.payload as { geodeTitle: string }).geodeTitle
    : undefined;
  return <Card className="cm-card" tone="attention" title={title} aria-label={label}
    badge={<>{request.childTitle && <Badge tone="accent">From {request.childTitle}</Badge>}{!request.childTitle && geodeTitle && <Badge tone="accent">From Geode · {geodeTitle}</Badge>}<Badge tone="warning">{request.kind === 'approval' ? 'Permission' : request.kind === 'question' ? 'Question' : 'Secret'}</Badge></>}>
    {children}
  </Card>;
}

function ApprovalCard({ request }: { request: PendingRequestRecord }) {
  const payload = request.payload as { toolName?: string; title?: string; description?: string; command?: string; filePath?: string; input?: unknown; connectorId?: string; connectorName?: string; grantable?: boolean };
  const inputObj = payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input) ? payload.input as Record<string, unknown> : undefined;
  const command = payload.command ?? (typeof inputObj?.CommandLine === 'string' ? inputObj.CommandLine : typeof inputObj?.command === 'string' ? inputObj.command : undefined);
  const filePath = payload.filePath ?? (typeof inputObj?.Path === 'string' ? inputObj.Path : typeof inputObj?.TargetFile === 'string' ? inputObj.TargetFile : typeof inputObj?.file_path === 'string' ? inputObj.file_path : undefined);
  const { busy, error, send } = useResponder(request);
  const [feedback, setFeedback] = useState('');
  const [showFeedback, setShowFeedback] = useState(false);
  const title = payload.title ?? `Allow ${payload.toolName ?? 'this tool'}?`;
  const preview = command ?? (filePath ? undefined : payload.input !== undefined ? JSON.stringify(payload.input, null, 2) : undefined);
  const decide = (decision: 'allow_once' | 'allow_session' | 'deny', scope?: 'tool' | 'connector') => void send({
    kind: 'approval',
    decision,
    ...(decision === 'allow_session' && scope ? { scope } : {}),
    ...(decision === 'deny' && feedback.trim() ? { feedback: feedback.trim() } : {}),
  });
  return <Shell request={request} title={title} label={`Permission request: ${title}`}>
    {payload.description && <p className="cm-card-text">{payload.description}</p>}
    {filePath && <p className="cm-card-text"><code>{filePath}</code></p>}
    {preview && <pre className="cm-pre cm-card-pre">{preview.length > 2000 ? `${preview.slice(0, 2000)}\n…` : preview}</pre>}
    {showFeedback && (
      <div className="cm-card-feedback">
        <TextField
          autoFocus
          aria-label="Feedback for denying"
          value={feedback}
          disabled={busy}
          placeholder="Tell the CLI what to do instead… (Enter to deny)"
          onChange={event => setFeedback(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && feedback.trim()) { event.preventDefault(); decide('deny'); }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setShowFeedback(false); setFeedback(''); }
          }}
        />
      </div>
    )}
    {error && <Notice tone="error">{error}</Notice>}
    <div className="cm-card-actions">
      {!showFeedback ? (
        <Button variant="ghost" className="cm-card-feedback-btn" disabled={busy} onClick={() => setShowFeedback(true)}>Deny with feedback…</Button>
      ) : (
        <Button variant="ghost" className="cm-card-feedback-btn" disabled={busy} onClick={() => { setShowFeedback(false); setFeedback(''); }}>Cancel note</Button>
      )}
      <Button variant="ghost" disabled={busy} onClick={() => decide('deny')}>{showFeedback && feedback.trim() ? 'Send & deny' : 'Deny'}</Button>
      {payload.connectorName ? (
        <>
          <Button disabled={busy} onClick={() => decide('allow_session', 'tool')}>Allow tool for session</Button>
          <Button disabled={busy} onClick={() => decide('allow_session', 'connector')}>Allow {payload.connectorName} for session</Button>
        </>
      ) : payload.grantable !== false ? (
        <Button disabled={busy} onClick={() => decide('allow_session')}>Allow for session</Button>
      ) : null}
      <Button variant="primary" disabled={busy} onClick={() => decide('allow_once')}>Allow once</Button>
    </div>
  </Shell>;
}

const OTHER = '__other__';

function QuestionBlock({ question, value, other, disabled, onChange, onOther }: {
  question: Question; value: string[]; other: string; disabled: boolean; onChange(value: string[]): void; onOther(text: string): void;
}) {
  const name = useId();
  const options = question.options ?? [];
  const toggle = (label: string, checked: boolean) => onChange(question.multiSelect
    ? (checked ? [...value, label] : value.filter(entry => entry !== label))
    : [label]);
  return <fieldset className="cm-question" disabled={disabled}>
    <legend>{question.header && <span className="cm-muted">{question.header} · </span>}{question.question}</legend>
    {options.map(option => question.multiSelect
      ? <Checkbox key={option.label} label={option.label} description={option.description} checked={value.includes(option.label)} onChange={checked => toggle(option.label, checked)} />
      : <label key={option.label} className="cm-radio">
        <input type="radio" name={name} checked={value[0] === option.label} onChange={() => toggle(option.label, true)} />
        <span>{option.label}{option.description && <small>{option.description}</small>}</span>
      </label>)}
    {options.length > 0 && (question.multiSelect
      ? <Checkbox label="Other" checked={value.includes(OTHER)} onChange={checked => toggle(OTHER, checked)} />
      : <label className="cm-radio"><input type="radio" name={name} checked={value[0] === OTHER} onChange={() => toggle(OTHER, true)} /><span>Other</span></label>)}
    {(!options.length || value.includes(OTHER)) && <TextField aria-label={`Answer: ${question.question}`} value={other} placeholder="Type your answer" onChange={event => onOther(event.target.value)} />}
  </fieldset>;
}

function QuestionCard({ request }: { request: PendingRequestRecord }) {
  const questions = ((request.payload as { questions?: Question[] }).questions ?? []).filter(question => question && question.id);
  const { busy, error, send } = useResponder(request);
  const [values, setValues] = useState<Record<string, string[]>>({});
  const [others, setOthers] = useState<Record<string, string>>({});
  const answer = (question: Question): string | string[] | undefined => {
    const chosen = (values[question.id] ?? []).map(entry => (entry === OTHER ? others[question.id]?.trim() ?? '' : entry)).filter(Boolean);
    if (!question.options?.length) return others[question.id]?.trim() || undefined;
    if (!chosen.length) return undefined;
    return question.multiSelect ? chosen : chosen[0];
  };
  const complete = questions.every(question => answer(question) !== undefined);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!complete) return;
    void send({ kind: 'question', answers: Object.fromEntries(questions.map(question => [question.id, answer(question)!])) });
  };
  const title = questions.length === 1 ? questions[0]!.header ?? 'The agent has a question' : `The agent has ${questions.length} questions`;
  return <Shell request={request} title={title} label={`Question: ${title}`}>
    <form className="cm-card-form" onSubmit={submit}>
      {questions.map(question => <QuestionBlock key={question.id} question={question} disabled={busy}
        value={values[question.id] ?? []} other={others[question.id] ?? ''}
        onChange={value => setValues(current => ({ ...current, [question.id]: value }))}
        onOther={text => setOthers(current => ({ ...current, [question.id]: text }))} />)}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="cm-card-actions"><Button type="submit" variant="primary" disabled={busy || !complete}>Submit</Button></div>
    </form>
  </Shell>;
}

function SecretCard({ request }: { request: PendingRequestRecord }) {
  const payload = request.payload as { label?: string; reason?: string; placeholder?: string; url?: string };
  const { busy, error, send } = useResponder(request);
  const [value, setValue] = useState('');
  const label = payload.label ?? 'Secret value';
  const submit = (event: FormEvent) => { event.preventDefault(); if (value) void send({ kind: 'secret', value }); };
  return <Shell request={request} title={label} label={`Secret request: ${label}`}>
    {payload.reason && <p className="cm-card-text">{payload.reason}</p>}
    <form className="cm-card-form" onSubmit={submit} autoComplete="off">
      <Field label={label} hint="Sent once to the CLI. It is never stored in the thread.">
        <TextField type="password" autoComplete="off" spellCheck={false} value={value} disabled={busy} placeholder={payload.placeholder} onChange={event => setValue(event.target.value)} />
      </Field>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="cm-card-actions">
        {payload.url && /^https?:\/\//i.test(payload.url) && <a className="cm-link-button" href={payload.url} target="_blank" rel="noopener noreferrer">Open sign-in page</a>}
        <Button variant="ghost" disabled={busy} onClick={() => void send({ kind: 'secret', cancelled: true })}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={busy || !value}>Submit</Button>
      </div>
    </form>
  </Shell>;
}

export default function PendingCards({ requests }: { requests: readonly PendingRequestRecord[] }) {
  const pending = requests.filter(request => request.status === 'pending');
  if (!pending.length) return null;
  return <div className="cm-pending" aria-label="Waiting for you">
    {pending.map(request => {
      const key = `${request.id}:${request.childThreadId ?? ''}`;
      if (request.kind === 'approval') return <ApprovalCard key={key} request={request} />;
      if (request.kind === 'question') return <QuestionCard key={key} request={request} />;
      return <SecretCard key={key} request={request} />;
    })}
  </div>;
}
