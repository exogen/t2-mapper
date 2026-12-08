import {
  Group,
  Mesh,
  PerspectiveCamera,
  Scene,
  type WebGLRenderer,
  type Vector2,
} from "three";
import { expect, it, vi } from "vitest";
import {
  setTerrainCollisionData,
  terrainHeightAt,
  terrainHoleAt,
} from "../collision/terrainCollision";
import { coversColumn } from "../collision/waterLevel";
import { swampBankInstances } from "./swampBankPlants";
import { createWaterMaterial } from "../waterMaterial";
import { bindRiverWater } from "./riverWater";
import { bankWashGeometry } from "./riverBankWash";
import {
  SAND_WET_DEPTH,
  SAND_WET_RISE,
  SHORE_FOAM_RISE,
} from "./shoreWashShader";

it("limits stranded foam to reachable terrain faces, including on repeated banks", () => {
  const heightMap = new Uint16Array(256 * 256);
  heightMap[131 * 256 + 131] = 12 * 32;
  const terrain = { heightMap, squareSize: 8 };
  const body = {
    surfaceZ: 10,
    waveMagnitude: 1,
    liquidType: 2,
    minX: 1024,
    minY: 1024,
    sizeX: 64,
    sizeY: 64,
  };
  setTerrainCollisionData(terrain);
  try {
    const bank = bankWashGeometry(body, 16, 16)!;
    const rep = bankWashGeometry(body, 2064, 16)!;
    const p = bank.getAttribute("position"),
      q = rep.getAttribute("position");
    expect(p.count).toBeGreaterThan(0);
    expect(q.count).toBe(p.count);
    for (let i = 0; i < p.count; ++i) {
      expect(q.getX(i)).toBeCloseTo(p.getX(i) + 2048, 3);
      expect(q.getY(i)).toBe(p.getY(i));
      expect(q.getZ(i)).toBe(p.getZ(i));
      expect(p.getY(i)).toBeGreaterThanOrEqual(9.5);
      expect(p.getY(i)).toBeLessThanOrEqual(10.5 + SHORE_FOAM_RISE + 0.00001);
      expect(p.getY(i)).toBeCloseTo(terrainHeightAt(p.getZ(i), p.getX(i))!, 4);
    }
    // A still river has contact foam on the bank even without a receding wake.
    const still = bankWashGeometry({ ...body, waveMagnitude: 0 }, 16, 16)!;
    expect(still.getAttribute("position").count).toBe(p.count);
    still.dispose();
    expect(bankWashGeometry({ ...body, surfaceZ: 20 }, 16, 16)).toBeNull();
    expect(bankWashGeometry(body, 272, 16)).toBeNull();
    setTerrainCollisionData({
      ...terrain,
      emptySquareRuns: [(1 << 16) | (130 << 8) | 130],
    });
    const withHole = bankWashGeometry(body, 16, 16)!;
    // The two sloping faces in the hole each clipped to a quad.
    expect(withHole.getAttribute("position").count).toBe(p.count - 12);
    bank.dispose();
    rep.dispose();
    withHole.dispose();
    // A whole face just above still water can carry the feathered edge.
    heightMap.fill(10 * 32 + 1);
    setTerrainCollisionData(terrain);
    const stillBody = { ...body, waveMagnitude: 0 };
    const fringe = bankWashGeometry(stillBody, 16, 16);
    expect(fringe).not.toBeNull();
    fringe?.dispose();
    // The next native terrain height step (6.25 cm) is already out of reach.
    heightMap.fill(10 * 32 + 2);
    setTerrainCollisionData(terrain);
    expect(bankWashGeometry(stillBody, 16, 16)).toBeNull();
  } finally {
    setTerrainCollisionData(null);
  }
});

it("seats the still-water sand film on both sides of the native contact and leaves terrain holes open", () => {
  const body = {
    surfaceZ: 10,
    waveMagnitude: 0,
    liquidType: 2,
    minX: 1024,
    minY: 1024,
    sizeX: 64,
    sizeY: 64,
  };
  const heightMap = new Uint16Array(256 * 256).fill(8 * 32);
  heightMap[131 * 256 + 131] = 12 * 32;
  setTerrainCollisionData({ heightMap, squareSize: 8 });
  try {
    const band = bankWashGeometry(body, 16, 16, "sand")!;
    const pts = band.getAttribute("position");
    const heights = Array.from({ length: pts.count }, (_, i) => {
      expect(pts.getY(i)).toBeCloseTo(
        terrainHeightAt(pts.getZ(i), pts.getX(i))!,
        4,
      );
      return pts.getY(i);
    });
    expect(Math.min(...heights)).toBeCloseTo(body.surfaceZ - SAND_WET_DEPTH, 4);
    expect(Math.max(...heights)).toBeCloseTo(body.surfaceZ + SAND_WET_RISE, 4);
    setTerrainCollisionData({
      heightMap,
      squareSize: 8,
      emptySquareRuns: [(1 << 16) | (130 << 8) | 130],
    });
    const holed = bankWashGeometry(body, 16, 16, "sand")!;
    expect(holed.getAttribute("position").count).toBeLessThan(pts.count);
    band.dispose();
    holed.dispose();
  } finally {
    setTerrainCollisionData(null);
  }
});

