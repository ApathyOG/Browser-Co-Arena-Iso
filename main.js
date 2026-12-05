//-------------------------------------------------------Writen by Ryan A. Garst
// Entry point: sets up a match, turns local input into commands, and runs
// the fixed-step simulation plus rendering.
//
// Online (when served by server/server.js): joins a lobby on the server.
//   ?lobby=name  which lobby to join (default "main"); share the link to play together
//   ?mode=2v2    match type, chosen by whoever creates the lobby
//   ?name=Ryan   your display name
// Offline (any other web server, or ?offline): you against local bots.
//   ?mode=2v2 or ?mode=1v4, ?player=p2 to pick your character,
//   ?ai=easy|normal|hard or ?ai=off for the bots.

const MAX_FRAME_TIME = 0.25; // seconds of simulation to catch up after a stall
const MAX_ONLINE_FRAME_TIME = 2;
const MAX_REPLAY_STEPS = 2 * SIM_RATE; // give up predicting past this much lag (2 s)
const MAX_SMOOTHED_ERROR = 1.5; // tiles; bigger corrections (respawns) snap instead

// Online lag handling ("client-side prediction with server reconciliation"):
// your own commands take effect here at once, and also go to the server
// numbered, with the step they were applied in. Server updates are a little
// old when they arrive, so after loading one, your character is rewound to it
// and the commands the server hasn't seen yet are replayed on top. Small
// differences are then smoothed out on screen instead of snapping.
let clientStep = 0;   // simulation steps run here so far
let commandSeq = 0;   // number of the last command sent
let unacked = [];     // [{ seq, step, cmd }] sent but not yet applied by the server

let game;
let renderer;
let input;
let localPlayerId;
let bots = [];
let socket = null; // WebSocket to the server when playing online
let connectionLost = false;
let serverError = null;     // what the server said before it closed the connection
let waitingToPlay = false;  // joined mid-round: watching (a bot plays for us) until it ends
let lastFrameMs = 0;
let accumulator = 0;
let lastMoveKey = '';
let fpsAccumulator = { frames: 0, time: 0 };

async function startGame() {
  const params = new URLSearchParams(location.search);
  if (!params.has('offline')) {
    try {
      await startOnline(params);
      return;
    } catch (err) {
      if (err.full) {
        // There is a server, it just turned us away: say so, and let the player choose.
        showNotice(err.message, [
          { label: 'Try again', action: () => location.reload() },
          { label: 'Play offline', action: () => { hideNotice(); startOffline(params); } },
        ]);
        return;
      }
      console.info(`Playing offline (${err.message})`);
    }
  }
  startOffline(params);
}

// A message over the game area, with buttons ([{ label, action }]).
function showNotice(text, buttons = []) {
  document.getElementById('noticeText').textContent = text;
  const row = document.getElementById('noticeButtons');
  row.replaceChildren(...buttons.map(({ label, action }) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = action;
    return b;
  }));
  document.getElementById('notice').hidden = false;
}

function hideNotice() {
  document.getElementById('notice').hidden = true;
}

function startOffline(params) {
  const mode = params.get('mode') || '1v1';
  game = Game.createMatch(TileMap.arena(), mode);
  localPlayerId = game.players.has(params.get('player')) ? params.get('player') : 'p1';
  game.humans = [localPlayerId];

  const ai = params.get('ai') || 'normal';
  if (ai !== 'off') {
    bots = [...game.players.keys()]
      .filter((id) => id !== localPlayerId)
      .map((id) => new Bot(game, id, ai));
  }
  setInfo(`Offline · ${MATCH_MODES[mode] ? mode : '1v1'} · you are ${localPlayerId}` +
    (bots.length ? ` · AI: ${BOT_DIFFICULTY[ai] ? ai : 'normal'}` : ''));
  begin();
}

