import {
  DataTexture,
  Frustum,
  Group,
  InstancedMesh,
  Matrix4,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  type Camera,
  type WebGLRenderer,
} from "three";
import { expect, it, vi } from "vitest";
import {
  setTerrainCollisionData,
  terrainHoleAt,
} from "../collision/terrainCollision";
import { collisionState } from "../collision/collisionContext";
import { waterLevelAt, setWaterBody } from "../collision/waterLevel";
import { TERRAIN_SIZE } from "../terrain";
import { FramePriority } from "../engine/framePriority";
import { FrameScheduler } from "../engine/frameScheduler";
import { installTerrainGrass } from "./terrainGrass";
import { terrainBankGeometry } from "./terrainBank";

it("scatters stable visual instances on grass, respecting height, holes, water and camera range", () => {
  const size = TERRAIN_SIZE ** 2;
  const terrain = {
    version: 1,
    heightMap: new Uint16Array(size).fill(64),
    minHeight: 64,
    maxHeight: 64,
    textureNames: ["LushWorld.GrassLight"],
    alphaMaps: [new Uint8Array(size).fill(255)],
  };
  const engine = {
    scheduler: new FrameScheduler(),
    invalidate: vi.fn(),
  };
  const scene = new Scene();
  const root = new Group();
  const camera = new PerspectiveCamera();
  camera.position.set(0, 4, 0);
  camera.lookAt(-10, 2, 12); // The shoreline is in front of the camera.
  const draw = (cam: Camera) =>
    engine.scheduler.run(FramePriority.PostCamera, {
      camera: cam,
      scene,
      renderer: {} as WebGLRenderer,
      elapsed: 0,
      delta: 0,
      frame: 0,
    });
  const squareSize = 8;
  setTerrainCollisionData({
    ...terrain,
    squareSize,
    emptySquareRuns: [128 | (128 << 8) | (2 << 16)],
  });
  setWaterBody("grass-test", {
    minX: 1024,
    minY: 992,
    sizeX: 32,
    sizeY: 32,
    surfaceZ: 5,
    waveMagnitude: 0,
    liquidType: 0,
  });
  const collider = collisionState().terrain;
  let stop: (() => void) | undefined;
  try {
    expect(
      installTerrainGrass(
        engine,
        root,
        { ...terrain, textureNames: ["IceWorld.Snow"] },
        squareSize,
      ),
    ).toBeUndefined();
    stop = installTerrainGrass(engine, root, terrain, squareSize, true, {
      textures: [],
      surfaces: null,
      stockSlices: [7],
    });
    draw(camera);
    const mesh = root.children[0] as InstancedMesh;
    const cover = root.children[1] as InstancedMesh;
    expect(mesh.count).toBeGreaterThan(0);
    expect(mesh.count).toBeLessThan(mesh.instanceMatrix.count);
    for (const band of [mesh, cover]) {
      expect(band.castShadow).toBe(false);
      expect(band.receiveShadow).toBe(true);
      expect(band.material).toMatchObject({ transparent: false, map: null });
    }
    const transform = new Matrix4();
    let distantTufts = 0;
    for (let i = 0; i < cover.count; i++) {
      cover.getMatrixAt(i, transform);
      const [x, , z] = transform.elements.slice(12, 15);
      if (Math.hypot(x, z) > 40 && Math.hypot(x, z) < 70) distantTufts++;
    }
    expect(distantTufts).toBeGreaterThan(0);
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, transform);
      const [x, y, z] = transform.elements.slice(12, 15);
      expect(y).toBe(2);
      expect(terrainHoleAt(z, x)).toBe(false);
      expect(waterLevelAt(z, x)).toBeNull();
    }
    const positions = mesh.instanceMatrix.array.slice(0, mesh.count * 16);
    const version = mesh.instanceMatrix.version;
    const cull = vi.spyOn(Frustum.prototype, "intersectsBox");
    try {
      draw(camera);
      expect(mesh.instanceMatrix.version).toBe(version);
      expect(cull).not.toHaveBeenCalled();
      camera.zoom = 1.25;
      camera.updateProjectionMatrix();
      draw(camera);
      expect(cull).toHaveBeenCalled();
    } finally {
      cull.mockRestore();
      camera.zoom = 1;
      camera.updateProjectionMatrix();
    }
    draw(camera);
    camera.position.x = 120;
    draw(camera);
    camera.position.x = 0;
    draw(camera);
    expect(mesh.instanceMatrix.array.slice(0, mesh.count * 16)).toEqual(
      positions,
    );
    setWaterBody("grass-test", null);
    draw(camera);
    expect(mesh.count * 16).toBeGreaterThan(positions.length);
    draw(new OrthographicCamera());
    expect(mesh.visible).toBe(false);
    expect(cover.visible).toBe(false);
    camera.position.y = 100;
    draw(camera);
    expect(mesh.visible).toBe(false);
    expect(cover.visible).toBe(false);
    const dispose = vi.spyOn(mesh.geometry, "dispose");
    stop!();
    stop = undefined;
    expect(root.children).toHaveLength(0);
    expect(dispose).toHaveBeenCalledOnce();
    expect(collisionState().terrain).toBe(collider);
  } finally {
    stop?.();
    setWaterBody("grass-test", null);
    setTerrainCollisionData(null);
  }
});

