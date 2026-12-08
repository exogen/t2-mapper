import {
  type BufferGeometry,
  CubeTexture,
  Fog,
  InstancedMesh,
  Matrix4,
  Scene,
  ShaderMaterial,
  Texture,
  Vector3,
  type WebGLRenderer,
} from "three";
import { expect, it, vi } from "vitest";
import {
  getWaterTime,
  submergedWaterAt,
  waterSurfaceBodyAt,
} from "../collision/waterLevel";
import { globalFogUniforms } from "../globalFogUniforms";
import * as loaders from "../loaders";
import { waterBlockFromMis } from "../scene/misToScene";
import { settingsStore } from "../state/settingsStore";
import { engineStore } from "../state/engineStore";
import { streamClock } from "../state/streamPlaybackStore";
import type { WaterBlockEntity } from "../state/gameEntityTypes";
import { GameEngine } from "./gameEngine";
import { publishOutdoorSky } from "../modern/outdoorSky";
import { SkyRadiance } from "../modern/skyRadiance";
import * as textures from "./textures";
import { createWaterView, installWaterClock } from "./waterView";

vi.hoisted(() => vi.stubEnv("GAME_ASSETS_BASE_URL", "/base/"));
vi.mock("../loaders", async (original) => ({
  ...(await original<typeof import("../loaders")>()),
  textureToUrl: (name: string) =>
    "/base/@vl2/textures.vl2/textures/" + name + ".png",
}));
vi.mock("../assets/renderProfiles", async (original) => {
  const actual = await original<typeof import("../assets/renderProfiles")>();
  const { readFileSync } = await import("node:fs");
  return {
    ...actual,
    loadRenderProfile(url: string) {
      const profile = loaders.renderProfileUrl(url);
      return (
        profile &&
        Promise.resolve(
          actual.parseRenderProfile(
            JSON.parse(readFileSync("docs" + profile, "utf8")),
          ),
        )
      );
    },
  };
});
vi.mock("./textures", () => ({
  loadTextures: (urls: string[]) =>
    Promise.resolve(urls.map(() => new Texture())),
}));

function createTestPool(
  surfaceTexture = "liquidTiles/AlgaeWater",
  liquidType = "StagnantWater",
  modernSurface?: WaterBlockEntity["modernSurface"],
  surfaceOpacity = 0.8,
  waveMagnitude = 0.5,
) {
  const engine = new GameEngine();
  const camera = engine.cameras.perspective;
  camera.far = 700;
  camera.updateProjectionMatrix();
  camera.position.set(0, 100, 0);
  camera.lookAt(0, 88, 210);
  const host = {
    scene: new Scene(),
    renderer: { capabilities: { getMaxAnisotropy: () => 4 } } as WebGLRenderer,
    invalidate: vi.fn(),
    assetsLoading: () => false,
  };
  const disconnect = engine.connect(host);
  const stop = installWaterClock(engine);
  const frame = () =>
    engine.scheduler.runAll({
      ...host,
      camera,
      frame: 1,
      elapsed: 1,
      delta: 0.2,
    });
  const block = waterBlockFromMis({
    _className: "WaterBlock",
    _class: "waterblock",
    _id: 1,
    position: "129 -169 38.688",
    scale: "352 288 50",
    wavemagnitude: String(waveMagnitude),
    surfaceopacity: String(surfaceOpacity),
    envmapintensity: "0.7",
    liquidtype: liquidType,
    surfacetexture: surfaceTexture,
  });
  const entity = {
    id: "water",
    className: "WaterBlock",
    renderType: "WaterBlock" as const,
    waterData: block,
    modernSurface,
  };
  const view = createWaterView(entity, engine);
  const mesh = () =>
    view.root.getObjectByProperty("isInstancedMesh", true) as InstancedMesh<
      BufferGeometry,
      ShaderMaterial
    >;
  const ready = () =>
    vi.waitFor(() => expect(mesh()).toBeInstanceOf(InstancedMesh));
  const dispose = () => {
    view.dispose();
    stop();
    disconnect();
    engine.releaseSceneAssets();
  };
  return {
    engine,
    camera,
    host,
    entity,
    block,
    view,
    mesh,
    frame,
    ready,
    dispose,
  };
}

