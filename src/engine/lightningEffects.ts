import {
  AdditiveBlending,
  Audio,
  Box3,
  BufferGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  Group,
  Mesh,
  ShaderMaterial,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  Vector3,
  type Texture,
} from "three";
import type { LightningEntity } from "../state/gameEntityTypes";
import { engineStore, worldDeltaSec } from "../state/engineStore";
import {
  gameEntityStore,
  isStreamingSource,
  selectSkyData,
} from "../state/gameEntityStore";
import { streamClock } from "../state/streamPlaybackStore";
import { shallow } from "zustand/shallow";
import { settingsStore } from "../state/settingsStore";
import {
  isModernFeatureEnabled,
  selectTexturePreferences,
} from "../graphicsSettings";
import { commandCircuitStore } from "../state/commandCircuitStore";
import { castWorldRay } from "../collision/worldCollision";
import { castWaterRay } from "../collision/waterLevel";
import { terrainHeightAt, terrainHoleAt } from "../collision/terrainCollision";
import { getShapeBounds, getShapeCenter } from "../stream/shapeBounds";
import { renderShapeRaycast } from "../collision/renderShapeRaycast";
import { getClassTypeMask, TYPE_MASKS } from "../torqueScript/classHierarchy";
import { resolveDatablock } from "../torqueScript/datablocks";
import type { TorqueObject } from "../torqueScript/types";
import { timelineRandom } from "../stream/timelineRandom";
import {
  getParticleTexture,
  particleTexturesReady,
} from "../particles/particleRenderer";
import { threeToTorque } from "../scene/coordinates";
import type { SceneSky } from "../scene/types";
import type {
  LightningConfig,
  LightningStrike,
  WeatherPoint,
  WeatherSound,
} from "../weather/types";
import {
  ExploreLightningScheduler,
  LIGHTNING_STRIKE_LIFETIME,
  MODERN_STRIKE_LIFETIME,
  LightningStrikeSimulation,
  lightningThunderDelay,
  type LightningLine,
} from "../weather/lightning";
import { audioToUrl } from "../loaders";
import { getAudioGraph } from "./audioGraph";
import {
  createPositionalAudio,
  getCachedAudioBuffer,
  getEffectiveSoundRate,
  getSoundGeneration,
  stopAndDetachSound,
  trackSound,
} from "./soundEffects";
import {
  contactLifetime,
  type ContactSurface,
} from "../modern/lightningTiming";
import type {
  LightningContact,
  LightningContactResources,
} from "../modern/lightningContact";
import type {
  LightningLighting,
  ModernBolt,
} from "../modern/lightningLighting";
import { createLogger } from "../logger";
import { FramePriority } from "./framePriority";
import type { FrameContext } from "./frameScheduler";
import type { GameEngine } from "./gameEngine";

interface Storm {
  entity: LightningEntity;
  scheduler: ExploreLightningScheduler;
  lastRequest: number;
}

type LightningRenderer = typeof import("../modern/lightningRenderer");

interface ModernLightning {
  renderer: LightningRenderer;
  lighting: LightningLighting;
  contacts: LightningContactResources;
}

interface Strike {
  event: LightningStrike;
  end: WeatherPoint;
  surface: ContactSurface;
  normal?: WeatherPoint;
  contact?: LightningContact;
  visual?:
    | ModernBolt
    | {
        modern: false;
        simulation: LightningStrikeSimulation;
        mesh: Mesh<BufferGeometry, ShaderMaterial>;
        lastAge: number;
        lastConfig?: LightningConfig;
      };
  thunderAt?: number;
}

const WHITE = [1, 1, 1];
const log = createLogger("LightningEffects");
const DAMAGEABLE_MASK =
  TYPE_MASKS.PlayerObjectType |
  TYPE_MASKS.VehicleObjectType |
  TYPE_MASKS.StationObjectType |
  TYPE_MASKS.GeneratorObjectType |
  TYPE_MASKS.SensorObjectType |
  TYPE_MASKS.DamagableItemObjectType |
  TYPE_MASKS.TurretObjectType;