it("anchors the swamp bank and its submerged rushes across waves and camera sectors", () => {
  const body = {
    surfaceZ: 10,
    waveMagnitude: 0,
    liquidType: 3,
    minX: 1024,
    minY: 1024,
    sizeX: 32,
    sizeY: 32,
  };
  const heightMap = new Uint16Array(256 * 256);
  // A long sloping bank crosses the block's X and Z boundaries.
  for (let row = 0; row < 256; row++)
    heightMap.fill(
      Math.max(0, 320 + (row - 130) * 44),
      row * 256,
      (row + 1) * 256,
    );
  setTerrainCollisionData({
    heightMap,
    squareSize: 8,
    emptySquareRuns: [(1 << 16) | (129 << 8) | 129],
  });
  try {
    const first = bankWashGeometry(body, 16, 16, "swamp")!;
    const waves = bankWashGeometry(
      { ...body, waveMagnitude: 1 },
      16,
      16,
      "swamp",
    )!;
    expect(waves.getAttribute("position").array).toEqual(
      first.getAttribute("position").array,
    );
    waves.dispose();
    const next = bankWashGeometry(body, 48, 16, "swamp")!;
    const faces = new Map();
    const patches = swampBankInstances(first, body, 16, 16, faces);
    const other = swampBankInstances(next, body, 48, 16, faces);
    expect(other).toEqual(swampBankInstances(next, body, 48, 16));
    expect(other.broadleaf[0]).toBe(patches.broadleaf[0]);
    const sedges = [...patches.rushes, ...patches.splaying, ...patches.budding];
    const roots = new Set(
      sedges.map(({ matrix }) => matrix.elements.slice(12, 15).join(",")),
    );
    for (const kind of [
      "rushes",
      "splaying",
      "budding",
      "roots",
      "broadleaf",
      "mud",
    ] as const) {
      expect(patches[kind].length).toBeGreaterThan(0);
      for (const { matrix } of patches[kind]) {
        const [x, y, z] = matrix.elements.slice(12, 15);
        expect(coversColumn(body, z, x)).toBe(true);
        expect(terrainHoleAt(z, x)).toBe(false);
        const bed = terrainHeightAt(z, x)!;
        if (kind === "broadleaf") {
          expect(bed).toBeLessThan(body.surfaceZ);
          expect(body.surfaceZ - y).toBeGreaterThanOrEqual(0);
          expect(body.surfaceZ - y).toBeLessThan(0.02);
        } else expect(y).toBeCloseTo(bed, 4);
        if (kind === "roots") expect(roots.has([x, y, z].join(","))).toBe(true);
      }
      expect(other[kind]).toEqual(patches[kind]);
    }
    expect(
      patches.mud.some(({ matrix }) => matrix.elements[13] > body.surfaceZ),
    ).toBe(true);
    expect(
      patches.mud.some(({ matrix }) => matrix.elements[13] < body.surfaceZ),
    ).toBe(true);
    expect(
      sedges.filter(({ matrix }) => matrix.elements[13] < body.surfaceZ).length,
    ).toBeGreaterThan(0.75 * sedges.length);
    expect(
      sedges.some(({ matrix }) => matrix.elements[13] < body.surfaceZ - 0.25),
    ).toBe(true);
    for (const { matrix } of sedges) {
      expect(matrix.elements[4]).toBe(0);
      expect(matrix.elements[6]).toBe(0);
      expect(
        matrix.elements[13] + matrix.elements[5] - body.surfaceZ,
      ).toBeLessThan(0.56);
    }
    first.dispose();
    next.dispose();
  } finally {
    setTerrainCollisionData(null);
  }
});

