// Multiplayer game server. No dependencies: run with `node server/server.js`.
//
// - Serves the game's files over HTTP.
// - Accepts WebSocket connections at /ws.
// - Runs the real (authoritative) game for each lobby, using the very same
//   Map.js / Components.js / Game.js / Bot.js the browser uses.
//
// Players open the page, pick 1v1 or 2v2 in the menu and queue; the
// matchmaker (Matchmaker.js) puts them in a public lobby. A ?lobby=name link
// joins a private lobby instead. A lobby (Lobby.js) starts full of bots, and
// each person who joins takes over one. Clients send commands; the server
// sends back state snapshots and events.
//
// Settings (environment variables):
//   PORT  default 8124
//   HOST  default 127.0.0.1 (this computer only). Use 0.0.0.0 to let other
//         machines on your network join.
//   LAG_MS  for testing: pretend every message takes this long to arrive
//           (each way), to see how the game plays over a slow connection.
//   MAX_LOBBIES       lobbies running at once (default 50); past that, people
//                     queueing wait in line, and new private lobbies are refused
//   MAX_CONNECTIONS   players connected at once (default 400)
//   MAX_PER_ADDRESS   connections from one IP address (default 8)
//   TRUST_PROXY=1     behind a hosting platform's proxy: take the player's
//                     address from X-Forwarded-For (otherwise everyone would
//                     seem to come from the proxy's address). The number is how
//                     many proxies are in front (2 for e.g. Cloudflare + host).
//   ALLOWED_ORIGINS   extra sites (comma-separated, e.g. https://example.com)
//                     whose pages may connect; the game's own page always can
//   DRAIN_SECONDS     on shutdown, how long running matches may take to finish
//                     (default 300; see "Restarting" below)
//   RECONNECT_SECONDS how long a dropped player's place is kept (default 30)
//
// GET /healthz answers 200 with load figures (503 while shutting down).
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
const perfHooks = require('perf_hooks');
const { acceptWebSocket } = require('./websocket');
const { Lobby } = require('./Lobby');
const { Matchmaker } = require('./Matchmaker');

const PORT = Number(process.env.PORT) || 8124;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.resolve(__dirname, '..');
const REAL_ROOT = fs.realpathSync.native(ROOT);
const MAX_NAME = 16;
const LAG_MS = Math.max(0, Number(process.env.LAG_MS) || 0);
const MAX_LOBBIES = Number(process.env.MAX_LOBBIES) || 50;
const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 400;
const MAX_PER_ADDRESS = Number(process.env.MAX_PER_ADDRESS) || 8;
const TRUST_PROXY = Math.max(0, Math.floor(Number(process.env.TRUST_PROXY) || 0)); // proxies in front
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const DRAIN_SECONDS = Number(process.env.DRAIN_SECONDS) || 300;
// A real player sends a few messages a second (direction changes, clicks).
// Far more than that is a broken or hostile client: it gets disconnected.
const MAX_MESSAGES_PER_SECOND = 60;
// Private lobbies may use at most this share of MAX_LOBBIES (the rest is
// kept for matchmaking), and one address may run only a few of them.
const MAX_PRIVATE_LOBBIES = Math.max(1, Math.floor(MAX_LOBBIES / 2));
const MAX_PRIVATE_PER_ADDRESS = 2;
// Queueing or joining a lobby (each can start a new lobby): at most this many
// times a minute per connection. Plenty for a person; stops lobby churning.
const MAX_JOINS_PER_MINUTE = 10;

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
// Lobbies: private ones by name (?lobby=name links), public ones made by the
// matchmaker. MAX_LOBBIES counts both.

const privateLobbies = new Map(); // name -> Lobby
const publicLobbies = new Set();
let publicCount = 0;

function lobbyCount() {
  return privateLobbies.size + publicLobbies.size;
}

function makeLobby({ name, mode, isPublic }) {
  return new Lobby({
    name, mode, isPublic, sim, delayed,
    onClose: (lobby) => {
      if (privateLobbies.get(lobby.name) === lobby) privateLobbies.delete(lobby.name);
      publicLobbies.delete(lobby);
      matchmaker.pump(); // there may be room now for people waiting in line
    },
  });
}