/** Retail 0x628590 queries a square storm-height column, chooses its highest
 * exposed damageable object, then performs one chance draw. Explore runs
 * only the visual selection; damage remains owned by gameplay scripts. */
export function exploreLightningTarget(
  config: LightningConfig,
  start: [number, number],
  random: () => number,
  engine: GameEngine,
): Pick<LightningStrike, "targetId" | "targetPosition"> {
  const state = gameEntityStore.getState();
  const runtime = engineStore.getState().runtime.runtime;
  if (!runtime) return {};
  const x = config.position[0] + (start[0] - 0.5) * config.scale[0];
  const y = config.position[1] + (start[1] - 0.5) * config.scale[1];
  const top = config.position[2] + config.scale[2] * 0.5;
  const bottom = config.position[2] - config.scale[2] * 0.5;
  const query = new Box3(
    new Vector3(y - config.strikeRadius, bottom, x - config.strikeRadius),
    new Vector3(y + config.strikeRadius, top, x + config.strikeRadius),
  );
  let highest:
    | {
        id: string;
        position: WeatherPoint;
        object?: TorqueObject;
        className: string;
      }
    | undefined;
  for (const entity of state.missionEntities.values()) {
    if (entity.hidden || entity.debugHidden || !("shapeName" in entity))
      continue;
    const object = entity.runtimeObject as TorqueObject | undefined;
    const datablock = resolveDatablock(
      object?.datablock ?? entity.dataBlock,
      runtime,
    );
    const mask =
      getClassTypeMask(entity.className) | Number(datablock?.dynamictype || 0);
    if (!(mask & DAMAGEABLE_MASK)) continue;
    const bounds = getShapeBounds(entity.shapeName);
    const view = engine.entities.get(entity.id);
    if (!bounds || !view) continue;
    view.root.updateWorldMatrix(true, false);
    const box = new Box3(
      new Vector3(bounds.min[1], bounds.min[2], bounds.min[0]),
      new Vector3(bounds.max[1], bounds.max[2], bounds.max[0]),
    ).applyMatrix4(view.root.matrixWorld);
    if (!query.intersectsBox(box)) continue;
    const center = new Vector3(
      (bounds.min[1] + bounds.max[1]) * 0.5,
      (bounds.min[2] + bounds.max[2]) * 0.5,
      (bounds.min[0] + bounds.max[0]) * 0.5,
    ).applyMatrix4(view.root.matrixWorld);
    const position = threeToTorque(center);
    if (highest && highest.position[2] >= position[2]) continue;
    if (
      renderShapeRaycast.lightningTargetExposed(
        [position[0], position[1], top],
        [position[0], position[1], bottom],
        entity.id,
      )
    )
      highest = {
        id: entity.id,
        position,
        object,
        className: entity.className,
      };
  }
  if (!highest || random() > config.chanceToHitTarget) return {};
  // The server skips players without a controlling connection (warmup).
  if (highest.className === "Player" && !highest.object?.client) return {};
  return { targetId: highest.id, targetPosition: highest.position };
}

/** Native client endpoint resolution, 0x627f00: target centre or a vertical
 * ray through the storm (static collision mask 0x11d, including water). */