it("keeps ground cover deterministic, above the waterline and out of terrain holes", () => {
  const size = TERRAIN_SIZE ** 2;
  const terrain = {
    version: 1,
    minHeight: 64,
    maxHeight: 64,
    heightMap: new Uint16Array(size).fill(64),
    textureNames: ["LushWorld.DirtMossy"],
    alphaMaps: [new Uint8Array(size).fill(255)],
  };
  const engine = { scheduler: new FrameScheduler(), invalidate: vi.fn() };
  const root = new Group(),
    camera = new PerspectiveCamera(70, 1.5, 0.1, 100);
  camera.position.set(0, 8, 5);
  camera.lookAt(0, 2, -4);
  const scene = new Scene();
  const draw = () =>
    engine.scheduler.run(FramePriority.PostCamera, {
      camera,
      scene,
      renderer: {} as WebGLRenderer,
      elapsed: 0,
      delta: 0,
      frame: 0,
    });
  setTerrainCollisionData({
    ...terrain,
    squareSize: 8,
    emptySquareRuns: [128 | (127 << 8) | (2 << 16)],
  });
  const pool = {
    minX: 1008,
    minY: 1016,
    sizeX: 8,
    sizeY: 16,
    surfaceZ: 2.2,
    waveMagnitude: 0,
    liquidType: 2,
  };
  setWaterBody("litter-test", pool);
  const dirt = new DataTexture(
    new Uint8Array([
      45, 58, 31, 255, 45, 58, 31, 255, 45, 58, 31, 255, 48, 38, 20, 255,
    ]),
    4,
    1,
  );
  const stop = installTerrainGrass(engine, root, terrain, 8, true, {
    textures: [dirt],
    stockSlices: [1],
    surfaces: null,
  });
  try {
    draw();
    const meshes = root.children as InstancedMesh[];
    expect(meshes.map((m) => m.name)).toEqual([
      "Terrain stones",
      "Terrain broadleaf ground cover",
      "Terrain twigs",
      "Terrain exposed roots",
      "Terrain mud and gravel",
    ]);
    const transform = new Matrix4();
    const initial = meshes.map((mesh) => {
      expect(mesh.count).toBeGreaterThan(0);
      const geometry = mesh.geometry;
      const vertices = geometry.getAttribute("position").count;
      expect(geometry.getAttribute("litterCoord").count).toBe(vertices);
      expect(Math.max(...geometry.index!.array)).toBeLessThan(vertices);
      expect(mesh.receiveShadow).toBe(true);
      expect(mesh.material).toMatchObject({ transparent: false, map: null });
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, transform);
        const [x, y, z] = transform.elements.slice(12, 15);
        expect(y).toBe(2);
        expect(terrainHoleAt(z, x)).toBe(false);
        expect(waterLevelAt(z, x)).toBeNull();
      }
      return mesh.instanceMatrix.array.slice(0, 16 * mesh.count);
    });
    camera.position.x += 94;
    draw();
    camera.position.x -= 94;
    draw();
    meshes.forEach((m, i) =>
      expect(m.instanceMatrix.array.slice(0, 16 * m.count)).toEqual(initial[i]),
    );
    // Changing only the liquid type keeps the same exposed plants. Check
    // each plant against itself to separate moisture from seeded variation.
    setWaterBody("litter-test", { ...pool, liquidType: 4 });
    draw();
    const broadleaf = meshes[1];
    const wet = initial[1],
      dry = broadleaf.instanceMatrix.array;
    expect(broadleaf.count * 16).toBe(wet.length);
    let lushBank = 0,
      distant = 0,
      transition = 0;
    const dryScales = new Map<string, number>();
    for (let i = 0; i < wet.length; i += 16) {
      const x = dry[i + 12],
        z = dry[i + 14];
      expect([x, z]).toEqual([wet[i + 12], wet[i + 14]]);
      const size = Math.hypot(dry[i], dry[i + 1], dry[i + 2]);
      dryScales.set(x + "," + z, size);
      const ratio = Math.hypot(wet[i], wet[i + 1], wet[i + 2]) / size;
      const distance = Math.hypot(
        Math.max(-8 - x, x - 8, 0),
        Math.max(-16 - z, z + 8, 0),
      );
      if (distance < 1.5) {
        expect(ratio).toBeGreaterThan(1.6);
        lushBank++;
      }
      if (distance > 14) {
        expect(ratio).toBeCloseTo(1);
        distant++;
      }
      if (ratio > 1.1 && ratio < 1.5) transition++;
    }
    expect(Math.min(lushBank, distant, transition)).toBeGreaterThan(0);
    // A full-width freshwater plane just beneath this flat terrain is buried.
    setWaterBody("litter-test", {
      ...pool,
      sizeX: 2048,
      sizeY: 2048,
      surfaceZ: 1.9,
    });
    draw();
    for (let i = 0; i < broadleaf.count; i++) {
      broadleaf.getMatrixAt(i, transform);
      const [x, , z] = transform.elements.slice(12, 15);
      const size = dryScales.get(x + "," + z);
      if (size !== undefined)
        expect(Math.hypot(...transform.elements.slice(0, 3))).toBeCloseTo(size);
    }
  } finally {
    stop?.();
    setWaterBody("litter-test", null);
    setTerrainCollisionData(null);
  }
  expect(root.children).toHaveLength(0);
});