it("keeps an invisible liquid volume active without drawing or loading surface textures", () => {
  const prepare = vi.spyOn(GameEngine.prototype, "prepareTextureWithHost");
  const pool = createTestPool(
    "LiquidTiles/bloody_river",
    "CrustyLava",
    undefined,
    0,
  );
  try {
    pool.frame();
    expect(waterSurfaceBodyAt(128, -168)?.surfaceZ).toBeCloseTo(88.688);
    expect(pool.view.root.getObjectByProperty("isMesh", true)).toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
    expect(
      pool.view.update?.({
        ...pool.entity,
        waterData: { ...pool.block, surfaceOpacity: 0.8 },
      }),
    ).toBe(false);
  } finally {
    pool.dispose();
    prepare.mockRestore();
  }
  expect(waterSurfaceBodyAt(128, -168)).toBeNull();
});

it("releases the water reflection without clearing the visible sky's shared sampler", async () => {
  const saved = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern", modernWater: true });
  const pool = createTestPool();
  const cube = new CubeTexture();
  const radiance = new SkyRadiance();
  radiance.setSource(cube);
  const releaseSky = publishOutdoorSky(pool.engine, cube, radiance);
  try {
    await pool.ready();
    const material = pool.mesh().material;
    await vi.waitFor(() =>
      expect(material.uniforms.uSkyCube).toBe(radiance.map),
    );
    settingsStore.setState({ modernWater: false });
    expect(material.uniforms.uSkyCube.value).toBeNull();
    expect(radiance.map.value).toBe(cube);
    settingsStore.setState({ modernWater: true });
    await vi.waitFor(() =>
      expect(material.uniforms.uSkyCube).toBe(radiance.map),
    );
  } finally {
    releaseSky();
    pool.dispose();
    cube.dispose();
    settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
  }
});

it("analyzes external sky cubes only while they are bound to modern water", async () => {
  const saved = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern", modernWater: true });
  const pool = createTestPool();
  const cubeWithPaint = () =>
    new CubeTexture(
      Array.from({ length: 6 }, () => ({ width: 96, height: 96 })),
    );
  const discarded = cubeWithPaint();
  const active = cubeWithPaint();
  const disabled = cubeWithPaint();
  const context = {
    drawImage: vi.fn(),
    getImageData: vi.fn(
      (_x: number, _y: number, width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4).fill(170),
      }),
    ),
  };
  vi.stubGlobal("document", {
    createElement: () => ({ getContext: () => context }),
  });
  try {
    await pool.ready();
    const material = pool.mesh().material;
    await vi.waitFor(() => expect(material.defines.MODERN_WATER).toBe(1));

    const radiance = new SkyRadiance();
    radiance.setSource(active);
    const releaseShared = publishOutdoorSky(pool.engine, active, radiance);
    expect(material.uniforms.skyPaintCurve).toBe(radiance.curve);
    await vi.dynamicImportSettled();
    expect(context.getImageData).not.toHaveBeenCalled();

    const releaseDiscarded = publishOutdoorSky(pool.engine, discarded);
    releaseShared();
    expect(material.uniforms.uSkyCube.value).toBe(discarded);
    expect(material.uniforms.skyPaintCurve.value.y).toBe(0);
    const releaseActive = publishOutdoorSky(pool.engine, active);
    releaseDiscarded();
    expect(material.uniforms.uSkyCube.value).toBe(active);
    pool.host.invalidate.mockClear();
    await vi.waitFor(() =>
      expect(material.uniforms.skyPaintCurve.value.y).toBe(1),
    );
    expect(context.getImageData).toHaveBeenCalledTimes(2);
    expect(
      context.drawImage.mock.calls.every(([face]) =>
        active.images.includes(face),
      ),
    ).toBe(true);
    expect(material.uniforms.allowSkySun.value).toBe(true);
    expect(pool.host.invalidate).toHaveBeenCalled();

    const releaseDisabled = publishOutdoorSky(pool.engine, disabled);
    releaseActive();
    expect(material.uniforms.uSkyCube.value).toBe(disabled);
    expect(material.uniforms.skyPaintCurve.value.y).toBe(0);
    expect(material.uniforms.allowSkySun.value).toBe(false);
    settingsStore.setState({ modernWater: false });
    await vi.dynamicImportSettled();
    expect(context.getImageData).toHaveBeenCalledTimes(2);
    expect(material.uniforms.uSkyCube.value).toBeNull();
    releaseDisabled();
  } finally {
    pool.dispose();
    discarded.dispose();
    active.dispose();
    disabled.dispose();
    vi.unstubAllGlobals();
    settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
  }
});

