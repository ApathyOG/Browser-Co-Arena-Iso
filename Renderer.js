// Draws the game state for one viewer. It only reads the simulation; it never
// changes it. Each client (or a spectator) has its own Renderer and camera.
class Renderer {
  constructor(canvas, game, localPlayerId) {
    this.canvas = canvas;
    this.iso = new Isomer(canvas);
    this.game = game;
    this.localPlayerId = localPlayerId;
    const me = this.localPlayer();
    this.camera = { x: me ? me.x : 0, y: me ? me.y : 0 };
    this.effects = [];
    this.hitFlash = new Map(); // player id -> time the flash ends
    this.dirty = true;

    this.colors = {
      floorA: new Color(150, 150, 150),
      floorB: new Color(160, 160, 160),
      tier: new Color(175, 175, 175),
      wall: new Color(117, 20, 0),
      block: new Color(40, 90, 150),
      base: new Color(120, 120, 120),
      shadow: new Color(0, 0, 0, 0.25),
      slash: '#000000',
    };
    // One body colour per team; extra teams wrap around.
    this.teamColors = [
      new Color(20, 20, 20),
      new Color(150, 30, 30),
      new Color(30, 110, 40),
      new Color(200, 150, 20),
    ];
  }

  get map() {
    return this.game.map;
  }

  localPlayer() {
    return this.game.players.get(this.localPlayerId);
  }

  // Turn simulation events into visual effects.
  addEvents(events, now) {
    for (const e of events) {
      if (e.type === 'slash') {
        this.effects.push({ from: e.from, to: e.to, start: now, until: now + 300 });
        this.dirty = true;
      } else if (e.type === 'hit') {
        this.hitFlash.set(e.targetId, now + 150);
        this.dirty = true;
      }
    }
  }

  update(dt, now) {
    // Camera eases toward the local player.
    const me = this.localPlayer();
    if (me) {
      const k = Math.min(1, dt * 10);
      const dx = me.x - this.camera.x;
      const dy = me.y - this.camera.y;
      if (Math.abs(dx) > 1e-3 || Math.abs(dy) > 1e-3) {
        this.camera.x += dx * k;
        this.camera.y += dy * k;
        this.dirty = true;
      }
    }
    const before = this.effects.length;
    this.effects = this.effects.filter((e) => e.until > now);
    if (this.effects.length || before) this.dirty = true;
    for (const [id, until] of this.hitFlash) {
      this.dirty = true; // redraw while flashing and once more when it ends
      if (until <= now) this.hitFlash.delete(id);
    }
  }

  // Convert a mouse position to the world point on the tile surface under it.
  screenToWorld(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = (clientX - rect.left) * (this.canvas.width / rect.width);
    const sy = (clientY - rect.top) * (this.canvas.height / rect.height);
    const [[a, b], [c, d]] = this.iso.transformation;
    const det = a * d - b * c;
    // Cast down through each tile height from the top. The first tile that
    // reaches at least that high is the one under the cursor (its top or its side).
    for (const h of this.map.levels) {
      const u = sx - this.iso.originX;
      const v = this.iso.originY - sy - h * this.iso.scale;
      const x = (u * d - c * v) / det + this.camera.x;
      const y = (a * v - b * u) / det + this.camera.y;
      const tx = Math.floor(x), ty = Math.floor(y);
      if (!this.map.inBounds(tx, ty)) continue;
      const tileHeight = this.map.heightAt(tx, ty);
      if (tileHeight >= h) {
        if (tileHeight === h) return { x, y, z: h };
        return { x: tx + 0.5, y: ty + 0.5, z: tileHeight }; // clicked a side face
      }
    }
    return null;
  }

  render(now) {
    if (!this.dirty) return;
    this.dirty = false;

    const iso = this.iso;
    const cam = this.camera;
    const toView = (x, y, z) => new Point(x - cam.x, y - cam.y, z);
    iso.canvas.clear();

    const { sizeX, sizeY } = this.map;
    // Slab under the whole arena for some thickness.
    iso.add(Shape.Prism(toView(0, 0, -0.5), sizeX, sizeY, 0.5), this.colors.base, true);

    // Painter's algorithm: draw tiles back to front by diagonal (x + y), and
    // draw each character right after the diagonal it stands on.
    const byDiag = new Map();
    for (const p of this.game.players.values()) {
      const diag = clamp(Math.floor(p.x) + Math.floor(p.y), 0, sizeX + sizeY - 2);
      if (!byDiag.has(diag)) byDiag.set(diag, []);
      byDiag.get(diag).push(p);
    }
    for (const list of byDiag.values()) list.sort((a, b) => (b.x + b.y) - (a.x + a.y));

    for (let diag = sizeX + sizeY - 2; diag >= 0; diag--) {
      for (let x = Math.max(0, diag - sizeY + 1); x <= Math.min(sizeX - 1, diag); x++) {
        this.drawTile(x, diag - x, toView);
      }
      for (const p of byDiag.get(diag) || []) this.drawCharacter(p, toView);
    }

    this.drawEffects(now);
    for (const p of this.game.players.values()) this.drawHealthBar(p);
  }

