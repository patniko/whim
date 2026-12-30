import { Hold } from './hold';

/**
 * Taken while a native dialog is open. The dialog takes focus from the panel,
 * which would otherwise look like the user clicking away.
 */
export const autoHideHold = new Hold();