// Connect to the server and join a lobby. Rejects if there's no server.
function startOnline(params) {
  const lobby = params.get('lobby') || 'main';
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('no server')); }, 3000);
    ws.onerror = () => { clearTimeout(timer); reject(new Error('no server')); };

    ws.onopen = () => ws.send(JSON.stringify({
      t: 'join', lobby, mode: params.get('mode') || '1v1', name: params.get('name') || '',
    }));

    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.t === 'full') {
        clearTimeout(timer);
        const err = new Error(msg.reason || `Lobby "${lobby}" is full.`);
        err.full = true;
        reject(err);
      } else if (msg.t === 'welcome') {
        clearTimeout(timer);
        socket = ws;
        game = Game.createMatch(TileMap.arena(), msg.mode);
        game.authoritative = false; // the server decides hits, rounds and phases
        game.loadSnapshot(msg.snap);
        localPlayerId = msg.playerId;
        waitingToPlay = !!msg.waiting;
        ws.onmessage = (ev) => onServerMessage(JSON.parse(ev.data));
        ws.onclose = onConnectionLost;
        // The lobby's match type is set by whoever made it.
        const asked = params.get('mode');
        const note = asked && asked !== msg.mode ? ` (this lobby plays ${msg.mode}, not ${asked})` : '';
        setInfo(`Online · lobby "${msg.lobby}" · ${msg.mode} · you are ${localPlayerId}${note}`);
        begin();
        if (waitingToPlay) renderer.setMessage('Match in progress · you join at the start of the next round');
        resolve();
      }
    };
  });
}

function onConnectionLost() {
  if (connectionLost) return;
  connectionLost = true;
  showNotice(serverError || 'Lost the connection to the server.', [
    { label: 'Reconnect', action: () => location.reload() },
  ]);
}

function onServerMessage(msg) {
  if (msg.t === 'active') { // the round we were waiting out is over: our character is ours now
    waitingToPlay = false;
    lastMoveKey = ''; // send the keys held right now
    renderer.setMessage(null);
    return;
  }
  if (msg.t === 'error') {
    serverError = msg.message;
    return;
  }
  if (msg.t !== 'state') return;
  const before = new Map([...game.players.values()].map((p) => [p.id, { x: p.x, y: p.y, z: p.z }]));

  // The server's state is the truth: replace ours, redo what it hasn't seen
  // of our own commands, then show its events.
  const mine = game.players.get(localPlayerId);
  const predicted = mine && mine.toState();
  game.loadSnapshot(msg.snap);
  const ack = msg.acks && msg.acks[localPlayerId];
  if (ack) {
    reconcile(ack, msg.snap.tick);
  } else if (predicted && unacked.length) {
    // The server hasn't seen any of our commands yet, so there's nothing to
    // line up with: keep our own movement (health etc. still come from it).
    MovingComponent.prototype.applyState.call(game.players.get(localPlayerId), predicted);
  }
  renderer.addEvents(msg.events, performance.now());

  // Hide small corrections: draw characters where they were and let the
  // difference fade out over the next frames.
  for (const p of game.players.values()) {
    const was = before.get(p.id);
    if (!was) continue;
    const dx = was.x - p.x, dy = was.y - p.y, dz = was.z - p.z;
    if (Math.hypot(dx, dy, dz) < MAX_SMOOTHED_ERROR) renderer.nudge(p.id, dx, dy, dz);
    else renderer.nudge(p.id, null);
  }
  renderer.dirty = true;
}

// ack: { seq, offset } from the server for our player.
function reconcile(ack, snapTick) {
  const me = game.players.get(localPlayerId);
  if (!me) return;
  unacked = unacked.filter((c) => c.seq > ack.seq);

  // The snapshot is the state after the server's step `snapTick`, which
  // matches our step `snapTick - offset`. Run our character from there to now.
  const from = snapTick - ack.offset;
  if (from > clientStep || clientStep - from > MAX_REPLAY_STEPS) return;
  let i = 0;
  for (let s = from; s < clientStep; s++) {
    // (A command from before `from` the server hasn't applied yet is late:
    // it goes in first.)
    while (i < unacked.length && unacked[i].step <= s) game.applyCommand(me, unacked[i++].cmd);
    me.update(SIM_DT, game.map);
  }
}

function begin() {
  const canvas = document.getElementById('game');
  renderer = new Renderer(canvas, game, localPlayerId);
  input = new Input(canvas);
  requestAnimationFrame((t) => {
    lastFrameMs = t;
    requestAnimationFrame(gameLoop);
  });
}

