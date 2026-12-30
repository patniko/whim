import React from "react";
import { focusNextRow } from "./row-navigation";

/** Page replacement bounds retained list data; navigation never drains all pages. */
export function PageControls({
  nextCursor,
  load,
  scope,
  trail,
}: {
  nextCursor: string | null;
  load: (cursor?: string) => Promise<void>;
  scope: string;
  /** The cursors that led to this page, if whoever loads the list keeps them. */
  trail?: string[];
}) {
  const nav = React.useRef<HTMLElement>(null);
  const [visited, setCursors] = React.useState<Array<string | undefined>>([undefined]);
  const cursors = trail ? [undefined, ...trail] : visited;
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const generation = React.useRef(0);
  const admitted = React.useRef(false);
  React.useEffect(() => {
    generation.current++;
    admitted.current = false;
    setBusy(false);
    setCursors([undefined]);
    setError("");
    return () => { generation.current++; };
  }, [scope]);
  const navigate = async (next: Array<string | undefined>) => {
    if (admitted.current) return;
    admitted.current = true;
    const epoch = generation.current;
    setBusy(true);
    setError("");
    const list = nav.current?.parentElement;
    try {
      await load(next[next.length - 1]);
      if (generation.current === epoch) {
        setCursors(next);
        if (list) {
          list.scrollTop = 0;
          focusNextRow(list, 1);
        }
      }
    } catch (failure) {
      if (generation.current === epoch) {
        console.error("[list] navigation failed", failure);
        setError("Couldn't load more items. Please try again.");
      }
    } finally {
      if (generation.current === epoch) {
        admitted.current = false;
        setBusy(false);
      }
    }
  };
  if (!nextCursor && cursors.length < 2 && !busy && !error) return null;
  return (
    <nav ref={nav} className="list-navigation" aria-label="Browse list" aria-busy={busy}>
      {cursors.length > 1 && <button
        type="button"
        disabled={busy}
        onClick={() => void navigate(cursors.slice(0, -1))}
      >
        Previous
      </button>}
      {nextCursor && <button
        type="button"
        disabled={busy}
        onClick={() => nextCursor && void navigate([...cursors, nextCursor])}
      >
        Next
      </button>}
      {busy && <span role="status">Loading...</span>}
      {error && <p role="alert">{error}</p>}
    </nav>
  );
}
