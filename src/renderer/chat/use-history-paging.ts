import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { ChatMessage } from '../../shared/chat-types';
import { prependHistoryPage, type ChatHistoryPaging, type ChatHistorySource } from './transcript-layout';

export function useHistoryPaging(
  source: ChatHistorySource | undefined,
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>,
): ChatHistoryPaging | undefined {
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const loadPage = source?.loadOlder;

  // Reset when leaving a source, not when entering the next: the transcript may ask for a page before this effect runs.
  useEffect(() => () => {
    generation.current++;
    inFlight.current = false;
    setLoading(false);
    setFailed(false);
  }, [loadPage]);

  const loadOlder = useCallback(async () => {
    if (!loadPage || inFlight.current) return;
    const epoch = generation.current;
    inFlight.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const older = await loadPage();
      if (generation.current === epoch) {
        setMessages(current => prependHistoryPage(current, older));
      }
    } catch (failure) {
      console.error('[chat] Loading earlier messages failed:', failure);
      if (generation.current === epoch) setFailed(true);
    } finally {
      if (generation.current === epoch) {
        inFlight.current = false;
        setLoading(false);
      }
    }
  }, [loadPage, setMessages]);

  return source ? { hasOlder: source.hasOlder, loading, failed, loadOlder } : undefined;
}
