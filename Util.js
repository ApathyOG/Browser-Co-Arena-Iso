// Shared Isomer aliases and small helpers. Loaded right after isomer.js.
const { Point, Path, Shape, Color } = Isomer;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}
