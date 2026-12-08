import { expect, it, vi } from "vitest";
import {
  CompressedTexture,
  CubeTexture,
  DataTexture,
  Group,
  Mesh,
  PerspectiveCamera,
  ShaderMaterial,
  Texture,
  Vector2,
  type BufferGeometry,
  type WebGLRenderer,
} from "three";
import { loadHtmlTexture } from "../assets/htmlTextures";
import { SceneAssets } from "../assets/sceneAssets";
import { textureToUrl } from "../loaders";
import { cloudShadowUniforms } from "../modern/outdoorAtmosphere";
import type { SceneSky } from "../scene/types";
import type { GameEngine } from "./gameEngine";
import { selectSkyRendering, type GraphicsMode } from "../graphicsSettings";
import { CloudSkyCapture } from "../modern/cloudSkyCapture";
import { SkyRadiance } from "../modern/skyRadiance";
import { startCloudLayers } from "./cloudLayers";
import { loadSharedDetailMapList } from "./detailMapList";
import type { Cleanup } from "./storeReaction";
import { loadTextures } from "./textures";

type LoadedCloud = { texture: Texture; url: string } | undefined;

vi.mock("../assets/htmlTextures", () => ({
  loadHtmlTexture: vi.fn(),
  retainAssetTexture: vi.fn(),
}));
vi.mock("./textures", () => ({
  loadTextures: vi.fn(),
}));

vi.mock("./detailMapList", () => ({
  loadSharedDetailMapList: vi.fn(async () => [
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "cloud.png",
  ]),
}));
vi.mock("../loaders", () => ({
  FALLBACK_TEXTURE_URL: "white.png",
  textureToUrl: vi.fn((url: string) => url),
}));
vi.mock("../state/engineStore", () => ({
  worldDeltaSec: (delta: number) => delta,
}));
const graphics = vi.hoisted(() => ({
  mode: "modern" as GraphicsMode,
  listeners: new Set<() => void>(),
}));
vi.mock("../state/settingsStore", () => {
  const getState = () => ({
    animationEnabled: true,
    graphicsMode: graphics.mode,
  });
  return {
    settingsStore: {
      getState,
      subscribe(listener: (state: ReturnType<typeof getState>) => void) {
        const update = () => listener(getState());
        graphics.listeners.add(update);
        return () => graphics.listeners.delete(update);
      },
    },
  };
});
vi.mock("../graphicsSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../graphicsSettings")>()),
  selectDebugMode: () => false,
  selectSkyRendering: vi.fn(() => "original"),
}));

function cloudScene(): SceneSky {
  return {
    className: "Sky",
    ghostIndex: 1,
    materialList: "cloud.dml",
    visibleDistance: 500,
    fogDistance: 0,
    fogVolumes: [],
    fogColor: { r: 0, g: 0, b: 0 },
    skySolidColor: { r: 0, g: 0, b: 0 },
    useSkyTextures: true,
    windVelocity: { x: 1, y: 0, z: 0 },
    cloudLayers: [{ texture: "cloud.png", heightPercent: 0.3, speed: 0.25 }],
  };
}

