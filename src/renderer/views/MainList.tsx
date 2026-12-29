import React from 'react';
import { spaceStore } from '../state/space-store';
import { AgentsList, type AgentsListActions } from './AgentsList';
import { HistoryView, type HistoryViewActions } from './HistoryView';
import { SkillsList, type SkillsListActions } from './SkillsList';
import { SpacesList, type SpacesListActions } from './SpacesList';
import { useStore } from './useStore';

export interface MainListProps {
  spaces: SpacesListActions;
  workers: AgentsListActions;
  skills: SkillsListActions;
  activity: HistoryViewActions;
}

/** The list for the open tab. */
export function MainList({ spaces, workers, skills, activity }: MainListProps): React.ReactElement {
  const { filter } = useStore(spaceStore);
  switch (filter) {
    case 'agents': return <AgentsList actions={workers} />;
    case 'skills': return <SkillsList actions={skills} />;
    case 'closed': return <HistoryView actions={activity} />;
    case 'open': return <SpacesList actions={spaces} />;
  }
}