function resolveImpact(
  event: LightningStrike,
  engine: GameEngine,
): Pick<Strike, "end" | "surface" | "normal"> {
  if (event.targetPosition)
    return { end: [...event.targetPosition], surface: "object" };
  if (event.targetTransform) {
    const { shapeName, ...transform } = event.targetTransform;
    return {
      end: getShapeCenter(shapeName, transform) ?? [...transform.position],
      surface: "object",
    };
  }
  if (event.targetId) {
    const targetView = engine.entities.get(event.targetId);
    const state = gameEntityStore.getState();
    const entities = isStreamingSource(state.dataSource)
      ? state.streamEntities
      : state.missionEntities;
    const entity = entities.get(event.targetId);
    const bounds =
      entity && "shapeName" in entity
        ? getShapeBounds(entity.shapeName)
        : undefined;
    if (targetView && bounds) {
      targetView.root.updateWorldMatrix(true, false);
      const center = new Vector3(
        (bounds.min[1] + bounds.max[1]) * 0.5,
        (bounds.min[2] + bounds.max[2]) * 0.5,
        (bounds.min[0] + bounds.max[0]) * 0.5,
      ).applyMatrix4(targetView.root.matrixWorld);
      return { end: threeToTorque(center), surface: "object" };
    }
  }
  const { position, scale } = event.config;
  const x = position[0] + (event.start[0] - 0.5) * scale[0];
  const y = position[1] + (event.start[1] - 0.5) * scale[1];
  const start: WeatherPoint = [x, y, position[2] + scale[2] * 0.5];
  const end: WeatherPoint = [x, y, position[2] - scale[2] * 0.5];
  const world = castWorldRay(start, end, { includeStatics: true });
  const water = castWaterRay(start, end);
  if (water && (!world || water.t < world.t))
    return { end: water.point, surface: "water" };
  if (world)
    return {
      end: world.point,
      normal: world.normal,
      surface: world.source === "terrain" ? "terrain" : "object",
    };
  const slope = { x: 0, y: 0 };
  const height = terrainHeightAt(x, y, slope);
  return {
    end: [x, y, height ?? 0],
    normal: [-slope.x, -slope.y, 1],
    surface: height != null && !terrainHoleAt(x, y) ? "terrain" : "air",
  };
}

export function lightningImpact(
  event: LightningStrike,
  engine: GameEngine,
): WeatherPoint {
  return resolveImpact(event, engine).end;
}

/** Native strip connectivity changes only when another bolt starts. Keep the
 * CPU's seeded nodes and let the vertex shader face them toward each view. */
export function writeWeatherLightningGeometry(
  geometry: BufferGeometry,
  lines: readonly LightningLine[],
): void {
  const sizes: number[] | undefined = geometry.userData.boltLineSizes;
  const rebuild =
    !sizes ||
    sizes.length !== lines.length ||
    lines.some((line, i) => line.points.length !== sizes[i]);
  if (rebuild) {
    if (sizes) geometry.dispose();
    const counts = lines.map((line) => line.points.length);
    geometry.userData.boltLineSizes = counts;
    const vertices = counts.reduce((n, count) => n + 2 * count, 0);
    const segments = counts.reduce((n, count) => n + Math.max(0, count - 1), 0);
    for (const [name, size] of [
      ["position", 3],
      ["edge", 4],
      ["boltColor", 4],
      ["uv", 2],
    ] as const) {
      geometry.setAttribute(
        name,
        new Float32BufferAttribute(vertices * size, size).setUsage(
          DynamicDrawUsage,
        ),
      );
    }
    const Index =
      vertices > 65535 ? Uint32BufferAttribute : Uint16BufferAttribute;
    const index = new Index(segments * 6, 1);
    let base = 0,
      at = 0;
    for (const count of counts) {
      for (let i = 0; i + 1 < count; i++) {
        const v = base + i * 2;
        index.array.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], at);
        at += 6;
      }
      base += 2 * count;
    }
    geometry.setIndex(index);
    geometry.setDrawRange(0, index.count);
  }

  const position = geometry.getAttribute("position"),
    edge = geometry.getAttribute("edge"),
    color = geometry.getAttribute("boltColor"),
    uv = geometry.getAttribute("uv");
  let vertex = 0,
    uvChanged = rebuild;
  for (const line of lines) {
    const [r, g, b, a] = line.color;
    for (let i = 0; i < line.points.length; i++) {
      const point = line.points[i];
      const from =
        i + 1 < line.points.length ? point : line.points[Math.max(0, i - 1)];
      const to = line.points[i + 1] ?? point;
      const dx = to[1] - from[1],
        dy = to[2] - from[2],
        dz = to[0] - from[0];
      const u = line.u[i];
      if (rebuild || uv.getX(vertex) !== u) {
        uv.setXY(vertex, u, 1);
        uv.setXY(vertex + 1, u, 0);
        uvChanged = true;
      }
      for (let side = 0; side < 2; side++, vertex++) {
        position.setXYZ(vertex, point[1], point[2], point[0]);
        edge.setXYZW(vertex, dx, dy, dz, line.width * (side - 0.5));
        color.setXYZW(vertex, r, g, b, a);
      }
    }
  }
  position.needsUpdate = edge.needsUpdate = color.needsUpdate = true;
  if (uvChanged) uv.needsUpdate = true;
}

