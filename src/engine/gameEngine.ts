import {
  DefaultLoadingManager,
  LoadingManager,
  type Camera,
  type Quaternion,
  type Scene,
  type Vector3,
  type WebGLRenderer,
} from "three";
import { createStore } from "zustand/vanilla";
import { createRainPreviewStore } from "../state/rainPreview";
import { FramePriority } from "./framePriority";
import { FrameScheduler, type FrameContext } from "./frameScheduler";
import { TickClock } from "./tickClock";
import { InputQueue } from "./inputQueue";
import { CameraRig } from "./cameraRig";
import { EntityViewRegistry } from "./entityViews";
import { createCameraView, createWayPointView } from "./markerViews";
import { createForceFieldView } from "./forceFieldView";
import { createAudioEmitterView } from "./audioEmitterView";
import { createParticleEmissionDummyView } from "./particleEmissionDummyView";
import { AmbientParticles } from "./ambientParticles";
import { createPrecipitationView } from "./precipitationView";
import { createLightningView } from "./lightningView";
import { LightningEffects } from "./lightningEffects";
import { createInteriorView } from "./interiorView";
import { createTerrainView } from "./terrainView";
import { createWaterView } from "./waterView";
import { createSkyView } from "./skyView";
import { createPlayerView, createShapeView } from "./shapeViews";
import type { Cleanup } from "./storeReaction";
import type { StreamSnapshot } from "../stream/types";
import type { ClipCameraTransition, ClipSample } from "../../relay/clipTypes";
import { renderShapeRaycast } from "../collision/renderShapeRaycast";
import { createLogger } from "../logger";
import { runOwnedCleanups } from "./runOwnedCleanups";
import { retainHtmlTexture } from "../assets/htmlTextures";
import { bindSceneAssets, SceneAssets } from "../assets/sceneAssets";

const log = createLogger("GameEngine");

const weaponPoseBatch = {
  stage: FramePriority.WeaponPose,
  run: (callbacks: () => void) =>
    renderShapeRaycast.withWeaponRetractionBatch(callbacks),
};

/** What renders the engine's scene (see mountEngineCanvas). */
export interface EngineHost {
  renderer: WebGLRenderer;
  scene: Scene;
  /** Render another frame even when the loop only renders on demand. */
  invalidate(): void;
  /** Whether three's loaders are busy (asset downloads in flight). */
  assetsLoading(): boolean;
}

/** Runs inside the scene's render, after its matrices are updated. */
export type RenderHook = (
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
) => void;

/** A system started with withHost, and its cleanup for the current host. */
interface HostUser {
  start: (host: EngineHost) => Cleanup;
  binding?: {
    connection: HostConnection;
    active: boolean;
    cleanup: Cleanup;
  };
}

interface HostConnection {
  host: EngineHost;
  disconnect(): void;
}

/** Opt-in features, read once from the page URL. */
export interface EngineFeatures {
  /** Player chest physics. */
  jiggle: boolean;
}

/**
 * The game canvas's runtime, independent of React: the frame scheduler
 * its systems run on, the tick clock, and the hooks around each render
 * of the scene. One per canvas; mountEngineCanvas runs its frames.
 */
