import { afterEach, expect, it, vi } from "vitest";
import {
  Box3,
  Camera,
  Color,
  CompressedTexture,
  FrontSide,
  type BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  RGB_S3TC_DXT1_Format,
  Scene,
  ShaderLib,
  Texture,
  type WebGLRenderer,
} from "three";
import { loadInterior } from "../assets/interiorAssets";
import {
  loadAssetTexture,
  loadHtmlTexture,
  recordSkippedHtmlTextureUpload,
} from "../assets/htmlTextures";
import { createDIFModel, DIFMaterial } from "../dif/difLoader";
import { createDIFTestBuffer } from "../dif/difTestFixtures";
import { IDENTITY_MATRIX } from "../scene/types";
import type { InteriorInstanceEntity } from "../state/gameEntityTypes";
import { settingsStore } from "../state/settingsStore";
import { readFileSync } from "node:fs";
import { parseRenderProfile } from "../assets/renderProfileSchema";
import { surfaceMapUrl, RESOURCE_ROOT_URL } from "../loaders";
import { GameEngine, type EngineHost } from "./gameEngine";
import { createInteriorSurface } from "./interiorSurface";
import {
  bindPhysicalInteriorSurface,
  installPhysicalSurfaces,
} from "../modern/interiorPhysicalSurfaces";
import {
  bindTerrainMacroNormal,
  bindRockMacroNormal,
} from "../modern/terrainSurfaceMaps";
import { createInteriorView } from "./interiorView";
import { bindTerrainSky, publishOutdoorSky } from "../modern/outdoorSky";
import { bindRockTextures, rockSurfaceMaps } from "../modern/rockTextures";
import * as fixtureLighting from "../modern/terrainFixtureLightmap";
import * as loaders from "../loaders";
import { gameEntityStore } from "../state/gameEntityStore";
import {
  registerInteriorCollider,
  unregisterInteriorCollider,
} from "../collision/worldCollision";

