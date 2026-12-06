// Keyboard, mouse and touch state. Keys and the joystick are tracked while
// held (no throttling); one-shot actions (smash, clicks, aimed attacks) are
// queued until the game consumes them.

// Touch tuning, in CSS pixels.
const JOYSTICK_RADIUS = 56;     // knob travel for full speed
const JOYSTICK_DEADZONE = 0.18; // fraction of the radius that counts as no input
const TAP_MOVE_LIMIT = 12;      // a touch that moves less than this is a tap
const TAP_TIME_LIMIT = 300;     // ms
const AIM_DEADZONE = 22;        // drag from an attack button less than this: tap (slash) or cancel (leap)
const AIM_FULL = 110;           // drag this far for a full-length leap
const JOYSTICK_AREA = 0.45;     // left part of the game area where a touch starts the joystick

// Keep getting a finger's moves after it slides off the element. (Throws
// for a pointer that's already gone, which is harmless.)
function capture(element, pointerId) {
  try { element.setPointerCapture(pointerId); } catch { /* pointer already up */ }
}

class Input {
  constructor(clickTarget) {
    this.keys = new Set();
    this.smashQueued = false;
    this.clicks = [];
    this.actions = [];   // aimed touch attacks: { type: 'slash' | 'leap', dir: {x, y} | null, reach }
    this.stick = null;   // the touch joystick while held: { id, x0, y0, sx, sy, t0, moved }
    this.taps = new Map(); // other touches on the arena, by pointer id: { x, y, t0 }
    this.aim = null;     // an attack button being dragged: { type, id, x0, y0, dx, dy }
    this.target = clickTarget;

    // Keys are tracked by where they are on the keyboard (e.code), not the
    // letter they type, so "WASD" is the same four keys on AZERTY, Dvorak etc.
    const GAME_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space'];
    window.addEventListener('keydown', (e) => {
      if (e.target.closest && e.target.closest('input, textarea, button')) return; // typing a name etc.
      if (GAME_KEYS.includes(e.code)) e.preventDefault();
      if (e.code === 'Space' && !e.repeat) this.smashQueued = true;
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    // Drop held keys when the window loses focus so the player doesn't keep walking.
    window.addEventListener('blur', () => { this.keys.clear(); this.releaseStick(); this.aim = null; });

    // Pointer events cover mouse and touch. Cancelling pointerdown also stops
    // the browser's imitation mouse events after a tap.
    window.addEventListener('pointerdown', (e) => Input.setTouchMode(e.pointerType === 'touch'), true);
    clickTarget.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (e.pointerType === 'touch') this.touchStart(e);
      else this.mouseDown(e);
    });
    clickTarget.addEventListener('pointermove', (e) => this.touchMove(e));
    clickTarget.addEventListener('pointerup', (e) => this.touchEnd(e, false));
    clickTarget.addEventListener('pointercancel', (e) => this.touchEnd(e, true));
    clickTarget.addEventListener('contextmenu', (e) => e.preventDefault());

    this.setupButtons();
    // Phones and tablets show the touch controls from the start.
    if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches) {
      Input.setTouchMode(true);
    }
  }

  // Show the touch controls after a touch, and hide them again on mouse use.
  static setTouchMode(on) {
    if (typeof document === 'undefined' || !document.body) return;
    document.body.classList.toggle('touch', on);
  }

  static get touchMode() {
    return typeof document !== 'undefined' && !!document.body && document.body.classList.contains('touch');
  }

  mouseDown(e) {
    if (e.button !== 0 && e.button !== 2) return;
    this.clicks.push({
      button: e.button === 2 ? 'right' : 'left',
      ctrl: e.ctrlKey,
      clientX: e.clientX,
      clientY: e.clientY,
    });
  }

  // --- Touch on the arena: joystick (left part) and tap to walk -----------

  touchStart(e) {
    const rect = this.target.getBoundingClientRect();
    const inStickArea = e.clientX - rect.left < rect.width * JOYSTICK_AREA;
    if (inStickArea && !this.stick) {
      this.stick = { id: e.pointerId, x0: e.clientX, y0: e.clientY, sx: 0, sy: 0, t0: performance.now(), moved: false };
      this.showStick();
    } else {
      this.taps.set(e.pointerId, { x: e.clientX, y: e.clientY, t0: performance.now() });
    }
    capture(this.target, e.pointerId);
  }

  touchMove(e) {
    const s = this.stick;
    if (!s || e.pointerId !== s.id) return;
    let dx = e.clientX - s.x0, dy = e.clientY - s.y0;
    const len = Math.hypot(dx, dy);
    if (len > TAP_MOVE_LIMIT) s.moved = true;
    // Past the edge, the base follows the thumb, so you never run out of stick.
    if (len > JOYSTICK_RADIUS) {
      s.x0 += dx * (1 - JOYSTICK_RADIUS / len);
      s.y0 += dy * (1 - JOYSTICK_RADIUS / len);
      dx = e.clientX - s.x0; dy = e.clientY - s.y0;
    }
    s.sx = dx / JOYSTICK_RADIUS;
    s.sy = -dy / JOYSTICK_RADIUS; // screen up is positive
    this.showStick();
  }

  touchEnd(e, cancelled) {
    const s = this.stick;
    if (s && e.pointerId === s.id) {
      // A quick touch that didn't move is a tap: walk there.
      if (!cancelled && !s.moved && performance.now() - s.t0 < TAP_TIME_LIMIT) {
        this.clicks.push({ button: 'left', ctrl: false, clientX: e.clientX, clientY: e.clientY });
      }
      this.releaseStick();
      return;
    }
    const tap = this.taps.get(e.pointerId);
    if (tap) {
      this.taps.delete(e.pointerId);
      const moved = Math.hypot(e.clientX - tap.x, e.clientY - tap.y);
      if (!cancelled && moved < TAP_MOVE_LIMIT * 2) {
        this.clicks.push({ button: 'left', ctrl: false, clientX: tap.x, clientY: tap.y });
      }
    }
  }

  releaseStick() {
    this.stick = null;
    this.showStick();
  }

  showStick() {
    const base = typeof document !== 'undefined' && document.getElementById('stickBase');
    if (!base) return;
    const s = this.stick;
    base.hidden = !s;
    if (!s) return;
    const rect = this.target.getBoundingClientRect();
    base.style.left = `${s.x0 - rect.left}px`;
    base.style.top = `${s.y0 - rect.top}px`;
    const mag = Math.min(1, Math.hypot(s.sx, s.sy));
    const ang = Math.atan2(-s.sy, s.sx);
    const knob = document.getElementById('stickKnob');
    knob.style.transform = `translate(${Math.cos(ang) * mag * JOYSTICK_RADIUS}px, ${Math.sin(ang) * mag * JOYSTICK_RADIUS}px)`;
  }

  // --- Attack buttons ------------------------------------------------------

  setupButtons() {
    if (typeof document === 'undefined') return;
    const smash = document.getElementById('smashButton');
    if (smash) {
      smash.addEventListener('pointerdown', (e) => { e.preventDefault(); this.smashQueued = true; smash.classList.add('pressed'); });
      for (const t of ['pointerup', 'pointercancel', 'pointerleave']) smash.addEventListener(t, () => smash.classList.remove('pressed'));
    }
    for (const [id, type] of [['slashButton', 'slash'], ['leapButton', 'leap']]) {
      const b = document.getElementById(id);
      if (!b) continue;
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        capture(b, e.pointerId);
        this.aim = { type, id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 };
        b.classList.add('pressed');
      });
      b.addEventListener('pointermove', (e) => {
        if (!this.aim || this.aim.id !== e.pointerId) return;
        this.aim.dx = e.clientX - this.aim.x0;
        this.aim.dy = e.clientY - this.aim.y0;
      });
      const finish = (e, cancelled) => {
        b.classList.remove('pressed');
        const a = this.aim;
        if (!a || a.id !== e.pointerId) return;
        this.aim = null;
        if (cancelled) return;
        const aimed = this.aimOf(a);
        if (aimed) this.actions.push(aimed);
        else if (type === 'slash') this.actions.push({ type, dir: null, reach: 1 }); // tap: auto-aim
        // A leap released without dragging is cancelled.
      };
      b.addEventListener('pointerup', (e) => finish(e, false));
      b.addEventListener('pointercancel', (e) => finish(e, true));
    }
  }

  // The aimed attack a drag describes, or null inside the deadzone.
  aimOf(a) {
    const len = Math.hypot(a.dx, a.dy);
    if (len < AIM_DEADZONE) return null;
    return {
      type: a.type,
      dir: Input.screenToWorldDir(a.dx, -a.dy),
      reach: Math.min(1, (len - AIM_DEADZONE) / (AIM_FULL - AIM_DEADZONE)),
    };
  }

  // The attack being aimed right now (for drawing a preview), or null.
  currentAim() {
    return this.aim ? this.aimOf(this.aim) : null;
  }

  // A direction on screen (right, up) as a unit direction on the ground.
  // Isomer draws world +x up-right and +y up-left at 30 degrees.
  static screenToWorldDir(sx, sy) {
    const u = sx / Math.cos(Math.PI / 6), v = sy / Math.sin(Math.PI / 6);
    const x = (u + v) / 2, y = (v - u) / 2;
    const len = Math.hypot(x, y);
    return len ? { x: x / len, y: y / len } : null;
  }

  isDown(key) {
    return this.keys.has(key);
  }

  // Held movement as a world direction: the keys (screen-relative WASD), or
  // else the touch joystick, whose length is the speed. The joystick is
  // rounded to 32 directions and two speeds so it doesn't flood the network.
  moveDirection() {
    let sx = 0, sy = 0; // screen right, screen up
    if (this.isDown('KeyW')) sy += 1;
    if (this.isDown('KeyS')) sy -= 1;
    if (this.isDown('KeyD')) sx += 1;
    if (this.isDown('KeyA')) sx -= 1;
    if (sx !== 0 || sy !== 0) {
      const dx = sy + sx;
      const dy = sy - sx;
      const len = Math.hypot(dx, dy);
      return { x: dx / len, y: dy / len };
    }
    const s = this.stick;
    if (!s) return null;
    const mag = Math.min(1, Math.hypot(s.sx, s.sy));
    if (mag < JOYSTICK_DEADZONE) return null;
    const step = Math.PI / 16;
    const ang = Math.round(Math.atan2(s.sy, s.sx) / step) * step;
    const dir = Input.screenToWorldDir(Math.cos(ang), Math.sin(ang));
    const speed = mag < 0.6 ? 0.5 : 1;
    return { x: dir.x * speed, y: dir.y * speed };
  }

  consumeSmash() {
    const s = this.smashQueued;
    this.smashQueued = false;
    return s;
  }

  consumeClicks() {
    const c = this.clicks;
    this.clicks = [];
    return c;
  }

  consumeActions() {
    const a = this.actions;
    this.actions = [];
    return a;
  }
}
