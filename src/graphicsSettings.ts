import {
  classifyDevice,
  readDeviceSignals,
  type DeviceSignals,
} from "./deviceConstraints.js";
import { performanceTuning } from "./performanceTuning.js";

export type GraphicsMode = "classic" | "modern";

/** Graphics preferences shared by the viewer and inspector. */
export interface GraphicsPreferences {
  /** Older saves infer the mode from the enabled features. */
  graphicsMode?: GraphicsMode;
  fogEnabled: boolean;
  highQualityFog: boolean;
  animationEnabled: boolean;
  /** Engine-style projected shadows under players and vehicles. */
  shadowsEnabled: boolean;
  hdTexturesEnabled: boolean;
  shadowedFog: boolean;
  fogShadowStrength: number;
  fogVariation: number;
  sunHazeStrength: number;
  horizonAtmosphere: number;
  cloudShadowStrength: number;
  sunStrength: number;
  skyStrength: number;
  exteriorLightmapFill: number;
  exteriorFixtureGlow: number;
  skyRendering: SkyRendering;
  terrainMacroNormalStrength: number;
  terrainMacroNormalTiling: number;
  terrainNormalStrength: number;
  terrainParallaxStrength: number;
  terrainMapView: TerrainMapView;
  terrainDetailStrength: number;
  terrainCrackStrength: number;
  terrainDetailFalloff: TerrainDetailFalloff;
  showOriginalDIFLightmap: boolean;
  rockEdgeBlending: boolean;
  /** Maximum bend angle for rounding rock edges, in degrees. */
  rockEdgeAngle: number;
  /** Shading band on each side of a rock crease, in world centimetres. */
  rockEdgeWidthCm: number;
  modernWater: boolean;
  modernTrees: boolean;
  modernRain: boolean;
  modernLightning: boolean;
  terrainGrass: boolean;
  debugMode: boolean;
  fpsLimit: number | null;
  /** 3D view resolution as a fraction of the standard render resolution
   *  (devicePixelRatio clamped to [1, 2]). 1 = 100%. */
  renderScale: number;
  renderOnDemand: boolean;
  lodEnabled: boolean;
  showFpsMeter: boolean;
}

const modernGraphicsFeatures = [
  "modernWater",
  "modernRain",
  "modernLightning",
  "modernTrees",
  "terrainGrass",
  "shadowedFog",
  "rockEdgeBlending",
] as const satisfies readonly (keyof GraphicsPreferences)[];

type ModernGraphicsFeature = (typeof modernGraphicsFeatures)[number];
type GraphicsModePreferences = Partial<
  Pick<GraphicsPreferences, "graphicsMode" | ModernGraphicsFeature>
>;

export function selectGraphicsMode(
  state: GraphicsModePreferences,
): GraphicsMode {
  return (
    state.graphicsMode ??
    (modernGraphicsFeatures.some((feature) => state[feature])
      ? "modern"
      : "classic")
  );
}

export function isModernRendering(state: GraphicsModePreferences): boolean {
  return selectGraphicsMode(state) === "modern";
}

export function selectHdTexturesEnabled(
  state: GraphicsModePreferences &
    Pick<GraphicsPreferences, "hdTexturesEnabled">,
): boolean {
  return state.hdTexturesEnabled && !isModernRendering(state);
}

export function selectTexturePreferences(
  state: Parameters<typeof selectHdTexturesEnabled>[0] & {
    loadKtx2Textures: boolean;
    loadWebpTextures: boolean;
  },
) {
  return {
    hdTexturesEnabled: selectHdTexturesEnabled(state),
    loadKtx2Textures: state.loadKtx2Textures,
    loadWebpTextures: state.loadWebpTextures,
  };
}

export function isModernFeatureEnabled<K extends ModernGraphicsFeature>(
  state: Pick<GraphicsPreferences, "graphicsMode" | K>,
  feature: K,
): boolean {
  return state.graphicsMode !== "classic" && state[feature];
}