it.each(["RiverWater", "OceanWater"])(
  "selects wet sand and still-water shading for BlueWater by liquid type (%s)",
  async (type) => {
    const saved = settingsStore.getState();
    settingsStore.setState({ graphicsMode: "modern", modernWater: true });
    const pool = createTestPool(
      "liquidTiles/BlueWater",
      type,
      undefined,
      0.6,
      0,
    );
    try {
      await pool.ready();
      const material = pool.mesh().material;
      await vi.waitFor(() => expect(material.defines.MODERN_WATER).toBe(1));
      const bank = () =>
        pool.view.root.getObjectByName("Wet sand at waterline");
      if (type === "RiverWater") {
        await vi.waitFor(() =>
          expect(material.defines.WATER_BLUE_CURRENT).toBe(1),
        );
        expect(material.defines.WATER_RIPPLE_MAP).toBe(1);
        expect(material.defines.WATER_RIVER).toBe(1);
        expect(material.defines.WATER_SHORE_FOAM).toBeUndefined();
        expect(material.premultipliedAlpha).toBe(true);
        expect(bank()?.renderOrder).toBeLessThan(pool.mesh().renderOrder);
      } else {
        expect(material.defines.WATER_BLUE_RIVER).toBeUndefined();
        expect(bank()).toBeUndefined();
      }
      expect(material.uniforms.uWaveMagnitude.value).toBe(0);
      expect(material.uniforms.uOpacity.value).toBe(0.6);
      settingsStore.setState({ modernWater: false });
      expect(material.uniforms.uBlueCurrent.value).toBeNull();
      expect(material.defines.WATER_BLUE_RIVER).toBeUndefined();
      expect(material.premultipliedAlpha).toBe(false);
      expect(bank()).toBeUndefined();
    } finally {
      pool.dispose();
      settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
    }
  },
);

it.each([
  ["RiverWater", undefined, true, false],
  ["Water", undefined, true, false],
  ["RiverWater", "algaeMats", true, true],
  ["Lava", undefined, false, false],
] as const)(
  "selects stock GreenWater for %s with override %s",
  async (type, override, usesBanks, usesMats) => {
    const saved = settingsStore.getState();
    settingsStore.setState({ graphicsMode: "modern", modernWater: true });
    const { mesh, ready, dispose } = createTestPool(
      "LiquidTiles/GreenWater",
      type,
      override,
    );
    try {
      await ready();
      const material = mesh().material;
      if (usesBanks)
        await vi.waitFor(() => expect(material.defines.WATER_RIVER).toBe(1));
      if (usesMats)
        await vi.waitFor(() =>
          expect(material.defines.WATER_SWAMP_RELIEF).toBe(1),
        );
      expect(!!material.defines.WATER_RIVER).toBe(usesBanks);
      expect(mesh().receiveShadow).toBe(usesBanks);
      expect(material.lights).toBe(usesBanks);
      expect(material.premultipliedAlpha).toBe(usesBanks && !usesMats);
      if (usesBanks)
        await vi.waitFor(() =>
          expect(material.uniforms.uShoreDebris.value).toBeInstanceOf(Texture),
        );
      expect(!!material.defines.WATER_SHORE_DEBRIS).toBe(usesBanks);
      expect(!!material.defines.WATER_SHORE_FOAM).toBe(usesBanks);
      const bankWash = () =>
        mesh().parent?.getObjectByName("Riverbank foam and debris");
      const swampBank = () => mesh().parent?.getObjectByName("Swamp bank mud");
      expect(!!swampBank()).toBe(usesMats);
      if (swampBank())
        expect(swampBank()!.renderOrder).toBeLessThan(mesh().renderOrder);
      expect(!!bankWash()).toBe(usesBanks && !usesMats);
      if (bankWash()) expect(bankWash()?.receiveShadow).toBe(true);
      expect(!!material.uniforms.uSwampFilm.value).toBe(usesMats);
      expect(!!material.uniforms.uSwampNormal.value).toBe(usesMats);
      expect(!!material.uniforms.uFloatingLeaves.value).toBe(usesMats);
      expect(!!material.uniforms.uFloatingSlopes.value).toBe(usesMats);
      expect(material.defines.WATER_ALGAE_NORMAL).toBeUndefined();
      settingsStore.setState({ modernWater: false });
      expect(material.defines.WATER_RIVER).toBeUndefined();
      expect(mesh().receiveShadow).toBe(false);
      expect(material.lights).toBe(false);
      expect(material.premultipliedAlpha).toBe(false);
      expect(material.uniforms.uShoreDebris.value).toBeNull();
      expect(material.uniforms.uShoreFoam.value).toBeNull();
      expect(bankWash()).toBeUndefined();
      expect(swampBank()).toBeUndefined();
      expect(material.uniforms.uSwampFilm.value).toBeNull();
      expect(material.uniforms.uFloatingSlopes.value).toBeNull();
    } finally {
      dispose();
      settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
    }
  },
);