const textureUrl = vi.hoisted(() =>
  vi.fn((name: string) => `/textures/${name}`),
);
vi.mock("./ambientParticles", () => ({ AmbientParticles: class {} }));
vi.mock("./lightningEffects", () => ({ LightningEffects: class {} }));
vi.mock("../assets/interiorAssets", () => ({ loadInterior: vi.fn() }));
vi.mock("../assets/htmlTextures", () => ({
  loadAssetTexture: vi.fn(),
  loadHtmlTexture: vi.fn(),
  recordSkippedHtmlTextureUpload: vi.fn(),
  retainAssetTexture: vi.fn(() => true),
  retainHtmlTexture: vi.fn(() => true),
}));
vi.mock("../loaders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../loaders")>()),
  interiorToUrl: (name: string) => `/interiors/${name}`,
  textureToUrl: textureUrl,
  surfaceMapUrl: vi.fn(
    (await importOriginal<typeof import("../loaders")>()).surfaceMapUrl,
  ),
}));
vi.mock("../collision/worldCollision", () => ({
  registerInteriorCollider: vi.fn(),
  unregisterInteriorCollider: vi.fn(),
}));
vi.mock("../world/colliderPolicy", () => ({
  interiorColliderMeshes: () => [],
}));
vi.mock("../shadowBounds", () => ({ setShadowCasterBounds: vi.fn() }));
vi.mock("../shapeLighting", () => ({ invalidateInteriorLighting: vi.fn() }));
vi.mock("./shadowControl", () => ({ invalidateShadows: vi.fn() }));
vi.mock("./terrainLightmapControl", () => ({
  invalidateTerrainLightmap: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

function entity(ghostIndex: number): InteriorInstanceEntity {
  return {
    id: `interior:${ghostIndex}`,
    className: "InteriorInstance",
    renderType: "InteriorInstance",
    interiorData: {
      className: "InteriorInstance",
      interiorFile: "shared-static.dif",
      ghostIndex,
      transform: IDENTITY_MATRIX,
      scale: { x: 1, y: 1, z: 1 },
      showTerrainInside: false,
      skinBase: "",
      alarmState: false,
    },
  };
}

function host(): EngineHost {
  return {
    scene: new Scene(),
    renderer: {
      capabilities: { getMaxAnisotropy: () => 8 },
      initTexture: vi.fn(),
    } as unknown as WebGLRenderer,
    invalidate: vi.fn(),
    assetsLoading: () => false,
  };
}

it("preserves a surviving static interior's shared texture when another instance is removed or its host detaches", async () => {
  const model = createDIFModel(createDIFTestBuffer().buffer);
  expect(model.interior.hasAlarmState).toBe(false);
  expect(model.interior.animatedLights).toHaveLength(0);
  vi.mocked(loadInterior).mockResolvedValue(model);
  const texture = new Texture({ width: 16, height: 16 });
  vi.mocked(loadHtmlTexture).mockResolvedValue(texture);
  const engine = new GameEngine();
  const firstHost = host();
  const disconnectFirst = engine.connect(firstHost);
  const first = createInteriorView(entity(1), engine);
  const second = createInteriorView(entity(2), engine);
  let firstDisposed = false;
  let disconnectSecond: (() => void) | undefined;
  try {
    await vi.waitFor(() =>
      expect(firstHost.renderer.initTexture).toHaveBeenCalledTimes(2),
    );
    const secondMaterials: DIFMaterial[] = [];
    second.root.traverse((node) => {
      if (node instanceof Mesh && node.material instanceof DIFMaterial)
        secondMaterials.push(node.material);
    });
    expect(secondMaterials).toHaveLength(model.surfaceMeshes.length);
    for (const [index, material] of secondMaterials.entries()) {
      expect(material).toBe(model.surfaceMeshes[index].material);
      expect(material.map).toBe(texture);
    }
    const lightMaps = secondMaterials.map((material) => material.lightMap);
    const shaderHooks = secondMaterials.map(
      (material) => material.onBeforeCompile,
    );
    first.dispose();
    firstDisposed = true;
    for (const [index, material] of secondMaterials.entries()) {
      expect(material.map).toBe(texture);
      expect(material.map!.image).toBe(texture.image);
      expect(material.lightMap).toBe(lightMaps[index]);
      expect(material.onBeforeCompile).toBe(shaderHooks[index]);
    }
    disconnectFirst();
    for (const material of secondMaterials) expect(material.map).toBe(texture);
    const secondHost = host();
    disconnectSecond = engine.connect(secondHost);
    await vi.waitFor(() =>
      expect(secondHost.renderer.initTexture).toHaveBeenCalledOnce(),
    );
    for (const material of secondMaterials) expect(material.map).toBe(texture);
    const registered = vi.mocked(registerInteriorCollider).mock.calls.length;
    const unregistered = vi.mocked(unregisterInteriorCollider).mock.calls
      .length;
    engine.sceneAssets.refreshTextures();
    for (const material of secondMaterials) expect(material.map).toBe(texture);
    await Promise.resolve();
    expect(secondHost.renderer.initTexture).toHaveBeenCalledOnce();
    textureUrl.mockImplementation((name) => `/textures/hd/${name}`);
    const nextTexture = new Texture({ width: 4, height: 4 });
    vi.mocked(loadHtmlTexture).mockResolvedValue(nextTexture);
    engine.sceneAssets.refreshTextures();
    for (const material of secondMaterials) expect(material.map).toBeNull();
    await vi.waitFor(() =>
      expect(
        secondMaterials.every((material) => material.map === nextTexture),
      ).toBe(true),
    );
    expect(registerInteriorCollider).toHaveBeenCalledTimes(registered);
    expect(unregisterInteriorCollider).toHaveBeenCalledTimes(unregistered);
    for (const [index, material] of secondMaterials.entries())
      expect(material.lightMap).toBe(lightMaps[index]);
  } finally {
    if (!firstDisposed) first.dispose();
    second.dispose();
    disconnectFirst();
    disconnectSecond?.();
  }
});

it("swaps shading in place across a pending texture, an alarm and a quality change", async () => {
  const asset = createDIFModel(
    createDIFTestBuffer({ alarm: true, animated: true }).buffer,
  );
  for (const atlas of asset.lightMaps) {
    atlas.image = {
      width: 1,
      height: 1,
      data: new Uint8Array([16, 32, 48, 255]),
    };
  }
  vi.mocked(loadInterior).mockClear().mockResolvedValue(asset);
  vi.mocked(registerInteriorCollider).mockClear();
  vi.mocked(unregisterInteriorCollider).mockClear();
  const maps = { normal: new Texture(), orm: new Texture() };
  vi.mocked(surfaceMapUrl)
    .mockClear()
    .mockImplementation((_, kind) => kind);
  textureUrl.mockImplementation((name) => `/textures/${name}`);
  const base = new Texture({ width: 4, height: 4 });
  let finish!: (texture: Texture) => void;
  const pending = new Promise<Texture>((resolve) => {
    finish = resolve;
  });
  vi.mocked(loadHtmlTexture).mockImplementation((url) => {
    if (url === "normal" || url === "orm") return Promise.resolve(maps[url]);
    return pending;
  });
  const engine = new GameEngine();
  const currentHost = host();
  const disconnect = engine.connect(currentHost);
  const previous = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "classic" });
  const building = entity(7);
  const view = createInteriorView(building, engine);
  try {
    await vi.waitFor(() =>
      expect(registerInteriorCollider).toHaveBeenCalledOnce(),
    );
    const meshes: Mesh<BufferGeometry, DIFMaterial | MeshStandardMaterial>[] =
      [];
    view.root.traverse((node) => {
      if (node instanceof Mesh && node.material instanceof DIFMaterial)
        meshes.push(node as Mesh<BufferGeometry, DIFMaterial>);
    });
    const mesh = meshes[0];
    const classic = mesh.material as DIFMaterial;
    expect(surfaceMapUrl).not.toHaveBeenCalled();
    settingsStore.setState({ graphicsMode: "modern" });
    settingsStore.setState({ graphicsMode: "classic" });
    await vi.dynamicImportSettled();
    expect(mesh.material).toBe(classic);
    expect(surfaceMapUrl).not.toHaveBeenCalled();

    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() =>
      expect(mesh.material).toBeInstanceOf(MeshStandardMaterial),
    );
    const physical = mesh.material as MeshStandardMaterial;
    expect(physical).toBeInstanceOf(MeshStandardMaterial);
    expect(mesh.geometry).toBe(asset.surfaceMeshes[0].geometry);
    expect(physical.map).toBeNull();
    expect(physical.lightMap).toBe(asset.lightMaps[0]);
    await vi.waitFor(() => expect(physical.normalMap).toBe(maps.normal));
    expect(maps.normal.colorSpace).toBe(NoColorSpace);
    expect([
      physical.aoMap,
      physical.roughnessMap,
      physical.metalnessMap,
    ]).toEqual([maps.orm, maps.orm, maps.orm]);
    const packedShader = { ...ShaderLib.standard, uniforms: {} } as Parameters<
      typeof physical.onBeforeCompile
    >[0];
    physical.onBeforeCompile(packedShader, currentHost.renderer);
    expect(packedShader.fragmentShader).toContain(
      "texture2D(roughnessMap, vRoughnessMapUv).rgb",
    );
    expect(packedShader.fragmentShader).toContain(
      "roughnessFactor *= interiorORM.g",
    );
    expect(packedShader.fragmentShader).toContain(
      "metalnessFactor *= interiorORM.b",
    );
    expect(packedShader.fragmentShader).toContain(
      "reflectedLight.indirectDiffuse *= ambientOcclusion",
    );
    expect(packedShader.fragmentShader).toContain("(interiorORM.r - 1.0)");
    expect(packedShader.fragmentShader).not.toMatch(
      /#include <(?:aomap|roughnessmap|metalnessmap)_fragment>/,
    );
    finish(base);
    await vi.waitFor(() => expect(physical.map).toBe(base));

    const alarm = {
      ...building,
      interiorData: { ...building.interiorData, alarmState: true },
    };
    expect(view.update?.(alarm)).toBe(true);
    expect(physical.lightMap).toBe(asset.lightMaps[1]);
    mesh.onBeforeRender(
      currentHost.renderer,
      currentHost.scene,
      new Camera(),
      mesh.geometry,
      physical,
      null!,
    );
    expect(physical.lightMap).toBe(classic.lightMap);
    expect(physical.lightMap).not.toBe(asset.lightMaps[1]);

    const next = new Texture({ width: 8, height: 8 });
    textureUrl.mockImplementation((name) => `/hd/${name}`);
    vi.mocked(loadHtmlTexture).mockResolvedValue(next);
    engine.sceneAssets.refreshTextures();
    expect(physical.map).toBeNull();
    await vi.waitFor(() => expect(physical.map).toBe(next));
    const dispose = vi.spyOn(physical, "dispose");
    settingsStore.setState({ graphicsMode: "classic" });
    expect(dispose).toHaveBeenCalledOnce();
    expect(mesh.material).toBe(classic);
    expect(classic.map).toBe(next);
    const exterior = meshes.find(
      (m) => (m.material as DIFMaterial).outsideVisible,
    )!;
    const interior = meshes.find(
      (m) => !(m.material as DIFMaterial).outsideVisible,
    )!;
    const indoorMaterial = interior.material;
    const originalExterior = exterior.material;
    vi.mocked(surfaceMapUrl).mockReset();
    settingsStore.setState({ graphicsMode: "modern" });
    const modern = exterior.material;
    expect(modern).toBeInstanceOf(MeshStandardMaterial);
    expect(modern.lightMap).toBe(originalExterior.lightMap);
    expect(modern.lightMap).not.toBeNull();
    expect(interior.material).toBeInstanceOf(MeshStandardMaterial);
    expect(interior.material.lightMap).toBe(indoorMaterial.lightMap);
    expect(interior.material.lightMapIntensity).toBe(1);
    const shader = { ...ShaderLib.standard, uniforms: {} } as Parameters<
      typeof modern.onBeforeCompile
    >[0];
    modern.onBeforeCompile(shader, currentHost.renderer);
    const lightMaps = shader.fragmentShader.indexOf(
      "#include <lights_fragment_maps>",
    );
    const skipStockLightmap = shader.fragmentShader.indexOf(
      "#undef USE_LIGHTMAP",
    );
    expect(skipStockLightmap).toBeGreaterThanOrEqual(0);
    expect(skipStockLightmap).toBeLessThan(lightMaps);
    expect(shader.fragmentShader).toContain(
      "authoredDiffuseSRGB = clamp(albedoSRGB * lightMapSRGB, 0.0, 1.0)",
    );
    expect(shader.fragmentShader).toContain(
      "min(sceneSRGB + bakedSRGB, max(albedoSRGB, sceneSRGB))",
    );
    expect(shader.fragmentShader).toContain(
      "reflectedLight.indirectDiffuse += torqueSRGBToLinear(combinedSRGB) - sceneDiffuse",
    );
    expect(shader.fragmentShader).not.toContain("exteriorFixtureGlow");
    const version = modern.version;
    vi.mocked(currentHost.invalidate).mockClear();
    settingsStore.setState({
      exteriorLightmapFill: 0,
      exteriorFixtureGlow: 1.25,
    });
    expect(exterior.material).toBe(modern);
    expect(modern.version).toBe(version);
    expect(modern.lightMapIntensity).toBe(0);
    expect(shader.uniforms).not.toHaveProperty("exteriorFixtureGlow");
    expect(currentHost.invalidate).toHaveBeenCalled();
    expect(view.update?.(building)).toBe(true);
    expect(modern.lightMap).toBe(asset.lightMaps[0]);
    expect(view.update?.(alarm)).toBe(true);
    expect(modern.lightMap).toBe(asset.lightMaps[1]);
    expect(exterior.material.lightMap).toBe(originalExterior.lightMap);
    expect(exterior.material.lightMapIntensity).toBe(0);
    settingsStore.setState({ exteriorLightmapFill: 0.75 });
    expect(exterior.material.lightMapIntensity).toBe(0.75);
    expect(loadInterior).toHaveBeenCalledOnce();
    expect(registerInteriorCollider).toHaveBeenCalledOnce();
    expect(unregisterInteriorCollider).not.toHaveBeenCalled();
  } finally {
    view.dispose();
    disconnect();
    settingsStore.setState(previous);
    vi.mocked(surfaceMapUrl).mockReset();
  }
});

