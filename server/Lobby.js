// One match running on the server: the real (authoritative) game, the
// people playing it, and bots in every place nobody has taken.
//
// Two kinds of lobby:
// - Public lobbies are made by the matchmaker (see Matchmaker.js). They only
//   take new people while waiting for players; once everyone is in, the
//   countdown starts and the lobby is locked. When the match is over,
//   everyone is sent back to the menu and the lobby closes.
// - Private lobbies are joined by name (a ?lobby=name link). Anyone can join
//   at any time (mid-round they watch until the round ends), and matches
//   keep going one after another.
//
// People are "sessions" (see server.js): { send(msg), name, lobby, playerId }.

const SNAPSHOT_EVERY = 3; // simulation steps between snapshots (60 Hz / 3 = 20 per second)

class Lobby {
  // sim: the shared game code; delayed(fn): runs fn after any fake lag;
  // onClose(lobby): called once when the lobby shuts down.
  constructor({ name, mode, isPublic, sim, delayed, onClose }) {
    this.sim = sim;
    this.delayed = delayed;
    this.onClose = onClose;
    this.name = name;
    this.isPublic = isPublic;
    this.mode = sim.MATCH_MODES[mode] ? mode : '1v1';
    this.game = sim.Game.createMatch(sim.TileMap.arena(), this.mode);
    this.game.allJoined = false;
    this.clients = new Map(); // playerId -> session
    this.bots = new Map();    // playerId -> Bot
    this.waiting = new Map(); // playerId -> name: joined mid-round, their bot plays until the round ends
    this.acks = {};           // playerId -> { seq, offset } (see the top of server.js)
    this.result = null;       // public lobbies: how the match ended, once it has
    for (const id of this.game.players.keys()) this.bots.set(id, new sim.Bot(this.game, id));

    this.lastTime = performance.now();
    this.accumulator = 0;
    this.stepsSinceSnapshot = 0;
    this.outbox = []; // events since the last snapshot
    this.closed = false;
    this.timer = setInterval(() => this.safeTick(), 1000 / sim.SIM_RATE / 2);
    console.log(`lobby "${name}" created (${this.mode}${isPublic ? ', public' : ''})`);
  }

  freePlaces() {
    return [...this.bots.keys()].filter((id) => !this.waiting.has(id)).length;
  }

  // Can the matchmaker put someone in here? Only while still gathering players.
  isOpen() {
    return this.isPublic && !this.closed && this.game.phase === 'waiting' && this.freePlaces() > 0;
  }

  humanCount() {
    return this.clients.size;
  }

  // Give a newcomer the place of a bot, on the team with the fewest people,
  // and send them the welcome. Returns false if there's no room.
  // In the middle of a round the bot keeps fighting until the round is over
  // (so nobody takes over a half-dead character); the newcomer watches until then.
  join(session) {
    if (this.closed) return false;
    const humansOnTeam = (team) =>
      [...this.clients.keys()].filter((id) => this.game.players.get(id).team === team).length;
    const free = [...this.bots.keys()].filter((id) => !this.waiting.has(id)).map((id) => this.game.players.get(id));
    if (!free.length) return false;
    free.sort((a, b) => humansOnTeam(a.team) - humansOnTeam(b.team) || a.team - b.team);
    const player = free[0];

    this.clients.set(player.id, session);
    session.lobby = this;
    session.playerId = player.id;
    this.waiting.set(player.id, session.name || player.id);
    if (!this.roundInProgress()) this.takeOver(player.id);
    else console.log(`lobby "${this.name}": ${session.name || player.id} joined as ${player.id}, playing from the next round`);
    this.updateJoined();
    session.send({
      t: 'welcome', playerId: player.id, lobby: this.isPublic ? null : this.name, mode: this.mode,
      waiting: this.waiting.has(player.id), // joined mid-round: watching until it ends
      snap: this.snapshotFor(player.id),
    });
    return true;
  }

  roundInProgress() {
    return this.game.phase === 'match' && this.game.roundOverTick === null;
  }

  // A waiting newcomer replaces their bot.
  takeOver(playerId) {
    const player = this.game.players.get(playerId);
    player.name = this.waiting.get(playerId);
    this.waiting.delete(playerId);
    this.bots.delete(playerId);
    player.setInputDirection(0, 0);
    player.target = null;
    player.pendingSlash = null;
    player.pendingSmash = false;
    this.updateJoined();
    console.log(`lobby "${this.name}": ${player.name} joined as ${player.id}`);
  }

