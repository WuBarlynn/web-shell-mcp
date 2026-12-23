// Stable per-document terminal handles with identity generations.
//
// A handle is only valid for the exact terminal identity that was registered
// when it was issued: same mode, same xterm instance object (if any) and same
// manual-binding selector. When the page replaces the instance, loses ownership
// of the node, changes the render mode or re-binds the selector, the old id is
// retired and must fail even if the caller did not call list() again.
import { forgetTerminal } from './xterm';

export type TerminalMode = 'instance' | 'dom' | 'canvas' | 'hterm' | 'dom-grid';

export interface TerminalIdentity {
  mode: TerminalMode;
  /** Xterm instance object for `instance` mode, null for every other mode. */
  instance: object | null;
  /** Manual-binding read selector, so a re-bound selector invalidates the id. */
  binding?: string | null;
}

export interface Registration {
  id: string;
  el: HTMLElement;
  identity: TerminalIdentity;
}

const elToReg = new WeakMap<Element, Registration>();
const idToReg = new Map<string, Registration>();
// Bounded tombstones so a request for a replaced handle can report
// STALE_SESSION instead of a generic "not found" while memory stays bounded.
const retired = new Map<string, number>();
const RETIRED_LIMIT = 512;
let nextId = 1;

function identityEqual(a: TerminalIdentity, b: TerminalIdentity): boolean {
  return a.mode === b.mode && a.instance === b.instance && (a.binding ?? null) === (b.binding ?? null);
}

function retire(id: string): void {
  retired.set(id, Date.now());
  while (retired.size > RETIRED_LIMIT) {
    const oldest = retired.keys().next().value;
    if (oldest === undefined) break;
    retired.delete(oldest);
  }
}

function drop(reg: Registration): void {
  idToReg.delete(reg.id);
  if (elToReg.get(reg.el) === reg) elToReg.delete(reg.el);
  forgetTerminal(reg.el);
  retire(reg.id);
}

/** Register (or re-confirm) the handle for an element and identity. */
export function idFor(el: HTMLElement, identity: TerminalIdentity): string {
  const existing = elToReg.get(el);
  if (existing) {
    if (identityEqual(existing.identity, identity)) return existing.id;
    drop(existing);
  }
  const id = 't' + nextId++;
  const reg: Registration = { id, el, identity };
  elToReg.set(el, reg);
  idToReg.set(id, reg);
  return id;
}

export function registrationFor(id: string): Registration | undefined {
  return idToReg.get(id);
}

export function isRetired(id: string): boolean {
  return retired.has(id);
}

/** Explicitly retire a handle (identity changed or the binding was superseded). */
export function invalidate(id: string): void {
  const reg = idToReg.get(id);
  if (reg) drop(reg);
}

/** Retire the handle registered for this element, if it has one. */
export function invalidateElement(el: Element): void {
  const reg = elToReg.get(el);
  if (reg) drop(reg);
}

// Drop handles for nodes that left the document so a re-mounted terminal gets
// a fresh, usable handle instead of an id that can no longer resolve.
export function pruneDetached(): void {
  for (const reg of Array.from(idToReg.values())) {
    if (reg.el.isConnected) continue;
    drop(reg);
  }
}
