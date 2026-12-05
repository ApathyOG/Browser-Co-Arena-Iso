// The look of a slash: a blade flung out along the slash path, spinning
// edge-first, with a dash of smoke left behind it. View only: the game has
// already decided the hits; this just shows them.
//
// Positions are world points ({x, y, z} in tiles). `project(x, y, z)` turns
// one into canvas pixels (supplied by the Renderer, which knows the camera).

const SLASH_BLADE_SPEED = 45;   // tiles per second the blade flies
const SLASH_BLADE_HEIGHT = 0.3; // tiles above the ground it flies at
const SMOKE_SPACING = 0.18;     // tiles between smoke puffs
const SMOKE_LIFE_MS = 520;      // how long each puff lingers
const BURST_PUFFS = 7;          // puffs where the blade ends

class SlashEffect {
  constructor(from, to, now) {
    this.from = from;
    this.to = to;
    this.start = now;
    this.length = Math.hypot(to.x - from.x, to.y - from.y);
    this.travelMs = Math.max(40, (this.length / SLASH_BLADE_SPEED) * 1000);
    this.until = this.start + this.travelMs + SMOKE_LIFE_MS + 150;

    // Lay out the smoke now (random once), each puff appearing as the blade passes.
    this.puffs = [];
    const dirX = this.length ? (to.x - from.x) / this.length : 0;
    const dirY = this.length ? (to.y - from.y) / this.length : 0;
    for (let d = 0.2; d <= this.length; d += SMOKE_SPACING) {
      const side = (Math.random() - 0.5) * 0.18; // a little either side of the line
      this.puffs.push({
        x: from.x + dirX * d - dirY * side,
        y: from.y + dirY * d + dirX * side,
        z: from.z + 0.08 + Math.random() * 0.25,
        born: this.start + (d / this.length) * this.travelMs,
        size: 10 + Math.random() * 10,
        rise: 0.25 + Math.random() * 0.35,
        shade: 165 + Math.floor(Math.random() * 80), // mixed greys read against the floor
      });
    }
    // A small burst where the blade stops (a wall, or the end of its range).
    for (let i = 0; i < BURST_PUFFS; i++) {
      const a = Math.random() * Math.PI * 2, r = 0.1 + Math.random() * 0.25;
      this.puffs.push({
        x: to.x + Math.cos(a) * r,
        y: to.y + Math.sin(a) * r,
        z: to.z + 0.1 + Math.random() * 0.3,
        born: this.start + this.travelMs,
        size: 14 + Math.random() * 12,
        rise: 0.4 + Math.random() * 0.4,
        shade: 215 + Math.floor(Math.random() * 35),
      });
    }
  }

  // When the blade reaches the point along the path nearest `p` (for timing hit effects).
  arrivalTime(p) {
    if (!this.length) return this.start;
    const dx = (this.to.x - this.from.x) / this.length, dy = (this.to.y - this.from.y) / this.length;
    const along = Math.max(0, Math.min(this.length, (p.x - this.from.x) * dx + (p.y - this.from.y) * dy));
    return this.start + (along / SLASH_BLADE_SPEED) * 1000;
  }

  draw(ctx, project, now) {
    this.drawSmoke(ctx, project, now);
    const t = (now - this.start) / this.travelMs;
    if (t >= 0 && t < 1) this.drawBlade(ctx, project, now, t);
  }

  drawSmoke(ctx, project, now) {
    ctx.save();
    for (const p of this.puffs) {
      const age = (now - p.born) / SMOKE_LIFE_MS;
      if (age < 0 || age >= 1) continue;
      const s = project(p.x, p.y, p.z + p.rise * age);
      const radius = p.size * (0.6 + 1.6 * Math.sqrt(age)); // puffs out, then slows
      const alpha = 0.65 * (1 - age) * Math.min(1, age * 8); // quick fade in, slow fade out
      const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, radius);
      g.addColorStop(0, `rgba(${p.shade}, ${p.shade}, ${p.shade}, ${alpha})`);
      g.addColorStop(1, `rgba(${p.shade}, ${p.shade}, ${p.shade}, 0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(s.x, s.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  drawBlade(ctx, project, now, t) {
    const lerp = (a, b) => a + (b - a) * t;
    const z = this.from.z + SLASH_BLADE_HEIGHT;
    const pos = project(lerp(this.from.x, this.to.x), lerp(this.from.y, this.to.y), z);
    const a = project(this.from.x, this.from.y, z), b = project(this.to.x, this.to.y, z);
    const angle = Math.atan2(b.y - a.y, b.x - a.x) || 0; // screen direction of travel

    ctx.save();
    // Speed streak: a bright tapered line trailing the blade.
    const tail = Math.min(140, Math.hypot(pos.x - a.x, pos.y - a.y));
    const tx = pos.x - Math.cos(angle) * tail, ty = pos.y - Math.sin(angle) * tail;
    const streak = ctx.createLinearGradient(tx, ty, pos.x, pos.y);
    streak.addColorStop(0, 'rgba(255, 255, 255, 0)');
    streak.addColorStop(1, 'rgba(235, 245, 255, 0.9)');
    ctx.strokeStyle = streak;
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();

    // The blade: a curved crescent spinning as it flies.
    ctx.translate(pos.x, pos.y);
    ctx.rotate(angle + (now - this.start) * 0.045);
    ctx.shadowColor = 'rgba(190, 225, 255, 0.9)';
    ctx.shadowBlur = 18;
    const steel = ctx.createLinearGradient(-30, -10, 30, 10);
    steel.addColorStop(0, '#8d96a6');
    steel.addColorStop(0.5, '#ffffff');
    steel.addColorStop(1, '#a8b0be');
    ctx.fillStyle = steel;
    ctx.beginPath();
    ctx.moveTo(-34, 0);
    ctx.quadraticCurveTo(0, -26, 34, 0);  // outer edge
    ctx.quadraticCurveTo(0, -10, -34, 0); // inner edge
    ctx.fill();
    ctx.strokeStyle = 'rgba(60, 66, 80, 0.8)';
    ctx.lineWidth = 1.5;
    ctx.shadowBlur = 0;
    ctx.stroke();
    ctx.restore();
  }
}
