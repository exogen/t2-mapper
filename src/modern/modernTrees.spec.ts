import { readFile } from "node:fs/promises";
import {
  CubeTexture,
  DataUtils,
  Scene,
  type WebGLRenderer,
  Color,
  DoubleSide,
  PerspectiveCamera,
  Box3,
  type BufferGeometry,
  InstancedBufferGeometry,
  Ray,
  Vector2,
  Vector3,
  Mesh,
  MeshPhysicalMaterial,
  MeshLambertMaterial,
  MeshStandardMaterial,
  ShaderLib,
  Texture,
  NoColorSpace,
} from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneAssets } from "../assets/sceneAssets";
import { loadBitmapTextureInstance } from "../assets/bitmapTextures";
import { loadHtmlTexture } from "../assets/htmlTextures";
import { dtsVector } from "../dts/dtsGeometry";
import { buildDTS } from "../dts/dtsBuilder";
import { getShapeCollisionMeshes } from "../dts/dtsCollision";
import { batchDTSRigidMeshes } from "../dts/dtsRigidBatch";
import { observeVisibleDTSMeshes } from "../dts/dtsScene";
import { shapeToUrl } from "../loaders";
import { assetCompanionPath } from "../resourcePaths";
import type { ShaderSource } from "../shaderUtils";
import { publishOutdoorSky } from "./outdoorSky";
import { FrameScheduler } from "../engine/frameScheduler";
import { DTSMesh, isDTSMesh, type DTSShape } from "../dts/dtsModel";
import { settingsStore } from "../state/settingsStore";
import type { GameEngine } from "../engine/gameEngine";
import { bindStaticMaterials } from "../engine/staticMaterials";
import { collectShadowMeshes } from "../engine/shadowPoolRuntime";
import { createTreeSurfaceMaps, injectLeafSurface } from "./treeSurfaces";
import { trunkCleft, trunkClimbers } from "./treeBark";
import { registerTreeGround } from "./treeGround";
import { rootShelter, treeFeet } from "./treeFootprints";
import {
  terrainGroundSamplers,
  type FoliageGround,
} from "../engine/foliageGround";
import {
  terrainHeightAt,
  setTerrainCollisionData,
} from "../collision/terrainCollision";
import { collisionState } from "../collision/collisionContext";
import { getGeometryBVH } from "../collision/worldCollision";
import { FramePriority } from "../engine/framePriority";
import { treeNodeTransform } from "./treeGeometry";
import { treeMeshKey } from "./treeMeshKey";
import { loadCompanionShape } from "./companionShape";
import { ivyVertexPosition } from "./treeIvy";
import { createShapeInstance } from "../engine/shapeInstance";

vi.hoisted(() => vi.stubEnv("GAME_ASSETS_BASE_URL", "/base/"));
vi.mock("../assets/bitmapTextures", async (original) => ({
  ...(await original<typeof import("../assets/bitmapTextures")>()),
  loadBitmapTextureInstance: vi.fn(() => new Texture()),
}));
vi.mock("../assets/htmlTextures", () => ({
  loadHtmlTexture: vi.fn(async () => new Texture()),
}));
const texturePackage = vi.hoisted(() => ({ path: "/base/@vl2/skins.vl2" }));
vi.mock("../loaders", async (original) => ({
  ...(await original<typeof import("../loaders")>()),
  shapeToUrl: (name: string) => "/base/@vl2/shapes.vl2/shapes/" + name,
  textureToUrl: (name: string) =>
    texturePackage.path + "/textures/" + name + ".png",
}));

async function fetchBakedMesh(input: RequestInfo | URL, init?: RequestInit) {
  const url = String(input);
  if (
    !url.startsWith("/base/@vl2/") ||
    !(url.endsWith(".glb") || url.endsWith(".render.json"))
  )
    throw new Error(`Unexpected request ${url}`);
  const data = await readFile(`docs${url}`, {
    signal: init?.signal ?? undefined,
  });
  return new Response(new Uint8Array(data));
}

beforeEach(() => vi.stubGlobal("fetch", vi.fn(fetchBakedMesh)));
afterEach(() => vi.unstubAllGlobals());

function loadTestTree(assets: SceneAssets, name: string) {
  return loadCompanionShape(
    assets,
    assetCompanionPath(shapeToUrl(name + ".dts"), ".glb"),
  ).then((asset) => asset.tree!);
}

// Inspect the actual indexed wood in one detail level. A tube is attached
// when its first ring penetrates wood already connected to the trunk.
function checkBranchJoins(scene: DTSShape, generated: Mesh[], lod: number) {
  const sections: {
    box: Box3;
    vertices: Vector3[];
    indices: number[];
    root: Vector3;
    trunk: boolean;
    label: string;
  }[] = [];
  for (const mesh of generated) {
    const parent = mesh.parent;
    if (
      !parent ||
      !isDTSMesh(parent) ||
      !parent.binding?.detailIndices.includes(lod) ||
      !["Rooted Oldwood", "Oldwood forks"].includes(mesh.name)
    )
      continue;
    const obj = scene.data.objects[parent.binding.objectIndex];
    const node = scene.getNode(obj.nodeIndex)!;
    node.updateWorldMatrix(true, false);
    const positions = mesh.geometry.getAttribute("position");
    const vertices = Array.from({ length: positions.count }, (_, i) =>
      new Vector3()
        .fromBufferAttribute(positions, i)
        .applyMatrix4(node.matrixWorld),
    );
    const indices = mesh.geometry.index!.array;
    let first = 0,
      max = -1,
      start = 0;
    for (let i = 0; i <= indices.length; i += 3) {
      if (
        i === indices.length ||
        (i && Math.min(indices[i], indices[i + 1], indices[i + 2]) > max)
      ) {
        const trunk = scene.data.names[obj.nameIndex] === "Trunk";
        // The native major limbs graft to the central stem.
        if (!trunk || start === 0) {
          const section = vertices.slice(first, max + 1);
          const seam = section.findIndex(
            (p, j) => j > 0 && p.distanceToSquared(section[0]) < 1e-10,
          );
          // Five-sided fork tubes may share the first and last seam vertex.
          const sides = mesh.name === "Oldwood forks" ? 5 : seam;
          const rim = section.slice(0, sides);
          expect(sides).toBeGreaterThan(2);
          expect(rim).toHaveLength(sides);
          expect(
            rim.every((p, i) =>
              rim.slice(0, i).every((q) => p.distanceToSquared(q) >= 1e-10),
            ),
          ).toBe(true);
          const root = rim
            .reduce((sum, p) => sum.add(p), new Vector3())
            .divideScalar(sides);
          sections.push({
            box: new Box3().setFromPoints(section),
            vertices,
            indices: Array.from(indices.subarray(start, i)),
            root,
            trunk,
            label: mesh.name + " " + first,
          });
        }
        first = max + 1;
        start = i;
      }
      if (i < indices.length)
        max = Math.max(max, indices[i], indices[i + 1], indices[i + 2]);
    }
  }
  const joined = sections.filter((s) => s.trunk);
  expect(joined).toHaveLength(1);
  const pending = new Set(sections.filter((s) => !s.trunk));
  const ray = new Ray(new Vector3(), new Vector3(0.31, 0.71, 0.63).normalize()),
    hit = new Vector3();
  const inside = (p: Vector3, parent: (typeof sections)[number]) => {
    if (!parent.box.containsPoint(p)) return false;
    ray.origin.copy(p);
    let intersections = 0;
    for (let i = 0; i < parent.indices.length; i += 3) {
      const ids = parent.indices;
      if (
        ray.intersectTriangle(
          parent.vertices[ids[i]],
          parent.vertices[ids[i + 1]],
          parent.vertices[ids[i + 2]],
          false,
          hit,
        )
      )
        intersections++;
    }
    return intersections % 2 === 1;
  };
  while (pending.size) {
    const count = pending.size;
    for (const shoot of pending)
      if (joined.some((parent) => inside(shoot.root, parent))) {
        joined.push(shoot);
        pending.delete(shoot);
      }
    if (pending.size === count) break;
  }
  expect([...pending].map((s) => s.label)).toEqual([]);
}

