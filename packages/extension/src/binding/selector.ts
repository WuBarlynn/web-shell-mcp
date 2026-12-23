// Constrained selectors for manual bindings. The selector must identify exactly
// one node in the current document and may only use structural parts: tag names,
// conservative ids/classes, an optional data-testid and :nth-of-type. Dynamic
// ids, hashed class names, text, URLs and attribute values with numbers are
// never emitted, and the same grammar is validated by the background worker
// before a binding is stored or used.
import { isBlockTag } from '../adapters/dom-grid';

const MAX_SELECTOR_CHARS = 400;
const MAX_DEPTH = 8;
const TOKEN = /^[a-z][a-z0-9-]*(?:#[A-Za-z][A-Za-z0-9_-]{0,31})?(?:\.[A-Za-z][A-Za-z0-9_-]{0,31}){0,2}(?:\[data-testid="[A-Za-z][A-Za-z0-9_-]{0,31}"\])?(?::nth-of-type\(\d{1,3}\))?$/;

export function isValidSelector(selector: string): boolean {
  if (typeof selector !== 'string' || !selector || selector.length > MAX_SELECTOR_CHARS) return false;
  const parts = selector.split(' > ');
  if (parts.length > MAX_DEPTH) return false;
  return parts.every((p) => TOKEN.test(p));
}

function stableId(el: Element): string | null {
  const id = el.id;
  if (!id || id.length > 40) return null;
  // Dynamic ids usually embed a long number, a uuid fragment or only hex.
  if (/\d{3,}/.test(id) || /[0-9a-f]{8,}/i.test(id)) return null;
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(id)) return null;
  return id;
}

function stableClasses(el: Element): string[] {
  const raw = typeof el.className === 'string' ? el.className : '';
  return raw
    .split(/\s+/)
    .filter(
      (c) =>
        c.length > 0 &&
        c.length <= 32 &&
        /^[A-Za-z][A-Za-z0-9_-]*$/.test(c) &&
        !/\d{3,}/.test(c) &&
        !/[0-9a-f]{8,}/i.test(c)
    )
    .slice(0, 2);
}

function tokenFor(el: Element): string {
  let token = el.tagName.toLowerCase();
  const id = stableId(el);
  if (id) return token + '#' + id;
  for (const cls of stableClasses(el)) token += '.' + cls;
  const testid = el.getAttribute('data-testid');
  if (testid && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(testid)) token += `[data-testid="${testid}"]`;
  const parent = el.parentElement;
  if (parent) {
    const sameTag = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
    if (sameTag.length > 1) token += `:nth-of-type(${sameTag.indexOf(el) + 1})`;
  }
  return token;
}

function matchesExactlyOne(selector: string): boolean {
  try {
    return document.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

/**
 * Build the shortest unique selector by walking up from the element. Returns
 * null when no selector within the depth/grammar budget is unique, in which
 * case the caller must refuse the binding instead of storing a guess.
 */
export function buildSelector(el: HTMLElement): string | null {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < MAX_DEPTH; depth++) {
    if (cur === document.documentElement) break;
    parts.unshift(tokenFor(cur));
    const selector = parts.join(' > ');
    if (selector.length > MAX_SELECTOR_CHARS) return null;
    if (isValidSelector(selector) && matchesExactlyOne(selector)) return selector;
    if (cur === document.body) break;
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Turn a click into the output root the user probably meant: clicking a single
 * row expands to the nearest ancestor that clearly contains rows, but never to
 * the page body.
 */
export function candidateOutputRoot(target: HTMLElement): HTMLElement {
  let cur: HTMLElement | null = target;
  for (let depth = 0; depth < 8 && cur; depth++) {
    if (cur === document.body || cur === document.documentElement) break;
    if (cur.tagName === 'PRE') return cur;
    if (cur.children.length === 1 && cur.children[0].tagName === 'PRE') return cur;
    const blocks = Array.from(cur.children).filter((c) => isBlockTag(c.tagName));
    if (blocks.length >= 2) return cur;
    cur = cur.parentElement;
  }
  return target;
}
