const TEAM_NAMES = ['Blue', 'Red', 'Green', 'Gold'];
const DAMAGE_NUMBER_MS = 1100; // how long a damage number floats
// Drawing sizes below are in "view pixels": two per CSS pixel, so a
// 1080 x 720 game box is 2160 x 1440 of them, as the game was designed.
const VIEW_PX_PER_CSS_PX = 2;
const DESIGN_WIDTH = 1080, DESIGN_HEIGHT = 720; // CSS pixels of the desktop game box
const BASE_TILE_SCALE = 70;      // Isomer scale (view pixels per tile) at the design size
const MIN_ZOOM = 0.55;           // smaller boxes (phones) zoom the arena out, down to this
const MIN_UI_SCALE = 0.75;       // ...and shrink the bars and banners, down to this
const MAX_PIXEL_RATIO = 2;       // sharper on high-density screens, but not past 2x

// Draws the game state for one viewer. It only reads the simulation; it never
// changes it. Each client (or a spectator) has its own Renderer and camera.
class Renderer {
  constructor(canvas, game, localPlayerId) {
    this.canvas = canvas;
    // An opaque canvas, painted edge to edge every frame (see paintBackground):
    // nothing from an earlier frame can show through, and phones composite
    // it faster. The first getContext call decides this; Isomer's own call
    // gets the same context.
    if (canvas.getContext) canvas.getContext('2d', { alpha: false });
    this.iso = new Isomer(canvas);
    this.maxPixelRatio = MAX_PIXEL_RATIO; // lowered if the frame rate is poor (see lowerResolution)
    this.vibrate = false;      // buzz on hits (touch screens)
    this.game = game;
    this.localPlayerId = localPlayerId;
    const me = this.localPlayer();
    this.camera = { x: me ? me.x : 0, y: me ? me.y : 0 };
    this.effects = [];
    this.hitFlash = new Map(); // player id -> time the flash ends
    this.anims = new Map();    // player id -> animation state (view only)
    this.offsets = new Map();  // player id -> {x, y, z} drawn away from the real spot, fading out
    this.damageNumbers = [];   // floating numbers over people who were hit
    this.pendingHitEffects = []; // [{at, event}] hits to show once the blade arrives
    this.chargeFlash = {};     // 'slash' / 'smash' -> time a "not enough charge" flash ends
    this.message = null;       // a note along the top of the view (see setMessage)
    this.aim = null;           // touch attack being aimed: { type, from, to } (see setAim)
    this.hideChargeBars = false; // touch screens show charge on the buttons instead
    this.dirty = true;
    this.resize();

    this.colors = {
      floorA: new Color(150, 150, 150),
      floorB: new Color(160, 160, 160),
      tier: new Color(175, 175, 175),
      wall: new Color(117, 20, 0),
      blue: new Color(40, 90, 150),
      red: new Color(160, 40, 35),
      column: new Color(150, 140, 125),
      columnSeeThrough: new Color(150, 140, 125, 0.35),
      base: new Color(120, 120, 120),
      shadow: new Color(0, 0, 0, 0.25),
    };
    this.partColors = {
      steel: new Color(165, 172, 184),
      darkSteel: new Color(92, 98, 110),
      mail: new Color(120, 124, 132),
      leather: new Color(95, 62, 35),
      visor: new Color(15, 15, 20),
      blade: new Color(225, 228, 235),
    };
    // Tabard, crest and trim colour per team; extra teams wrap around.
    this.teamColors = [
      new Color(40, 70, 160),
      new Color(150, 30, 30),
      new Color(30, 110, 40),
      new Color(200, 150, 20),
    ];
  }

  // Fit the drawing to the canvas's size on the page. Call when that changes.
  resize() {
    const rect = this.canvas.getBoundingClientRect ? this.canvas.getBoundingClientRect() : null;
    const cssW = rect && rect.width ? rect.width : DESIGN_WIDTH;
    const cssH = rect && rect.height ? rect.height : DESIGN_HEIGHT;
    const ratio = Math.min(this.maxPixelRatio, Math.max(1, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1));
    const backW = Math.round(cssW * ratio), backH = Math.round(cssH * ratio);
    if (this.canvas.width !== backW) this.canvas.width = backW;
    if (this.canvas.height !== backH) this.canvas.height = backH;
    this.viewW = cssW * VIEW_PX_PER_CSS_PX;
    this.viewH = cssH * VIEW_PX_PER_CSS_PX;
    this.viewToBacking = ratio / VIEW_PX_PER_CSS_PX;
    const fit = Math.min(cssW / DESIGN_WIDTH, cssH / DESIGN_HEIGHT);
    this.zoom = Math.max(MIN_ZOOM, Math.min(1, fit));
    this.ui = Math.max(MIN_UI_SCALE, Math.min(1, fit));
    const iso = this.iso;
    iso.canvas.width = this.viewW; // what Isomer clears, in view pixels
    iso.canvas.height = this.viewH;
    iso.scale = BASE_TILE_SCALE * this.zoom;
    iso._calculateTransformation();
    iso.originX = this.viewW / 2;
    iso.originY = this.viewH / 2;
    this.background = null; // rebuilt for the new size
    this.dirty = true;
  }

