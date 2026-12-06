//-------------------------------------------------------Writen by Ryan A. Garst
// Entry point: the menu, the connection to the server, and the game loop
// (local input -> commands, the fixed-step simulation, rendering).
//
// The page opens on the menu: pick 1v1 or 2v2 and "Find match" to queue on
// the server, or "Practice vs bots" to play offline. After a match you're
// back in the menu with the result.
//
// Shortcuts in the address:
//   ?lobby=name  join a private lobby by name (share the link to play together)
//   ?mode=2v2    match type: picks it in the menu; for a private lobby, chosen
//                by whoever creates it
//   ?name=Ryan   your display name
//   ?offline     straight into practice against bots (also used when there's
//                no game server). There: ?mode=1v4 too, ?player=p2 to pick
//                your character, ?ai=easy|normal|hard or ?ai=off for the bots.

const MAX_FRAME_TIME = 0.25; // seconds of simulation to catch up after a stall
const MAX_ONLINE_FRAME_TIME = 2;
const MAX_REPLAY_STEPS = 2 * SIM_RATE; // give up predicting past this much lag (2 s)
const MAX_SMOOTHED_ERROR = 1.5; // tiles; bigger corrections (respawns) snap instead
const MENU_MODES = ['1v1', '2v2'];
const RECONNECT_FOR_MS = 25000; // keep trying this long after the connection drops mid-match
                                // (the server keeps your place for 30 s)
const REJOIN_KEY = 'arenaRejoin'; // sessionStorage: rejoin token of the match we're in

// Online lag handling ("client-side prediction with server reconciliation"):
// your own commands take effect here at once, and also go to the server
// numbered, with the step they were applied in. Server updates are a little
// old when they arrive, so after loading one, your character is rewound to it
// and the commands the server hasn't seen yet are replayed on top. Small
// differences are then smoothed out on screen instead of snapping.
let clientStep = 0;   // simulation steps run here so far
let commandSeq = 0;   // number of the last command sent
let unacked = [];     // [{ seq, step, cmd }] sent but not yet applied by the server

const params = new URLSearchParams(location.search);
let game = null;      // the match being played, if any
let renderer;
let input;
let localPlayerId;
let bots = [];
let socket = null;    // WebSocket to the server (open for the whole visit)
let online = false;   // the current match is on the server (not practice)
let loopId = 0;       // bumped to stop the running game loop
let connectionLost = false;
let waitingToPlay = false;  // joined mid-round: watching (a bot plays for us) until it ends
let lastFrameMs = 0;
let accumulator = 0;
let lastMoveKey = '';
let lastMoveSentMs = 0;
const MOVE_RESEND_MS = 50; // a sweeping joystick changes direction at most 20 times a second
let fpsAccumulator = { frames: 0, time: 0 };
// Frame rate watch: if it stays low, draw at a lower resolution.
let perfWatch = { frames: 0, time: 0 };
const PERF_WINDOW_SECONDS = 3;
const PERF_MIN_FPS = 40;
let rotateHintTimer = null;

// Menu state.
let menuMode = MENU_MODES.includes(params.get('mode')) ? params.get('mode') : '1v1';
let searchStart = 0;
let searchTimer = null;
let reconnecting = false;
let afterRejoinFailed = null; // what to do if the server can't take us back

// Start once the page has loaded. (Set up here rather than with an onload
// attribute in the page: the server's Content-Security-Policy allows no
// inline scripts.)
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('load', startGame);

async function startGame() {
  input = new Input(document.getElementById('game'));
  // Refit the drawing whenever the game box changes size (window resized,
  // phone turned, the phone layout switching on or off).
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => { if (renderer) renderer.resize(); }).observe(document.getElementById('game'));
  }
  setupMenu();
  if (params.has('offline')) {
    startOffline(params.get('mode') || '1v1');
    return;
  }
  try {
    await connect();
  } catch {
    setServerStatus('No game server found · practice only', false);
    showMenu('main');
    return;
  }
  const carryOn = () => {
    if (params.has('lobby')) joinPrivate(params.get('lobby'));
    else showMenu('main');
  };
  // Reloaded the page mid-match? Try to get back in.
  const token = sessionStorage.getItem(REJOIN_KEY);
  if (token) {
    afterRejoinFailed = carryOn;
    socket.send(JSON.stringify({ t: 'rejoin', token }));
  } else {
    carryOn();
  }
}

// ---------------------------------------------------------------------------
// Menu