it("preserves cloud scrolling across mode and host changes, with Modern-only shadows", async () => {
  let frame!: (frame: { camera: PerspectiveCamera; delta: number }) => void;
  let install!: () => void;
  let release: Cleanup;
  const radiance = new SkyRadiance();
  const texture = new Texture();
  const engine = {
    invalidate: vi.fn(),
    scheduler: {
      add: (_priority: number, callback: typeof frame) => {
        frame = callback;
        return () => {};
      },
    },
    prepareTextureWithHost: (
      _load: unknown,
      adopt: (loaded: LoadedCloud) => Cleanup,
      _onError: unknown,
      urls: () => readonly string[],
    ) => {
      install = () => {
        const [url] = urls();
        release = adopt(url ? { texture, url } : undefined);
      };
      return () => {
        release?.();
        release = undefined;
      };
    },
  } as unknown as GameEngine;
  const parent = new Group();
  const scene = cloudScene();
  const stop = startCloudLayers(
    engine,
    parent,
    scene,
    () => undefined,
    () => scene,
    () => 0,
    radiance,
  );
  await Promise.resolve();
  install();
  const group = parent.children[0];
  expect(radiance.hasCloudLayers.value).toBe(true);
  const old = group.children[0] as Mesh<BufferGeometry, ShaderMaterial>;
  const disposeGeometry = vi.spyOn(old.geometry, "dispose");
  const disposeMaterial = vi.spyOn(old.material, "dispose");
  frame({ camera: new PerspectiveCamera(), delta: 0.032 });
  const offset = (old.material.uniforms.uvOffset.value as Vector2).clone();
  expect(offset.length()).toBeGreaterThan(0);
  expect(cloudShadowUniforms.cloudShadowTexture.value).toBe(texture);
  const projected = cloudShadowUniforms.cloudShadowLayers.value[0];
  expect([projected.x, projected.y]).toEqual(offset.toArray());
  expect(projected.w).toBe(1);
  expect(projected.z).toBeCloseTo(500 * 0.95 * 0.3);
  try {
    graphics.mode = "classic";
    frame({ camera: new PerspectiveCamera(), delta: 0.032 });
    expect(cloudShadowUniforms.cloudShadowTexture.value).toBeNull();
    expect(projected.w).toBe(0);
    expect(old.material.uniforms.uvOffset.value).not.toEqual(offset);
    offset.copy(old.material.uniforms.uvOffset.value);
    frame({ camera: new PerspectiveCamera(), delta: 0 });
    expect(cloudShadowUniforms.cloudShadowTexture.value).toBeNull();
  } finally {
    graphics.mode = "modern";
  }
  frame({ camera: new PerspectiveCamera(), delta: 0 });
  expect(cloudShadowUniforms.cloudShadowTexture.value).toBe(texture);
  scene.weather = { cloudsOn: false };
  scene.visibleDistance = 250;
  frame({ camera: new PerspectiveCamera(), delta: 0 });
  expect(projected.w).toBe(0);
  expect(cloudShadowUniforms.cloudShadowRadius.value).toBeCloseTo(250 * 0.95);
  scene.weather = {
    cloudsOn: true,
    cloudStorm: { state: 1, startTime: 0, duration: 10 },
  };
  frame({ camera: new PerspectiveCamera(), delta: 0 });
  expect(projected.w).toBe(0);
  release?.();
  expect(cloudShadowUniforms.cloudShadowTexture.value).toBeNull();
  expect(disposeGeometry).toHaveBeenCalledOnce();
  expect(disposeMaterial).toHaveBeenCalledOnce();
  install();
  const next = group.children[0] as Mesh<BufferGeometry, ShaderMaterial>;
  expect(next.material.uniforms.uvOffset.value).toEqual(offset);
  release?.();
  vi.mocked(textureToUrl).mockReturnValueOnce("white.png");
  install();
  expect(group.children).toHaveLength(0);
  expect(radiance.hasCloudLayers.value).toBe(false);
  scene.weather = { cloudsOn: true };
  frame({ camera: new PerspectiveCamera(), delta: 0 });
  expect(cloudShadowUniforms.cloudShadowTexture.value).toBeNull();
  expect(projected.w).toBe(0);
  install();
  expect(group.children).toHaveLength(1);
  expect(radiance.hasCloudLayers.value).toBe(true);
  stop();
  expect(radiance.hasCloudLayers.value).toBe(false);
  expect(cloudShadowUniforms.cloudShadowTexture.value).toBeNull();
  texture.dispose();
});

