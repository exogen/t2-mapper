/**
 * The terrain lightmap bake: one texel of `NdotL x sunVisibility` per
 * lightmap pixel, written once per mission rather than sampled per frame.
 *
 * This stands in for Tribes2.exe's SceneLighting pass, which bakes terrain
 * self-shadowing AND building shadows into the terrain lightmap at mission
 * load and caches it to `lighting/<mission>_<hash>.ml`. Because it is a
 * geometric visibility test rather than a depth-buffer comparison, it has
 * no shadow acne and needs no bias, so shadows stay attached to the ground.
 */
import {
  DataTexture,
  LinearFilter,
  NoColorSpace,
  RedFormat,
  RepeatWrapping,
  UnsignedByteType,
  Vector3,
} from "three";
import { createLogger } from "./logger";
import {
  LIGHTMAP_SIZE,
  LIGHTMAP_TEXELS_PER_SQUARE,
  TERRAIN_SIZE,
  terrainHeightToWorld,
} from "./terrain";

const log = createLogger("terrainLightmap");
const HEIGHT_MASK = TERRAIN_SIZE - 1;
const LIGHTMAP_MASK = LIGHTMAP_SIZE - 1;

/** The highest point of the heightfield, in world units. */
function maxWorldHeight(heightMap: Uint16Array): number {
  let max = 0;
  for (let i = 0; i < heightMap.length; i++) {
    if (heightMap[i] > max) max = heightMap[i];
  }
  return terrainHeightToWorld(max);
}

/** Trace the sun ray through the repeating terrain, including adjacent tiles. */
function createTerrainShadowSampler(
  lightDir: Vector3,
  squareSize: number,
  getHeight: (col: number, row: number) => number,
  ceiling: number,
) {
  // Columns map to world +Z and rows to +X. Step half a terrain square.
  const horizontalLen = Math.hypot(lightDir.z, lightDir.x);
  if (horizontalLen < 0.0001 * squareSize) return () => 1;
  const stepScale = 0.5 / horizontalLen;
  const dCol = lightDir.z * stepScale;
  const dRow = lightDir.x * stepScale;
  const dHeight = lightDir.y * stepScale * squareSize;
  // The height ceiling ends most rays quickly. Bound the work for a nearly
  // horizontal sun too, allowing a full block on a diagonal before stopping.
  const maxSteps = TERRAIN_SIZE * 3;
  return (col: number, row: number, surfaceHeight: number): number => {
    let height = surfaceHeight + 0.1;
    for (let i = 0; i < maxSteps; i++) {
      height += dHeight;
      if (height > ceiling) break;
      col += dCol;
      row += dRow;
      if (height < getHeight(col, row)) return 0;
    }
    return 1;
  };
}
export interface TerrainLightmapBake {
  /** Lit immediately; shadows fill in as `step` is called. */
  texture: DataTexture;
  /** Refine for up to `budgetMs`. Returns true once the bake is complete. */
  step(budgetMs: number): boolean;
}

/** Prepare the terrain and sun inputs shared by bakes as buildings stream in.
 * Normals use central differences of bilinear heights to avoid grid banding.
 * Sun direction points from the sun toward the scene. */
