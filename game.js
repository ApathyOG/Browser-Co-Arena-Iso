//-------------------------------------------------------Writen by Ryan A. Garst
// Entry point: builds the world, wires input, runs the game loop.

const MAX_FRAME_TIME = 0.05; // seconds; avoids huge jumps after a tab switch

let world;
let player;
let input;
let lastFrameMs = 0;
let fpsAccumulator = { frames: 0, time: 0 };

function startGame() {
  const canvas = document.getElementById('game');
  const map = TileMap.arena(20);

  player = new CharacterComponent({ x: 3.5, y: 3.5, color: new Color(20, 20, 20) });
  world = new World(canvas, map, player);
  input = new Input(canvas);

  requestAnimationFrame((t) => {
    lastFrameMs = t;
    requestAnimationFrame(gameLoop);
  });
}

function gameLoop(nowMs) {
  const dt = Math.min((nowMs - lastFrameMs) / 1000, MAX_FRAME_TIME);
  lastFrameMs = nowMs;

  handleInput();
  if (player.update(dt, world.map, input.moveDirection())) world.dirty = true;
  world.update(dt, nowMs);
  world.render(nowMs);
  updateHud(dt);

  requestAnimationFrame(gameLoop);
}

function handleInput() {
  if (input.consumeJump()) player.jump();

  for (const click of input.consumeClicks()) {
    const spot = world.screenToWorld(click.clientX, click.clientY);
    if (!spot) continue;
    if (click.button === 'right') {
      world.addSlash(spot.x, spot.y, spot.z, performance.now());
    } else if (click.ctrl) {
      player.leapTo(spot.x, spot.y, world.map);
    } else {
      player.moveTo(spot.x, spot.y);
    }
  }
}

function updateHud(dt) {
  fpsAccumulator.frames++;
  fpsAccumulator.time += dt;
  if (fpsAccumulator.time < 0.25) return;
  const fps = Math.round(fpsAccumulator.frames / fpsAccumulator.time);
  fpsAccumulator = { frames: 0, time: 0 };
  document.getElementById('fps').textContent = `${fps} fps`;
  document.getElementById('position').textContent =
    `x ${player.x.toFixed(1)}  y ${player.y.toFixed(1)}  z ${player.z.toFixed(1)}`;
}
