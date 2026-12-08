import {
  Box3,
  DynamicDrawUsage,
  Frustum,
  InstancedBufferAttribute,
  InstancedMesh,
  MathUtils,
  Matrix4,
  Vector3,
  type Camera,
  type Group,
  type PerspectiveCamera,
} from "three";
import { collisionState } from "../collision/collisionContext";
import { terrainHeightAt, terrainHoleAt } from "../collision/terrainCollision";
import {
  isWaterType,
  waterLevelAt,
  waterSurfaceBodyAt,
  type WaterInfo,
} from "../collision/waterLevel";
import { isModernRendering } from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import { timelineRandom } from "../stream/timelineRandom";
import { terrainHeightToWorld, type TerrainFile } from "../terrain";
import { FramePriority } from "../engine/framePriority";
import type { GameEngine } from "../engine/gameEngine";
import {
  grassBands,
  grassBladeGeometry,
  grassMaterial,
  type GrassBand,
} from "./terrainGrassBlades";
import { rootShelter, treeFeet } from "./treeFootprints";
import { groundLitterGeometry, acquirePebbleGeometry } from "./terrainLitter";
import { bankDetailReach, terrainBankGeometry } from "./terrainBank";
import {
  createFoliageGround,
  type FoliageGround,
  type FoliageSources,
} from "../engine/foliageGround";

type GrassEngine = Pick<GameEngine, "scheduler" | "invalidate">;

interface CellInstances {
  matrices: Float32Array;
  colors: Float32Array;
}

interface GrassCell {
  bounds: Box3;
  cx: number;
  cz: number;
  growth?: CellInstances;
  visible: boolean;
  close: boolean;
}

const bankReach = 14;

/** Sample actual exposed water once per broadleaf cell. A mission's fluid
 * rectangle can extend far under dry hills. Use a world-aligned grid so
 * neighboring cells agree across edges and repeated terrain tiles. */
function nearbyWater(cx: number, cz: number, size: number) {
  const water: Vector3[] = [];
  if (!collisionState().water.size) return water;
  const step = 2;
  const x0 = Math.floor((cx * size - bankReach) / step) * step;
  const z0 = Math.floor((cz * size - bankReach) / step) * step;
  for (let z = z0; z <= (cz + 1) * size + bankReach; z += step)
    for (let x = x0; x <= (cx + 1) * size + bankReach; x += step) {
      const body = waterSurfaceBodyAt(z, x);
      if (!body || !isWaterType(body.liquidType)) continue;
      const height = terrainHeightAt(z, x);
      if (height !== null && height < body.surfaceZ)
        water.push(new Vector3(x, body.surfaceZ, z));
    }
  return water;
}

function bankMoisture(x: number, height: number, z: number, water: Vector3[]) {
  let nearest = 1;
  for (const p of water) {
    const dx = (x - p.x) / bankReach,
      dz = (z - p.z) / bankReach;
    const dy = (height - p.y) / 4;
    nearest = Math.min(nearest, dx * dx + dz * dz + dy * dy);
  }
  return 1 - MathUtils.smoothstep(Math.sqrt(nearest), 0.17, 1);
}

