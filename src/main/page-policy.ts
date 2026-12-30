/**
 * What whim's own pages may load, in its windows and in a browser. Text that
 * agents and websites wrote is shown there, so scripts only come from whim.
 */
export const PAGE_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // The editor and React set styles on elements.
  "style-src 'self' 'unsafe-inline'",
  // Canvases can show pictures from the web.
  "img-src 'self' https: http: data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
];
