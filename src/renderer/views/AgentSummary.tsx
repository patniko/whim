import React from 'react';
import { spaceStore } from '../state/space-store';
import { agentStore } from '../state/agent-store';
import { useStore } from './useStore';

type Part = [count: number, one: string, many: string];

/** "3 workers finished and 1 needs you", leaving out what there is none of. Only the first part says what is counted. */
function sentence(parts: Part[], [one, many] = ['', '']): string {
  const said = parts.filter(([count]) => count > 0).map(([count, singular, plural], index) => {
    const what = index > 0 ? '' : count === 1 ? one : many;
    return `${count}${what && ` ${what}`} ${count === 1 ? singular : plural}`;
  });
  return [said.slice(0, -1).join(', '), ...said.slice(-1)].filter(Boolean).join(' and ');
}

/** What is going on, in a sentence or two above the list of workers. Nothing when there are none. */
export function AgentSummary(): React.ReactElement | null {
  const spaces = useStore(spaceStore).page?.counts;
  const workers = useStore(agentStore).page?.counts;
  const work = workers && sentence([
    [workers.waiting, 'needs you', 'need you'],
    [workers.running, 'is working', 'are working'],
    [workers.completed, 'finished', 'finished'],
    [workers.failed, 'failed', 'failed'],
  ], ['worker', 'workers']);
  if (!work) return null;
  const details = spaces && sentence([
    [spaces.scheduled ?? 0, 'has a due date', 'have a due date'],
    [spaces.recurring ?? 0, 'repeats', 'repeat'],
  ]);

  return (
    <>
      <div className="agent-summary-header"><span className="summary-icon" aria-hidden="true">✦</span> Summary</div>
      <p className="agent-summary-body">{work}.</p>
      {spaces && spaces.open > 0 ? (
        <p className="agent-summary-body">
          You have {spaces.open} open {spaces.open === 1 ? 'space' : 'spaces'}.{details ? ` ${details}.` : ''}
        </p>
      ) : null}
    </>
  );
}
