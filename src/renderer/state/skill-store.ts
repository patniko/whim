import type { Skill } from '../../shared/types';
import { reconcileByKey } from './reconcile';

export interface SkillState {
  skills: Skill[];
  hydrated: boolean;
}

type Listener = () => void;

class SkillStore {
  private state: SkillState = { skills: [], hydrated: false };
  private listeners: Set<Listener> = new Set();

  getState(): Readonly<SkillState> {
    return this.state;
  }

  setSkills(skills: Skill[]): void {
    skills = reconcileByKey(this.state.skills, skills, skill => skill.id);
    if (skills === this.state.skills && this.state.hydrated) return;
    this.update({ skills, hydrated: true });
  }

  reset(): void {
    this.update({ skills: [], hydrated: false });
  }

  getSkill(id: string): Skill | undefined {
    return this.state.skills.find(s => s.id === id);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private update(state: SkillState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

export const skillStore = new SkillStore();