export class GameEngine {
  readonly scheduler = new FrameScheduler();
  readonly ticks = new TickClock();
  readonly rainPreview = createRainPreviewStore();
  readonly audioRecovery = createStore<{ enableSound: (() => void) | null }>(
    () => ({ enableSound: null }),
  );
  /** Camera input reported this frame, for the input consumer. */
  readonly input = new InputQueue();
  readonly cameras = new CameraRig();
  /** The game's entities, as engine-drawn views. */
  readonly entities = new EntityViewRegistry({
    Camera: createCameraView,
    WayPoint: createWayPointView,
    ForceFieldBare: createForceFieldView,
    AudioEmitter: createAudioEmitterView,
    ParticleEmissionDummy: createParticleEmissionDummyView,
    Precipitation: createPrecipitationView,
    Lightning: createLightningView,
    InteriorInstance: createInteriorView,
    TerrainBlock: createTerrainView,
    WaterBlock: createWaterView,
    Sky: createSkyView,
    Shape: createShapeView,
    Player: createPlayerView,
  });
  /** The frame in progress (or the last one, between frames). */
  frame: FrameContext | null = null;
  /** The clip view chosen for the current frame, before player animation. */
  clipCameraSample: ClipSample | null = null;
  clipCameraTransition: {
    from: ClipCameraTransition;
    fraction: number;
    aimFraction: number;
    origin?: { position: Vector3; quaternion: Quaternion };
  } | null = null;
  /** The stream's resolved follow pose for that clip frame, if available. */
  clipFollowCamera: {
    position: Vector3;
    quaternion: Quaternion;
    orbitTransition?: boolean;
  } | null = null;
  /** Follow camera data produced by the stream before clip capture. */
  recordingOrbitDistance: number | undefined;
  /** True at the follow eye, false while transitioning to or from it. */
  recordingFollowEye: boolean | undefined;
  /** The playing stream's latest snapshot, every tick (the store's
   *  published snapshot can lag it while assets load). */
  readonly streamSnapshot: { current: StreamSnapshot | null } = {
    current: null,
  };
  /** Readiness of the recorded source's opening resource window. */
  recordedResourcesReady?: () => boolean;
  private frameCount = 0;
  private host: EngineHost | null = null;
  private connection?: HostConnection;
  private connectionRequest = 0;
  private readonly hostUsers = new Set<HostUser>();
  private frameStartHooks: readonly (() => void)[] = [];
  private frameEndHooks: readonly (() => void)[] = [];
  private beforeRenderHooks: readonly RenderHook[] = [];
  private afterRenderHooks: readonly RenderHook[] = [];
  private sceneAssetOwner?: { assets: SceneAssets; manager: LoadingManager };
  private readonly sceneAssetReleaseHooks = new Set<() => void>();

  readonly ambientParticles: AmbientParticles;
  readonly lightningEffects: LightningEffects;

  readonly features: EngineFeatures;

  constructor(features: EngineFeatures = { jiggle: false }) {
    this.features = features;
    this.ambientParticles = new AmbientParticles(this);
    this.lightningEffects = new LightningEffects(this);
    this.scheduler.add(FramePriority.Tick, (frame) =>
      this.ticks.advance(frame.delta),
    );
  }

  invalidate(): void {
    this.host?.invalidate();
  }

  assetsLoading(): boolean {
    return this.host?.assetsLoading() ?? false;
  }

  private getSceneAssetOwner() {
    if (!this.sceneAssetOwner) {
      const assets = new SceneAssets(() => this.currentHost?.renderer);
      const manager = new LoadingManager();
      // Keep scene work visible to the existing canvas loading observer.
      manager.resolveURL = (url) => DefaultLoadingManager.resolveURL(url);
      manager.getHandler = (file) => DefaultLoadingManager.getHandler(file);
      manager.itemStart = (url) => DefaultLoadingManager.itemStart(url);
      manager.itemEnd = (url) => DefaultLoadingManager.itemEnd(url);
      manager.itemError = (url) => DefaultLoadingManager.itemError(url);
      bindSceneAssets(manager, assets);
      this.sceneAssetOwner = { assets, manager };
    }
    return this.sceneAssetOwner;
  }

  get sceneAssets(): SceneAssets {
    return this.getSceneAssetOwner().assets;
  }

  get assetLoadingManager(): LoadingManager {
    return this.getSceneAssetOwner().manager;
  }

  /** Release render pools that could still hold objects from the old scene. */
  onSceneAssetsRelease(release: () => void): () => void {
    this.sceneAssetReleaseHooks.add(release);
    return () => this.sceneAssetReleaseHooks.delete(release);
  }

  /** Called after old entity views detach and before new views acquire assets. */
  releaseSceneAssets(): void {
    const owner = this.sceneAssetOwner;
    this.sceneAssetOwner = undefined;
    runOwnedCleanups([
      ...this.sceneAssetReleaseHooks,
      () => owner?.assets.dispose(),
    ]);
  }