// The baked render positions can move up to 0.2 mm in model space.
const bakedPositionError = 0.0002;

function checkTrunkCleft(g: BufferGeometry, split: boolean, positionError = 0) {
  // Look along the physical cleft through the finished wood.
  const along = new Vector3(Math.cos(0.52), 0, Math.sin(0.52));
  const across = new Vector3(-along.z, 0, along.x);
  const ray = new Ray(new Vector3(), along),
    bvh = getGeometryBVH(g);
  const solid = (height: number, offset: number) => {
    ray.origin
      .set(0, height, 0)
      .addScaledVector(across, offset)
      .addScaledVector(along, -8);
    return !!bvh.raycastFirst(ray, DoubleSide);
  };
  const direction = new Vector2(across.x, across.z);
  const opening = (y: number) => {
    const { left, right } = trunkCoverage(trunkCuts(g, y), direction);
    const width = right - left;
    // Stay inside the bark outline, clear of a runner standing off its edge.
    return Array.from({ length: 101 }, (_, i) => 0.13 + i * 0.0076).filter(
      (f) => !solid(y, left + width * f),
    );
  };
  expect(opening(4.2)).toHaveLength(0);
  expect(opening(5.7)).toHaveLength(0);
  const rows = [0.1, 1.9, 2.35, 2.65, 3.1, 3.35].map(opening);
  for (const row of rows) expect(row.length > 0).toBe(split);
  if (!split) return;
  // Daylight runs to ground under the smaller outboard foot. The foot
  // leans inward and grows into the heavier stem above the opening.
  const centers = rows.map((r) => (r[0] + r.at(-1)!) / 2);
  expect(centers[0]).toBeGreaterThan(0.66);
  expect(centers[0] - centers.at(-1)!).toBeGreaterThan(0.035);
  expect(rows[1].length).toBeGreaterThan(rows.at(-1)!.length);
  // Across the two differently sized stems, no broad patch should receive
  // only a sliver of the bark painting. Measure actual surface units per tile.
  const p = g.getAttribute("position"),
    uv = g.getAttribute("uv");
  const idx = g.index!.array;
  const group = g.groups[0];
  const density: number[] = [];
  for (let i = group.start; i < group.start + group.count; i += 3)
    for (let j = 0; j < 3; j++) {
      const a = idx[i + j],
        b = idx[i + ((j + 1) % 3)];
      if (
        Math.abs(p.getY(a) - 3.38) > 1e-5 + positionError ||
        Math.abs(p.getY(a) - p.getY(b)) > 2 * positionError
      )
        continue;
      density.push(
        Math.hypot(p.getX(a) - p.getX(b), p.getZ(a) - p.getZ(b)) /
          Math.abs(uv.getX(a) - uv.getX(b)),
      );
    }
  expect(density.length).toBeGreaterThan(0);
  expect(Math.max(...density) / Math.min(...density)).toBeLessThan(2.5);
}

// Check the actual rendered rings along a bending shoot. Their cross section
// should remain round even at a sideways reversal, with the grain following
// the centerline and the same texel scale along and around each shoot.
function checkClimberNetwork(
  g: BufferGeometry,
  vines: ReturnType<typeof trunkClimbers>,
  positionError = 0,
) {
  const position = g.getAttribute("position"),
    uv = g.getAttribute("uv");
  const group = g.groups[1];
  let base = g.index!.getX(group.start);
  const prior = new Map<string, number>();
  const key = (p: Vector3) => p.toArray().join(",");
  for (const { points, primary } of vines) {
    if (!primary) {
      const support = prior.get(key(points[0].p));
      expect(support).toBeDefined();
      expect(points[0].radius).toBeLessThan(support!);
    }
    const sides = primary ? 14 : 10;
    let travel = 0;
    for (let i = 0; i < points.length; i++) {
      const { p, radius } = points[i];
      prior.set(key(p), Math.max(prior.get(key(p)) ?? 0, radius));
      const ring = base + i * (sides + 1);
      if (i) {
        const length = p.distanceTo(points[i - 1].p);
        travel += length;
        const pitch = Math.max(0.12, Math.PI * (points[i - 1].radius + radius));
        expect(
          Math.abs(uv.getY(ring) - uv.getY(ring - sides - 1)) * pitch,
        ).toBeCloseTo(length, 4);
      }
      if (i === Math.floor(points.length / 2)) {
        const tangent = p
          .clone()
          .sub(points[i - 1].p)
          .normalize()
          .add(points[i + 1].p.clone().sub(p).normalize())
          .normalize();
        for (let side = 0; side < sides; side++) {
          const radial = new Vector3()
            .fromBufferAttribute(position, ring + side)
            .sub(p);
          expect(Math.abs(radial.length() / radius - 1)).toBeLessThan(0.04);
          expect(Math.abs(radial.dot(tangent))).toBeLessThan(
            0.001 * radial.length() + positionError,
          );
        }
      }
    }
    if (primary)
      expect(travel / points[0].p.distanceTo(points.at(-1)!.p)).toBeGreaterThan(
        1.08,
      );
    base += points.length * (sides + 1) + 2 * sides;
  }
  expect(vines.filter((v) => !v.primary).length).toBeGreaterThanOrEqual(3);
  expect(base).toBe(position.count);
}

// Measure the physical aspect of a square bark texel on the narrowing shaft.
// Compare circumferential and longitudinal edges of the same triangle.
function checkTrunkGrain(g: BufferGeometry, height: number) {
  const p = g.getAttribute("position"),
    uv = g.getAttribute("uv");
  const index = g.index!.array,
    aspects: number[] = [],
    upperTileWidths: number[] = [];
  const a = new Vector3(),
    b = new Vector3();
  for (let i = 0; i < g.groups[0].count; i += 3) {
    const y = p.getY(index[i]);
    if (y < height * 0.44 || y > height * 0.9) continue;
    let along = 0,
      across = 0;
    for (let k = 0; k < 3; k++) {
      const j = index[i + k],
        l = index[i + ((k + 1) % 3)];
      const du = Math.abs(uv.getX(j) - uv.getX(l)),
        dv = Math.abs(uv.getY(j) - uv.getY(l));
      const length = a
        .fromBufferAttribute(p, j)
        .distanceTo(b.fromBufferAttribute(p, l));
      if (dv === 0 && du > 0.001) across = length / du;
      if (dv > 0.02 && du < 0.2 * dv) along = length / dv;
    }
    if (across && along) aspects.push(along / across);
    if (across && y > height * 0.7) upperTileWidths.push(across);
  }
  aspects.sort((a, b) => a - b);
  expect(aspects.length).toBeGreaterThan(50);
  expect(aspects[Math.floor(aspects.length * 0.05)]).toBeGreaterThan(0.52);
  expect(aspects[Math.floor(aspects.length * 0.95)]).toBeLessThan(1.8);
  // A square texel can still be much too small. Up the main shaft, the
  // Oldwood tile should still cover a substantial piece of trunk.
  upperTileWidths.sort((a, b) => a - b);
  expect(
    upperTileWidths[Math.floor(upperTileWidths.length / 2)],
  ).toBeGreaterThan(1.6);
}

