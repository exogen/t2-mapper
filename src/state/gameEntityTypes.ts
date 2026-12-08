import type {
  ImageSlot,
  SoundSlot,
  Keyframe,
  ThreadState,
  TurretAim,
  TracerVisual,
  BeamVisual,
  TargetBeamState,
  TargetBeamVisual,
  LinkBeamVisual,
  ShockLanceVisual,
  SpriteVisual,
  FlareVisual,
  LightAnchor,
} from "../stream/types";
import type { WheelState } from "../stream/vehicleWheels";
import type { EmitterDataResolved } from "../particles/types";
import type {
  LightningConfig,
  LightningRequest,
  PrecipitationConfig,
} from "../weather/types";
import type {
  SceneTerrainBlock,
  SceneInteriorInstance,
  SceneSky,
  SceneSun,
  SceneWaterBlock,
  SceneMissionArea,
} from "../scene/types";

/**
 * Determines which renderer handles this entity. Uses engine class names
 * where there's a 1:1 mapping; functional names for cross-class renderers.
 */
export type RenderType =
  // Scene infrastructure (handle own positioning)
  | "TerrainBlock"
  | "InteriorInstance"
  | "Sky"
  | "Sun"
  | "WaterBlock"
  | "MissionArea"
  // Gameplay entities (positioned by interpolation loop)
  | "Shape"
  | "Player"
  | "ForceFieldBare"
  | "Explosion"
  | "Tracer"
  | "Beam"
  | "TargetBeam"
  | "LinkBeam"
  | "ShockLance"
  | "Sprite"
  | "Flare"
  | "AudioEmitter"
  | "ParticleEmissionDummy"
  | "Precipitation"
  | "Lightning"
  | "Camera"
  | "WayPoint"
  | "None";

// ── Common base ──

interface EntityBase {
  id: string;
  className: string;
  renderType: RenderType;
  ghostIndex?: number;
  dataBlockId?: number;
  shapeHint?: string;
  spawnTime?: number;
  runtimeObject?: unknown;
  missionTypesList?: string;
  /** Hidden via the debug entity list. */
  debugHidden?: boolean;
  /**
   * Hidden by game scripts (ShapeBase::hide, e.g. mission-type filtering
   * via cleanNonType). The entity exists but must not render.
   */
  hidden?: boolean;
  /** Entity ID of the object this entity is mounted on (vehicle, etc.). */
  mountObjectId?: string;
  /** Mount point node index on the mount target (0 = pilot). */
  mountNode?: number;
}

// ── Scene infrastructure entities ──

export interface TerrainBlockEntity extends EntityBase {
  renderType: "TerrainBlock";
  terrainData: SceneTerrainBlock;
}

export interface InteriorInstanceEntity extends EntityBase {
  renderType: "InteriorInstance";
  interiorData: SceneInteriorInstance;
}

export interface SkyEntity extends EntityBase {
  renderType: "Sky";
  skyData: SceneSky;
}

interface SunEntity extends EntityBase {
  renderType: "Sun";
  sunData: SceneSun;
}

export interface WaterBlockEntity extends EntityBase {
  renderType: "WaterBlock";
  waterData: SceneWaterBlock;
  /** Opt-in art direction for a block with floating vegetation. */
  modernSurface?: "algaeMats";
}

interface MissionAreaEntity extends EntityBase {
  renderType: "MissionArea";
  missionAreaData: SceneMissionArea;
}

type SceneEntity =
  | TerrainBlockEntity
  | InteriorInstanceEntity
  | SkyEntity
  | SunEntity
  | WaterBlockEntity
  | MissionAreaEntity;

export function isSceneEntity(entity: GameEntity): entity is SceneEntity {
  switch (entity.renderType) {
    case "TerrainBlock":
    case "InteriorInstance":
    case "Sky":
    case "Sun":
    case "WaterBlock":
    case "MissionArea":
      return true;
    default:
      return false;
  }
}

// ── Positioned entity base ──

interface PositionedBase extends EntityBase {
  position?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
  velocity?: [number, number, number];
  keyframes?: Keyframe[];