function growCell(
  engine: GrassEngine,
  cx: number,
  cz: number,
  band: GrassBand,
  ground: FoliageGround,
  bounds: Box3,
  { matrices, colors }: CellInstances,
): CellInstances {
  const random = timelineRandom(cx, cz, band.seed);
  const slope = { x: 0, y: 0 };
  const normal = new Vector3(),
    tangent = new Vector3(),
    across = new Vector3(),
    transform = new Matrix4();
  bounds.makeEmpty();
  const { terrainDetailStrength, terrainCrackStrength } =
    settingsStore.getState();
  const grass = band.habitat === "grass";
  const broadleaf = band.kind === "broadleaf";
  const bank = band.kind === "bank";
  const colorSize = bank ? 4 : 3;
  let water: Vector3[] | undefined;
  const feet = grass
    ? [...(treeFeet(engine)?.feet ?? [])].filter(
        ({ center, radius }) =>
          center.x + radius + 2.6 >= cx * band.cellSize &&
          center.x - radius - 2.6 <= (cx + 1) * band.cellSize &&
          center.z + radius + 2.6 >= cz * band.cellSize &&
          center.z - radius - 2.6 <= (cz + 1) * band.cellSize,
      )
    : [];
  const growthDirection = new Vector3();
  let count = 0;
  for (let iz = 0; iz < band.grid; iz++) {
    for (let ix = 0; ix < band.grid; ix++) {
      const x = (cx + (ix + random()) / band.grid) * band.cellSize;
      const z = (cz + (iz + random()) / band.grid) * band.cellSize;
      // Consume the same seeds even if a water body or hole excludes the root.
      const density = random(),
        jitter = random(),
        rotation = random(),
        tint = random();
      // Test the support triangle first on banks. Most of the map is level
      // enough to skip the albedo and relief lookups for this band entirely.
      const bankHeight = bank ? terrainHeightAt(z, x, slope) : null;
      let bankCoverage = 1;
      if (bank) {
        if (bankHeight === null) continue;
        const up = 1 / Math.sqrt(1 + slope.x * slope.x + slope.y * slope.y);
        // Fade in between 30 and 50 degrees. A projected grid has fewer
        // samples per square metre of inclined face, especially on cliffs.
        bankCoverage =
          MathUtils.smoothstep(1 - up, 0.134, 0.357) / Math.max(up, 0.36);
        if (density >= bankCoverage) continue;
      }
      const surface = ground.sample(
        x,
        z,
        terrainDetailStrength,
        terrainCrackStrength,
      );
      const shelter = rootShelter(feet, x, z);
      const weight =
        surface[band.habitat] +
        shelter * (0.35 + 0.3 * surface.bankGreen) * (1 - surface.mud);
      const patch =
        0.5 +
        0.25 * Math.sin(x * 0.39 + z * 0.21) +
        0.25 * Math.sin(z * 0.61 - x * 0.13);
      const coverage = broadleaf
        ? MathUtils.smoothstep(
            patch + 0.13 * Math.sin(x * 1.12 - z * 0.73),
            0.32,
            0.78,
          )
        : bank
          ? bankCoverage *
            (0.22 + 0.78 * MathUtils.smoothstep(patch, 0.22, 0.78))
          : 0.68 + 0.32 * patch;
      if (density >= weight * coverage || terrainHoleAt(z, x)) continue;
      const height = bankHeight ?? terrainHeightAt(z, x, slope);
      if (height === null || height <= (waterLevelAt(z, x) ?? -Infinity))
        continue;
      // Torque X runs along world Z. Seat the whole clump on its root triangle.
      const sx = slope.y,
        sz = slope.x;
      normal.set(-sx, 1, -sz).normalize();
      if (!bank && density > Math.max(0, (normal.y - 0.47) * 3.6)) continue;

      let scale =
        (grass ? 0.71 + 0.51 * jitter : 0.53 + 0.9 * jitter) *
        (0.82 + 0.3 * patch);
      if (broadleaf) {
        water ??= nearbyWater(cx, cz, band.cellSize);
        scale *= 1 + 0.65 * bankMoisture(x, height, z, water);
      }
      // On a bank roots run roughly down the fall line. On level soil their
      // orientation is unrestricted.
      let angle = rotation * 2 * Math.PI + patch;
      if (bank)
        angle = Math.atan2(normal.z, normal.x) + (rotation - 0.5) * 0.92;
      else if (band.kind === "roots" && normal.y < 0.96)
        angle =
          Math.atan2(normal.z, normal.x) +
          (rotation - 0.5) * 1.5 +
          (tint > 0.5 ? Math.PI : 0);
      tangent
        .set(
          Math.cos(angle),
          sx * Math.cos(angle) + sz * Math.sin(angle),
          Math.sin(angle),
        )
        .normalize();
      across.crossVectors(tangent, normal);
      // Loose pieces sit in the contact plane. Only growing blades lean
      // toward the filtered material normal.
      growthDirection.copy(normal);
      let thickness = 0.72 + 0.46 * tint;
      if (grass) {
        growthDirection.lerp(surface.normal, 0.36);
        growthDirection.x += (rotation - 0.5) * 0.15;
        growthDirection.z += (tint - 0.5) * 0.15;
        growthDirection.y += 0.12;
        growthDirection.normalize();
        // Pockets of tall weeds share the blade batch and terrain pigment.
        // Spatial variation avoids a uniformly trimmed ring around the trunk.
        const weeds =
          shelter * (0.3 + 0.91 * MathUtils.smoothstep(patch, 0.18, 0.77));
        thickness =
          (0.55 + 0.54 * surface.tall + 0.19 * weight) * (1 + 3.5 * weeds);
        scale *= 1 + 0.48 * weeds;
        // Keep the longest blades below shoulder height on rich ground.
        thickness = Math.min(thickness, 4.65 / scale);
      }
      transform.makeBasis(
        tangent.multiplyScalar(scale),
        growthDirection.multiplyScalar(scale * thickness),
        across.multiplyScalar(scale * (grass ? 1 : 0.78 + 0.43 * tint)),
      );
      transform.setPosition(x, height, z);
      transform.toArray(matrices, count * 16);
      bounds.expandByPoint(tangent.set(x, height, z));
      const { r, g, b } = surface.color;
      const value = grass ? 0.94 + 0.36 * tint : 0.87 + 0.44 * tint;
      const colorOffset = count * colorSize;
      if (grass || bank || band.kind === "stones" || band.kind === "mud") {
        colors[colorOffset] = value * r;
        colors[colorOffset + 1] = value * g;
        colors[colorOffset + 2] = value * b;
        if (bank) colors[colorOffset + 3] = surface.bankGreen;
      } else {
        // Keep the local value and pigment, with sage-to-olive foliage
        // and muted umber for the exposed wood.
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const pigment = 0.24;
        colors[colorOffset] =
          value *
          (pigment * r +
            (1 - pigment) * luma * (broadleaf ? 0.68 + 0.27 * tint : 1.07));
        colors[colorOffset + 1] =
          value *
          (pigment * g + (1 - pigment) * luma * (broadleaf ? 2.08 : 0.69));
        colors[colorOffset + 2] =
          value *
          (pigment * b +
            (1 - pigment) *
              luma *
              (broadleaf ? 0.65 + 0.29 * (1 - tint) : 0.45));
      }
      count++;
    }
  }
  return {
    matrices: matrices.slice(0, count * 16),
    colors: colors.slice(0, count * colorSize),
  };
}