export function prepareTerrainLightmap(
  heightMap: Uint16Array,
  sunDirection: Vector3,
  squareSize: number,
) {
  const ceiling = maxWorldHeight(heightMap);
  // TerrainBlock::getHeight wraps both axes. Use the same periodic surface
  // for the bake, including gradients and shadow rays across tile edges.
  const getInterpolatedHeight = (col: number, row: number): number => {
    const c = Math.floor(col);
    const r = Math.floor(row);
    const col0 = c & HEIGHT_MASK;
    const col1 = (c + 1) & HEIGHT_MASK;
    const row0 = (r & HEIGHT_MASK) * TERRAIN_SIZE;
    const row1 = ((r + 1) & HEIGHT_MASK) * TERRAIN_SIZE;
    const fx = col - c;
    const fy = row - r;
    const h00 = heightMap[row0 + col0];
    const h10 = heightMap[row0 + col1];
    const h01 = heightMap[row1 + col0];
    const h11 = heightMap[row1 + col1];
    // Bilinear interpolation
    const h0 = h00 * (1 - fx) + h10 * fx;
    const h1 = h01 * (1 - fx) + h11 * fx;
    return terrainHeightToWorld(h0 * (1 - fy) + h1 * fy);
  };
  // Light direction (negate sun direction since it points FROM sun)
  const lightDir = new Vector3(
    -sunDirection.x,
    -sunDirection.y,
    -sunDirection.z,
  ).normalize();
  const sampleTerrainShadow = createTerrainShadowSampler(
    lightDir,
    squareSize,
    getInterpolatedHeight,
    ceiling,
  );
  const texels = LIGHTMAP_SIZE * LIGHTMAP_SIZE;
  // Lightmap texel centers use dyadic offsets on a fixed-point heightfield.
  // Their bilinear heights are exact in Float32 at the 2x sample rate.
  const surfaceHeights = new Float32Array(texels);
  for (let row = 0; row < LIGHTMAP_SIZE; row++) {
    for (let col = 0; col < LIGHTMAP_SIZE; col++) {
      surfaceHeights[row * LIGHTMAP_SIZE + col] = getInterpolatedHeight(
        texelCenter(col),
        texelCenter(row),
      );
    }
  }
  // Reuse the interpolated heights for central differences half a square away.
  const unshadowed = new Uint8Array(texels);
  const gradientStep = LIGHTMAP_TEXELS_PER_SQUARE / 2;
  for (let row = 0; row < LIGHTMAP_SIZE; row++) {
    const index = row * LIGHTMAP_SIZE;
    const up = ((row - gradientStep) & LIGHTMAP_MASK) * LIGHTMAP_SIZE;
    const down = ((row + gradientStep) & LIGHTMAP_MASK) * LIGHTMAP_SIZE;
    for (let col = 0; col < LIGHTMAP_SIZE; col++) {
      const left = (col - gradientStep) & LIGHTMAP_MASK;
      const right = (col + gradientStep) & LIGHTMAP_MASK;
      // Terrain rows map to world X, columns to world Z.
      const nx = -(surfaceHeights[down + col] - surfaceHeights[up + col]);
      const nz = -(
        surfaceHeights[index + right] - surfaceHeights[index + left]
      );
      const len = Math.sqrt(nx * nx + squareSize * squareSize + nz * nz);
      unshadowed[index + col] =
        255 *
        Math.max(
          0,
          (nx / len) * lightDir.x +
            (squareSize / len) * lightDir.y +
            (nz / len) * lightDir.z,
        );
    }
  }
  return {
    squareSize,
    surfaceHeights,
    unshadowed,
    getInterpolatedHeight,
    sampleTerrainShadow,
    // Cache completed center rays even if an interior invalidates an in-progress bake.
    terrainVisibility: new Int8Array(texels),
  };
}

function texelCenter(index: number): number {
  return (index + 0.5) / LIGHTMAP_TEXELS_PER_SQUARE;
}

