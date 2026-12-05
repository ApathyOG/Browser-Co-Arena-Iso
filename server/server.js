// Multiplayer game server. No dependencies: run with `node server/server.js`.
//
// - Serves the game's files over HTTP.
// - Accepts WebSocket connections at /ws.
// - Runs the real (authoritative) game for each lobby, using the very same
//   Map.js / Components.js / Game.js / Bot.js the browser uses.
//
// A lobby starts full of bots. Each person who joins takes over a bot (if a
// round is being played, at the end of that round; they watch until then).
// Clients send commands; the server sends back state snapshots and events.
//
// Settings (environment variables):
//   PORT  default 8124
//   HOST  default 127.0.0.1 (this computer only). Use 0.0.0.0 to let other
//         machines on your network join.
//   LAG_MS  for testing: pretend every message takes this long to arrive
//           (each way), to see how the game plays over a slow connection.
//   MAX_LOBBIES       lobbies running at once (default 50); past that, joining
//                     a new lobby is refused (existing ones can still be joined)
//   MAX_CONNECTIONS   players connected at once (default 400)
//   MAX_PER_ADDRESS   connections from one IP address (default 8)
//   TRUST_PROXY=1     behind a hosting platform's proxy: take the player's
//                     address from X-Forwarded-For (otherwise everyone would
//                     seem to come from the proxy's address)
//
// Lag handling: each command a client sends carries a sequence number and the
// client's own step count. The server replies (in every state message) with
// the last sequence number it has applied for each player and how far its step
// count is ahead of that player's. The client uses that to rewind its own
// character to the server's state and replay what the server hasn't seen yet.

const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { WebSocketConnection, acceptWebSocket } = require('./websocket');

const PORT = Number(process.env.PORT) || 8124;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.resolve(__dirname, '..');
const REAL_ROOT = fs.realpathSync.native(ROOT);
const SNAPSHOT_EVERY = 3;  // simulation steps between snapshots (60 Hz / 3 = 20 per second)
const MAX_NAME = 16;
const LAG_MS = Math.max(0, Number(process.env.LAG_MS) || 0);
const MAX_LOBBIES = Number(process.env.MAX_LOBBIES) || 50;
const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 400;
const MAX_PER_ADDRESS = Number(process.env.MAX_PER_ADDRESS) || 8;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// A real player sends a few messages a second (direction changes, clicks).
// Far more than that is a broken or hostile client: it gets disconnected.
const MAX_MESSAGES_PER_SECOND = 60;

// Run fn after the fake network delay (or now when there is none).
const delayed = (fn) => (LAG_MS ? setTimeout(fn, LAG_MS) : fn());

// ---------------------------------------------------------------------------
// Load the shared game code. The files are plain browser scripts, so run them
// in a sandbox and pull out what we need.
const sim = vm.runInNewContext(
  ['Map.js', 'Components.js', 'Game.js', 'Bot.js']
    .map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'))
    .join('\n;\n') +
    '\n;({ TileMap, Game, Bot, MATCH_MODES, SIM_RATE });',
  { console }
);

// ---------------------------------------------------------------------------
// Lobbies

const lobbies = new Map(); // name -> Lobby

class Lobby {
  constructor(name, mode) {
    this.name = name;
    this.mode = sim.MATCH_MODES[mode] ? mode : '1v1';
    this.game = sim.Game.createMatch(sim.TileMap.arena(), this.mode);
    this.game.allJoined = false;
    this.clients = new Map(); // playerId -> connection
    this.bots = new Map();    // playerId -> Bot
    this.waiting = new Map(); // playerId -> name: joined mid-round, their bot plays until the round ends
    this.acks = {};           // playerId -> { seq, offset } (see the top of this file)
    for (const id of this.game.players.keys()) this.bots.set(id, new sim.Bot(this.game, id));

    this.lastTime = performance.now();
    this.accumulator = 0;
    this.stepsSinceSnapshot = 0;
    this.outbox = []; // events since the last snapshot
    this.closed = false;
    this.timer = setInterval(() => this.safeTick(), 1000 / sim.SIM_RATE / 2);
    console.log(`lobby "${name}" created (${this.mode})`);
  }