it("keeps the snapped surface, shared phase and translucent artwork through a water switch and a seek", async () => {
  const saved = settingsStore.getState();
  const playback = engineStore.getState().playback;
  const previousTime = streamClock.time;
  settingsStore.setState({
    graphicsMode: "classic",
    modernWater: false,
    animationEnabled: true,
  });
  const { entity, block, view, mesh, frame, ready, dispose } = createTestPool();
  try {
    await ready();
    frame();
    const original = mesh();
    const material = original.material;
    const matrix = new Matrix4();
    expect(original.count).toBe(1);
    original.getMatrixAt(0, matrix);
    expect(new Vector3().setFromMatrixPosition(matrix).toArray()).toEqual([
      -168,
      expect.closeTo(88.688, 4),
      128,
    ]);
    expect(waterSurfaceBodyAt(128, -168)?.surfaceZ).toBeCloseTo(88.688);
    expect(material.uniforms.uTime.value).toBeCloseTo(0.2);
    settingsStore.setState({ graphicsMode: "modern", modernWater: true });
    await vi.waitFor(() => expect(material.defines.WATER_SWAMP_RELIEF).toBe(1));
    expect(material.uniforms.uSurfaceNormal.value).toBeNull();
    expect(material.defines.WATER_SWAMP).toBe(1);
    expect(material.defines.WATER_SWAMP_RELIEF).toBe(1);
    expect(material.defines.WATER_FLOATING_LEAVES).toBe(1);
    expect(material.defines.WATER_FLOATING_RELIEF).toBe(1);
    expect(material.defines.WATER_SHORE_DEBRIS).toBe(1);
    expect(material.defines.WATER_SHORE_FOAM).toBe(1);
    expect(material.defines.WATER_RIPPLE_MAP).toBe(1);
    expect(mesh()).toBe(original);
    expect(material.uniforms.uTime.value).toBe(getWaterTime());
    expect(material.uniforms.uOpacity.value).toBe(0.8);
    expect(material.uniforms.uEnvMapIntensity.value).toBe(0.7);
    engineStore.setState({
      playback: {
        ...playback,
        recording: { source: "demo" } as NonNullable<typeof playback.recording>,
      },
    });
    for (const t of [21, 4]) {
      streamClock.time = t;
      frame();
      expect(material.uniforms.uTime.value).toBe(t);
      const h =
        88.688 + 0.125 * (Math.sin(128 * 0.05 + t) + Math.sin(-168 * 0.05 + t));
      expect(submergedWaterAt(128, -168, h - 0.00001)).not.toBeNull();
      expect(submergedWaterAt(128, -168, h + 0.00001)).toBeNull();
    }
    settingsStore.setState({
      graphicsMode: "classic",
      modernWater: false,
      animationEnabled: false,
    });
    frame();
    expect(mesh()).toBe(original);
    expect(material.defines.MODERN_WATER).toBeUndefined();
    expect(material.uniforms.uSurfaceNormal.value).toBeNull();
    expect(material.uniforms.uSwampFilm.value).toBeNull();
    expect(material.uniforms.uFloatingLeaves.value).toBeNull();
    expect(material.uniforms.uShoreDebris.value).toBeNull();
    expect(material.uniforms.uTime.value).toBe(0);
    expect(
      view.update?.({ ...entity, waterData: { ...block, liquidType: 6 } }),
    ).toBe(false);
  } finally {
    dispose();
    streamClock.time = previousTime;
    engineStore.setState({ playback });
    settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
  }
});