it("seats hillside sod and mulch downhill on exposed steep faces, with coverage from the ground pigment", () => {
  const heightMap = new Uint16Array(TERRAIN_SIZE ** 2);
  for (let row = 0; row < TERRAIN_SIZE; row++) {
    const height = 10 + Math.min(60, Math.max(0, (row - 128) * 20));
    heightMap.fill(height * 32, row * TERRAIN_SIZE, (row + 1) * TERRAIN_SIZE);
  }
  const terrain = {
    version: 1,
    heightMap,
    minHeight: 320,
    maxHeight: 2240,
    textureNames: ["LushWorld.DirtMossy"],
    alphaMaps: [new Uint8Array(heightMap.length).fill(255)],
  };
  setTerrainCollisionData({
    ...terrain,
    squareSize: 8,
    emptySquareRuns: [128 | (129 << 8) | (1 << 16)],
  });
  setWaterBody("steep-face", {
    minX: 1016,
    minY: 1024,
    sizeX: 8,
    sizeY: 16,
    surfaceZ: 90,
    liquidType: 0,
    waveMagnitude: 0,
  });
  const root = new Group(),
    scene = new Scene(),
    camera = new PerspectiveCamera(74, 1.5, 0.1, 120);
  const engine = { scheduler: new FrameScheduler(), invalidate: vi.fn() };
  const paint = new DataTexture(
    new Uint8Array([49, 88, 24, 255, 82, 47, 26, 255]),
    2,
    1,
  );
  const draw = () =>
    engine.scheduler.run(FramePriority.PostCamera, {
      camera,
      scene,
      renderer: {} as WebGLRenderer,
      frame: 0,
      elapsed: 0,
      delta: 0,
    });
  const stop = installTerrainGrass(engine, root, terrain, 8, true, {
    textures: [paint],
    stockSlices: [1],
    surfaces: null,
  });
  try {
    camera.position.set(-6, 14, 0);
    camera.lookAt(5, 23, 0);
    draw();
    const bank = root.getObjectByName(
      "Terrain hillside sod and exposed earth",
    ) as InstancedMesh;
    const close = root.getObjectByName(bank.name + " detail") as InstancedMesh;
    expect(close.instanceMatrix).toBe(bank.instanceMatrix);
    expect(close.geometry.getAttribute("bankGround")).toBe(
      bank.geometry.getAttribute("bankGround"),
    );
    expect(close.count).toBeGreaterThan(0);
    expect(close.count).toBeLessThanOrEqual(bank.count);
    expect(bank.count).toBeGreaterThan(0);
    expect(bank.receiveShadow).toBe(true);
    const matrix = new Matrix4();
    const pigment = bank.geometry.getAttribute("bankGround");
    const cover: number[] = [];
    for (let i = 0; i < bank.count; i++) {
      bank.getMatrixAt(i, matrix);
      const [x, y, z] = matrix.elements.slice(12, 15);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(24);
      expect(y).toBeCloseTo(10 + 2.5 * x, 4);
      expect(matrix.elements[0]).toBeLessThan(0);
      expect(matrix.elements[1]).toBeCloseTo(2.5 * matrix.elements[0], 5);
      expect(terrainHoleAt(z, x)).toBe(false);
      expect(waterLevelAt(z, x)).toBeNull();
      cover.push(pigment.getW(i));
    }
    expect(Math.min(...cover)).toBeLessThan(0.05);
    expect(Math.max(...cover)).toBeGreaterThan(0.95);
    const poses = bank.instanceMatrix.array.slice(0, 16 * bank.count);
    camera.position.z += 90;
    draw();
    camera.position.z -= 90;
    draw();
    expect(bank.instanceMatrix.array.slice(0, 16 * bank.count)).toEqual(poses);
    expect(
      Array.from({ length: bank.count }, (_, i) => pigment.getW(i)),
    ).toEqual(cover);
    // A replacement heightfield at a stationary camera has no steep ground.
    setTerrainCollisionData({
      heightMap: new Uint16Array(heightMap.length).fill(320),
      squareSize: 8,
    });
    draw();
    expect(bank.count).toBe(0);
    expect(close.count).toBe(0);
  } finally {
    stop?.();
    paint.dispose();
    setWaterBody("steep-face", null);
    setTerrainCollisionData(null);
  }
});

