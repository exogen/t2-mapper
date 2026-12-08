import {
  BufferGeometry,
  Float32BufferAttribute,
  MathUtils,
  Vector3,
} from "three";
import { toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js";
import type { GameEngine } from "../engine/gameEngine";
import { acquirePebbleGeometry } from "./terrainLitter";
import { retainGpuResource } from "../engine/sharedGpuResources";

export type RockCoverShape = "pebbles" | "flakes" | "shelf";

function createStoneGeometry(shape: "flakes" | "shelf") {
  const positions: number[] = [],
    colors: number[] = [],
    indices: number[] = [];
  function vertex(x: number, y: number, z: number, value: number) {
    positions.push(x, y, z);
    colors.push(value * 1.015, value, value * 0.98);
  }

  if (shape === "flakes") {
    // Broad fracture planes and clipped corners, with a small detached shard.
    const outline = [
      [-1, -0.3],
      [-0.62, -0.94],
      [0.45, -0.84],
      [1, -0.18],
      [0.78, 0.6],
      [0.04, 1],
      [-0.89, 0.62],
    ];
    for (const [x, z, length, width, height, turn, pigment] of [
      [-0.035, 0.018, 0.144, 0.088, 0.058, -0.44, 1.03],
      [0.134, -0.083, 0.076, 0.06, 0.04, 0.32, 0.89],
    ]) {
      const first = positions.length / 3,
        sides = outline.length;
      // A tilted, inset upper face leaves a broad bevel around the perimeter.
      for (const [radius, level, offset] of [
        [0.85, -0.27, 0],
        [1, 0.27, 0],
        [0.7, 0.92, -0.1],
      ]) {
        for (const [u, v] of outline) {
          const a = (radius * u + offset) * length,
            b = radius * v * width;
          vertex(
            x + Math.cos(turn) * a - Math.sin(turn) * b,
            (level + 0.23 * u - 0.1 * v) * height,
            z + Math.sin(turn) * a + Math.cos(turn) * b,
            pigment * (0.9 + 0.1 * level + 0.04 * v),
          );
        }
      }
      for (let i = 0; i < sides; i++) {
        const a = first + i,
          b = first + ((i + 1) % sides);
        for (let j = 0; j < 2 * sides; j += sides)
          indices.push(
            a + j,
            b + j + sides,
            b + j,
            a + j,
            a + j + sides,
            b + j + sides,
          );
      }
      const top = first + 2 * sides;
      for (let i = 1; i < sides - 1; i++)
        indices.push(top, top + i + 1, top + i);
    }
  } else {
    // Cross-sections across a single oblique outcrop, in centimetres. The high
    // ridge trends to the right downhill. A second, shorter shoulder ends at
    // its flank. All perimeter points lie behind the host face.
    // prettier-ignore
    const ledge = [
      [[-30,-3,-33],[-23,-2,-44],[-15,-2,-53],[-8,-3,-48],[1,-2,-42],[6,-3,-34],[15,-4,-29]],
      [[-32,-3,-16],[-23,3,-28],[-15,10,-39],[-8,6,-35],[-4,3,-29],[4,7,-26],[22,-3,-12]],
      [[-34,-3,0],[-19,6,-10],[-9,13,-19],[-4,9,-16],[1,3,-10],[13,9,-9],[28,-2,-1]],
      [[-30,-3,10],[-18,6,4],[-4,16,0],[3,12,5],[9,4,1],[16,10,5],[30,-3,12]],
      [[-27,-3,18],[-16,5,12],[-2,8,5],[4,6,9],[10,4,14],[18,7,18],[27,-3,22]],
      [[-20,-3,30],[-12,3,25],[2,10,22],[8,9,24],[13,6,29],[18,4,28],[24,-4,32]],
      [[-12,-3,39],[-5,2,36],[7,7,39],[12,5,37],[16,2,40],[20,0,38],[23,-3,41]],
      [[-5,-2,43],[1,-2,48],[9,-1,53],[13,-2,50],[18,-2,48],[22,-2,45],[24,-3,44]],
    ];
    const width = ledge[0].length;
    for (const [row, section] of ledge.entries()) {
      for (const [col, [x, out, down]] of section.entries()) {
        vertex(x / 100, out / 100, down / 100, 0.99 + out * 0.001);
        if (!row || !col) continue;
        const d = row * width + col,
          c = d - 1,
          b = d - width,
          a = b - 1;
        // Join the closer pair across each irregular quadrilateral; this
        // follows the local grain without a repeated line of diagonal faces.
        const diag = (i: number, j: number) =>
          Math.hypot(
            positions[3 * i] - positions[3 * j],
            positions[3 * i + 1] - positions[3 * j + 1],
            positions[3 * i + 2] - positions[3 * j + 2],
          );
        if (diag(a, d) < diag(b, c)) indices.push(a, c, d, a, d, b);
        else indices.push(a, c, b, b, c, d);
      }
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  if (shape === "shelf") {
    const shelf = toCreasedNormals(geometry, Math.PI / 4);
    const normal = shelf.getAttribute("normal"),
      position = shelf.getAttribute("position");
    const base = new Vector3(0, 1, 0),
      n = new Vector3();
    for (let i = 0; i < normal.count; i++) {
      const blend = MathUtils.smoothstep(position.getY(i), 0, 0.055);
      n.fromBufferAttribute(normal, i)
        .lerp(base, 1 - blend)
        .normalize();
      normal.setXYZ(i, n.x, n.y, n.z);
    }
    return shelf;
  }
  geometry.computeVertexNormals();
  return geometry;
}

export function acquireRockCoverGeometry(
  engine: GameEngine,
  shape: RockCoverShape,
) {
  if (shape === "pebbles") return acquirePebbleGeometry(engine);
  const cache = engine.sceneAssets.cache<string, BufferGeometry>(
    createStoneGeometry,
  );
  let geometry = cache.get(shape);
  if (!geometry) {
    geometry = createStoneGeometry(shape);
    cache.set(shape, geometry);
  }
  return { geometry, release: retainGpuResource(geometry) };
}
