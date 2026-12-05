// Simple AI opponent. It plays exactly like a human or remote player would:
// it looks at the game state and sends commands through game.queueCommand,
// so it can't cheat and it would work the same on a server.
//
// Behaviour: pick the nearest standing enemy, keep at a comfortable slashing
// distance, leap in when far away, sidestep when crowded, and slash with
// some aiming error and a cooldown (both set by difficulty).

// aimError:  random aiming error, degrees either side
// reaction:  seconds behind the bot "sees" where you are; moving dodges its slashes
// cooldown:  seconds between its slashes (random within the range)
// thinkEvery: seconds between decisions
// lead:      how much it aims ahead of a moving target to allow for the slash
//            wind-up (0 = aims where you were, 1 = where you'll be if you keep going)
const BOT_DIFFICULTY = {
  easy:   { aimError: 18, reaction: 0.45, cooldown: [1.6, 2.6], thinkEvery: 0.25, lead: 0 },
  normal: { aimError: 10, reaction: 0.3,  cooldown: [1.0, 1.8], thinkEvery: 0.15, lead: 0.5 },
  hard:   { aimError: 5,  reaction: 0.18, cooldown: [0.6, 1.1], thinkEvery: 0.08, lead: 1 },
};

const BOT_PREFERRED_RANGE = 4; // tiles from the target it likes to fight at

class Bot {
  constructor(game, playerId, difficulty = 'normal') {
    this.game = game;
    this.playerId = playerId;
    this.skill = BOT_DIFFICULTY[difficulty] || BOT_DIFFICULTY.normal;
    this.nextThinkTick = 0;
    this.nextSlashTick = this.randomTicks(this.skill.cooldown); // don't open instantly
    this.nextMoveTick = 0;
    this.strafeSide = Math.random() < 0.5 ? 1 : -1;
    this.seen = new Map(); // player id -> recent [{tick, x, y, z}] sightings
  }

  // Remember where everyone is, and look up where a player was `reaction` ago.
  observe() {
    const tick = this.game.tick;
    for (const p of this.game.players.values()) {
      if (!this.seen.has(p.id)) this.seen.set(p.id, []);
      const list = this.seen.get(p.id);
      list.push({ tick, x: p.x, y: p.y, z: p.z });
      while (list.length > 2 && list[1].tick <= tick - this.skill.reaction * SIM_RATE) list.shift();
    }
  }

  perceived(player) {
    const list = this.seen.get(player.id);
    return list && list.length ? list[0] : player;
  }

  // Where the bot expects a target to be when a slash sent now would fire:
  // its perceived position, carried forward by its perceived movement.
  aimPoint(player) {
    const list = this.seen.get(player.id);
    const spot = this.perceived(player);
    if (!list || list.length < 2 || !this.skill.lead) return spot;
    const [a, b] = list;
    const dt = (b.tick - a.tick) / SIM_RATE;
    if (dt <= 0) return spot;
    const ahead = this.skill.lead * SLASH_WINDUP_SECONDS;
    return { x: a.x + ((b.x - a.x) / dt) * ahead, y: a.y + ((b.y - a.y) / dt) * ahead, z: a.z };
  }

  send(command) {
    this.game.queueCommand(this.playerId, command);
  }

  randomTicks([min, max]) {
    return this.game.tick + Math.round((min + Math.random() * (max - min)) * SIM_RATE);
  }

  // Called once per simulation step, before game.step().
  think() {
    const game = this.game;
    this.observe();
    if (game.tick < this.nextThinkTick) return;
    this.nextThinkTick = game.tick + Math.max(1, Math.round(this.skill.thinkEvery * SIM_RATE));

    const me = game.players.get(this.playerId);
    if (!me || me.knockedOut || game.roundOverTick !== null) return;

    const target = this.nearestEnemy(me);
    if (!target) return;

    // Aim at where the bot last "saw" the target standing (a reaction time
    // behind), or at their landing spot if they're mid-leap.
    const spot = target.onGround ? this.aimPoint(target) : game.predictLanding(target) || target;
    const dx = spot.x - me.x, dy = spot.y - me.y;
    const dist = Math.hypot(dx, dy);

    // --- Attack ---
    const sameLevel = Math.abs((spot.z ?? target.z) - me.z) <= STEP_HEIGHT;
    if (me.onGround && !me.rooted && !me.pendingSlash && sameLevel && dist <= SLASH_RANGE - 0.3 && game.tick >= this.nextSlashTick) {
      const err = ((Math.random() * 2 - 1) * this.skill.aimError * Math.PI) / 180;
      const angle = Math.atan2(dy, dx) + err;
      this.send({ type: 'slash', x: me.x + Math.cos(angle) * dist, y: me.y + Math.sin(angle) * dist });
      this.nextSlashTick = this.randomTicks(this.skill.cooldown);
    }

    // --- Movement (re-planned a few times a second) ---
    if (!me.onGround || game.tick < this.nextMoveTick) return;
    this.nextMoveTick = game.tick + Math.round((0.4 + Math.random() * 0.4) * SIM_RATE);

    const ux = dx / (dist || 1), uy = dy / (dist || 1);
    if (dist > LEAP_MAX_DISTANCE * 0.6 && Math.random() < 0.35) {
      // Far away: leap in, landing at about the preferred range.
      const reach = Math.min(dist - BOT_PREFERRED_RANGE, LEAP_MAX_DISTANCE);
      this.send({ type: 'leap', x: me.x + ux * reach, y: me.y + uy * reach });
    } else if (dist > BOT_PREFERRED_RANGE + 1) {
      // Close the distance, approaching slightly from the side.
      const side = this.strafeSide * 1.5;
      this.send({ type: 'moveTo', x: spot.x - ux * BOT_PREFERRED_RANGE - uy * side,
                                  y: spot.y - uy * BOT_PREFERRED_RANGE + ux * side });
    } else {
      // In range: sidestep around the target so their slashes are harder to land,
      // backing off a little if they're too close.
      if (Math.random() < 0.3) this.strafeSide *= -1;
      const back = dist < BOT_PREFERRED_RANGE - 1.5 ? -1.5 : 0;
      this.send({ type: 'moveTo',
        x: me.x - uy * this.strafeSide * 2 + ux * back,
        y: me.y + ux * this.strafeSide * 2 + uy * back });
    }
  }

  nearestEnemy(me) {
    let best = null, bestDist = Infinity;
    for (const p of this.game.players.values()) {
      if (p.team === me.team || p.knockedOut) continue;
      const d = Math.hypot(p.x - me.x, p.y - me.y);
      if (d < bestDist) { best = p; bestDist = d; }
    }
    return best;
  }
}