function setupMenu() {
  const nameInput = document.getElementById('nameInput');
  nameInput.value = params.get('name') || localStorage.getItem('arenaName') || '';
  nameInput.addEventListener('input', () => localStorage.setItem('arenaName', playerName()));

  for (const b of document.querySelectorAll('#menu .mode')) {
    b.onclick = () => { menuMode = b.dataset.mode; updateModeButtons(); };
  }
  updateModeButtons();

  document.getElementById('findMatch').onclick = () => queue(menuMode);
  document.getElementById('practice').onclick = () => startOffline(menuMode);
  document.getElementById('cancelSearch').onclick = () => {
    if (socket) socket.send(JSON.stringify({ t: 'cancelQueue' }));
    showMenu('main');
  };
  document.getElementById('queueAgain').onclick = () => queue(menuMode);
  document.getElementById('backToMenu').onclick = () => showMenu('main');
  document.getElementById('leaveButton').onclick = leaveMatch;
  // Phones: the match panel opens over the game from the ⋯ button.
  document.getElementById('hudMore').onclick = () => document.body.classList.toggle('panelOpen');
  document.getElementById('closePanel').onclick = () => document.body.classList.remove('panelOpen');
  document.getElementById('rotateHint').onclick = (e) => { e.currentTarget.hidden = true; };
  if (window.matchMedia) {
    window.matchMedia('(orientation: portrait)').addEventListener('change', (e) => {
      if (!e.matches) document.getElementById('rotateHint').hidden = true;
    });
  }
}

function updateModeButtons() {
  for (const b of document.querySelectorAll('#menu .mode')) {
    b.classList.toggle('selected', b.dataset.mode === menuMode);
  }
}

const playerName = () => document.getElementById('nameInput').value.trim().slice(0, 16);

// screen: 'main', 'search' or 'results'.
function showMenu(screen) {
  document.getElementById('menu').hidden = false;
  document.getElementById('menuMain').hidden = screen !== 'main';
  document.getElementById('menuSearch').hidden = screen !== 'search';
  document.getElementById('menuResults').hidden = screen !== 'results';
  if (screen !== 'search') {
    clearInterval(searchTimer);
    searchTimer = null;
  }
}

function hideMenu() {
  document.getElementById('menu').hidden = true;
  clearInterval(searchTimer);
  searchTimer = null;
}

function setServerStatus(text, canQueue) {
  document.getElementById('serverStatus').textContent = text;
  document.getElementById('findMatch').disabled = !canQueue;
}

function queue(mode) {
  if (!socket) return;
  menuMode = mode;
  updateModeButtons();
  socket.send(JSON.stringify({ t: 'queue', mode, name: playerName() }));
  document.getElementById('searchTitle').textContent = `Finding a ${mode} match…`;
  document.getElementById('searchDetail').textContent = '';
  searchStart = performance.now();
  const tick = () => {
    const s = Math.floor((performance.now() - searchStart) / 1000);
    document.getElementById('searchTime').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  tick();
  showMenu('search');
  searchTimer = setInterval(tick, 250);
}

function joinPrivate(lobby) {
  socket.send(JSON.stringify({ t: 'join', lobby, mode: params.get('mode') || '1v1', name: playerName() }));
}

function showResults(msg) {
  const won = msg.winner === msg.team;
  document.getElementById('resultTitle').textContent = won ? 'Victory!' : 'Defeat';
  document.getElementById('resultScore').textContent =
    `${renderer.teamName(msg.winner)} wins ${Object.values(msg.scores).join(' – ')}`;
  showMenu('results');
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

// ---------------------------------------------------------------------------
// Server connection

// Open the connection to the game server. Rejects if there isn't one.
function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('no server')); }, 3000);
    ws.onerror = () => { clearTimeout(timer); reject(new Error('no server')); };
    ws.onopen = () => {
      clearTimeout(timer);
      socket = ws;
      ws.onmessage = (e) => onMessage(JSON.parse(e.data));
      ws.onclose = onConnectionLost;
      resolve();
    };
  });
}

