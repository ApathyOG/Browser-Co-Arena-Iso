// Height map of the arena. Each tile has a height; 0 is the floor.
// Named TileMap so it doesn't shadow JavaScript's built-in Map.
class TileMap {
  constructor(heights) {
    this.heights = heights; // heights[x][y]
    this.sizeX = heights.length;
    this.sizeY = heights[0].length;
    this.levels = [...new Set(heights.flat())].sort((a, b) => b - a);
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
    return new TileMap(h);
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
