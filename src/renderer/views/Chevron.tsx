import React from 'react';
import { ChevronRight } from 'lucide-react';

/** Shows whether what a row folds away is open. */
export function Chevron({ open }: { open: boolean }): React.ReactElement {
  return <ChevronRight className={open ? 'chevron open' : 'chevron'} size={14} aria-hidden />;
}