  // Give a newcomer the place of a bot, on the team with the fewest people.
  // In the middle of a round the bot keeps fighting until the round is over
  // (so nobody takes over a half-dead character); the newcomer watches until then.
  join(conn, name) {
    const humansOnTeam = (team) =>
      [...this.clients.keys()].filter((id) => this.game.players.get(id).team === team).length;
    const free = [...this.bots.keys()].filter((id) => !this.waiting.has(id)).map((id) => this.game.players.get(id));
    if (!free.length) return null;
    free.sort((a, b) => humansOnTeam(a.team) - humansOnTeam(b.team) || a.team - b.team);
    const player = free[0];

    this.clients.set(player.id, conn);
    this.waiting.set(player.id, name || player.id);
    if (!this.roundInProgress()) this.takeOver(player.id);
    else console.log(`lobby "${this.name}": ${name || player.id} joined as ${player.id}, playing from the next round`);
    this.updateJoined();
    return player.id;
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

  isWaiting(playerId) {
    return this.waiting.has(playerId);
  }

  // A bot takes over when someone leaves.
  leave(playerId) {
    if (this.closed || !this.clients.delete(playerId)) return;
    delete this.acks[playerId];
    if (this.waiting.delete(playerId)) { // never took over: their bot is still playing
      this.updateJoined();
      console.log(`lobby "${this.name}": ${playerId} left before playing`);
      if (!this.clients.size) this.close();
      return;
    }
    const player = this.game.players.get(playerId);
    player.name = playerId;
    player.setInputDirection(0, 0);
    this.bots.set(playerId, new sim.Bot(this.game, playerId));
    this.updateJoined();
    console.log(`lobby "${this.name}": ${playerId} left`);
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
  command(playerId, cmd, seq, step) {
    if (this.closed || !this.clients.has(playerId) || this.waiting.has(playerId)) return;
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
    const stepMs = 1000 / sim.SIM_RATE;
    while (this.accumulator >= stepMs) {
      this.accumulator -= stepMs;
      for (const bot of this.bots.values()) bot.think();
      this.game.step();
      this.outbox.push(...this.game.drainEvents());
      if (++this.stepsSinceSnapshot >= SNAPSHOT_EVERY) {
        this.stepsSinceSnapshot = 0;
        const snap = this.game.snapshot();
        for (const [id, conn] of this.clients) {
          const data = JSON.stringify({ t: 'state', snap: this.snapshotFor(id, snap), events: this.outbox, acks: this.acks });
          delayed(() => conn.send(data));
        }
        this.outbox = [];
      }
      // Between rounds, newcomers who were watching take over their bots.
      if (this.waiting.size && !this.roundInProgress()) {
        for (const id of [...this.waiting.keys()]) {
          this.takeOver(id);
          const conn = this.clients.get(id);
          delayed(() => conn.send(JSON.stringify({ t: 'active' })));
        }
      }
    }
  }

  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const conn of this.clients.values()) delayed(() => conn.send(data));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    if (lobbies.get(this.name) === this) lobbies.delete(this.name);
    // Anyone still here is disconnected (after any last message is sent).
    for (const conn of this.clients.values()) delayed(() => conn.close(1011));
    this.clients.clear();
    console.log(`lobby "${this.name}" closed`);
  }
}

// ---------------------------------------------------------------------------
// Connections