export const MIN_MACRO_NORMAL_TILING = 0.25;
export const MAX_MACRO_NORMAL_TILING = 16;
export const MAX_ROCK_EDGE_WIDTH_CM = 50;

/** Render-scale fractions offered in the Graphics panel (of the standard
 *  render resolution: devicePixelRatio clamped to [1, 2]). */
export const RENDER_SCALE_OPTIONS: readonly number[] = [0.25, 0.5, 0.75, 1];

export const MIN_SMOOTHING_ANGLE = 1;
export const MAX_FACE_SMOOTHING_ANGLE = 60;
export const DEFAULT_FACE_SMOOTHING_ANGLE = 36;
// Back-to-back faces have no shared outward normal.
export const MAX_ROCK_EDGE_ANGLE = 179;
export const DEFAULT_ROCK_EDGE_ANGLE = 150;

export const skyRenderingModes = {
  original: "Original",
  exposure: "Exposure only",
  lit: "Exposure + lit clouds",
} as const;
export type SkyRendering = keyof typeof skyRenderingModes;
export function selectSkyRendering(
  state: GraphicsModePreferences & Pick<GraphicsPreferences, "skyRendering">,
): SkyRendering {
  return isModernRendering(state) ? state.skyRendering : "original";
}

export const terrainMapViews = {
  shaded: { id: 0, label: "Shaded terrain" },
  albedo: { id: 1, label: "Blended albedo" },
  detail: { id: 2, label: "Mission detail texture" },
  normal: { id: 3, label: "Surface normals" },
  macroNormal: { id: 8, label: "Macro normals" },
  height: { id: 4, label: "Layer height (white is high)" },
  roughness: { id: 5, label: "Roughness (white is rough)" },
  occlusion: { id: 6, label: "Ambient occlusion (white is open)" },
  crack: { id: 7, label: "Detail relief depth (white is deep)" },
} as const;

export type TerrainMapView = keyof typeof terrainMapViews;

export function isTerrainMapView(value: unknown): value is TerrainMapView {
  return typeof value === "string" && Object.hasOwn(terrainMapViews, value);
}

export function availableTerrainView(view: TerrainMapView, modern: boolean) {
  return modern || view === "shaded" || view === "albedo" || view === "detail";
}

export const TERRAIN_DETAIL_FALLOFF_FIELDS = [
  {
    key: "stockReach",
    label: "Stock reach",
    min: 0.25,
    max: 4,
    step: 0.05,
    unit: "×",
  },
  {
    key: "stockStart",
    label: "Stock fade start",
    min: 0,
    max: 0.9,
    step: 0.05,
    unit: "%",
  },
  {
    key: "reliefReach",
    label: "Relief reach",
    min: 8,
    max: 160,
    step: 2,
    unit: "m",
  },
  {
    key: "reliefStart",
    label: "Relief fade start",
    min: 0,
    max: 0.9,
    step: 0.05,
    unit: "%",
  },
] as const;

export type TerrainDetailFalloff = Record<
  (typeof TERRAIN_DETAIL_FALLOFF_FIELDS)[number]["key"],
  number
>;

export const DEFAULT_TERRAIN_DETAIL_FALLOFF: TerrainDetailFalloff = {
  stockReach: 1,
  stockStart: 0,
  reliefReach: 40,
  reliefStart: 0.25,
};

function restoreTerrainDetailFalloff(
  saved: unknown,
): TerrainDetailFalloff | undefined {
  if (!saved || typeof saved !== "object") return;
  const restored = { ...DEFAULT_TERRAIN_DETAIL_FALLOFF };
  for (const { key, min, max } of TERRAIN_DETAIL_FALLOFF_FIELDS) {
    const value = (saved as Record<string, unknown>)[key];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= min &&
      value <= max
    ) {
      restored[key] = value;
    }
  }
  return restored;
}

/** Defaults stored in old full-snapshot preferences. */
const LEGACY_GRAPHICS_DEFAULTS = {
  fogEnabled: true,
  highQualityFog: false,
  animationEnabled: true,
  shadowsEnabled: true,
  debugMode: false,
  fpsLimit: null,
  renderScale: 1,
  showFpsMeter: false,
} satisfies Partial<GraphicsPreferences>;