it("inspects the original normal and alarm atlases in both graphics modes", async () => {
  const asset = createDIFModel(
    createDIFTestBuffer({ alarm: true, animated: true }).buffer,
  );
  asset.surfaceMeshes[1].material.alarmLightMapIndex = 0xff;
  vi.mocked(loadInterior).mockResolvedValue(asset);
  vi.mocked(loadHtmlTexture).mockResolvedValue(new Texture());
  const previous = settingsStore.getState();
  settingsStore.setState({
    showOriginalDIFLightmap: true,
    graphicsMode: "classic",
  });
  const engine = new GameEngine();
  const disconnect = engine.connect(host());
  const building = entity(1);
  const view = createInteriorView(building, engine);
  try {
    const batches = asset.surfaceMeshes.map((node) => ({
      node,
      mesh: undefined as Mesh | undefined,
    }));
    await vi.waitFor(() => {
      view.root.traverse((child) => {
        if (!(child instanceof Mesh)) return;
        const batch = batches.find((b) => b.node.geometry === child.geometry);
        if (batch) batch.mesh = child;
      });
      expect(batches.every((b) => b.mesh)).toBe(true);
    });
    for (const alarmState of [false, true]) {
      view.update?.({
        ...building,
        interiorData: { ...building.interiorData, alarmState },
      });
      for (const { node, mesh } of batches) {
        const unlit = mesh!.material as MeshBasicMaterial;
        expect(unlit).toBeInstanceOf(MeshBasicMaterial);
        expect(unlit.fog).toBe(false);
        expect(unlit.toneMapped).toBe(false);
        const index = alarmState
          ? node.material.alarmLightMapIndex
          : node.material.normalLightMapIndex;
        expect(unlit.map).toBe(asset.lightMaps[index] ?? null);
        expect(unlit.color.getHex()).toBe(index === 0xff ? 0x000000 : 0xffffff);
        if (unlit.map) expect(unlit.map.channel).toBe(1);
        expect(mesh!.onBeforeRender).toBe(node.onBeforeRender);
      }
    }
    const inspected = batches.map(
      ({ mesh }) => mesh!.material as MeshBasicMaterial,
    );
    settingsStore.setState({ graphicsMode: "modern" });
    for (const [i, { mesh }] of batches.entries())
      expect(mesh!.material).toBe(inspected[i]);

    const release = vi.spyOn(inspected[0], "dispose");
    settingsStore.setState({ showOriginalDIFLightmap: false });
    expect(release).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      for (const { mesh } of batches)
        expect(mesh!.material).toBeInstanceOf(MeshStandardMaterial);
    });

    const shaded = batches[0].mesh!.material as MeshStandardMaterial;
    const releaseModern = vi.spyOn(shaded, "dispose");
    settingsStore.setState({ showOriginalDIFLightmap: true });
    expect(releaseModern).toHaveBeenCalledOnce();
    for (const { mesh } of batches)
      expect(mesh!.material).toBeInstanceOf(MeshBasicMaterial);

    settingsStore.setState({ graphicsMode: "classic" });
    settingsStore.setState({ showOriginalDIFLightmap: false });
    for (const { mesh } of batches)
      expect(mesh!.material).toBeInstanceOf(DIFMaterial);
  } finally {
    view.dispose();
    disconnect();
    settingsStore.setState(previous);
  }
});