// Project the actual triangles at each eye height. A through-hole inside the
// silhouette counts as lost cover even if both outer edges line up perfectly.
function trunkCuts(g: BufferGeometry, height: number, count = g.index!.count) {
  const p = g.getAttribute("position"),
    index = g.index!.array;
  const segments: Vector2[][] = [];
  for (let i = 0; i < count; i += 3) {
    const points: Vector2[] = [];
    for (let j = 0; j < 3; j++) {
      const a = index[i + j],
        b = index[i + ((j + 1) % 3)];
      if (p.getY(a) > height === p.getY(b) > height) continue;
      const t = (height - p.getY(a)) / (p.getY(b) - p.getY(a));
      points.push(
        new Vector2(
          p.getX(a) + (p.getX(b) - p.getX(a)) * t,
          p.getZ(a) + (p.getZ(b) - p.getZ(a)) * t,
        ),
      );
    }
    if (points.length === 2) segments.push(points);
  }
  return segments;
}
function trunkCoverage(cuts: Vector2[][], direction: Vector2) {
  const intervals = cuts
    .map(([a, b]) => {
      const u = a.dot(direction),
        v = b.dot(direction);
      return [Math.min(u, v), Math.max(u, v)];
    })
    .sort((a, b) => a[0] - b[0]);
  const left = intervals[0][0];
  let right = left,
    gaps = 0;
  for (const [a, b] of intervals) {
    gaps += Math.max(0, a - right);
    right = Math.max(right, b);
  }
  return { left, right, gaps };
}
function checkTrunkSilhouette(
  stock: BufferGeometry,
  wood: BufferGeometry,
  height: number,
  edgeTolerance: number,
) {
  const [bark, vines] = wood.groups;
  expect(bark.materialIndex).toBe(0);
  expect(vines.materialIndex).toBe(1);
  expect(bark.count + vines.count).toBe(wood.index!.count);
  const positions = wood.getAttribute("position");
  const vineIndices = wood.index!.array.subarray(
    vines.start,
    vines.start + vines.count,
  );
  let top = -Infinity;
  for (const i of vineIndices) top = Math.max(top, positions.getY(i));
  expect(top).toBeGreaterThan(height * 0.5);
  let strongestVine = 0;
  let worstEdge = 0,
    worstFootOpening = 0,
    worstOpening = 0,
    meanCoverage = 0,
    samples = 0;
  for (let y = 0.07; y < 0.92 * height; y += 0.61) {
    const native = trunkCuts(stock, y),
      modern = trunkCuts(wood, y),
      core = trunkCuts(wood, y, bark.count);
    for (let step = 0; step < 32; step++) {
      const angle = (Math.PI * step) / 32;
      const direction = new Vector2(Math.cos(angle), Math.sin(angle));
      const a = trunkCoverage(native, direction),
        b = trunkCoverage(modern, direction);
      const width = a.right - a.left;
      if (y > height * 0.16 && y < height * 0.55) {
        const inner = trunkCoverage(core, direction);
        strongestVine = Math.max(
          strongestVine,
          (b.right - b.left - (inner.right - inner.left)) / width,
        );
      }
      worstEdge = Math.max(
        worstEdge,
        Math.abs(a.left - b.left) / width,
        Math.abs(a.right - b.right) / width,
      );
      const gap = (b.gaps - a.gaps) / width;
      if (y < 3.68) worstFootOpening = Math.max(worstFootOpening, gap);
      else worstOpening = Math.max(worstOpening, gap);
      meanCoverage +=
        (Math.min(a.right, b.right) - Math.max(a.left, b.left) - b.gaps) /
        width;
      samples++;
    }
  }
  // A round climber supplies at least a tenth of the outline from some mid-shaft views.
  expect(strongestVine).toBeGreaterThan(0.1);
  expect(worstEdge).toBeLessThan(edgeTolerance);
  expect(worstFootOpening).toBeLessThan(0.07);
  expect(worstOpening).toBeLessThan(0.05);
  expect(meanCoverage / samples).toBeGreaterThan(0.94);
}

it("shares decoded relief pixels while keeping anisotropy local to each sampler", async () => {
  const assets = new SceneAssets();
  const engine = {
    sceneAssets: assets,
    invalidate: vi.fn(),
  } as unknown as GameEngine;
  const decoded = new Texture();
  vi.mocked(loadHtmlTexture)
    .mockResolvedValueOnce(decoded)
    .mockResolvedValueOnce(decoded);
  const roles = new Map([["skins/branch4", "crown"]] as const);
  const low = createTreeSurfaceMaps(engine, 1, roles),
    high = createTreeSurfaceMaps(engine, 8, roles);
  const a = new MeshStandardMaterial(),
    b = new MeshStandardMaterial();
  try {
    low.add("skins/branch4", a);
    high.add("skins/branch4", b);
    await vi.waitFor(() => expect(b.normalMap).toBeInstanceOf(Texture));
    expect(a.normalMap!.source).toBe(b.normalMap!.source);
    expect(a.normalMap!.anisotropy).toBe(1);
    expect(b.normalMap!.anisotropy).toBe(8);
  } finally {
    low.dispose();
    high.dispose();
    assets.dispose();
    a.dispose();
    b.dispose();
    decoded.dispose();
  }
});

it("does not interpret an ordinary foliage normal as packed leaf relief", () => {
  const packed = { ...ShaderLib.physical, uniforms: {} };
  const generic = { ...ShaderLib.physical, uniforms: {} };
  injectLeafSurface(packed, true);
  injectLeafSurface(generic, true, undefined, false);
  expect(packed.fragmentShader).toContain("leafRelief.a");
  expect(generic.fragmentShader).not.toContain("leafRelief");
  expect(generic.fragmentShader).toContain("#include <normal_fragment_maps>");
});