export const DEFAULT_GRAPHICS_PREFERENCES: GraphicsPreferences = {
  ...LEGACY_GRAPHICS_DEFAULTS,
  graphicsMode: "classic",
  hdTexturesEnabled: true,
  shadowedFog: true,
  fogShadowStrength: 0.5,
  fogVariation: 0.5,
  sunHazeStrength: 0.5,
  horizonAtmosphere: 0.5,
  cloudShadowStrength: 0.5,
  sunStrength: 1.5,
  skyStrength: 1.5,
  exteriorLightmapFill: 1,
  exteriorFixtureGlow: 0.5,
  skyRendering: "lit",
  terrainMacroNormalStrength: 1,
  terrainMacroNormalTiling: 4,
  terrainNormalStrength: 1,
  terrainParallaxStrength: 0.5,
  terrainMapView: "shaded",
  terrainDetailStrength: 0.5,
  terrainCrackStrength: 0.5,
  terrainDetailFalloff: DEFAULT_TERRAIN_DETAIL_FALLOFF,
  showOriginalDIFLightmap: false,
  rockEdgeBlending: true,
  rockEdgeAngle: DEFAULT_ROCK_EDGE_ANGLE,
  rockEdgeWidthCm: 50,
  modernWater: true,
  modernTrees: true,
  modernRain: true,
  modernLightning: true,
  terrainGrass: true,
  renderOnDemand: false,
  lodEnabled: true,
};

export function defaultHdTexturesEnabled(): boolean {
  return !classifyDevice(readDeviceSignals()).constrained;
}

type GraphicsPreferenceOverrides = Partial<
  Omit<GraphicsPreferences, "renderOnDemand" | "lodEnabled">
>;

export type SavedGraphicsPreferences = GraphicsPreferenceOverrides & {
  useHdTexturePack?: boolean;
  modernSunlight?: boolean;
  additionalTextureMaps?: boolean;
  pbrInteriors?: boolean;
  pbrStatics?: boolean;
};

