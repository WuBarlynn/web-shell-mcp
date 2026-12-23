import crypto from 'node:crypto';

/**
 * Opaque session handles.
 *
 * Callers must treat a session id as an unguessable token and never parse it.
 * The owner keeps the mapping handle -> target, where a target is the full
 * identity of one terminal instance:
 *
 *   browser connection + tabId + frameId + documentId + terminalId
 *
 * documentId is minted by the content script for each document instance, and
 * terminalId is minted by the page hook for each terminal instance, so a
 * navigation, a re-mount or an instance replacement produces a new target.
 * Old handles are dropped instead of being retargeted.
 */
export interface SessionTarget {
  clientId: number;
  tabId: number;
  frameId: number;
  /** Empty for legacy extensions that do not report a document id. */
  docId: string;
  terminalId: string;
}

export function targetKey(t: SessionTarget): string {
  return `${t.clientId}:${t.tabId}:${t.frameId}:${t.docId}:${t.terminalId}`;
}

export class StaleSessionError extends Error {
  readonly code = 'STALE_SESSION';
  constructor(message: string) {
    super(message);
    this.name = 'StaleSessionError';
  }
}

export class SessionRegistry {
  private handles = new Map<string, SessionTarget>();
  private byTarget = new Map<string, string>();

  /** Same target -> same handle; a new target always gets a fresh handle. */
  issue(target: SessionTarget): string {
    const key = targetKey(target);
    const existing = this.byTarget.get(key);
    if (existing) return existing;
    const handle = `s_${crypto.randomBytes(9).toString('base64url')}`;
    this.handles.set(handle, target);
    this.byTarget.set(key, handle);
    return handle;
  }

  resolve(session: string): SessionTarget {
    const target = this.handles.get(session);
    if (!target) {
      throw new StaleSessionError(
        `STALE_SESSION: "${session}" is not a live session id (it may belong to a closed tab, a reloaded document or a replaced terminal). Call list_sessions and use the id it returns.`
      );
    }
    return target;
  }

  has(session: string): boolean {
    return this.handles.has(session);
  }

  /**
   * Keep only the targets seen in a successful listing of this browser.
   * Terminals that disappeared (closed, re-mounted, document replaced) lose
   * their handles here.
   */
  retainClient(clientId: number, seen: Set<string>): void {
    for (const [key, handle] of this.byTarget) {
      const target = this.handles.get(handle);
      if (!target || target.clientId !== clientId) continue;
      if (seen.has(key)) continue;
      this.byTarget.delete(key);
      this.handles.delete(handle);
    }
  }

  invalidateClient(clientId: number): void {
    for (const [key, handle] of this.byTarget) {
      const target = this.handles.get(handle);
      if (!target || target.clientId !== clientId) continue;
      this.byTarget.delete(key);
      this.handles.delete(handle);
    }
  }

  get size(): number {
    return this.handles.size;
  }
}

/** Parse the internal key a browser sends in its terminal list. */
export function parseBrowserKey(raw: string): { tabId: number; frameId: number; docId: string; terminalId: string } | null {
  const withDoc = /^(\d+):(\d+):([A-Za-z0-9_-]{0,64}):(t\d+)$/.exec(raw);
  if (withDoc) {
    return { tabId: Number(withDoc[1]), frameId: Number(withDoc[2]), docId: withDoc[3], terminalId: withDoc[4] };
  }
  const legacy = /^(\d+):(\d+):(t\d+)$/.exec(raw);
  if (legacy) {
    return { tabId: Number(legacy[1]), frameId: Number(legacy[2]), docId: '', terminalId: legacy[3] };
  }
  return null;
}