const matchmaker = new Matchmaker({
  publicLobbies: () => [...publicLobbies],
  hasRoom: () => lobbyCount() < MAX_LOBBIES,
  createLobby: (mode) => {
    const lobby = makeLobby({ name: `match-${++publicCount}`, mode, isPublic: true });
    publicLobbies.add(lobby);
    return lobby;
  },
});

// Anything that frees a place (a countdown called off, a lobby closing) is
// picked up here too, a little later at worst.
setInterval(() => matchmaker.pump(), 1000);

// ---------------------------------------------------------------------------
// Connections. Each one is a "session" for as long as the page is open: it
// can sit in the menu, wait in the queue, play, and go back to the menu.

const sessions = new Set();

// Everyone in the menu or the queue sees how many people are looking for a match.
function statusMessage() {
  let playing = 0;
  for (const lobby of [...publicLobbies, ...privateLobbies.values()]) playing += lobby.humanCount();
  return { t: 'status', searching: matchmaker.searching(), playing, restarting: draining };
}
setInterval(() => {
  const data = JSON.stringify(statusMessage());
  for (const session of sessions) if (!session.lobby) session.send(data);
}, 2000);

// Names from players are cut down to letters, digits, spaces, _ and - (so no
// line breaks in the server log, nothing odd on screen).
const cleanName = (name) => String(name || '').replace(/[^\w \-]/g, '').trim().slice(0, MAX_NAME);
const cleanLobbyName = (name) => String(name || '').replace(/[^\w \-]/g, '').trim().slice(0, 32) || 'main';

// Private lobbies made from each address (see MAX_PRIVATE_PER_ADDRESS).
const privateByAddress = (address) =>
  [...privateLobbies.values()].filter((l) => l.creatorAddress === address).length;

