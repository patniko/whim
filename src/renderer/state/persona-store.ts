import type { AgentPersona } from '../../shared/ipc-contract';
import { reconcileByKey } from './reconcile';

export interface PersonaState {
  personas: AgentPersona[];
  hydrated: boolean;
}

type Listener = () => void;

/** The agents set up in Settings, for the lists that show their emoji. */
class PersonaStore {
  private state: PersonaState = {
    personas: [],
    hydrated: false,
  };
  private listeners: Set<Listener> = new Set();

  getState(): Readonly<PersonaState> {
    return this.state;
  }

  setPersonas(personas: AgentPersona[]): void {
    personas = reconcileByKey(this.state.personas, personas, persona => persona.id);
    if (personas === this.state.personas && this.state.hydrated) return;
    this.state = { ...this.state, personas, hydrated: true };
    this.notify();
  }

  reset(): void {
    this.state = { personas: [], hydrated: false };
    this.notify();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const personaStore = new PersonaStore();