it("projects the visible higher paintings with their own wind offsets and storm masks", async () => {
  vi.mocked(loadSharedDetailMapList).mockResolvedValueOnce([
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "middle",
    "low",
    "high",
  ]);
  vi.mocked(selectSkyRendering).mockReturnValue("lit");
  let alpha = 0;
  vi.stubGlobal("document", {
    createElement: () => ({
      getContext: () => ({
        drawImage() {},
        getImageData: () => ({
          data: new Uint8ClampedArray(64 * 64 * 4).fill(alpha),
        }),
      }),
    }),
  });
  const painting = new CubeTexture();
  const radiance = new SkyRadiance();
  radiance.setSource(painting);
  radiance.curve.value.y = 1;
  const scene = cloudScene();
  scene.cloudLayers = [0.32, 0.18, 0.45].map((heightPercent, i) => ({
    heightPercent,
    speed: 0.01 * i,
    texture: ["middle", "low", "high"][i],
  }));
  const parent = new Group();
  const adopt: ((loaded: LoadedCloud) => () => void)[] = [];
  const paintings = [0, 1, 2].map(
    () => new Texture({ width: 64, height: 64 } as HTMLImageElement),
  );
  let update!: (ctx: {
    camera: PerspectiveCamera;
    renderer: WebGLRenderer;
    delta: number;
  }) => void;
  const engine = {
    invalidate: vi.fn(),
    scheduler: {
      add: (_: number, cb: typeof update) => {
        update = cb;
      },
    },
    prepareTextureWithHost: (_: unknown, install: (typeof adopt)[number]) => {
      adopt.push(install);
    },
  } as unknown as GameEngine;
  const camera = new PerspectiveCamera();
  const renderer = {
    extensions: { has: () => false },
  } as unknown as WebGLRenderer;
  let time = 0;
  const stop = startCloudLayers(
    engine,
    parent,
    scene,
    () => undefined,
    () => scene,
    () => time,
    radiance,
  );
  const frame = () => update({ camera, renderer, delta: 0.032 });
  const release: (() => void)[] = [];
  try {
    await Promise.resolve();
    for (const index of [1, 2, 0]) {
      alpha = [128, 64, 192][index];
      release[index] = adopt[index]({
        texture: paintings[index],
        url: scene.cloudLayers[index].texture,
      });
      await vi.dynamicImportSettled();
    }
    frame();
    const meshes = parent.children[0].children as Mesh<
      BufferGeometry,
      ShaderMaterial
    >[];
    const grid = meshes[0].geometry;
    expect(meshes.every((mesh) => mesh.geometry === grid)).toBe(true);
    const freeGrid = vi.spyOn(grid, "dispose");
    const [low, high, mid] = meshes.map((mesh) => mesh.material.uniforms);
    expect([low, mid, high].map((u) => u.upperCloudCount.value)).toEqual([
      2, 1, 0,
    ]);
    const atlas = cloudShadowUniforms.cloudShadowTexture.value as DataTexture;
    expect(low.upperCloudOpacity.value).toBe(atlas);
    expect(mid.upperCloudOpacity).toBe(low.upperCloudOpacity);
    expect(low.upperCloudChannels.value.toArray()).toEqual([1, 3]);
    expect(mid.upperCloudChannels.value.x).toBe(1);
    expect([...atlas.image.data!.slice(0, 4)]).toEqual([64, 192, 0, 128]);
    const projections = cloudShadowUniforms.cloudShadowLayers.value;
    expect(projections.map((layer) => layer.w)).toEqual([1, 1, 1]);
    expect(projections.map((layer) => layer.y)).toEqual(
      [mid, low, high].map((u) => u.uvOffset.value.y),
    );
    expect(cloudShadowUniforms.cloudMeanOpacity.value.toArray()).toEqual(
      [128, 64, 192].map((v) => v / 255),
    );
    expect(low.upperLayers.value[0].y).toBe(high.uvOffset.value.y);
    expect(low.upperLayers.value[0].y).not.toBe(low.uvOffset.value.y);
    expect(low.upperLayers.value[0].z).toBeCloseTo(0.45 - 0.18);
    const sun = cloudShadowUniforms.atmosphereSunDirection.value;
    const initialSun = sun.clone();
    try {
      sun.set(1, 2, -1).normalize();
      frame();
      for (const [i, u] of [mid, low, high].entries()) {
        const height = scene.cloudLayers[i].heightPercent;
        expect(projections[i].x).toBeCloseTo(u.uvOffset.value.x + height);
        expect(projections[i].y).toBeCloseTo(u.uvOffset.value.y + height);
        expect(projections[i].z).toBeCloseTo(500 * 0.95 * height);
      }
    } finally {
      sun.copy(initialSun);
    }
    radiance.curve.value.y = 0;
    frame();
    expect(cloudShadowUniforms.cloudShadowTexture.value).toBe(paintings[0]);
    expect(projections.map((layer) => layer.w)).toEqual([1, 0, 0]);
    expect(cloudShadowUniforms.cloudMeanOpacity.value.lengthSq()).toBe(0);
    radiance.curve.value.y = 1;
    scene.weather = { cloudStorm: { state: 1, startTime: 0, duration: 12 } };
    time = 9;
    frame();
    expect(low.upperLayers.value[0].w).toBe(high.stormFade.value);
    expect(low.upperStormCenters.value[0]).toEqual(high.stormCenter.value);
    time = 5;
    frame();
    expect(low.upperCloudCount.value).toBe(1);
    expect(low.upperCloudChannels.value.x).toBe(3);
    release[0]();
    release[0] = () => {};
    expect(freeGrid).not.toHaveBeenCalled();
    frame();
    expect(low.upperCloudCount.value).toBe(0);
    expect(projections[0].w).toBe(0);
    expect(cloudShadowUniforms.cloudShadowTexture.value).toBe(atlas);
    expect(atlas.image.data![3]).toBe(0);
    const freeAtlas = vi.spyOn(atlas, "dispose");
    release[1]();
    release[2]();
    expect(freeGrid).toHaveBeenCalledOnce();
    release[1] = release[2] = () => {};
    release[0] = adopt[0]({
      texture: paintings[0],
      url: scene.cloudLayers[0].texture,
    });
    await vi.dynamicImportSettled();
    frame();
    const onlyLayer = parent.children[0].children[0] as Mesh<
      BufferGeometry,
      ShaderMaterial
    >;
    expect(cloudShadowUniforms.cloudShadowTexture.value).toBe(
      onlyLayer.material.uniforms.cloudOcclusion.value,
    );
    expect(freeAtlas).toHaveBeenCalledOnce();
  } finally {
    for (const remove of release) remove();
    stop();
    vi.unstubAllGlobals();
    vi.mocked(selectSkyRendering).mockReturnValue("original");
    for (const tex of paintings) tex.dispose();
    painting.dispose();
  }
});

