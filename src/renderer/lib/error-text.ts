/** What went wrong, without the wrapper Electron puts around an error thrown in the main process. */
export function errorText(error: unknown, fallback = 'Something went wrong. Please try again.'): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '') || fallback;
}
