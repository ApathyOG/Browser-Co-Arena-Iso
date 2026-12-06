// The authoritative game simulation.
//
// Multiplayer-ready rules this file follows:
// - Players only change the game through commands (see COMMANDS below).
//   Locally they come from the keyboard/mouse; later they can arrive over
//   the network and go through exactly the same path.
// - The simulation advances in fixed steps (SIM_DT), never by frame time,
//   so every machine running it gets the same result from the same commands.
// - No DOM, canvas or Isomer in here. Rendering reads state; it never writes it.
// - The whole state can be saved and restored with snapshot()/loadSnapshot(),
//   which is what a server sends to clients to keep them in sync.

const SIM_RATE = 60;          // simulation steps per second
const SIM_DT = 1 / SIM_RATE;  // seconds per step
const SLASH_RANGE = 6;        // tiles; slashes stop early at walls
// Each slash that lands does a random amount in this range. With 8000 health
// (MAX_HEALTH) it takes at least 4 hits to knock someone out.
const SLASH_DAMAGE_MIN = 1000;
const SLASH_DAMAGE_MAX = 2000;
// Ground smash: hits every enemy within SMASH_RADIUS tiles of where you
// stand (or land), each for a random amount in this range.
const SMASH_RADIUS = 1.75;
const SMASH_DAMAGE_MIN = 300;
const SMASH_DAMAGE_MAX = 1000;
const SLASH_HALF_WIDTH = 0.2; // tiles either side of the slash line that count as a hit
const ROUND_RESET_SECONDS = 3; // pause after a round is won before everyone respawns
const COUNTDOWN_SECONDS = 10;  // once everyone has joined, before round 1
const ROUNDS_TO_WIN = 2;       // best of 3
const MATCH_OVER_SECONDS = 8;  // results screen before going back to the lobby

// Match flow:
//   waiting    not everyone has joined; bots fill the empty places and hits do no damage
//   countdown  everyone is here; COUNTDOWN_SECONDS until round 1 (still no damage)
//   match      rounds are played until a team wins ROUNDS_TO_WIN of them
//   matchOver  results; then back to waiting (or straight to a new countdown)

// Shortest distance from point p to the segment a-b (x/y only).
function distanceToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// Commands a player can send. Every field is validated before use, because
// over the network they can't be trusted.
//   { type: 'move',   x, y }    held direction; (0, 0) stops
//   { type: 'moveTo', x, y }    walk to a point
//   { type: 'leap',   x, y }    arc toward a point (up to LEAP_MAX_DISTANCE)
//   { type: 'slash',  x, y }    attack toward a point; waits until landed
//   { type: 'smash' }           hit the ground around you; waits until landed
// Both attacks use up charge when they fire (and don't fire without enough).
const COMMANDS = ['move', 'moveTo', 'leap', 'slash', 'smash'];

// Team sizes for each match type. Any list of team sizes works.
const MATCH_MODES = {
  '1v1': [1, 1],
  '2v2': [2, 2],
  '1v4': [1, 4],
};

class Game {
  constructor(map) {
    this.map = map;
    this.tick = 0;
    this.players = new Map(); // id -> CharacterComponent
    this.pending = [];        // commands waiting for the next step
    this.events = [];         // things that happened, for effects/sounds/network
    this.round = 1;
    this.scores = {};         // team -> rounds won
    this.roundOverTick = null; // tick the current round ended, or null while playing
    this.roundWinner = null;   // winning team of the round that just ended (null = draw)
    this.phase = 'waiting';
    this.phaseEndsTick = null; // when the countdown / results screen ends
    this.matchWinner = null;
    this.allJoined = true;     // set by a server lobby; a single-player game is always full
    this.humans = [];          // ids of players controlled by people (for display)
    // A client predicting movement between server updates sets this to false:
    // it then only runs movement, and leaves slashes, damage and match flow
    // to the server.
    this.authoritative = true;
    // The game's own random numbers for damage rolls (bots use Math.random,
    // so a match can't be replayed from this seed alone). Only the
    // authoritative game rolls, and the state isn't sent to clients (they
    // could predict the rolls).
    this.rngState = (Math.random() * 2 ** 32) >>> 0;
  }

  // Random number in [0, 1) from the game's own generator (mulberry32).
  random() {
    let t = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }

  setPhase(phase, seconds = null) {
    this.phase = phase;
    this.phaseEndsTick = seconds === null ? null : this.tick + Math.round(seconds * SIM_RATE);
    this.events.push({ type: 'phase', tick: this.tick, phase, endsTick: this.phaseEndsTick });
  }

