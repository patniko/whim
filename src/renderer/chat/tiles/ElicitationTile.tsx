import React, { useId, useState } from 'react';
import type { ElicitationFieldValue, ElicitationSchema, ElicitationSchemaField } from '../../../shared/chat-types';

interface ElicitationTileProps {
  requestId: string;
  message: string;
  requestedSchema?: ElicitationSchema;
  mode?: 'form' | 'url';
  /** The page a tool wants opened, for `mode: 'url'`. */
  url?: string;
  elicitationSource?: string;
  responded: boolean;
  /** Missing when the request ended without an answer. */
  action?: 'accept' | 'decline' | 'cancel';
  content?: Record<string, ElicitationFieldValue>;
  onRespond: (requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, ElicitationFieldValue>) => void;
}

type FieldValue = string | boolean | string[];
type Fields = Array<[key: string, field: ElicitationSchemaField]>;

/** With more options than this, a menu is easier to scan than a list. */
const MAX_LISTED_OPTIONS = 6;
const INPUT_TYPES: Record<string, string> = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' };
const OUTCOMES = { accept: 'Accepted', decline: 'Declined', cancel: 'Cancelled' };

/** The options of a choice field. The schema comes from a tool, so its shape is checked rather than trusted. */
function optionsOf(field: ElicitationSchemaField): Array<{ value: string; label: string }> | undefined {
  const source = (field.type === 'array' ? field.items : field) as
    { enum?: string[]; enumNames?: string[]; oneOf?: Array<{ const: string; title?: string }>; anyOf?: Array<{ const: string; title?: string }> } | undefined;
  if (Array.isArray(source?.enum)) return source.enum.map((value, index) => ({ value, label: source.enumNames?.[index] || value }));
  const titled = source?.oneOf ?? source?.anyOf;
  return Array.isArray(titled) ? titled.map(option => ({ value: option.const, label: option.title || option.const })) : undefined;
}

function initialValue(field: ElicitationSchemaField): FieldValue {
  if (field.type === 'boolean') return field.default === true;
  if (field.type === 'array') return Array.isArray(field.default) ? field.default : [];
  return field.default === undefined ? '' : String(field.default);
}

/** What was filled in. Blank fields are left out, so the tool sees them as not given rather than as empty text. */
function toContent(fields: Fields, values: Record<string, FieldValue>): Record<string, ElicitationFieldValue> {
  const content: Record<string, ElicitationFieldValue> = {};
  for (const [key, field] of fields) {
    const value = values[key];
    if (value === '' || (Array.isArray(value) && value.length === 0)) continue;
    if (field.type === 'number' || field.type === 'integer') content[key] = Number(value);
    // The picker has no time zone, but the tool asked for an exact moment.
    else if (field.type === 'string' && 'format' in field && field.format === 'date-time') content[key] = new Date(String(value)).toISOString();
    else content[key] = value;
  }
  return content;
}

function formatValue(value: ElicitationFieldValue): string {
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
}