it("rebinds surface maps when the selected albedo changes", async () => {
  const asset = createDIFModel(createDIFTestBuffer().buffer);
  const node = asset.surfaceMeshes[0];
  const surface = createInteriorSurface(node, node.material);
  const path = node.material.resourcePath;
  const remoteNormal = new Texture();
  const localNormal = new Texture();
  const localOrm = new Texture();
  const textures = new Map([
    ["remote-normal", remoteNormal],
    ["local-normal", localNormal],
    ["local-orm", localOrm],
  ]);
  const stockUrl = "/stock/paint.png",
    alternateUrl = "/alternate/paint.png";
  textureUrl.mockReturnValue(stockUrl);
  vi.mocked(surfaceMapUrl).mockImplementation((albedo, kind) =>
    albedo === alternateUrl
      ? "local-" + kind
      : kind === "normal"
        ? "remote-normal"
        : undefined,
  );
  vi.mocked(loadHtmlTexture).mockImplementation(async (url) => {
    const texture = textures.get(url);
    if (!texture) throw new Error(`Unexpected texture ${url}`);
    return texture;
  });
  const engine = new GameEngine();
  const disconnect = engine.connect(host());
  const stop = installPhysicalSurfaces(engine, new Map([[path, [surface]]]), {
    version: 1,
  });
  try {
    const material = surface.mesh.material as MeshStandardMaterial;
    await vi.waitFor(() => expect(material.normalMap).toBe(remoteNormal));
    expect(material.roughnessMap).toBeNull();

    textureUrl.mockReturnValue(alternateUrl);
    engine.sceneAssets.refreshTextures();
    await vi.waitFor(() => expect(material.normalMap).toBe(localNormal));
    expect(material.roughnessMap).toBe(localOrm);
    expect(material.roughness).toBe(1);
    expect(material.metalness).toBe(1);

    textureUrl.mockReturnValue(stockUrl);
    engine.sceneAssets.refreshTextures();
    expect(material.roughnessMap).toBeNull();
    expect(material.aoMap).toBeNull();
    expect(material.metalnessMap).toBeNull();
    expect(material.roughness).toBe(0.85);
    expect(material.metalness).toBe(0);
    await vi.waitFor(() => expect(material.normalMap).toBe(remoteNormal));
    expect(surface.mesh.material).toBe(material);
  } finally {
    stop();
    disconnect();
    vi.mocked(surfaceMapUrl).mockReset();
    textureUrl.mockImplementation((name) => "/textures/" + name);
  }
});

