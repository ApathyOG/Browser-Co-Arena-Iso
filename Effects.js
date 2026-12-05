// The look of the attacks. View only: the game has already decided the hits;
// these just show them.
//   SlashEffect  a blade flung out along the slash path, spinning, with a
//                dash of smoke left behind it
//   SmashEffect  a shockwave ring across the ground, cracks and a burst of dust
//
// Positions are world points ({x, y, z} in tiles). `project(x, y, z)` turns
// one into canvas pixels (supplied by the Renderer, which knows the camera).

const SLASH_BLADE_SPEED = 45;   // tiles per second the blade flies
const SLASH_BLADE_HEIGHT = 0.3; // tiles above the ground it flies at
const SMOKE_SPACING = 0.18;     // tiles between smoke puffs
const SMOKE_LIFE_MS = 520;      // how long each puff lingers
const BURST_PUFFS = 7;          // puffs where the blade ends
const SMASH_RING_MS = 220;      // shockwave takes this long to reach the edge
const SMASH_CRACK_MS = 900;     // cracks fade over this long
const SMASH_DUST_PUFFS = 22;

// Soft round puffs of smoke or dust. Each puff: {x, y, z, born, size, rise,
// rgb: [r, g, b], life?}. They swell, drift up and fade.
function drawPuffs(ctx, project, puffs, now) {
  ctx.save();
  for (const p of puffs) {
    const age = (now - p.born) / (p.life || SMOKE_LIFE_MS);
    if (age < 0 || age >= 1) continue;
    const s = project(p.x, p.y, p.z + p.rise * age);
    const radius = p.size * (0.6 + 1.6 * Math.sqrt(age)); // puffs out, then slows
    const alpha = 0.65 * (1 - age) * Math.min(1, age * 8); // quick fade in, slow fade out
    const [r, g, b] = p.rgb;
    const grad = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, radius);
    grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha})`);
    grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(s.x, s.y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

const grey = (shade) => [shade, shade, shade];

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
        rgb: grey(165 + Math.floor(Math.random() * 80)), // mixed greys read against the floor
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
        rgb: grey(215 + Math.floor(Math.random() * 35)),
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
    drawPuffs(ctx, project, this.puffs, now);
    const t = (now - this.start) / this.travelMs;
    if (t >= 0 && t < 1) this.drawBlade(ctx, project, now, t);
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

class SmashEffect {
  constructor(at, radius, now) {
    this.at = at;
    this.radius = radius;
    this.start = now;
    this.until = now + Math.max(SMASH_CRACK_MS, SMASH_RING_MS + SMOKE_LIFE_MS * 1.4);

    // Cracks: jagged lines out from the impact.
    this.cracks = [];
    const count = 6 + Math.floor(Math.random() * 3);
    for (let i = 0; i < count; i++) {
      let angle = (i / count) * Math.PI * 2 + Math.random() * 0.5;
      const length = radius * (0.45 + Math.random() * 0.4);
      const points = [{ x: at.x, y: at.y }];
      for (let d = 0.25; d <= length; d += 0.25) {
        angle += (Math.random() - 0.5) * 0.7;
        const last = points[points.length - 1];
        points.push({ x: last.x + Math.cos(angle) * 0.25, y: last.y + Math.sin(angle) * 0.25 });
      }
      this.cracks.push(points);
    }

    // Dust kicked up as the shockwave passes, plus a thick cloud at the centre.
    this.puffs = [];
    for (let i = 0; i < SMASH_DUST_PUFFS; i++) {
      const a = Math.random() * Math.PI * 2;
      const d = radius * (0.35 + Math.random() * 0.7);
      const tone = Math.floor(Math.random() * 40);
      this.puffs.push({
        x: at.x + Math.cos(a) * d,
        y: at.y + Math.sin(a) * d,
        z: at.z + 0.05,
        born: now + Math.min(1, d / radius) * SMASH_RING_MS,
        size: 14 + Math.random() * 14,
        rise: 0.2 + Math.random() * 0.4,
        rgb: [175 + tone, 155 + tone, 125 + tone], // dusty tan
        life: SMOKE_LIFE_MS * 1.3,
      });
    }
    for (let i = 0; i < 6; i++) {
      this.puffs.push({
        x: at.x + (Math.random() - 0.5) * 0.4,
        y: at.y + (Math.random() - 0.5) * 0.4,
        z: at.z + 0.1,
        born: now,
        size: 24 + Math.random() * 16,
        rise: 0.5 + Math.random() * 0.4,
        rgb: [200, 185, 160],
        life: SMOKE_LIFE_MS * 1.4,
      });
    }
  }

  // When the shockwave reaches point `p` (for timing hit effects).
  arrivalTime(p) {
    const d = Math.hypot(p.x - this.at.x, p.y - this.at.y);
    return this.start + Math.min(1, d / this.radius) * SMASH_RING_MS;
  }

  // A circle on the ground, as a path in screen space.
  groundCircle(ctx, project, r) {
    ctx.beginPath();
    for (let i = 0; i <= 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      const s = project(this.at.x + Math.cos(a) * r, this.at.y + Math.sin(a) * r, this.at.z + 0.02);
      if (i === 0) ctx.moveTo(s.x, s.y);
      else ctx.lineTo(s.x, s.y);
    }
  }

  // Is this character standing on the ground marks (so it must be drawn over them)?
  under(p) {
    return Math.abs(p.z - this.at.z) < 0.3 &&
      Math.hypot(p.x - this.at.x, p.y - this.at.y) < this.radius + 0.8;
  }

  // Dust rises in front of everything.
  draw(ctx, project, now) {
    drawPuffs(ctx, project, this.puffs, now);
  }

  // Marks on the ground (cracks, flash, shockwave): drawn under the characters.
  drawGround(ctx, project, now) {
    const age = now - this.start;
    const z = this.at.z + 0.02;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Cracks in the ground, fading out.
    const crackFade = 1 - age / SMASH_CRACK_MS;
    if (crackFade > 0) {
      ctx.strokeStyle = `rgba(40, 32, 25, ${0.75 * crackFade})`;
      for (const points of this.cracks) {
        // Each crack grows out quickly with the shockwave.
        const shown = Math.max(2, Math.ceil(points.length * Math.min(1, age / (SMASH_RING_MS * 0.7))));
        ctx.lineWidth = 5;
        ctx.beginPath();
        points.slice(0, shown).forEach((p, i) => {
          const s = project(p.x, p.y, z);
          if (i === 0) ctx.moveTo(s.x, s.y);
          else ctx.lineTo(s.x, s.y);
        });
        ctx.stroke();
      }
    }

    // Flash of the impact itself.
    if (age < 140) {
      const c = project(this.at.x, this.at.y, z);
      const r = 30 + age * 0.4;
      const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, r);
      g.addColorStop(0, `rgba(255, 250, 230, ${0.9 * (1 - age / 140)})`);
      g.addColorStop(1, 'rgba(255, 250, 230, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Shockwave: two rings racing out across the ground, the second a beat behind.
    for (const [delay, width, color] of [[0, 14, '255, 245, 220'], [70, 6, '200, 180, 150']]) {
      const t = (age - delay) / SMASH_RING_MS;
      if (t < 0 || t > 1.6) continue;
      const r = this.radius * (1 - (1 - Math.min(1, t)) ** 3); // fast, then easing to the edge
      const alpha = t < 1 ? 0.9 : 0.9 * (1 - (t - 1) / 0.6);
      ctx.strokeStyle = `rgba(${color}, ${alpha})`;
      ctx.lineWidth = width * (1.2 - Math.min(1, t) * 0.6);
      this.groundCircle(ctx, project, r);
      ctx.stroke();
    }
    ctx.restore();
  }
}
