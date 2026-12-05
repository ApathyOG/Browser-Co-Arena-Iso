// Height map of the arena. Each tile has a height; 0 is the floor.
// Named TileMap so it doesn't shadow JavaScript's built-in Map.
//
// Wall tiles are solid all the way up: nobody can stand on them, walk into
// them or leap over them, however high they jump. They still have a height,
// which is only how tall they're drawn.
class TileMap {
  // heights[x][y]: tile heights.
  // spawns[team]: list of {x, y} spawn points for that team.
  // walls[x][y]: true for wall tiles (optional).
  constructor(heights, spawns = [[{ x: 1.5, y: 1.5 }]], walls = null) {
    this.heights = heights;
    this.sizeX = heights.length;
    this.sizeY = heights[0].length;
    this.levels = [...new Set(heights.flat())].sort((a, b) => b - a);
    this.spawns = spawns;
    this.walls = walls || heights.map((col) => col.map(() => false));
  }

  // Spawn point for the n-th player of a team. Teams and slots beyond what the
  // map defines wrap around, nudged so players don't stack on one spot.
  spawnFor(team, slot) {
    const points = this.spawns[team % this.spawns.length];
    const base = points[slot % points.length];
    const lap = Math.floor(slot / points.length);
    return { x: base.x + lap * 0.5, y: base.y + lap * 0.5 };
  }

  static arena() {
    const size = 30;
    const h = [], walls = [];
    for (let x = 0; x < size; x++) {
      h.push(new Array(size).fill(0));
      walls.push(new Array(size).fill(false));
    }
    const fill = (x0, y0, w, d, height, wall = false) => {
      for (let x = x0; x < x0 + w; x++)
        for (let y = y0; y < y0 + d; y++) { h[x][y] = height; walls[x][y] = wall; }
    };
    // Back walls (the front edges stay open so they don't hide the player).
    fill(size - 1, 0, 1, size, 3, true);
    fill(0, size - 1, size, 1, 3, true);
    // Two-tier platform in the middle: each tier is a walkable half-step.
    fill(10, 10, 10, 10, 0.5);
    fill(12, 12, 6, 6, 1);
    // A block you have to jump onto.
    fill(4, 19, 3, 3, 1);
    // Opposite corners for the two teams, room for up to 4 each.
    const spawns = [
      [{ x: 3.5, y: 3.5 }, { x: 6.5, y: 3.5 }, { x: 3.5, y: 6.5 }, { x: 6.5, y: 6.5 }],
      [{ x: 25.5, y: 25.5 }, { x: 22.5, y: 25.5 }, { x: 25.5, y: 22.5 }, { x: 22.5, y: 22.5 }],
    ];
    return new TileMap(h, spawns, walls);
  }

  inBounds(tx, ty) {
    return tx >= 0 && ty >= 0 && tx < this.sizeX && ty < this.sizeY;
  }

  isWall(tx, ty) {
    return this.inBounds(tx, ty) && this.walls[tx][ty];
  }

  // Height for movement: walls and the outside of the map count as infinitely
  // tall, so nothing ever gets onto them.
  heightAt(tx, ty) {
    return this.inBounds(tx, ty) && !this.walls[tx][ty] ? this.heights[tx][ty] : Infinity;
  }

  // Highest tile under a square footprint centered at (x, y).
  groundUnder(x, y, r) {
    let ground = 0;
    for (let tx = Math.floor(x - r); tx <= Math.floor(x + r - 1e-6); tx++) {
      for (let ty = Math.floor(y - r); ty <= Math.floor(y + r - 1e-6); ty++) {
        ground = Math.max(ground, this.heightAt(tx, ty));
      }
    }
    return ground;
  }
}