  // ── Shared gameplay fields (used by both Shape and Player) ──
  dataBlock?: string;
  skinName?: string;
  /** Mounted image slots (0-7). Mount bone from dataBlock->mountPoint. */
  imageSlots?: (ImageSlot | undefined)[];
  threads?: ThreadState[];
  /** Arm blend animation action index from Player ghost (networked). */
  armAction?: number;
  /** Torque DamageState: 0=Enabled, 1=Disabled, 2=Destroyed. */
  damageState?: number;
  /** Turret ghosts: where the barrel points and how far it has activated. */
  turretAim?: TurretAim;
  targetRenderFlags?: number;
  /** Target manager id backing this entity's target info, if any. */
  targetId?: number;
  targetGeneration?: number;
  iffColor?: { r: number; g: number; b: number };
  /** Target name from the target system — a player's name on Players,
   *  the owning team's name on flag Items. */
  playerName?: string;
  /** Server-supplied target type, appended to the name unless it starts with "_". */
  targetTypeName?: string;
  /** Target name with the game's embedded tag, player, smurf and bot colors. */
  playerRawName?: string;
  /** Team number: sensor group of the target (streaming), or the owning
   *  team resolved from the mission tree (map mode). */
  teamId?: number;
  /** ShapeBase sound slots (from ghost SoundMask). */
  soundSlots?: SoundSlot[];
  health?: number;
  energy?: number;
}

// ── Gameplay entities ──

/** Generic DTS-rendered entity (StaticShape, Turret, Item, TSStatic, etc.). */
export interface ShapeEntity extends PositionedBase {
  renderType: "Shape";
  shapeName?: string;
  shapeType?: string;
  rotate?: boolean;
  /** WheeledVehicle per-wheel state (speed, slip). */
  wheels?: WheelState[];
  /** Vehicle steering angle (radians). */
  steeringYaw?: number;
  /** Vehicle frozen state (deployed). */
  frozen?: boolean;
  /** Vehicle max steering angle (radians), from datablock. */
  maxSteeringAngle?: number;
  /** Vehicle jets on (Vehicle::unpackUpdate flag). */
  jetting?: boolean;
  /** Vehicle jet direction (0 forward, 1 backward, 2 down). */
  thrustDirection?: number;
  /** ShapeBase fade value (0=invisible, 1=fully visible). Matches mFadeVal. */
  fadeVal?: number;
  /** Cloak level (0=visible, 1=fully cloaked). Used for cloak texture effect. */
  cloakLevel?: number;
  /** Item/ShapeBase built-in dynamic light from datablock. */
  lightType?: number;
  lightColor?: [number, number, number, number];
  underwaterLightColor?: [number, number, number, number];
  lightTime?: number;
  lightRadius?: number;
  /** Projectile light withheld until this age in ms (missile flechette). */
  lightDelayMS?: number;
  lightOnlyStatic?: boolean;
  lightAnchor?: LightAnchor;
  isStaticItem?: boolean;
  /** Projectile shapes: age in ms, mutated in place per tick (see
   *  Projectile threads in GenericShape). */
  projectileAgeMS?: number;
  projectileInWater?: boolean;
  /** The missile has yet to eject its flechette casing. */
  seekerCasing?: boolean;
  /** Render-clock boundary when a snapshot already includes the casing puff. */
  seekerCasingSplitAtSec?: number;
  /** Linear projectiles: the shape's "activate" starts at this age. */
  projectileActivateDelayMS?: number;
}

export interface PlayerEntity extends PositionedBase {
  renderType: "Player";
  shapeName?: string;
  /** Player preferred skin (chosen skin like "RandySavage"). */
  skinPrefName?: string;
  falling?: boolean;
  jetting?: boolean;
  headPitch?: number;
  headYaw?: number;
  /** ShapeBase fade value (0=invisible, 1=fully visible). Matches mFadeVal. */
  fadeVal?: number;
  /** Cloak level (0=visible, 1=fully cloaked); the body takes the cloak
   *  texture, mounted images fade with it (see shapeFadeCloak.ts). */
  cloakLevel?: number;
}

export interface ForceFieldBareEntity extends PositionedBase {
  renderType: "ForceFieldBare";
  forceFieldData?: ForceFieldData;
  /** Fully open (powered down): no collision, power-off look. */
  fieldOpen?: boolean;
  /** Fade alpha, 1 closed → 0 open (see stream/forceFieldState.ts);
   *  undefined means resting in the `fieldOpen` state. Mutated in place
   *  per tick — read it in a frame callback. */
  fieldAlpha?: number;
}

export interface ExplosionEntity extends PositionedBase {
  renderType: "Explosion";
  shapeName?: string;
  dataBlock?: string;
  explosionDataBlockId?: number;
  faceViewer?: boolean;
  /** Engine lifetime in ms (see stream/explosionLifetime.ts). */
  lifetimeMS?: number;
  /** Lifetime already elapsed when it exploded (its delayMS). */
  startAgeMS?: number;
}

