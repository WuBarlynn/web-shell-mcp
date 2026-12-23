// Stable per-document terminal handles. The page hook hands these ids to the
// extension; ids are only valid while the element stays connected.
import { forgetTerminal } from './xterm';

const elToId = new WeakMap<Element, string>();
const idToEl = new Map<string, HTMLElement>();
let nextId = 1;

export function idFor(el: HTMLElement): string {
  let id = elToId.get(el);
  if (!id) {
    id = 't' + nextId++;
    elToId.set(el, id);
    idToEl.set(id, el);
  }
  return id;
}

export function elementFor(id: string): HTMLElement | undefined {
  return idToEl.get(id);
}

// Drop both directions of the mapping (and instance caches) so removed nodes do
// not keep handing out ids that snapshot()/input() can no longer resolve.
export function pruneDetached(): void {
  for (const [id, el] of idToEl) {
    if (el.isConnected) continue;
    idToEl.delete(id);
    elToId.delete(el);
    forgetTerminal(el);
  }
}
