import React, { useState } from 'react';
import type { ElicitationFieldValue, ElicitationSchema } from '../shared/chat-types';
import { explain } from './lib/explain';
import { promptDetail, promptTitle, type Prompt } from './lib/interactions';
import { useWhim } from './whim';

/** What a browser may decide about the sandbox. Turning it off is left to the computer. */
const SANDBOX_DECISIONS = [
  ['allow-once', 'Allow once'],
  ['allow-for-session', 'Allow for this worker'],
] as const;

/** Something a worker is waiting for, with every way to answer it. */
export function PromptCard({ prompt, workerTitle }: { prompt: Prompt; workerTitle?: string }) {
  const { client, dismiss, openWorker } = useWhim();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { agentId, requestId } = prompt;
  const detail = promptDetail(prompt);

  const answer = (send: () => Promise<unknown>) => async () => {
    setBusy(true);
    setError('');
    try {
      await send();
      dismiss(requestId);
    } catch (failure) {
      setError(explain(failure, 'Your answer was not sent.'));
      setBusy(false);
    }
  };

  return (
    <section className="card prompt">
      <strong>{promptTitle(prompt)}</strong>
      {workerTitle && <button className="plain meta" onClick={() => openWorker(agentId)}>{workerTitle} ›</button>}
      {prompt.type === 'question' || prompt.type === 'input' ? <p>{detail}</p> : <pre>{detail}</pre>}
      {'intention' in prompt && prompt.intention && prompt.intention !== detail && <p className="muted">{prompt.intention}</p>}

      {prompt.type === 'approval' && (
        <div className="actions">
          <button className="approve" disabled={busy} onClick={answer(() => client.invoke('agent:approve', agentId, requestId, true))}>Approve</button>
          <button className="deny" disabled={busy} onClick={answer(() => client.invoke('agent:approve', agentId, requestId, false))}>Deny</button>
        </div>
      )}
      {prompt.type === 'question' && (
        <Question choices={prompt.choices ?? []} freeform={prompt.allowFreeform !== false} busy={busy}
          onAnswer={(text, typed) => void answer(() => client.invoke('agent:respond-user-input', agentId, requestId, text, typed))()} />
      )}
      {prompt.type === 'input' && (
        <InputRequest prompt={prompt} busy={busy}
          onAccept={(content) => void answer(() => client.invoke('agent:respond-elicitation', agentId, requestId, 'accept', content))()}
          onDecline={answer(() => client.invoke('agent:respond-elicitation', agentId, requestId, 'decline'))} />
      )}
      {prompt.type === 'sandbox' && (
        <div className="actions">
          {SANDBOX_DECISIONS.filter(([decision]) => prompt.allowedDecisions?.includes(decision) ?? true).map(([decision, label]) => (
            <button key={decision} disabled={busy} onClick={answer(() => client.invoke('agent:resolve-sandbox', agentId, requestId, decision))}>{label}</button>
          ))}
          {/* The command has already failed, so this only tells whim to carry on. */}
          {prompt.source === 'post-tool-shell' && (
            <button disabled={busy} onClick={answer(() => client.invoke('agent:resolve-sandbox', agentId, requestId, 'allow-once'))}>Ignore</button>
          )}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function Question({ choices, freeform, busy, onAnswer }: {
  choices: string[];
  freeform: boolean;
  busy: boolean;
  onAnswer: (text: string, typed: boolean) => void;
}) {
  const [text, setText] = useState('');
  return (
    <>
      {choices.length > 0 && (
        <div className="actions">
          {choices.map((choice) => <button key={choice} disabled={busy} onClick={() => onAnswer(choice, false)}>{choice}</button>)}
        </div>
      )}
      {freeform && (
        <form className="row" onSubmit={(event) => { event.preventDefault(); onAnswer(text.trim(), true); }}>
          <input value={text} onChange={(event) => setText(event.target.value)} aria-label="Your answer" placeholder="Type an answer…" />
          <button className="primary" disabled={busy || !text.trim()}>Send</button>
        </form>
      )}
    </>
  );
}

function InputRequest({ prompt, busy, onAccept, onDecline }: {
  prompt: Extract<Prompt, { type: 'input' }>;
  busy: boolean;
  onAccept: (content: Record<string, ElicitationFieldValue>) => void;
  onDecline: () => void;
}) {
  const [problem, setProblem] = useState('');
  const { url = '', requestedSchema } = prompt;
  const isLink = prompt.mode === 'url';
  const fields = Object.entries(isLink ? {} : requestedSchema?.properties ?? {});
  const required = new Set(requestedSchema?.required);

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const answers = readAnswers(new FormData(event.currentTarget), fields);
    // Browsers check every other kind of field themselves.
    const missing = fields.find(([name, field]) => field.type === 'array' && required.has(name) && !answers[name]);
    setProblem(missing ? `Choose at least one option for “${missing[1].title ?? missing[0]}”.` : '');
    if (!missing) onAccept(answers);
  }

  return (
    <form className="stack" onSubmit={submit}>
      {isLink && (/^https?:\/\//i.test(url)
        ? <a href={url} target="_blank" rel="noopener noreferrer">{url}</a>
        : <p>This link opens on your computer only: {url}</p>)}
      {fields.map(([name, field]) => <Field key={name} name={name} field={field} required={required.has(name)} />)}
      {problem && <p className="error" role="alert">{problem}</p>}
      <div className="actions">
        <button className="approve" disabled={busy}>{isLink ? 'Done' : 'Send'}</button>
        <button type="button" className="deny" disabled={busy} onClick={onDecline}>Decline</button>
      </div>
    </form>
  );
}

type FieldSchema = ElicitationSchema['properties'][string];

/** What a field lets the user choose from. Schemas write that in four ways. */
function choicesOf(field: FieldSchema): Array<{ value: string; label: string }> {
  const source = (field.type === 'array' ? field.items : field) as {
    enum?: string[]; enumNames?: string[]; oneOf?: Titled[]; anyOf?: Titled[];
  } | undefined;
  if (source?.enum) return source.enum.map((value, index) => ({ value, label: source.enumNames?.[index] ?? value }));
  return (source?.oneOf ?? source?.anyOf ?? []).map((choice) => ({ value: choice.const, label: choice.title ?? choice.const }));
}
type Titled = { const: string; title?: string };

const INPUT_TYPES: Record<string, string> = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' };

function Field({ name, field, required }: { name: string; field: FieldSchema; required: boolean }) {
  const label = field.title ?? name;
  const choices = choicesOf(field);
  if (field.type === 'boolean') {
    return <label className="check"><input type="checkbox" name={name} defaultChecked={field.default} /> {field.description ?? label}</label>;
  }
  if (field.type === 'array') {
    return (
      <fieldset>
        <legend>{label}</legend>
        {choices.map(({ value, label: choice }) => (
          <label key={value} className="check"><input type="checkbox" name={name} value={value} defaultChecked={field.default?.includes(value)} /> {choice}</label>
        ))}
      </fieldset>
    );
  }
  const common = { name, required, defaultValue: field.default };
  let attributes: React.InputHTMLAttributes<HTMLInputElement> = { type: 'text' };
  if (field.type !== 'string') {
    attributes = { type: 'number', step: field.type === 'integer' ? 1 : 'any', min: field.minimum, max: field.maximum };
  } else if ('format' in field || 'minLength' in field || 'maxLength' in field) {
    attributes = { type: INPUT_TYPES[field.format ?? ''] ?? 'text', minLength: field.minLength, maxLength: field.maxLength };
  }
  return (
    <label className="field">
      <span>{label}{required ? '' : ' (optional)'}</span>
      {choices.length === 0 ? <input {...common} {...attributes} /> : (
        <select {...common}>
          <option value="">Choose…</option>
          {choices.map(({ value, label: choice }) => <option key={value} value={value}>{choice}</option>)}
        </select>
      )}
      {field.description && <small>{field.description}</small>}
    </label>
  );
}

/** The filled-in form, without what was left empty. */
function readAnswers(form: FormData, fields: Array<[string, FieldSchema]>): Record<string, ElicitationFieldValue> {
  const answers: Record<string, ElicitationFieldValue> = {};
  for (const [name, field] of fields) {
    const values = form.getAll(name).map(String).filter((value) => value.trim());
    if (field.type === 'boolean') answers[name] = values.length > 0;
    else if (values.length === 0) continue;
    else if (field.type === 'array') answers[name] = values;
    else if (field.type !== 'string') answers[name] = Number(values[0]);
    else answers[name] = 'format' in field && field.format === 'date-time' ? new Date(values[0]).toISOString() : values[0];
  }
  return answers;
}