function onMessage(msg) {
  switch (msg.t) {
    case 'status': {
      if (msg.restarting) {
        setServerStatus('The server is restarting · try again in a minute', false);
        break;
      }
      const s = msg.searching || {};
      const looking = MENU_MODES.map((m) => `${s[m] || 0} looking for ${m}`).join(' · ');
      setServerStatus(`Online · ${looking} · ${msg.playing} playing`, true);
      break;
    }
    case 'rejoinFailed': {
      sessionStorage.removeItem(REJOIN_KEY);
      const then = afterRejoinFailed;
      afterRejoinFailed = null;
      if (then) then();
      break;
    }
    case 'queued':
      document.getElementById('searchDetail').textContent =
        `All lobbies are busy · you're #${msg.position} in line`;
      break;
    case 'welcome':
      startOnline(msg);
      break;
    case 'full':
      showMenu('main');
      showNotice(msg.reason || 'That lobby is full.', [{ label: 'OK', action: hideNotice }]);
      break;
    case 'matchEnded':
      if (!online) break;
      stopGame();
      showResults(msg);
      break;
    case 'error': // the server closed our match after a problem
      if (!online) break;
      stopGame();
      showMenu('main');
      showNotice(msg.message, [{ label: 'OK', action: hideNotice }]);
      break;
    default:
      if (online) onServerMessage(msg); // state, active
  }
}

function onConnectionLost() {
  socket = null;
  connectionLost = true;
  if (online) {
    reconnect();
  } else {
    setServerStatus('Lost the connection to the server · practice only', false);
    if (!document.getElementById('menuSearch').hidden) showMenu('main');
  }
}