function createGrassBand(
  engine: GrassEngine,
  root: Group,
  band: GrassBand,
  ground: FoliageGround,
  minH: number,
  maxH: number,
  modern: boolean,
) {
  const radius = Math.ceil(band.reach / band.cellSize);
  const bank = band.kind === "bank";
  const colorSize = bank ? 4 : 3;
  // A scaled, wind-bent tip can cross the cell boundary on a steep face.
  const padding = bank || band.habitat === "grass" ? 2.5 : 1.35;
  // Cells grow one at a time. Cache only the occupied part of each buffer.
  const scratch: CellInstances = {
    matrices: new Float32Array(band.grid ** 2 * 16),
    colors: new Float32Array(band.grid ** 2 * colorSize),
  };
  const capacity = ((2 * radius + 1) * band.grid) ** 2;
  const binding = grassMaterial(engine, band, modern);
  const stones =
    band.kind === "stones" ? acquirePebbleGeometry(engine) : undefined;
  const geometry = bank
    ? terrainBankGeometry()
    : {
        base:
          band.habitat === "grass"
            ? grassBladeGeometry(band.kind === "blades")
            : (stones?.geometry ?? groundLitterGeometry(band.kind)),
        fine: null,
      };
  const mesh = new InstancedMesh(geometry.base, binding.material, capacity);
  mesh.name = band.name;
  mesh.count = 0;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false; // Individual cell bounds are culled below.
  mesh.instanceMatrix.setUsage(DynamicDrawUsage);
  const colors = new InstancedBufferAttribute(
    new Float32Array(capacity * colorSize),
    colorSize,
  ).setUsage(DynamicDrawUsage);
  if (bank) mesh.geometry.setAttribute("bankGround", colors);
  else mesh.instanceColor = colors;
  root.add(mesh);
  const closeMesh =
    geometry.fine && new InstancedMesh(geometry.fine, binding.material, 0);
  if (closeMesh) {
    closeMesh.name = band.name + " detail";
    closeMesh.instanceMatrix = mesh.instanceMatrix;
    closeMesh.geometry.setAttribute("bankGround", colors);
    closeMesh.frustumCulled = false;
    closeMesh.receiveShadow = true;
    root.add(closeMesh);
  }
  let cells = new Map<string, GrassCell>();
  const paddedBounds = new Box3();
  function visibleRange(bounds: Box3, eye: Vector3, frustum: Frustum) {
    if (bounds.isEmpty()) return Infinity;
    // Distance fades use the root position. Only the frustum test needs to
    // include the leaves and branches extending beyond the root bounds.
    const range = bounds.distanceToPoint(eye);
    return range < band.reach &&
      frustum.intersectsBox(paddedBounds.copy(bounds).expandByScalar(padding))
      ? range
      : Infinity;
  }
  let lastX = NaN,
    lastZ = NaN;
  return {
    update(
      eye: Vector3,
      frustum: Frustum,
      visible: boolean,
      resetCells: boolean,
    ) {
      mesh.visible = visible;
      if (closeMesh) closeMesh.visible = visible;
      if (resetCells) {
        cells.clear();
        lastX = NaN;
      }
      if (!visible) return;
      const x = Math.floor(eye.x / band.cellSize),
        z = Math.floor(eye.z / band.cellSize);
      let changed = lastX !== x || lastZ !== z;
      if (changed) {
        const next = new Map<string, GrassCell>();
        for (let cx = x - radius; cx <= x + radius; cx++)
          for (let cz = z - radius; cz <= z + radius; cz++) {
            const key = cx + "," + cz;
            next.set(
              key,
              cells.get(key) ?? {
                cx,
                cz,
                visible: false,
                close: false,
                bounds: new Box3(
                  new Vector3(cx * band.cellSize, minH, cz * band.cellSize),
                  new Vector3(
                    (cx + 1) * band.cellSize,
                    maxH,
                    (cz + 1) * band.cellSize,
                  ),
                ),
              },
            );
          }
        cells = next;
        lastX = x;
        lastZ = z;
      }
      let closeCount = 0;
      for (const cell of cells.values()) {
        let range = visibleRange(cell.bounds, eye, frustum);
        if (range < band.reach && !cell.growth) {
          cell.growth = growCell(
            engine,
            cell.cx,
            cell.cz,
            band,
            ground,
            cell.bounds,
            scratch,
          );
          range = visibleRange(cell.bounds, eye, frustum);
        }
        const show = range < band.reach;
        const close = !!closeMesh && range < bankDetailReach;
        if (close && cell.growth)
          closeCount += cell.growth.matrices.length / 16;
        if (cell.visible !== show || cell.close !== close) {
          cell.visible = show;
          cell.close = close;
          changed = true;
        }
      }
      if (!changed) return;
      // Close cells occupy the prefix of the shared instance buffers. The
      // extra mulch, roots and fine blades draw only that prefix.
      let closeOffset = 0,
        count = closeCount;
      for (const cell of cells.values()) {
        if (!cell.visible || !cell.growth) continue;
        const offset = cell.close ? closeOffset : count;
        mesh.instanceMatrix.array.set(cell.growth.matrices, offset * 16);
        colors.array.set(cell.growth.colors, offset * colorSize);
        const n = cell.growth.matrices.length / 16;
        if (cell.close) closeOffset += n;
        else count += n;
      }
      mesh.count = count;
      if (closeMesh) closeMesh.count = closeCount;
      if (!count) return;
      for (const attr of [mesh.instanceMatrix, colors]) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, count * attr.itemSize);
        attr.needsUpdate = true;
      }
    },
    dispose() {
      cells.clear();
      if (closeMesh) {
        closeMesh.removeFromParent();
        closeMesh.dispose();
        closeMesh.geometry.dispose();
      }
      mesh.removeFromParent();
      mesh.dispose();
      if (stones) stones.release();
      else mesh.geometry.dispose();
      binding.dispose();
    },
  };
}

