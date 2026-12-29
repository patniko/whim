import React, { createContext, useContext, useEffect, useRef } from 'react';
import { ChevronLeft } from 'lucide-react';
import type { WebRemoteEvent } from '../main/web/event-hub';
import type { AgentPersona } from '../shared/ipc-contract';
import type { Page } from '../shared/paging';
import type { WebRemoteClient } from './lib/client';
import type { Prompt } from './lib/interactions';
import type { List } from './lib/use-list';

/** What every screen of the phone client shares. */
export interface Whim {
  client: WebRemoteClient;
  online: boolean;
  /** Goes up when whim is back or events were missed, so what is on screen has to load again. */
  resyncs: number;
  agents: AgentPersona[];
  prompts: Prompt[];
  /** Hear about everything that happens. Returns a function that stops it. */
  subscribe: (listener: (event: WebRemoteEvent) => void) => () => void;
  /** Tell the user something, such as why an action didn't work. */
  notify: (message: string) => void;
  /** Do something, and tell the user when it fails. Resolves to whether it worked. */
  attempt: (whatFailed: string, action: () => Promise<unknown>) => Promise<boolean>;
  /** Take away a prompt that was answered. */
  dismiss: (requestId: string) => void;
  openCanvas: (documentId: string, title?: string) => void;
  openWorker: (agentId: string) => void;
}

export const WhimContext = createContext<Whim | null>(null);

export function useWhim(): Whim {
  return useContext(WhimContext)!;
}

export function useWhimEvents(listener: (event: WebRemoteEvent) => void): void {
  const { subscribe } = useWhim();
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => subscribe((event) => latest.current(event)), [subscribe]);
}

export function Empty({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {detail && <span>{detail}</span>}
    </div>
  );
}

/** Stands in for something that could not be loaded. */
export function LoadError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="empty" role="alert">
      <strong>{message}</strong>
      <button onClick={retry}>Try again</button>
    </div>
  );
}

/** Rows of a list, or what to show when there are none. */
export function Rows<T>({ list, what, empty, rowId, render }: {
  list: List<Page<T>>;
  /** What the rows are, for messages. */
  what: string;
  empty: React.ReactNode;
  rowId: (row: T) => string;
  render: (row: T) => React.ReactNode;
}) {
  const { page, failed, refresh, more } = list;
  const rows = page?.items ?? [];
  return (
    <>
      {failed && <LoadError message={`Could not load ${what}.`} retry={refresh} />}
      {!page && !failed && <p className="empty">Loading…</p>}
      {page && rows.length === 0 && empty}
      {rows.length > 0 && <ul className="rows">{rows.map((row) => <li key={rowId(row)}>{render(row)}</li>)}</ul>}
      {page?.nextCursor && <button onClick={more}>Show more</button>}
    </>
  );
}

export function OfflineNote() {
  const { online } = useWhim();
  return online ? null : <p className="offline" role="status">Not connected to whim. Trying again…</p>;
}

/** The top of a screen that covers the lists. */
export function ScreenHeader({ title, subtitle, onBack, children }: {
  title: string;
  subtitle?: React.ReactNode;
  onBack: () => void;
  children?: React.ReactNode;
}) {
  return (
    <header className="screen-top">
      <button className="icon-btn" onClick={onBack} aria-label="Back"><ChevronLeft size={26} aria-hidden /></button>
      <div className="screen-title">
        <h2>{title}</h2>
        {subtitle && <div className="meta">{subtitle}</div>}
      </div>
      {children}
      <OfflineNote />
    </header>
  );
}
