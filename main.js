//-------------------------------------------------------Writen by Ryan A. Garst
// Entry point: sets up a match, turns local input into commands, and runs
// the fixed-step simulation plus rendering.
//
// Try other match types with ?mode=2v2 or ?mode=1v4, and play as another
// player with ?player=p2. Every other player is an AI bot; set their skill
// with ?ai=easy|normal|hard, or turn them off with ?ai=off.

const MAX_FRAME_TIME = 0.25; // seconds of simulation to catch up after a stall

let game;
let renderer;
let input;
let localPlayerId;
let bots = [];
let lastFrameMs = 0;
let accumulator = 0;
let lastMoveKey = '';
let fpsAccumulator = { frames: 0, time: 0 };

function startGame() {
  const params = new URLSearchParams(location.search);
  const mode = params.get('mode') || '1v1';

  game = Game.createMatch(TileMap.arena(20), mode);
  localPlayerId = game.players.has(params.get('player')) ? params.get('player') : 'p1';

  const canvas = document.getElementById('game');
  renderer = new Renderer(canvas, game, localPlayerId);
  input = new Input(canvas);

  const ai = params.get('ai') || 'normal';
  if (ai !== 'off') {
    bots = [...game.players.keys()]
      .filter((id) => id !== localPlayerId)
      .map((id) => new Bot(game, id, ai));
  }

  document.getElementById('match').textContent =
    `${MATCH_MODES[mode] ? mode : '1v1'} · you are ${localPlayerId}` +
    (bots.length ? ` · AI: ${BOT_DIFFICULTY[ai] ? ai : 'normal'}` : '');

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
  accumulator += frameDt;
  while (accumulator >= SIM_DT) {
    for (const bot of bots) bot.think();
    if (game.step()) renderer.dirty = true;
    accumulator -= SIM_DT;
  }

  renderer.addEvents(game.drainEvents(), nowMs);
  renderer.update(frameDt, nowMs);
  renderer.render(nowMs);
  updateHud(frameDt);

  requestAnimationFrame(gameLoop);
}

// Everything the local player does becomes a command. For online play this
// is the one place that changes: send the command to the server instead of
// (or as well as) straight into the local game.
function sendCommand(command) {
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

function updateHud(dt) {
  fpsAccumulator.frames++;
  fpsAccumulator.time += dt;
  if (fpsAccumulator.time < 0.25) return;
  const fps = Math.round(fpsAccumulator.frames / fpsAccumulator.time);
  fpsAccumulator = { frames: 0, time: 0 };
  const me = game.players.get(localPlayerId);
  document.getElementById('fps').textContent = `${fps} fps`;
  document.getElementById('position').textContent =
    `x ${me.x.toFixed(1)}  y ${me.y.toFixed(1)}  z ${me.z.toFixed(1)}`;
  document.getElementById('players').innerHTML = [...game.players.values()]
    .map((p) => `<li>${p.id === localPlayerId ? '<b>' + p.name + '</b>' : p.name}`
      + (bots.some((b) => b.playerId === p.id) ? ' [AI]' : '')
      + ` (${renderer.teamName(p.team)}): ${p.knockedOut ? 'KO' : p.health}</li>`)
    .join('');
  document.getElementById('score').textContent = `Round ${game.round} · ` +
    Object.entries(game.scores).map(([team, s]) => `${renderer.teamName(+team)} ${s}`).join(' – ');
}
