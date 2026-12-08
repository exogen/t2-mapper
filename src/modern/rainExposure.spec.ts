import {
  BoxGeometry,
  BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  Texture,
  type WebGLRenderer,
} from "three";
import { assert, expect, it, vi } from "vitest";
import { collisionState } from "../collision/collisionContext";
import { setTerrainCollisionData } from "../collision/terrainCollision";
import { DTSShape } from "../dts/dtsModel";
import type { DTSShapeData } from "../dts/dtsTypes";
import { gameEntityStore } from "../state/gameEntityStore";
import { TERRAIN_SIZE } from "../terrain";
import { createRainExposure, RAIN_EXPOSURE_SIZE } from "./rainExposure";

function captureSetup() {
  const scene = new Scene();
  const root = new Group();
  scene.add(root);
  const exposure = createRainExposure(root);
  const camera = new PerspectiveCamera();
  let receivers: Mesh[] = [];
  const renderer = {
    xr: { isPresenting: false },
    shadowMap: {},
    getContext: () => ({ isContextLost: () => false }),
    getRenderTarget: () => null,
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    getClearColor: vi.fn(),
    getClearAlpha: () => 1,
    setRenderTarget: vi.fn(),
    setClearColor: vi.fn(),
    clear: vi.fn(),
    render(depthScene: Scene) {
      receivers = depthScene.children.filter((o) => o instanceof Mesh);
    },
  } as unknown as WebGLRenderer;
  let elapsed = 0;
  return {
    root,
    exposure,
    capture(x: number, z = 0) {
      camera.position.set(x, 0, z);
      exposure.update({
        renderer,
        camera,
        scene,
        elapsed: ++elapsed,
        delta: 1,
        frame: elapsed,
      });
      return receivers;
    },
  };
}

it("reuses ground across snapped captures and replaces it after travel or a terrain change", () => {
  const previous = collisionState().terrain;
  const { capture, exposure } = captureSetup();
  try {
    const heightMap = new Uint16Array(TERRAIN_SIZE ** 2);
    setTerrainCollisionData({ heightMap, squareSize: 8 });
    const ground = capture(0)[0].geometry.getAttribute("position");
    assert(ground instanceof BufferAttribute);
    const version = ground.version;
    capture(16, -16);
    capture(32, -32);
    expect(ground.version).toBe(version);
    capture(48, -32);
    expect(ground.version).toBeGreaterThan(version);
    setTerrainCollisionData(null);
    expect(capture(48, -32)).toHaveLength(0);
    setTerrainCollisionData({ heightMap, squareSize: 8 });
    expect(capture(48, -32)).toHaveLength(1);
  } finally {
    collisionState().terrain = previous;
    exposure.dispose();
  }
});

it("covers the full shelter footprint on small tiles and cuts terrain holes only in the primary tile", () => {
  const previous = collisionState().terrain;
  const { capture, exposure } = captureSetup();
  try {
    setTerrainCollisionData({
      heightMap: new Uint16Array(TERRAIN_SIZE ** 2),
      squareSize: 1,
      emptySquareRuns: [(1 << 16) | (128 << 8) | 128],
    });
    const ground = capture(0)[0].geometry;
    const primaryCount = ground.drawRange.count;
    ground.computeBoundingBox();
    const box = ground.boundingBox!;
    expect(
      Math.min(box.max.x, box.max.z, -box.min.x, -box.min.z),
    ).toBeGreaterThanOrEqual(RAIN_EXPOSURE_SIZE / 2);
    const repeated = capture(2 * TERRAIN_SIZE)[0].geometry;
    expect(repeated.drawRange.count).toBe(primaryCount + 6);
  } finally {
    collisionState().terrain = previous;
    exposure.dispose();
  }
});

it("prunes distant static shapes and preserves roof groups and transforms when they enter the capture", () => {
  const { root, capture, exposure } = captureSetup();
  const shape = new DTSShape();
  shape.name = "roof";
  shape.data = { radius: 10, center: [0, 0, 0] } as DTSShapeData;
  const geometry = new BoxGeometry();
  const materials = geometry.groups.map(() => new MeshBasicMaterial());
  const mask = new Texture();
  const roof = new Mesh(geometry, materials);
  const update = vi.spyOn(roof, "updateWorldMatrix");
  shape.add(roof);
  root.add(shape);
  const previous = gameEntityStore.getState();
  gameEntityStore.setState({
    dataSource: "map",
    missionEntities: new Map([
      [
        shape.name,
        { id: shape.name, className: "TSStatic", renderType: "Shape" },
      ],
    ]),
  });
  try {
    root.position.x = 800;
    expect(capture(0)).toHaveLength(0);
    expect(update).not.toHaveBeenCalled();
    // A main-camera cull does not stop this roof from sheltering another view.
    shape.culled = true;
    shape.visible = false;
    roof.position.x = 3;
    const [solid] = capture(800);
    expect(Array.isArray(solid.material)).toBe(false);
    expect(solid.matrix.elements[12]).toBe(803);

    materials[1].visible = false;
    const [grouped] = capture(800);
    assert(Array.isArray(grouped.material));
    expect(grouped.material[1].visible).toBe(false);
    materials[1].visible = true;
    materials[1].alphaTest = 0.5;
    expect(Array.isArray(capture(800)[0].material)).toBe(false);
    materials[1].opacity = 0.4;
    const faded = capture(800)[0].material;
    assert(Array.isArray(faded));
    expect(faded[1].visible).toBe(false);
    materials[1].opacity = 0.8;
    materials[1].alphaMap = mask;
    const masked = capture(800)[0].material;
    assert(Array.isArray(masked));
    expect(masked[1].alphaTest).toBeCloseTo(0.5 / 0.8);
    materials[1].alphaTest = 0;
    geometry.groups.shift();
    expect(Array.isArray(capture(800)[0].material)).toBe(true);
  } finally {
    gameEntityStore.setState(previous);
    exposure.dispose();
    geometry.dispose();
    mask.dispose();
    for (const material of materials) material.dispose();
  }
});