  /**
   * Attach the engine to what renders it, routing the scene's render
   * callbacks through the engine's render hooks. Systems started with
   * withHost run for each host while it's connected; the returned
   * function disconnects it, cleaning them up.
   */
  connect(host: EngineHost): () => void {
    const request = ++this.connectionRequest;
    this.connection?.disconnect();
    // A previous owner's cleanup may synchronously connect a newer host.
    if (request !== this.connectionRequest) return () => {};
    this.host = host;
    const { scene } = host;
    const before = scene.onBeforeRender;
    const after = scene.onAfterRender;
    scene.onBeforeRender = (...args: Parameters<Scene["onBeforeRender"]>) => {
      before.apply(scene, args);
      const [renderer, , camera] = args;
      for (const hook of this.beforeRenderHooks) hook(renderer, scene, camera);
    };
    scene.onAfterRender = (...args: Parameters<Scene["onAfterRender"]>) => {
      const [renderer, , camera] = args;
      for (const hook of this.afterRenderHooks) hook(renderer, scene, camera);
      after.apply(scene, args);
    };
    const connection: HostConnection = { host, disconnect: () => {} };
    connection.disconnect = () => {
      if (this.connection !== connection) return;
      const bindings = [...this.hostUsers].map(
        (user) => [user, user.binding] as const,
      );
      this.connection = undefined;
      this.host = null;
      scene.onBeforeRender = before;
      scene.onAfterRender = after;
      runOwnedCleanups(
        bindings.map(([user, binding]) => () => {
          if (binding?.connection === connection)
            this.stopHostUser(user, binding);
        }),
      );
    };
    this.connection = connection;
    try {
      for (const user of [...this.hostUsers])
        this.startHostUser(user, connection);
    } catch (error) {
      connection.disconnect();
      throw error;
    }
    return connection.disconnect;
  }

  private stopHostUser(user: HostUser, binding = user.binding): void {
    if (!binding?.active) return;
    if (user.binding === binding) user.binding = undefined;
    binding.active = false;
    const cleanup = binding.cleanup;
    binding.cleanup = undefined;
    cleanup?.();
  }

  private startHostUser(user: HostUser, connection: HostConnection): void {
    if (this.connection !== connection || !this.hostUsers.has(user)) return;
    this.stopHostUser(user);
    if (this.connection !== connection || !this.hostUsers.has(user)) return;
    const binding = { connection, active: true, cleanup: undefined as Cleanup };
    user.binding = binding;
    const cleanup = user.start(connection.host) || undefined;
    if (binding.active && this.connection === connection)
      binding.cleanup = cleanup;
    else cleanup?.();
  }

  /**
   * Run `start` whenever the engine has a renderer and scene (now, if it
   * already does), cleaning up when that host disconnects. The returned
   * function stops it, running its cleanup.
   */
  withHost(start: (host: EngineHost) => Cleanup): () => void {
    const user: HostUser = { start };
    this.hostUsers.add(user);
    try {
      if (this.connection) this.startHostUser(user, this.connection);
    } catch (error) {
      this.hostUsers.delete(user);
      this.stopHostUser(user);
      throw error;
    }
    return () => {
      this.hostUsers.delete(user);
      this.stopHostUser(user);
    };
  }

  /** Prepare a view's assets for each connected host. Releasing the view or
   * disconnecting its host prevents further preparation/installation; shared
   * asset requests keep running for other owners. Installed view resources are
   * cleaned up before a replacement host starts its preparation. */
  prepareWithHost<T>(
    load: (host: EngineHost, signal: AbortSignal) => T | PromiseLike<T>,
    install: (value: T, host: EngineHost) => Cleanup,
    onError?: (error: unknown) => void,
  ): () => void {
    return this.withHost((host) => {
      const controller = new AbortController();
      const { signal } = controller;
      let cleanup: Cleanup;
      const failed = (error: unknown) => {
        if (signal.aborted) return;
        try {
          if (onError) onError(error);
          else log.error("Host preparation failed: %o", error);
        } catch (error) {
          log.error("Host preparation observer failed: %o", error);
        }
      };
      // Publish the host cleanup before calling user code: even a synchronous
      // load may release its view or disconnect the renderer reentrantly.
      void Promise.resolve()
        .then(async () => {
          if (signal.aborted) return;
          const value = await load(host, signal);
          if (signal.aborted) return;
          const installed = install(value, host);
          // Installation can synchronously release its own owner.
          if (signal.aborted) installed?.();
          else cleanup = installed;
        })
        .catch(failed);
      return () => {
        controller.abort();
        cleanup?.();
        cleanup = undefined;
      };
    });
  }