  updatePhase() {
    switch (this.phase) {
      case 'waiting':
        if (this.allJoined) this.setPhase('countdown', COUNTDOWN_SECONDS);
        break;
      case 'countdown':
        if (!this.allJoined) this.setPhase('waiting');
        else if (this.tick >= this.phaseEndsTick) this.startMatch();
        break;
      case 'match':
        if (this.roundOverTick === null) {
          this.checkRoundOver();
        } else if (this.tick - this.roundOverTick >= ROUND_RESET_SECONDS * SIM_RATE) {
          this.startNextRound();
        }
        break;
      case 'matchOver':
        if (this.tick >= this.phaseEndsTick) {
          this.resetMatch();
          this.setPhase('waiting'); // goes straight to a countdown if everyone is still here
        }
        break;
    }
  }

  resetMatch() {
    this.round = 1;
    for (const team of Object.keys(this.scores)) this.scores[team] = 0;
    this.roundOverTick = null;
    this.roundWinner = null;
    this.matchWinner = null;
    this.respawnAll();
  }

  startMatch() {
    this.resetMatch();
    this.setPhase('match');
    this.events.push({ type: 'roundStart', tick: this.tick, round: this.round });
  }

  respawnAll() {
    const slots = {};
    for (const player of this.players.values()) {
      const slot = slots[player.team] = (slots[player.team] ?? -1) + 1;
      this.placeAtSpawn(player, slot);
    }
  }

  // Build players for a match type, e.g. '2v2' -> p1,p2 on team 0; p3,p4 on team 1.
  static createMatch(map, mode) {
    const game = new Game(map);
    const teamSizes = MATCH_MODES[mode] || MATCH_MODES['1v1'];
    let n = 1;
    teamSizes.forEach((size, team) => {
      for (let i = 0; i < size; i++) game.addPlayer({ id: `p${n++}`, team });
    });
    return game;
  }

  addPlayer({ id, team, name }) {
    const slot = [...this.players.values()].filter((p) => p.team === team).length;
    const spawn = this.map.spawnFor(team, slot);
    const player = new CharacterComponent({ id, team, name, x: spawn.x, y: spawn.y });
    this.players.set(id, player);
    if (!(team in this.scores)) this.scores[team] = 0;
    this.placeAtSpawn(player, slot);
    return player;
  }

  // Put a player at their team's n-th spawn, facing the middle of the map.
  placeAtSpawn(player, slot) {
    const spawn = this.map.spawnFor(player.team, slot);
    const z = this.map.groundUnder(spawn.x, spawn.y, player.radius);
    const cx = this.map.sizeX / 2 - spawn.x, cy = this.map.sizeY / 2 - spawn.y;
    const len = Math.hypot(cx, cy) || 1;
    player.respawn(spawn.x, spawn.y, z, { x: cx / len, y: cy / len });
  }

  // A round ends when at most one team still has someone standing.
  checkRoundOver() {
    const teams = new Set([...this.players.values()].map((p) => p.team));
    if (teams.size < 2) return; // nobody to fight
    const standing = new Set(
      [...this.players.values()].filter((p) => !p.knockedOut).map((p) => p.team)
    );
    if (standing.size > 1) return;

    this.roundWinner = standing.size ? [...standing][0] : null; // null = everyone down at once
    if (this.roundWinner !== null) this.scores[this.roundWinner]++;
    this.events.push({
      type: 'roundOver',
      tick: this.tick,
      round: this.round,
      winner: this.roundWinner,
      scores: { ...this.scores },
    });

    if (this.roundWinner !== null && this.scores[this.roundWinner] >= ROUNDS_TO_WIN) {
      this.matchWinner = this.roundWinner;
      this.setPhase('matchOver', MATCH_OVER_SECONDS);
      this.events.push({ type: 'matchOver', tick: this.tick, winner: this.matchWinner, scores: { ...this.scores } });
    } else {
      this.roundOverTick = this.tick;
    }
  }

  startNextRound() {
    this.round++;
    this.roundOverTick = null;
    this.roundWinner = null;
    this.respawnAll();
    this.events.push({ type: 'roundStart', tick: this.tick, round: this.round });
  }

  removePlayer(id) {
    this.players.delete(id);
  }

  // Commands are queued and applied at the start of the next step, so all
  // commands for a step are handled together, in order.
  queueCommand(playerId, command) {
    this.pending.push({ playerId, command });
  }

