// Simulation entities. Pure game state and rules: no drawing, no DOM, no
// Isomer, so the same code can run on a server or another client later.

const GRAVITY = 25;     // tiles / s^2
const STEP_HEIGHT = 0.5; // highest ledge you can walk up without leaping
// Leap tuning: the arc gets taller (and so slower) the farther you leap.
const LEAP_MAX_DISTANCE = 12;      // tiles
const LEAP_BASE_HEIGHT = 1;        // arc height of a very short leap
const LEAP_HEIGHT_PER_TILE = 0.25; // extra arc height per tile of distance
const MAX_HEALTH = 8000;
// Attack charges: each attack has a bar from 0 to MAX_CHARGE that refills
// over time. An attack uses up its cost and can't fire without enough charge.
const MAX_CHARGE = 100;
const SLASH_CHARGE_COST = 25;
const SLASH_RECHARGE_RATE = 10; // per second
const SMASH_CHARGE_COST = 45;
const SMASH_RECHARGE_RATE = 15; // per second

const copyVec = (v) => (v ? { x: v.x, y: v.y } : null);

// Anything that moves around the map with simple physics and collision.
class MovingComponent {
  constructor({ id, x, y, z = 0, speed = 4, radius = 0.3 }) {
    this.id = id;
    this.x = x;
    this.y = y;
    this.z = z;
    this.vz = 0;
    this.speed = speed;   // tiles / s
    this.radius = radius; // half-width of the collision footprint
    this.onGround = true;
    this.inputDir = null;    // held movement direction {x, y}, set by commands
    this.target = null;      // click-to-move destination {x, y}
    this.airVelocity = null; // horizontal velocity during a leap
    this.facing = { x: 1, y: 0 };
    this.pendingSlash = null; // aim point {x, y} of a slash waiting for landing
    this.pendingSmash = false; // a ground smash waiting for landing
  }

  // Aim a slash at a point. It fires once the character is on the ground;
  // clicking again before then re-aims it.
  queueSlash(x, y) {
    this.pendingSlash = { x, y };
  }

  setInputDirection(x, y) {
    this.inputDir = x || y ? { x, y } : null;
    if (this.inputDir) this.target = null;
  }

  moveTo(x, y) {
    this.target = { x, y };
  }

  // Smash the ground: right away if standing, or where you land if mid-leap.
  queueSmash() {
    this.pendingSmash = true;
  }

  // Leap in an arc toward a point. Farther leaps go higher and take longer;
  // anything beyond LEAP_MAX_DISTANCE lands at max range in that direction.
  leapTo(x, y, map) {
    if (!this.onGround) return;
    let dx = x - this.x, dy = y - this.y;
    let dist = Math.hypot(dx, dy);
    if (dist > LEAP_MAX_DISTANCE) {
      dx *= LEAP_MAX_DISTANCE / dist;
      dy *= LEAP_MAX_DISTANCE / dist;
      dist = LEAP_MAX_DISTANCE;
    }
    let landZ = map.groundUnder(this.x + dx, this.y + dy, this.radius);
    // Aimed at a wall (or off the map): arc as if landing at our own height;
    // the wall stops the leap and we drop down in front of it.
    if (!Number.isFinite(landZ)) landZ = this.z;
    // Peak of the arc, kept at least half a tile above the landing spot.
    const apex = Math.max(
      this.z + LEAP_BASE_HEIGHT + dist * LEAP_HEIGHT_PER_TILE,
      landZ + 0.5
    );
    const vz = Math.sqrt(2 * GRAVITY * (apex - this.z));
    const airTime = vz / GRAVITY + Math.sqrt((2 * (apex - landZ)) / GRAVITY);

    this.vz = vz;
    this.onGround = false;
    this.target = null;
    this.airVelocity = dist < 0.01
      ? null
      : { x: dx / airTime, y: dy / airTime };
  }

  // Advance one simulation step. Returns true if anything visible changed.
  update(dt, map) {
    const before = `${this.x},${this.y},${this.z},${this.facing.x},${this.facing.y}`;

    let vx = 0, vy = 0;
    if (this.airVelocity) {
      vx = this.airVelocity.x;
      vy = this.airVelocity.y;
    } else if (this.inputDir) {
      vx = this.inputDir.x * this.speed;
      vy = this.inputDir.y * this.speed;
    } else if (this.target) {
      const dx = this.target.x - this.x, dy = this.target.y - this.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.02) {
        this.target = null;
      } else {
        const s = Math.min(this.speed, dist / dt);
        vx = (dx / dist) * s;
        vy = (dy / dist) * s;
      }
    }
    if (vx || vy) {
      const len = Math.hypot(vx, vy);
      this.facing = { x: vx / len, y: vy / len };
    }

    // Move one axis at a time so you slide along walls instead of sticking.
    const blockedX = vx && !this.tryMove(this.x + vx * dt, this.y, map);
    const blockedY = vy && !this.tryMove(this.x, this.y + vy * dt, map);
    const movedAny = (vx && !blockedX) || (vy && !blockedY);
    if (this.target && (vx || vy) && !movedAny) {
      this.target = null; // fully blocked: give up on the click destination
    }
    if (this.airVelocity) {
      if (blockedX) this.airVelocity.x = 0;
      if (blockedY) this.airVelocity.y = 0;
    }