it("binds a custom surface normal without a bank preset and releases it in Classic", async () => {
  const saved = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern", modernWater: true });
  const normal = vi
    .spyOn(loaders, "surfaceMapUrl")
    .mockReturnValue("/base/textures/@CustomWater.png/CustomWater.normal.webp");
  const pool = createTestPool("liquidTiles/CustomWater");
  try {
    await pool.ready();
    const { material } = pool.mesh();
    await vi.waitFor(() =>
      expect(material.defines.WATER_SURFACE_NORMAL).toBe(1),
    );
    expect(material.uniforms.uSurfaceNormal.value).toBeInstanceOf(Texture);
    expect(material.defines.WATER_ALGAE_NORMAL).toBeUndefined();
    expect(material.defines.WATER_SWAMP).toBeUndefined();
    settingsStore.setState({ graphicsMode: "classic" });
    expect(material.defines.WATER_SURFACE_NORMAL).toBeUndefined();
    expect(material.uniforms.uSurfaceNormal.value).toBeNull();
  } finally {
    pool.dispose();
    normal.mockRestore();
    settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
  }
});

it("keeps blue-river shading without a current-map companion", async () => {
  const saved = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern", modernWater: true });
  const resolve = vi
    .spyOn(loaders, "textureCompanionUrl")
    .mockReturnValue(undefined);
  const pool = createTestPool("liquidTiles/BlueWater", "RiverWater");
  try {
    await pool.ready();
    const material = pool.mesh().material;
    await vi.waitFor(() => expect(material.defines.WATER_RIPPLE_MAP).toBe(1));
    expect(material.defines.WATER_BLUE_RIVER).toBe(1);
    expect(material.defines.WATER_BLUE_CURRENT).toBeUndefined();
  } finally {
    pool.dispose();
    resolve.mockRestore();
    settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
  }
});

it.each([
  ["textures.vl2", true],
  ["custom.vl2", false],
])(
  "selects the algae surface for resolved artwork in %s",
  async (archive, swamp) => {
    const saved = settingsStore.getState();
    settingsStore.setState({ graphicsMode: "modern", modernWater: true });
    const resolve = vi
      .spyOn(loaders, "textureToUrl")
      .mockImplementation(
        (name) => `/base/@vl2/${archive}/textures/${name}.png`,
      );
    const pool = createTestPool();
    try {
      await pool.ready();
      const material = pool.mesh().material;
      await vi.waitFor(() => expect(material.defines.WATER_RIPPLE_MAP).toBe(1));
      expect(!!material.defines.WATER_SWAMP).toBe(swamp);
      expect(!!material.defines.WATER_FLOATING_LEAVES).toBe(swamp);
      expect(!!material.defines.WATER_FLOATING_RELIEF).toBe(swamp);
      expect(!!material.defines.WATER_SHORE_DEBRIS).toBe(swamp);
      expect(material.defines.WATER_ALGAE_NORMAL).toBeUndefined();
    } finally {
      pool.dispose();
      resolve.mockRestore();
      settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
    }
  },
);

it("loads maps in Modern with either water shader and removes them in Classic", async () => {
  const saved = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "classic", modernWater: true });
  const request = vi.spyOn(textures, "loadTextures");
  const pool = createTestPool();
  try {
    await pool.ready();
    const { material } = pool.mesh();
    const native = material.uniforms.uBaseTexture.value;
    const reflection = material.uniforms.uEnvMapTexture.value;
    expect(material.defines.MODERN_WATER).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);

    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() => expect(material.defines.WATER_SWAMP).toBe(1));
    expect(material.defines.MODERN_WATER).toBe(1);
    expect(material.defines.WATER_RIVER).toBe(1);
    expect(material.defines.WATER_RIPPLE_MAP).toBe(1);
    expect(material.defines.WATER_SHORE_FOAM).toBe(1);
    expect(pool.view.root.getObjectByName("Swamp bank mud")).toBeDefined();
    expect(request.mock.calls.flatMap(([urls]) => urls)).not.toContain(
      "/base/@vl2/textures.vl2/textures/liquidTiles/@AlgaeWater.png/AlgaeWater.normal.ktx2",
    );

    request.mockClear();
    settingsStore.setState({ modernWater: false });
    await vi.waitFor(() => expect(material.defines.WATER_ALGAE_NORMAL).toBe(1));
    expect(request.mock.calls.map(([urls]) => urls)).toEqual([
      [
        "/base/@vl2/textures.vl2/textures/liquidTiles/@AlgaeWater.png/AlgaeWater.normal.ktx2",
      ],
    ]);
    expect(material.defines.MODERN_WATER).toBeUndefined();
    expect(material.defines.WATER_SWAMP).toBeUndefined();
    expect(material.defines.WATER_RIPPLE_MAP).toBeUndefined();
    expect(material.defines.WATER_SHORE_FOAM).toBeUndefined();
    expect(material.defines.WATER_RIVER).toBeUndefined();
    expect(material.uniforms.uSwampFilm.value).toBeNull();
    expect(material.uniforms.uBaseTexture.value).toBe(native);
    expect(material.uniforms.uEnvMapTexture.value).toBe(reflection);
    expect(pool.view.root.getObjectByName("Swamp bank mud")).toBeUndefined();

    settingsStore.setState({ graphicsMode: "classic" });
    expect(material.defines.WATER_ALGAE_NORMAL).toBeUndefined();
    expect(material.uniforms.uSurfaceNormal.value).toBeNull();
  } finally {
    pool.dispose();
    request.mockRestore();
    settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
  }
});

