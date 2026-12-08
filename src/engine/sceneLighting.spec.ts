import {
  AmbientLight,
  Color,
  DataUtils,
  DirectionalLight,
  Matrix3,
  MeshStandardMaterial,
  CubeTexture,
  type DataTexture,
  Scene,
  Vector3,
  type WebGLRenderer,
} from "three";
import { SunLight } from "three/addons/lights/SunLight.js";
import { expect, it, vi } from "vitest";
import { sunFromGhost } from "../scene/ghostToScene";
import { gameEntityStore } from "../state/gameEntityStore";
import {
  cloudShadowUniforms,
  sunHazeUniforms,
  waterLightUniforms,
} from "../modern/outdoorAtmosphere";
import { settingsStore } from "../state/settingsStore";
import { GameEngine } from "./gameEngine";
import { installSceneLighting } from "./sceneLighting";
import { skySunUniforms, updateSkySun } from "../modern/skySun";
import {
  bindHorizonAtmosphere,
  bindTerrainSky,
  publishOutdoorSky,
} from "../modern/outdoorSky";
import { SkyRadiance } from "../modern/skyRadiance";

const fog = vi.hoisted(() => ({
  load: vi.fn(),
  install: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("../modern/volumetricFog", () => {
  fog.load();
  return { installVolumetricFog: fog.install };
});

it("preserves fog preferences in Classic and ignores an abandoned Modern load", async () => {
  const settings = settingsStore.getState();
  settingsStore.setState({
    graphicsMode: "classic",
    shadowedFog: true,
  });
  const engine = new GameEngine();
  const disconnect = engine.connect({
    scene: new Scene(),
    renderer: { shadowMap: { autoUpdate: false } } as WebGLRenderer,
    invalidate: vi.fn(),
    assetsLoading: () => false,
  });
  const stop = installSceneLighting(engine);
  fog.install.mockReturnValue(fog.dispose);
  try {
    expect(fog.load).not.toHaveBeenCalled();
    settingsStore.setState({ graphicsMode: "modern" });
    settingsStore.setState({ graphicsMode: "classic" });
    await vi.dynamicImportSettled();
    expect(fog.load).toHaveBeenCalledOnce();
    expect(fog.install).not.toHaveBeenCalled();
    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() => expect(fog.install).toHaveBeenCalledOnce());
    settingsStore.setState({ graphicsMode: "classic" });
    expect(fog.dispose).toHaveBeenCalledOnce();
    expect(settingsStore.getState()).toMatchObject({
      shadowedFog: true,
    });
  } finally {
    stop();
    disconnect();
    settingsStore.setState({
      ...settings,
      graphicsMode: settings.graphicsMode,
    });
  }
});

it("attenuates a low sun through mission haze and clears the tint between sky views", () => {
  const engine = { invalidate: vi.fn() };
  const settings = settingsStore.getState();
  const sun = sunHazeUniforms.atmosphereSunDirection.value;
  const originalSun = sun.clone();
  const air = sunHazeUniforms.solarAirTransmission.value;
  const sky = new SkyRadiance();
  sky.horizon = new Matrix3().set(0.8, 0, 0, 0.5, 0, 0, 0.2, 0, 0);
  sky.curve.value.y = 1;
  sky.fog = {
    enabled: true,
    visibleDistance: 300,
    fogDistance: 80,
    fogColor: new Color(),
    fogVolumes: [],
    fogLine: 0,
  };
  const cube = new CubeTexture();
  sky.setSource(cube);
  const stop = publishOutdoorSky(engine, cube, sky);
  try {
    settingsStore.setState({
      graphicsMode: "modern",
      skyRendering: "lit",
      horizonAtmosphere: 1,
      fogEnabledOverride: true,
    });
    sun.set(1, 0.2, 0).normalize();
    bindHorizonAtmosphere(engine);
    expect(air.r).toBeLessThan(1);
    expect(air.r).toBeGreaterThan(air.b);
    const dense = air.b;
    sky.fog.visibleDistance = 1200;
    bindHorizonAtmosphere(engine);
    expect(air.b).toBeGreaterThan(dense);
    sun.set(0, 1, 0);
    bindHorizonAtmosphere(engine);
    expect(air.toArray()).toEqual([1, 1, 1]);
    sun.set(1, 0.2, 0).normalize();
    sky.horizon = null;
    sky.curve.value.y = 0;
    bindHorizonAtmosphere(engine);
    expect(sunHazeUniforms.horizonStrength.value).toBe(0);
    expect(air.b).toBeLessThan(1);
    settingsStore.setState({ skyRendering: "exposure" });
    bindHorizonAtmosphere(engine);
    expect(air.toArray()).toEqual([1, 1, 1]);
  } finally {
    stop();
    cube.dispose();
    sun.copy(originalSun);
    bindHorizonAtmosphere();
    settingsStore.setState({
      ...settings,
      graphicsMode: settings.graphicsMode,
    });
  }
});

it("scales the visible disc and halo independently and applies the authored flare tint in linear light", () => {
  const daylight = new Color(0.5, 0.7, 1);
  const flare = {
    scale: 0.35,
    frontSize: 150,
    backSize: 900,
    intensity: 2,
    color: { r: 0.4, g: 0.8, b: 1, a: 0.25 },
  };
  try {
    updateSkySun(daylight, 0.5, flare);
    const radii = skySunUniforms.skySolarRadii.value;
    expect(radii.x).toBeCloseTo(0.00465 / 4, 7);
    expect(radii.y).toBeCloseTo(0.055);
    const expected = new Color(0.4, 0.8, 1)
      .convertSRGBToLinear()
      .multiply(daylight)
      .multiplyScalar(0.25);
    expect(skySunUniforms.skySolarColor.value).toEqual(expected);
    updateSkySun(daylight, 1, { ...flare, intensity: 0 });
    expect(skySunUniforms.skySolarColor.value.toArray()).toEqual([0, 0, 0]);
  } finally {
    updateSkySun(null);
  }
});

it("switches the active mission sun, updates its strengths and restores frozen classic shadows", () => {
  const game = gameEntityStore.getState();
  const settings = settingsStore.getState();
  const scene = new Scene();
  const renderer = { shadowMap: { autoUpdate: false } } as WebGLRenderer;
  const engine = new GameEngine();
  const disconnect = engine.connect({
    scene,
    renderer,
    invalidate: vi.fn(),
    assetsLoading: () => false,
  });
  const stop = installSceneLighting(engine);
  try {
    const sunData = sunFromGhost(1, {
      direction: { x: 0, y: 1, z: -1 },
      color: { r: 0.7, g: 0.5, b: 0.2, a: 1 },
      ambient: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
    });
    game.setAllEntities([
      { id: "sun", className: "Sun", renderType: "Sun", sunData },
    ]);
    const classic = scene.children.find((n) => n instanceof DirectionalLight)!;
    expect(sunHazeUniforms.hazeSunColor.value.toArray()).toEqual([0, 0, 0]);
    expect(classic.color.g).toBe(0.5);
    settingsStore.setState({ graphicsMode: "modern" });
    const sun = scene.children.find((n) => n instanceof SunLight)!;
    const sky = scene.children.find((n) => n instanceof AmbientLight)!;
    expect(scene.children).not.toContain(classic);
    expect(
      sun.position.distanceTo(new Vector3(-1, 1, 0).normalize()),
    ).toBeLessThan(1e-6);
    expect(sun.color).toEqual(new Color(0.7, 0.5, 0.2).convertSRGBToLinear());
    expect(sun.intensity).toBeCloseTo(Math.PI * 1.5);
    expect(skySunUniforms.skySolarColor.value).toEqual(
      sun.color.clone().multiplyScalar(1.5),
    );
    expect(sky.color).toEqual(new Color(0.1, 0.2, 0.3).convertSRGBToLinear());
    expect(sky.intensity).toBeCloseTo(Math.PI * 1.5);
    expect(sun.castShadow && renderer.shadowMap.autoUpdate).toBe(true);
    const sunShare = waterLightUniforms.waterSunShare;
    expect(sunShare.value).toBeGreaterThan(0);
    expect(sunShare.value).toBeLessThan(1);
    const originalShare = sunShare.value;
    settingsStore.setState({ skyStrength: 2 });
    expect(sunShare.value).toBeLessThan(originalShare);
    settingsStore.setState({ sunHazeStrength: 0.8, cloudShadowStrength: 0.9 });
    expect(sunHazeUniforms.atmosphereSunDirection.value).toEqual(sun.position);
    expect(sunHazeUniforms.hazeSunColor.value.r).toBeCloseTo(0.7);
    expect(cloudShadowUniforms.cloudShadowStrength.value).toBe(0.9);
    settingsStore.setState({
      sunStrength: 0.5,
      skyStrength: 1.5,
      shadowsEnabled: false,
    });
    expect(sun.intensity).toBeCloseTo(Math.PI / 2);
    expect(sky.intensity).toBeCloseTo(Math.PI * 1.5);
    expect(sun.castShadow || renderer.shadowMap.autoUpdate).toBe(false);
    expect(sunShare.value).toBe(0);
    expect(cloudShadowUniforms.cloudShadowStrength.value).toBe(0);
    expect(sunHazeUniforms.hazeSunColor.value.r).toBeCloseTo(0.7 * 0.8 * 0.5);
    game.deleteEntity("sun");
    expect(sun.intensity).toBe(0);
    expect(sunShare.value).toBe(0);
    expect(sunHazeUniforms.hazeSunColor.value.toArray()).toEqual([0, 0, 0]);
    settingsStore.setState({ shadowsEnabled: true });
    const night = { ...sunData, direction: { x: 0, y: 1, z: 1 } };
    game.setEntity({
      id: "sun",
      className: "Sun",
      renderType: "Sun",
      sunData: night,
    });
    expect(sunHazeUniforms.hazeSunColor.value.r).toBe(0);
    expect(skySunUniforms.skySolarColor.value.toArray()).toEqual([0, 0, 0]);
    expect(sunShare.value).toBe(0);
    expect(cloudShadowUniforms.cloudShadowStrength.value).toBe(0);
    game.setEntity({ id: "sun", className: "Sun", renderType: "Sun", sunData });
    settingsStore.setState({ graphicsMode: "classic" });
    expect(scene.children).toContain(classic);
    expect(scene.children).not.toContain(sun);
    expect(classic.intensity).toBe(1);
    expect(sunShare.value).toBeCloseTo(originalShare);
    expect(renderer.shadowMap.autoUpdate).toBe(false);
  } finally {
    stop();
    disconnect();
    settingsStore.setState({
      ...settings,
      graphicsMode: settings.graphicsMode,
    });
    gameEntityStore.setState(game);
  }
});

it("shares one directional lighting environment across terrain tiles on a solid-sky mission", () => {
  const engine = { invalidate: vi.fn() };
  const tiles = [new MeshStandardMaterial(), new MeshStandardMaterial()];
  const stop = bindTerrainSky(engine, tiles);
  const clearSky = publishOutdoorSky(engine, new Color(0.4, 0.4, 0.4));
  const probe = tiles[0].envMap as CubeTexture;
  const disposed = vi.fn();
  probe.addEventListener("dispose", disposed);
  expect(tiles[1].envMap).toBe(probe);
  const other = new MeshStandardMaterial();
  const stopOther = bindTerrainSky(engine, [other]);
  expect(other.envMap).toBe(probe);
  stopOther();
  expect(disposed).not.toHaveBeenCalled();
  other.dispose();
  const center = (face: number) => {
    const { width, height, data } = (probe.images[face] as DataTexture).image;
    return DataUtils.fromHalfFloat(
      (data as Uint16Array)[4 * (width * (height >> 1) + (width >> 1))],
    );
  };
  expect(center(2)).toBeGreaterThan(center(0));
  expect(center(0)).toBeGreaterThan(center(3));
  clearSky();
  expect(disposed).toHaveBeenCalledOnce();
  expect(tiles.map((tile) => tile.envMap)).toEqual([null, null]);
  stop();
  tiles.forEach((tile) => tile.dispose());
});