  // Draw at lower resolution to save work on a slow device. Returns false
  // if it's already as low as it goes.
  lowerResolution() {
    const current = Math.min(this.maxPixelRatio, Math.max(1, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1));
    if (current <= 1) return false;
    this.maxPixelRatio = Math.max(1, current - 0.5);
    this.resize();
    return true;
  }

  // Fill the whole view with the arena's dark backdrop.
  paintBackground(ctx) {
    if (!this.background) {
      const w = this.viewW, h = this.viewH;
      const g = ctx.createRadialGradient(w / 2, h * 0.45, 0, w / 2, h * 0.45, Math.max(w, h) * 0.75);
      g.addColorStop(0, '#2a1714');
      g.addColorStop(0.6, '#170c0b');
      g.addColorStop(1, '#0f0808');
      this.background = g;
    }
    ctx.fillStyle = this.background;
    ctx.fillRect(0, 0, this.viewW, this.viewH);
  }

  get map() {
    return this.game.map;
  }

  localPlayer() {
    return this.game.players.get(this.localPlayerId);
  }

  // Preview where a touch attack being dragged will go (null: none).
  setAim(aim) {
    const key = aim ? `${aim.type},${aim.to.x.toFixed(2)},${aim.to.y.toFixed(2)},${aim.from.x.toFixed(2)},${aim.from.y.toFixed(2)}` : '';
    if (key === this.aimKey) return;
    this.aimKey = key;
    this.aim = aim;
    this.dirty = true;
  }

