import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BufferGeometry,
  Group,
  Mesh,
  PerspectiveCamera,
  Scene,
  ShaderMaterial,
  SpotLight,
  Texture,
  Vector3,
  WebGLRenderTarget,
  type BufferAttribute,
  type InstancedBufferGeometry,
  type InterleavedBufferAttribute,
  type WebGLRenderer,
} from "three";
import { SceneAssets } from "../assets/sceneAssets";
import { globalFogUniforms } from "../globalFogUniforms";
import * as particles from "../particles/particleRenderer";
import {
  LightningStrikeSimulation,
  MAX_LIGHTNING_AFTERGLOW,
} from "../weather/lightning";
import { timelineRandom } from "../stream/timelineRandom";
import type { LightningEntity, ShapeEntity } from "../state/gameEntityTypes";
import type {
  LightningConfig,
  LightningStrike,
  WeatherSound,
} from "../weather/types";
import { streamClock } from "../state/streamPlaybackStore";
import { TYPE_MASKS } from "../torqueScript/classHierarchy";
import type { EngineHost, GameEngine } from "./gameEngine";
import { effectLights } from "./effectLights";
import { FrameScheduler } from "./frameScheduler";
import { FramePriority } from "./framePriority";
import { invalidateShadows, registerShadowRenderer } from "./shadowControl";
import {
  bindStormAtmosphere,
  drawnStorm,
  stormSkyUniforms,
} from "../modern/stormAtmosphere";
import { createLightningView } from "./lightningView";
import { createModernLightning } from "../modern/modernLightning";
import {
  exploreLightningTarget,
  LightningEffects,
  lightningImpact,
  writeWeatherLightningGeometry,
} from "./lightningEffects";

const test = vi.hoisted(() => ({
  runtime: { state: { startTime: 0, datablocks: new Map() } },
  playback: {
    status: "playing",
    recording: null as null | {
      streamingPlayback: {
        worldGeneration: number;
        playbackRevision: number;
        lightningHistory: { events: LightningStrike[]; generation: number };
      };
    },
    seekNonce: 0,
    rate: 1,
  },
  world: {
    dataSource: "map",
    missionName: "storm",
    missionEntities: new Map(),
    streamEntities: new Map(),
  },
  settings: {
    audioEnabled: false,
    fogEnabled: true,
    modernLightning: false,
    shadowsEnabled: true,
  },
  modernImports: 0,
  beforeModernImport: undefined as (() => Promise<void>) | undefined,
  commandMap: false,
  worldPaused: false,
  soundGeneration: 0,
  audioCallbacks: [] as ((buffer: AudioBuffer) => void)[],
  audio: [] as {
    play: ReturnType<typeof vi.fn>;
    position: Vector3;
    parent: unknown;
  }[],
  bounds: new Map<
    string,
    { min: [number, number, number]; max: [number, number, number] }
  >(),
  exposed: new Set<string>(),
  hole: false,
  worldHit: null as null | {
    t: number;
    point: [number, number, number];
    source: "terrain" | "interior";
  },
  waterHit: null as null | { t: number; point: [number, number, number] },
  terrain: undefined as number | undefined,
  frozenCenter: undefined as [number, number, number] | undefined,
}));

type SettingsListener = (
  state: typeof test.settings,
  previous: typeof test.settings,
) => void;
const settingsListeners = new Set<SettingsListener>();

function setModernLightning(enabled: boolean) {
  const previous = test.settings;
  test.settings = { ...previous, modernLightning: enabled };
  for (const listener of settingsListeners) listener(test.settings, previous);
}

vi.mock("three", async (importOriginal) => {
  const original = await importOriginal<typeof import("three")>();
  class Audio extends original.Group {
    play = vi.fn();
    onEnded = vi.fn();
    constructor() {
      super();
      test.audio.push(this);
    }
    setBuffer() {
      return this;
    }
    setVolume() {
      return this;
    }
    setLoop() {
      return this;
    }
    setPlaybackRate() {
      return this;
    }
  }
  return { ...original, Audio };
});
vi.mock("../state/engineStore", () => ({
  engineStore: {
    getState: () => ({
      runtime: { runtime: test.runtime },
      playback: test.playback,
    }),
  },
  worldDeltaSec: (delta: number) =>
    !test.playback.recording
      ? delta
      : test.playback.status === "playing" && !test.worldPaused
        ? delta * test.playback.rate
        : 0,
}));
vi.mock("../state/gameEntityStore", () => ({
  gameEntityStore: { getState: () => test.world },
  isStreamingSource: (source: string) => source === "demo" || source === "live",
  selectSkyData: () => ({
    fogColor: { r: 0.1, g: 0.2, b: 0.3 },
    visibleDistance: 500,
  }),
}));
vi.mock("../state/settingsStore", () => ({
  settingsStore: {
    getState: () => test.settings,
    subscribe(listener: SettingsListener) {
      settingsListeners.add(listener);
      return () => settingsListeners.delete(listener);
    },
  },
}));
vi.mock("../modern/lightningRenderer", async (importOriginal) => {
  test.modernImports++;
  await test.beforeModernImport?.();
  return importOriginal<typeof import("../modern/lightningRenderer")>();
});
vi.mock("../state/commandCircuitStore", () => ({
  commandCircuitStore: { getState: () => ({ active: test.commandMap }) },
}));
vi.mock("../loaders", () => ({
  audioToUrl: (filename: string) => filename,
  optionalTextureUrl: (path: string) => `/base/${path}`,
}));
vi.mock("../particles/particleRenderer", () => ({
  getParticleTexture: () => new Texture(),
  particleTexturesReady: new Set(),
}));
vi.mock("../collision/worldCollision", () => ({
  castWorldRay: vi.fn(() => test.worldHit),
}));
vi.mock("../collision/waterLevel", () => ({
  castWaterRay: vi.fn(() => test.waterHit),
}));
vi.mock("../collision/terrainCollision", () => ({
  terrainHeightAt: () => test.terrain,
  terrainHoleAt: () => test.hole,
  terrainTrianglesInBox: (
    _a: number,
    _b: number,
    _c: number,
    _d: number,
    out: number[],
  ) => out.push(-8, 0, -8, 8, 4, -8, 8, 8, 8),
}));
vi.mock("../collision/renderShapeRaycast", () => ({
  renderShapeRaycast: {
    lightningTargetExposed: (_from: unknown, _to: unknown, id: string) =>
      test.exposed.has(id),
  },
}));
vi.mock("../stream/shapeBounds", () => ({
  getShapeBounds: (name: string) => test.bounds.get(name),
  getShapeCenter: () => test.frozenCenter,
}));
vi.mock("./audioGraph", () => ({
  getAudioGraph: () => ({
    audioLoader: {},
    audioListener: {
      context: { state: "running" },
      getWorldPosition: (out: Vector3) => out.set(0, 0, 0),
    },
  }),
}));
vi.mock("./soundEffects", async () => {
  const { Audio } = await import("three");
  return {
    createPositionalAudio: () => new Audio({} as import("three").AudioListener),
    getCachedAudioBuffer: (
      _url: string,
      _loader: unknown,
      callback: (buffer: AudioBuffer) => void,
    ) => test.audioCallbacks.push(callback),
    getSoundGeneration: () => test.soundGeneration,
    getEffectiveSoundRate: () => 1,
    trackSound: vi.fn(),
    stopAndDetachSound: vi.fn((sound: Group) => sound.removeFromParent()),
  };
});