/** Start with direct sunlight and progressively refine terrain and building shadows. */
export function bakeTerrainLightmap(
  source: ReturnType<typeof prepareTerrainLightmap>,
  origin: { x: number; z: number },
  occludedByInterior?: ((x: number, y: number, z: number) => boolean) | null,
): TerrainLightmapBake {
  const started = performance.now();
  const {
    squareSize,
    surfaceHeights,
    unshadowed,
    getInterpolatedHeight,
    sampleTerrainShadow,
    terrainVisibility,
  } = source;
  const lightmapData = unshadowed.slice();

  const texture = new DataTexture(
    lightmapData,
    LIGHTMAP_SIZE,
    LIGHTMAP_SIZE,
    RedFormat,
    UnsignedByteType,
  );
  texture.colorSpace = NoColorSpace;
  // No mipmaps: minFilter is LinearFilter, so they would never be sampled,
  // and the refinement pass re-uploads this texture every frame while it
  // runs — regenerating an unused chain each time.
  texture.generateMipmaps = false;
  // Filter the last texel together with the first at either tile boundary.
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearFilter;
  texture.needsUpdate = true;

  function sampleInteriorShadow(
    col: number,
    row: number,
    surfaceHeight: number,
  ): number {
    if (!occludedByInterior) return 1;
    // Columns index world +Z and rows index world +X.
    const worldX = origin.x + row * squareSize;
    const worldZ = origin.z + col * squareSize;
    return occludedByInterior(worldX, surfaceHeight, worldZ) ? 0 : 1;
  }

  // Pass two, time-sliced so a big map never stalls the frame. Phase one
  // takes a single visibility sample per texel; phase two goes back over
  // the texels that straddle a shadow edge and supersamples just those, so
  // edges are averaged rather than stair-stepped. That is the engine's own
  // arrangement: it supersamples the sweep (terrainGenerateLevel) and
  // splits a lexel at an edge ($pref::sceneLighting::terrainAllowLexelSplits).
  // Both phases are geometric visibility tests, so neither can produce the
  // acne or the bias-driven separation a shadow map does.
  const lit = new Uint8Array(LIGHTMAP_SIZE * LIGHTMAP_SIZE);
  /** Subsamples per axis for a texel on a shadow edge. */
  const EDGE_SAMPLES = 4;

  function samplePhaseRow(lRow: number): void {
    const row = texelCenter(lRow);
    for (let lCol = 0; lCol < LIGHTMAP_SIZE; lCol++) {
      const index = lRow * LIGHTMAP_SIZE + lCol;
      if (unshadowed[index] === 0) continue; // faces away from the sun
      const col = texelCenter(lCol);
      const height = surfaceHeights[index];
      let terrain = terrainVisibility[index];
      if (terrain === 0) {
        terrain = sampleTerrainShadow(col, row, height) ? 1 : -1;
        terrainVisibility[index] = terrain;
      }
      const shadow = terrain > 0 ? sampleInteriorShadow(col, row, height) : 0;
      lit[index] = shadow;
      if (shadow === 0) lightmapData[index] = 0;
    }
  }

  /** True when a neighbour disagrees, i.e. the texel is on a shadow edge. */
  function onEdge(lCol: number, lRow: number): boolean {
    const index = lRow * LIGHTMAP_SIZE + lCol;
    const here = lit[index];
    for (let dRow = -1; dRow <= 1; dRow++) {
      const row = ((lRow + dRow) & LIGHTMAP_MASK) * LIGHTMAP_SIZE;
      for (let dCol = -1; dCol <= 1; dCol++) {
        const other = row + ((lCol + dCol) & LIGHTMAP_MASK);
        if (unshadowed[other] !== 0 && lit[other] !== here) return true;
      }
    }
    return false;
  }

  function edgePhaseRow(lRow: number): void {
    for (let lCol = 0; lCol < LIGHTMAP_SIZE; lCol++) {
      const index = lRow * LIGHTMAP_SIZE + lCol;
      if (unshadowed[index] === 0) continue;
      if (!onEdge(lCol, lRow)) continue;
      let visible = 0;
      for (let sRow = 0; sRow < EDGE_SAMPLES; sRow++) {
        for (let sCol = 0; sCol < EDGE_SAMPLES; sCol++) {
          const col =
            (lCol + (sCol + 0.5) / EDGE_SAMPLES) / LIGHTMAP_TEXELS_PER_SQUARE;
          const row =
            (lRow + (sRow + 0.5) / EDGE_SAMPLES) / LIGHTMAP_TEXELS_PER_SQUARE;
          const height = getInterpolatedHeight(col, row);
          if (sampleTerrainShadow(col, row, height))
            visible += sampleInteriorShadow(col, row, height);
        }
      }
      lightmapData[index] =
        (unshadowed[index] * visible) / (EDGE_SAMPLES * EDGE_SAMPLES);
    }
  }

  let phase: 0 | 1 | 2 = 0;
  let nextRow = 0;

  function step(budgetMs: number): boolean {
    if (phase === 2) return true;
    const deadline = performance.now() + budgetMs;
    do {
      if (phase === 0) samplePhaseRow(nextRow);
      else edgePhaseRow(nextRow);
      nextRow++;
      if (nextRow === LIGHTMAP_SIZE) {
        nextRow = 0;
        phase = phase === 0 ? 1 : 2;
      }
    } while (phase !== 2 && performance.now() < deadline);
    texture.needsUpdate = true;
    if (phase !== 2) return false;
    log.debug(
      "baked %dx%d in %d ms (%s)",
      LIGHTMAP_SIZE,
      LIGHTMAP_SIZE,
      Math.round(performance.now() - started),
      occludedByInterior ? "with buildings" : "terrain only",
    );
    return true;
  }

  return { texture, step };
}
