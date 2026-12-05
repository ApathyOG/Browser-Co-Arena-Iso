// Height map of the arena. Each tile has a height; 0 is the floor.
// Named TileMap so it doesn't shadow JavaScript's built-in Map.
class TileMap {
  // spawns[team] is a list of {x, y} spawn points for that team.
  constructor(heights, spawns = [[{ x: 1.5, y: 1.5 }]]) {
    this.heights = heights; // heights[x][y]
    this.sizeX = heights.length;
    this.sizeY = heights[0].length;
    this.levels = [...new Set(heights.flat())].sort((a, b) => b - a);
    this.spawns = spawns;
  }

  // Spawn point for the n-th player of a team. Teams and slots beyond what the
  // map defines wrap around, nudged so players don't stack on one spot.
  spawnFor(team, slot) {
    const points = this.spawns[team % this.spawns.length];
    const base = points[slot % points.length];
    const lap = Math.floor(slot / points.length);
    return { x: base.x + lap * 0.5, y: base.y + lap * 0.5 };
  }

  static arena(size = 20) {
    const h = [];
    for (let x = 0; x < size; x++) {
      h.push(new Array(size).fill(0));
    }
    const fill = (x0, y0, w, d, height) => {
      for (let x = x0; x < x0 + w; x++)
        for (let y = y0; y < y0 + d; y++) h[x][y] = height;
    };
    // Back walls (the front edges stay open so they don't hide the player).
    fill(size - 1, 0, 1, size, 3);
    fill(0, size - 1, size, 1, 3);
    // Two-tier platform in the middle: each tier is a walkable half-step.
    fill(7, 7, 6, 6, 0.5);
    fill(8, 8, 4, 4, 1);
    // A block you have to jump onto.
    fill(3, 13, 2, 2, 1);
    // Opposite corners for the two teams, room for up to 4 each.
    const spawns = [
      [{ x: 2.5, y: 2.5 }, { x: 4.5, y: 2.5 }, { x: 2.5, y: 4.5 }, { x: 4.5, y: 4.5 }],
      [{ x: 16.5, y: 16.5 }, { x: 14.5, y: 16.5 }, { x: 16.5, y: 14.5 }, { x: 14.5, y: 14.5 }],
    ];
    return new TileMap(h, spawns);
  }

  inBounds(tx, ty) {
    return tx >= 0 && ty >= 0 && tx < this.sizeX && ty < this.sizeY;
  }

  heightAt(tx, ty) {
    return this.inBounds(tx, ty) ? this.heights[tx][ty] : Infinity;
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