it("keeps each bank blade ribbon upright through the downhill bend and anchors its fade at the blade base", () => {
  const { base, fine } = terrainBankGeometry();
  for (const geometry of [base, fine]) {
    const { position, bankPart, pieceCenter, litterCoord } =
      geometry.attributes;
    const indices = geometry.index!.array;
    let smallestArea = Infinity;
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i],
        b = indices[i + 1],
        c = indices[i + 2];
      if (bankPart.getX(a) !== 3) continue;
      const area =
        (position.getZ(b) - position.getZ(a)) *
          (position.getX(c) - position.getX(a)) -
        (position.getX(b) - position.getX(a)) *
          (position.getZ(c) - position.getZ(a));
      smallestArea = Math.min(smallestArea, area);
      for (const v of [b, c]) {
        expect(pieceCenter.getX(v)).toBe(pieceCenter.getX(a));
        expect(pieceCenter.getY(v)).toBe(pieceCenter.getY(a));
      }
      if (litterCoord.getX(a) === 0 && litterCoord.getY(a) === -1) {
        expect(pieceCenter.getX(a)).toBeCloseTo(
          (position.getX(a) + position.getX(a + 1)) / 2,
          6,
        );
        expect(pieceCenter.getY(a)).toBeCloseTo(
          (position.getZ(a) + position.getZ(a + 1)) / 2,
          6,
        );
      }
    }
    expect(smallestArea).toBeGreaterThan(0);
    expect(smallestArea).toBeLessThan(Infinity);
    geometry.dispose();
  }
});