function handleConnection(conn) {
  let lobby = null;
  let playerId = null;

  const send = (msg) => delayed(() => conn.send(JSON.stringify(msg)));
  let windowStart = Date.now(), messagesInWindow = 0;

  conn.on('message', (text) => {
    if (conn.closed) return;
    // Flood protection: too many messages in one second and you're out.
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; messagesInWindow = 0; }
    if (++messagesInWindow > MAX_MESSAGES_PER_SECOND) {
      console.log('disconnected a client for flooding');
      conn.close(1008);
      return;
    }
    delayed(() => {
      try {
        onMessage(text);
      } catch (err) {
        console.error('error handling a message:', err);
      }
    });
  });

  function onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'join' && !lobby && !conn.closed) {
      const lobbyName = String(msg.lobby || 'main').slice(0, 32);
      const name = String(msg.name || '').replace(/[^\w \-]/g, '').slice(0, MAX_NAME);
      if (!lobbies.has(lobbyName) && lobbies.size >= MAX_LOBBIES) {
        send({ t: 'full', lobby: lobbyName, reason: 'The server is busy. Try again soon.' });
        delayed(() => conn.close());
        return;
      }
      lobby = lobbies.get(lobbyName) || new Lobby(lobbyName, String(msg.mode || '1v1'));
      lobbies.set(lobbyName, lobby);
      playerId = lobby.join(conn, name);
      if (!playerId) {
        send({ t: 'full', lobby: lobbyName, reason: `Lobby "${lobbyName}" is full.` });
        lobby = null;
        delayed(() => conn.close());
        return;
      }
      send({
        t: 'welcome', playerId, lobby: lobbyName, mode: lobby.mode,
        waiting: lobby.isWaiting(playerId), // joined mid-round: watching until it ends
        snap: lobby.snapshotFor(playerId),
      });
    } else if (msg.t === 'cmd' && lobby) {
      lobby.command(playerId, msg.cmd, msg.seq, msg.step);
    }
  }

  conn.on('close', () => delayed(() => {
    if (lobby) lobby.leave(playerId);
    lobby = null;
  }));
}

// ---------------------------------------------------------------------------
// HTTP: static files

// The only kinds of file served; anything else is "not found".
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
};

// Files that must never be served: the server code, and hidden files and
// folders (.git and the like). `rel` is a path inside ROOT, in its real form.
const isPrivate = (rel) => {
  const parts = rel.split(/[\\/]/);
  return parts[0].toLowerCase() === 'server' || parts.some((part) => part.startsWith('.'));
};

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    urlPath = null; // malformed address (e.g. a broken %-escape)
  }
  if (urlPath === null || urlPath.includes('\0')) { // a null byte would make file reads throw
    res.writeHead(400).end('Bad request');
    return;
  }
  const notFound = () => res.writeHead(404).end('Not found');
  const requested = path.resolve(ROOT, '.' + (urlPath === '/' ? '/index.html' : urlPath));
  // Check the file's real path, as the system names it: on Windows the same
  // file can be reached as "Server\server.js", "server.\server.js", a short
  // 8.3 name and so on, so checking the address as typed isn't enough.
  fs.realpath.native(requested, (err, file) => {
    if (err) return notFound();
    const rel = path.relative(REAL_ROOT, file);
    if (rel.startsWith('..') || path.isAbsolute(rel) || isPrivate(rel)) return notFound();
    const type = TYPES[path.extname(file).toLowerCase()];
    if (!type) return notFound();
    fs.readFile(file, (err2, data) => {
      if (err2) return notFound();
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });
});

// Connection limits: in total, and per IP address.
let connectionCount = 0;
const perAddress = new Map(); // address -> open connections

function clientAddress(req) {
  const forwarded = TRUST_PROXY && req.headers['x-forwarded-for'];
  return (forwarded ? String(forwarded).split(',')[0].trim() : req.socket.remoteAddress) || '?';
}

server.on('upgrade', (req, socket) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { pathname = null; }
  if (pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const address = clientAddress(req);
  const fromHere = perAddress.get(address) || 0;
  if (connectionCount >= MAX_CONNECTIONS || fromHere >= MAX_PER_ADDRESS) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    return;
  }
  const conn = acceptWebSocket(req, socket);
  if (!conn) return;
  connectionCount++;
  perAddress.set(address, fromHere + 1);
  conn.on('close', () => {
    connectionCount--;
    const left = (perAddress.get(address) || 1) - 1;
    if (left > 0) perAddress.set(address, left);
    else perAddress.delete(address);
  });
  handleConnection(conn);
});

server.listen(PORT, HOST, () => {
  console.log(`Isometric Arena server on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}` +
    (LAG_MS ? ` (pretending messages take ${LAG_MS} ms each way)` : ''));
});