function material(config: LightningConfig): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: `attribute vec4 boltColor, edge; varying vec2 vUV; varying vec4 vColor;
      void main() {
        vUV=uv; vColor=boltColor;
        vec3 side=cross(position-cameraPosition, edge.xyz);
        vec3 p=position+side*(edge.w/max(length(side),1e-10));
        gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
      }`,
    fragmentShader: `uniform sampler2D boltTexture; uniform bool hasTexture;
      uniform bool useFog; uniform vec3 fogColor; uniform float fogCoordinate;
      varying vec2 vUV; varying vec4 vColor;
      void main() { vec4 c=vColor; if(hasTexture) c*=texture2D(boltTexture,vUV);
        if(useFog) c.rgb=mix(c.rgb,fogColor,clamp(fogCoordinate,0.0,1.0)); gl_FragColor=c; }`,
    uniforms: {
      boltTexture: { value: null as Texture | null },
      hasTexture: { value: false },
      useFog: { value: config.useFog },
      fogColor: { value: WHITE },
      // Retail 0x627900 selects explicit fixed-function fog coordinates but
      // 0x629bc0 emits none. Its initial current fog coordinate is zero. Do
      // not replace this with Three's distance fog, which obscures bolts.
      fogCoordinate: { value: 0 },
    },
    transparent: true,
    blending: AdditiveBlending,
    depthTest: true,
    depthWrite: false,
    side: DoubleSide,
    fog: false,
    toneMapped: false,
  });
}

function weatherScope(): readonly unknown[] {
  const state = engineStore.getState(),
    world = gameEntityStore.getState();
  const source = state.playback.recording?.streamingPlayback;
  return [
    state.runtime.runtime,
    state.playback.recording,
    source?.worldGeneration,
    source?.playbackRevision,
    source?.lightningHistory?.generation,
    state.playback.seekNonce,
    world.dataSource,
    world.missionName,
  ];
}

