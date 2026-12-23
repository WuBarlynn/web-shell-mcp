/**
 * Redaction for data that leaves the local machine (tool results, logs).
 *
 * Listings only need to identify *where* a terminal lives. Query strings,
 * fragments and credentials can carry session tokens, customer identifiers or
 * one-time codes, so they are dropped before a URL is returned to an MCP client.
 */
export function redactUrl(raw: string): string {
  const value = String(raw ?? '');
  if (!value) return '';
  // Opaque internal URLs are already non-identifying.
  if (value === 'about:blank' || value.startsWith('about:srcdoc')) return value;
  try {
    const u = new URL(value);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      const port = u.port ? `:${u.port}` : '';
      return `${u.protocol}//${u.hostname}${port}${u.pathname}`;
    }
    if (u.protocol === 'blob:' || u.protocol === 'data:') return u.protocol;
    if (u.protocol === 'chrome-extension:' || u.protocol === 'moz-extension:') return u.protocol;
    // file:, ftp:, ws:, custom app schemes: keep the scheme only.
    return u.protocol;
  } catch {
    return '(unparsable url)';
  }
}

/** Titles are free-form page text; cap them so a page cannot flood a listing. */
export function redactTitle(raw: string, max = 120): string {
  const t = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}
