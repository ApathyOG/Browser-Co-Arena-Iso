// Keyboard and mouse state. Keys are tracked while held (no throttling),
// one-shot actions (smash, clicks) are queued until the game consumes them.
class Input {
  constructor(clickTarget) {
    this.keys = new Set();
    this.smashQueued = false;
    this.clicks = [];

    window.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if ('wasd '.includes(k)) e.preventDefault();
      if (k === ' ' && !e.repeat) this.smashQueued = true;
      this.keys.add(k);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
    // Drop held keys when the window loses focus so the player doesn't keep walking.
    window.addEventListener('blur', () => this.keys.clear());

    clickTarget.addEventListener('mousedown', (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      this.clicks.push({
        button: e.button === 2 ? 'right' : 'left',
        ctrl: e.ctrlKey,
        clientX: e.clientX,
        clientY: e.clientY,
      });
    });
    clickTarget.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  isDown(key) {
    return this.keys.has(key);
  }

  // Screen-relative WASD as a normalized world direction.
  // In Isomer's projection +x points up-right and +y points up-left.
  moveDirection() {
    let sx = 0, sy = 0; // screen right, screen up
    if (this.isDown('w')) sy += 1;
    if (this.isDown('s')) sy -= 1;
    if (this.isDown('d')) sx += 1;
    if (this.isDown('a')) sx -= 1;
    if (sx === 0 && sy === 0) return null;
    const dx = sy + sx;
    const dy = sy - sx;
    const len = Math.hypot(dx, dy);
    return { x: dx / len, y: dy / len };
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
}
