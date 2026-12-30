import type { IpcEventChannel } from '../shared/ipc-contract';
import type * as Database from './database';
import type { getActivityStats } from './activity-stats';
import type { initWorkspace } from './workspace';
import type { indexSkills, indexSkillsBatch } from './storage-index';
import type { compactOldSegments } from './compaction';
import type * as Workspace from './workspace';
import type * as Schedules from './services/skill-schedule-store';
import type * as Artifacts from './canvas/artifact-store';
import type { writeDocument, readDocument, prepareSpaceFolder } from './storage-documents';
import type * as Skills from './storage-skills';
import type { RuntimeHistory } from './runtime-history';

export type StorageCommands = Omit<typeof Database, 'getDatabase' | 'isInitialized'>
  & typeof Skills
  & Pick<typeof Workspace, 'readCanvas' | 'materializeSpaceCanvas' | 'moveSpaceFolder' | 'deleteSpaceFolder' | 'saveAttachment' | 'createPage' | 'readPage' | 'listPages'>
  & Pick<typeof Schedules, 'getSkillSchedule' | 'listSkillSchedules' | 'importSkillSchedules' | 'saveSkillSchedule' | 'clearSkillSchedule' | 'deleteSkillSchedule' | 'claimScheduledRun' | 'recordScheduledRunLaunch' | 'completeScheduledRun' | 'failScheduledRun'>
  & Pick<typeof Artifacts, 'bindArtifact' | 'publishArtifact' | 'acknowledgeArtifactPublication' | 'setArtifactStatus' | 'getArtifact' | 'listArtifacts' | 'writeArtifactFile'>
  & {
  getActivityStats: typeof getActivityStats;
  initWorkspace: typeof initWorkspace;
  indexSkills: typeof indexSkills;
  indexSkillsBatch: typeof indexSkillsBatch;
  compactOldSegments: typeof compactOldSegments;
  writeDocument: typeof writeDocument;
  readDocument: typeof readDocument;
  prepareSpaceFolder: typeof prepareSpaceFolder;
  openRuntimeHistory: RuntimeHistory['open'];
  appendRuntimeHistory: RuntimeHistory['append'];
  queryRuntimeHistory: RuntimeHistory['page'];
  removeRuntimeHistory: RuntimeHistory['remove'];
};
export interface StorageNotification { notification: true; channel: IpcEventChannel; args: unknown[] }
export type StorageMethod = keyof StorageCommands;
export interface StorageRequest {
  id: number;
  generation: number;
  method: StorageMethod;
  args: unknown[];
}
export type StorageReply =
  | { id: number; ok: true; value: unknown; durationMs: number }
  | { id: number; ok: false; error: string; durationMs: number };