/** Camera-local, deterministic ground cover on the mission heightfield. */
export function installTerrainGrass(
  engine: GrassEngine,
  root: Group,
  terrain: TerrainFile,
  squareSize: number,
  modern = isModernRendering(settingsStore.getState()),
  sources?: FoliageSources,
  ground = createFoliageGround(terrain, squareSize, modern, sources),
) {
  const selected = grassBands.filter(({ habitat }) => {
    switch (habitat) {
      case "grass":
        return ground.hasGrass;
      case "stone":
        return ground.hasStones;
      case "mud":
        return ground.hasMud;
      case "bank":
        return ground.hasBanks && terrain.minHeight < terrain.maxHeight;
      default:
        return ground.hasLitter;
    }
  });
  if (!selected.length) return;
  const minH = terrainHeightToWorld(terrain.minHeight),
    maxH = terrainHeightToWorld(terrain.maxHeight);
  const bands = selected.map((b) =>
    createGrassBand(engine, root, b, ground, minH, maxH, modern),
  );
  let fine = -1,
    normalStrength = -1,
    cracks = -1;
  const frustum = new Frustum(),
    vp = new Matrix4(),
    eye = new Vector3();
  const sampledWater = new Map<string, WaterInfo>();
  const previousWorld = new Matrix4(),
    previousProjection = new Matrix4();
  let previousCamera: Camera | undefined;
  let previousSystem: Camera["coordinateSystem"] | undefined,
    previousReversed = false;
  let previousTerrain = collisionState().terrain;
  let previousFeet = -1;
  const stop = engine.scheduler.add(FramePriority.PostCamera, ({ camera }) => {
    const { water, terrain: support } = collisionState();
    let waterChanged = sampledWater.size !== water.size;
    for (const [id, body] of water)
      if (sampledWater.get(id) !== body) waterChanged = true;
    if (waterChanged) {
      sampledWater.clear();
      for (const [id, body] of water) sampledWater.set(id, body);
    }
    const settings = settingsStore.getState();
    const sourceChanged =
      ground.sync() ||
      (sources?.surfaces != null &&
        (normalStrength !== settings.terrainNormalStrength ||
          fine !== settings.terrainDetailStrength ||
          cracks !== settings.terrainCrackStrength));
    normalStrength = settings.terrainNormalStrength;
    fine = settings.terrainDetailStrength;
    cracks = settings.terrainCrackStrength;
    const resetCells =
      waterChanged || sourceChanged || previousTerrain !== support;
    previousTerrain = support;
    const footRevision = treeFeet(engine)?.revision ?? 0;
    const treesChanged = previousFeet !== footRevision;
    previousFeet = footRevision;
    camera.updateWorldMatrix(true, false);
    if (
      !resetCells &&
      !treesChanged &&
      previousCamera === camera &&
      previousSystem === camera.coordinateSystem &&
      previousReversed === camera.reversedDepth &&
      previousWorld.equals(camera.matrixWorld) &&
      previousProjection.equals(camera.projectionMatrix)
    )
      return;
    previousCamera = camera;
    previousSystem = camera.coordinateSystem;
    previousReversed = camera.reversedDepth;
    previousWorld.copy(camera.matrixWorld);
    previousProjection.copy(camera.projectionMatrix);
    eye.setFromMatrixPosition(camera.matrixWorld);
    frustum.setFromProjectionMatrix(
      vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    bands.forEach((layer, i) => {
      const reach = selected[i].reach;
      layer.update(
        eye,
        frustum,
        support !== null &&
          !!(camera as PerspectiveCamera).isPerspectiveCamera &&
          eye.y >= minH - reach &&
          eye.y <= maxH + reach,
        resetCells || (treesChanged && selected[i].habitat === "grass"),
      );
    });
  });
  engine.invalidate();
  return () => {
    stop();
    for (const band of bands) band.dispose();
    engine.invalidate();
  };
}