it("captures the banks once before either pool draws, reprojects between captures and releases the shared textures", () => {
  const copy = vi.fn();
  const bufferSize = vi.fn((v: Vector2) => v.set(320, 240));
  const renderTarget = vi.fn<() => object | null>(() => null);
  const renderer = {
    getDrawingBufferSize: bufferSize,
    getRenderTarget: renderTarget,
    copyFramebufferToTexture: copy,
  } as unknown as WebGLRenderer;
  const camera = new PerspectiveCamera();
  camera.position.y = 75;
  const rig = new Group();
  rig.add(camera);
  rig.updateMatrixWorld(true);
  const scene = new Scene();
  const engine = {
    frame: { camera, scene, renderer, elapsed: 0, delta: 0, frame: 1 },
  };
  const pool = (near: boolean) => {
    const nearSurface = vi.fn(() => near);
    const material = createWaterMaterial();
    const mesh = new Mesh(undefined, material);
    const stop = bindRiverWater(engine, mesh, material, nearSurface);
    return {
      uniforms: material.uniforms,
      nearSurface,
      mesh,
      stop,
      draw: () =>
        mesh.onBeforeRender(
          renderer,
          scene,
          camera,
          mesh.geometry,
          material,
          new Group(),
        ),
    };
  };
  const heights = new Uint16Array(256 * 256);
  // A non-planar cell wrapping both terrain edges. Values are in 1/32 m.
  heights[255 * 256 + 255] = 32;
  heights[255 * 256] = 96;
  heights[255] = 160;
  heights[0] = 256;
  setTerrainCollisionData({
    heightMap: heights,
    squareSize: 8,
  });
  const submerged = pool(false),
    river = pool(true);
  try {
    renderTarget.mockReturnValue({});
    river.draw();
    expect(river.uniforms.uTerrainSpan.value).toBe(2048);
    const bed = river.uniforms.uBankHeights.value.image.data as Float32Array;
    expect(Array.from(bed.slice(-4))).toEqual([1, 2, 4, 1]);
    expect(river.uniforms.uRiverSceneReady.value).toBe(false);
    expect(copy).not.toHaveBeenCalled();
    renderTarget.mockReturnValue(null);
    submerged.draw();
    expect(copy).toHaveBeenCalledOnce();
    expect(submerged.uniforms.uRiverSceneReady.value).toBe(false);
    river.draw();
    expect(copy).toHaveBeenCalledOnce();
    expect(river.uniforms.uRiverSceneReady.value).toBe(true);
    const texture = river.uniforms.uRiverScene.value;
    expect(texture).toBe(submerged.uniforms.uRiverScene.value);
    const dispose = vi.spyOn(texture, "dispose");
    const disposeHeights = vi.spyOn(
      river.uniforms.uBankHeights.value,
      "dispose",
    );
    engine.frame.frame++;
    engine.frame.elapsed += 0.015;
    river.draw();
    expect(copy).toHaveBeenCalledOnce();
    // A rig cut moves the render camera without changing its local pose.
    rig.rotateY(Math.PI);
    rig.updateMatrixWorld(true);
    engine.frame.frame++;
    river.draw();
    expect(copy).toHaveBeenCalledTimes(2);
    river.nearSurface.mockReturnValue(false);
    engine.frame.frame++;
    engine.frame.elapsed += 0.1;
    submerged.draw();
    river.draw();
    expect(copy).toHaveBeenCalledTimes(2);
    expect(river.uniforms.uRiverSceneReady.value).toBe(false);
    river.nearSurface.mockReturnValue(true);
    river.mesh.visible = false;
    engine.frame.frame++;
    submerged.draw();
    expect(copy).toHaveBeenCalledTimes(2);
    river.mesh.visible = true;
    engine.frame.frame++;
    submerged.draw();
    river.draw();
    expect(copy).toHaveBeenCalledTimes(3);
    expect(river.uniforms.uRiverSceneReady.value).toBe(true);
    // A minimized canvas can follow a valid capture. Neither pool should
    // reuse its old color while this frame has no drawable pixels.
    bufferSize.mockImplementation((v) => v.set(0, 0));
    engine.frame.frame++;
    submerged.draw();
    river.draw();
    expect(river.uniforms.uRiverSceneReady.value).toBe(false);
    expect(copy).toHaveBeenCalledTimes(3);
    bufferSize.mockImplementation((v) => v.set(640, 480));
    engine.frame.frame++;
    river.draw();
    expect(copy).toHaveBeenCalledTimes(4);
    expect(dispose).toHaveBeenCalledOnce();
    const replacement = river.uniforms.uRiverScene.value;
    expect(replacement.image.width).toBe(640);
    const disposeReplacement = vi.spyOn(replacement, "dispose");
    submerged.stop();
    expect(disposeReplacement).not.toHaveBeenCalled();
    river.stop();
    expect(disposeReplacement).toHaveBeenCalledOnce();
    expect(disposeHeights).toHaveBeenCalledOnce();
  } finally {
    setTerrainCollisionData(null);
  }
});
