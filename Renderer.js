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
    this.anims = new Map();    // player id -> animation state (view only)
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
    this.partColors = {
      skin: new Color(224, 182, 140),
      hair: new Color(60, 40, 25),
      eyes: new Color(25, 25, 30),
      pants: new Color(55, 55, 70),
      shoes: new Color(30, 25, 20),
      blade: new Color(215, 215, 225),
    };
    // Shirt/sleeve colour per team; extra teams wrap around.
    this.teamColors = [
      new Color(40, 70, 160),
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
        this.animFor(e.playerId).attackStart = now;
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
    this.updateAnimations(dt, now);
  }

  animFor(id) {
    if (!this.anims.has(id)) {
      this.anims.set(id, { walkPhase: 0, walkAmount: 0, lastX: null, lastY: null, attackStart: null });
    }
    return this.anims.get(id);
  }

  // Walk cycles follow how far each character actually moved, so they look
  // right for remote players too: no extra data needs to be sent.
  updateAnimations(dt, now) {
    const STRIDE = 0.9;          // tiles per full walk cycle
    const ATTACK_MS = 300;
    for (const p of this.game.players.values()) {
      const a = this.animFor(p.id);
      const moved = a.lastX === null ? 0 : Math.hypot(p.x - a.lastX, p.y - a.lastY);
      a.lastX = p.x;
      a.lastY = p.y;

      const walking = p.onGround && !p.knockedOut && dt > 0 && moved / dt > 0.5;
      if (walking) a.walkPhase += (moved / STRIDE) * Math.PI * 2;
      const goal = walking ? 1 : 0;
      a.walkAmount += (goal - a.walkAmount) * Math.min(1, dt * 12);
      if (a.walkAmount < 0.01) a.walkAmount = 0;
      if (a.walkAmount > 0) this.dirty = true;

      if (a.attackStart !== null) {
        a.attackT = (now - a.attackStart) / ATTACK_MS;
        if (a.attackT >= 1) a.attackStart = a.attackT = null;
        this.dirty = true;
      } else {
        a.attackT = null;
      }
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
    if (p.knockedOut) return;
    const cam = this.camera;
    const head = this.iso._translatePoint(new Point(p.x - cam.x, p.y - cam.y, p.z + 1.45));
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

    const a = this.animFor(p.id);
    const boxes = buildCharacterBoxes({
      walkPhase: a.walkPhase,
      walkAmount: a.walkAmount,
      air: p.onGround || p.knockedOut ? null : p.vz > 0 ? 'rise' : 'fall',
      attackT: p.knockedOut ? null : a.attackT ?? null,
      knockedOut: p.knockedOut,
    });

    // Rotate the model to face the way the character is facing.
    const angle = Math.atan2(p.facing.y, p.facing.x);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const pivot = toView(p.x, p.y, p.z);

    // Draw far boxes first so near ones cover them (Isomer's depth: x + y - 2z).
    const placed = boxes.map((b) => {
      const cu = b.u + b.du / 2, cv = b.v + b.dv / 2;
      const depth = (cu * cos - cv * sin) + (cu * sin + cv * cos) - 2 * (b.z + b.dz / 2);
      return { b, depth };
    }).sort((m, n) => n.depth - m.depth);

    for (const { b } of placed) {
      const shape = Shape.Prism(toView(p.x + b.u, p.y + b.v, p.z + b.z), b.du, b.dv, b.dz)
        .rotateZ(pivot, angle);
      this.iso.add(shape, this.partColor(p, b.part), true);
    }
  }

  partColor(p, part) {
    if (this.hitFlash.has(p.id)) return new Color(255, 255, 255);
    const base = part === 'shirt' || part === 'sleeve'
      ? this.teamColors[p.team % this.teamColors.length]
      : this.partColors[part];
    if (!p.knockedOut) return base;
    // Knocked out: washed-out grey.
    const g = Math.round((base.r + base.g + base.b) / 3 * 0.6 + 50);
    return new Color(g, g, g);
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