// Mid-match: keep trying to reconnect, and ask for our place back.
async function reconnect() {
  if (reconnecting) return;
  reconnecting = true;
  const giveUp = () => {
    reconnecting = false;
    sessionStorage.removeItem(REJOIN_KEY);
    stopGame();
    showMenu('main');
    hideNotice();
    if (!socket) setServerStatus('Lost the connection to the server · practice only', false);
  };
  showNotice('Connection lost · reconnecting…', [{ label: 'Back to menu', action: giveUp }]);
  const token = sessionStorage.getItem(REJOIN_KEY);
  const deadline = performance.now() + RECONNECT_FOR_MS;
  while (reconnecting && performance.now() < deadline) {
    try {
      await connect();
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (!reconnecting) return; // gave up meanwhile (the new connection serves the menu)
    reconnecting = false;
    afterRejoinFailed = () => {
      giveUp();
      showNotice('Your place in that match is gone (it ended, or you were away too long).',
        [{ label: 'OK', action: hideNotice }]);
    };
    socket.send(JSON.stringify({ t: 'rejoin', token }));
    return;
  }
  if (!reconnecting) return;
  reconnecting = false;
  showNotice("Couldn't reach the server.", [
    { label: 'Reload', action: () => location.reload() },
    { label: 'Back to menu', action: giveUp },
  ]);
}

// ---------------------------------------------------------------------------
// Starting and stopping a match

function startOffline(mode) {
  online = false;
  game = Game.createMatch(TileMap.arena(), mode);
  localPlayerId = game.players.has(params.get('player')) ? params.get('player') : 'p1';
  game.humans = [localPlayerId];

  const ai = params.get('ai') || 'normal';
  bots = ai === 'off' ? [] : [...game.players.keys()]
    .filter((id) => id !== localPlayerId)
    .map((id) => new Bot(game, id, ai));
  setInfo(`Practice · ${MATCH_MODES[mode] ? mode : '1v1'} · you are ${localPlayerId}` +
    (bots.length ? ` · AI: ${BOT_DIFFICULTY[ai] ? ai : 'normal'}` : ''));
  begin();
}

// The server put us in a match (msg is its welcome).
function startOnline(msg) {
  online = true;
  connectionLost = false;
  afterRejoinFailed = null;
  if (msg.rejoinToken) sessionStorage.setItem(REJOIN_KEY, msg.rejoinToken);
  bots = [];
  game = Game.createMatch(TileMap.arena(), msg.mode);
  game.authoritative = false; // the server decides hits, rounds and phases
  game.loadSnapshot(msg.snap);
  localPlayerId = msg.playerId;
  waitingToPlay = !!msg.waiting;
  // In a private lobby the match type is set by whoever made it.
  const asked = params.get('mode');
  const note = msg.lobby && asked && asked !== msg.mode ? ` (this lobby plays ${msg.mode}, not ${asked})` : '';
  setInfo(`Online · ${msg.lobby ? `lobby "${msg.lobby}" · ` : ''}${msg.mode} · you are ${localPlayerId}${note}`);
  begin();
  if (waitingToPlay) renderer.setMessage('Match in progress · you join at the start of the next round');
}

function begin() {
  hideMenu();
  hideNotice();
  if (document.activeElement) document.activeElement.blur(); // so Space doesn't press a menu button
  input.consumeClicks();
  input.consumeSmash();
  clientStep = 0;
  unacked = [];
  accumulator = 0;
  lastMoveKey = '';
  document.body.classList.add('playing');
  perfWatch = { frames: 0, time: -2 }; // ignore the first 2 s while things settle
  showRotateHint();
  renderer = new Renderer(document.getElementById('game'), game, localPlayerId);
  document.getElementById('leaveButton').hidden = false;
  const id = ++loopId;
  requestAnimationFrame((t) => {
    lastFrameMs = t;
    requestAnimationFrame((now) => gameLoop(now, id));
  });
}

function stopGame() {
  loopId++; // the running loop sees this and stops
  online = false;
  sessionStorage.removeItem(REJOIN_KEY); // that match is behind us
  waitingToPlay = false;
  bots = [];
  document.getElementById('leaveButton').hidden = true;
  document.body.classList.remove('playing', 'panelOpen');
}

function leaveMatch() {
  if (online && socket) socket.send(JSON.stringify({ t: 'leave' }));
  stopGame();
  showMenu('main');
}

// ---------------------------------------------------------------------------
// Playing

function onServerMessage(msg) {
  if (msg.t === 'active') { // the round we were waiting out is over: our character is ours now
    waitingToPlay = false;
    lastMoveKey = ''; // send the keys held right now
    renderer.setMessage(null);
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

function gameLoop(nowMs, id) {
  if (id !== loopId) return; // this match was left or ended
  // Online, keep up with real time through longer stalls (e.g. a background
  // tab), so our step count stays in line with the server's.
  const rawDt = (nowMs - lastFrameMs) / 1000;
  const frameDt = Math.min(rawDt, online ? MAX_ONLINE_FRAME_TIME : MAX_FRAME_TIME);
  watchFrameRate(rawDt);
  lastFrameMs = nowMs;

  sendLocalCommands();

  // Fixed-step simulation: the same steps happen no matter the frame rate.
  // Online, this only predicts movement between server updates (and stops
  // when the connection is gone, instead of everyone walking on forever).
  if (!(online && connectionLost)) accumulator += frameDt;
  while (accumulator >= SIM_DT) {
    for (const bot of bots) bot.think();
    if (game.step()) renderer.dirty = true;
    clientStep++;
    accumulator -= SIM_DT;
  }

  const localEvents = game.drainEvents();
  if (!online) renderer.addEvents(localEvents, nowMs); // online, events come from the server
  renderer.update(frameDt, nowMs);
  updateTouchControls(game.players.get(localPlayerId));
  renderer.render(nowMs);
  updateHud(frameDt);

  requestAnimationFrame((now) => gameLoop(now, id));
}

// Everything the local player does becomes a command. Online it goes to the
// server, and is also applied locally so your own movement feels instant.
function sendCommand(command) {
  if (online && (waitingToPlay || connectionLost)) return; // a bot is still playing our character
  if (online && socket && socket.readyState === WebSocket.OPEN) {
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
  const stopping = dir.x === 0 && dir.y === 0;
  if (moveKey !== lastMoveKey && (stopping || performance.now() - lastMoveSentMs >= MOVE_RESEND_MS)) {
    sendCommand({ type: 'move', x: dir.x, y: dir.y });
    lastMoveKey = moveKey;
    lastMoveSentMs = performance.now();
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

  // Touch attack buttons: aimed by dragging (or a tap, for slash).
  const me = game.players.get(localPlayerId);
  for (const action of input.consumeActions()) {
    const spot = me && touchTarget(action, me);
    if (spot) sendCommand({ type: action.type, x: spot.x, y: spot.y });
  }
}

// Where a touch attack lands. Slash: SLASH_RANGE along the drag, or for a
// tap, at the nearest enemy in reach (else straight ahead). Leap: along the
// drag, further the further you drag, up to LEAP_MAX_DISTANCE.
function touchTarget(action, me) {
  let dir = action.dir;
  if (!dir) {
    let best = null, bestD = SLASH_RANGE + 1;
    for (const p of game.players.values()) {
      if (p.team === me.team || p.knockedOut) continue;
      const d = Math.hypot(p.x - me.x, p.y - me.y);
      if (d < bestD && d > 0) { best = p; bestD = d; }
    }
    dir = best ? { x: (best.x - me.x) / bestD, y: (best.y - me.y) / bestD } : me.facing;
  }
  const reach = action.type === 'leap' ? Math.max(1, action.reach * LEAP_MAX_DISTANCE) : SLASH_RANGE;
  const { sizeX, sizeY } = game.map;
  return {
    x: clamp(me.x + dir.x * reach, 0.5, sizeX - 0.5),
    y: clamp(me.y + dir.y * reach, 0.5, sizeY - 0.5),
  };
}

// If frames come too slowly for a few seconds, draw at a lower resolution
// (sharp drawing on a high-density phone screen is 4x the pixels).
function watchFrameRate(dt) {
  if (dt <= 0 || dt > 0.25) return; // a pause (tab in the background), not slowness
  perfWatch.frames++;
  perfWatch.time += dt;
  if (perfWatch.time < PERF_WINDOW_SECONDS) return;
  const fps = perfWatch.frames / perfWatch.time;
  perfWatch = { frames: 0, time: 0 };
  if (fps < PERF_MIN_FPS && renderer.lowerResolution()) {
    console.info(`Frame rate ${fps.toFixed(0)}: drawing at ${renderer.maxPixelRatio}x resolution`);
  }
}

// Holding a phone upright shows less of the arena: suggest turning it, once
// per visit.
function showRotateHint() {
  const hint = document.getElementById('rotateHint');
  const portrait = window.matchMedia && window.matchMedia('(orientation: portrait)').matches;
  if (!hint || !Input.touchMode || !portrait || sessionStorage.getItem('rotateHintShown')) return;
  sessionStorage.setItem('rotateHintShown', '1');
  hint.hidden = false;
  clearTimeout(rotateHintTimer);
  rotateHintTimer = setTimeout(() => { hint.hidden = true; }, 6000);
}

// Touch controls: the aim preview while a button is dragged, and how full
// each attack button's charge is.
function updateTouchControls(me) {
  const touch = Input.touchMode;
  if (renderer.hideChargeBars !== touch) { renderer.hideChargeBars = touch; renderer.dirty = true; }
  renderer.vibrate = touch;
  if (!touch || !me) return;
  const aim = input.currentAim();
  renderer.setAim(aim ? { type: aim.type, from: me, to: touchTarget(aim, me) } : null);
  for (const [id, value, cost] of [['slashButton', me.slashCharge, SLASH_CHARGE_COST], ['smashButton', me.smashCharge, SMASH_CHARGE_COST]]) {
    const b = document.getElementById(id);
    const pct = `${Math.floor(value)}%`;
    if (b.dataset.charge !== pct) {
      b.dataset.charge = pct;
      b.style.setProperty('--charge', pct);
      b.classList.toggle('ready', value >= cost);
    }
  }
}

function setInfo(text) {
  document.getElementById('match').textContent = text;
}

function updateHud(dt) {
  fpsAccumulator.frames++;
  fpsAccumulator.time += dt;
  if (fpsAccumulator.time < 0.25) return;
  const fps = Math.round(fpsAccumulator.frames / fpsAccumulator.time);
  fpsAccumulator = { frames: 0, time: 0 };
  const me = game.players.get(localPlayerId);
  document.getElementById('fps').textContent = online && connectionLost ? 'Disconnected' : `${fps} fps`;
  document.getElementById('position').textContent =
    `x ${me.x.toFixed(1)}  y ${me.y.toFixed(1)}  z ${me.z.toFixed(1)}`;
  // Built with the DOM so the health bars' widths can be set without inline
  // style attributes, which the page's content security policy blocks.
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  document.getElementById('players').replaceChildren(...[...game.players.values()].map((p) => {
    const team = `team-${p.team % 4}`;
    const li = el('li', [p.id === localPlayerId && 'me', p.knockedOut && 'ko'].filter(Boolean).join(' '));
    li.title = `${p.name} (${renderer.teamName(p.team)})`;
    const name = el('span', 'name', p.name);
    if (!game.humans.includes(p.id)) name.append(el('span', 'tag', 'AI'));
    const bar = el('span', 'bar');
    const fill = el('span', team);
    fill.style.width = `${Math.max(0, Math.min(100, (p.health / (p.maxHealth || 8000)) * 100))}%`;
    bar.append(fill);
    li.append(el('span', `dot ${team}`), name, el('span', 'hp', p.knockedOut ? 'KO' : String(p.health)), bar);
    return li;
  }));
  const phase = { waiting: 'Lobby', countdown: 'Starting', match: `Round ${game.round}`, matchOver: 'Match over' }[game.phase];
  const scores = Object.entries(game.scores).map(([team, s]) => `${renderer.teamName(+team)} ${s}`).join(' – ');
  document.getElementById('score').textContent = `${phase} · ${scores}`;
  document.getElementById('hudScore').textContent = scores;
}