export function ElicitationTile({
  requestId, message, requestedSchema, mode, url, elicitationSource, responded, action, content, onRespond,
}: ElicitationTileProps) {
  const formId = useId();
  const fields: Fields = Object.entries(requestedSchema?.properties ?? {});
  const required = requestedSchema?.required ?? [];
  const [values, setValues] = useState(() => Object.fromEntries(fields.map(([key, field]) => [key, initialValue(field)])));
  const setValue = (key: string, value: FieldValue) => setValues(current => ({ ...current, [key]: value }));

  const link = mode === 'url' && url && /^https?:\/\//i.test(url) ? url : undefined;
  const source = elicitationSource && elicitationSource !== '__copilot_agent__' ? elicitationSource : undefined;
  // The browser checks every other rule when the form is sent, but it has no rule for a group of checkboxes.
  const incomplete = fields.some(([key, field]) => {
    if (field.type !== 'array') return false;
    const count = (values[key] as string[]).length;
    const least = required.includes(key) ? Math.max(1, field.minItems ?? 1) : count && (field.minItems ?? 0);
    return count < least || count > (field.maxItems ?? Infinity);
  });

  return (
    <div className="chat-question-tile" role="group" aria-labelledby={`${formId}-message`}>
      <div className="chat-question-label">{mode === 'url' ? 'Link to open' : 'Details needed'}{source && ` for ${source}`}</div>
      <div className="chat-question-text" id={`${formId}-message`}>{message}</div>
      {mode === 'url' && <pre className="chat-approval-detail">{link ?? 'The link is missing or not a web address.'}</pre>}

      {responded ? (
        <div className={`chat-question-answer ${action === 'accept' ? '' : 'dismissed'}`}>
          {action !== 'accept' || !content || !fields.length ? (action ? OUTCOMES[action] : 'Not answered')
            : fields.filter(([key]) => content[key] !== undefined).map(([key, field]) => (
              <div key={key}><span className="elicitation-response-label">{field.title || key}:</span> {formatValue(content[key])}</div>
            ))}
        </div>
      ) : (
        <form
          className="elicitation-form"
          onSubmit={event => {
            event.preventDefault();
            if (link) window.open(link, '_blank', 'noopener,noreferrer');
            onRespond(requestId, 'accept', mode === 'url' ? undefined : toContent(fields, values));
          }}
        >
          {mode !== 'url' && fields.map(([key, field]) => (
            <Field key={key} id={`${formId}-${key}`} name={field.title || key} field={field} required={required.includes(key)}
              value={values[key]} onChange={value => setValue(key, value)} />
          ))}
          <div className="chat-question-actions">
            {(mode !== 'url' || link) && (
              <button type="submit" className="chat-question-btn submit" disabled={incomplete}>{link ? 'Open link' : 'Submit'}</button>
            )}
            <button type="button" className="chat-question-btn" onClick={() => onRespond(requestId, 'decline')}>Decline</button>
            <button type="button" className="chat-question-btn" onClick={() => onRespond(requestId, 'cancel')}>Cancel</button>
          </div>
        </form>
      )}
    </div>
  );
}

function Field({ id, name, field, required, value, onChange }: {
  id: string; name: string; field: ElicitationSchemaField; required: boolean; value: FieldValue; onChange: (value: FieldValue) => void;
}) {
  const options = optionsOf(field);
  const label = <>{name}{required && <span className="elicitation-required" title="Required">*</span>}</>;
  const help = field.description && field.type !== 'boolean' && <div className="elicitation-help" id={`${id}-help`}>{field.description}</div>;
  const described = help ? `${id}-help` : undefined;

  if (field.type === 'boolean') {
    return (
      <label className="elicitation-option">
        <input type="checkbox" checked={value === true} onChange={event => onChange(event.target.checked)} />
        <span>{field.description || name}</span>
      </label>
    );
  }
  if (options && (field.type === 'array' || options.length <= MAX_LISTED_OPTIONS)) {
    const many = field.type === 'array';
    const chosen = many ? value as string[] : [];
    const listed = many || required ? options : [{ value: '', label: 'No answer' }, ...options];
    return (
      <fieldset className="elicitation-field" aria-describedby={described}>
        <legend className="elicitation-field-label">{label}</legend>
        {listed.map(option => (
          <label key={option.value} className="elicitation-option">
            <input
              type={many ? 'checkbox' : 'radio'}
              name={id}
              required={!many && required}
              checked={many ? chosen.includes(option.value) : value === option.value}
              onChange={() => onChange(!many ? option.value
                : chosen.includes(option.value) ? chosen.filter(item => item !== option.value) : [...chosen, option.value])}
            />
            <span>{option.label}</span>
          </label>
        ))}
        {help}
      </fieldset>
    );
  }
  const shared = { id, className: 'elicitation-input', required, value: String(value), 'aria-describedby': described };
  return (
    <div className="elicitation-field">
      <label className="elicitation-field-label" htmlFor={id}>{label}</label>
      {options ? (
        <select {...shared} onChange={event => onChange(event.target.value)}>
          <option value="">Choose…</option>
          {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      ) : field.type === 'number' || field.type === 'integer' ? (
        <input {...shared} type="number" min={field.minimum} max={field.maximum} step={field.type === 'integer' ? 1 : 'any'}
          onChange={event => onChange(event.target.value)} />
      ) : (
        <input {...shared} type={('format' in field && field.format && INPUT_TYPES[field.format]) || 'text'}
          minLength={'minLength' in field ? field.minLength : undefined} maxLength={'maxLength' in field ? field.maxLength : undefined}
          onChange={event => onChange(event.target.value)} />
      )}
      {help}
    </div>
  );
}