function config(overrides: Partial<LightningConfig> = {}): LightningConfig {
  return {
    position: [0, 0, 150],
    scale: [512, 512, 300],
    strikeWidth: 2.5,
    chanceToHitTarget: 0.5,
    strikeRadius: 20,
    boltStartRadius: 20,
    color: [1, 1, 1, 1],
    fadeColor: [0.1, 0.1, 1, 1],
    useFog: true,
    strikesPerMinute: 12,
    strikeTextures: ["lightning"],
    thunderSounds: [],
    ...overrides,
  };
}
function storm(lightning = config()): LightningEntity {
  return {
    id: "storm",
    className: "Lightning",
    renderType: "Lightning",
    lightning,
  };
}
function event(overrides: Partial<LightningStrike> = {}): LightningStrike {
  return {
    id: 1,
    time: 1,
    stormId: "storm",
    start: [0.5, 0.5],
    config: config(),
    ...overrides,
  };
}
function stream(events: LightningStrike[] = []) {
  test.world.dataSource = "demo";
  const source = {
    worldGeneration: 0,
    playbackRevision: 0,
    lightningHistory: { events, generation: 0 },
  };
  test.playback.recording = { streamingPlayback: source };
  return source;
}
const cleanups: (() => void)[] = [];
function harness(entity = storm()) {
  const scene = new Scene(),
    scheduler = new FrameScheduler();
  const camera = new PerspectiveCamera();
  const renderer = {
    domElement: Object.assign(new EventTarget(), { height: 720 }),
    shadowMap: {},
  } as WebGLRenderer;
  const views = new Map<string, { root: Group }>();
  const sceneAssets = new SceneAssets();
  const engine = {
    scheduler,
    invalidate: vi.fn(),
    sceneAssets,
    entities: { get: (id: string) => views.get(id) },
    cameras: { perspective: camera },
    onSceneAssetsRelease: () => () => {},
    withHost(start: (host: EngineHost) => () => void) {
      return start({
        scene,
        renderer,
      } as EngineHost);
    },
  } as unknown as GameEngine;
  const effects = new LightningEffects(engine);
  Object.assign(engine, { lightningEffects: effects });
  const uninstall = effects.install();
  const view = createLightningView(entity, engine);
  cleanups.push(() => {
    view.dispose();
    uninstall();
    sceneAssets.dispose();
  });
  return {
    effects,
    view,
    views,
    engine,
    camera,
    renderer,
    uninstall,
    frame(time: number, delta = 0.1) {
      streamClock.time = time;
      vi.setSystemTime(time * 1000);
      scheduler.run(FramePriority.PostCamera, {
        delta,
        elapsed: time,
        frame: 1,
        camera,
        scene,
        renderer,
      });
    },
    meshes: () =>
      effects.group.children.filter((child) => child instanceof Mesh) as Mesh[],
  };
}
function attributeValues(
  attribute: BufferAttribute | InterleavedBufferAttribute,
) {
  const values = [];
  for (let i = 0; i < attribute.count; i++)
    for (let j = 0; j < attribute.itemSize; j++)
      values.push(attribute.getComponent(i, j));
  return values;
}
function positions(mesh: Mesh) {
  return attributeValues(mesh.geometry.getAttribute("position"));
}
function sound(filename: string): WeatherSound {
  return {
    filename,
    is3D: true,
    isLooping: false,
    refDist: 20,
    maxDist: 5000,
    volume: 1,
  };
}
function finishAudio() {
  for (const callback of test.audioCallbacks.splice(0))
    callback({} as AudioBuffer);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => (resolve = finish));
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  test.runtime = { state: { startTime: 0, datablocks: new Map() } };
  test.playback = { status: "playing", recording: null, seekNonce: 0, rate: 1 };
  test.world = {
    dataSource: "map",
    missionName: "storm",
    missionEntities: new Map(),
    streamEntities: new Map(),
  };
  test.settings = {
    audioEnabled: false,
    fogEnabled: true,
    modernLightning: false,
    shadowsEnabled: true,
  };
  test.commandMap = test.worldPaused = false;
  test.soundGeneration = 0;
  test.audio = [];
  test.audioCallbacks = [];
  test.bounds.clear();
  test.exposed.clear();
  test.worldHit = test.waterHit = null;
  test.terrain = undefined;
  test.hole = false;
  test.frozenCenter = undefined;
  streamClock.time = 0;
  streamClock.matchEndedAtSec = null;
});
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
});