export function restoreGraphicsPreferences(
  saved: SavedGraphicsPreferences,
  {
    legacy,
    migrateTextureMaps,
  }: { legacy: boolean; migrateTextureMaps: boolean },
): GraphicsPreferenceOverrides {
  const restored: GraphicsPreferenceOverrides = {};
  const legacyDefaults: GraphicsPreferenceOverrides | undefined = legacy
    ? LEGACY_GRAPHICS_DEFAULTS
    : undefined;
  const read = <K extends keyof GraphicsPreferenceOverrides>(key: K) => {
    const value = saved[key];
    return legacyDefaults && Object.is(value, legacyDefaults[key])
      ? undefined
      : value;
  };
  const copy = <K extends keyof GraphicsPreferenceOverrides>(
    key: K,
    valid: (
      value: NonNullable<GraphicsPreferenceOverrides[K]>,
    ) => boolean = () => true,
  ) => {
    const value = read(key);
    if (value != null && valid(value)) restored[key] = value;
  };
  const isBoolean = (value: unknown) => typeof value === "boolean";
  copy("graphicsMode", (value) => value === "classic" || value === "modern");
  copy("debugMode");
  copy("showFpsMeter");
  copy("animationEnabled");
  copy("shadowsEnabled");
  copy("hdTexturesEnabled", isBoolean);
  const isLightStrength = (value: number) =>
    Number.isFinite(value) && value >= 0 && value <= 2;
  const isFraction = (value: number) =>
    Number.isFinite(value) && value >= 0 && value <= 1;
  copy("shadowedFog", isBoolean);
  copy("fogShadowStrength", isFraction);
  copy("fogVariation", isFraction);
  copy("sunHazeStrength", isFraction);
  copy("horizonAtmosphere", isFraction);
  copy("cloudShadowStrength", isFraction);
  copy("sunStrength", isLightStrength);
  copy("skyStrength", isLightStrength);
  copy("exteriorLightmapFill", isLightStrength);
  copy("exteriorFixtureGlow", isLightStrength);
  copy(
    "skyRendering",
    (value) =>
      typeof value === "string" && Object.hasOwn(skyRenderingModes, value),
  );
  copy("terrainMacroNormalStrength", isLightStrength);
  copy(
    "terrainMacroNormalTiling",
    (value) =>
      Number.isFinite(value) &&
      value >= MIN_MACRO_NORMAL_TILING &&
      value <= MAX_MACRO_NORMAL_TILING,
  );
  copy("terrainNormalStrength", isLightStrength);
  copy("terrainParallaxStrength", isLightStrength);
  copy("terrainMapView", isTerrainMapView);
  copy("terrainDetailStrength", isFraction);
  copy("terrainCrackStrength", isLightStrength);
  const terrainFalloff = restoreTerrainDetailFalloff(
    read("terrainDetailFalloff"),
  );
  if (terrainFalloff) restored.terrainDetailFalloff = terrainFalloff;
  copy("showOriginalDIFLightmap", isBoolean);
  copy("rockEdgeBlending", isBoolean);
  copy(
    "rockEdgeAngle",
    (value) =>
      Number.isInteger(value) &&
      value >= MIN_SMOOTHING_ANGLE &&
      value <= MAX_ROCK_EDGE_ANGLE,
  );
  copy(
    "rockEdgeWidthCm",
    (value) =>
      Number.isInteger(value) && value >= 1 && value <= MAX_ROCK_EDGE_WIDTH_CM,
  );
  copy("modernWater", isBoolean);
  copy("modernTrees", isBoolean);
  copy("modernRain", isBoolean);
  copy("modernLightning", isBoolean);
  copy("terrainGrass", isBoolean);
  // Infer legacy modes from saved choices before applying feature defaults.
  if (
    restored.graphicsMode === undefined &&
    (selectGraphicsMode(restored) === "modern" ||
      saved.modernSunlight === true ||
      saved.additionalTextureMaps === true ||
      (migrateTextureMaps &&
        !isBoolean(saved.additionalTextureMaps) &&
        (saved.pbrInteriors === true || saved.pbrStatics === true)))
  ) {
    restored.graphicsMode = "modern";
  }
  if (
    restored.hdTexturesEnabled === undefined &&
    isBoolean(saved.useHdTexturePack)
  )
    restored.hdTexturesEnabled = saved.useHdTexturePack;
  copy("fogEnabled");
  copy("highQualityFog");
  const fpsLimit = read("fpsLimit");
  if (fpsLimit === null || Number.isInteger(fpsLimit))
    restored.fpsLimit = fpsLimit;
  copy("renderScale", (value) => RENDER_SCALE_OPTIONS.includes(value));
  return restored;
}

type GraphicsSelectionState = GraphicsPreferences & {
  access: { canDisableFog: boolean; canShowDebugVisuals: boolean };
  fogEnabledOverride: boolean | null;
};

/** Effective fog: forced on where the mode can't disable it, otherwise the
 *  URL override wins over the preference. */
export function selectFogEnabled(state: GraphicsSelectionState): boolean {
  return (
    !state.access.canDisableFog ||
    (state.fogEnabledOverride ?? state.fogEnabled)
  );
}

export function selectTerrainMapView(
  state: GraphicsSelectionState,
): TerrainMapView {
  return state.access.canShowDebugVisuals &&
    availableTerrainView(state.terrainMapView, isModernRendering(state))
    ? state.terrainMapView
    : "shaded";
}

export function selectOriginalDIFLightmap(
  state: GraphicsSelectionState,
): boolean {
  return state.access.canShowDebugVisuals && state.showOriginalDIFLightmap;
}

/** Effective debug mode, gated by what the mode allows. */
export function selectDebugMode(state: GraphicsSelectionState): boolean {
  return state.access.canShowDebugVisuals && state.debugMode;
}