it("loads standalone roughness for the active albedo and ignores a late HD result", async () => {
  const asset = createDIFModel(createDIFTestBuffer().buffer);
  const node = asset.surfaceMeshes[0];
  const surface = createInteriorSurface(node, node.material);
  const roughness = new Texture();
  let resolveRoughness!: (texture: Texture) => void;
  const loading = new Promise<Texture>((resolve) => {
    resolveRoughness = resolve;
  });
  const sd = "/sd/paint.png";
  const hd = "/hd/paint.png";
  textureUrl.mockReturnValue(sd);
  vi.mocked(surfaceMapUrl)
    .mockClear()
    .mockImplementation((albedo, kind) =>
      albedo === hd && kind === "roughness"
        ? "/hd/paint.roughness.webp"
        : undefined,
    );
  vi.mocked(loadHtmlTexture).mockClear().mockReturnValue(loading);
  vi.mocked(recordSkippedHtmlTextureUpload).mockClear();
  const engine = new GameEngine();
  const disconnect = engine.connect(host());
  const stop = installPhysicalSurfaces(
    engine,
    new Map([[node.material.resourcePath, [surface]]]),
  );
  try {
    const material = surface.mesh.material as MeshStandardMaterial;
    expect(surfaceMapUrl).toHaveBeenCalledWith(sd, "roughness");
    expect(loadHtmlTexture).not.toHaveBeenCalled();
    textureUrl.mockReturnValue(hd);
    engine.sceneAssets.refreshTextures();
    await vi.waitFor(() => expect(loadHtmlTexture).toHaveBeenCalledOnce());

    textureUrl.mockReturnValue(sd);
    engine.sceneAssets.refreshTextures();
    resolveRoughness(roughness);
    await vi.waitFor(() =>
      expect(recordSkippedHtmlTextureUpload).toHaveBeenCalledOnce(),
    );
    expect(material.roughnessMap).toBeNull();

    textureUrl.mockReturnValue(hd);
    engine.sceneAssets.refreshTextures();
    await vi.waitFor(() => expect(material.roughnessMap).toBe(roughness));
    expect(material.roughness).toBe(1);
    expect(material.aoMap).toBeNull();
    expect(material.metalnessMap).toBeNull();
    expect(roughness.colorSpace).toBe(NoColorSpace);
  } finally {
    stop();
    disconnect();
    textureUrl.mockImplementation((name) => `/textures/${name}`);
    vi.mocked(surfaceMapUrl).mockReset();
  }
});

it("uses distinct lighting programs for a solid outdoor sky and an unbound sky", () => {
  const model = createDIFModel(createDIFTestBuffer().buffer);
  const node = model.surfaceMeshes.find(
    (mesh) => mesh.material.outsideVisible,
  )!;
  const surface = createInteriorSurface(node, node.material);
  const engine = new GameEngine();
  const { dispose: stop } = bindPhysicalInteriorSurface(surface, engine, false);
  const plain = surface.mesh.material.customProgramCacheKey();
  stop();
  const { dispose: stopSky } = bindPhysicalInteriorSurface(
    surface,
    engine,
    false,
    undefined,
    "building",
  );
  try {
    expect((surface.mesh.material as MeshStandardMaterial).envMap).toBeNull();
    expect(surface.mesh.material.customProgramCacheKey()).not.toBe(plain);
  } finally {
    stopSky();
  }
});

it("shares terrain sky lighting and casts solid rock shadows without companion maps", () => {
  const model = createDIFModel(createDIFTestBuffer().buffer);
  const node = model.surfaceMeshes.find((m) => m.material.outsideVisible)!;
  const rock = createInteriorSurface(node, node.material);
  const otherRock = createInteriorSurface(node, node.material);
  const building = createInteriorSurface(node, node.material);
  const tile = new MeshStandardMaterial();
  const engine = new GameEngine();
  const stopTile = bindTerrainSky(engine, [tile]);
  const clearSky = publishOutdoorSky(engine, new Color(0.03, 0.1, 0.04));
  const { dispose: stopBuilding } = bindPhysicalInteriorSurface(
    building,
    engine,
    false,
    undefined,
    "building",
  );
  const stop = installPhysicalSurfaces(
    engine,
    new Map([["rock", [rock, otherRock]]]),
    { version: 1, interiorRock: "standard" },
  );
  try {
    expect(tile.envMap).toBeTruthy();
    expect(rock.mesh.material.shadowSide).toBe(FrontSide);
    expect(rock.mesh.customDepthMaterial?.polygonOffset).toBe(true);
    expect(otherRock.mesh.customDepthMaterial).toBe(
      rock.mesh.customDepthMaterial,
    );
    expect(building.mesh.material.shadowSide).toBeNull();
    expect(building.mesh.customDepthMaterial).toBeUndefined();
    expect((rock.mesh.material as MeshStandardMaterial).envMap).toBe(
      tile.envMap,
    );
    expect((building.mesh.material as MeshStandardMaterial).envMap).toBeNull();
  } finally {
    stop();
    stopBuilding();
    clearSky();
    stopTile();
    tile.dispose();
    engine.releaseSceneAssets();
  }
  expect(rock.mesh.customDepthMaterial).toBeUndefined();
  expect(rock.mesh.material.shadowSide).toBeNull();
});