it("draws compressed cloud artwork and reads pixels only for lit skies", async () => {
  const url = "cloud.png.ktx2";
  const scene = cloudScene();
  const parent = new Group();
  const assets = new SceneAssets();
  const texture = new CompressedTexture([], 64, 64);
  const pixels = new Texture({ width: 64, height: 64 } as HTMLImageElement);
  const drawImage = vi.fn();
  vi.stubGlobal("document", {
    createElement: () => ({
      getContext: () => ({
        drawImage,
        getImageData: () => ({
          data: new Uint8ClampedArray(64 * 64 * 4).fill(200),
        }),
      }),
    }),
  });
  vi.mocked(textureToUrl).mockReturnValueOnce(url);
  vi.mocked(loadTextures).mockResolvedValueOnce([texture]);
  vi.mocked(loadHtmlTexture).mockResolvedValueOnce(pixels);
  const renderer = {} as WebGLRenderer;
  const textures = assets.textures;
  let ready!: Promise<void>;
  let release: Cleanup;
  const engine = {
    sceneAssets: assets,
    invalidate: vi.fn(),
    scheduler: { add: () => {} },
    prepareTextureWithHost: (
      load: (
        host: { renderer: WebGLRenderer },
        signal: AbortSignal,
        scope: SceneAssets,
      ) => Promise<LoadedCloud>,
      adopt: (loaded: LoadedCloud) => Cleanup,
    ) => {
      ready = load({ renderer }, textures.signal, textures).then((loaded) => {
        release = adopt(loaded);
      });
      return () => release?.();
    },
  } as unknown as GameEngine;
  graphics.mode = "classic";
  const stop = startCloudLayers(
    engine,
    parent,
    scene,
    () => undefined,
    () => scene,
    () => 0,
  );
  try {
    await Promise.resolve();
    await ready;
    const [layer] = parent.children[0].children as Mesh<
      BufferGeometry,
      ShaderMaterial
    >[];
    const { uniforms } = layer.material;
    expect(loadTextures).toHaveBeenCalledWith(
      [url],
      renderer,
      expect.any(Function),
      textures.signal,
      textures,
    );
    expect(uniforms.cloudTexture.value).toBe(texture);
    expect(uniforms.cloudArtworkFlipY.value).toBe(true);
    expect(loadHtmlTexture).not.toHaveBeenCalled();

    graphics.mode = "modern";
    vi.mocked(selectSkyRendering).mockReturnValue("lit");
    for (const update of graphics.listeners) update();
    await vi.dynamicImportSettled();
    expect(loadHtmlTexture).toHaveBeenCalledWith(url, textures);
    expect(drawImage).toHaveBeenCalledWith(pixels.image, 0, 0, 64, 64);
    expect(uniforms.hasCloudOcclusion.value).toBe(true);
    expect(uniforms.cloudTexture.value).toBe(texture);

    graphics.mode = "classic";
    vi.mocked(selectSkyRendering).mockReturnValue("original");
    for (const update of graphics.listeners) update();
    expect(uniforms.hasCloudOcclusion.value).toBe(false);
    expect(uniforms.cloudTexture.value).toBe(texture);
  } finally {
    stop();
    assets.dispose();
    graphics.mode = "modern";
    vi.mocked(selectSkyRendering).mockReturnValue("original");
    vi.unstubAllGlobals();
  }
});