function checkPlantBase(mesh: BufferGeometry, up: Vector3, fan: boolean) {
  const { position, uv } = mesh.attributes;
  const point = (i: number) => new Vector3().fromBufferAttribute(position, i);
  const stalks: Vector3[] = [],
    roots: Vector3[] = [],
    junctions: Vector3[] = [];
  const outer = new Set<number>();
  for (let i = 0; i < uv.count; i++) {
    const v = uv.getY(i);
    if (v >= 2) stalks.push(point(i));
    if (v === 1) outer.add(i);
    if (Math.abs(uv.getX(i) - 0.5) > 1e-6) continue;
    if (v === 1) roots.push(point(i));
    if (Math.abs(v - 0.885) < 1e-6) junctions.push(point(i));
  }
  expect(roots).toHaveLength(fan ? 16 : 8);
  expect(junctions).toHaveLength(roots.length);
  const nearestStalk = (p: Vector3) =>
    Math.min(...stalks.map((s) => s.distanceTo(p)));
  for (const root of roots) {
    expect(root.dot(up)).toBeGreaterThan(0.07);
    expect(nearestStalk(root)).toBeLessThan(0.1);
  }
  // Every stalk continues into its own blade and the crown straddles the soil.
  for (const p of junctions) expect(nearestStalk(p)).toBeLessThan(0.025);
  expect(Math.min(...stalks.map((p) => p.dot(up)))).toBeLessThan(-0.07);
  if (fan) return;

  // The stock blades span one metre across U and two along V. A triangle
  // bridging separate leaves either reverses its winding or stretches its paint.
  // Follow the indexed strips out from their roots to isolate the mature blades.
  const index = mesh.index!.array;
  let lowestNormal = 1,
    maxStretch = 0;
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = index.subarray(i, i + 3);
    if (!outer.has(a) && !outer.has(b) && !outer.has(c)) continue;
    outer.add(a);
    outer.add(b);
    outer.add(c);
    const normal = point(b)
      .sub(point(a))
      .cross(point(c).sub(point(a)))
      .normalize();
    lowestNormal = Math.min(lowestNormal, normal.y);
    for (const [j, k] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const painted = Math.hypot(
        uv.getX(j) - uv.getX(k),
        2 * (uv.getY(j) - uv.getY(k)),
      );
      maxStretch = Math.max(
        maxStretch,
        point(j).distanceTo(point(k)) / painted,
      );
    }
  }
  expect(lowestNormal).toBeGreaterThan(0.55);
  expect(maxStretch).toBeLessThan(1.35);
  const tips = [...outer]
    .filter((i) => uv.getX(i) === 0.5 && uv.getY(i) === 0)
    .map(point);
  expect(tips).toHaveLength(8);
  for (const [i, tip] of tips.entries())
    for (const other of tips.slice(i + 1))
      expect(tip.distanceTo(other)).toBeGreaterThan(0.9);
}

it.each(["borg1", "borg5"])(
  "uses the two baked near %s details and restores native plant skins",
  async (name) => {
    const assets = new SceneAssets();
    const { data, parts } = await loadTestTree(assets, name);
    const model = buildDTS(data);
    const engine = {
      sceneAssets: assets,
      scheduler: new FrameScheduler(),
      invalidate: vi.fn(),
    } as unknown as GameEngine;
    const instance = createShapeInstance({ model, assets });
    const { scene } = instance;
    const saved = settingsStore.getState(),
      archive = texturePackage.path;
    settingsStore.setState({
      modernTrees: false,
      graphicsMode: "classic",
    });
    const stop = bindStaticMaterials(engine, scene, name + ".dts", 1, parts);
    try {
      vi.mocked(loadBitmapTextureInstance).mockClear();
      settingsStore.setState({ graphicsMode: "modern", modernTrees: true });
      await vi.waitFor(() => {
        let replaced = false;
        observeVisibleDTSMeshes(scene, (mesh) => {
          if (mesh instanceof DTSMesh && mesh.hasStaticGeometryOverride)
            replaced = true;
        })();
        expect(replaced).toBe(true);
      });
      scene.data.details.forEach((_, i) => scene.ensureDetail(i));
      const check = (supported: boolean) => {
        let count = 0;
        observeVisibleDTSMeshes(scene, (mesh, binding) => {
          if (!(mesh instanceof DTSMesh)) return;
          count++;
          const rebuilt = supported && Math.min(...binding.detailIndices) < 2;
          expect(mesh.hasStaticGeometryOverride).toBe(rebuilt);
          if (rebuilt) {
            const node = scene.data.objects[binding.objectIndex].nodeIndex;
            const up = new Vector3(0, 1, 0).transformDirection(
              treeNodeTransform(scene.data, node).invert(),
            );
            checkPlantBase(mesh.geometry, up, name === "borg5");
            const material = (mesh.material as MeshPhysicalMaterial[])[
              mesh.geometry.groups[0].materialIndex!
            ];
            expect(material.normalMap).toBeInstanceOf(Texture);
            expect(material.vertexColors).toBe(true);
            expect(material.side).toBe(DoubleSide);
          }
        })();
        expect(count).toBe(4);
      };
      await vi.waitFor(() => check(true));
      texturePackage.path = "/base/@vl2/yHDTextures2.0.vl2";
      assets.refreshTextures();
      check(false);
      texturePackage.path = "/base/@vl2/custom.vl2";
      assets.refreshTextures();
      check(false);
      settingsStore.setState({ modernTrees: false });
      check(false);
    } finally {
      stop();
      texturePackage.path = archive;
      settingsStore.setState(saved);
      instance.dispose();
      assets.dispose();
    }
  },
);

