// One document-wide walk per list() call. Previously xterm discovery and hterm
// discovery each ran querySelectorAll('*') over the whole document (plus every
// open shadow root); on large pages that doubled the cost of listing sessions
// for no benefit. Candidates are still validated by each adapter afterwards.

export interface PageRoots {
  /** Elements matching `.xterm` (connected only). */
  xterms: HTMLElement[];
  /** Elements matching `x-screen` (connected only). */
  screens: HTMLElement[];
}

export function scanPage(): PageRoots {
  const xterms: HTMLElement[] = [];
  const screens: HTMLElement[] = [];

  const visit = (root: Document | ShadowRoot): void => {
    try {
      root.querySelectorAll('.xterm').forEach((el) => xterms.push(el as HTMLElement));
      root.querySelectorAll('x-screen').forEach((el) => screens.push(el as HTMLElement));
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const sr = (all[i] as any).shadowRoot as ShadowRoot | null | undefined;
        if (sr) visit(sr);
      }
    } catch {}
  };

  visit(document);
  return {
    xterms: xterms.filter((el) => el.isConnected),
    screens: screens.filter((el) => el.isConnected),
  };
}