    // Vertical: gravity, landing, and snapping up small steps.
    const ground = map.groundUnder(this.x, this.y, this.radius);
    if (!this.onGround || this.z > ground) {
      this.onGround = false;
      this.vz -= GRAVITY * dt;
      this.z += this.vz * dt;
      if (this.z <= ground) {
        this.z = ground;
        this.vz = 0;
        this.onGround = true;
        this.airVelocity = null;
      }
    } else if (this.z < ground) {
      this.z = ground;
    }

    return before !== `${this.x},${this.y},${this.z},${this.facing.x},${this.facing.y}`;
  }

  tryMove(nx, ny, map) {
    if (map.groundUnder(nx, ny, this.radius) > this.z + STEP_HEIGHT) return false;
    this.x = nx;
    this.y = ny;
    return true;
  }

  // Plain-data copy of everything needed to recreate this entity exactly.
  // This is what a server would send to clients.
  toState() {
    return {
      id: this.id,
      x: this.x, y: this.y, z: this.z, vz: this.vz,
      onGround: this.onGround,
      inputDir: copyVec(this.inputDir),
      target: copyVec(this.target),
      airVelocity: copyVec(this.airVelocity),
      facing: copyVec(this.facing),
      pendingSlash: copyVec(this.pendingSlash),
      pendingSmash: this.pendingSmash,
    };
  }

  applyState(s) {
    this.x = s.x; this.y = s.y; this.z = s.z; this.vz = s.vz;
    this.onGround = s.onGround;
    this.inputDir = copyVec(s.inputDir);
    this.target = copyVec(s.target);
    this.airVelocity = copyVec(s.airVelocity);
    this.facing = copyVec(s.facing);
    this.pendingSlash = copyVec(s.pendingSlash);
    this.pendingSmash = !!s.pendingSmash;
  }
}

// A player-controlled fighter.
class CharacterComponent extends MovingComponent {
  constructor({ team, name, ...rest }) {
    super(rest);
    this.team = team;
    this.name = name || rest.id;
    this.maxHealth = MAX_HEALTH;
    this.health = this.maxHealth;
    this.knockedOut = false; // at 0 health: can't act and can't be hit
    // Hits that will apply when this character touches down
    // (a slash fired where they were going to land).
    this.pendingHits = [];
    this.slashCharge = MAX_CHARGE;
    this.smashCharge = MAX_CHARGE;
  }

  // Movement, plus refilling the attack charges.
  update(dt, map) {
    const moved = super.update(dt, map);
    // Only counts as a change when the whole number shown on the charge bar
    // changes, so refilling doesn't force a full redraw every frame.
    const shown = () => Math.floor(this.slashCharge) * 1000 + Math.floor(this.smashCharge);
    const before = shown();
    this.slashCharge = Math.min(MAX_CHARGE, this.slashCharge + SLASH_RECHARGE_RATE * dt);
    this.smashCharge = Math.min(MAX_CHARGE, this.smashCharge + SMASH_RECHARGE_RATE * dt);
    return moved || shown() !== before;
  }

  // Use up charge for an attack. Returns false (and uses nothing) if there
  // isn't enough.
  spendCharge(kind) {
    const key = kind === 'slash' ? 'slashCharge' : 'smashCharge';
    const cost = kind === 'slash' ? SLASH_CHARGE_COST : SMASH_CHARGE_COST;
    if (this[key] < cost) return false;
    this[key] -= cost;
    return true;
  }

  toState() {
    return {
      ...super.toState(),
      team: this.team,
      name: this.name,
      health: this.health,
      knockedOut: this.knockedOut,
      pendingHits: this.pendingHits.map((h) => ({ ...h })),
      slashCharge: this.slashCharge,
      smashCharge: this.smashCharge,
    };
  }

  // Back to full health at a spawn point for a new round. The held movement
  // direction is kept so a key still held down keeps working.
  respawn(x, y, z, facing) {
    this.x = x; this.y = y; this.z = z;
    this.vz = 0;
    this.onGround = true;
    this.target = null;
    this.airVelocity = null;
    this.facing = facing;
    this.pendingSlash = null;
    this.pendingSmash = false;
    this.pendingHits = [];
    this.health = this.maxHealth;
    this.knockedOut = false;
    this.slashCharge = MAX_CHARGE;
    this.smashCharge = MAX_CHARGE;
  }

  knockOut() {
    this.knockedOut = true;
    this.inputDir = null;
    this.target = null;
    this.pendingSlash = null;
    this.pendingSmash = false;
    this.pendingHits = [];
  }

  applyState(s) {
    super.applyState(s);
    this.team = s.team;
    this.name = s.name;
    this.health = s.health;
    this.knockedOut = !!s.knockedOut;
    this.pendingHits = (s.pendingHits || []).map((h) => ({ ...h }));
    this.slashCharge = s.slashCharge ?? MAX_CHARGE;
    this.smashCharge = s.smashCharge ?? MAX_CHARGE;
  }
}
