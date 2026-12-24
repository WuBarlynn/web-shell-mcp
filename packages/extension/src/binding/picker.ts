// Guided manual binding (MAIN world). The user starts a pick from the popup;
// this module draws an overlay, highlights the node under the pointer, and
// resolves with a constrained selector plus a non-sensitive preview (row/char
// counts only). Escape cancels the root pick and skips the optional input pick.
import { domGridRows } from '../adapters/dom-grid';
import { isTextInputTarget } from '../input/synthetic';
import { buildSelector, candidateOutputRoot } from './selector';

export interface PickPreview {
  rows: number;
  chars: number;
  matches: number;
}

export interface PickResult {
  kind: 'read' | 'input';
  selector?: string;
  skipped?: boolean;
  preview?: PickPreview;
}

const HOST_ID = '__wsm_pick_host';
let active: { cancel: (message: string) => void } | null = null;

export function cancelPick(message = 'PICK_CANCELLED: selection was cancelled'): void {
  active?.cancel(message);
}

function isHtmlElement(node: EventTarget | null): node is HTMLElement {
  return !!node && (node as HTMLElement).nodeType === 1;
}

export function startPick(step: 'root' | 'input'): Promise<PickResult> {
  cancelPick('PICK_CANCELLED: a newer selection replaced this one');
  return new Promise<PickResult>((resolve, reject) => {
    const doc = document;
    const host = doc.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = doc.createElement('style');
    style.textContent = `
      .hint {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
        max-width: 90vw; padding: 8px 14px; border-radius: 6px;
        background: rgba(15, 23, 42, 0.92); color: #f8fafc;
        font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35); white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
      }
      .hint.error { background: rgba(153, 27, 27, 0.95); }
      .box {
        position: fixed; display: none; pointer-events: none;
        border: 2px solid #38bdf8; background: rgba(56, 189, 248, 0.14);
        box-shadow: 0 0 0 9999px rgba(15, 23, 42, 0.08);
      }
    `;
    const hint = doc.createElement('div');
    hint.className = 'hint';
    hint.textContent =
      step === 'root'
        ? '手动绑定：点击终端输出区域（Esc 取消）'
        : '手动绑定：点击终端的输入框（Esc 跳过输入绑定）';
    const box = doc.createElement('div');
    box.className = 'box';
    shadow.append(style, hint, box);
    (doc.body || doc.documentElement).appendChild(host);

    let done = false;

    // Single exit path. Removing the overlay must not depend on `done`, or a
    // failure would leave the overlay and listeners behind forever.
    function removeUi(): void {
      doc.removeEventListener('mousemove', onMove, true);
      doc.removeEventListener('click', onClick, true);
      doc.removeEventListener('keydown', onKey, true);
      host.remove();
      if (active && active.cancel === cancel) active = null;
    }

    function finish(fn: () => void): void {
      if (done) return;
      done = true;
      removeUi();
      fn();
    }

    function fail(message: string): void {
      finish(() => reject(new Error(message)));
    }

    function cancel(message: string): void {
      fail(message);
    }

    function showError(message: string): void {
      hint.className = 'hint error';
      hint.textContent = message;
    }

    function draw(target: HTMLElement): void {
      const rect = target.getBoundingClientRect();
      box.style.display = 'block';
      box.style.left = rect.left + 'px';
      box.style.top = rect.top + 'px';
      box.style.width = Math.max(0, rect.width) + 'px';
      box.style.height = Math.max(0, rect.height) + 'px';
    }

    function onMove(ev: MouseEvent): void {
      const target = isHtmlElement(ev.target) ? ev.target : null;
      if (!target) return;
      const candidate = step === 'root' ? candidateOutputRoot(target) : target;
      draw(candidate);
    }

    function onKey(ev: KeyboardEvent): void {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      // The page (terminal, modal) must not also handle the cancel key.
      ev.stopImmediatePropagation();
      if (step === 'input') {
        finish(() => resolve({ kind: 'input', skipped: true }));
      } else {
        fail('PICK_CANCELLED: selection was cancelled');
      }
    }

    function onClick(ev: MouseEvent): void {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      const raw = isHtmlElement(ev.target) ? ev.target : null;
      if (!raw) return;
      if (step === 'root') {
        const root = candidateOutputRoot(raw);
        // Clicking the page background must not produce a body-wide binding
        // that would read menus and buttons as terminal text.
        if (root === doc.body || root === doc.documentElement) {
          showError('这里是页面背景：请点击终端输出区域本身');
          return;
        }
        const selector = buildSelector(root);
        if (!selector) {
          showError('无法绑定：该区域没有稳定且唯一的定位方式，请点击更具体的终端区域');
          return;
        }
        const rows = domGridRows(root);
        finish(() =>
          resolve({
            kind: 'read',
            selector,
            preview: {
              rows: rows.length,
              chars: rows.reduce((n, r) => n + r.length, 0),
              matches: doc.querySelectorAll(selector).length,
            },
          })
        );
        return;
      }
      if (!isTextInputTarget(raw)) {
        showError('请点击可输入的文本框（不能是密码、禁用或只读字段）');
        return;
      }
      const selector = buildSelector(raw);
      if (!selector) {
        showError('无法绑定：输入框没有稳定且唯一的定位方式');
        return;
      }
      finish(() => resolve({ kind: 'input', selector }));
    }

    active = { cancel };
    doc.addEventListener('mousemove', onMove, true);
    doc.addEventListener('click', onClick, true);
    doc.addEventListener('keydown', onKey, true);
  });
}
