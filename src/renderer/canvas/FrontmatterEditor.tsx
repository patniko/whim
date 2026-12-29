import React, { useId, useState } from 'react';

export interface FrontmatterEditorProps {
  frontmatter: Record<string, unknown>;
  agents: ReadonlyArray<{ handle: string; emoji?: string }>;
  /** Offer every property whim uses, not only the ones the file has. */
  showAll: boolean;
  readOnly: boolean;
  onChange: (updated: Record<string, unknown>) => void;
}

/** Edited here as text. The rest is shown, except what other parts of the app manage. */
const TEXT_FIELDS = [
  { key: 'name', label: 'Name', placeholder: 'Skill name' },
  { key: 'description', label: 'Description', placeholder: 'Brief description' },
  { key: 'instructions', label: 'Instructions', placeholder: 'Instructions for Run Canvas' },
] as const;
const AGENT_FIELD = 'preferred_agent';
const MANAGED_KEYS = ['skills', 'skill_invocation'];

const asText = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value);

export function FrontmatterEditor({ frontmatter, agents, showAll, readOnly, onChange }: FrontmatterEditorProps) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);

  const isSet = (key: string) => frontmatter[key] !== undefined && frontmatter[key] !== null;
  /** Lists and nested values have no text to edit. */
  const isField = (key: string) => typeof frontmatter[key] !== 'object' || frontmatter[key] === null;
  const fields = TEXT_FIELDS.filter(({ key }) => isField(key) && (showAll || isSet(key)));
  const showAgent = isField(AGENT_FIELD) && (showAll || isSet(AGENT_FIELD));
  const shown = [...fields.map(({ key }) => key as string), ...(showAgent ? [AGENT_FIELD] : []), ...MANAGED_KEYS];
  const extraKeys = Object.keys(frontmatter).filter(key => !shown.includes(key) && isSet(key));

  const change = (key: string, value: string) => {
    const next = { ...frontmatter, [key]: value };
    if (!value.trim() && (key === 'instructions' || key === AGENT_FIELD)) delete next[key];
    onChange(next);
  };

  const agent = String(frontmatter[AGENT_FIELD] ?? '');
  const summary = [
    ...fields.filter(({ key }) => isSet(key)).map(({ key }) => key === 'instructions' ? 'Runnable instructions' : String(frontmatter[key])),
    showAgent && agent ? `@${agent}` : '',
  ].filter(Boolean).join(' — ') || 'Properties';

  return (
    <div className={`frontmatter-editor${expanded ? ' expanded' : ''}`}>
      <button
        className="frontmatter-header"
        onClick={() => setExpanded(e => !e)}
        type="button"
        aria-expanded={expanded}
        aria-label={`Properties: ${summary}`}
      >
        <span className={`frontmatter-chevron${expanded ? ' open' : ''}`} aria-hidden>›</span>
        <span className="frontmatter-summary" title={summary}>{summary}</span>
      </button>
      {expanded && (
        <div className="frontmatter-fields">
          {fields.map(({ key, label, placeholder }) => {
            const props = {
              id: `${id}-${key}`,
              value: String(frontmatter[key] ?? ''),
              placeholder,
              readOnly,
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(key, e.target.value),
            };
            const isLong = key === 'instructions';
            return (
              <div key={key} className={`frontmatter-field${isLong ? ' frontmatter-field-stacked' : ''}`}>
                <label className="frontmatter-label" htmlFor={props.id}>{label}</label>
                {isLong
                  ? <textarea className="frontmatter-input frontmatter-textarea" rows={4} {...props} />
                  : <input type="text" className="frontmatter-input" {...props} />}
              </div>
            );
          })}
          {showAgent && (
            <div className="frontmatter-field">
              <label className="frontmatter-label" htmlFor={`${id}-agent`}>Agent</label>
              <select
                id={`${id}-agent`}
                className="frontmatter-input"
                value={agent}
                disabled={readOnly}
                onChange={(e) => change(AGENT_FIELD, e.target.value)}
              >
                <option value="">Default agent</option>
                {agent && !agents.some(({ handle }) => handle === agent) && <option value={agent}>@{agent}</option>}
                {agents.map(({ handle, emoji }) => (
                  <option key={handle} value={handle}>
                    {emoji ? `${emoji} ` : ''}@{handle}
                  </option>
                ))}
              </select>
            </div>
          )}
          {extraKeys.length > 0 && (
            <div className="frontmatter-extra">
              {extraKeys.map(key => (
                <div key={key} className="frontmatter-extra-item">
                  <span className="frontmatter-extra-key">{key}</span>
                  <span className="frontmatter-extra-value" title={asText(frontmatter[key])}>{asText(frontmatter[key])}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
