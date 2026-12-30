import React, { useId, useState } from 'react';

interface UserInputTileProps {
  requestId: string;
  question: string;
  choices?: string[];
  allowFreeform?: boolean;
  responded: boolean;
  /** Missing when the question ended without an answer, empty when it was dismissed. */
  answer?: string;
  onRespond: (requestId: string, answer: string, wasFreeform: boolean) => void;
}

export function UserInputTile({
  requestId,
  question,
  choices,
  allowFreeform,
  responded,
  answer,
  onRespond,
}: UserInputTileProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [text, setText] = useState('');
  const questionId = useId();

  const reply = selected ?? text.trim();
  const submit = () => { if (reply) onRespond(requestId, reply, selected === null); };

  return (
    <div className="chat-question-tile" role="group" aria-labelledby={questionId}>
      <div className="chat-question-label">Question</div>
      <div className="chat-question-text" id={questionId}>{question}</div>

      {responded ? (
        <div className={`chat-question-answer ${answer ? '' : 'dismissed'}`}>
          {answer || (answer === undefined ? 'Not answered' : 'Dismissed')}
        </div>
      ) : (
        <>
          {!!choices?.length && (
            <div className="chat-question-choices">
              {choices.map(choice => (
                <button
                  key={choice}
                  type="button"
                  className={`chat-question-choice ${selected === choice ? 'selected' : ''}`}
                  aria-pressed={selected === choice}
                  onClick={() => { setSelected(choice); setText(''); }}
                >
                  {choice}
                </button>
              ))}
            </div>
          )}
          {(allowFreeform || !choices?.length) && (
            <input
              type="text"
              className="chat-question-input"
              aria-label="Your answer"
              placeholder="Type your answer…"
              value={text}
              onChange={event => { setText(event.target.value); setSelected(null); }}
              onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit(); }}
            />
          )}
          <div className="chat-question-actions">
            <button type="button" className="chat-question-btn submit" disabled={!reply} onClick={submit}>Send answer</button>
            <button type="button" className="chat-question-btn" onClick={() => onRespond(requestId, '', false)}>Dismiss</button>
          </div>
        </>
      )}
    </div>
  );
}