describe("lightning view/source ownership", () => {
  it("keeps classic lightning while loading and ignores an import after disable or detach", async () => {
    stream([event({ targetPosition: [12, 21, 37] })]);
    test.playback.status = "paused";
    const world = harness();
    const detached = harness();
    const withoutStorm = harness();
    withoutStorm.view.dispose();
    world.frame(1.25);
    expect(world.meshes()[0].geometry.hasAttribute("boltColor")).toBe(true);
    expect(test.modernImports).toBe(0);

    const started = deferred();
    const release = deferred();
    test.beforeModernImport = () => {
      started.resolve();
      return release.promise;
    };
    try {
      setModernLightning(true);
      await started.promise;
      world.frame(1.25);
      expect(world.meshes()[0].geometry.hasAttribute("boltColor")).toBe(true);
      detached.uninstall();
      setModernLightning(false);
      const invalidations = vi.mocked(world.engine.invalidate).mock.calls
        .length;
      const detachedInvalidations = vi.mocked(detached.engine.invalidate).mock
        .calls.length;
      release.resolve();
      await vi.dynamicImportSettled();
      expect(test.modernImports).toBe(1);
      expect(world.engine.invalidate).toHaveBeenCalledTimes(invalidations);
      expect(detached.engine.invalidate).toHaveBeenCalledTimes(
        detachedInvalidations,
      );
      expect(detached.effects.group.children).toHaveLength(0);
      expect(withoutStorm.effects.group.children).toHaveLength(0);

      setModernLightning(true);
      const detachedWhileEnabled = harness();
      detachedWhileEnabled.uninstall();
      const lastInvalidation = vi.mocked(detachedWhileEnabled.engine.invalidate)
        .mock.calls.length;
      await vi.dynamicImportSettled();
      expect(detachedWhileEnabled.engine.invalidate).toHaveBeenCalledTimes(
        lastInvalidation,
      );
      world.frame(1.25);
      expect(world.meshes()[0].geometry.hasAttribute("filamentEnergy")).toBe(
        true,
      );
    } finally {
      release.resolve();
      test.beforeModernImport = undefined;
    }
  });

  it("keeps a replacement storm's active strike when the old view is disposed", () => {
    stream([event()]);
    const world = harness();
    const replacement = world.effects.add(storm());
    try {
      world.frame(1.36);
      const mesh = world.meshes()[0];
      expect(mesh).toBeDefined();
      world.view.dispose();
      world.frame(1.37);
      expect(world.meshes()).toEqual([mesh]);
    } finally {
      replacement.dispose();
    }
  });

  it("uses only server strike events in demo and live mode", () => {
    const source = stream(),
      world = harness();
    world.frame(0);
    world.frame(100, 100);
    expect(world.meshes()).toHaveLength(0);
    test.world.dataSource = "live";
    world.frame(101);
    expect(world.meshes()).toHaveLength(0);
    source.lightningHistory.events.push(event({ time: 101 }));
    world.frame(101.1);
    expect(world.meshes()).toHaveLength(1);
    world.frame(101.2);
    expect(world.meshes()).toHaveLength(1);
  });

  it("freezes pause, rebuilds a stable seek pose, and disposes expired ribbons", () => {
    stream([event()]);
    test.playback.status = "paused";
    const world = harness();
    world.frame(1.36);
    const before = positions(world.meshes()[0]);
    expect(before.length).toBeGreaterThan(0);
    world.frame(1.36);
    expect(positions(world.meshes()[0])).toEqual(before);
    const geometry = world.meshes()[0].geometry;
    const dispose = vi.spyOn(geometry, "dispose");
    test.playback.status = "seeking";
    test.playback.seekNonce++;
    world.frame(1.36);
    expect(dispose).toHaveBeenCalledOnce();
    expect(world.meshes()).toHaveLength(0);
    test.playback.status = "paused";
    world.frame(1.36);
    expect(positions(world.meshes()[0])).toEqual(before);
    test.playback.status = "playing";
    vi.mocked(world.engine.invalidate).mockClear();
    world.frame(2.61);
    expect(world.meshes()).toHaveLength(0);
    expect(world.engine.invalidate).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "uses native strike audio across a graphics toggle (modernLightning starts %s)",
    async (modern) => {
      setModernLightning(modern);
      const source = stream();
      test.settings.audioEnabled = true;
      const lightning = config({
        strikeSound: sound("impact"),
        thunderSounds: [sound("thunder")],
      });
      const world = harness(storm(lightning));
      await vi.dynamicImportSettled();
      world.frame(0);
      source.lightningHistory.events.push(
        event({
          targetPosition: [990, 0, 0],
          config: lightning,
        }),
      );
      world.frame(1);
      finishAudio();
      expect(test.audio).toHaveLength(1);
      expect(test.audio[0].position.toArray()).toEqual([0, 0, 990]);
      expect(test.audio[0].play).toHaveBeenCalledOnce();
      setModernLightning(!modern);
      await vi.dynamicImportSettled();
      world.frame(1.25);
      expect(test.audioCallbacks).toHaveLength(0);
      world.frame(2.61);
      expect(world.meshes().filter((m) => m.visible)).toHaveLength(
        modern ? 0 : 1,
      );
      world.frame(3.1);
      expect(world.meshes()).toHaveLength(0);
      test.playback.status = "paused";
      world.frame(4);
      expect(test.audioCallbacks).toHaveLength(0);
      test.playback.status = "playing";
      world.frame(4);
      finishAudio();
      expect(test.audio).toHaveLength(2);
      expect(test.audio[1].position.toArray()).toEqual([0, 0, 0]);
      world.frame(4.1);
      finishAudio();
      expect(test.audio).toHaveLength(2);
    },
  );

  it.each(["demo", "live"])(
    "plays fresh %s thunder whose delay elapsed before the first rendered frame",
    (dataSource) => {
      const source = stream();
      test.world.dataSource = dataSource;
      test.settings.audioEnabled = true;
      const lightning = config({ thunderSounds: [sound("thunder")] });
      const world = harness(storm(lightning));
      world.frame(0.99);
      source.lightningHistory.events.push(
        event({ config: lightning, targetPosition: [12, 0, 0] }),
      );
      world.frame(1.05, 0.06);
      finishAudio();
      expect(test.audio).toHaveLength(1);
      expect(test.audio[0].play).toHaveBeenCalledOnce();

      world.frame(1.1, 0.05);
      finishAudio();
      expect(test.audio).toHaveLength(1);
    },
  );

  it.each(["seek", "generation", "stopAll", "dispose", "pause"])(
    "rejects an async sound after %s before another rendered frame",
    (change) => {
      const source = stream();
      test.settings.audioEnabled = true;
      const world = harness();
      world.frame(0);
      source.lightningHistory.events.push(
        event({ config: config({ strikeSound: sound("impact") }) }),
      );
      world.frame(1);
      expect(test.audioCallbacks).toHaveLength(1);
      if (change === "seek") test.playback.seekNonce++;
      if (change === "generation") source.worldGeneration++;
      if (change === "stopAll") test.soundGeneration++;
      if (change === "dispose") world.view.dispose();
      if (change === "pause") test.playback.status = "paused";
      finishAudio();
      expect(test.audio).toHaveLength(0);
    },
  );

  it("honors a non-positional impact profile without distance culling", () => {
    const source = stream();
    test.settings.audioEnabled = true;
    const world = harness();
    world.frame(0);
    source.lightningHistory.events.push(
      event({
        targetPosition: [10000, 0, 0],
        config: config({
          strikeSound: { ...sound("impact2d"), is3D: false, maxDist: 1 },
        }),
      }),
    );
    world.frame(1);
    finishAudio();
    expect(test.audio).toHaveLength(1);
    expect(test.audio[0].play).toHaveBeenCalledOnce();
  });

  it("does not replay impact or already-due thunder when opening a paused seek", () => {
    const lightning = config({
      strikeSound: sound("impact"),
      thunderSounds: [sound("thunder")],
    });
    stream([event({ config: lightning, targetPosition: [12, 0, 0] })]);
    test.playback.status = "paused";
    test.settings.audioEnabled = true;
    const world = harness(storm(lightning));
    world.frame(1.05);
    test.playback.status = "playing";
    world.frame(1.1);
    finishAudio();
    expect(test.audio).toHaveLength(0);
  });

  it("uses observer world position for thunder and hides ribbons in command circuit", () => {
    const source = stream();
    test.settings.audioEnabled = true;
    const lightning = config({ thunderSounds: [sound("thunder")] });
    const world = harness(storm(lightning)),
      parent = new Group();
    parent.position.z = 990;
    parent.add(world.camera);
    world.frame(0);
    source.lightningHistory.events.push(event({ config: lightning }));
    world.frame(1.36);
    test.commandMap = true;
    world.frame(2);
    expect(world.effects.group.visible).toBe(false);
    expect(test.audioCallbacks).toHaveLength(0);
    world.frame(4);
    finishAudio();
    expect(test.audio).toHaveLength(1);
    test.commandMap = false;
    world.frame(4.1);
    expect(world.effects.group.visible).toBe(true);
  });

  it("runs explore cadence and consumes each explicit script request once", () => {
    const entity = storm(config({ strikesPerMinute: 187.5 }));
    const world = harness(entity);
    world.frame(0, 0);
    world.frame(0.32, 0.32);
    expect(world.meshes()).toHaveLength(0);
    world.frame(0.352, 0.032);
    expect(world.meshes()).toHaveLength(1);
    world.view.update!({
      ...entity,
      lightningRequests: [
        { sequence: 1, time: 0.353 },
        { sequence: 2, time: 0.353 },
      ],
    });
    world.frame(0.36, 0.008);
    expect(world.meshes()).toHaveLength(3);
    world.frame(0.37, 0.01);
    expect(world.meshes()).toHaveLength(3);
  });

  it("pins the GPU channel to the recorded target and rebuilds the same flash on a paused seek or mode change", async () => {
    const hit: [number, number, number] = [12, 21, 37];
    stream([event({ targetPosition: hit })]);
    setModernLightning(true);
    test.playback.status = "paused";
    const world = harness();
    await vi.dynamicImportSettled();
    const native = LightningStrikeSimulation.fromEvent(event(), hit);
    const time =
      1 + Math.min(...native.bolts.map((bolt) => bolt.renderTime)) + 0.012;
    world.frame(time);
    const mesh = world.meshes()[0];
    const center = mesh.geometry.getAttribute("position"),
      channel = mesh.geometry.getAttribute("channel");
    const i = Array.from({ length: channel.count }, (_, i) => i).find(
      (i) => channel.getY(i) === 1 && channel.getZ(i) === 1,
    )!;
    expect(new Vector3().fromBufferAttribute(center, i).toArray()).toEqual([
      21, 37, 12,
    ]);
    const light = world.effects.group.children.find(
      (o) => o instanceof SpotLight,
    ) as SpotLight;
    expect(light.target.position.toArray()).toEqual([21, 37, 12]);
    expect(light.castShadow).toBe(true);
    const intensity = light.intensity;
    const energy = attributeValues(
      mesh.geometry.getAttribute("filamentEnergy"),
    );
    expect(intensity).toBeGreaterThan(0);
    world.camera.position.set(12, 34, 56);
    world.frame(time);
    expect(mesh.geometry.getAttribute("position")).toBe(center);
    const sky = stormSkyUniforms(world.engine);
    expect(sky.stormFlashCount.value).toBe(1);
    test.commandMap = true;
    world.frame(time);
    expect(sky.stormFlashCount.value).toBe(0);
    test.commandMap = false;
    setModernLightning(false);
    world.frame(time);
    expect(world.meshes()[0].geometry.hasAttribute("boltColor")).toBe(true);
    expect(light.parent).toBeNull();
    setModernLightning(true);
    test.playback.seekNonce++;
    world.frame(time);
    expect(positions(world.meshes()[0])).toEqual(attributeValues(center));
    expect(
      attributeValues(
        world.meshes()[0].geometry.getAttribute("filamentEnergy"),
      ),
    ).toEqual(energy);
    const restoredLight = world.effects.group.children.find(
      (o) => o instanceof SpotLight,
    ) as SpotLight;
    expect(restoredLight.intensity).toBe(intensity);
    world.frame(3.1);
    expect(world.meshes()).toHaveLength(0);
    expect(sky.stormFlashCount.value).toBe(0);
  });

  it("fires three paths at their retail times and keeps the plasma trace after the world flash", async () => {
    const authored = new Texture();
    const texture = vi
      .spyOn(particles, "getParticleTexture")
      .mockReturnValue(authored);
    particles.particleTexturesReady.add(authored);
    try {
      const hit: [number, number, number] = [5, 10, 30];
      const c = config({
        strikeWidth: 6,
        boltStartRadius: 71,
        strikeTextures: ["custom", "unused"],
        fadeColor: [0, 0.6, 0, 1],
      });
      const e = event({ id: 23, config: c, targetPosition: hit });
      const native = new LightningStrikeSimulation(
        c,
        hit,
        timelineRandom(e.id, e.time, ...hit),
      );
      const bolts = native.bolts.sort((a, b) => a.renderTime - b.renderTime);
      const entity = storm(c);
      stream([e]);
      test.playback.status = "paused";
      setModernLightning(true);
      const world = harness(entity);
      await vi.dynamicImportSettled();
      world.frame(e.time + bolts[0].renderTime + 0.012);
      const mesh = world.meshes()[0];
      const u = (mesh.material as ShaderMaterial).uniforms;
      expect(u.strokeStarts.value.toArray()).toEqual(
        bolts.map((b) => b.renderTime),
      );
      const vertex = mesh.geometry.getAttribute("position");
      const channel = mesh.geometry.getAttribute("channel");
      const sky = stormSkyUniforms(world.engine);
      const swizzle = ([x, y, z]: number[]) => new Vector3(y, z, x);
      const cloud = swizzle(bolts[0].primary.major[0].point);
      const source = sky.stormFlashSource.value[0];
      expect([source.x, source.y, source.z]).toEqual(cloud.toArray());
      expect(sky.stormFlashFoot.value[0]).toEqual(swizzle(hit));
      const starts: number[][] = [],
        contacts: number[][] = [];
      const filament = mesh.geometry.getAttribute("filamentEnergy");
      const trunkEnergy: number[] = [],
        forkEnergy: number[] = [];
      let forkWidth = 0;
      for (let j = 0; j < vertex.count; j += 3) {
        (channel.getW(j) < 0 ? trunkEnergy : forkEnergy).push(filament.getX(j));
        if (channel.getY(j) === 0)
          starts.push(new Vector3().fromBufferAttribute(vertex, j).toArray());
        if (channel.getW(j) === -1 && channel.getY(j) === 1)
          contacts.push(new Vector3().fromBufferAttribute(vertex, j).toArray());
        if (channel.getW(j) >= 0)
          forkWidth = Math.max(forkWidth, channel.getX(j));
      }
      expect(starts).toEqual(
        bolts.map((b) =>
          swizzle(b.primary.major[0].point).toArray().map(Math.fround),
        ),
      );
      expect(contacts).toEqual([swizzle(hit).toArray()]);
      for (const profile of [trunkEnergy, forkEnergy])
        expect(Math.max(...profile) / Math.min(...profile)).toBeGreaterThan(
          1.8,
        );
      expect(forkWidth).toBeGreaterThan(0);
      expect(forkWidth).toBeLessThan(c.strikeWidth / 2);
      // Measure the side forks separately from the three major routes.
      const indices = mesh.geometry.getIndex()!;
      let sideways = 0,
        vertical = 0;
      for (let j = 0; j < indices.count; j += 12) {
        const from = indices.getX(j),
          to = indices.getX(j + 2);
        if (channel.getW(from) < 0) continue;
        sideways += Math.hypot(
          vertex.getX(to) - vertex.getX(from),
          vertex.getZ(to) - vertex.getZ(from),
        );
        vertical += Math.abs(vertex.getY(to) - vertex.getY(from));
      }
      expect(sideways).toBeGreaterThan(2 * vertical);
      expect(channel.getX(0)).toBeLessThan(c.strikeWidth);
      expect(texture).toHaveBeenLastCalledWith(
        "custom",
        world.engine.sceneAssets,
      );
      expect(u.boltTexture.value).toBe(authored);
      expect(u.hasTexture.value).toBe(true);
      expect(u.fogRange.value).toBeGreaterThan(0);
      world.view.update!({
        ...entity,
        lightning: { ...c, strikeTextures: ["replacement"], useFog: false },
      });
      world.frame(1.85);
      expect(texture).toHaveBeenLastCalledWith(
        "replacement",
        world.engine.sceneAssets,
      );
      expect(u.fogRange.value).toBe(0);
      expect(u.fadeColor.value.toArray()).toEqual([0, 0.6, 0]);
      expect(sky.stormFlashCount.value).toBe(0);
      expect(mesh.visible).toBe(true);
      // A silent strike can be reconstructed while only its hot core remains.
      const tail =
        e.time + bolts[2].renderTime + MAX_LIGHTNING_AFTERGLOW - 0.01;
      setModernLightning(false);
      world.frame(tail);
      expect(world.meshes()).toHaveLength(0);
      setModernLightning(true);
      world.frame(tail);
      expect(world.meshes()[0].visible).toBe(true);
      test.playback.seekNonce++;
      world.frame(tail);
      const restored = world.meshes()[0];
      expect(restored.visible).toBe(true);
      expect(positions(restored)).toEqual(attributeValues(vertex));
      expect(sky.stormFlashCount.value).toBe(0);
      world.frame(
        e.time + bolts[2].renderTime + MAX_LIGHTNING_AFTERGLOW + 0.01,
      );
      expect(world.meshes().filter((m) => m.visible)).toHaveLength(0);
    } finally {
      texture.mockRestore();
      particles.particleTexturesReady.delete(authored);
      authored.dispose();
    }
  });

  it("replays occasional weaker surges on one major route and resets pooled materials", () => {
    const hit: [number, number, number] = [5, 10, 30];
    let material: ShaderMaterial | undefined;
    // These event seeds exercise a double surge, a quiet strike and a single surge.
    for (const [id, count] of [
      [11, 2],
      [1, 0],
      [4, 1],
    ]) {
      const e = event({
        id,
        targetPosition: hit,
        config: config({ color: [1, 0, 0, 1] }),
      });
      const bolt = createModernLightning(e, hit, material);
      material = bolt.mesh.material;
      const { channelSurge, strokeStarts } = material.uniforms;
      expect(channelSurge.value.y).toBe(0);
      expect([1, 2, 4]).toContain(channelSurge.value.x);
      const peaks: { age: number; strength: number }[] = [];
      let previous = 0;
      for (let ms = 0; ms <= 700; ms++) {
        const age = ms / 1000;
        bolt.update(age, e.config, 720, 0);
        const strength = channelSurge.value.y;
        if (strength > 0 && previous === 0) {
          expect(age).toBeGreaterThan(strokeStarts.value.z + 0.04);
          peaks.push({ age, strength });
        }
        if (strength > previous) peaks[peaks.length - 1] = { age, strength };
        previous = strength;
      }
      expect(peaks).toHaveLength(count);
      if (count) {
        const peak = peaks[count - 1];
        expect(peak.strength).toBeLessThan(0.65);
        if (count === 2) expect(peak.strength).toBeLessThan(peaks[0].strength);
        const sample = () => bolt.update(peak.age, e.config, 720, 0);
        bolt.update(peak.age - 0.008, e.config, 720, 0);
        const previousTint = material.uniforms.hotColor.value.g;
        const power = sample();
        // Shared tint on the other red channels continues cooling through the peak.
        expect(material.uniforms.hotColor.value.g).toBeLessThan(previousTint);
        const sky = bolt.skyEnergy;
        bolt.update(0, e.config, 720, 0);
        expect(sample()).toBe(power);
        expect(bolt.skyEnergy).toBe(sky);
        expect(channelSurge.value.y).toBe(peak.strength);
      }
      bolt.mesh.geometry.dispose();
    }
    material?.dispose();
  });

  it("replays dimmer flashes in the cloud after the last return stroke", async () => {
    const hit: [number, number, number] = [5, 10, 30];
    const e = event({ targetPosition: hit });
    stream([e]);
    setModernLightning(true);
    test.playback.status = "paused";
    const world = harness(),
      sky = stormSkyUniforms(world.engine);
    await vi.dynamicImportSettled();
    const times = LightningStrikeSimulation.fromEvent(e, hit).bolts.map(
      (b) => e.time + b.renderTime,
    );
    const last = Math.max(...times);
    const brightness = () =>
      sky.stormFlashCount.value ? sky.stormFlashColor.value[0].r : 0;
    world.frame(Math.min(...times) + 0.009);
    const mainPeak = brightness();
    const mainExposure = sky.stormSkyExposure.value;
    expect(mainExposure).toBeGreaterThan(1);
    const light = world.effects.group.children.find(
      (o): o is SpotLight => o instanceof SpotLight,
    )!;
    const echoes: { time: number; peak: number }[] = [];
    let lit = false;
    for (let frame = 0; frame < 100; frame++) {
      const time = last + 0.27 + frame / 120;
      world.frame(time);
      const value = brightness();
      if (value > 0.02) {
        if (!lit) echoes.push({ time, peak: value });
        const echo = echoes[echoes.length - 1];
        if (value > echo.peak) Object.assign(echo, { time, peak: value });
      }
      lit = value > 0.02;
    }
    expect(echoes).toHaveLength(2);
    expect(echoes[0].peak).toBeLessThan(mainPeak / 3);
    expect(echoes[1].peak).toBeLessThan(echoes[0].peak);
    expect(brightness()).toBe(0);
    test.playback.seekNonce++;
    world.frame(echoes[1].time);
    expect(brightness()).toBe(echoes[1].peak);
    const echoExposure = sky.stormSkyExposure.value;
    expect(echoExposure).toBeGreaterThan(1);
    expect(echoExposure).toBeLessThan(mainExposure);
    world.camera.position.x += 1500;
    world.frame(echoes[1].time);
    expect(sky.stormSkyExposure.value).toBeGreaterThan(1);
    expect(sky.stormSkyExposure.value).toBeLessThan(echoExposure);
    world.camera.position.x -= 1500;
    world.frame(echoes[1].time);
    expect(sky.stormSkyExposure.value).toBe(echoExposure);
    expect(light.intensity).toBe(0);
    expect(world.effects.castingShadows).toBe(false);
    expect(world.effects.needsShadowCasters).toBe(false);
    // During this pulse the illuminated haze is up at one real cloud entry.
    const entry = sky.stormCloudStrokes.value
      .slice(0, 3)
      .find((p) => p.w > 0.99)!;
    expect(entry).toBeDefined();
    expect(
      sky.stormFlashFoot.value[0].distanceTo(
        new Vector3(entry.x, entry.y, entry.z),
      ),
    ).toBeLessThan(0.01);
    // A tenth of a second past the last peak, only a dim tail is left.
    world.frame(echoes[1].time + 0.1);
    const tailFraction = (sky.stormSkyExposure.value - 1) / (echoExposure - 1);
    expect(tailFraction).toBeGreaterThan(0.1);
    expect(tailFraction).toBeLessThan(0.4);
    world.frame(echoes[1].time + 0.19);
    expect(sky.stormSkyExposure.value).toBe(1);
    world.view.update!({
      ...storm(),
      lightning: config({ color: [1, 1, 1, 0] }),
    });
    world.frame(echoes[1].time);
    expect(brightness()).toBe(echoes[1].peak);
    expect(sky.stormSkyExposure.value).toBe(echoExposure);
  });

  it.each([
    {
      strike: [9000, 0, 0, 0],
      fade: [900, 0, 0, 0],
      rgb: [1, 0, 0],
      tail: [1, 0, 0],
    },
    {
      strike: [0, 1, 0, 1_000_000],
      fade: [0, 1, 1, 10_000],
      rgb: [0, 1, 0],
      tail: [0, 1, 1],
    },
  ] as const)(
    "renders Azoth's $strike emitter through the strike and fade in both modes",
    async ({ strike, fade, rgb, tail }) => {
      const c = config({ color: [...strike], fadeColor: [...fade] });
      const hit: [number, number, number] = [5, 10, 30];
      const e = event({ config: c, targetPosition: hit });
      const [bolt] = LightningStrikeSimulation.fromEvent(e, hit).bolts;
      const peak = bolt.renderTime + 0.008;
      bolt.update(peak);
      expect(bolt.lines(c, false)[0].color).toEqual([...rgb, 1]);
      bolt.update(0.4);
      const faded = bolt.lines(c, false)[0].color;
      expect(faded.slice(0, 3)).toEqual(tail);
      expect(faded[3]).toBeGreaterThan(0);
      expect(faded[3]).toBeLessThan(1);

      stream([e]);
      setModernLightning(true);
      test.playback.status = "paused";
      const world = harness(storm(c));
      await vi.dynamicImportSettled();
      world.frame(e.time + peak);
      const mesh = world.meshes()[0];
      expect(mesh.visible).toBe(true);
      const u = (mesh.material as ShaderMaterial).uniforms;
      expect(u.strikeColor.value.toArray()).toEqual(rgb);
      expect(u.fadeColor.value.toArray()).toEqual(tail);
      expect(
        stormSkyUniforms(world.engine).stormSkyExposure.value,
      ).toBeGreaterThan(1);
      expect(
        world.effects.group.children.some(
          (light) => light instanceof SpotLight && light.intensity > 0,
        ),
      ).toBe(true);
    },
  );

  it("carries all three pulses to the same hit through seeded separate or joined channels", () => {
    const hit: [number, number, number] = [5, 10, 30];
    const impact = [10, 30, 5];
    const counts = new Set<number>(),
      widths = new Set<number>();
    for (let id = 1; id <= 16; id++) {
      const e = event({ id, targetPosition: hit });
      const bolt = createModernLightning(e, hit);
      const geometry = bolt.mesh.geometry;
      const vertex = geometry.getAttribute("position");
      const channel = geometry.getAttribute("channel");
      const route = geometry.getAttribute("route");
      const paths: number[][] = [[], [], []];
      for (let j = 0; j < vertex.count; j += 3) {
        const owner = -1 - channel.getW(j);
        if (owner >= 0) paths[owner].push(j);
      }
      const point = (j: number) => new Vector3().fromBufferAttribute(vertex, j);
      const { channelPose, strokeStarts } = bolt.mesh.material.uniforms;
      bolt.update(strokeStarts.value.z + 0.1, e.config, 720, 0);
      const finalPose = channelPose.value.clone();
      let grounded = 0,
        received = 0;
      paths.forEach((path, i) => {
        expect(path.length).toBeGreaterThan(1);
        const start = path[0],
          end = path[path.length - 1];
        expect(route.getX(start)).toBe(1 << i);
        expect(route.getY(end)).toBe(0);
        if (channel.getY(end) === 1) {
          expect(point(end).toArray()).toEqual(impact);
          const mask = route.getX(end);
          const lastStroke = mask & 4 ? 2 : mask & 2 ? 1 : 0;
          bolt.update(
            strokeStarts.value.getComponent(lastStroke) + 0.03,
            e.config,
            720,
            0,
          );
          for (let j = 0; j < 3; j++) {
            if (mask & (1 << j))
              expect(channelPose.value.getComponent(j)).toBe(
                finalPose.getComponent(i),
              );
          }
          grounded++;
          received |= route.getX(end);
        } else {
          const parent = paths
            .slice(0, i)
            .flat()
            .find((j) => point(j).equals(point(end)));
          expect(parent).toBeDefined();
          expect(route.getX(parent!) & (1 << i)).toBe(1 << i);
        }
      });
      expect(received).toBe(7);
      counts.add(grounded);
      widths.add(channel.getX(0));
      geometry.dispose();
      bolt.mesh.material.dispose();
    }
    expect([...counts].sort()).toEqual([1, 2, 3]);
    expect(Math.min(...widths)).toBeLessThan(config().strikeWidth * 0.52);
    expect(Math.max(...widths)).toBeGreaterThan(config().strikeWidth * 0.72);
  });

  it("gives each airborne fork two competing tips attached to a conducting trunk", () => {
    const hit: [number, number, number] = [5, 10, 30];
    const bolt = createModernLightning(event({ id: 23 }), hit);
    try {
      const g = bolt.mesh.geometry;
      const pos = g.getAttribute("position"),
        path = g.getAttribute("channel"),
        route = g.getAttribute("route");
      const trunks = new Map<string, number>();
      const forks = new Map<
        number,
        { mask: number; tips: Set<number>; rootY: number; top: number }
      >();
      for (let i = 0; i < pos.count; i += 3) {
        const owner = path.getW(i);
        const mask = route.getX(i),
          travel = route.getY(i),
          tip = route.getZ(i),
          handoff = route.getW(i);
        const key =
          (owner < 0 ? -1 - owner : owner) +
          ":" +
          [pos.getX(i), pos.getY(i), pos.getZ(i)].join(",");
        if (owner < 0) {
          expect([travel, tip, handoff]).toEqual([0, 0, 0]);
          trunks.set(key, mask);
        } else if (handoff > 0) {
          if (travel === 0) {
            expect(trunks.get(key)).toBe(mask);
            expect(Math.abs(tip)).toBe(0);
            forks.set(handoff, {
              mask,
              tips: new Set(),
              rootY: pos.getY(i),
              top: pos.getY(i),
            });
          }
          const fork = forks.get(handoff)!;
          expect(mask).toBe(fork.mask);
          fork.tips.add(Math.sign(tip));
          fork.top = Math.max(fork.top, pos.getY(i));
        }
      }
      expect(forks.size).toBeGreaterThanOrEqual(3);
      for (const { tips } of forks.values())
        expect(tips).toEqual(new Set([-1, 0, 1]));
      expect([...forks.values()].some((f) => f.top > f.rootY + 1)).toBe(true);
    } finally {
      bolt.mesh.geometry.dispose();
      bolt.mesh.material.dispose();
    }
  });

  it("raises the odds and lateral reach of forks independently with height and start radius", () => {
    function sample(height: number, boltStartRadius: number) {
      const c = config({
        position: [0, 0, height / 2],
        scale: [15, 15, height],
        boltStartRadius,
      });
      let totalReach = 0,
        lowForks = 0;
      const counts = Array.from({ length: 40 }, (_, id) => {
        const bolt = createModernLightning(
          event({ id, time: 10, config: c }),
          [0, 0, 0],
        );
        const g = bolt.mesh.geometry;
        const p = g.getAttribute("position"),
          route = g.getAttribute("route");
        const roots = new Map<number, Vector3>();
        const point = new Vector3();
        let reach = 0,
          hasLowFork = false;
        for (let j = 0; j < p.count; j += 3) {
          const fork = route.getW(j);
          if (!fork) continue;
          point.fromBufferAttribute(p, j);
          if (route.getY(j) === 0) roots.set(fork, point.clone());
          const root = roots.get(fork)!;
          const lateral = Math.hypot(point.x - root.x, point.z - root.z);
          reach = Math.max(reach, lateral);
          if (
            root.y > 0.12 * height &&
            root.y < 0.39 * height &&
            lateral > 0.045 * height &&
            root.y - point.y > 0.035 * height &&
            point.y > 0
          )
            hasLowFork = true;
        }
        totalReach += reach / height;
        if (hasLowFork) lowForks++;
        // Each open ribbon has one more cross section than strip segments.
        const count = p.count / 3 - g.index!.count / 12;
        g.dispose();
        bolt.mesh.material.dispose();
        return count;
      });
      return { counts, totalReach, lowForks };
    }
    const compact = sample(80, 1);
    // A substantial minority of the strikes have a descending fork low on
    // the trunk even with a small authored start radius.
    expect(compact.lowForks).toBeGreaterThanOrEqual(10);
    expect(compact.lowForks).toBeLessThan(30);
    for (const storm of [sample(400, 1), sample(80, 60)]) {
      const gained = storm.counts.filter(
        (count, i) => count > compact.counts[i],
      );
      expect(gained.length).toBeGreaterThan(0);
      expect(storm.counts.some((count, i) => count === compact.counts[i])).toBe(
        true,
      );
      expect(storm.totalReach).toBeGreaterThan(compact.totalReach);
    }
  });

  it("reuses shadow depth when a surge takes over on a shared channel", async () => {
    // At 199 ms the first return overtakes the second stroke on their common trunk.
    stream([event({ id: 303, targetPosition: [5, 10, 30] })]);
    setModernLightning(true);
    const world = harness();
    await vi.dynamicImportSettled();
    world.frame(1.198);
    const light = world.effects.group.children.find(
      (o): o is SpotLight => o instanceof SpotLight,
    )!;
    const position = light.position.clone(),
      intensity = light.intensity;
    light.shadow.map = new WebGLRenderTarget(1, 1);
    light.shadow.needsUpdate = false;
    world.frame(1.199);
    expect(light.position).toEqual(position);
    expect(light.intensity).toBeGreaterThan(intensity);
    expect(world.effects.needsShadowCasters).toBe(false);
  });

  it("refreshes cached flash depth for streamed geometry and reuses the bolt material on the next strike", async () => {
    const source = stream([event()]);
    setModernLightning(true);
    const world = harness();
    await vi.dynamicImportSettled();
    const release = registerShadowRenderer(world.renderer);
    try {
      world.frame(1.26);
      const material = world.meshes()[0].material as ShaderMaterial;
      const dispose = vi.spyOn(material, "dispose");
      const light = world.effects.group.children.find(
        (o) => o instanceof SpotLight,
      ) as SpotLight;
      // Stand in for the completed WebGL shadow pass.
      light.shadow.map = new WebGLRenderTarget(1, 1);
      light.shadow.needsUpdate = false;
      world.frame(1.26);
      expect(world.effects.needsShadowCasters).toBe(false);
      invalidateShadows();
      world.frame(1.26);
      expect(world.effects.needsShadowCasters).toBe(true);
      world.frame(3);
      expect(world.meshes()).toHaveLength(0);
      expect(dispose).not.toHaveBeenCalled();
      source.lightningHistory.events.push(
        event({ id: 2, time: 3, targetPosition: [4, 5, 6] }),
      );
      world.frame(3.26);
      expect(world.meshes()[0].material).toBe(material);
      expect(light.target.position.toArray()).toEqual([5, 6, 4]);
      world.view.dispose();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });

  it("keeps both sets of cloud entries and ground lights when strikes overlap in one storm volume", async () => {
    const west = event({ id: 11, targetPosition: [-80, -10, 12] });
    const east = event({ id: 12, targetPosition: [90, 40, 17] });
    stream([west, east]);
    setModernLightning(true);
    const world = harness();
    await vi.dynamicImportSettled();
    world.frame(1.26);
    const sky = stormSkyUniforms(world.engine);
    expect(new Set(world.meshes().map((m) => m.material)).size).toBe(2);
    const lights = world.effects.group.children.filter(
      (o): o is SpotLight => o instanceof SpotLight,
    );
    expect(lights.filter((light) => light.intensity > 0)).toHaveLength(2);
    expect(sky.stormFlashCount.value).toBe(2);
    for (const e of [west, east]) {
      const [x, y, z] = e.targetPosition!;
      const slot = sky.stormFlashFoot.value.findIndex((p) =>
        p.equals(new Vector3(y, z, x)),
      );
      expect(slot).toBeGreaterThanOrEqual(0);
      const strokes = sky.stormCloudStrokes.value.slice(3 * slot, 3 * slot + 3);
      const native = LightningStrikeSimulation.fromEvent(
        e,
        e.targetPosition!,
      ).bolts.sort((a, b) => a.renderTime - b.renderTime);
      strokes.forEach((p, i) => {
        const [a, b, c] = native[i].primary.major[0].point;
        expect([p.x, p.y, p.z]).toEqual([b, c, a]);
        expect(p.w).toBeGreaterThan(0);
      });
      expect(strokes.reduce((sum, p) => sum + p.w, 0)).toBeCloseTo(1, 10);
    }
    world.frame(2.4);
    expect(sky.stormFlashCount.value).toBe(0);
    expect(
      lights.every(
        (light) =>
          light.intensity === 0 && light.parent === world.effects.group,
      ),
    ).toBe(true);
    world.view.dispose();
    expect(lights.every((light) => light.parent === null)).toBe(true);
  });

  it("reserves the two flash slots for visible sources even when a dark storm is closer", async () => {
    const source = stream();
    setModernLightning(true);
    const world = harness(storm(config({ color: [0, 0, 0, 1] })));
    await vi.dynamicImportSettled();
    source.lightningHistory.events.push(event({ targetPosition: [1, 1, 1] }));
    world.frame(1.24);
    const sky = stormSkyUniforms(world.engine);
    expect(world.effects.castingShadows).toBe(false);
    expect(sky.stormFlashCount.value).toBe(0);
    expect(sky.stormSkyExposure.value).toBe(1);
    expect(world.meshes()[0].visible).toBe(true); // The blue afterimage still draws.

    for (const [id, distance, brightness] of [
      [2, 2, 0.01],
      [3, 30, 1],
      [4, 40, 1],
    ]) {
      const entity = {
        ...storm(config({ color: [brightness, 0, 0, 1] })),
        id: String(id),
      };
      world.effects.add(entity);
      source.lightningHistory.events.push(
        event({
          id,
          stormId: entity.id,
          config: entity.lightning,
          targetPosition: [distance, 0, 0],
        }),
      );
    }
    world.frame(1.24);
    const targets = world.effects.group.children
      .filter(
        (light): light is SpotLight =>
          light instanceof SpotLight && light.intensity > 0,
      )
      .map((light) => light.target.position.z);
    expect(targets.sort()).toEqual([30, 40]);
    expect(sky.stormFlashCount.value).toBe(2);
    expect(sky.stormFlashFoot.value.map((foot) => foot.z).sort()).toEqual([
      30, 40,
    ]);
  });

  it("lights both simultaneous Pandemonium-style storms, then releases their light and sky state", async () => {
    const second = { ...storm(), id: "east" };
    const west = event({ id: 1, targetPosition: [-520, 25, 100] });
    const east = event({
      id: 2,
      stormId: second.id,
      targetPosition: [510, -40, 120],
    });
    stream([west, east]);
    test.playback.status = "paused";
    setModernLightning(true);
    const world = harness();
    await vi.dynamicImportSettled();
    const other = world.effects.add(second);
    try {
      world.frame(1.26);
      const lights = world.effects.group.children.filter(
        (o): o is SpotLight => o instanceof SpotLight,
      );
      expect(lights.filter((l) => l.intensity > 0)).toHaveLength(2);
      expect(lights.map((l) => l.target.position.toArray())).toEqual(
        expect.arrayContaining([
          [25, 100, -520],
          [-40, 120, 510],
        ]),
      );
      bindStormAtmosphere(world.engine);
      expect(drawnStorm.stormFlashCount.value).toBe(2);
      expect(drawnStorm.stormSkyExposure.value).toBeGreaterThan(1);
      bindStormAtmosphere();
      expect(drawnStorm.stormFlashCount.value).toBe(0);
      expect(drawnStorm.stormSkyExposure.value).toBe(1);
      other.dispose();
      world.frame(1.26);
      expect(stormSkyUniforms(world.engine).stormFlashCount.value).toBe(1);
      test.settings.shadowsEnabled = false;
      world.frame(1.26);
      expect(world.effects.castingShadows).toBe(false);
      expect(stormSkyUniforms(world.engine).stormFlashCount.value).toBe(1);
    } finally {
      other.dispose();
      bindStormAtmosphere();
    }
  });

  it("reads current storm colours and fog while preserving a bolt's captured geometry", () => {
    stream([event()]);
    test.playback.status = "paused";
    const entity = storm(),
      world = harness(entity);
    world.frame(1.2);
    const mesh = world.meshes()[0],
      before = positions(mesh);
    expect(before.length).toBeGreaterThan(0);
    const lightning = config({
      color: [0.2, 0.3, 0.4, 0.5],
      fadeColor: [0.6, 0.7, 0.8, 0.9],
      strikeWidth: 999,
      useFog: false,
    });
    world.view.update!({ ...entity, lightning });
    world.frame(1.2);
    expect(positions(mesh)).toEqual(before);
    expect(
      Array.from(mesh.geometry.getAttribute("boltColor").array).slice(0, 4),
    ).toEqual(Array.from(new Float32Array([0.2, 0.3, 0.4, 1])));
    expect(
      (mesh.material as import("three").ShaderMaterial).uniforms.useFog.value,
    ).toBe(false);
    // Every bolt has passed its delay+fade threshold by age 0.6s.
    test.playback.status = "playing";
    for (const time of [1.25, 1.3, 1.4, 1.5, 1.6]) world.frame(time);
    expect(
      Array.from(mesh.geometry.getAttribute("boltColor").array).slice(0, 3),
    ).toEqual(Array.from(new Float32Array(lightning.fadeColor.slice(0, 3))));
  });
});

describe("native lightning endpoints and ribbons", () => {
  it("keeps the event's captured target pose when a seek has moved the current entity", () => {
    const world = harness(),
      root = new Group();
    root.position.set(1000, 2000, 3000);
    world.views.set("target", { root });
    test.world.streamEntities.set("target", {
      renderType: "Shape",
      shapeName: "generator",
    });
    const strike = event({
      targetId: "target",
      targetTransform: { shapeName: "generator", position: [10, 20, 30] },
    });
    expect(lightningImpact(strike, world.engine)).toEqual([10, 20, 30]);
    test.frozenCenter = [11, 22, 33];
    expect(lightningImpact(strike, world.engine)).toEqual([11, 22, 33]);
    expect(
      lightningImpact({ ...strike, targetPosition: [5, 6, 7] }, world.engine),
    ).toEqual([5, 6, 7]);
  });

  it("applies mission fog to the scorch and plume even when the bolt opts out", async () => {
    const e = event({ config: config({ useFog: false }) });
    test.worldHit = { source: "terrain", t: 0.4, point: [4, 7, 3] };
    setModernLightning(true);
    stream([e]);
    const world = harness(storm(e.config));
    await vi.dynamicImportSettled();
    world.frame(e.time + 0.3);
    for (const name of [
      "Lightning terrain scorch",
      "Lightning contact plume",
    ]) {
      const mesh = world.effects.group.getObjectByName(name) as Mesh<
        BufferGeometry,
        ShaderMaterial
      >;
      expect(mesh.material.fog).toBe(true);
      expect(mesh.material.uniforms.fogVolumeData).toBe(
        globalFogUniforms.fogVolumeData,
      );
      expect(mesh.material.premultipliedAlpha).toBe(true);
    }
  });

  it("starts contact heat on the first return stroke and restores the same fading terrain scar after a seek", async () => {
    const e = event(),
      end: [number, number, number] = [4, 7, 3];
    test.worldHit = { source: "terrain", t: 0.4, point: end };
    setModernLightning(true);
    stream([e]);
    const world = harness();
    await vi.dynamicImportSettled();
    world.frame(e.time);
    const getContact = () =>
      world.effects.group.getObjectByName("Lightning contact");
    const contact = getContact()!;
    expect(contact.position.toArray()).toEqual([7, 3, 4]);
    expect(contact.visible).toBe(false);
    const contactLight = () =>
      [...effectLights()].find((light) => light.anchor === contact);
    expect(contactLight()).toBeUndefined();
    const first = Math.min(
      ...LightningStrikeSimulation.fromEvent(e, end).bolts.map(
        (b) => b.renderTime,
      ),
    );
    world.frame(e.time + first + 0.012);
    expect(contact.visible).toBe(true);
    const localLight = contactLight()!;
    expect(localLight.intensity).toBeGreaterThan(0.5);
    expect(localLight.fogged).toBe(true);
    expect(localLight.radius).toBeGreaterThan(24);
    expect(localLight.color.b).toBeGreaterThan(0.8);
    const mark = contact.getObjectByName("Lightning terrain scorch") as Mesh<
      BufferGeometry,
      ShaderMaterial
    >;
    expect(mark.geometry.hasAttribute("uv")).toBe(false);
    expect(positions(mark)).toEqual([-15, -3, -12, 1, 1, -12, 1, 5, 4]);
    function drawFade(mesh: typeof mark) {
      mesh.onBeforeRender(
        world.renderer,
        new Scene(),
        world.camera,
        mesh.geometry,
        mesh.material,
        new Group(),
      );
      return mesh.material.uniforms.fade.value as number;
    }
    expect(drawFade(mark)).toBe(1);
    const uvRotationScale =
      mark.material.uniforms.uvRotationScale.value.clone();
    const mask = mark.material.uniforms.mask.value;
    const releaseMask = vi.spyOn(mask, "dispose");
    const boltMaterial = world.meshes()[0].material;
    const spotlight = world.effects.group.children.find(
      (o): o is SpotLight => o instanceof SpotLight,
    )!;
    const shadowMap = (spotlight.shadow.map = new WebGLRenderTarget(1, 1));
    const dispose = vi.spyOn(mark.geometry, "dispose");
    test.commandMap = true;
    world.frame(e.time + 0.4);
    expect(world.effects.group.visible).toBe(false);
    test.commandMap = false;
    world.frame(e.time + 0.5);
    expect(getContact()).toBe(contact);
    expect(contactLight()!.radius).toBeLessThan(10);
    world.frame(e.time + 2.3);
    expect(world.meshes()).toHaveLength(0);
    const fadingOpacity = drawFade(mark);
    expect(fadingOpacity).toBeGreaterThan(0);
    expect(fadingOpacity).toBeLessThan(1);
    const buriedHeat = mark.material.uniforms.storedHeat.value;
    expect(buriedHeat).toBeGreaterThan(0);
    expect(mark.material.uniforms.afterglow.value).toBe(0);
    expect(contactLight()).toBeUndefined();
    // A paused seek directly into the fade needs neither a bolt mesh nor its material.
    test.playback.seekNonce++;
    world.frame(e.time + 2.3, 0);
    const restored = getContact()!.getObjectByName(
      "Lightning terrain scorch",
    ) as typeof mark;
    expect(restored).not.toBe(mark);
    expect(drawFade(restored)).toBe(fadingOpacity);
    expect(restored.material).toBe(mark.material);
    expect(restored.material.uniforms.mask.value).toBe(mask);
    expect(spotlight.parent).toBe(world.effects.group);
    expect(spotlight.shadow.map).toBe(shadowMap);
    expect(spotlight.intensity).toBe(0);
    expect(restored.material.uniforms.storedHeat.value).toBe(buriedHeat);
    world.frame(e.time + 5.2);
    expect(drawFade(restored)).toBeLessThan(fadingOpacity);
    expect(restored.material.uniforms.storedHeat.value).toBe(0);
    expect(
      getContact()!.getObjectByName("Lightning contact plume")?.visible,
    ).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(effectLights().has(localLight)).toBe(false);
    expect(restored.material.uniforms.uvRotationScale.value).toEqual(
      uvRotationScale,
    );
    expect(world.meshes()).toHaveLength(0);
    setModernLightning(false);
    world.frame(e.time + 5.2, 0);
    expect(getContact()).toBeUndefined();
    setModernLightning(true);
    world.frame(e.time + 9.8);
    expect(getContact()).toBeDefined();
    world.frame(e.time + 10);
    expect(getContact()).toBeUndefined();
    test.playback.seekNonce++;
    world.frame(e.time + 0.3, 0);
    expect(world.meshes()[0].material).toBe(boltMaterial);
    expect(releaseMask).not.toHaveBeenCalled();
    world.view.dispose();
    expect(releaseMask).toHaveBeenCalledOnce();
  });

  it("sets the shared particle range per draw for water, fresh impacts and lingering smoke", async () => {
    const source = stream([event({ targetPosition: [3, 4, 6] })]);
    setModernLightning(true);
    const world = harness();
    await vi.dynamicImportSettled();
    world.frame(1.3);
    test.waterHit = { t: 0.3, point: [3, 4, 9] };
    source.lightningHistory.events.push(event({ id: 2, time: 3 }));
    world.frame(3.25);
    const plumes = world.effects.group.getObjectsByProperty(
      "name",
      "Lightning contact plume",
    ) as Mesh<InstancedBufferGeometry, ShaderMaterial>[];
    expect(plumes).toHaveLength(2);
    expect(plumes[0].geometry).toBe(plumes[1].geometry);
    function range(mesh: (typeof plumes)[number]) {
      mesh.onBeforeRender(
        world.renderer,
        new Scene(),
        world.camera,
        mesh.geometry,
        mesh.material,
        new Group(),
      );
      return [
        mesh.geometry.instanceCount,
        mesh.material.uniforms.firstInstance.value,
      ];
    }
    expect(range(plumes[0])).toEqual([7, 24]);
    expect(range(plumes[1])).toEqual([1, 31]);
    expect(range(plumes[0])).toEqual([7, 24]);
    source.lightningHistory.events.push(
      event({ id: 3, time: 3.1, targetPosition: [3, 4, 6] }),
    );
    world.frame(3.35);
    const fresh = world.effects.group.getObjectsByProperty(
      "name",
      "Lightning contact plume",
    )[2] as (typeof plumes)[number];
    expect(range(fresh)).toEqual([32, 0]);
  });

  it("carries the authored fade hue through the contact and the scorch until the plasma cools", async () => {
    const c = config({ fadeColor: [0, 0.6, 0, 0] });
    const e = event({ config: c }),
      end: [number, number, number] = [4, 7, 3];
    test.worldHit = { source: "terrain", t: 0.4, point: end };
    setModernLightning(true);
    stream([e]);
    const world = harness(storm(c));
    await vi.dynamicImportSettled();
    const starts = LightningStrikeSimulation.fromEvent(e, end).bolts.map(
      (b) => b.renderTime,
    );
    const last = Math.max(...starts),
      age = last + 1.06;
    const contact = () =>
      world.effects.group.getObjectByName("Lightning contact")!;
    function sample(name: string) {
      const mesh = contact().getObjectByName(name) as Mesh<
        BufferGeometry,
        ShaderMaterial
      >;
      mesh.onBeforeRender(
        world.renderer,
        new Scene(),
        world.camera,
        mesh.geometry,
        mesh.material,
        new Group(),
      );
      const u = mesh.material.uniforms;
      return {
        tint: u.burnTint.value.toArray(),
        glow: u.afterglow.value as number,
      };
    }
    world.frame(e.time + age);
    const plume = sample("Lightning contact plume");
    expect(plume.glow).toBeGreaterThan(0.025);
    expect(plume.tint).toEqual([0, 1, 0]);
    expect(sample("Lightning terrain scorch")).toEqual(plume);
    expect(stormSkyUniforms(world.engine).stormFlashCount.value).toBe(0);
    test.playback.seekNonce++;
    world.frame(e.time + age, 0);
    expect(sample("Lightning contact plume")).toEqual(plume);
    // Azoth's out-of-range red and zero authored alpha are valid T2 draw inputs.
    world.view.update!({
      ...storm(c),
      lightning: { ...c, fadeColor: [900, 0, 0, 0] },
    });
    world.frame(e.time + age, 0);
    expect(sample("Lightning terrain scorch").tint).toEqual([1, 0, 0]);
    world.frame(e.time + last + MAX_LIGHTNING_AFTERGLOW - 0.1);
    expect(sample("Lightning contact plume").glow).toBeGreaterThan(0);
    world.frame(e.time + last + MAX_LIGHTNING_AFTERGLOW + 0.001);
    expect(sample("Lightning terrain scorch").glow).toBe(0);
  });

  it.each(["target", "roof", "water", "hole"] as const)(
    "keeps the terrain beneath a %s hit clear",
    async (surface) => {
      const point: [number, number, number] = [3, 4, 6];
      const e = event(surface === "target" ? { targetPosition: point } : {});
      if (surface === "roof" || surface === "water")
        test.worldHit = {
          source: surface === "roof" ? "interior" : "terrain",
          t: 0.6,
          point,
        };
      if (surface === "water") test.waterHit = { t: 0.3, point: [3, 4, 9] };
      test.terrain = 2;
      test.hole = surface === "hole";
      setModernLightning(true);
      stream([e]);
      const world = harness();
      await vi.dynamicImportSettled();
      world.frame(e.time + 0.27);
      const group = world.effects.group;
      expect(group.getObjectByName("Lightning terrain scorch")).toBeUndefined();
      const contact = group.getObjectByName("Lightning contact");
      if (surface === "hole") expect(contact).toBeUndefined();
      else
        expect(contact?.position.toArray()).toEqual([
          4,
          surface === "water" ? 9 : 6,
          3,
        ]);
      world.frame(e.time + 1.2);
      expect(!!group.getObjectByName("Lightning contact")).toBe(
        surface === "target" || surface === "roof",
      );
    },
  );

  it("chooses the nearest static/water hit and falls back to terrain height", () => {
    const world = harness();
    test.worldHit = { t: 0.6, point: [0, 0, 120], source: "interior" };
    test.waterHit = { t: 0.4, point: [0, 0, 180] };
    expect(lightningImpact(event(), world.engine)).toEqual([0, 0, 180]);
    test.worldHit.t = 0.2;
    expect(lightningImpact(event(), world.engine)).toEqual([0, 0, 120]);
    test.worldHit = test.waterHit = null;
    test.terrain = 45;
    expect(lightningImpact(event(), world.engine)).toEqual([0, 0, 45]);
  });

  it("selects the highest exposed damageable target in the square radius and honors native probability", () => {
    const world = harness();
    test.bounds.set("generator", { min: [-1, -1, -1], max: [1, 1, 1] });
    test.runtime.state.datablocks.set("GeneratorData", {
      _isDatablock: true,
      dynamictype: TYPE_MASKS.GeneratorObjectType,
    });
    for (const [id, height] of [
      ["low", 20],
      ["high", 30],
      ["covered", 40],
    ] as const) {
      const entity: ShapeEntity = {
        id,
        className: "StaticShape",
        renderType: "Shape",
        shapeName: "generator",
        dataBlock: "GeneratorData",
      };
      test.world.missionEntities.set(id, entity);
      const root = new Group();
      root.position.y = height;
      world.views.set(id, { root });
    }
    test.exposed.add("low");
    test.exposed.add("high");
    expect(
      exploreLightningTarget(
        config({ chanceToHitTarget: 0.4 }),
        [0.5, 0.5],
        () => 0.4,
        world.engine,
      ),
    ).toEqual({ targetId: "high", targetPosition: [0, 0, 30] });
    expect(
      exploreLightningTarget(
        config({ chanceToHitTarget: 0.4 }),
        [0.5, 0.5],
        () => 0.401,
        world.engine,
      ),
    ).toEqual({});
    expect(
      exploreLightningTarget(config(), [0, 0], () => 0, world.engine),
    ).toEqual({});
  });

  it("uploads native centrelines and signed widths and reuses their strip topology", () => {
    const geometry = new BufferGeometry();
    const line = {
      points: [
        [0, 0, 0],
        [0, 0, 10],
      ] as [number, number, number][],
      u: [0, 1],
      width: 2,
      color: [1, 0.5, 0.25, 0.7] as [number, number, number, number],
    };
    writeWeatherLightningGeometry(geometry, [line]);
    expect(Array.from(geometry.getAttribute("position").array)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 10, 0,
    ]);
    expect(Array.from(geometry.getAttribute("edge").array)).toEqual([
      0, 10, 0, -1, 0, 10, 0, 1, 0, 10, 0, -1, 0, 10, 0, 1,
    ]);
    expect(Array.from(geometry.getAttribute("uv").array)).toEqual([
      0, 1, 0, 0, 1, 1, 1, 0,
    ]);
    expect(Array.from(geometry.getIndex()!.array)).toEqual([0, 1, 2, 2, 1, 3]);
    const dispose = vi.spyOn(geometry, "dispose");
    const index = geometry.getIndex()!;
    const version = index.version;
    writeWeatherLightningGeometry(geometry, [line]);
    expect(geometry.getIndex()).toBe(index);
    expect(index.version).toBe(version);
    expect(dispose).not.toHaveBeenCalled();
    writeWeatherLightningGeometry(geometry, [line, line]);
    expect(dispose).toHaveBeenCalledOnce();
    geometry.dispose();
  });
});
