/** Versteckte ARIA-Live-Region für Screenreader-Ansagen (Seitenwechsel, Toasts, Status). */
let el: HTMLDivElement | null = null;

export function announce(text: string): void {
  if (!el) {
    el = document.createElement('div');
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-atomic', 'true');
    Object.assign(el.style, {
      position: 'fixed', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)',
      clipPath: 'inset(50%)', whiteSpace: 'nowrap', left: '0', top: '0',
    } as Partial<CSSStyleDeclaration>);
    document.body.appendChild(el);
  }
  // gleiche Ansage erneut auslösen
  el.textContent = '';
  const target = el;
  setTimeout(() => { target.textContent = text; }, 30);
}