export interface TracerEntity extends PositionedBase {
  renderType: "Tracer";
  visual: TracerVisual;
  dataBlock?: string;
  direction?: [number, number, number];
}

export interface BeamEntity extends PositionedBase {
  renderType: "Beam";
  visual: BeamVisual;
  /** Torque-space beam endpoints (muzzle → impact). */
  beamStart: [number, number, number];
  beamEnd: [number, number, number];
  linkSourceId?: string;
}

export interface TargetBeamEntity extends PositionedBase {
  renderType: "TargetBeam";
  visual: TargetBeamVisual;
  beamStart: [number, number, number];
  beamEnd: [number, number, number];
  targetBeam?: TargetBeamState;
  linkSourceId?: string;
  sourceSlot?: number;
}

export interface LinkBeamEntity extends PositionedBase {
  renderType: "LinkBeam";
  visual: LinkBeamVisual;
  /** Live endpoint entity ids (resolved per frame by the renderer). */
  linkSourceId?: string;
  sourceSlot?: number;
  linkTargetId?: string;
}

export interface ShockLanceEntity extends PositionedBase {
  renderType: "ShockLance";
  visual: ShockLanceVisual;
  /** Torque-space bolt endpoints from the ghost (muzzle -> hit point). */
  beamStart: [number, number, number];
  beamEnd: [number, number, number];
  /** Whether the bolt pinned to its target (hitObject). */
  beamHit: boolean;
  /** Live shooter and target entity ids. */
  linkSourceId?: string;
  sourceSlot?: number;
  linkTargetId?: string;
}

export interface SpriteEntity extends PositionedBase {
  renderType: "Sprite";
  visual: SpriteVisual;
}

export interface FlareEntity extends PositionedBase {
  renderType: "Flare";
  visual: FlareVisual;
}

export interface AudioEmitterEntity extends PositionedBase {
  renderType: "AudioEmitter";
  audioFileName?: string;
  audioIs3D?: boolean;
  audioIsLooping?: boolean;
  audioMaxDistance?: number;
  audioMaxLoopGap?: number;
  audioMinDistance?: number;
  audioMinLoopGap?: number;
  audioVolume?: number;
}

/** A persistent, map-placed particle emitter rather than a DTS shape. */
export interface ParticleEmissionDummyEntity extends PositionedBase {
  renderType: "ParticleEmissionDummy";
  particleEmitter?: EmitterDataResolved;
  /** Scalar velocity along the emitter's local +Z axis, in Torque space. */
  emissionVelocity?: number;
  /** Multiplies the time passed to particle emission. */
  timeMultiple?: number;
}

export interface PrecipitationEntity extends PositionedBase {
  renderType: "Precipitation";
  precipitation: PrecipitationConfig;
}

export interface LightningEntity extends PositionedBase {
  renderType: "Lightning";
  lightning: LightningConfig;
  lightningRequests?: LightningRequest[];
}

export interface CameraEntity extends PositionedBase {
  renderType: "Camera";
  cameraDataBlock?: string;
}

export interface WayPointEntity extends PositionedBase {
  renderType: "WayPoint";
  label?: string;
}

export interface NoneEntity extends EntityBase {
  renderType: "None";
}

export type PositionedEntity = Exclude<GameEntity, SceneEntity | NoneEntity>;

// ── Union type ──

export type GameEntity =
  | TerrainBlockEntity
  | InteriorInstanceEntity
  | SkyEntity
  | SunEntity
  | WaterBlockEntity
  | MissionAreaEntity
  | ShapeEntity
  | PlayerEntity
  | ForceFieldBareEntity
  | ExplosionEntity
  | TracerEntity
  | BeamEntity
  | TargetBeamEntity
  | LinkBeamEntity
  | ShockLanceEntity
  | SpriteEntity
  | FlareEntity
  | AudioEmitterEntity
  | ParticleEmissionDummyEntity
  | PrecipitationEntity
  | LightningEntity
  | CameraEntity
  | WayPointEntity
  | NoneEntity;

export interface ForceFieldData {
  textures: string[];
  color: [number, number, number];
  /** Color and translucency the field fades to as it opens. */
  powerOffColor: [number, number, number];
  baseTranslucency: number;
  powerOffTranslucency: number;
  numFrames: number;
  framesPerSec: number;
  scrollSpeed: number;
  umapping: number;
  vmapping: number;
  /** Box dimensions in Three.js space [x, y, z]. NOT a transform scale. */
  dimensions: [number, number, number];
}