it("shares the live terrain macro and restores the compact scan when terrain releases it", async () => {
  const compact = new Texture(),
    terrain = new Texture();
  vi.mocked(loadHtmlTexture)
    .mockClear()
    .mockImplementation(async (url) =>
      url.endsWith("/terrain/macro-normal.webp") ? terrain : compact,
    );
  const freeCompact = vi.spyOn(compact, "dispose"),
    freeTerrain = vi.spyOn(terrain, "dispose");
  const engine = new GameEngine();
  const disconnect = engine.connect(host());
  const a = vi.fn(),
    b = vi.fn(),
    tile = vi.fn();
  const stopA = bindRockMacroNormal(engine, a);
  const stopB = bindRockMacroNormal(engine, b);
  try {
    await vi.waitFor(() => expect(b).toHaveBeenLastCalledWith(compact));
    const stopTerrain = bindTerrainMacroNormal(engine, tile);
    try {
      await vi.waitFor(() => expect(a).toHaveBeenLastCalledWith(terrain));
      expect(b).toHaveBeenLastCalledWith(terrain);
      expect(tile).toHaveBeenLastCalledWith(terrain);
      expect(freeCompact).toHaveBeenCalledOnce();
      stopA();
      expect(freeTerrain).not.toHaveBeenCalled();
    } finally {
      stopTerrain();
    }
    await vi.waitFor(() => expect(b).toHaveBeenLastCalledWith(compact));
    expect(freeTerrain).toHaveBeenCalledOnce();
  } finally {
    stopA();
    stopB();
    disconnect();
  }
  expect(freeCompact).toHaveBeenCalledTimes(2);
});

it("shares a rock paint across placements and releases its data on the last detach", async () => {
  const maps = rockSurfaceMaps(
    `${RESOURCE_ROOT_URL}@vl2/lush.vl2/textures/lush/be_eterrain02b.png`,
  )!;
  expect(
    rockSurfaceMaps(maps.albedo.replace("lush.vl2", "custom.vl2")),
  ).toBeUndefined();
  const stock = new Texture(),
    normal = new Texture(),
    orm = new Texture();
  const images = new Map([
    [maps.albedo, stock],
    [loaders.surfaceImageFallback(maps.normal) ?? maps.normal, normal],
    [loaders.surfaceImageFallback(maps.orm) ?? maps.orm, orm],
  ]);
  vi.mocked(loadHtmlTexture)
    .mockClear()
    .mockImplementation(async (url) => images.get(url)!);
  const releaseBase = vi.spyOn(stock, "dispose"),
    releaseNormal = vi.spyOn(normal, "dispose"),
    releaseORM = vi.spyOn(orm, "dispose");
  const engine = new GameEngine();
  const disconnect = engine.connect(host());
  const first = vi.fn(),
    second = vi.fn();
  const stopFirst = bindRockTextures(engine, maps, first);
  try {
    await vi.waitFor(() =>
      expect(first).toHaveBeenCalledWith({ albedo: stock, normal, orm }),
    );
    const stopSecond = bindRockTextures(engine, maps, second);
    try {
      expect(second).toHaveBeenCalledWith(first.mock.calls[0][0]);
      engine.sceneAssets.refreshTextures();
      stopFirst();
      stopFirst();
      expect(releaseNormal).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
      expect(loadHtmlTexture).toHaveBeenCalledTimes(3);
    } finally {
      stopSecond();
    }
    expect(second).toHaveBeenLastCalledWith(undefined);
    expect(releaseNormal).toHaveBeenCalledOnce();
    expect(releaseORM).toHaveBeenCalledOnce();
    expect(releaseBase).not.toHaveBeenCalled();
  } finally {
    stopFirst();
    disconnect();
  }
});

it("blends the active rock paint even without relief companions", () => {
  const model = createDIFModel(createDIFTestBuffer().buffer);
  const node = model.surfaceMeshes.find(
    (mesh) => mesh.material.outsideVisible,
  )!;
  model.enableRockSeams();
  const chart = node.geometry.getAttribute("difRockChart0");
  expect(chart).toBeDefined();
  model.enableRockSeams();
  expect(node.geometry.getAttribute("difRockChart0")).toBe(chart);
  expect(node.geometry.hasAttribute("difRockNormal")).toBe(false);

  const surface = createInteriorSurface(node, node.material);
  const engine = new GameEngine();
  const disconnect = engine.connect(host());
  const groups = new Map([["lush/be_eterrain02b", [surface]]]);
  const stop = installPhysicalSurfaces(
    engine,
    groups,
    { version: 1, interiorRock: "blended" },
    { bounds: new Box3().setFromObject(surface.mesh) },
  );
  try {
    const material = surface.mesh.material as MeshStandardMaterial;
    expect(material.customProgramCacheKey()).toContain(":rock-seams");
    for (const paint of [new Texture(), new Texture()]) {
      node.material.map = paint;
      surface.syncMaps();
      expect(material.map).toBe(paint);
    }
    const shader = { ...ShaderLib.standard, uniforms: {} } as Parameters<
      typeof material.onBeforeCompile
    >[0];
    material.onBeforeCompile(shader, engine.currentHost!.renderer);
    expect(shader.fragmentShader).toContain("rockNeighbour(vRockChart0");
    expect(shader.fragmentShader).not.toContain("#define DIF_ROCK_HEIGHT");
    expect(shader.vertexShader).not.toContain("difRockCoverageNormal");
  } finally {
    stop();
    disconnect();
  }
  expect(surface.mesh.material.customProgramCacheKey()).not.toContain(
    ":rock-seams",
  );
});