it.each(["borg16", "borg18", "borg19"])(
  "preserves %s's native hulls and builds reversible foliage on lazy LODs",
  async (name) => {
    const assets = new SceneAssets();
    const { data, parts, collision } = await loadTestTree(assets, name);
    const model = buildDTS(data);
    model.bakedCollision = collision;
    batchDTSRigidMeshes(model.scene);
    const engine = {
      sceneAssets: assets,
      scheduler: new FrameScheduler(),
      invalidate: vi.fn(),
    } as unknown as GameEngine;
    const instance = createShapeInstance({ model, assets });
    const { scene } = instance;
    const hulls = () => getShapeCollisionMeshes(scene, "TSStatic");
    const before = hulls();
    expect(before.length).toBeGreaterThan(0);
    const originals = new Map<Mesh, Mesh["material"]>();
    const nativeGeometry = new Map<Mesh, Mesh["geometry"]>();
    const remember = (mesh: Mesh) => {
      originals.set(mesh, mesh.material);
      nativeGeometry.set(mesh, mesh.geometry);
    };
    scene.traverse((node) => {
      if (node instanceof Mesh) remember(node);
    });
    const stopRemember = scene.onMeshAdded(remember);
    const { modernTrees, graphicsMode, modernLightning } =
      settingsStore.getState();
    settingsStore.setState({
      modernTrees: false,
      graphicsMode: "classic",
      modernLightning: true,
    });
    const sky = new CubeTexture();
    const releaseSky = publishOutdoorSky(engine, sky);
    const stop = bindStaticMaterials(engine, scene, name + ".dts", 1, parts)!;
    try {
      const nativeCanopy = () => {
        const projected: Mesh[] = [],
          flash: Mesh[] = [];
        collectShadowMeshes(scene, projected);
        collectShadowMeshes(scene, flash, true);
        return flash.filter((m) => !projected.includes(m));
      };
      expect(nativeCanopy()).toHaveLength(0);
      settingsStore.setState({ graphicsMode: "modern" });
      await vi.waitFor(() => {
        const canopy = nativeCanopy();
        expect(canopy.length).toBeGreaterThan(0);
        expect(
          canopy.every((m) => m.customDepthMaterial?.userData.lightningFoliage),
        ).toBe(true);
      });
      vi.mocked(loadHtmlTexture).mockClear();
      vi.mocked(loadBitmapTextureInstance).mockClear();
      settingsStore.setState({ graphicsMode: "modern", modernTrees: true });
      await vi.waitFor(() =>
        expect(scene.getObjectByName("Rooted Oldwood")).toBeDefined(),
      );
      const initialMeshes = originals.size;
      model.scene.data.details.forEach((_, i) => scene.ensureDetail(i));
      expect(originals.size).toBeGreaterThan(initialMeshes);
      let bark = 0,
        leaves = 0;
      for (const [mesh, original] of originals) {
        const native = Array.isArray(original) ? original : [original];
        const modern = Array.isArray(mesh.material)
          ? mesh.material
          : [mesh.material];
        expect(modern.length).toBe(native.length);
        modern.forEach((material, i) => {
          const stock = native[i] as MeshLambertMaterial;
          if (material === stock) return;
          const leaf = material.name === "Leaf canopy";
          expect(material).toBeInstanceOf(MeshStandardMaterial);
          const map = (material as MeshStandardMaterial).map;
          if (leaf) {
            leaves++;
            expect(map).toBeInstanceOf(Texture);
            expect(map).not.toBe(stock.map);
          } else {
            bark++;
            expect(map).toBe(stock.map);
          }
          expect(material.opacity).toBe(stock.opacity);
          expect(material.side).toBe(
            leaf && mesh.geometry.hasAttribute("leafDetail")
              ? DoubleSide
              : stock.side,
          );
          expect(material.transparent).toBe(leaf ? false : stock.transparent);
          expect(material.depthWrite).toBe(leaf ? true : stock.depthWrite);
          expect(material.alphaTest).toBe(leaf ? 0.44 : stock.alphaTest);
          if (leaf) expect(material.alphaToCoverage).toBe(true);
        });
      }
      expect(bark).toBeGreaterThan(0);
      expect(leaves).toBeGreaterThan(0);
      const generated: Mesh[] = [];
      const names = [
        "Rooted Oldwood",
        "Oldwood forks",
        "Terminal leaf clusters",
      ];
      scene.traverse((node) => {
        if (node instanceof Mesh && names.includes(node.name))
          generated.push(node);
      });
      expect(new Set(generated.map((m) => m.name))).toEqual(new Set(names));
      const trunk = generated.find(
        (m) =>
          m.name === "Rooted Oldwood" &&
          m.parent &&
          isDTSMesh(m.parent) &&
          m.parent.binding &&
          scene.data.names[
            scene.data.objects[m.parent.binding.objectIndex].nameIndex
          ] === "Trunk" &&
          m.parent.binding.detailIndices.includes(0),
      )!;
      const parent = trunk.parent;
      const nativeTrunk =
        parent && isDTSMesh(parent) ? parent.binding : undefined;
      if (!nativeTrunk || !parent || !isDTSMesh(parent))
        throw new Error("Missing DTS trunk");
      const vines = trunkClimbers(nativeTrunk.source);
      checkClimberNetwork(trunk.geometry, vines, bakedPositionError);
      const fibers = parent.getObjectByName(
        "Vine fibers",
      ) as Mesh<InstancedBufferGeometry>;
      expect(fibers.geometry).toBeInstanceOf(InstancedBufferGeometry);
      expect(fibers.geometry.instanceCount).toBeGreaterThan(0);
      expect(fibers.geometry.getAttribute("position").count).toBe(5);
      expect(fibers.geometry.getAttribute("uv").getX(0)).toBe(-1);
      expect(fibers.castShadow).toBe(false);
      expect(fibers.receiveShadow).toBe(true);
      expect(fibers.customDepthMaterial).toBeUndefined();
      for (const lightning of [false, true]) {
        const casters: Mesh[] = [];
        collectShadowMeshes(parent, casters, lightning);
        expect(casters).toContain(trunk);
        expect(casters).not.toContain(fibers);
      }
      checkTrunkCleft(trunk.geometry, name !== "borg16", bakedPositionError);
      const distantTrunk = parts.get(treeMeshKey("wood", 4, [nativeTrunk]))!;
      const distantVines = distantTrunk.groups[1];
      const distantVineIndices = distantTrunk.index!.array.subarray(
        distantVines.start,
        distantVines.start + distantVines.count,
      );
      expect(
        distantVineIndices.every(
          (i) => distantTrunk.attributes.uv.getX(i) >= 0,
        ),
      ).toBe(true);
      checkTrunkCleft(distantTrunk, name !== "borg16", bakedPositionError);
      const height = nativeTrunk.source.bounds.max[2];
      checkTrunkGrain(trunk.geometry, height);
      checkTrunkGrain(distantTrunk, height);
      checkTrunkSilhouette(parent.geometry, trunk.geometry, height, 0.08);
      checkTrunkSilhouette(parent.geometry, distantTrunk, height, 0.11);
      const verts = nativeTrunk.source.vertices;
      const rim = Array.from({ length: verts.length / 3 }, (_, i) =>
        dtsVector(verts, i * 3),
      )
        .filter((p) => Math.abs(p.y) < 0.001)
        .sort((a, b) => Math.atan2(a.z, a.x) - Math.atan2(b.z, b.x));
      const pos = trunk.geometry.getAttribute("position");
      expect(
        (trunk.material as MeshPhysicalMaterial[]).map((m) => m.name),
      ).toEqual(["Oldwood bark", "Climbing wood"]);
      const vine = (trunk.material as MeshPhysicalMaterial[])[1];
      expect(vine.normalMap).toBeInstanceOf(Texture);
      const requested = vi
        .mocked(loadBitmapTextureInstance)
        .mock.calls.map(([url]) => url);
      expect(requested).toContain("/base/textures/trees/oldwood-canopy.webp");
      expect(requested).toContain("/base/textures/trees/vine-skin.webp");
      expect(requested).toContain(
        "/base/textures/trees/oldwood-canopy-relief.webp",
      );
      expect(requested).toContain("/base/textures/trees/vine-normal.webp");
      for (let i = 0; i < pos.count; i++) {
        if (pos.getY(i) > 1) continue;
        for (let k = 0; k < rim.length; k++) {
          const a = rim[k],
            b = rim[(k + 1) % rim.length];
          expect(
            (b.x - a.x) * (pos.getZ(i) - a.z) -
              (b.z - a.z) * (pos.getX(i) - a.x),
          ).toBeGreaterThanOrEqual(-1e-5);
        }
      }
      scene.data.details.forEach((detail, lod) => {
        if (detail.size >= 0) checkBranchJoins(scene, generated, lod);
      });
      const nearest = generated.find(
        (m) =>
          m.name === "Terminal leaf clusters" &&
          m.parent &&
          isDTSMesh(m.parent) &&
          m.parent.binding?.detailIndices.includes(0),
      )!;
      const nativeForks = { borg16: 6, borg18: 10, borg19: 5 }[name]!;
      // Each painted terminal bud has independent blades sharing a petiole.
      // Check the actual attachments, size range, orientation, and bend weights.
      const points = nearest.geometry.getAttribute("position");
      const wind = nearest.geometry.getAttribute("bladeWind");
      const buds = new Map<
        string,
        { directions: Vector3[]; phases: Set<number> }
      >();
      let bud: ReturnType<typeof buds.get>;
      let root = new Vector3();
      for (let i = 0; i < points.count; i++) {
        if (wind.getY(i) === 0) {
          root = new Vector3().fromBufferAttribute(points, i);
          const key = root.toArray().join(",");
          bud = buds.get(key) ?? { directions: [], phases: new Set() };
          buds.set(key, bud);
          bud.phases.add(wind.getX(i));
        }
        // A new petiole (or end of the batch) follows the free blade tip.
        if (i + 1 < points.count && wind.getY(i + 1) !== 0) continue;
        const axis = new Vector3().fromBufferAttribute(points, i).sub(root);
        expect(axis.length()).toBeGreaterThan(0.26);
        expect(axis.length()).toBeLessThan(0.53);
        expect(wind.getY(i)).toBeGreaterThan(0.26);
        bud!.directions.push(axis.normalize());
      }
      expect(buds.size).toBe(nativeForks * 16);
      let dimensional = 0;
      for (const { directions, phases } of buds.values()) {
        expect(phases.size).toBe(4);
        const [a, b, c, d] = directions;
        const plane = new Vector3().crossVectors(a, b).normalize();
        if (Math.max(Math.abs(plane.dot(c)), Math.abs(plane.dot(d))) > 0.12)
          dimensional++;
      }
      expect(dimensional).toBeGreaterThan(buds.size * 0.85);
      for (const mesh of generated) {
        expect(mesh.customDepthMaterial).toBeDefined();
        expect(mesh.geometry.index!.count).toBeGreaterThan(0);
        const keys = ["position", "normal", "uv"];
        if (mesh.name === "Rooted Oldwood") keys.push("color");
        if (mesh.name === "Terminal leaf clusters")
          keys.push("bladeWind", "color");
        for (const key of keys) {
          const attr = mesh.geometry.getAttribute(key);
          expect(attr.count).toBe(mesh.geometry.getAttribute("position").count);
          expect(attr.array.every(Number.isFinite), mesh.name + " " + key).toBe(
            true,
          );
        }
        if (mesh.name === "Rooted Oldwood") {
          // Check decoded values from the render batch, not the stored bits.
          const normal = new Vector3().fromBufferAttribute(
            mesh.geometry.getAttribute("normal"),
            0,
          );
          expect(normal.length()).toBeCloseTo(1, 2);
          const color = new Vector3().fromBufferAttribute(
            mesh.geometry.getAttribute("color"),
            0,
          );
          expect(color.toArray().every((value) => value > 0 && value < 2)).toBe(
            true,
          );
        }
        if (mesh.name === "Terminal leaf clusters") {
          const mat = mesh.material as MeshPhysicalMaterial;
          expect(mat.alphaTest).toBeGreaterThan(0);
          expect(mat.transparent).toBe(false);
          expect(mat.depthWrite).toBe(true);
          expect(mat.alphaToCoverage).toBe(true);
          expect(mat.map).toBeInstanceOf(Texture);
        }
      }
      for (const [mesh, geometry] of nativeGeometry)
        if (!mesh.geometry.hasAttribute("leafDetail"))
          expect(mesh.geometry === geometry).toBe(true);
      const denseMeshes: Mesh[] = [];
      const nativeDrawMaterials = new Set<MeshLambertMaterial>();
      const stopNative = observeVisibleDTSMeshes(scene, (m, binding, slots) => {
        if (
          slots?.size === 1 &&
          Math.min(...binding.detailIndices) === 1 &&
          scene.data.materials[[...slots][0]].name
            .toLowerCase()
            .endsWith("oldwoodbranch")
        ) {
          const g = m.geometry;
          expect(g.groups).toHaveLength(1);
          expect(g.getAttribute("normal").count).toBe(
            g.getAttribute("position").count,
          );
          expect(
            g
              .getAttribute("leafDetail")
              .array.some((v, i) => i % 4 === 2 && v > 0),
          ).toBe(true);
        }
        if (
          slots?.size &&
          [...slots].some((i) =>
            /branch[45]$/i.test(scene.data.materials[i].name),
          )
        ) {
          // Near and middle crowns batch their two-sided sprays by painting.
          // The more distant LODs retain the native vertex and index buffers.
          const near = Math.min(...binding.detailIndices) < 2;
          if (near) {
            denseMeshes.push(m);
            const flex = m.geometry.getAttribute("leafDetail");
            expect(flex.count).toBe(m.geometry.getAttribute("position").count);
            expect(flex.itemSize).toBe(4);
            expect(flex.array.some((v, i) => i % 4 === 2 && v > 0.2)).toBe(
              true,
            );
            expect(
              m.geometry.groups.map((g) => g.materialIndex).sort(),
            ).toEqual([...slots].sort());
            expect(
              m.geometry.getAttribute("position").array.every(Number.isFinite),
            ).toBe(true);
          } else {
            expect(m.geometry === nativeGeometry.get(m)).toBe(true);
          }
          expect(m.children).toHaveLength(0);
          for (const i of slots)
            expect((m.material as MeshLambertMaterial[])[i].visible).toBe(true);
          expect(m.customDepthMaterial).toBeDefined();
        }
        if (
          !m.children.some(
            (child) => child instanceof Mesh && generated.includes(child),
          )
        )
          return;
        for (const i of slots ?? [binding.materialIndex]) {
          nativeDrawMaterials.add(
            (Array.isArray(m.material)
              ? m.material[i]
              : m.material) as MeshLambertMaterial,
          );
        }
      });
      stopNative();
      // Crossing a stock BSP plane used to reorder raised blades along with a
      // different underlying triangle. Keep the same geometry and index buffer.
      const camera = new PerspectiveCamera();
      const nearCrowns = denseMeshes.filter(
        (m) => isDTSMesh(m) && m.binding?.detailIndices.includes(0),
      );
      const surfaces = nearCrowns.map((m) => m.geometry);
      scene.detailLevel = 0;
      for (const x of [-20, 0, 20]) {
        camera.position.set(x, 18, -x);
        camera.updateMatrixWorld();
        scene.update(camera);
        nearCrowns.forEach((m, i) =>
          expect(m.geometry === surfaces[i]).toBe(true),
        );
      }
      expect(nativeDrawMaterials.size).toBeGreaterThan(0);
      const checkSelection = (on: boolean) => {
        expect(generated.every((m) => m.visible === on)).toBe(true);
        for (const child of generated) {
          const parent = child.parent;
          if (
            child.name === "Oldwood forks" &&
            parent &&
            isDTSMesh(parent) &&
            "hasStaticGeometryOverride" in parent
          )
            expect(parent.hasStaticGeometryOverride).toBe(on);
        }
        expect([...nativeDrawMaterials].every((m) => m.visible === !on)).toBe(
          true,
        );
      };
      checkSelection(true);
      const barkMaterial = (trunk.material as MeshPhysicalMaterial[])[0];
      const compileBark = () => {
        const shader: ShaderSource = { ...ShaderLib.physical, uniforms: {} };
        barkMaterial.onBeforeCompile(
          shader as Parameters<typeof barkMaterial.onBeforeCompile>[0],
          {} as WebGLRenderer,
        );
        return shader;
      };
      await vi.waitFor(() =>
        expect(barkMaterial.roughnessMap).toBeInstanceOf(Texture),
      );
      const weatheredKey = barkMaterial.customProgramCacheKey();
      const weatheredBark = compileBark();
      const weathering = weatheredBark.uniforms.barkWeatherMap.value;
      expect(weathering).toBeInstanceOf(Texture);
      expect(weatheredBark.fragmentShader).toContain("barkDepositVolume");
      texturePackage.path = "/base/@vl2/hd";
      assets.refreshTextures();
      checkSelection(false);
      expect(barkMaterial.customProgramCacheKey()).not.toBe(weatheredKey);
      const plainBark = compileBark();
      expect(plainBark.fragmentShader).not.toContain("barkDepositVolume");
      expect(plainBark.uniforms.barkWeatherMap).toBe(
        weatheredBark.uniforms.barkWeatherMap,
      );
      expect(plainBark.uniforms.barkDepositVolume).toBe(
        weatheredBark.uniforms.barkDepositVolume,
      );
      expect(plainBark.uniforms.barkWeatherMap.value).toBeNull();
      for (const m of denseMeshes)
        expect(
          m.geometry.attributes.position ===
            nativeGeometry.get(m)!.attributes.position,
        ).toBe(true);
      for (const [mesh, original] of originals) {
        if (!Array.isArray(original) || !Array.isArray(mesh.material)) continue;
        const modern = mesh.material;
        original.forEach((m, i) => {
          if (modern[i] !== m)
            expect((modern[i] as MeshLambertMaterial).map).toBe(
              (m as MeshLambertMaterial).map,
            );
        });
      }
      texturePackage.path = "/base/@vl2/skins.vl2";
      assets.refreshTextures();
      await vi.waitFor(() => checkSelection(true));
      // A cached program switch does not call onBeforeCompile again.
      expect(barkMaterial.customProgramCacheKey()).toBe(weatheredKey);
      expect(plainBark.uniforms.barkWeatherMap.value).toBe(weathering);
      for (const m of denseMeshes)
        expect(m.geometry.hasAttribute("leafDetail")).toBe(true);
      const after = hulls();
      expect(after.length).toBe(before.length);
      after.forEach((hull, i) => {
        expect(hull.geometry).toBe(before[i].geometry);
        expect(hull.matrixWorld.elements).toEqual(
          before[i].matrixWorld.elements,
        );
      });
      settingsStore.setState({ graphicsMode: "classic" });
      for (const [mesh, original] of originals)
        expect(mesh.material).toBe(original);
      expect(generated.every((m) => m.parent === null)).toBe(true);
      settingsStore.setState({ graphicsMode: "modern" });
      await vi.waitFor(() => {
        const rebuilt = scene.getObjectByName("Rooted Oldwood") as
          Mesh | undefined;
        expect(rebuilt?.geometry).toBe(
          generated.find((m) => m.name === "Rooted Oldwood")!.geometry,
        );
      });

      // Stock and enhanced geometry both get the same dry bark / waxy blade finish.
      for (const enhanced of [true, false]) {
        settingsStore.setState({
          modernTrees: enhanced,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (enhanced) {
          let climber: MeshPhysicalMaterial | undefined;
          scene.traverse((node) => {
            if (
              node instanceof Mesh &&
              node.name === "Rooted Oldwood" &&
              Array.isArray(node.material) &&
              node.material[1]?.name === "Climbing wood"
            )
              climber = node.material[1];
          });
          expect(climber?.normalMap).toBeInstanceOf(Texture);
          expect(climber?.normalMap?.colorSpace).toBe(NoColorSpace);
        }
        const painted = new Set<string>();
        const stop = observeVisibleDTSMeshes(scene, (mesh, binding, slots) => {
          for (const i of slots ?? [binding.materialIndex]) {
            const skin = scene.data.materials[i].name
              .toLowerCase()
              .split(/[\\/]/)
              .pop()!;
            const mat = (
              Array.isArray(mesh.material) ? mesh.material[i] : mesh.material
            ) as MeshPhysicalMaterial;
            expect(mat).toBeInstanceOf(MeshPhysicalMaterial);
            expect(mat.envMap).toBe(sky);
            expect(mat.normalMap).toBeInstanceOf(Texture);
            if (skin === "oldwood") {
              expect(mat.specularIntensity).toBe(0);
              expect(mat.roughnessMap).toBeInstanceOf(Texture);
            } else {
              expect(mat.specularIntensity).toBeGreaterThan(0);
              expect(mat.specularIntensity).toBeLessThan(0.25);
            }
            painted.add(skin);
          }
        });
        stop();
        expect(painted).toContain("oldwood");
        expect(painted).toContain("branch5");
      }
      settingsStore.setState({ graphicsMode: "classic" });
      for (const [mesh, original] of originals)
        expect(mesh.material).toBe(original);
    } finally {
      texturePackage.path = "/base/@vl2/skins.vl2";
      stop();
      stopRemember();
      releaseSky();
      sky.dispose();
      settingsStore.setState({ modernTrees, graphicsMode, modernLightning });
      instance.dispose();
      assets.dispose();
    }
  },
);

it("registers the planted perimeter, samples sloping terrain once and seats the short root tips in it", async () => {
  const assets = new SceneAssets();
  const { data, parts } = await loadTestTree(assets, "borg18");
  const { scene } = buildDTS(data);
  const engine = {
    scheduler: new FrameScheduler(),
    invalidate: vi.fn(),
    sceneAssets: assets,
  } as unknown as GameEngine;
  const camera = new PerspectiveCamera(),
    worldScene = new Scene();
  const frame = () =>
    engine.scheduler.run(FramePriority.PostCamera, {
      camera,
      scene: worldScene,
      renderer: {} as WebGLRenderer,
      elapsed: 0,
      delta: 0,
      frame: 0,
    });
  const priorTerrain = collisionState().terrain;
  const { graphicsMode, modernTrees, terrainGrass } = settingsStore.getState();
  const heights = Uint16Array.from(
    { length: 256 * 256 },
    (_, i) => 1600 + 2 * ((i % 256) - 128) + 4 * ((i >> 8) - 128),
  );
  setTerrainCollisionData({ heightMap: heights, squareSize: 8 });
  settingsStore.setState({
    graphicsMode: "modern",
    modernTrees: true,
    terrainGrass: true,
  });
  const tree = scene.data.objects.find(
    (o) => scene.data.names[o.nameIndex] === "Trunk",
  )!;
  const rest = treeNodeTransform(scene.data, tree.nodeIndex);
  scene.position.set(0, terrainHeightAt(0, 0)! - 2 - rest.elements[13], 0);
  worldScene.add(scene);
  worldScene.updateMatrixWorld(true);
  const color = new Color(),
    sample = vi.fn((x: number, z: number) => ({
      color: color.setRGB(0.23 + x * 0.003, 0.31 + z * 0.006, 0.13),
    }));
  terrainGroundSamplers.set(
    engine,
    () => ({ hasPaint: true, sample }) as unknown as FoliageGround,
  );
  scene.ensureDetail(0);
  const parent = new Mesh();
  parent.castShadow = true;
  const stopWood = observeVisibleDTSMeshes(scene, (_mesh, binding) => {
    if (
      scene.data.objects[binding.objectIndex] === tree &&
      binding.detailIndices.includes(0)
    )
      parent.geometry = parts
        .get(treeMeshKey("wood", 0, [binding]))!
        .clone()
        .applyMatrix4(rest);
  });
  stopWood();
  const site = registerTreeGround(engine, scene)!;
  const release = site.bindRoots(parent, rest);
  try {
    camera.position.set(500, 100, 0);
    camera.updateMatrixWorld();
    frame();
    const foot = [...treeFeet(engine)!.feet][0];
    expect(foot.radius).toBeGreaterThan(0.5);
    expect(rootShelter([foot], foot.center.x, foot.center.z)).toBe(0);
    const point = foot.rim[0]
      .clone()
      .sub(foot.center)
      .multiplyScalar(1.05)
      .add(foot.center);
    expect(rootShelter([foot], point.x, point.z)).toBeGreaterThan(0.5);
    expect(sample).not.toHaveBeenCalled();
    expect(site.uniforms.rootGroundOrigin.value.w).toBe(0);
    camera.position.copy(foot.center);
    camera.updateMatrixWorld();
    frame();
    const tex = site.uniforms.rootGroundMap.value!;
    expect(sample).toHaveBeenCalledTimes(tex.image.width * tex.image.height);
    const origin = site.uniforms.rootGroundOrigin.value;
    expect(origin.w).toBeGreaterThan(2 * foot.radius);
    for (const i of [12, 181, 729]) {
      const [x, z] = sample.mock.calls[i],
        data = tex.image.data as Uint16Array;
      expect(DataUtils.fromHalfFloat(data[4 * i])).toBeCloseTo(
        0.23 + 0.003 * x,
        3,
      );
      expect(DataUtils.fromHalfFloat(data[4 * i + 1])).toBeCloseTo(
        0.31 + 0.006 * z,
        3,
      );
      expect(origin.y + DataUtils.fromHalfFloat(data[4 * i + 3])).toBeCloseTo(
        terrainHeightAt(z, x)!,
        3,
      );
    }
    const roots = parent.getObjectByName("Grounded buttresses") as Mesh;
    expect(roots).toBeDefined();
    const plants = parent.getObjectByName("Tree foot plants") as Mesh;
    expect(plants).toBeDefined();
    const ivy = parent.getObjectByName(
      "Tree foot ivy",
    ) as Mesh<InstancedBufferGeometry>;
    const ivyStems = parent.getObjectByName("Tree foot ivy stems") as Mesh;
    expect(ivy.geometry).toBeInstanceOf(InstancedBufferGeometry);
    expect(ivy.geometry.instanceCount).toBeGreaterThan(0);
    expect(ivyStems.geometry.index!.count).toBeGreaterThan(0);
    for (const detail of [ivy, ivyStems]) {
      expect(detail.castShadow).toBe(false);
      expect(detail.receiveShadow).toBe(true);
      expect(detail.customDepthMaterial).toBeUndefined();
      expect(detail.customDistanceMaterial).toBeUndefined();
    }
    for (const lightning of [false, true]) {
      const casters: Mesh[] = [];
      collectShadowMeshes(parent, casters, lightning);
      expect(casters).toContain(roots);
      expect(casters).toContain(plants);
      expect(casters).not.toContain(ivy);
      expect(casters).not.toContain(ivyStems);
    }
    expect(plants.material).not.toBe(roots.material);
    const plantPositions = plants.geometry.attributes.position;
    let lowest = Infinity,
      highest = -Infinity;
    for (let i = 0; i < plantPositions.count; i++) {
      const p = new Vector3()
        .fromBufferAttribute(plantPositions, i)
        .applyMatrix4(plants.matrix)
        .applyMatrix4(scene.matrixWorld);
      const h = p.y - terrainHeightAt(p.z, p.x)!;
      lowest = Math.min(lowest, h);
      highest = Math.max(highest, h);
    }
    // Look inside the actual through-opening, well behind both mouths.
    // A planted snag crosses this volume and the opposite lip carries ivy.
    const cleft = trunkCleft(scene.data.meshes[tree.startMeshIndex])!;
    const uv = plants.geometry.getAttribute("uv");
    const bottom = cleft(0, 0).p.y,
      top = cleft(1, 0).p.y;
    let twigs = 0,
      leaves = 0;
    const insideCleft = (p: Vector3) => {
      const t = (p.y - bottom) / (top - bottom);
      if (t <= 0 || t >= 1) return false;
      const { p: center, across } = cleft(t, 0);
      const along = new Vector3(across.z, 0, -across.x);
      const offset = p.clone().sub(center);
      if (Math.abs(offset.dot(across)) > 0.26) return false;
      const depth = offset.dot(along);
      const reach = cleft(t, depth < 0 ? -1 : 1).p.distanceTo(center);
      return Math.abs(depth) <= 0.79 * reach;
    };
    for (let i = 0; i < plantPositions.count; i++) {
      if (
        uv.getY(i) < 0 &&
        insideCleft(new Vector3().fromBufferAttribute(plantPositions, i))
      )
        twigs++;
    }
    const ivyPoint = new Vector3();
    for (let instance = 0; instance < ivy.geometry.instanceCount; instance++) {
      const uv = ivy.geometry.getAttribute("uv");
      for (let vertex = 0; vertex < uv.count; vertex++) {
        ivyVertexPosition(ivy.geometry, instance, vertex, ivyPoint);
        if (uv.getY(vertex) > 0 && insideCleft(ivyPoint)) leaves++;
        ivyPoint.applyMatrix4(ivy.matrix).applyMatrix4(scene.matrixWorld);
        const h = ivyPoint.y - terrainHeightAt(ivyPoint.z, ivyPoint.x)!;
        lowest = Math.min(lowest, h);
        highest = Math.max(highest, h);
      }
    }
    expect(twigs).toBeGreaterThan(12);
    expect(leaves).toBeGreaterThan(12);
    expect(lowest).toBeLessThan(0);
    expect(highest).toBeGreaterThan(1);
    // Lazy LOD realization shares the same local plants even with meadow grass off.
    settingsStore.setState({ terrainGrass: false });
    const other = parent.clone(false),
      unbind = site.bindRoots(other, rest);
    expect((other.getObjectByName(plants.name) as Mesh).geometry).toBe(
      plants.geometry,
    );
    expect((other.getObjectByName(ivy.name) as Mesh).geometry).toBe(
      ivy.geometry,
    );
    unbind();
    expect(plants.parent).toBe(parent);
    const positions = roots.geometry.attributes.position;
    const heightsAbove = Array.from({ length: positions.count }, (_, i) => {
      const p = new Vector3()
        .fromBufferAttribute(positions, i)
        .applyMatrix4(roots.matrix)
        .applyMatrix4(scene.matrixWorld);
      return p.y - terrainHeightAt(p.z, p.x)!;
    });
    expect(Math.min(...heightsAbove)).toBeLessThan(0);
    expect(Math.max(...heightsAbove)).toBeGreaterThan(0.6);
    camera.position.x += 160;
    camera.updateMatrixWorld();
    frame();
    expect(plants.visible).toBe(false);
    expect(ivy.visible).toBe(false);
    camera.position.copy(foot.center);
    camera.updateMatrixWorld();
    frame();
    expect(plants.visible).toBe(true);
    expect(ivy.visible).toBe(true);
    expect(site.uniforms.rootGroundMap.value).toBe(tex);
    expect(sample).toHaveBeenCalledTimes(tex.image.width * tex.image.height);
    scene.position.y += 100;
    scene.updateMatrixWorld(true);
    frame();
    expect(treeFeet(engine)!.feet.size).toBe(0);
    expect(site.uniforms.rootGroundMap.value).toBeNull();
    expect(origin.w).toBe(0);
    expect(roots.parent).toBeNull();
    expect(plants.parent).toBeNull();
    expect(ivy.parent).toBeNull();
  } finally {
    release();
    site.dispose();
    assets.dispose();
    parent.geometry.dispose();
    (parent.material as MeshLambertMaterial).dispose();
    terrainGroundSamplers.delete(engine);
    settingsStore.setState({ graphicsMode, modernTrees, terrainGrass });
    collisionState().terrain = priorTerrain;
  }
});