function sameScope(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** World-owned strike visuals and clocked thunder, shared by both sources. */
export class LightningEffects {
  readonly group = new Group();
  private readonly engine: GameEngine;
  private attached = false;
  private modernRenderer?: LightningRenderer;
  private modern?: ModernLightning;
  private pendingModern?: Promise<LightningRenderer>;
  private modernLoadFailed = false;
  // Keep one warm program per look between strikes. Overlapping strikes own
  // their uniforms independently, and surplus materials retire with the bolt.
  private readonly spareMaterials = new Map<boolean, ShaderMaterial>();
  private readonly storms = new Map<string, Storm>();
  private readonly strikes = new Map<string, Strike>();
  private seen = new WeakSet<LightningStrike>();
  private readonly sounds = new Set<Audio<GainNode | PannerNode>>();
  private scope: readonly unknown[] = [];
  private exploreTime = 0;
  private nextId = 0;
  private lastTime = NaN;
  private soundEpoch = 0;
  private readonly cameraPosition = new Vector3();

  constructor(engine: GameEngine) {
    this.engine = engine;
  }

  get castingShadows() {
    return this.modern?.lighting.castingShadows ?? false;
  }

  get needsShadowCasters() {
    return this.modern?.lighting.needsShadowCasters ?? false;
  }

  install(): () => void {
    return this.engine.withHost(({ scene, renderer }) => {
      this.attached = true;
      const restore = () => this.modern?.lighting.invalidateShadows();
      renderer.domElement.addEventListener("webglcontextrestored", restore);
      scene.add(this.group);
      const stopScene = this.engine.onSceneAssetsRelease(() => this.clear());
      const stop = this.engine.scheduler.add(
        FramePriority.PostCamera,
        (frame) => this.update(frame),
      );
      const stopSettings = settingsStore.subscribe((state, previous) => {
        const modernChanged =
          isModernFeatureEnabled(state, "modernLightning") !==
          isModernFeatureEnabled(previous, "modernLightning");
        if (
          this.castingShadows &&
          (isModernFeatureEnabled(state, "modernTrees") !==
            isModernFeatureEnabled(previous, "modernTrees") ||
            !shallow(
              selectTexturePreferences(state),
              selectTexturePreferences(previous),
            ))
        ) {
          this.modern?.lighting.invalidateShadows();
          this.engine.invalidate();
        }
        if (modernChanged || state.shadowsEnabled !== previous.shadowsEnabled)
          this.engine.invalidate();
        if (modernChanged) {
          this.modernLoadFailed = false;
          this.prepareModern();
        }
        if (!state.audioEnabled) this.stopSounds();
      });
      this.prepareModern();
      return () => {
        this.attached = false;
        renderer.domElement.removeEventListener(
          "webglcontextrestored",
          restore,
        );
        stopScene();
        stop();
        stopSettings();
        this.clear();
        this.group.removeFromParent();
      };
    });
  }

  add(entity: LightningEntity): {
    update(entity: LightningEntity): void;
    dispose(): void;
  } {
    const storm: Storm = {
      entity,
      scheduler: new ExploreLightningScheduler(),
      lastRequest: -1,
    };
    this.storms.set(entity.id, storm);
    this.prepareModern();
    if (entity.lightning.strikeTextures[0])
      getParticleTexture(
        entity.lightning.strikeTextures[0],
        this.engine.sceneAssets,
      );
    this.engine.invalidate();
    return {
      update: (next) => {
        storm.entity = next;
        this.engine.invalidate();
      },
      dispose: () => {
        if (this.storms.get(entity.id) !== storm) return;
        this.storms.delete(entity.id);
        for (const [key, strike] of this.strikes)
          if (strike.event.stormId === entity.id) this.remove(key, strike);
        if (!this.storms.size) this.clear();
        this.engine.invalidate();
      },
    };
  }

  private prepareModern(): ModernLightning | undefined {
    if (
      !this.attached ||
      !this.storms.size ||
      !isModernFeatureEnabled(settingsStore.getState(), "modernLightning")
    )
      return;
    const renderer = this.modernRenderer;
    if (renderer)
      return (this.modern ??= {
        renderer,
        lighting: new renderer.LightningLighting(this.engine, this.group),
        contacts: new renderer.LightningContactResources(this.engine),
      });
    if (this.pendingModern || this.modernLoadFailed) return;
    const pending = (this.pendingModern =
      import("../modern/lightningRenderer"));
    void pending.then(
      (loaded) => {
        if (this.pendingModern !== pending) return;
        this.pendingModern = undefined;
        if (
          !isModernFeatureEnabled(settingsStore.getState(), "modernLightning")
        )
          return;
        this.modernRenderer = loaded;
        this.engine.invalidate();
      },
      (error: unknown) => {
        if (this.pendingModern !== pending) return;
        this.pendingModern = undefined;
        this.modernLoadFailed = true;
        log.warn("Unable to load modern lightning: %o", error);
      },
    );
  }

  private remove(key: string, strike: Strike): void {
    this.releaseVisual(strike);
    strike.contact?.dispose();
    this.strikes.delete(key);
  }

  private releaseVisual(strike: Strike) {
    const visual = strike.visual;
    if (!visual) return;
    const { mesh, modern } = visual;
    mesh.geometry.dispose();
    mesh.removeFromParent();
    if (this.spareMaterials.has(modern)) mesh.material.dispose();
    else {
      mesh.material.uniforms.boltTexture.value = null;
      this.spareMaterials.set(modern, mesh.material);
    }
    strike.visual = undefined;
  }

  private stopSounds(): void {
    this.soundEpoch++;
    for (const sound of this.sounds) stopAndDetachSound(sound);
    this.sounds.clear();
  }

  private resetTimeline(): void {
    this.modern?.lighting.reset();
    for (const [key, strike] of this.strikes) this.remove(key, strike);
    this.seen = new WeakSet();
    this.stopSounds();
    this.lastTime = NaN;
    for (const storm of this.storms.values()) {
      storm.scheduler = new ExploreLightningScheduler();
      storm.lastRequest = -1;
    }
    this.scope = [];
  }

  private clear(): void {
    this.resetTimeline();
    this.pendingModern = undefined;
    this.modernLoadFailed = false;
    this.modern?.lighting.dispose();
    this.modern?.contacts.dispose();
    this.modern = undefined;
    for (const material of this.spareMaterials.values()) material.dispose();
    this.spareMaterials.clear();
  }

  private play(profile: WeatherSound | undefined, at?: WeatherPoint): void {
    if (!profile || !settingsStore.getState().audioEnabled) return;
    const playback = engineStore.getState().playback;
    if (playback.recording && !(worldDeltaSec(1) > 0)) return;
    const { audioLoader, audioListener } = getAudioGraph();
    if (audioListener.context.state !== "running") return;
    const position = at ? new Vector3(at[1], at[2], at[0]) : undefined;
    if (
      position &&
      profile.is3D &&
      position.distanceTo(audioListener.getWorldPosition(new Vector3())) >
        profile.maxDist
    )
      return;
    let url: string;
    try {
      url = audioToUrl(profile.filename);
    } catch {
      return;
    }
    const epoch = this.soundEpoch;
    const generation = getSoundGeneration();
    const scope = weatherScope();
    getCachedAudioBuffer(url, audioLoader, (buffer) => {
      if (
        epoch !== this.soundEpoch ||
        generation !== getSoundGeneration() ||
        !sameScope(scope, weatherScope()) ||
        !settingsStore.getState().audioEnabled ||
        audioListener.context.state !== "running"
      )
        return;
      if (engineStore.getState().playback.recording && !(worldDeltaSec(1) > 0))
        return;
      const sound =
        position && profile.is3D
          ? createPositionalAudio(audioListener, profile)
          : new Audio(audioListener);
      sound.setBuffer(buffer);
      sound.setVolume(profile.volume);
      sound.setLoop(profile.isLooping);
      sound.setPlaybackRate(getEffectiveSoundRate());
      if (position) sound.position.copy(position);
      this.group.add(sound);
      this.sounds.add(sound);
      trackSound(sound);
      const ended = sound.onEnded.bind(sound);
      sound.onEnded = () => {
        ended();
        this.sounds.delete(sound);
        stopAndDetachSound(sound);
      };
      try {
        sound.play();
      } catch {
        this.sounds.delete(sound);
        stopAndDetachSound(sound);
      }
    });
  }

  private addStrike(
    key: string,
    event: LightningStrike,
    now: number,
    camera: WeatherPoint,
    freshAudio: boolean,
  ): void {
    const strike: Strike = { event, ...resolveImpact(event, this.engine) };
    const { end } = strike;
    this.strikes.set(key, strike);
    if (freshAudio) this.play(event.config.strikeSound, end);
    if (!event.config.thunderSounds.length) return;
    const delay = lightningThunderDelay(camera, end);
    const thunderAt = event.time + delay;
    if (freshAudio && delay === 0) this.playThunder(event, event.config);
    else if (freshAudio || thunderAt > now) strike.thunderAt = thunderAt;
  }

  private playThunder(event: LightningStrike, config: LightningConfig): void {
    const random = timelineRandom(event.id, event.time, 330);
    this.play(
      config.thunderSounds[Math.floor(random() * config.thunderSounds.length)],
    );
  }

  private updateVisual(
    strike: Strike,
    age: number,
    config: LightningConfig,
    frame: FrameContext,
    mode: ModernLightning | undefined,
    animate: boolean,
    sky: SceneSky | null,
    fogEnabled: boolean,
    fogRange: number,
  ) {
    const { event, end } = strike;
    const modern = mode !== undefined;
    let visual = strike.visual;
    const lifetime = modern
      ? MODERN_STRIKE_LIFETIME
      : LIGHTNING_STRIKE_LIFETIME;
    if (visual && (age > lifetime || modern !== visual.modern)) {
      this.releaseVisual(strike);
      visual = undefined;
    }
    if (
      age > lifetime ||
      (modern && (!this.group.visible || event.config.strikeWidth <= 0))
    )
      return;
    if (!visual) {
      const spare = this.spareMaterials.get(modern);
      this.spareMaterials.delete(modern);
      if (mode) {
        const radius =
          strike.surface === "terrain" || strike.surface === "object"
            ? 4 * mode.renderer.lightningContactScale(event.config.strikeWidth)
            : 0;
        visual = mode.renderer.createModernLightning(event, end, spare, radius);
      } else {
        const simulation = LightningStrikeSimulation.fromEvent(event, end);
        simulation.advanceTo(age);
        const mesh = new Mesh(new BufferGeometry(), spare ?? material(config));
        mesh.frustumCulled = false;
        mesh.renderOrder = 50;
        visual = { modern: false, simulation, mesh, lastAge: age };
      }
      strike.visual = visual;
      this.group.add(visual.mesh);
    }
    const texture = getParticleTexture(
      config.strikeTextures[0] ?? "",
      this.engine.sceneAssets,
    );
    const u = visual.mesh.material.uniforms;
    u.boltTexture.value = texture;
    u.hasTexture.value = particleTexturesReady.has(texture);
    if (visual.modern) {
      const energy = visual.update(
        age,
        config,
        frame.renderer.domElement.height,
        fogRange,
      );
      mode?.lighting.add(visual, energy, this.cameraPosition);
      return energy;
    } else {
      const elapsed = Math.max(0, age - visual.lastAge);
      visual.simulation.update(elapsed);
      visual.lastAge = age;
      if (!this.group.visible) {
        visual.lastConfig = undefined;
        return;
      }
      if (animate || elapsed > 0 || visual.lastConfig !== config) {
        writeWeatherLightningGeometry(
          visual.mesh.geometry,
          visual.simulation.lines(config, animate),
        );
        visual.lastConfig = config;
      }
      u.useFog.value = config.useFog && fogEnabled;
      u.fogColor.value = sky?.fogColor ?? WHITE;
    }
  }

  private update(frame: FrameContext): void {
    if (!this.storms.size && !this.strikes.size) return;
    const state = engineStore.getState(),
      world = gameEntityStore.getState();
    const source = state.playback.recording?.streamingPlayback;
    const history = source?.lightningHistory;
    const nextScope = weatherScope();
    const changed = !sameScope(nextScope, this.scope);
    if (changed) {
      this.resetTimeline();
      this.scope = nextScope;
    }
    if (state.playback.status === "seeking") return;
    const delta = worldDeltaSec(frame.delta);
    this.exploreTime += source ? 0 : delta;
    const runtime = state.runtime.runtime;
    const now = source
      ? streamClock.worldTime
      : runtime
        ? (Date.now() - runtime.state.startTime) / 1000
        : this.exploreTime;
    const hidden =
      commandCircuitStore.getState().active ||
      frame.camera.type === "OrthographicCamera";
    this.group.visible = !hidden;
    // The command map's camera is kilometres above the world. Its weather
    // is hidden, while thunder keeps using the observer's physical camera.
    const viewCamera = hidden ? this.engine.cameras.perspective : frame.camera;
    const camera = threeToTorque(
      viewCamera.getWorldPosition(this.cameraPosition),
    );
    if (source) {
      // History owns these objects until prune or seek. Weak membership
      // expires with them, including events with different thunder ranges.
      for (const event of history?.events ?? []) {
        if (
          event.time > now ||
          this.seen.has(event) ||
          !this.storms.has(event.stormId)
        )
          continue;
        this.seen.add(event);
        this.addStrike(
          `recorded:${event.id}`,
          event,
          now,
          camera,
          !changed &&
            delta > 0 &&
            Number.isFinite(this.lastTime) &&
            event.time >= this.lastTime - 0.001,
        );
      }
    } else if (!isStreamingSource(world.dataSource)) {
      for (const [id, storm] of this.storms) {
        const count = storm.scheduler.update(
          delta,
          storm.entity.lightning.strikesPerMinute,
        );
        for (let i = 0; i < count; i++) {
          const eventId = this.nextId++;
          const random = timelineRandom(
            eventId,
            now,
            ...storm.entity.lightning.position,
          );
          const start: [number, number] = [random(), random()];
          this.addStrike(
            `explore:${eventId}`,
            {
              id: eventId,
              time: now,
              stormId: id,
              start,
              config: storm.entity.lightning,
              ...exploreLightningTarget(
                storm.entity.lightning,
                start,
                random,
                this.engine,
              ),
            },
            now,
            camera,
            true,
          );
        }
        for (const request of storm.entity.lightningRequests ?? []) {
          if (request.sequence <= storm.lastRequest) continue;
          storm.lastRequest = request.sequence;
          const eventId = this.nextId++;
          const random = timelineRandom(
            eventId,
            request.time,
            ...storm.entity.lightning.position,
          );
          const start: [number, number] = [random(), random()];
          const target = exploreLightningTarget(
            storm.entity.lightning,
            start,
            random,
            this.engine,
          );
          this.addStrike(
            `explore:${eventId}`,
            {
              id: eventId,
              time: request.time,
              stormId: id,
              start,
              targetId: target.targetId,
              targetPosition: target.targetPosition,
              config: storm.entity.lightning,
            },
            now,
            camera,
            !changed && request.time >= (this.lastTime || 0),
          );
        }
      }
    }
    const settings = settingsStore.getState();
    const modern = this.prepareModern();
    const sky =
      this.strikes.size && !hidden && settings.fogEnabled
        ? selectSkyData(world)
        : null;
    this.modern?.lighting.beginFrame();
    let needsFrame = !source && this.storms.size > 0;
    for (const [key, strike] of this.strikes) {
      const age = now - strike.event.time;
      const config =
        this.storms.get(strike.event.stormId)?.entity.lightning ??
        strike.event.config;
      const fogRange =
        config.useFog && sky && sky.visibleDistance > 0
          ? 0.48 / sky.visibleDistance
          : 0;
      const energy = this.updateVisual(
        strike,
        age,
        config,
        frame,
        modern,
        delta > 0 && !hidden,
        sky,
        settings.fogEnabled,
        fogRange,
      );
      const lifetime = contactLifetime(strike.surface);
      const modernContact =
        modern &&
        age < lifetime &&
        strike.surface !== "air" &&
        strike.event.config.strikeWidth > 0 &&
        (Math.max(config.color[0], config.color[1], config.color[2]) > 0 ||
          (strike.surface !== "water" &&
            Math.max(
              config.fadeColor[0],
              config.fadeColor[1],
              config.fadeColor[2],
            ) > 0));
      if (modernContact && !hidden) {
        if (!strike.contact) {
          // A seek directly into the aftermath needs no bolt simulation. By
          // then all three strokes have ended and only event-age effects remain.
          const starts = strike.visual?.modern
            ? strike.visual.strokeStarts.clone()
            : new Vector3();
          strike.contact = new modern.renderer.LightningContact(
            modern.contacts,
            strike.event,
            strike.end,
            strike.surface,
            starts,
            strike.normal,
          );
          this.group.add(strike.contact.group);
        }
        strike.contact.update(
          age,
          config,
          energy ?? 0,
          strike.visual?.modern ? strike.visual.contactAfterglow : 0,
          frame.renderer.domElement.height,
        );
      } else if (!modernContact && strike.contact) {
        strike.contact.dispose();
        strike.contact = undefined;
      }
      if (
        strike.thunderAt !== undefined &&
        now >= strike.thunderAt &&
        delta > 0
      ) {
        this.playThunder(strike.event, config);
        strike.thunderAt = undefined;
      }
      // Keep the resolved hit available for switching looks during the scorch fade.
      if (
        age > Math.max(lifetime, MODERN_STRIKE_LIFETIME) &&
        strike.thunderAt === undefined
      )
        this.remove(key, strike);
      needsFrame ||= !!(
        strike.visual ||
        strike.contact ||
        strike.thunderAt !== undefined
      );
    }
    this.modern?.lighting.apply(
      frame.renderer,
      modern ? this.storms.size : 0,
      settings.shadowsEnabled,
    );
    this.lastTime = now;
    if (delta > 0 && needsFrame) this.engine.invalidate();
  }
}