  // Small bar floating above the character's head, drawn on top of everything.
  drawHealthBar(p) {
    const cam = this.camera;
    const head = this.iso._translatePoint(new Point(p.x - cam.x, p.y - cam.y, p.z + 1.7));
    const w = 60, h = 8, x = head.x - w / 2, y = head.y - 16;
    const ctx = this.iso.canvas.ctx;
    const frac = p.maxHealth ? p.health / p.maxHealth : 0;
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.fillRect(x - 2, y - 2, w + 4, h + 4);
    ctx.fillStyle = frac > 0.5 ? '#4caf50' : frac > 0.25 ? '#e0a020' : '#d03030';
    ctx.fillRect(x, y, w * frac, h);
    ctx.restore();
  }

  drawTile(x, y, toView) {
    const h = this.map.heights[x][y];
    if (h === 0) {
      const color = (x + y) % 2 ? this.colors.floorA : this.colors.floorB;
      this.iso.add(new Path([
        toView(x, y, 0), toView(x + 1, y, 0), toView(x + 1, y + 1, 0), toView(x, y + 1, 0),
      ]), color, false);
      return;
    }
    let color = this.colors.tier;
    if (h >= 3) color = this.colors.wall;
    else if (h === 1 && x < 7) color = this.colors.block;
    this.iso.add(Shape.Prism(toView(x, y, 0), 1, 1, h), color, true);
  }

  // A little block figure built from prisms, with a shadow on the ground.
  drawCharacter(p, toView) {
    const groundZ = this.map.groundUnder(p.x, p.y, p.radius);
    const r = p.radius;
    this.iso.add(new Path([
      toView(p.x - r, p.y - r, groundZ + 0.01),
      toView(p.x + r, p.y - r, groundZ + 0.01),
      toView(p.x + r, p.y + r, groundZ + 0.01),
      toView(p.x - r, p.y + r, groundZ + 0.01),
    ]), this.colors.shadow, false);

    const color = this.hitFlash.has(p.id)
      ? new Color(255, 255, 255)
      : this.teamColors[p.team % this.teamColors.length];
    // Body parts as [x, y, z, width, depth, height] in a 1x1 cell, facing +x.
    const parts = [
      [0.5, 0.8, 0, 0.2, 0.2, 0.7],   // back leg
      [0.5, 0, 0, 0.2, 0.2, 0.7],     // front leg
      [0.5, 0, 0.7, 0.2, 1, 1],       // torso
      [0.5, 0.4, 1.7, 0.2, 0.2, 0.2], // neck
      [0.5, 0.2, 1.9, 0.2, 0.6, 0.3], // head
    ];
    const s = 0.6;
    const alongY = Math.abs(p.facing.y) > Math.abs(p.facing.x);
    for (const [px, py, pz, w, d, h] of parts) {
      let ox = (px - 0.6) * s, oy = (py - 0.5) * s, sw = w * s, sd = d * s;
      if (alongY) [ox, oy, sw, sd] = [oy, ox, sd, sw];
      const origin = toView(p.x + ox, p.y + oy, p.z + pz * s);
      this.iso.add(Shape.Prism(origin, sw, sd, h * s), color, true);
    }
  }

  drawEffects(now) {
    const ctx = this.iso.canvas.ctx;
    const cam = this.camera;
    for (const e of this.effects) {
      const a = this.iso._translatePoint(new Point(e.from.x - cam.x, e.from.y - cam.y, e.from.z));
      const b = this.iso._translatePoint(new Point(e.to.x - cam.x, e.to.y - cam.y, e.to.z));
      ctx.save();
      ctx.globalAlpha = 1 - (now - e.start) / (e.until - e.start);
      ctx.strokeStyle = this.colors.slash;
      ctx.lineWidth = 6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    }
  }
}