function handleConnection(conn, address) {
  const session = {
    name: '',
    lobby: null,      // the Lobby they're in, if any
    playerId: null,   // their character in it
    queuedMode: null, // set while waiting in line (see Matchmaker.js)
    // Send a message (an object, or an already-made JSON string).
    send(msg) {
      const data = typeof msg === 'string' ? msg : JSON.stringify(msg);
      delayed(() => conn.send(data));
    },
  };
  sessions.add(session);
  session.send(statusMessage());
  let windowStart = Date.now(), messagesInWindow = 0;
  let joinTimes = []; // when this connection last queued or joined (for MAX_JOINS_PER_MINUTE)
  const tooManyJoins = () => {
    const now = Date.now();
    joinTimes = joinTimes.filter((t) => now - t < 60000);
    if (joinTimes.length >= MAX_JOINS_PER_MINUTE) return true;
    joinTimes.push(now);
    return false;
  };
  const SLOW_DOWN = 'You are joining too often. Wait a minute and try again.';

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

  // Messages from the browser:
  //   { t: 'queue', mode, name }   find a match ('1v1' or '2v2')
  //   { t: 'cancelQueue' }         stop waiting in line
  //   { t: 'join', lobby, mode, name }  join a private lobby by name
  //   { t: 'leave' }               leave the current match, back to the menu
  //   { t: 'rejoin', token }       back after a dropped connection (see Lobby.js)
  //   { t: 'cmd', cmd, seq, step } a game command (see Game.js)
  function onMessage(text) {
    if (conn.closed) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const busy = session.lobby || session.queuedMode;

    if (draining && (msg.t === 'queue' || msg.t === 'join') && !busy) {
      session.send({ t: 'full', reason: RESTARTING });
    } else if (msg.t === 'rejoin' && !busy) {
      const back = [...publicLobbies, ...privateLobbies.values()].some((l) => l.rejoin(session, msg.token));
      if (!back) session.send({ t: 'rejoinFailed' });
    } else if (msg.t === 'queue' && !busy) {
      if (tooManyJoins()) {
        session.send({ t: 'full', reason: SLOW_DOWN });
        return;
      }
      session.name = cleanName(msg.name);
      if (!matchmaker.enqueue(session, String(msg.mode))) {
        session.send({ t: 'full', reason: 'That match type is not available.' });
      }
    } else if (msg.t === 'cancelQueue') {
      matchmaker.cancel(session);
    } else if (msg.t === 'join' && !busy) {
      const lobbyName = cleanLobbyName(msg.lobby);
      if (tooManyJoins()) {
        session.send({ t: 'full', lobby: lobbyName, reason: SLOW_DOWN });
        return;
      }
      session.name = cleanName(msg.name);
      let lobby = privateLobbies.get(lobbyName);
      if (!lobby) {
        if (lobbyCount() >= MAX_LOBBIES || privateLobbies.size >= MAX_PRIVATE_LOBBIES) {
          session.send({ t: 'full', lobby: lobbyName, reason: 'The server is busy. Try again soon.' });
          return;
        }
        if (privateByAddress(address) >= MAX_PRIVATE_PER_ADDRESS) {
          session.send({ t: 'full', lobby: lobbyName, reason: 'Too many private lobbies from your network.' });
          return;
        }
        lobby = makeLobby({ name: lobbyName, mode: String(msg.mode || '1v1'), isPublic: false });
        lobby.creatorAddress = address;
        privateLobbies.set(lobbyName, lobby);
      }
      if (!lobby.join(session)) {
        session.send({ t: 'full', lobby: lobbyName, reason: `Lobby "${lobbyName}" is full.` });
      }
    } else if (msg.t === 'leave') {
      if (session.lobby) session.lobby.leave(session);
      matchmaker.pump(); // their place may be open for someone in line
    } else if (msg.t === 'cmd' && session.lobby) {
      session.lobby.command(session, msg.cmd, msg.seq, msg.step);
    }
  }

  conn.on('close', () => delayed(() => {
    sessions.delete(session);
    matchmaker.cancel(session);
    if (session.lobby) session.lobby.leave(session, { dropped: true });
    matchmaker.pump();
  }));
}

// ---------------------------------------------------------------------------
// Load, for the health check: how busy the server's event loop is. Every
// lobby runs its game on this one thread, so this is what fills up first.

const loopDelay = perfHooks.monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();
let load = { cpuPercent: 0, loopDelayP99Ms: 0 };
let lastCpu = process.cpuUsage(), lastLoadAt = performance.now();
setInterval(() => {
  const cpu = process.cpuUsage(lastCpu), now = performance.now();
  load = {
    cpuPercent: Math.round(((cpu.user + cpu.system) / 1000 / (now - lastLoadAt)) * 100),
    loopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e6),
  };
  lastCpu = process.cpuUsage();
  lastLoadAt = now;
  loopDelay.reset();
}, 5000);

function health() {
  let players = 0;
  for (const lobby of [...publicLobbies, ...privateLobbies.values()]) players += lobby.humanCount();
  return {
    ok: !draining,
    draining,
    lobbies: lobbyCount(),
    maxLobbies: MAX_LOBBIES,
    players,
    connections: connectionCount,
    ...load, // over the last 5 seconds
    uptimeSeconds: Math.round(process.uptime()),
  };
}

// ---------------------------------------------------------------------------
// Restarting without cutting matches short. When the host stops the server
// (SIGTERM on a redeploy, or Ctrl+C), it stops taking new players, closes
// lobbies that haven't started a match, lets running matches finish, and
// exits once none are left (or after DRAIN_SECONDS at the latest). The health
// check answers 503 meanwhile, so the host sends new players elsewhere.

const RESTARTING = 'The server is restarting. Try again in a minute.';
let draining = false;
let drainStarted = 0;

