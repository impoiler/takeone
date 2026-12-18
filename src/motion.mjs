// Cursor path shared by the recorder (drives the real mouse) and renderer (redraws it at 60fps).
export const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export function pointOnMove(m, p) {
  const e = easeInOut(Math.min(1, Math.max(0, p)));
  const u = 1 - e;
  return {
    x: u * u * m.from.x + 2 * u * e * m.ctrl.x + e * e * m.to.x,
    y: u * u * m.from.y + 2 * u * e * m.ctrl.y + e * e * m.to.y,
  };
}
