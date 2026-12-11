/**
 * Interface zoom (Settings → Appearance → Interface size). Like browser zoom: the whole UI is
 * laid out in logical pixels = CSS pixels / zoom and rendered with dpr · zoom.
 */
export const ZOOM_STEPS = [0.9, 1, 1.1, 1.25] as const;

let z = 1;
try {
  const v = Number(localStorage.getItem('kd-zoom'));
  if ((ZOOM_STEPS as readonly number[]).includes(v)) z = v;
} catch { /* without localStorage (tests) */ }

export function zoom(): number {
  return z;
}

export function setZoom(v: number): void {
  z = v;
  try {
    if (v === 1) localStorage.removeItem('kd-zoom');
    else localStorage.setItem('kd-zoom', String(v));
  } catch { /* */ }
}