function startDraining(signal) {
  if (draining) {
    console.log(`${signal} again: stopping now`);
    process.exit(0);
  }
  draining = true;
  drainStarted = Date.now();
  console.log(`${signal}: finishing running matches (up to ${DRAIN_SECONDS} s), then stopping. ` +
    'Send it again to stop at once.');
  for (const session of sessions) {
    if (session.queuedMode) {
      matchmaker.cancel(session);
      session.send({ t: 'full', reason: RESTARTING });
    }
  }
  const sweep = () => {
    const overtime = Date.now() - drainStarted > DRAIN_SECONDS * 1000;
    for (const lobby of [...publicLobbies, ...privateLobbies.values()]) {
      if (!overtime && !lobby.idle()) continue;
      lobby.broadcast({ t: 'error', message: RESTARTING });
      lobby.close();
    }
    if (!lobbyCount()) {
      console.log('no matches left: stopping');
      // A moment for the last messages to go out.
      setTimeout(() => process.exit(0), 300 + LAG_MS);
      return;
    }
    setTimeout(sweep, 1000);
  };
  sweep();
}
process.on('SIGTERM', () => startDraining('SIGTERM'));
process.on('SIGINT', () => startDraining('SIGINT'));

// ---------------------------------------------------------------------------
// HTTP: static files

// The only kinds of file served; anything else is "not found".
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// Files that must never be served: the server code, and hidden files and
// folders (.git and the like). `rel` is a path inside ROOT, in its real form.
const isPrivate = (rel) => {
  const parts = rel.split(/[\\/]/);
  return parts[0].toLowerCase() === 'server' || parts.some((part) => part.startsWith('.'));
};

// Headers on every page and file: scripts, styles and connections only from
// this server; no embedding in other sites' frames; no guessing file types.
// (The page has no inline scripts or styles, which is what makes the
// Content-Security-Policy possible.)
function securityHeaders(req) {
  const host = String(req.headers.host || '').replace(/[^\w.:\-\[\]]/g, '');
  return {
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      `connect-src 'self' ws://${host} wss://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  };
}

const server = http.createServer({
  // Requests that trickle in slowly ("slowloris") are cut off instead of
  // holding a connection open: the headers must arrive within 10 s, the whole
  // request within 15 s, checked every 2 s.
  headersTimeout: 10000,
  requestTimeout: 15000,
  connectionsCheckingInterval: 2000,
}, (req, res) => {
  // Health check for the hosting platform (and a quick look at the load).
  if (req.url === '/healthz') {
    const h = health();
    res.writeHead(h.ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(h));
    return;
  }
  for (const [name, value] of Object.entries(securityHeaders(req))) res.setHeader(name, value);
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
// Idle keep-alive page connections close after 5 s, and there's a cap on all
// connections at once (game connections have their own, lower limits below).
server.keepAliveTimeout = 5000;
server.maxConnections = MAX_CONNECTIONS + 200;

// Connection limits: in total, and per IP address.
let connectionCount = 0;
const perAddress = new Map(); // address -> open connections

// The player's address. Behind TRUST_PROXY proxies, X-Forwarded-For reads
// "what the client claimed, ..., what each proxy saw": each proxy adds the
// address it got the request from at the end. Only those last entries can be
// trusted (anything before them the client can make up), so count from the end.
function clientAddress(req) {
  if (TRUST_PROXY) {
    const list = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const seenByProxy = list[list.length - TRUST_PROXY];
    if (seenByProxy) return seenByProxy;
  }
  return req.socket.remoteAddress || '?';
}

// Game connections only from the game's own page (or ALLOWED_ORIGINS), so
// other websites can't make their visitors' browsers connect. Clients that
// aren't browsers send no Origin; they can't be used that way, so they're fine.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { pathname = null; }
  if (pathname !== '/ws') {
    socket.destroy();
    return;
  }
  if (!originAllowed(req)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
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
  handleConnection(conn, address);
  // Data that came in the same packet as the request (a client that didn't
  // wait for our answer before sending its first message).
  if (head && head.length) conn.onData(head);
});

server.listen(PORT, HOST, () => {
  console.log(`Isometric Arena server on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}` +
    (LAG_MS ? ` (pretending messages take ${LAG_MS} ms each way)` : ''));
});