const DEFAULT_WORLD_SHADOW_SIZE = performanceTuning.worldShadowSize.desktop;
const CONSTRAINED_WORLD_SHADOW_SIZE =
  performanceTuning.worldShadowSize.constrained;
type WorldShadowSize =
  | 1024
  | 2048
  | 4096
  | typeof DEFAULT_WORLD_SHADOW_SIZE
  | typeof CONSTRAINED_WORLD_SHADOW_SIZE;

/** Resolve before creating the shadow target, so constrained devices never
 * allocate a larger default first. Explicit comparison URLs take precedence. */
export function selectWorldShadowSize(
  search: string,
  signals: DeviceSignals = readDeviceSignals(),
): {
  size: WorldShadowSize;
  source: "override" | "device-default";
  constrained: boolean;
} {
  const { constrained } = classifyDevice(signals);
  const value = new URLSearchParams(search).get("worldShadowSize");
  if (value === "1024" || value === "2048" || value === "4096")
    return {
      size: Number(value) as WorldShadowSize,
      source: "override",
      constrained,
    };
  return {
    size: constrained
      ? CONSTRAINED_WORLD_SHADOW_SIZE
      : DEFAULT_WORLD_SHADOW_SIZE,
    source: "device-default",
    constrained,
  };
}

export function readWorldShadowSize(
  search: string,
  signals?: DeviceSignals,
): number {
  return selectWorldShadowSize(search, signals).size;
}

/** Color grading and effect definitions shared with clip validation. */
export const TONE_MAPPERS = {
  original: "Original (no curve)",
  neutral: "Khronos PBR Neutral",
  aces: "ACES Filmic",
  agx: "AgX",
  reinhard: "Reinhard",
} as const;
export type ToneMapper = keyof typeof TONE_MAPPERS;

function slider(
  label: string,
  min: number,
  max: number,
  neutral = 0,
  step = 0.01,
  unit = "",
) {
  return { label, min, max, neutral, step, unit };
}
const stops = (label: string) => slider(label, -2, 2, 0, 0.05, " EV");

// Bounds for manual grades in saved clips. An absent value is neutral.
export const COLOR_ADJUSTMENTS = {
  exposure: slider("Exposure", -4, 4, 0, 0.05, " EV"),
  brightness: slider("Brightness", -0.5, 0.5),
  contrast: slider("Contrast", 0, 2, 1),
  gamma: slider("Gamma", 0.4, 2.5, 1),
  temperature: slider("Temperature", -1, 1),
  tint: slider("Tint", -1, 1),
  saturation: slider("Saturation", 0, 2, 1),
  vibrance: slider("Vibrance", -1, 1),
  hue: slider("Hue shift", -180, 180, 0, 1, "°"),
  shadows: stops("Shadows"),
  shadowRed: stops("Red"),
  shadowGreen: stops("Green"),
  shadowBlue: stops("Blue"),
  midtones: stops("Midtones"),
  midtoneRed: stops("Red"),
  midtoneGreen: stops("Green"),
  midtoneBlue: stops("Blue"),
  highlights: stops("Highlights"),
  highlightRed: stops("Red"),
  highlightGreen: stops("Green"),
  highlightBlue: stops("Blue"),
};
export type ColorAdjustment = keyof typeof COLOR_ADJUSTMENTS;
export type ColorAdjustments = Readonly<
  Partial<Record<ColorAdjustment, number>>
>;
export const COLOR_ADJUSTMENT_KEYS = Object.keys(
  COLOR_ADJUSTMENTS,
) as ColorAdjustment[];
export function hasDisplayAdjustments(adjustments: ColorAdjustments) {
  return COLOR_ADJUSTMENT_KEYS.some(
    (key) =>
      key !== "exposure" &&
      adjustments[key] !== undefined &&
      adjustments[key] !== COLOR_ADJUSTMENTS[key].neutral,
  );
}

const threeLutUrl = (file: string) =>
  `https://raw.githubusercontent.com/mrdoob/three.js/r186/examples/luts/${encodeURIComponent(file)}`;