  // Someone leaves (back to the menu, or disconnected): a bot takes over.
  leave(session) {
    const playerId = session.playerId;
    if (session.lobby !== this) return;
    session.lobby = null;
    session.playerId = null;
    if (this.closed || !this.clients.delete(playerId)) return;
    delete this.acks[playerId];
    if (this.waiting.delete(playerId)) { // never took over: their bot is still playing
      console.log(`lobby "${this.name}": ${playerId} left before playing`);
    } else {
      const player = this.game.players.get(playerId);
      player.name = playerId;
      player.setInputDirection(0, 0);
      this.bots.set(playerId, new this.sim.Bot(this.game, playerId));
      console.log(`lobby "${this.name}": ${playerId} left`);
    }
    this.updateJoined();
    if (!this.clients.size) this.close();
  }

  updateJoined() {
    this.game.humans = [...this.clients.keys()].filter((id) => !this.waiting.has(id));
    this.game.allJoined = this.clients.size === this.game.players.size;
  }

  // What one player gets sent. Hidden from everyone else: where their queued
  // slash is aimed and whether a smash is queued (a modified client could
  // show it before it happens), and the damage of hits waiting for someone
  // to land (the rolls aren't sent before they happen).
  snapshotFor(playerId, snap = this.game.snapshot()) {
    return {
      ...snap,
      players: snap.players.map((p) => p.id === playerId
        ? { ...p, pendingHits: [] }
        : { ...p, pendingHits: [], pendingSlash: null, pendingSmash: false }),
    };
  }

  // seq: the client's command number; step: the client step it applied it in.
  // Queued commands are applied in the step numbered game.tick, so the
  // difference is how far the server's step count is ahead of this client's.
  command(session, cmd, seq, step) {
    const playerId = session.playerId;
    if (this.closed || this.clients.get(playerId) !== session || this.waiting.has(playerId)) return;
    this.game.queueCommand(playerId, cmd);
    if (Number.isSafeInteger(seq) && Number.isSafeInteger(step)) {
      this.acks[playerId] = { seq, offset: this.game.tick - step };
    }
  }

  // A bug in one match must not take down the whole server (every other
  // lobby with it): if this lobby's update throws, end just this lobby.
  safeTick() {
    try {
      this.tick();
    } catch (err) {
      console.error(`lobby "${this.name}" crashed and was closed:`, err);
      this.broadcast({ t: 'error', message: 'The match hit a problem and was closed.' });
      this.close();
    }
  }

  tick() {
    const now = performance.now();
    this.accumulator += Math.min(now - this.lastTime, 250);
    this.lastTime = now;
    const stepMs = 1000 / this.sim.SIM_RATE;
    while (this.accumulator >= stepMs && !this.closed) {
      this.accumulator -= stepMs;
      for (const bot of this.bots.values()) bot.think();
      this.game.step();
      const events = this.game.drainEvents();
      this.outbox.push(...events);
      if (++this.stepsSinceSnapshot >= SNAPSHOT_EVERY) {
        this.stepsSinceSnapshot = 0;
        const snap = this.game.snapshot();
        for (const [id, session] of this.clients) {
          session.send(JSON.stringify({ t: 'state', snap: this.snapshotFor(id, snap), events: this.outbox, acks: this.acks }));
        }
        this.outbox = [];
      }
      // Between rounds, newcomers who were watching take over their bots.
      if (this.waiting.size && !this.roundInProgress()) {
        for (const id of [...this.waiting.keys()]) {
          this.takeOver(id);
          this.clients.get(id).send({ t: 'active' });
        }
      }
      if (this.isPublic) this.checkMatchEnd(events);
    }
  }

  // Public lobbies play one match. After the results screen, everyone goes
  // back to the menu with the result, and the lobby closes.
  checkMatchEnd(events) {
    for (const e of events) {
      if (e.type === 'matchOver') this.result = { winner: e.winner, scores: e.scores };
      if (e.type === 'phase' && e.phase === 'waiting' && this.result) {
        for (const [id, session] of this.clients) {
          session.send({ t: 'matchEnded', ...this.result, team: this.game.players.get(id).team });
        }
        this.close();
        return;
      }
    }
  }

  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const session of this.clients.values()) session.send(data);
  }

  // Shut down. Anyone still here goes back to having no lobby (their
  // connection stays open, so they can queue again).
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const session of this.clients.values()) {
      session.lobby = null;
      session.playerId = null;
    }
    this.clients.clear();
    console.log(`lobby "${this.name}" closed`);
    this.onClose(this);
  }
}

module.exports = { Lobby };