  // Advance the simulation by one fixed step. Returns true if anything changed.
  step() {
    let changed = false;
    for (const { playerId, command } of this.pending) {
      const player = this.players.get(playerId);
      if (player && this.applyCommand(player, command)) changed = true;
    }
    this.pending = [];

    // 1. Everyone moves first, so attacks below all see the same positions.
    for (const player of this.players.values()) {
      if (player.update(SIM_DT, this.map)) changed = true;
    }

    if (this.authoritative) {
      // 2. All attacks fire, against that same state. Hits are only
      //    collected here, so nobody is knocked out mid-way through: two
      //    players who hit each other in the same step both land their hits
      //    (no matter which one is first in the list).
      const hits = []; // [{ target, hit }]
      for (const player of this.players.values()) {
        if (player.pendingHits.length && player.onGround) {
          for (const hit of player.pendingHits) hits.push({ target: player, hit });
          player.pendingHits = [];
          changed = true;
        }
        if (player.pendingSlash && player.onGround) {
          this.emitSlash(player, hits);
          changed = true;
        }
        if (player.pendingSmash && player.onGround) {
          this.emitSmash(player, hits);
          changed = true;
        }
      }
      // 3. Then the damage (and knockouts) happen together.
      for (const { target, hit } of hits) this.applyHit(target, hit);
    }

    if (this.authoritative) {
      const before = this.phase + this.round;
      this.updatePhase();
      if (before !== this.phase + this.round) changed = true;
    }
    this.tick++;
    return changed;
  }

  applyCommand(player, cmd) {
    if (!cmd || !COMMANDS.includes(cmd.type)) return false;
    if (player.knockedOut) return false;
    const num = (v) => (Number.isFinite(v) ? v : null);
    const x = num(cmd.x), y = num(cmd.y);

    switch (cmd.type) {
      case 'move': {
        if (x === null || y === null) return false;
        const len = Math.hypot(x, y);
        if (len > 1) player.setInputDirection(x / len, y / len);
        else player.setInputDirection(x, y);
        return false; // takes effect when the player updates
      }
      case 'moveTo':
        if (x === null || y === null) return false;
        player.moveTo(x, y);
        return false;
      case 'leap':
        if (x === null || y === null) return false;
        player.leapTo(x, y, this.map);
        return false;
      case 'smash':
        player.queueSmash();
        return false; // fires in step() once the player is on the ground
      case 'slash':
        if (x === null || y === null) return false;
        player.queueSlash(x, y);
        return false; // fires in step() once the player is on the ground
    }
    return false;
  }

  // The path a slash from `player` toward `aim` takes: from the ground under
  // the character's center, up to SLASH_RANGE tiles, stopping at the first
  // tile too tall to walk onto.
  slashLine(player, aim) {
    let dx = aim.x - player.x, dy = aim.y - player.y;
    let len = Math.hypot(dx, dy);
    if (len < 0.01) { // aimed at your own feet: slash the way you're facing
      dx = player.facing.x; dy = player.facing.y; len = 1;
    }
    dx /= len; dy /= len;

    const z = player.z;
    const step = 0.05;
    let reach = 0;
    while (reach + step <= SLASH_RANGE) {
      const h = this.map.heightAt(
        Math.floor(player.x + dx * (reach + step)),
        Math.floor(player.y + dy * (reach + step))
      );
      if (h > z + STEP_HEIGHT) break;
      reach += step;
    }

    const from = { x: player.x, y: player.y, z };
    const to = { x: player.x + dx * reach, y: player.y + dy * reach, z };
    return { from, to };
  }

  // Attacks need charge (see MAX_CHARGE in Components.js). Without enough,
  // the attack doesn't happen; a 'noCharge' event lets the player's screen say so.
  spendCharge(player, kind) {
    if (player.spendCharge(kind)) return true;
    this.events.push({ type: 'noCharge', tick: this.tick, playerId: player.id, kind });
    return false;
  }

  // Fire a player's queued slash: enemies on the line are hit (added to `hits`).
  emitSlash(player, hits) {
    const aim = player.pendingSlash;
    player.pendingSlash = null;
    if (!this.spendCharge(player, 'slash')) return;
    const { from, to } = this.slashLine(player, aim);
    this.events.push({ type: 'slash', tick: this.tick, playerId: player.id, from, to });
    this.hitEnemies(player, from.z,
      (spot, target) => distanceToSegment(spot, from, to) <= target.radius + SLASH_HALF_WIDTH,
      SLASH_DAMAGE_MIN, SLASH_DAMAGE_MAX, hits);
  }