it.each([
  ["brock6", "lush/be_eterrain02b"],
  ["brock8", "lush/be_eterrain02b"],
  ["xrock7", "badlands/bd_ecombo3b"],
])(
  "uses the selected albedo and only its own relief on %s across texture refreshes",
  async (name, path) => {
    const profile = parseRenderProfile(
      JSON.parse(
        readFileSync(
          "docs/base/@vl2/interiors.vl2/interiors/@" +
            name +
            ".dif/" +
            name +
            ".render.json",
          "utf8",
        ),
      ),
    )!;
    const [archive] = path.split("/");
    const url = `${RESOURCE_ROOT_URL}@vl2/${archive}.vl2/textures/${path}.png`;
    const override = url.replace(archive + ".vl2", "custom.vl2");
    textureUrl.mockReturnValue(url);
    const maps = rockSurfaceMaps(url)!;
    expect(maps.normal).toBe(loaders.assetCompanionUrl(url, ".normal.ktx2"));
    expect(maps.orm).toBe(loaders.assetCompanionUrl(url, ".orm.ktx2"));
    expect(rockSurfaceMaps(override)).toBeUndefined();
    const stock = new Texture();
    const normal = new Texture();
    const orm = new Texture();
    const images = new Map([
      [maps.albedo, stock],
      [loaders.surfaceImageFallback(maps.normal) ?? maps.normal, normal],
      [loaders.surfaceImageFallback(maps.orm) ?? maps.orm, orm],
    ]);
    vi.mocked(loadHtmlTexture).mockImplementation(async (url) =>
      url.includes("macro-normal.webp") ? new Texture() : images.get(url)!,
    );
    const model = createDIFModel(createDIFTestBuffer().buffer);
    model.enableRockNormals();
    const node = model.surfaceMeshes[0];
    node.material.map = stock;
    const surface = createInteriorSurface(node, node.material);
    const engine = new GameEngine();
    const disconnect = engine.connect(host());
    const stop = installPhysicalSurfaces(
      engine,
      new Map([[path, [surface]]]),
      profile,
      { bounds: new Box3().setFromObject(surface.mesh) },
    );
    const customPaint = new Texture();
    try {
      const physical = surface.mesh.material as MeshStandardMaterial;
      await vi.waitFor(() => expect(physical.normalMap).toBe(normal));
      expect(physical.map).toBe(stock);
      expect(physical.normalMap).toBe(normal);
      expect(physical.roughnessMap).toBe(orm);
      expect(physical.aoMap).toBe(orm);
      expect(physical.metalness).toBe(0);
      expect(physical.metalnessMap).toBeNull();
      for (const texture of [stock, normal, orm]) {
        expect(texture.channel).toBe(0);
        expect(texture.repeat.toArray()).toEqual([1, 1]);
        expect(texture.offset.toArray()).toEqual([0, 0]);
      }
      const shader = { ...ShaderLib.standard, uniforms: {} } as Parameters<
        typeof physical.onBeforeCompile
      >[0];
      physical.onBeforeCompile(shader, engine.currentHost!.renderer);
      expect(shader.fragmentShader).toContain("rockIntersection(vMapUv");
      for (const sampler of ["map", "normalMap", "roughnessMap"])
        expect(shader.fragmentShader).toContain(
          `textureGrad(${sampler}, rockUv, rockDx, rockDy)`,
        );
      expect(surface.mesh.castShadow && surface.mesh.receiveShadow).toBe(true);
      vi.mocked(loadHtmlTexture).mockClear();
      textureUrl.mockReturnValue(override);
      node.material.map = customPaint;
      surface.syncMaps();
      engine.sceneAssets.refreshTextures();
      const replacement = surface.mesh.material as MeshStandardMaterial;
      expect(replacement.map).toBe(customPaint);
      expect(replacement.normalMap).toBeNull();
      expect(replacement.roughnessMap).toBeNull();
      expect(replacement.customProgramCacheKey()).toContain(":rock-seams");
      expect(loadHtmlTexture).not.toHaveBeenCalledWith(
        maps.albedo,
        expect.anything(),
      );
    } finally {
      stop();
      disconnect();
      textureUrl.mockImplementation((name) => `/textures/${name}`);
    }
    expect(surface.mesh.material).toBe(node.material);
    expect(node.material.map).toBe(customPaint);
  },
);

it("uses smoothed DIF normals only in Modern and keeps the Classic lightmap", async () => {
  const asset = createDIFModel(createDIFTestBuffer().buffer);
  const node = asset.surfaceMeshes[1];
  node.geometry.setAttribute(
    "difSmoothNormal",
    node.geometry.attributes.normal.clone(),
  );
  vi.mocked(loadInterior).mockResolvedValue(asset);
  vi.mocked(loadHtmlTexture).mockResolvedValue(new Texture());
  const initial = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern" });
  const engine = new GameEngine();
  const currentHost = host();
  const disconnect = engine.connect(currentHost);
  const view = createInteriorView(entity(1), engine);
  try {
    const physical = await vi.waitFor(() => {
      let material: MeshStandardMaterial | undefined;
      view.root.traverse((child) => {
        if (
          child instanceof Mesh &&
          child.geometry === node.geometry &&
          child.material instanceof MeshStandardMaterial
        )
          material = child.material;
      });
      expect(material).toBeDefined();
      return material!;
    });
    const shader = { ...ShaderLib.standard, uniforms: {} } as Parameters<
      typeof physical.onBeforeCompile
    >[0];
    physical.onBeforeCompile(shader, currentHost.renderer);
    expect(shader.vertexShader).toContain(
      "transformedNormal = normalMatrix * difSmoothNormal;",
    );
    expect(shader.vertexShader).toContain(
      "#include <normal_vertex>\ntransformedNormal = difFaceNormal;",
    );
    settingsStore.setState({ graphicsMode: "classic" });
    const mesh = view.root.getObjectsByProperty(
      "geometry",
      node.geometry,
    )[0] as Mesh;
    expect(mesh.material).toBe(node.material);
    const classic = { ...ShaderLib.lambert, uniforms: {} } as typeof shader;
    node.material.onBeforeCompile(classic, currentHost.renderer);
    expect(classic.vertexShader).not.toContain("difSmoothNormal");
    expect(node.material.lightMap).toBe(asset.lightMaps[0]);
  } finally {
    view.dispose();
    disconnect();
    settingsStore.setState(initial);
  }
});

