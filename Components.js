const GRAVITY = 25;     // tiles / s^2
const JUMP_SPEED = 7;   // tiles / s, apex is about 1 tile
const STEP_HEIGHT = 0.5; // highest ledge you can walk up without jumping
// Leap tuning: the arc gets taller (and so slower) the farther you leap.
const LEAP_MAX_DISTANCE = 12;      // tiles
const LEAP_BASE_HEIGHT = 1;        // arc height of a very short leap
const LEAP_HEIGHT_PER_TILE = 0.25; // extra arc height per tile of distance

// Anything that moves around the map with simple physics and collision.
class MovingComponent {
  constructor({ x, y, z = 0, speed = 4, radius = 0.3 }) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.vz = 0;
    this.speed = speed;   // tiles / s
    this.radius = radius; // half-width of the collision footprint
    this.onGround = true;
    this.target = null;   // click-to-move destination {x, y}
    this.airVelocity = null; // horizontal velocity during a leap
    this.facing = { x: 1, y: 0 };
  }

  moveTo(x, y) {
    this.target = { x, y };
  }

  jump() {
    if (!this.onGround) return;
    this.vz = JUMP_SPEED;
    this.onGround = false;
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
    const landZ = map.groundUnder(this.x + dx, this.y + dy, this.radius);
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

  // Returns true if anything visible changed.
  update(dt, map, inputDir) {
    const before = `${this.x},${this.y},${this.z}`;

    let vx = 0, vy = 0;
    if (this.airVelocity) {
      vx = this.airVelocity.x;
      vy = this.airVelocity.y;
    } else if (inputDir) {
      this.target = null;
      vx = inputDir.x * this.speed;
      vy = inputDir.y * this.speed;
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

    return before !== `${this.x},${this.y},${this.z}`;
  }

  tryMove(nx, ny, map) {
    if (map.groundUnder(nx, ny, this.radius) > this.z + STEP_HEIGHT) return false;
    this.x = nx;
    this.y = ny;
    return true;
  }
}

// The player character: a little block figure drawn from prisms.
class CharacterComponent extends MovingComponent {
  constructor(options) {
    super(options);
    this.color = options.color || new Color(20, 20, 20);
    this.health = 100;
  }

  // `toView` maps world coordinates into camera space.
  draw(iso, toView, groundZ) {
    // Shadow on the ground beneath the character.
    const r = this.radius;
    iso.add(new Path([
      toView(this.x - r, this.y - r, groundZ + 0.01),
      toView(this.x + r, this.y - r, groundZ + 0.01),
      toView(this.x + r, this.y + r, groundZ + 0.01),
      toView(this.x - r, this.y + r, groundZ + 0.01),
    ]), new Color(0, 0, 0, 0.25), false);

    // Body parts as [x, y, z, width, depth, height] in a 1x1 cell, facing +x.
    const parts = [
      [0.5, 0.8, 0, 0.2, 0.2, 0.7],   // back leg
      [0.5, 0, 0, 0.2, 0.2, 0.7],     // front leg
      [0.5, 0, 0.7, 0.2, 1, 1],       // torso
      [0.5, 0.4, 1.7, 0.2, 0.2, 0.2], // neck
      [0.5, 0.2, 1.9, 0.2, 0.6, 0.3], // head
    ];
    const s = 0.6;
    const alongY = Math.abs(this.facing.y) > Math.abs(this.facing.x);
    for (const [px, py, pz, w, d, h] of parts) {
      let ox = (px - 0.6) * s, oy = (py - 0.5) * s, sw = w * s, sd = d * s;
      if (alongY) [ox, oy, sw, sd] = [oy, ox, sd, sw];
      const origin = toView(this.x + ox, this.y + oy, this.z + pz * s);
      iso.add(Shape.Prism(origin, sw, sd, h * s), this.color, true);
    }
  }
}