export const COLOR_GRADE_PATHS = {
  "Bourbon 64": threeLutUrl("Bourbon 64.CUBE"),
  "Chemical 168": threeLutUrl("Chemical 168.CUBE"),
  "Clayton 33": threeLutUrl("Clayton 33.CUBE"),
  "Cubicle 99": threeLutUrl("Cubicle 99.CUBE"),
  "Remy 24": threeLutUrl("Remy 24.CUBE"),
  "Presetpro-Cinematic": threeLutUrl("Presetpro-Cinematic.3dl"),
  NeutralLUT: threeLutUrl("NeutralLUT.png"),
  "B&WLUT": threeLutUrl("B&WLUT.png"),
  NightLUT: threeLutUrl("NightLUT.png"),
  "Fuji Velvia 50": "luts/film/fuji-velvia-50.png",
  "Kodak Portra 160 NC": "luts/film/kodak-portra-160-nc.png",
  "Ilford HP5 Plus 400": "luts/film/ilford-hp5-plus-400.png",
} as const;

export const GRAPHICS_EFFECTS = {
  bloom: "Bloom",
  tiltShift: "Tilt-shift",
  vignette: "Vignette",
  grain: "Film grain",
  scanlines: "Scanlines",
  chromaticAberration: "Chromatic aberration",
  crtPhosphorMask: "CRT phosphor mask",
} as const;

export type GraphicsEffect = keyof typeof GRAPHICS_EFFECTS;
export type ColorGradePreset = keyof typeof COLOR_GRADE_PATHS;
export type ColorGrade = "off" | ColorGradePreset;

export const GRAPHICS_EFFECT_KEYS = Object.keys(
  GRAPHICS_EFFECTS,
) as GraphicsEffect[];

export interface ClipGraphicsEffects {
  readonly intensity: Readonly<Partial<Record<GraphicsEffect, number>>>;
  readonly toneMapping?: ToneMapper;
  readonly adjustments?: ColorAdjustments;
  readonly grade?: Readonly<{ name: ColorGradePreset; intensity: number }>;
}

export type GraphicsEffects = Record<GraphicsEffect, boolean> & {
  enabled: boolean;
  toneMapping: ToneMapper;
  adjustments: ColorAdjustments;
  colorGrade: ColorGrade;
  gradeIntensity: number;
  gradeStatus: "idle" | "loading" | "error";
  awaitingFirstFrame: boolean;
  intensity: Record<GraphicsEffect, number>;
};

export function createDefaultGraphicsEffects(): GraphicsEffects {
  return {
    enabled: true,
    toneMapping: "original",
    adjustments: {},
    colorGrade: "off",
    gradeIntensity: 1,
    gradeStatus: "idle",
    awaitingFirstFrame: false,
    bloom: false,
    tiltShift: false,
    vignette: false,
    grain: false,
    scanlines: false,
    chromaticAberration: false,
    crtPhosphorMask: false,
    intensity: {
      bloom: 0.5,
      tiltShift: 0.6,
      vignette: 0.8,
      grain: 0.5,
      scanlines: 0.5,
      chromaticAberration: 0.5,
      crtPhosphorMask: 0.5,
    },
  };
}

export function hasSceneToneMapping(effects: GraphicsEffects): boolean {
  return (
    effects.toneMapping !== "original" ||
    (effects.adjustments.exposure ?? 0) !== 0
  );
}

export function hasSelectedPostEffects(effects: GraphicsEffects): boolean {
  return (
    hasDisplayAdjustments(effects.adjustments) ||
    effects.colorGrade !== "off" ||
    GRAPHICS_EFFECT_KEYS.some((effect) => effects[effect])
  );
}

export function hasVisiblePostEffects(effects: GraphicsEffects): boolean {
  return (
    hasDisplayAdjustments(effects.adjustments) ||
    (effects.colorGrade !== "off" && effects.gradeIntensity > 0) ||
    GRAPHICS_EFFECT_KEYS.some(
      (effect) => effects[effect] && effects.intensity[effect] > 0,
    )
  );
}