it.each(["RiverDance", "Renamed custom mission"])(
  "selects rock treatment from the DIF companion on %s and keeps its native alarm lightmap",
  async (missionName) => {
    const model = createDIFModel(createDIFTestBuffer({ alarm: true }).buffer);
    vi.mocked(loadInterior).mockResolvedValue(model);
    vi.mocked(loadHtmlTexture).mockResolvedValue(new Texture());
    const source = `${RESOURCE_ROOT_URL}@vl2/interiors.vl2/interiors/brock8.dif`;
    const companion = loaders.renderProfileUrl(source);
    expect(companion).toBeDefined();
    vi.spyOn(loaders, "interiorToUrl").mockReturnValue(source);
    const fetchProfile = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) => {
        expect(url).toBe(companion);
        return Response.json({ version: 1, interiorRock: "blended" });
      });
    const previousMission = gameEntityStore.getState().missionName;
    const previous = settingsStore.getState();
    gameEntityStore.setState({ missionName });
    settingsStore.setState({ graphicsMode: "classic" });
    const engine = new GameEngine(),
      disconnect = engine.connect(host());
    const building = entity(1),
      view = createInteriorView(building, engine);
    try {
      const wall = await vi.waitFor(() => {
        let wall: Mesh | undefined;
        view.root.traverse((node) => {
          if (
            node instanceof Mesh &&
            node.material instanceof DIFMaterial &&
            !node.material.outsideVisible
          )
            wall = node;
        });
        expect(wall).toBeDefined();
        return wall!;
      });
      expect(fetchProfile).not.toHaveBeenCalled();
      settingsStore.setState({ graphicsMode: "modern" });
      await vi.waitFor(() =>
        expect(wall.material).toBeInstanceOf(MeshStandardMaterial),
      );
      const material = wall.material as MeshStandardMaterial;
      expect(material.customProgramCacheKey()).toContain(":rock-seams");
      expect(material.lightMap).toBe(model.lightMaps[0]);
      view.update?.({
        ...building,
        interiorData: { ...building.interiorData, alarmState: true },
      });
      expect(material.lightMap).toBe(model.lightMaps[1]);
      expect(fetchProfile).toHaveBeenCalledTimes(1);
    } finally {
      view.dispose();
      disconnect();
      settingsStore.setState(previous);
      gameEntityStore.setState({ missionName: previousMission });
    }
  },
);

it("shares compressed draw textures across modes and reads fixture pixels only in Modern", async () => {
  const asset = createDIFModel(createDIFTestBuffer().buffer);
  const image = {
    width: 1,
    height: 1,
    data: Uint8Array.of(255, 240, 160, 255),
  };
  for (const atlas of asset.lightMaps) atlas.image = image;
  const paintUrl = "/textures/fixture.png.ktx2";
  const paint = new CompressedTexture(
    [{ data: new Uint8Array(8), width: 4, height: 4 }],
    4,
    4,
    RGB_S3TC_DXT1_Format,
  );
  textureUrl.mockReturnValue(paintUrl);
  vi.mocked(loadInterior).mockResolvedValue(asset);
  vi.mocked(loadAssetTexture).mockClear().mockResolvedValue(paint);
  vi.mocked(loadHtmlTexture).mockClear().mockResolvedValue(new Texture(image));
  vi.spyOn(loaders, "interiorPaintForUrl").mockReturnValue({
    exteriorFixture: true,
  });
  const bind = vi.spyOn(fixtureLighting, "bindInteriorTerrainEmitters");
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "classic" });
  const engine = new GameEngine();
  const currentHost = host();
  const disconnect = engine.connect(currentHost);
  const view = createInteriorView(entity(9), engine);
  const sources = fixtureLighting.getDirectFixtureSources(engine);
  try {
    await vi.waitFor(() =>
      expect(
        view.root.getObjectsByProperty("isMesh", true).some((mesh) => {
          const { material } = mesh as Mesh;
          return material instanceof DIFMaterial && material.map === paint;
        }),
      ).toBe(true),
    );
    expect(bind).not.toHaveBeenCalled();
    expect(loadHtmlTexture).not.toHaveBeenCalled();
    settingsStore.setState({ graphicsMode: "modern" });
    settingsStore.setState({ graphicsMode: "classic" });
    await vi.dynamicImportSettled();
    expect(bind).not.toHaveBeenCalled();
    expect(loadHtmlTexture).not.toHaveBeenCalled();
    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() => expect(sources.direct.size).toBe(1));
    expect(loadHtmlTexture).toHaveBeenCalledWith(
      paintUrl,
      engine.sceneAssets.textures,
    );
    expect(loadAssetTexture).toHaveBeenCalledOnce();
    for (const node of asset.surfaceMeshes) {
      const surface = view.root
        .getObjectsByProperty("geometry", node.geometry)
        .find(
          (mesh) => (mesh as Mesh).material instanceof MeshStandardMaterial,
        ) as Mesh<BufferGeometry, MeshStandardMaterial>;
      const shader = { ...ShaderLib.standard, uniforms: {} } as Parameters<
        typeof surface.material.onBeforeCompile
      >[0];
      surface.material.onBeforeCompile(shader, currentHost.renderer);
      if (node.material.outsideVisible) {
        expect(shader.fragmentShader).toContain(
          "interiorFixtureMask(albedoSRGB)",
        );
        expect(shader.uniforms.exteriorFixtureGlow.value).toBe(
          settingsStore.getState().exteriorFixtureGlow,
        );
      } else {
        expect(shader.fragmentShader).not.toContain("exteriorFixtureGlow");
      }
    }
    settingsStore.setState({ graphicsMode: "classic" });
    expect(sources.direct.size).toBe(0);
  } finally {
    view.dispose();
    disconnect();
    textureUrl.mockImplementation((name) => `/textures/${name}`);
    settingsStore.setState({ graphicsMode });
  }
});
