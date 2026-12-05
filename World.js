// Owns the canvas, the map, the camera and effects, and draws everything.
class World {
  constructor(canvas, map, player) {
    this.canvas = canvas;
    this.iso = new Isomer(canvas);
    this.map = map;
    this.player = player;
    this.camera = { x: player.x, y: player.y };
    this.effects = [];
    this.dirty = true;

    this.colors = {
      floorA: new Color(150, 150, 150),
      floorB: new Color(160, 160, 160),
      tier: new Color(175, 175, 175),
      wall: new Color(117, 20, 0),
      block: new Color(40, 90, 150),
      slash: '#000000',
    };
  }

  update(dt, now) {
    // Camera eases toward the player.
    const k = Math.min(1, dt * 10);
    const dx = this.player.x - this.camera.x;
    const dy = this.player.y - this.camera.y;
    if (Math.abs(dx) > 1e-3 || Math.abs(dy) > 1e-3) {
      this.camera.x += dx * k;
      this.camera.y += dy * k;
      this.dirty = true;
    }
    const before = this.effects.length;
    this.effects = this.effects.filter((e) => e.until > now);
    if (this.effects.length || before) this.dirty = true;
  }

  addSlash(toX, toY, toZ, now) {
    const p = this.player;
    this.effects.push({
      from: { x: p.x, y: p.y, z: p.z + 0.8 },
      to: { x: toX, y: toY, z: toZ },
      start: now,
      until: now + 300,
    });
    this.dirty = true;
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
    iso.add(Shape.Prism(toView(0, 0, -0.5), sizeX, sizeY, 0.5), new Color(120, 120, 120), true);

    // Painter's algorithm: draw tiles back to front by diagonal (x + y),
    // and slot the player in after the diagonal it stands on.
    const p = this.player;
    const playerDiag = Math.floor(p.x) + Math.floor(p.y);
    const playerGround = this.map.groundUnder(p.x, p.y, p.radius);
    for (let diag = sizeX + sizeY - 2; diag >= 0; diag--) {
      for (let x = Math.max(0, diag - sizeY + 1); x <= Math.min(sizeX - 1, diag); x++) {
        this.drawTile(x, diag - x, toView);
      }
      if (diag === playerDiag) p.draw(iso, toView, playerGround);
    }

    this.drawEffects(now);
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