it("keeps the native water shader when a pending switch to Modern is canceled", async () => {
  const saved = settingsStore.getState();
  settingsStore.setState({
    graphicsMode: "classic",
    modernWater: true,
  });
  const request = vi.spyOn(textures, "loadTextures");
  const pool = createTestPool();
  try {
    await pool.ready();
    const mesh = pool.mesh();
    const { material } = mesh;
    const classic = material.fragmentShader;
    expect(classic).toContain("missionReflection");
    expect(classic).not.toContain("sunGlint");
    settingsStore.setState({ graphicsMode: "modern" });
    await Promise.resolve();
    settingsStore.setState({ graphicsMode: "classic" });
    await vi.dynamicImportSettled();

    expect(material.fragmentShader).toBe(classic);
    expect(material.defines.WATER_RIVER).toBeUndefined();
    expect(pool.view.root.getObjectByName("Swamp bank mud")).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);

    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() => expect(material.defines.WATER_SWAMP).toBe(1));
    expect(pool.mesh()).toBe(mesh);
    expect(mesh.material).toBe(material);
    expect(material.fragmentShader).toContain("sunGlint");
    expect(request.mock.calls.length).toBeGreaterThan(1);
    request.mockClear();
    settingsStore.setState({ graphicsMode: "classic" });
    expect(material.fragmentShader).toBe(classic);
    expect(material.defines.WATER_RIVER).toBeUndefined();
    expect(settingsStore.getState().modernWater).toBe(true);
    expect(request).not.toHaveBeenCalled();
  } finally {
    pool.dispose();
    request.mockRestore();
    settingsStore.setState({ ...saved, graphicsMode: saved.graphicsMode });
  }
});

it("culls wave bounds against the active camera and fog across terrain repetitions", async () => {
  const distanceScale = globalFogUniforms.fogDistanceScale.value;
  const { engine, camera, host, mesh, frame, ready, dispose } =
    createTestPool();
  try {
    await ready();
    frame();
    const original = mesh();
    const matrix = new Matrix4();
    const instanceVersion = original.instanceMatrix.version;
    camera.position.x += 1;
    frame();
    expect(original.instanceMatrix.version).toBe(instanceVersion);
    camera.lookAt(0, 100, -210);
    frame();
    expect(original.visible).toBe(false);
    expect(original.count).toBe(0);
    expect(waterSurfaceBodyAt(128, -168)?.surfaceZ).toBeCloseTo(88.688);
    // The nearby copy in the next terrain repetition is still drawn, including
    // waves whose crests enter the thin orthographic view above the mean level.
    const ortho = engine.cameras.ortho;
    Object.assign(ortho, {
      left: -50,
      right: 50,
      top: 0.05,
      bottom: -0.05,
      near: 0.1,
      far: 600,
    });
    ortho.position.set(-2048, 88.85, 0);
    ortho.lookAt(-2048, 88.85, 200);
    ortho.updateProjectionMatrix();
    engine.cameras.setActive(ortho);
    host.scene.fog = new Fog(0, 10, 100);
    frame();
    expect(original.count).toBe(0);
    globalFogUniforms.fogDistanceScale.value = 2;
    frame();
    expect(original.count).toBe(1);
    original.getMatrixAt(0, matrix);
    expect(matrix.elements[12]).toBe(-2048 - 168);
    expect(original.boundingSphere?.center.x).toBe(-2048 - 168 + 144);
    ortho.position.y += 1;
    frame();
    expect(original.count).toBe(0);
    host.scene.fog = null;
    camera.lookAt(0, 88, 210);
    engine.cameras.setActive(camera);
    frame();
    expect(original.visible).toBe(true);
  } finally {
    dispose();
    globalFogUniforms.fogDistanceScale.value = distanceScale;
  }
});