it("reuses a stopped cloud sky during camera pans and restores the painting when clouds turn off", async () => {
  const radiance = new SkyRadiance();
  const painting = new CubeTexture();
  radiance.setSource(painting);
  radiance.curve.value.set(0.12, 1, 0.6, 0);
  const scene = cloudScene();
  const parent = new Group();
  const camera = new PerspectiveCamera();
  const renderer = {
    extensions: { has: () => true },
    domElement: new EventTarget(),
  } as unknown as WebGLRenderer;
  const texture = new Texture();
  let update!: (ctx: {
    camera: PerspectiveCamera;
    renderer: WebGLRenderer;
    delta: number;
  }) => void;
  const engine = {
    invalidate: vi.fn(),
    scheduler: {
      add: (_stage: number, callback: typeof update) => {
        update = callback;
        return () => {};
      },
    },
    prepareTextureWithHost: (
      _load: unknown,
      install: (loaded: LoadedCloud) => () => void,
    ) => install({ texture, url: "cloud.png" }),
  } as unknown as GameEngine;
  const draw = vi
    .spyOn(CloudSkyCapture.prototype, "render")
    .mockImplementation(function (this: CloudSkyCapture, group) {
      this.scene.add(group);
    });
  vi.mocked(selectSkyRendering).mockReturnValue("exposure");
  const readFog = vi.fn(() => undefined);
  const stop = startCloudLayers(
    engine,
    parent,
    scene,
    readFog,
    () => scene,
    () => 0,
    radiance,
  );
  const frame = (delta = 0) => update({ camera, renderer, delta });
  try {
    await Promise.resolve();
    frame();
    expect(draw).not.toHaveBeenCalled();
    vi.mocked(selectSkyRendering).mockReturnValue("original");
    await vi.dynamicImportSettled();
    frame();
    expect(draw).not.toHaveBeenCalled();
    expect(radiance.map.value).toBe(painting);
    vi.mocked(selectSkyRendering).mockReturnValue("exposure");
    readFog.mockClear();
    frame();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(radiance.map.value?.isRenderTargetTexture).toBe(true);
    expect(radiance.worldSpace.value).toBe(true);
    camera.rotateY(1);
    frame();
    expect(draw).toHaveBeenCalledTimes(1);
    frame(0.032);
    expect(draw).toHaveBeenCalledTimes(2);
    const captured = radiance.map.value;
    scene.weather = { cloudsOn: false };
    frame();
    expect(radiance.map.value).toBe(painting);
    expect(radiance.worldSpace.value).toBe(false);
    expect(radiance.hasCloudLayers.value).toBe(true);
    // The render target owns its texture. Restoring clouds builds a fresh target.
    scene.weather.cloudsOn = true;
    frame();
    expect(draw).toHaveBeenCalledTimes(3);
    expect(radiance.map.value).not.toBe(captured);
    // An outgoing storm can clear every layer while cloudsOn stays true.
    scene.weather.cloudStorm = { state: 2, startTime: -12, duration: 10 };
    frame(0.032);
    frame(0.032);
    expect(radiance.map.value).toBe(painting);
    expect(radiance.hasCloudLayers.value).toBe(true);
    expect(draw).toHaveBeenCalledTimes(3);
    scene.weather.cloudStorm = undefined;
    frame();
    expect(draw).toHaveBeenCalledTimes(4);
    expect(readFog).not.toHaveBeenCalled();
    vi.mocked(selectSkyRendering).mockReturnValue("original");
    camera.position.set(10, 20, 30);
    frame();
    expect(readFog).toHaveBeenCalledOnce();
    expect(parent.children[0].position).toEqual(camera.position);
  } finally {
    stop();
    vi.mocked(selectSkyRendering).mockReturnValue("original");
    draw.mockRestore();
    texture.dispose();
    painting.dispose();
  }
});
