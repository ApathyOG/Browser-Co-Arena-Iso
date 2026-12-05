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

let game;
let renderer;
let input;
let localPlayerId;
let bots = [];
let socket = null; // WebSocket to the server when playing online
let connectionLost = false;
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
      console.info(`Playing offline (${err.message})`);
    }
  }
  startOffline(params);
}

function startOffline(params) {
  const mode = params.get('mode') || '1v1';
  game = Game.createMatch(TileMap.arena(20), mode);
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
        reject(new Error(`lobby "${lobby}" is full`));
      } else if (msg.t === 'welcome') {
        clearTimeout(timer);
        socket = ws;
        game = Game.createMatch(TileMap.arena(20), msg.mode);
        game.authoritative = false; // the server decides hits, rounds and phases
        game.loadSnapshot(msg.snap);
        localPlayerId = msg.playerId;
        ws.onmessage = (ev) => onServerMessage(JSON.parse(ev.data));
        ws.onclose = () => { connectionLost = true; };
        setInfo(`Online · lobby "${msg.lobby}" · ${msg.mode} · you are ${localPlayerId}`);
        begin();
        resolve();
      }
    };
  });
}

function onServerMessage(msg) {
  if (msg.t !== 'state') return;
  // The server's state is the truth: replace ours, then show its events.
  game.loadSnapshot(msg.snap);
  renderer.addEvents(msg.events, performance.now());
  renderer.dirty = true;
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
  const frameDt = Math.min((nowMs - lastFrameMs) / 1000, MAX_FRAME_TIME);
  lastFrameMs = nowMs;

  sendLocalCommands();

  // Fixed-step simulation: the same steps happen no matter the frame rate.
  // Online, this only predicts movement between server updates.
  accumulator += frameDt;
  while (accumulator >= SIM_DT) {
    for (const bot of bots) bot.think();
    if (game.step()) renderer.dirty = true;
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
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ t: 'cmd', cmd: command }));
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

  if (input.consumeJump()) sendCommand({ type: 'jump' });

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
