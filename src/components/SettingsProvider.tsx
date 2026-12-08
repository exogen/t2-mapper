import {
  type Dispatch,
  ReactNode,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { shallow } from "zustand/shallow";
import { useFogQueryState, useModeQueryState } from "./useQueryParams";
import { useTouchDevice } from "./useTouchDevice";
import { useDataSource } from "../state/gameEntityStore";
import { applyModeFeatureAccess } from "./modeFeatureAccess";
import { clipStore } from "../state/clipStore";
import {
  selectDebugMode,
  selectGraphicsMode,
  selectHdTexturesEnabled,
  selectOriginalDIFLightmap,
  selectTerrainMapView,
  selectFogEnabled,
  type GraphicsMode,
  type TerrainDetailFalloff,
} from "../graphicsSettings";
import {
  clearFogEnabledOverride,
  readPersistedSettings,
  setGraphicsMode,
  setPreference,
  settingsStore,
  updateHudPreference,
  type CcPlayerNames,
  type FlagColorMode,
  type FlagReturnCamera,
  type HudPosition,
  type HudStyle,
  type IffVisibility,
  type MatchHudStyle,
  type Preferences,
  type ScoreStyle,
  type ServerBrowserView,
  type SettingsState,
  type TouchMode,
} from "../state/settingsStore";
import type { TeamColorScheme } from "../iffTheme";

export type {
  CcPlayerNames,
  HudPosition,
  HudStyle,
  IffVisibility,
  MatchHudStyle,
  ScoreStyle,
  ServerBrowserView,
  TouchMode,
} from "../state/settingsStore";
export {
  DEFAULT_MOUSE_SENSITIVITY,
  MAX_JOYSTICK_OPACITY,
  MAX_MOUSE_SENSITIVITY,
  MAX_SPEED_MULTIPLIER,
  MIN_JOYSTICK_OPACITY,
  MIN_MOUSE_SENSITIVITY,
  MIN_SPEED_MULTIPLIER,
} from "../state/settingsStore";

type StateSetter<T> = Dispatch<SetStateAction<T>>;

type SettingsContextType = {
  graphicsMode: GraphicsMode;
  setGraphicsMode: (mode: GraphicsMode) => void;
  clipPlaybackActive: boolean;
  clipHudLocked: boolean;
  canDisableFog: boolean;
  fogEnabled: boolean;
  setFogEnabled: StateSetter<boolean>;
  clearFogEnabledOverride: () => void;
  highQualityFog: boolean;
  setHighQualityFog: StateSetter<boolean>;
  fov: number;
  setFov: StateSetter<number>;
  zoomSpeedMs: number;
  setZoomSpeedMs: StateSetter<number>;
  audioEnabled: boolean;
  setAudioEnabled: StateSetter<boolean>;
  animationEnabled: boolean;
  setAnimationEnabled: StateSetter<boolean>;
  shadowsEnabled: boolean;
  shadowedFog: boolean;
  fogShadowStrength: number;
  fogVariation: number;
  sunHazeStrength: number;
  horizonAtmosphere: number;
  cloudShadowStrength: number;
  sunStrength: number;
  skyStrength: number;
  setShadowedFog: StateSetter<boolean>;
  setFogShadowStrength: StateSetter<number>;
  setFogVariation: StateSetter<number>;
  setSunHazeStrength: StateSetter<number>;
  setHorizonAtmosphere: StateSetter<number>;
  setCloudShadowStrength: StateSetter<number>;
  setSunStrength: StateSetter<number>;
  setSkyStrength: StateSetter<number>;
  exteriorLightmapFill: number;
  setExteriorLightmapFill: StateSetter<number>;
  exteriorFixtureGlow: number;
  setExteriorFixtureGlow: StateSetter<number>;
  skyRendering: Preferences["skyRendering"];
  setSkyRendering: StateSetter<Preferences["skyRendering"]>;
  terrainParallaxStrength: number;
  setTerrainParallaxStrength: StateSetter<number>;
  terrainMacroNormalStrength: number;
  setTerrainMacroNormalStrength: StateSetter<number>;
  terrainMacroNormalTiling: number;
  setTerrainMacroNormalTiling: StateSetter<number>;
  terrainNormalStrength: number;
  setTerrainNormalStrength: StateSetter<number>;
  terrainDetailStrength: number;
  setTerrainDetailStrength: StateSetter<number>;
  terrainCrackStrength: number;
  setTerrainCrackStrength: StateSetter<number>;
  terrainDetailFalloff: TerrainDetailFalloff;
  setTerrainDetailFalloff: StateSetter<TerrainDetailFalloff>;
  rockEdgeBlending: boolean;
  setRockEdgeBlending: StateSetter<boolean>;
  rockEdgeAngle: number;
  setRockEdgeAngle: StateSetter<number>;
  rockEdgeWidthCm: number;
  setRockEdgeWidthCm: StateSetter<number>;
  modernWater: boolean;
  setModernWater: StateSetter<boolean>;
  modernTrees: boolean;
  setModernTrees: StateSetter<boolean>;
  modernRain: boolean;
  setModernRain: StateSetter<boolean>;
  modernLightning: boolean;
  setModernLightning: StateSetter<boolean>;
  terrainGrass: boolean;
  setTerrainGrass: StateSetter<boolean>;
  hdTexturesEnabled: boolean;
  hdTexturesDefaultEnabled: boolean;
  setHdTexturesEnabled: StateSetter<boolean>;
  setShadowsEnabled: StateSetter<boolean>;
  warriorName: string;
  setWarriorName: StateSetter<string>;
  audioVolume: number;
  setAudioVolume: StateSetter<number>;
  commentaryEnabled: boolean;
  setCommentaryEnabled: StateSetter<boolean>;
  commentarySubtitles: boolean;
  setCommentarySubtitles: StateSetter<boolean>;
  adjustAudioSpeed: boolean;
  setAdjustAudioSpeed: StateSetter<boolean>;
  sidebarOpen: boolean;
  setSidebarOpen: StateSetter<boolean>;
  fpsLimit: number | null;
  setFpsLimit: StateSetter<number | null>;
  renderScale: number;
  setRenderScale: StateSetter<number>;
  showInputOverlay: boolean;
  setShowInputOverlay: StateSetter<boolean>;
  showChat: boolean;
  setShowChat: StateSetter<boolean>;
  chatHudStyle: HudStyle;
  setChatHudStyle: StateSetter<HudStyle>;
  showMatchHud: boolean;
  setShowMatchHud: StateSetter<boolean>;
  matchHudStyle: MatchHudStyle;
  setMatchHudStyle: StateSetter<MatchHudStyle>;
  scoreStyle: ScoreStyle;
  setScoreStyle: StateSetter<ScoreStyle>;
  showScoreHud: boolean;
  setShowScoreHud: (enabled: boolean) => void;
  scoreHudPosition: HudPosition;
  setScoreHudPosition: (position: HudPosition) => void;
  showQuickCamHud: boolean;
  setShowQuickCamHud: (enabled: boolean) => void;
  quickCamHudPosition: HudPosition;
  setQuickCamHudPosition: (position: HudPosition) => void;
  quickCamHideUnassignedSlots: boolean;
  setQuickCamHideUnassignedSlots: StateSetter<boolean>;
  quickCamDetachOnRecall: boolean;
  setQuickCamDetachOnRecall: StateSetter<boolean>;
  scoreHudStyle: HudStyle;
  setScoreHudStyle: StateSetter<HudStyle>;
  showReticle: boolean;
  setShowReticle: StateSetter<boolean>;
  showCompass: boolean;
  setShowCompass: StateSetter<boolean>;
  serverBrowserView: ServerBrowserView;
  setServerBrowserView: StateSetter<ServerBrowserView>;
  showIffs: IffVisibility;
  setShowIffs: StateSetter<IffVisibility>;
  iffMaxDistance: number;
  setIffMaxDistance: StateSetter<number>;
  observerTeamColors: TeamColorScheme;
  setObserverTeamColors: StateSetter<TeamColorScheme>;
  flagColorMode: FlagColorMode;
  setFlagColorMode: StateSetter<FlagColorMode>;
  followTeamIff: boolean;
  setFollowTeamIff: StateSetter<boolean>;
  firstPersonTeamIff: boolean;
  setFirstPersonTeamIff: StateSetter<boolean>;
  ccPlayerNames: CcPlayerNames;
  setCcPlayerNames: StateSetter<CcPlayerNames>;
  followBehindPlayer: boolean;
  setFollowBehindPlayer: StateSetter<boolean>;
  flagReturnCamera: FlagReturnCamera;
  setFlagReturnCamera: StateSetter<FlagReturnCamera>;
};

type DebugContextType = {
  showOriginalDIFLightmap: boolean;
  setShowOriginalDIFLightmap: StateSetter<boolean>;
  terrainMapView: Preferences["terrainMapView"];
  setTerrainMapView: StateSetter<Preferences["terrainMapView"]>;
  canShowDebugVisuals: boolean;
  canShowEntityList: boolean;
  debugMode: boolean;
  setDebugMode: StateSetter<boolean>;
  renderOnDemand: boolean;
  setRenderOnDemand: StateSetter<boolean>;
  lodEnabled: boolean;
  setLodEnabled: StateSetter<boolean>;
  showFpsMeter: boolean;
  setShowFpsMeter: StateSetter<boolean>;
  loadKtx2Textures: boolean;
  setLoadKtx2Textures: StateSetter<boolean>;
  loadWebpTextures: boolean;
  setLoadWebpTextures: StateSetter<boolean>;
  aimCorrection: boolean;
  setAimCorrection: StateSetter<boolean>;
  playerInterpolation: Preferences["playerInterpolation"];
  setPlayerInterpolation: StateSetter<Preferences["playerInterpolation"]>;
};

type ControlsContextType = {
  speedMultiplier: number;
  setSpeedMultiplier: StateSetter<number>;
  mouseSensitivity: number;
  setMouseSensitivity: StateSetter<number>;
  invertLookY: boolean;
  setInvertLookY: StateSetter<boolean>;
  clickToCycle: boolean;
  setClickToCycle: StateSetter<boolean>;
  touchMode: TouchMode;
  setTouchMode: StateSetter<TouchMode>;
  joystickOpacity: number;
  setJoystickOpacity: StateSetter<number>;
  invertScroll: boolean;
  setInvertScroll: StateSetter<boolean>;
  invertDrag: boolean;
  setInvertDrag: StateSetter<boolean>;
  invertJoystick: boolean;
  setInvertJoystick: StateSetter<boolean>;
};

function setter<K extends Exclude<keyof Preferences, "hudPreferences">>(
  key: K,
): StateSetter<Preferences[K]> {
  return (action) => setPreference(key, action);
}

const settingsActions = {
  setGraphicsMode,
  setFogEnabled: ((action) => {
    setPreference("fogEnabled", action);
    clearFogEnabledOverride();
  }) as StateSetter<boolean>,
  clearFogEnabledOverride: () => clearFogEnabledOverride(),
  setHighQualityFog: setter("highQualityFog"),
  setFov: setter("fov"),
  setZoomSpeedMs: setter("zoomSpeedMs"),
  setAudioEnabled: setter("audioEnabled"),
  setAnimationEnabled: setter("animationEnabled"),
  setShadowsEnabled: setter("shadowsEnabled"),
  setShadowedFog: setter("shadowedFog"),
  setFogShadowStrength: setter("fogShadowStrength"),
  setFogVariation: setter("fogVariation"),
  setSunHazeStrength: setter("sunHazeStrength"),
  setHorizonAtmosphere: setter("horizonAtmosphere"),
  setCloudShadowStrength: setter("cloudShadowStrength"),
  setSunStrength: setter("sunStrength"),
  setSkyStrength: setter("skyStrength"),
  setExteriorLightmapFill: setter("exteriorLightmapFill"),
  setExteriorFixtureGlow: setter("exteriorFixtureGlow"),
  setSkyRendering: setter("skyRendering"),
  setTerrainParallaxStrength: setter("terrainParallaxStrength"),
  setTerrainMacroNormalStrength: setter("terrainMacroNormalStrength"),
  setTerrainMacroNormalTiling: setter("terrainMacroNormalTiling"),
  setTerrainNormalStrength: setter("terrainNormalStrength"),
  setTerrainDetailStrength: setter("terrainDetailStrength"),
  setTerrainCrackStrength: setter("terrainCrackStrength"),
  setTerrainDetailFalloff: setter("terrainDetailFalloff"),
  setRockEdgeBlending: setter("rockEdgeBlending"),
  setRockEdgeAngle: setter("rockEdgeAngle"),
  setRockEdgeWidthCm: setter("rockEdgeWidthCm"),
  setModernWater: setter("modernWater"),
  setModernTrees: setter("modernTrees"),
  setModernRain: setter("modernRain"),
  setModernLightning: setter("modernLightning"),
  setTerrainGrass: setter("terrainGrass"),
  setHdTexturesEnabled: setter("hdTexturesEnabled"),
  setWarriorName: setter("warriorName"),
  setAudioVolume: setter("audioVolume"),
  setCommentaryEnabled: setter("commentaryEnabled"),
  setCommentarySubtitles: setter("commentarySubtitles"),
  setAdjustAudioSpeed: setter("adjustAudioSpeed"),
  setSidebarOpen: setter("sidebarOpen"),
  setFpsLimit: setter("fpsLimit"),
  setRenderScale: setter("renderScale"),
  setShowInputOverlay: setter("showInputOverlay"),
  setShowChat: setter("showChat"),
  setChatHudStyle: setter("chatHudStyle"),
  setShowMatchHud: setter("showMatchHud"),
  setMatchHudStyle: setter("matchHudStyle"),
  setScoreStyle: setter("scoreStyle"),
  setShowScoreHud: (enabled: boolean) =>
    updateHudPreference("score", { enabled }),
  setScoreHudPosition: (position: HudPosition) =>
    updateHudPreference("score", { position }),
  setShowQuickCamHud: (enabled: boolean) =>
    updateHudPreference("quickCam", { enabled }),
  setQuickCamHudPosition: (position: HudPosition) =>
    updateHudPreference("quickCam", { position }),
  setQuickCamHideUnassignedSlots: setter("quickCamHideUnassignedSlots"),
  setQuickCamDetachOnRecall: setter("quickCamDetachOnRecall"),
  setScoreHudStyle: setter("scoreHudStyle"),
  setShowReticle: setter("showReticle"),
  setShowCompass: setter("showCompass"),
  setServerBrowserView: setter("serverBrowserView"),
  setShowIffs: setter("showIffs"),
  setIffMaxDistance: setter("iffMaxDistance"),
  setObserverTeamColors: setter("observerTeamColors"),
  setFlagColorMode: setter("flagColorMode"),
  setFollowTeamIff: setter("followTeamIff"),
  setFirstPersonTeamIff: setter("firstPersonTeamIff"),
  setCcPlayerNames: setter("ccPlayerNames"),
  setFollowBehindPlayer: setter("followBehindPlayer"),
  setFlagReturnCamera: setter("flagReturnCamera"),
};

function selectSettings(
  state: SettingsState,
): Omit<SettingsContextType, "clipPlaybackActive" | "clipHudLocked"> {
  return {
    ...settingsActions,
    graphicsMode: selectGraphicsMode(state),
    canDisableFog: state.access.canDisableFog,
    fogEnabled: selectFogEnabled(state),
    highQualityFog: state.highQualityFog,
    fov: state.fov,
    zoomSpeedMs: state.zoomSpeedMs,
    audioEnabled: state.audioEnabled,
    animationEnabled: state.animationEnabled,
    shadowsEnabled: state.shadowsEnabled,
    shadowedFog: state.shadowedFog,
    fogShadowStrength: state.fogShadowStrength,
    fogVariation: state.fogVariation,
    sunHazeStrength: state.sunHazeStrength,
    horizonAtmosphere: state.horizonAtmosphere,
    cloudShadowStrength: state.cloudShadowStrength,
    sunStrength: state.sunStrength,
    skyStrength: state.skyStrength,
    exteriorLightmapFill: state.exteriorLightmapFill,
    exteriorFixtureGlow: state.exteriorFixtureGlow,
    skyRendering: state.skyRendering,
    terrainMacroNormalStrength: state.terrainMacroNormalStrength,
    terrainMacroNormalTiling: state.terrainMacroNormalTiling,
    terrainNormalStrength: state.terrainNormalStrength,
    terrainParallaxStrength: state.terrainParallaxStrength,
    terrainDetailStrength: state.terrainDetailStrength,
    terrainCrackStrength: state.terrainCrackStrength,
    terrainDetailFalloff: state.terrainDetailFalloff,
    rockEdgeBlending: state.rockEdgeBlending,
    rockEdgeAngle: state.rockEdgeAngle,
    rockEdgeWidthCm: state.rockEdgeWidthCm,
    modernWater: state.modernWater,
    modernTrees: state.modernTrees,
    modernRain: state.modernRain,
    modernLightning: state.modernLightning,
    terrainGrass: state.terrainGrass,
    hdTexturesEnabled: selectHdTexturesEnabled(state),
    hdTexturesDefaultEnabled: state.hdTexturesDefaultEnabled,
    warriorName: state.warriorName,
    audioVolume: state.audioVolume,
    commentaryEnabled: state.commentaryEnabled,
    commentarySubtitles: state.commentarySubtitles,
    adjustAudioSpeed: state.adjustAudioSpeed,
    sidebarOpen: state.sidebarOpen,
    fpsLimit: state.fpsLimit,
    renderScale: state.renderScale,
    showInputOverlay: state.showInputOverlay,
    showChat: state.showChat,
    chatHudStyle: state.chatHudStyle,
    showMatchHud: state.showMatchHud,
    matchHudStyle: state.matchHudStyle,
    scoreStyle: state.scoreStyle,
    showScoreHud: state.hudPreferences.score.enabled,
    scoreHudPosition: state.hudPreferences.score.position,
    showQuickCamHud: state.hudPreferences.quickCam.enabled,
    quickCamHudPosition: state.hudPreferences.quickCam.position,
    quickCamHideUnassignedSlots: state.quickCamHideUnassignedSlots,
    quickCamDetachOnRecall: state.quickCamDetachOnRecall,
    scoreHudStyle: state.scoreHudStyle,
    showReticle: state.showReticle,
    showCompass: state.showCompass,
    serverBrowserView: state.serverBrowserView,
    showIffs: state.showIffs,
    iffMaxDistance: state.iffMaxDistance,
    observerTeamColors: state.observerTeamColors,
    flagColorMode: state.flagColorMode,
    followTeamIff: state.followTeamIff,
    firstPersonTeamIff: state.firstPersonTeamIff,
    ccPlayerNames: state.ccPlayerNames,
    followBehindPlayer: state.followBehindPlayer,
    flagReturnCamera: state.flagReturnCamera,
  };
}

const debugActions = {
  setShowOriginalDIFLightmap: setter("showOriginalDIFLightmap"),
  setTerrainMapView: setter("terrainMapView"),
  setDebugMode: setter("debugMode"),
  setRenderOnDemand: setter("renderOnDemand"),
  setLodEnabled: setter("lodEnabled"),
  setShowFpsMeter: setter("showFpsMeter"),
  setLoadKtx2Textures: setter("loadKtx2Textures"),
  setLoadWebpTextures: setter("loadWebpTextures"),
  setAimCorrection: setter("aimCorrection"),
  setPlayerInterpolation: setter("playerInterpolation"),
};

function selectDebug(state: SettingsState): DebugContextType {
  return {
    ...debugActions,
    showOriginalDIFLightmap: selectOriginalDIFLightmap(state),
    canShowDebugVisuals: state.access.canShowDebugVisuals,
    canShowEntityList: state.access.canShowEntityList,
    terrainMapView: selectTerrainMapView(state),
    debugMode: selectDebugMode(state),
    renderOnDemand: state.renderOnDemand,
    lodEnabled: state.lodEnabled,
    showFpsMeter: state.showFpsMeter,
    loadKtx2Textures: state.loadKtx2Textures,
    loadWebpTextures: state.loadWebpTextures,
    aimCorrection: state.aimCorrection,
    playerInterpolation: state.playerInterpolation,
  };
}

const controlsActions = {
  setSpeedMultiplier: setter("speedMultiplier"),
  setMouseSensitivity: setter("mouseSensitivity"),
  setInvertLookY: setter("invertLookY"),
  setClickToCycle: setter("clickToCycle"),
  setTouchMode: setter("touchMode"),
  setJoystickOpacity: setter("joystickOpacity"),
  setInvertScroll: setter("invertScroll"),
  setInvertDrag: setter("invertDrag"),
  setInvertJoystick: setter("invertJoystick"),
};

function selectControls(state: SettingsState): ControlsContextType {
  return {
    ...controlsActions,
    speedMultiplier: state.speedMultiplier,
    mouseSensitivity: state.mouseSensitivity,
    invertLookY: state.invertLookY,
    clickToCycle: state.clickToCycle,
    touchMode: state.touchMode,
    joystickOpacity: state.joystickOpacity,
    invertScroll: state.invertScroll,
    invertDrag: state.invertDrag,
    invertJoystick: state.invertJoystick,
  };
}

/** Viewer preferences. Re-renders only when one of these fields changes. */
export function useSettings(): SettingsContextType {
  const settings = useStoreWithEqualityFn(
    settingsStore,
    selectSettings,
    shallow,
  );
  const { clipPlaybackActive, clipHud } = useStoreWithEqualityFn(
    clipStore,
    (state) => ({
      clipPlaybackActive: state.active !== null,
      clipHud: state.draft ? undefined : state.active?.hud,
    }),
    shallow,
  );
  return {
    ...settings,
    clipPlaybackActive,
    clipHudLocked: !!clipHud,
    showChat: clipHud?.showChat ?? settings.showChat,
    chatHudStyle: clipHud?.chatHudStyle ?? settings.chatHudStyle,
    showMatchHud: clipHud?.showMatchHud ?? settings.showMatchHud,
    matchHudStyle: clipHud?.matchHudStyle ?? settings.matchHudStyle,
    showScoreHud: settings.showScoreHud && !clipPlaybackActive,
    showQuickCamHud: settings.showQuickCamHud && !clipPlaybackActive,
    showInputOverlay: settings.showInputOverlay && !clipPlaybackActive,
  };
}

export function useDebug(): DebugContextType {
  return useStoreWithEqualityFn(settingsStore, selectDebug, shallow);
}

export function useControls(): ControlsContextType {
  return useStoreWithEqualityFn(settingsStore, selectControls, shallow);
}

/**
 * Feeds the settings store what it can't know on its own: the app mode's
 * restrictions, the `?fog=` URL override, and whether this is a touch
 * device (the sidebar preference is only restored on non-touch devices).
 */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const [mode] = useModeQueryState();
  const dataSource = useDataSource();
  const [fogEnabledOverride, setFogEnabledOverride] = useFogQueryState();
  const urlOverrideRef = useRef(fogEnabledOverride);

  useLayoutEffect(() => {
    urlOverrideRef.current = fogEnabledOverride;
    applyModeFeatureAccess(mode, dataSource, fogEnabledOverride);
  }, [mode, dataSource, fogEnabledOverride]);

  // Choosing a fog setting clears the override, which also drops it from
  // the URL.
  useEffect(
    () =>
      settingsStore.subscribe(
        (state) => state.fogEnabledOverride,
        (override) => {
          if (override === null && urlOverrideRef.current !== null)
            setFogEnabledOverride(null);
        },
      ),
    [setFogEnabledOverride],
  );

  const isTouch = useTouchDevice();
  useEffect(() => {
    if (isTouch !== false) return;
    const { sidebarOpen } = readPersistedSettings();
    if (sidebarOpen != null) settingsStore.setState({ sidebarOpen });
  }, [isTouch]);

  return children;
}