  // Fire a player's queued ground smash, centred on where they stand.
  emitSmash(player, hits) {
    player.pendingSmash = false;
    if (!this.spendCharge(player, 'smash')) return;
    const at = { x: player.x, y: player.y, z: player.z };
    this.events.push({ type: 'smash', tick: this.tick, playerId: player.id, at, radius: SMASH_RADIUS });
    // Enemies behind a column (or wall) are sheltered from the shockwave.
    this.hitEnemies(player, at.z,
      (spot, target) => Math.hypot(spot.x - at.x, spot.y - at.y) <= SMASH_RADIUS + target.radius &&
        !this.map.wallBetween(at, spot),
      SMASH_DAMAGE_MIN, SMASH_DAMAGE_MAX, hits);
  }

  // Hit every enemy for which inArea(spot, target) is true, each for a random
  // amount from min to max. Enemies standing there are hit this step (added
  // to `hits`, applied by step()). Enemies in the air are hit when they touch
  // down, if the spot they're going to land on is in the area. Only enemies
  // on about the same level (z) count.
  hitEnemies(attacker, z, inArea, min, max, hits) {
    for (const target of this.players.values()) {
      if (target.team === attacker.team || target.knockedOut) continue;
      const spot = target.onGround ? target : this.predictLanding(target);
      if (!spot) continue;
      if (Math.abs(spot.z - z) > STEP_HEIGHT) continue; // on a different level
      if (!inArea(spot, target)) continue;

      const damage = min + Math.floor(this.random() * (max - min + 1));
      const hit = { by: attacker.id, damage };
      if (target.onGround) hits.push({ target, hit });
      else target.pendingHits.push(hit);
    }
  }

  // Where an airborne player will land if nothing changes: run a copy of
  // them forward through the same physics until they touch down.
  predictLanding(player) {
    const ghost = new CharacterComponent({ id: player.id, team: player.team, x: player.x, y: player.y });
    ghost.applyState(player.toState());
    for (let i = 0; i < SIM_RATE * 10 && !ghost.onGround; i++) {
      ghost.update(SIM_DT, this.map);
    }
    return ghost.onGround ? { x: ghost.x, y: ghost.y, z: ghost.z } : null;
  }

  applyHit(target, hit) {
    if (target.knockedOut) return;
    // Outside a match (waiting / countdown / results) hits land but do no damage.
    const damage = this.phase === 'match' && this.roundOverTick === null ? hit.damage : 0;
    target.health = Math.max(0, target.health - damage);
    this.events.push({
      type: 'hit',
      tick: this.tick,
      targetId: target.id,
      by: hit.by,
      damage,
      rolled: hit.damage, // what it would have done in a match (shown during practice)
      health: target.health,
    });
    if (target.health === 0) {
      target.knockOut();
      this.events.push({ type: 'knockout', tick: this.tick, targetId: target.id, by: hit.by });
    }
  }

  // Hand over the events since the last call (for effects, sounds, network).
  drainEvents() {
    const e = this.events;
    this.events = [];
    return e;
  }

  snapshot() {
    return {
      tick: this.tick,
      round: this.round,
      scores: { ...this.scores },
      roundOverTick: this.roundOverTick,
      roundWinner: this.roundWinner,
      phase: this.phase,
      phaseEndsTick: this.phaseEndsTick,
      matchWinner: this.matchWinner,
      allJoined: this.allJoined,
      humans: [...this.humans],
      players: [...this.players.values()].map((p) => p.toState()),
    };
  }

  // Replace the current state with a snapshot (e.g. one received from a server).
  loadSnapshot(snap) {
    this.tick = snap.tick;
    this.round = snap.round;
    this.scores = { ...snap.scores };
    this.roundOverTick = snap.roundOverTick;
    this.roundWinner = snap.roundWinner;
    this.phase = snap.phase;
    this.phaseEndsTick = snap.phaseEndsTick;
    this.matchWinner = snap.matchWinner;
    this.allJoined = snap.allJoined;
    this.humans = [...snap.humans];
    const seen = new Set();
    for (const s of snap.players) {
      let player = this.players.get(s.id);
      if (!player) {
        player = new CharacterComponent({ id: s.id, team: s.team, x: s.x, y: s.y });
        this.players.set(s.id, player);
      }
      player.applyState(s);
      seen.add(s.id);
    }
    for (const id of [...this.players.keys()]) {
      if (!seen.has(id)) this.players.delete(id);
    }
  }
}