  // A dashed line from the player to the aim point, and for a leap, a ring
  // where you'll land.
  drawAim(ctx, project) {
    const { type, from, to } = this.aim;
    const color = type === 'leap' ? 'rgba(255, 190, 80, 0.95)' : 'rgba(120, 190, 255, 0.95)';
    const z = Math.max(0, from.z) + 0.05;
    const a = project(from.x, from.y, z);
    const groundZ = this.map.inBounds(Math.floor(to.x), Math.floor(to.y)) ? this.map.heights[Math.floor(to.x)][Math.floor(to.y)] : 0;
    const b = project(to.x, to.y, type === 'leap' ? groundZ + 0.05 : z);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineWidth = 8;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.setLineDash([18, 14]);
    ctx.lineWidth = 5;
    ctx.strokeStyle = color;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.setLineDash([]);
    if (type === 'leap') {
      ctx.lineWidth = 6;
      ctx.beginPath();
      for (let i = 0; i <= 32; i++) {
        const t = (i / 32) * Math.PI * 2;
        const p = project(to.x + Math.cos(t) * 0.6, to.y + Math.sin(t) * 0.6, groundZ + 0.05);
        if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // Show a note along the top of the view until it's set to null.
  setMessage(text) {
    this.message = text;
    this.dirty = true;
  }

  // Turn simulation events into visual effects.
  addEvents(events, now) {
    const attacks = new Map(); // attacker id -> their latest attack effect in this batch
    for (const e of events) {
      if (e.type === 'slash' || e.type === 'smash') {
        const effect = e.type === 'slash'
          ? new SlashEffect(e.from, e.to, now)
          : new SmashEffect(e.at, e.radius, now);
        this.effects.push(effect);
        attacks.set(e.playerId, effect);
        this.animFor(e.playerId).attackStart = now;
        if (e.type === 'smash') this.shakeFrom(e.at, now);
        this.dirty = true;
      } else if (e.type === 'noCharge') {
        if (e.playerId === this.localPlayerId) this.chargeFlash[e.kind] = now + 400;
        this.dirty = true;
      } else if (e.type === 'hit') {
        // Show the hit when the flying blade or the shockwave gets to the
        // target (a fraction of a second), not the instant of the attack.
        const effect = attacks.get(e.by);
        const target = this.game.players.get(e.targetId);
        const at = effect && target ? effect.arrivalTime(target) : now;
        this.pendingHitEffects.push({ at, event: e });
        this.dirty = true;
      } else if (e.type === 'roundStart') {
        // Everyone was teleported to spawn: jump the camera instead of panning.
        const me = this.localPlayer();
        if (me) this.camera = { x: me.x, y: me.y };
        this.effects = [];
        this.damageNumbers = [];
        this.pendingHitEffects = [];
        this.anims.clear(); // teleporting shouldn't count as walking
        this.roundStartBanner = { text: `Round ${e.round}`, until: now + 1200 };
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
    this.pendingHitEffects = this.pendingHitEffects.filter(({ at, event }) => {
      if (at > now) return true;
      this.hitFlash.set(event.targetId, now + 150);
      if (this.vibrate && typeof navigator !== 'undefined' && navigator.vibrate) {
        if (event.targetId === this.localPlayerId) navigator.vibrate(45);   // you got hit
        else if (event.by === this.localPlayerId) navigator.vibrate(15);    // you hit someone
      }
      this.addDamageNumber(event, now);
      return false;
    });
    if (this.shake) this.dirty = true;
    const before = this.effects.length + this.damageNumbers.length;
    this.effects = this.effects.filter((e) => e.until > now);
    this.damageNumbers = this.damageNumbers.filter((n) => n.until > now);
    if (this.effects.length || this.damageNumbers.length || before) this.dirty = true;
    for (const [id, until] of this.hitFlash) {
      this.dirty = true; // redraw while flashing and once more when it ends
      if (until <= now) this.hitFlash.delete(id);
    }
    const fade = Math.exp(-dt * 12); // corrections mostly gone in ~0.2 s
    for (const [id, o] of this.offsets) {
      o.x *= fade; o.y *= fade; o.z *= fade;
      if (Math.hypot(o.x, o.y, o.z) < 0.002) this.offsets.delete(id);
      this.dirty = true;
    }
    this.updateAnimations(dt, now);
    if (this.game.roundOverTick !== null || this.roundStartBanner || this.game.phase !== 'match') {
      this.dirty = true; // banners with countdowns
    }
  }

  // Shake the view for a smash, harder the closer it is to the camera.
  shakeFrom(at, now) {
    const d = Math.hypot(at.x - this.camera.x, at.y - this.camera.y);
    const power = 14 * Math.max(0, 1 - d / 10);
    if (power > 1 && (!this.shake || power > this.shake.power)) {
      this.shake = { power, start: now, until: now + 220 };
    }
  }

  // A network correction moved a character by (-dx, -dy, -dz): keep drawing it
  // where it was and glide to the new spot. Pass null to snap instead.
  nudge(id, dx, dy, dz) {
    if (dx === null) {
      this.offsets.delete(id);
      return;
    }
    const o = this.offsets.get(id) || { x: 0, y: 0, z: 0 };
    o.x += dx; o.y += dy; o.z += dz;
    this.offsets.set(id, o);
  }

  // The character as drawn: its real state, shifted by any correction still fading.
  displayed(p) {
    const o = this.offsets.get(p.id);
    if (!o) return p;
    return Object.assign(Object.create(p), { x: p.x + o.x, y: p.y + o.y, z: p.z + o.z });
  }

  // A number that pops up over the head of whoever was hit and floats away.
  // Yellow: damage you did. Red: damage you took. White: everyone else's.
  // Grey: practice hits that did no damage (showing what they would have done).
  addDamageNumber(e, now) {
    let color = '#ffffff';
    if (!e.damage) color = '#b0b0b0';
    else if (e.by === this.localPlayerId) color = '#ffd23f';
    else if (e.targetId === this.localPlayerId) color = '#ff4a4a';
    // Hits very close together on the same person go side by side.
    const stack = this.damageNumbers.filter((n) => n.targetId === e.targetId && now - n.start < 250).length;
    this.damageNumbers.push({
      targetId: e.targetId,
      stack,
      text: (e.damage || e.rolled || 0).toLocaleString('en-US'),
      big: (e.damage || e.rolled) >= 1800, // a top-end roll gets a bigger number
      color,
      drift: (Math.random() - 0.5) * 50, // spread out numbers that land together
      start: now,
      until: now + DAMAGE_NUMBER_MS,
    });
  }

  drawDamageNumbers(now, shown) {
    const ctx = this.iso.canvas.ctx;
    const cam = this.camera;
    const byId = new Map(shown.map((p) => [p.id, p]));
    for (const n of this.damageNumbers) {
      const p = byId.get(n.targetId);
      if (!p) continue;
      const t = (now - n.start) / (n.until - n.start); // 0..1
      const head = this.iso._translatePoint(new Point(p.x - cam.x, p.y - cam.y, p.z + 1.6));
      const pop = t < 0.12 ? 1 + 0.6 * (1 - t / 0.12) : 1; // starts big, settles
      const size = Math.round((n.big ? 58 : 46) * pop);
      ctx.save();
      ctx.globalAlpha = t < 0.6 ? 1 : 1 - (t - 0.6) / 0.4; // fade out at the end
      ctx.font = `bold ${size}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 8;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
      ctx.fillStyle = n.color;
      // Numbers that landed almost together sit side by side (right, left, ...).
      const side = n.stack ? (n.stack % 2 ? 1 : -1) * 115 * Math.ceil(n.stack / 2) : 0;
      const x = head.x + side + n.drift * t;
      // Rises above the health bar, quickly at first so the next hit's number
      // has room, then slowing down.
      const y = head.y - 40 - 150 * (1 - (1 - t) ** 2);
      ctx.strokeText(n.text, x, y);
      ctx.fillText(n.text, x, y);
      ctx.restore();
    }
  }

  teamName(team) {
    return TEAM_NAMES[team % TEAM_NAMES.length];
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
    const sx = (clientX - rect.left) * (this.viewW / rect.width);
    const sy = (clientY - rect.top) * (this.viewH / rect.height);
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
      const tileHeight = this.map.heights[tx][ty]; // as drawn (walls included)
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
    const ctx = iso.canvas.ctx;
    const k = this.viewToBacking;
    ctx.setTransform(k, 0, 0, k, 0, 0); // everything below is in view pixels
    this.paintBackground(ctx);
    // Screen shake: nudge the whole scene (not the banners) a few pixels.
    ctx.save();
    if (this.shake) {
      const t = (now - this.shake.start) / (this.shake.until - this.shake.start);
      if (t >= 1 || t < 0) {
        this.shake = null;
      } else {
        const p = this.shake.power * (1 - t);
        ctx.translate((Math.random() * 2 - 1) * p, (Math.random() * 2 - 1) * p);
      }
    }

    const { sizeX, sizeY } = this.map;
    // Slab under the whole arena for some thickness.
    iso.add(Shape.Prism(toView(0, 0, -0.5), sizeX, sizeY, 0.5), this.colors.base, true);

    // Painter's algorithm: draw tiles back to front by diagonal (x + y), and
    // draw each character right after the diagonal it stands on.
    const shown = [...this.game.players.values()].map((p) => this.displayed(p));
    const byDiag = new Map();
    for (const p of shown) {
      const diag = clamp(Math.floor(p.x) + Math.floor(p.y), 0, sizeX + sizeY - 2);
      if (!byDiag.has(diag)) byDiag.set(diag, []);
      byDiag.get(diag).push(p);
    }
    for (const list of byDiag.values()) list.sort((a, b) => (b.x + b.y) - (a.x + a.y));

    // Skip tiles that are entirely off screen (the arena is bigger than the view).
    const project = (x, y, z) => iso._translatePoint(new Point(x - cam.x, y - cam.y, z));
    const W = this.viewW, H = this.viewH, margin = iso.scale * 2;
    const onScreen = (x, y) => {
      const top = project(x + 0.5, y + 0.5, this.map.heights[x][y]);
      const foot = project(x + 0.5, y + 0.5, 0);
      return top.x > -margin && top.x < W + margin && foot.y > -margin && top.y < H + margin;
    };
    for (let diag = sizeX + sizeY - 2; diag >= 0; diag--) {
      for (let x = Math.max(0, diag - sizeY + 1); x <= Math.min(sizeX - 1, diag); x++) {
        if (onScreen(x, diag - x)) this.drawTile(x, diag - x, toView);
      }
      for (const p of byDiag.get(diag) || []) this.drawCharacter(p, toView);
    }

    // Marks on the ground (smash shockwaves and cracks) go over the floor but
    // under the characters: draw them, then draw anyone standing on them
    // again, back to front.
    const ground = this.effects.filter((e) => e.drawGround);
    if (ground.length) {
      for (const e of ground) e.drawGround(ctx, project, now);
      shown
        .filter((p) => ground.some((e) => e.under(p)))
        .sort((a, b) => (b.x + b.y) - (a.x + a.y))
        .forEach((p) => this.drawCharacter(p, toView));
    }

    this.drawEffects(now);
    if (this.aim) this.drawAim(ctx, project);
    for (const p of shown) this.drawHealthBar(p);
    this.drawDamageNumbers(now, shown);
    ctx.restore();
    if (!this.hideChargeBars) this.drawChargeBars(now);
    this.drawRoundBanner(now);
    if (this.message) this.drawStrip(this.message);
  }

  drawRoundBanner(now) {
    const g = this.game;
    const secondsLeft = () => Math.max(0, Math.ceil((g.phaseEndsTick - g.tick) / SIM_RATE));
    if (g.phase === 'waiting') {
      const humans = g.humans.length, total = g.players.size;
      this.drawStrip(`Waiting for players (${humans}/${total}) · practice: hits do no damage`);
    } else if (g.phase === 'countdown') {
      this.drawBanner(`Match starts in ${secondsLeft()}`, `Best of 3 rounds · hits do no damage yet`);
    } else if (g.phase === 'matchOver') {
      const s = Object.values(g.scores).join(' – ');
      this.drawBanner(`${this.teamName(g.matchWinner)} wins the match!`, `${s} · back to the lobby in ${secondsLeft()}…`);
    } else if (g.roundOverTick !== null) {
      const left = Math.max(0, ROUND_RESET_SECONDS - (g.tick - g.roundOverTick) / SIM_RATE);
      const title = g.roundWinner === null ? 'Draw!' : `${this.teamName(g.roundWinner)} wins round ${g.round}`;
      this.drawBanner(title, `Next round in ${Math.ceil(left)}…`);
    } else if (this.roundStartBanner) {
      if (now >= this.roundStartBanner.until) this.roundStartBanner = null;
      else this.drawBanner(this.roundStartBanner.text, 'Fight!');
    }
  }

  // The local player's attack charges, bottom left. Notches mark one
  // attack's worth; the bar is dim while there isn't enough for an attack,
  // and flashes red if you tried anyway.
  drawChargeBars(now) {
    const me = this.localPlayer();
    if (!me) return;
    const ctx = this.iso.canvas.ctx;
    const bars = [
      { kind: 'slash', label: 'Slash · Right-click', value: me.slashCharge, cost: SLASH_CHARGE_COST, color: [90, 160, 235] },
      { kind: 'smash', label: 'Smash · Space', value: me.smashCharge, cost: SMASH_CHARGE_COST, color: [225, 160, 70] },
    ];
    const u = this.ui;
    const x = 40 * u, w = 420 * u, h = 30 * u, gap = 86 * u;
    let y = this.viewH - 40 * u - bars.length * gap;
    ctx.save();
    for (const b of bars) {
      const ready = b.value >= b.cost;
      const flashing = (this.chargeFlash[b.kind] || 0) > now;
      if (flashing) this.dirty = true; // keep redrawing until the flash ends
      const [r, g, bl] = b.color;

      ctx.font = `bold ${Math.round(26 * u)}px sans-serif`;
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
      ctx.fillText(b.label, x + 2, y + 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(b.label, x, y);
      ctx.textAlign = 'right';
      ctx.fillText(`${Math.floor(b.value)}`, x + w, y);

      const top = y + 12 * u;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
      ctx.fillRect(x - 4, top - 4, w + 8, h + 8);
      ctx.fillStyle = ready ? `rgb(${r}, ${g}, ${bl})` : `rgba(${r}, ${g}, ${bl}, 0.4)`;
      ctx.fillRect(x, top, w * (b.value / MAX_CHARGE), h);
      // Notches: one attack's worth each.
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      for (let c = b.cost; c < MAX_CHARGE; c += b.cost) ctx.fillRect(x + w * (c / MAX_CHARGE) - 2, top, 4, h);
      if (flashing) {
        ctx.strokeStyle = '#ff3030';
        ctx.lineWidth = 6;
        ctx.strokeRect(x - 4, top - 4, w + 8, h + 8);
      }
      y += gap;
    }
    ctx.restore();
  }

  // Thin message bar along the top, for things that aren't urgent.
  drawStrip(text) {
    const ctx = this.iso.canvas.ctx;
    const w = this.viewW, u = this.ui;
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fillRect(0, 0, w, 72 * u);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    this.fitFont(ctx, text, '', 40 * u, w * 0.94);
    ctx.fillText(text, w / 2, 50 * u);
    ctx.restore();
  }

  drawBanner(title, subtitle) {
    const ctx = this.iso.canvas.ctx;
    const w = this.viewW, u = this.ui;
    const y = 120 + 180 * u; // a little lower on phones, clear of the score at the top
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fillRect(0, y - 110 * u, w, 200 * u);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    this.fitFont(ctx, title, 'bold ', 96 * u, w * 0.92);
    ctx.fillText(title, w / 2, y);
    this.fitFont(ctx, subtitle, '', 48 * u, w * 0.92);
    ctx.fillStyle = '#dddddd';
    ctx.fillText(subtitle, w / 2, y + 66 * u);
    ctx.restore();
  }

  // Set the font at `size`, or smaller if the text would be wider than maxWidth.
  fitFont(ctx, text, weight, size, maxWidth) {
    ctx.font = `${weight}${Math.round(size)}px sans-serif`;
    const width = ctx.measureText(text).width;
    if (width > maxWidth) ctx.font = `${weight}${Math.floor(size * maxWidth / width)}px sans-serif`;
  }

  // Small bar floating above the character's head, drawn on top of everything.
  drawHealthBar(p) {
    if (p.knockedOut) return;
    const cam = this.camera;
    const head = this.iso._translatePoint(new Point(p.x - cam.x, p.y - cam.y, p.z + 1.6));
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
    const look = this.map.looks[x][y];
    let color = this.colors[look] || this.colors.tier;
    if (look === 'column' && this.hidesSomeone(x, y, h)) color = this.colors.columnSeeThrough;
    this.iso.add(Shape.Prism(toView(x, y, 0), 1, 1, h), color, true);
  }

  // Would a tile this tall, drawn in front, cover a character standing
  // behind it on screen? (Columns then go see-through.) "Behind" is further
  // up the screen: a larger x + y, within the band the tile's height covers.
  hidesSomeone(x, y, h) {
    for (const p of this.game.players.values()) {
      const depth = (p.x + p.y) - (x + 1 + y + 1); // >0: behind the tile's front corner
      const across = (p.x - p.y) - (x - y);        // sideways on screen, in the same units
      if (depth > -1 && depth < 2 * h + 2 && Math.abs(across) < 2.5) return true;
    }
    return false;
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
    });

    // Rotate the model to face the way the character is facing.
    const angle = Math.atan2(p.facing.y, p.facing.x);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const pivot = toView(p.x, p.y, p.z);
    // Knocked out: tip the whole body over backwards onto the ground.
    const KO_LIFT = 0.15;  // height of the tipping axis (about the depth of the back)
    const KO_SHIFT = 0.65; // slide forward so the body is centred on its spot
    const tipPivot = toView(p.x, p.y, p.z + KO_LIFT);

    // Where a point in the character's own space ends up (relative to them).
    const place = (u, v, z) => {
      if (p.knockedOut) [u, z] = [-(z - KO_LIFT) + KO_SHIFT, u + KO_LIFT];
      return { x: u * cos - v * sin, y: u * sin + v * cos, z };
    };

    // Draw far pieces first so near ones cover them (Isomer's depth: x + y - 2z).
    const placed = boxes.map((b) => {
      const c = place(b.u + b.du / 2, b.v + b.dv / 2, b.z + b.dz / 2);
      return { b, depth: c.x + c.y - 2 * c.z };
    }).sort((m, n) => n.depth - m.depth);

    for (const { b } of placed) {
      const origin = toView(p.x + b.u, p.y + b.v, p.z + b.z);
      let shape;
      if (b.shape === 'cyl') {
        // Unit-diameter cylinder stretched to fill the piece's footprint.
        const base = origin.translate(b.du / 2, b.dv / 2, 0);
        shape = Shape.Cylinder(base, 0.5, 10, b.dz).scale(base, b.du, b.dv, 1);
      } else if (b.shape === 'pyr') {
        shape = Shape.Pyramid(origin, b.du, b.dv, b.dz);
      } else {
        shape = Shape.Prism(origin, b.du, b.dv, b.dz);
      }
      if (p.knockedOut) shape = shape.rotateY(tipPivot, Math.PI / 2).translate(KO_SHIFT, 0, 0);
      this.iso.add(shape.rotateZ(pivot, angle), this.partColor(p, b.part), true);
    }
  }

  partColor(p, part) {
    if (this.hitFlash.has(p.id)) return new Color(255, 255, 255);
    const base = part === 'team'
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
    const project = (x, y, z) => this.iso._translatePoint(new Point(x - cam.x, y - cam.y, z));
    for (const effect of this.effects) effect.draw(ctx, project, now);
  }
}