function gameLoop(nowMs) {
  // Online, keep up with real time through longer stalls (e.g. a background
  // tab), so our step count stays in line with the server's.
  const frameDt = Math.min((nowMs - lastFrameMs) / 1000, socket ? MAX_ONLINE_FRAME_TIME : MAX_FRAME_TIME);
  lastFrameMs = nowMs;

  sendLocalCommands();

  // Fixed-step simulation: the same steps happen no matter the frame rate.
  // Online, this only predicts movement between server updates (and stops
  // when the connection is gone, instead of everyone walking on forever).
  if (!connectionLost) accumulator += frameDt;
  while (accumulator >= SIM_DT) {
    for (const bot of bots) bot.think();
    if (game.step()) renderer.dirty = true;
    clientStep++;
    accumulator -= SIM_DT;
  }

  const localEvents = game.drainEvents();
  if (!socket) renderer.addEvents(localEvents, nowMs); // online, events come from the server
  renderer.update(frameDt, nowMs);
  renderer.render(nowMs);
  updateHud(frameDt);

  requestAnimationFrame(gameLoop);
}

// Everything the local player does becomes a command. Online it goes to the
// server, and is also applied locally so your own movement feels instant.
function sendCommand(command) {
  if (waitingToPlay || connectionLost) return; // a bot is still playing our character
  if (socket && socket.readyState === WebSocket.OPEN) {
    // Queued now, so it's applied in step number `clientStep`.
    const entry = { seq: ++commandSeq, step: clientStep, cmd: command };
    unacked.push(entry);
    socket.send(JSON.stringify({ t: 'cmd', cmd: command, seq: entry.seq, step: entry.step }));
  }
  game.queueCommand(localPlayerId, command);
}

function sendLocalCommands() {
  // Held direction: only send when it changes, to keep network traffic low.
  const dir = input.moveDirection() || { x: 0, y: 0 };
  const moveKey = `${dir.x.toFixed(3)},${dir.y.toFixed(3)}`;
  if (moveKey !== lastMoveKey) {
    sendCommand({ type: 'move', x: dir.x, y: dir.y });
    lastMoveKey = moveKey;
  }

  if (input.consumeSmash()) sendCommand({ type: 'smash' });

  for (const click of input.consumeClicks()) {
    const spot = renderer.screenToWorld(click.clientX, click.clientY);
    if (!spot) continue;
    if (click.button === 'right') {
      sendCommand({ type: 'slash', x: spot.x, y: spot.y });
    } else if (click.ctrl) {
      sendCommand({ type: 'leap', x: spot.x, y: spot.y });
    } else {
      sendCommand({ type: 'moveTo', x: spot.x, y: spot.y });
    }
  }
}

function setInfo(text) {
  document.getElementById('match').textContent = text;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function updateHud(dt) {
  fpsAccumulator.frames++;
  fpsAccumulator.time += dt;
  if (fpsAccumulator.time < 0.25) return;
  const fps = Math.round(fpsAccumulator.frames / fpsAccumulator.time);
  fpsAccumulator = { frames: 0, time: 0 };
  const me = game.players.get(localPlayerId);
  document.getElementById('fps').textContent = connectionLost ? 'Disconnected' : `${fps} fps`;
  document.getElementById('position').textContent =
    `x ${me.x.toFixed(1)}  y ${me.y.toFixed(1)}  z ${me.z.toFixed(1)}`;
  document.getElementById('players').innerHTML = [...game.players.values()]
    .map((p) => {
      const name = escapeHtml(p.name);
      return `<li>${p.id === localPlayerId ? `<b>${name}</b>` : name}`
        + (game.humans.includes(p.id) ? '' : ' [AI]')
        + ` (${renderer.teamName(p.team)}): ${p.knockedOut ? 'KO' : p.health}</li>`;
    })
    .join('');
  const phase = { waiting: 'Lobby', countdown: 'Starting', match: `Round ${game.round}`, matchOver: 'Match over' }[game.phase];
  document.getElementById('score').textContent = `${phase} · ` +
    Object.entries(game.scores).map(([team, s]) => `${renderer.teamName(+team)} ${s}`).join(' – ');
}