  /** Reuse installed image bindings when their resolved sources stay the same. */
  prepareTextureWithHost<T>(
    load: (
      host: EngineHost,
      signal: AbortSignal,
      textures: SceneAssets,
    ) => T | PromiseLike<T>,
    install: (value: T, host: EngineHost) => Cleanup,
    onError?: (error: unknown) => void,
    getUrls?: () => readonly string[],
    retainTexture = retainHtmlTexture,
  ): () => void {
    let currentAssets: SceneAssets;
    let currentUrls: readonly string[] | undefined;
    let ready = false;
    return this.sceneAssets.bindTextures(
      (textures) => {
        currentAssets = textures;
        currentUrls = getUrls?.();
        return this.prepareWithHost(
          (host, signal) => load(host, signal, currentAssets),
          (value, host) => {
            const cleanup = install(value, host);
            ready = true;
            return () => {
              ready = false;
              cleanup?.();
            };
          },
          onError,
        );
      },
      getUrls &&
        ((nextAssets) => {
          const nextUrls = getUrls();
          const retained = nextUrls
            .map((url) => retainTexture(url, nextAssets))
            .every(Boolean);
          if (
            !ready ||
            !retained ||
            !currentUrls ||
            nextUrls.length !== currentUrls.length ||
            nextUrls.some((url, index) => url !== currentUrls?.[index])
          )
            return false;
          currentAssets = nextAssets;
          return true;
        }),
    );
  }

  /** The connected host, if any. */
  get currentHost(): EngineHost | null {
    return this.host;
  }

  /** Wait for a renderer while the requesting view is still active. */
  whenHost(signal: AbortSignal): Promise<EngineHost> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.host) return Promise.resolve(this.host);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        stop();
        reject(signal.reason);
      };
      const stop = this.withHost((host) => {
        stop();
        signal.removeEventListener("abort", cancel);
        resolve(host);
      });
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  /** Run `hook` at the start of every frame, before its stages. */
  onFrameStart(hook: () => void): () => void {
    this.frameStartHooks = [...this.frameStartHooks, hook];
    return () => {
      this.frameStartHooks = this.frameStartHooks.filter((h) => h !== hook);
    };
  }

  /** Run `hook` at the end of every frame, once it has rendered. */
  onFrameEnd(hook: () => void): () => void {
    this.frameEndHooks = [...this.frameEndHooks, hook];
    return () => {
      this.frameEndHooks = this.frameEndHooks.filter((h) => h !== hook);
    };
  }

  /** Run `hook` before each render of the scene, after those added
   *  earlier. */
  onBeforeRender(hook: RenderHook): () => void {
    this.beforeRenderHooks = [...this.beforeRenderHooks, hook];
    return () => {
      this.beforeRenderHooks = this.beforeRenderHooks.filter((h) => h !== hook);
    };
  }

  /** Run `hook` after each render of the scene, after those added
   *  earlier. */
  onAfterRender(hook: RenderHook): () => void {
    this.afterRenderHooks = [...this.afterRenderHooks, hook];
    return () => {
      this.afterRenderHooks = this.afterRenderHooks.filter((h) => h !== hook);
    };
  }

  /** Start a frame: the context every stage of it shares. */
  beginFrame(frame: Omit<FrameContext, "frame">): FrameContext {
    for (const hook of this.frameStartHooks) hook();
    this.frame = { ...frame, frame: ++this.frameCount };
    return this.frame;
  }

  /** Run every stage of the frame. */
  runFrame(frame: FrameContext): void {
    this.scheduler.runAll(frame, weaponPoseBatch);
  }

  /** Finish the frame once it has rendered. */
  endFrame(): void {
    for (const hook of this.frameEndHooks) hook();
  }
}
