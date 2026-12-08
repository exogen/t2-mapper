import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  isModernFeatureEnabled,
  selectDebugMode,
  selectGraphicsMode,
  selectHdTexturesEnabled,
  selectOriginalDIFLightmap,
  selectSkyRendering,
  selectTerrainMapView,
  selectFogEnabled,
} from "../graphicsSettings";
import {
  clearFogEnabledOverride,
  createSettingsStore,
  DEFAULT_RESOURCE_LOOKAHEAD_MS,
  MAX_RESOURCE_LOOKAHEAD_MS,
  MAX_ZOOM_SPEED_MS,
  setGraphicsMode,
  setPreference,
  updateHudPreference,
  updatePlayerInterpolationPreference,
  type HudPosition,
  type SettingsStore,
} from "./settingsStore";
import {
  DEFAULT_PLAYER_INTERPOLATION,
  RETAIL_PLAYER_INTERPOLATION,
} from "../stream/playerInterpolation";

function stubSaved(saved: object) {
  let stored = JSON.stringify(saved);
  vi.stubGlobal("localStorage", {
    getItem: () => stored,
    setItem: vi.fn((_key: string, value: string) => {
      stored = value;
    }),
  });
}

function lastSaved() {
  return JSON.parse(vi.mocked(localStorage.setItem).mock.lastCall![1]);
}

beforeEach(() => {
  vi.useFakeTimers();
  stubSaved({ debugMode: true, fogEnabled: false });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("starts in Classic and enables every Modern feature on first selection", () => {
  stubSaved({});
  const store = createSettingsStore();
  const features = [
    "shadowedFog",
    "modernTrees",
    "modernWater",
    "modernRain",
    "modernLightning",
    "terrainGrass",
    "rockEdgeBlending",
  ] as const;
  expect(selectGraphicsMode(store.getState())).toBe("classic");
  expect(selectSkyRendering(store.getState())).toBe("original");
  for (const feature of features)
    expect(isModernFeatureEnabled(store.getState(), feature)).toBe(false);
  setGraphicsMode("modern", store);
  expect(selectGraphicsMode(store.getState())).toBe("modern");
  expect(selectSkyRendering(store.getState())).toBe("lit");
  for (const feature of features)
    expect(isModernFeatureEnabled(store.getState(), feature)).toBe(true);
});

it("preserves modern options and diagnostics while Classic is selected and reloaded", () => {
  stubSaved({
    preferencesVersion: 3,
    graphicsMode: "modern",
    modernSunlight: false,
    additionalTextureMaps: false,
    modernRain: true,
    modernWater: false,
    terrainMapView: "normal",
    showOriginalDIFLightmap: true,
  });
  const store = createSettingsStore();
  expect(selectTerrainMapView(store.getState())).toBe("normal");
  expect(selectSkyRendering(store.getState())).toBe("lit");
  expect(selectOriginalDIFLightmap(store.getState())).toBe(true);
  expect(isModernFeatureEnabled(store.getState(), "modernWater")).toBe(false);
  expect(isModernFeatureEnabled(store.getState(), "modernLightning")).toBe(
    true,
  );
  setGraphicsMode("classic", store);
  store.flushChoices();
  expect(lastSaved()).toMatchObject({
    graphicsMode: "classic",
    modernRain: true,
    modernWater: false,
  });
  expect(lastSaved()).not.toHaveProperty("additionalTextureMaps");
  expect(lastSaved()).not.toHaveProperty("modernSunlight");
  expect(lastSaved()).not.toHaveProperty("modernLightning");
  const reloaded = createSettingsStore();
  const classic = reloaded.getState();
  expect(selectGraphicsMode(classic)).toBe("classic");
  expect(selectSkyRendering(classic)).toBe("original");
  expect(isModernFeatureEnabled(classic, "modernRain")).toBe(false);
  expect(selectTerrainMapView(classic)).toBe("shaded");
  expect(selectOriginalDIFLightmap(classic)).toBe(true);
  setGraphicsMode("modern", reloaded);
  const modern = reloaded.getState();
  expect(selectSkyRendering(modern)).toBe("lit");
  expect(isModernFeatureEnabled(modern, "modernRain")).toBe(true);
  expect(isModernFeatureEnabled(modern, "modernWater")).toBe(false);
  expect(isModernFeatureEnabled(modern, "modernLightning")).toBe(true);
  expect(selectTerrainMapView(modern)).toBe("normal");
  expect(selectOriginalDIFLightmap(modern)).toBe(true);
});

it("infers the mode from opted-in features in older saves", () => {
  stubSaved({
    preferencesVersion: 3,
    modernTrees: true,
    modernSunlight: false,
    hdTexturesEnabled: true,
  });
  const store = createSettingsStore();
  expect(selectGraphicsMode(store.getState())).toBe("modern");
  expect(selectHdTexturesEnabled(store.getState())).toBe(false);
  expect(isModernFeatureEnabled(store.getState(), "modernTrees")).toBe(true);
  expect(selectSkyRendering(store.getState())).toBe("lit");

  setPreference("modernTrees", false, store);
  store.flushChoices();
  const reloaded = createSettingsStore().getState();
  expect(selectGraphicsMode(reloaded)).toBe("modern");
  expect(isModernFeatureEnabled(reloaded, "modernTrees")).toBe(false);
  expect(isModernFeatureEnabled(reloaded, "modernRain")).toBe(true);

  stubSaved({ graphicsMode: "auto" });
  expect(selectGraphicsMode(createSettingsStore().getState())).toBe("classic");
});

it.each([true, false])(
  "forces HD textures off in Modern and restores the saved %s preference in Classic",
  (hdTexturesEnabled) => {
    stubSaved({
      preferencesVersion: 3,
      graphicsMode: "classic",
      hdTexturesEnabled,
    });
    const store = createSettingsStore();
    expect(selectHdTexturesEnabled(store.getState())).toBe(hdTexturesEnabled);

    setGraphicsMode("modern", store);
    expect(selectHdTexturesEnabled(store.getState())).toBe(false);
    expect(store.getState().hdTexturesEnabled).toBe(hdTexturesEnabled);
    store.flushChoices();
    expect(lastSaved()).toMatchObject({
      graphicsMode: "modern",
      hdTexturesEnabled,
    });

    const reloaded = createSettingsStore();
    expect(selectHdTexturesEnabled(reloaded.getState())).toBe(false);
    setGraphicsMode("classic", reloaded);
    expect(selectHdTexturesEnabled(reloaded.getState())).toBe(
      hdTexturesEnabled,
    );
  },
);

it.each([
  ["iPhone", false],
  ["Mozilla/5.0 (Macintosh) Version/27.0.1 Safari/605.1.15", false],
  ["Desktop", true],
] as const)(
  "defaults HD textures for %s and remembers an override",
  (userAgent, expected) => {
    vi.stubGlobal("navigator", { userAgent, hardwareConcurrency: 8 });
    stubSaved({ hdTexturesEnabled: "invalid" });
    const store = createSettingsStore();
    expect(store.getState()).toMatchObject({
      hdTexturesEnabled: expected,
      hdTexturesDefaultEnabled: expected,
    });
    const onReload = vi.fn(() =>
      expect(lastSaved().hdTexturesEnabled).toBe(!expected),
    );
    store.subscribe((state) => state.hdTexturesEnabled, onReload);
    setPreference("hdTexturesEnabled", !expected, store);
    expect(onReload).toHaveBeenCalledOnce();
    stubSaved(lastSaved());
    expect(createSettingsStore().getState()).toMatchObject({
      hdTexturesEnabled: !expected,
      hdTexturesDefaultEnabled: expected,
    });
  },
);

it("keeps the HD texture default automatic when another preference is saved", () => {
  vi.stubGlobal("navigator", { userAgent: "Desktop", hardwareConcurrency: 8 });
  const store = createSettingsStore();
  setPreference("invertLookY", true, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved()).not.toHaveProperty("hdTexturesEnabled");
  stubSaved(lastSaved());
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  expect(createSettingsStore().getState()).toMatchObject({
    hdTexturesEnabled: false,
    invertLookY: true,
  });
});

it("persists texture format choices independently before notifying listeners", () => {
  stubSaved({ loadKtx2Textures: "invalid", loadWebpTextures: 1 });
  const store = createSettingsStore();
  expect(store.getState()).toMatchObject({
    loadKtx2Textures: true,
    loadWebpTextures: true,
  });

  const onKtx2Change = vi.fn(() =>
    expect(lastSaved()).toMatchObject({ loadKtx2Textures: false }),
  );
  const onWebpChange = vi.fn(() =>
    expect(lastSaved()).toMatchObject({ loadWebpTextures: false }),
  );
  store.subscribe((state) => state.loadKtx2Textures, onKtx2Change);
  store.subscribe((state) => state.loadWebpTextures, onWebpChange);

  setPreference("loadKtx2Textures", false, store);
  expect(createSettingsStore().getState()).toMatchObject({
    loadKtx2Textures: false,
    loadWebpTextures: true,
  });
  setPreference("loadWebpTextures", false, store);
  expect(createSettingsStore().getState()).toMatchObject({
    loadKtx2Textures: false,
    loadWebpTextures: false,
  });
  expect(onKtx2Change).toHaveBeenCalledOnce();
  expect(onWebpChange).toHaveBeenCalledOnce();
});

it("restores the earlier HD texture preference and gives the current key priority", () => {
  stubSaved({ useHdTexturePack: false });
  expect(createSettingsStore().getState().hdTexturesEnabled).toBe(false);
  stubSaved({ useHdTexturePack: false, hdTexturesEnabled: true });
  expect(createSettingsStore().getState().hdTexturesEnabled).toBe(true);
});

it("defaults to normal vertical look and restores the saved inversion", () => {
  const store = createSettingsStore();
  expect(store.getState().invertLookY).toBe(false);
  setPreference("invertLookY", true, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved().invertLookY).toBe(true);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().invertLookY).toBe(true);
});

it("remembers clip recording help alongside the other preferences", () => {
  const store = createSettingsStore();
  expect(store.getState().hasSeenClipRecordingHelp).toBe(false);
  setPreference("hasSeenClipRecordingHelp", true, store);
  expect(store.getState().hasSeenClipRecordingHelp).toBe(true);
  vi.advanceTimersByTime(500);
  expect(lastSaved().hasSeenClipRecordingHelp).toBe(true);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().hasSeenClipRecordingHelp).toBe(true);
});

it.each([true, false])("restores the clip recording help flag %s", (value) => {
  stubSaved({ hasSeenClipRecordingHelp: value });
  expect(createSettingsStore().getState().hasSeenClipRecordingHelp).toBe(value);
});

it.each([null, 1, "true", {}])(
  "ignores the invalid clip recording help flag %j",
  (value) => {
    stubSaved({ hasSeenClipRecordingHelp: value });
    expect(createSettingsStore().getState().hasSeenClipRecordingHelp).toBe(
      false,
    );
  },
);

it("remembers whether paused demos pause clip recording", () => {
  const store = createSettingsStore();
  expect(store.getState().pauseClipRecordingWhenDemoPaused).toBe(true);
  setPreference("pauseClipRecordingWhenDemoPaused", false, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved().pauseClipRecordingWhenDemoPaused).toBe(false);
  stubSaved(lastSaved());
  const restored = createSettingsStore();
  expect(restored.getState().pauseClipRecordingWhenDemoPaused).toBe(false);
  setPreference("pauseClipRecordingWhenDemoPaused", true, restored);
  vi.advanceTimersByTime(500);
  expect(lastSaved().pauseClipRecordingWhenDemoPaused).toBe(true);

  stubSaved({ pauseClipRecordingWhenDemoPaused: "true" });
  expect(
    createSettingsStore().getState().pauseClipRecordingWhenDemoPaused,
  ).toBe(true);
});

it("retains the aim correction preference and drops the old smoothing flag on save", () => {
  stubSaved({ aimCorrection: false, aimSmoothing: true });
  const store = createSettingsStore();
  expect(store.getState().aimCorrection).toBe(false);
  setPreference("aimCorrection", true, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved().aimCorrection).toBe(true);
  expect(lastSaved()).not.toHaveProperty("aimSmoothing");
});

it("drops retired whole-face options and saves rock edge settings", () => {
  stubSaved({ interiorSmoothingStrength: 0, interiorSmoothingAngle: 60 });
  const store = createSettingsStore();
  expect(store.getState()).not.toHaveProperty("interiorSmoothingStrength");
  expect(store.getState()).not.toHaveProperty("interiorSmoothingAngle");
  setPreference("rockEdgeBlending", true, store);
  setPreference("rockEdgeAngle", 179, store);
  setPreference("rockEdgeWidthCm", 23, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved()).not.toHaveProperty("interiorSmoothingStrength");
  expect(lastSaved()).not.toHaveProperty("interiorSmoothingAngle");
  expect(createSettingsStore().getState()).toMatchObject({
    rockEdgeBlending: true,
    rockEdgeAngle: 179,
    rockEdgeWidthCm: 23,
  });
});

it("falls back to rock edge defaults for invalid saved values", () => {
  stubSaved({
    rockEdgeAngle: 180,
    rockEdgeWidthCm: 51,
    rockEdgeBlending: "true",
  });
  expect(createSettingsStore().getState()).toMatchObject({
    rockEdgeWidthCm: 50,
    rockEdgeAngle: 150,
    rockEdgeBlending: true,
  });
});

it.each([0, 2_125.5])(
  "saves and restores a local CastGenius lookahead of %s ms",
  (lookaheadMs) => {
    const store = createSettingsStore();
    expect(store.getState().localCastLookaheadMs).toBeNull();
    setPreference("localCastLookaheadMs", lookaheadMs, store);
    vi.advanceTimersByTime(500);
    stubSaved(lastSaved());
    const restored = createSettingsStore();
    expect(restored.getState().localCastLookaheadMs).toBe(lookaheadMs);

    setPreference("localCastLookaheadMs", null, restored);
    vi.advanceTimersByTime(500);
    stubSaved(lastSaved());
    expect(createSettingsStore().getState().localCastLookaheadMs).toBeNull();
  },
);

it.each([-1, "2000", true, {}])(
  "ignores an invalid saved local CastGenius lookahead %j",
  (lookaheadMs) => {
    stubSaved({ localCastLookaheadMs: lookaheadMs });
    expect(createSettingsStore().getState().localCastLookaheadMs).toBeNull();
  },
);

it.each([
  0,
  5_000,
  DEFAULT_RESOURCE_LOOKAHEAD_MS,
  12_500,
  MAX_RESOURCE_LOOKAHEAD_MS,
])("saves and restores a resource lookahead of %s ms", (lookaheadMs) => {
  const store = createSettingsStore();
  expect(store.getState().resourceLookaheadMs).toBe(
    DEFAULT_RESOURCE_LOOKAHEAD_MS,
  );
  setPreference("resourceLookaheadMs", lookaheadMs, store);
  vi.advanceTimersByTime(500);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().resourceLookaheadMs).toBe(
    lookaheadMs,
  );
});

it("upgrades the old resource lookahead default and keeps the new default automatic", () => {
  stubSaved({ resourceLookaheadMs: 5_000, invertLookY: true });
  const store = createSettingsStore();
  expect(store.getState()).toMatchObject({
    resourceLookaheadMs: 8_000,
    invertLookY: true,
  });
  setPreference("invertLookY", false, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved()).not.toHaveProperty("resourceLookaheadMs");
  expect(lastSaved()).not.toHaveProperty("resourceLookaheadOverrideMs");
});

it.each([0, 12_500])(
  "restores an older resource lookahead of %s ms",
  (value) => {
    stubSaved({ resourceLookaheadMs: value });
    expect(createSettingsStore().getState().resourceLookaheadMs).toBe(value);
  },
);

it.each([-1, 0.5, MAX_RESOURCE_LOOKAHEAD_MS + 1, "5000", true, {}])(
  "ignores an invalid saved resource lookahead %j",
  (lookaheadMs) => {
    stubSaved({ resourceLookaheadMs: lookaheadMs });
    expect(createSettingsStore().getState().resourceLookaheadMs).toBe(
      DEFAULT_RESOURCE_LOOKAHEAD_MS,
    );
  },
);

it("persists followed team IFF separately for each view mode", () => {
  const store = createSettingsStore();
  expect(store.getState()).toMatchObject({
    followTeamIff: false,
    firstPersonTeamIff: false,
  });
  setPreference("followTeamIff", true, store);
  vi.advanceTimersByTime(500);
  stubSaved(lastSaved());
  const restored = createSettingsStore();
  expect(restored.getState()).toMatchObject({
    followTeamIff: true,
    firstPersonTeamIff: false,
  });
  setPreference("firstPersonTeamIff", true, restored);
  vi.advanceTimersByTime(500);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState()).toMatchObject({
    followTeamIff: true,
    firstPersonTeamIff: true,
  });
});

it("rejects inherited keys as saved observer palettes", () => {
  stubSaved({ observerTeamColors: "toString" });
  expect(createSettingsStore().getState().observerTeamColors).toBe(
    "blueOrange",
  );
});

it("defaults to matching flag teams and persists the possession choice", () => {
  const store = createSettingsStore();
  expect(store.getState().flagColorMode).toBe("matchTeam");
  setPreference("flagColorMode", "possession", store);
  vi.advanceTimersByTime(500);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().flagColorMode).toBe("possession");
});

it("ignores an unknown saved flag color mode", () => {
  stubSaved({ flagColorMode: "observer" });
  expect(createSettingsStore().getState().flagColorMode).toBe("matchTeam");
});

it.each(["holdPosition", "delay"] as const)(
  "saves and restores the flag return camera choice %s",
  (value) => {
    const store = createSettingsStore();
    expect(store.getState().flagReturnCamera).toBe("followHome");
    setPreference("flagReturnCamera", value, store);
    vi.advanceTimersByTime(500);
    stubSaved(lastSaved());
    expect(createSettingsStore().getState().flagReturnCamera).toBe(value);
  },
);

it("follows the flag home when its saved camera choice is invalid", () => {
  stubSaved({ flagReturnCamera: "hold" });
  expect(createSettingsStore().getState().flagReturnCamera).toBe("followHome");
});

it("defaults to the existing IFF distance and restores the slider value", () => {
  const store = createSettingsStore();
  expect(store.getState().iffMaxDistance).toBe(150);
  setPreference("iffMaxDistance", 400, store);
  vi.advanceTimersByTime(500);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().iffMaxDistance).toBe(400);
});

it.each([
  [40, 50],
  [420, 400],
  [425, 450],
  [1200, 1000],
  ["500", 150],
])("restores saved IFF distance %s as %s", (value, expected) => {
  stubSaved({ iffMaxDistance: value });
  expect(createSettingsStore().getState().iffMaxDistance).toBe(expected);
});

it("defaults to the tuned interpolation and persists the selected settings", () => {
  const store = createSettingsStore();
  expect(store.getState().playerInterpolation).toEqual({
    maxLatencyTicks: 0,
    maxPredictionTicks: 30,
    maxWarpTicks: 2,
    minWarpTicks: 0,
  });
  const next = {
    maxLatencyTicks: 1.5,
    maxPredictionTicks: 4,
    maxWarpTicks: 1,
    minWarpTicks: 0.25,
  };
  setPreference("playerInterpolation", next, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved().playerInterpolationOverride).toEqual(next);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().playerInterpolation).toEqual(next);
});

it("upgrades the previous implicit defaults and remembers an explicit retail override", () => {
  stubSaved({ playerInterpolation: RETAIL_PLAYER_INTERPOLATION });
  const store = createSettingsStore();
  expect(store.getState().playerInterpolation).toBe(
    DEFAULT_PLAYER_INTERPOLATION,
  );
  setPreference("playerInterpolation", RETAIL_PLAYER_INTERPOLATION, store);
  vi.advanceTimersByTime(500);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().playerInterpolation).toEqual(
    RETAIL_PLAYER_INTERPOLATION,
  );
  setPreference("playerInterpolation", DEFAULT_PLAYER_INTERPOLATION, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved().playerInterpolationOverride).toEqual(
    DEFAULT_PLAYER_INTERPOLATION,
  );
  expect(lastSaved()).not.toHaveProperty("playerInterpolation");
});

it("restores safe values for invalid or partial player interpolation settings", () => {
  stubSaved({
    playerInterpolation: {
      maxLatencyTicks: 1.4,
      maxPredictionTicks: "20",
      maxWarpTicks: 0,
      minWarpTicks: 2.8,
    },
  });
  expect(createSettingsStore().getState().playerInterpolation).toEqual({
    maxLatencyTicks: 1.4,
    maxPredictionTicks: 30,
    maxWarpTicks: 1,
    minWarpTicks: 2.8,
  });
});

it("defaults to showing the classic Match HUD and persists its preferences independently of mini scores", () => {
  const store = createSettingsStore();
  expect(store.getState().matchHudStyle).toBe("classic");
  expect(store.getState().showMatchHud).toBe(true);
  setPreference("matchHudStyle", "broadcast", store);
  setPreference("showMatchHud", false, store);
  const state = store.getState();
  expect(state.matchHudStyle).toBe("broadcast");
  expect(state.showMatchHud).toBe(false);
  expect(state.hudPreferences.score).toEqual({
    enabled: false,
    position: "left",
  });
  vi.advanceTimersByTime(1000);
  expect(lastSaved().matchHudStyle).toBe("broadcast");
  expect(lastSaved().showMatchHud).toBe(false);
});

it("debounces saves and writes only once preferences change", () => {
  const store = createSettingsStore();
  vi.advanceTimersByTime(1000);
  expect(localStorage.setItem).not.toHaveBeenCalled();
  setPreference("fov", 100, store);
  setPreference("fov", (fov) => fov + 5, store);
  vi.advanceTimersByTime(499);
  expect(localStorage.setItem).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(localStorage.setItem).toHaveBeenCalledTimes(1);
  expect(lastSaved().fov).toBe(105);
  // Mode restrictions and URL overrides aren't preferences.
  store.setState({ fogEnabledOverride: true });
  vi.advanceTimersByTime(1000);
  expect(localStorage.setItem).toHaveBeenCalledTimes(1);
});

it("flushes a pending choice before the save delay elapses", () => {
  stubSaved({});
  const store = createSettingsStore();
  store.flushChoices();
  expect(localStorage.setItem).not.toHaveBeenCalled();
  setPreference("fov", 90, store);
  store.flushChoices();
  expect(lastSaved()).toEqual({ preferencesVersion: 3, fov: 90 });
  vi.advanceTimersByTime(500);
  expect(localStorage.setItem).toHaveBeenCalledOnce();
});

it("saves exactly the preferences chosen, including defaults and null choices", () => {
  stubSaved({});
  const store = createSettingsStore();
  setPreference("fov", 90, store);
  setPreference("fpsLimit", null, store);
  setPreference("localCastLookaheadMs", null, store);
  setPreference("renderOnDemand", true, store);
  store.setState({ sidebarOpen: true, followBehindPlayer: true });
  vi.advanceTimersByTime(500);
  expect(lastSaved()).toEqual({
    preferencesVersion: 3,
    fov: 90,
    fpsLimit: null,
    localCastLookaheadMs: null,
  });
  setPreference("invertLookY", true, createSettingsStore());
  vi.advanceTimersByTime(500);
  expect(lastSaved()).toEqual({
    preferencesVersion: 3,
    fov: 90,
    fpsLimit: null,
    localCastLookaheadMs: null,
    invertLookY: true,
  });
});

it("drops legacy defaults without dropping identifiable choices and marker-based overrides", () => {
  stubSaved({
    fov: 90,
    fpsLimit: null,
    renderScale: 1,
    showChat: false,
    showQuickCamHud: false,
    hdTexturesEnabled: true,
    resourceLookaheadOverrideMs: 5_000,
  });
  const store = createSettingsStore();
  expect(store.getState().resourceLookaheadMs).toBe(5_000);
  expect(localStorage.setItem).not.toHaveBeenCalled();
  setPreference("invertLookY", true, store);
  vi.advanceTimersByTime(500);
  expect(lastSaved()).toEqual({
    preferencesVersion: 3,
    showChat: false,
    hdTexturesEnabled: true,
    resourceLookaheadMs: 5_000,
    invertLookY: true,
  });
});

it("persists HUD and interpolation edits at field granularity and merges disjoint choices", () => {
  stubSaved({});
  const first = createSettingsStore();
  const second = createSettingsStore();
  updateHudPreference("score", { position: "left" }, first);
  updatePlayerInterpolationPreference({ maxLatencyTicks: 0 }, first);
  updatePlayerInterpolationPreference({ maxWarpTicks: 8 }, second);
  vi.advanceTimersByTime(500);
  expect(lastSaved()).toEqual({
    preferencesVersion: 3,
    scoreHudPosition: "left",
    playerInterpolationOverride: { maxLatencyTicks: 0, maxWarpTicks: 8 },
  });
  expect(createSettingsStore().getState().playerInterpolation).toEqual({
    ...DEFAULT_PLAYER_INTERPOLATION,
    maxWarpTicks: 8,
  });
});

it.each([
  [180, 150],
  [140, 140],
])("restores saved FOV %s as %s", (fov, expected) => {
  stubSaved({ fov });
  expect(createSettingsStore().getState().fov).toBe(expected);
});

it("defaults to instant zoom and saves explicitly chosen speeds", () => {
  const store = createSettingsStore();
  expect(store.getState().zoomSpeedMs).toBe(0);

  setPreference("fov", 110, store);
  store.flushChoices();
  expect(lastSaved()).not.toHaveProperty("zoomSpeedMs");

  for (const speed of [MAX_ZOOM_SPEED_MS, 0]) {
    setPreference("zoomSpeedMs", speed, store);
    store.flushChoices();
    expect(lastSaved()).toMatchObject({ fov: 110, zoomSpeedMs: speed });
    expect(createSettingsStore().getState().zoomSpeedMs).toBe(speed);
  }
});

it.each([-1, MAX_ZOOM_SPEED_MS + 1, 100.5, "100"])(
  "ignores invalid saved zoom speed %s",
  (zoomSpeedMs) => {
    stubSaved({ zoomSpeedMs });
    expect(createSettingsStore().getState().zoomSpeedMs).toBe(0);
  },
);

it("restores a hidden Broadcast Match HUD without losing its style", () => {
  stubSaved({ showMatchHud: false, matchHudStyle: "broadcast" });
  const state = createSettingsStore().getState();
  expect(state.matchHudStyle).toBe("broadcast");
  expect(state.showMatchHud).toBe(false);
});

it("defaults to Classic scores and persists Competition independently of the HUD layout", () => {
  const store = createSettingsStore();
  expect(store.getState().scoreStyle).toBe("classic");
  setPreference("scoreStyle", "competition", store);
  expect(store.getState().scoreStyle).toBe("competition");
  expect(store.getState().matchHudStyle).toBe("classic");
  vi.advanceTimersByTime(1000);
  expect(lastSaved().scoreStyle).toBe("competition");
});

it("restores the Competition score preference", () => {
  stubSaved({ scoreStyle: "competition" });
  expect(createSettingsStore().getState().scoreStyle).toBe("competition");
});

it("defaults timeline spoilers to visible and remembers an explicit choice", () => {
  const store = createSettingsStore();
  expect(store.getState().timelineNoSpoilers).toBe(false);

  setPreference("fov", 110, store);
  store.flushChoices();
  expect(lastSaved()).not.toHaveProperty("timelineNoSpoilers");

  for (const timelineNoSpoilers of [true, false]) {
    setPreference("timelineNoSpoilers", timelineNoSpoilers, store);
    store.flushChoices();
    expect(lastSaved()).toMatchObject({ timelineNoSpoilers });
    expect(createSettingsStore().getState().timelineNoSpoilers).toBe(
      timelineNoSpoilers,
    );
  }
});

it("ignores invalid saved values", () => {
  stubSaved({
    scoreStyle: "fancy",
    renderScale: 0.3,
    fpsLimit: 29.5,
    speedMultiplier: 5,
    clickToCycle: "yes",
    timelineNoSpoilers: "yes",
  });
  const state = createSettingsStore().getState();
  expect(state.scoreStyle).toBe("classic");
  expect(state.renderScale).toBe(1);
  expect(state.fpsLimit).toBeNull();
  expect(state.speedMultiplier).toBe(1);
  expect(state.clickToCycle).toBe(true);
  expect(state.timelineNoSpoilers).toBe(false);
});

it.each([
  [0.305239898989899, 0.31],
  [0.37373737373737376, 0.37],
  [0.001, 0.01],
  [0.15, 0.15],
])(
  "restores saved fly speed %s to the controls' percentage step %s",
  (saved, expected) => {
    stubSaved({ speedMultiplier: saved });
    expect(createSettingsStore().getState().speedMultiplier).toBe(expected);
  },
);

it("leaves the sidebar closed until the touch check restores it", () => {
  stubSaved({ sidebarOpen: true });
  expect(createSettingsStore().getState().sidebarOpen).toBe(false);
});

it("defaults to normal Quick Cam recall and remembers detaching on repeat", () => {
  const store = createSettingsStore();
  expect(store.getState().quickCamDetachOnRecall).toBe(false);
  setPreference("quickCamDetachOnRecall", true, store);
  vi.advanceTimersByTime(500);
  stubSaved(lastSaved());
  expect(createSettingsStore().getState().quickCamDetachOnRecall).toBe(true);
});

it("defaults to showing unassigned quick cam slots and persists hiding them", () => {
  const store = createSettingsStore();
  expect(store.getState().quickCamHideUnassignedSlots).toBe(false);
  setPreference("quickCamHideUnassignedSlots", true, store);
  vi.advanceTimersByTime(1000);
  expect(lastSaved().quickCamHideUnassignedSlots).toBe(true);
});

it.each([true, false])(
  "restores the global hide-unassigned preference %s",
  (value) => {
    stubSaved({ quickCamHideUnassignedSlots: value });
    expect(createSettingsStore().getState().quickCamHideUnassignedSlots).toBe(
      value,
    );
  },
);

it("applies mode restrictions and the URL override without touching the preferences", () => {
  const store = createSettingsStore();
  store.setState({ terrainMapView: "height", graphicsMode: "classic" });
  expect(selectTerrainMapView(store.getState())).toBe("shaded");
  setGraphicsMode("modern", store);
  expect(selectTerrainMapView(store.getState())).toBe("height");
  expect(selectDebugMode(store.getState())).toBe(true);
  expect(selectFogEnabled(store.getState())).toBe(false);

  store.setState({
    access: {
      canDisableFog: false,
      canShowDebugVisuals: false,
      canShowEntityList: false,
    },
    fogEnabledOverride: false,
  });
  expect(selectTerrainMapView(store.getState())).toBe("shaded");
  expect(selectDebugMode(store.getState())).toBe(false);
  expect(selectFogEnabled(store.getState())).toBe(true);
  setPreference("fogEnabled", false, store);
  setPreference("debugMode", true, store);
  expect(selectFogEnabled(store.getState())).toBe(true);
  expect(selectDebugMode(store.getState())).toBe(false);

  store.setState({
    access: {
      canDisableFog: true,
      canShowDebugVisuals: true,
      canShowEntityList: true,
    },
    fogEnabledOverride: true,
  });
  expect(selectFogEnabled(store.getState())).toBe(true);
  clearFogEnabledOverride(store);
  expect(selectFogEnabled(store.getState())).toBe(false);
  expect(selectDebugMode(store.getState())).toBe(true);
});

it.each([
  [{ showScoreHud: true }, "left", true],
  [{ showScoreHud: false, scoreHudStyle: "solid" }, "left", false],
  [{ scoreHudStyle: "transparent" }, "left", false],
  [{}, "left", false],
  [{ showScoreHud: true, scoreHudPosition: "right" }, "right", true],
  [{ scoreHudPosition: "right" }, "right", false],
  [{ showScoreHud: false, scoreHudPosition: "right" }, "right", false],
])(
  "restores mini score HUD preferences from %j as %s, enabled %s",
  (saved, position, enabled) => {
    stubSaved(saved);
    const { hudPreferences } = createSettingsStore().getState();
    expect(hudPreferences.score).toEqual({ position, enabled });
    expect(hudPreferences.quickCam).toEqual({
      position: "left",
      enabled: false,
    });
  },
);

it.each([
  [{}, "left", false],
  [{ showQuickCamHud: true }, "left", true],
  [{ quickCamHudPosition: "right" }, "right", false],
  [{ showQuickCamHud: true, quickCamHudPosition: "right" }, "right", true],
  [{ showQuickCamHud: false, quickCamHudPosition: "right" }, "right", false],
])(
  "restores quick cam HUD preferences from %j as %s, enabled %s",
  (saved, position, enabled) => {
    stubSaved(saved);
    expect(createSettingsStore().getState().hudPreferences.quickCam).toEqual({
      position,
      enabled,
    });
  },
);

it.each<HudPosition>(["left", "right"])(
  "gives the most recently selected HUD the %s position and persists both choices",
  (position) => {
    const store: SettingsStore = createSettingsStore();
    const huds = () => store.getState().hudPreferences;
    updateHudPreference("score", { position }, store);
    updateHudPreference("quickCam", { position }, store);
    expect(huds().score.enabled).toBe(false);
    expect(huds().quickCam.enabled).toBe(false);
    updateHudPreference("score", { enabled: true }, store);
    updateHudPreference("quickCam", { enabled: true }, store);
    expect(huds().score).toEqual({ position, enabled: false });
    expect(huds().quickCam).toEqual({ position, enabled: true });

    updateHudPreference("score", { enabled: true }, store);
    expect(huds().score).toEqual({ position, enabled: true });
    expect(huds().quickCam.enabled).toBe(false);

    const opposite = position === "left" ? "right" : "left";
    updateHudPreference("quickCam", { position: opposite }, store);
    updateHudPreference("quickCam", { enabled: true }, store);
    expect(huds().score.position).toBe(position);
    expect(huds().quickCam.position).toBe(opposite);
    vi.advanceTimersByTime(500);
    expect(lastSaved()).toMatchObject({
      scoreHudPosition: position,
      quickCamHudPosition: opposite,
      showScoreHud: true,
      showQuickCamHud: true,
    });

    updateHudPreference("quickCam", { enabled: false }, store);
    expect(huds().quickCam).toEqual({ position: opposite, enabled: false });
    updateHudPreference("quickCam", { enabled: true }, store);
    expect(huds().score.enabled).toBe(true);
    expect(huds().quickCam.enabled).toBe(true);

    updateHudPreference("quickCam", { position }, store);
    expect(huds().score).toEqual({ position, enabled: false });
    expect(huds().quickCam).toEqual({ position, enabled: true });
  },
);

it("restores both HUD positions and the mini score style", () => {
  stubSaved({
    showScoreHud: true,
    showQuickCamHud: true,
    scoreHudPosition: "right",
    quickCamHudPosition: "left",
    scoreHudStyle: "transparent",
  });
  const state = createSettingsStore().getState();
  expect(state.hudPreferences.score).toEqual({
    position: "right",
    enabled: true,
  });
  expect(state.hudPreferences.quickCam).toEqual({
    position: "left",
    enabled: true,
  });
  expect(state.scoreHudStyle).toBe("transparent");
});

it("restores the selected sky treatment when returning to Modern rendering", () => {
  stubSaved({ graphicsMode: "classic", skyRendering: "invalid" });
  const store = createSettingsStore();
  expect(selectSkyRendering(store.getState())).toBe("original");
  setGraphicsMode("modern", store);
  expect(selectSkyRendering(store.getState())).toBe("lit");
  setPreference("skyRendering", "exposure", store);
  setGraphicsMode("classic", store);
  expect(selectSkyRendering(store.getState())).toBe("original");
  store.flushChoices();
  const reloaded = createSettingsStore();
  setGraphicsMode("modern", reloaded);
  expect(selectSkyRendering(reloaded.getState())).toBe("exposure");
});

it.each([
  ["classic terrain default", { terrainSurfaceMaps: true }, "classic"],
  ["outdoor lighting", { modernSunlight: true }, "modern"],
  [
    "disabled terrain maps",
    { modernSunlight: true, terrainSurfaceMaps: false },
    "modern",
  ],
  ["building maps alone", { pbrInteriors: true }, "modern"],
  ["prop maps alone", { pbrStatics: true }, "modern"],
  ["additional texture maps alone", { additionalTextureMaps: true }, "modern"],
  [
    "explicit combined preference",
    { pbrInteriors: true, additionalTextureMaps: false },
    "classic",
  ],
  [
    "explicit Classic with old options enabled",
    {
      graphicsMode: "classic",
      modernSunlight: true,
      additionalTextureMaps: true,
    },
    "classic",
  ],
] as const)("restores the rendering mode from %s", (_, old, mode) => {
  stubSaved({ preferencesVersion: 2, fov: 90, ...old });
  const store = createSettingsStore();
  expect(selectGraphicsMode(store.getState())).toBe(mode);
  setPreference("invertLookY", true, store);
  store.flushChoices();
  const saved = lastSaved();
  expect(saved).toMatchObject({ preferencesVersion: 3, fov: 90 });
  expect(saved).not.toHaveProperty("terrainSurfaceMaps");
  expect(saved).not.toHaveProperty("pbrInteriors");
  expect(saved).not.toHaveProperty("pbrStatics");
  expect(saved).not.toHaveProperty("modernSunlight");
  expect(saved).not.toHaveProperty("additionalTextureMaps");
  expect(selectGraphicsMode(createSettingsStore().getState())).toBe(mode);
});

it("gates terrain maps by graphics mode and keeps DIF lightmap inspection active in both", () => {
  const store = createSettingsStore();
  store.setState({ terrainMapView: "height", showOriginalDIFLightmap: true });
  expect(selectTerrainMapView(store.getState())).toBe("shaded");
  expect(selectOriginalDIFLightmap(store.getState())).toBe(true);

  setGraphicsMode("modern", store);
  expect(selectTerrainMapView(store.getState())).toBe("height");
  expect(selectOriginalDIFLightmap(store.getState())).toBe(true);

  setPreference("terrainMapView", "roughness", store);
  expect(selectTerrainMapView(store.getState())).toBe("roughness");

  setGraphicsMode("classic", store);
  expect(selectTerrainMapView(store.getState())).toBe("shaded");
  expect(selectOriginalDIFLightmap(store.getState())).toBe(true);
});

it("opts into individual rendering features without changing existing graphics choices", () => {
  stubSaved({
    preferencesVersion: 2,
    hdTexturesEnabled: false,
    pbrInteriors: "true",
    showOriginalDIFLightmap: "true",
    pbrStatics: "true",
    modernWater: "true",
    modernLightning: "true",
    modernTrees: "true",
    terrainSurfaceMaps: "false",
    terrainMapView: "toString",
    terrainParallaxStrength: -1,
    terrainMacroNormalStrength: -1,
    terrainMacroNormalTiling: 0,
    terrainNormalStrength: 2.1,
    terrainDetailStrength: 1.1,
    terrainCrackStrength: "2",
    terrainDetailFalloff: { stockReach: 2.5, stockStart: 1, reliefReach: -1 },
    modernSunlight: "false",
    shadowedFog: "true",
    fogShadowStrength: 1.5,
    fogVariation: 3,
    sunHazeStrength: "0.5",
    horizonAtmosphere: 2,
    cloudShadowStrength: 1.5,
    sunStrength: 3,
    skyStrength: -1,
    exteriorLightmapFill: 2.5,
    exteriorFixtureGlow: "0.5",
  });
  const store = createSettingsStore();
  expect(store.getState()).toMatchObject({
    terrainGrass: true,
    modernWater: true,
    modernLightning: true,
    modernTrees: true,
    terrainMapView: "shaded",
    terrainParallaxStrength: 0.5,
    terrainMacroNormalStrength: 1,
    terrainMacroNormalTiling: 4,
    terrainNormalStrength: 1,
    terrainDetailStrength: 0.5,
    terrainCrackStrength: 0.5,
    terrainDetailFalloff: {
      stockReach: 2.5,
      stockStart: 0,
      reliefReach: 40,
      reliefStart: 0.25,
    },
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
    showOriginalDIFLightmap: false,
  });
  setGraphicsMode("modern", store);
  setPreference("terrainMapView", "height", store);
  setPreference("showOriginalDIFLightmap", true, store);
  setPreference("terrainParallaxStrength", 0, store);
  setPreference("terrainMacroNormalStrength", 0, store);
  setPreference("terrainMacroNormalTiling", 6.5, store);
  setPreference("terrainNormalStrength", 2, store);
  setPreference("terrainDetailStrength", 0.4, store);
  setPreference("terrainCrackStrength", 1.6, store);
  setPreference(
    "terrainDetailFalloff",
    { stockReach: 1.5, stockStart: 0.3, reliefReach: 80, reliefStart: 0.4 },
    store,
  );
  setPreference("shadowedFog", true, store);
  setPreference("fogShadowStrength", 0.25, store);
  setPreference("fogVariation", 0.75, store);
  setPreference("sunHazeStrength", 0, store);
  setPreference("horizonAtmosphere", 0.4, store);
  setPreference("cloudShadowStrength", 0.8, store);
  setPreference("sunStrength", 1.5, store);
  setPreference("skyStrength", 0, store);
  setPreference("exteriorLightmapFill", 0, store);
  setPreference("exteriorFixtureGlow", 2, store);
  setPreference("modernWater", true, store);
  setPreference("modernLightning", true, store);
  setPreference("modernTrees", true, store);
  setPreference("terrainGrass", true, store);
  setPreference("terrainGrass", false, store);
  store.flushChoices();
  expect(createSettingsStore().getState()).toMatchObject({
    hdTexturesEnabled: false,
    terrainGrass: false,
    modernWater: true,
    modernLightning: true,
    modernTrees: true,
    graphicsMode: "modern",
    terrainMapView: "height",
    showOriginalDIFLightmap: true,
    terrainParallaxStrength: 0,
    terrainMacroNormalStrength: 0,
    terrainMacroNormalTiling: 6.5,
    terrainNormalStrength: 2,
    terrainDetailStrength: 0.4,
    terrainCrackStrength: 1.6,
    terrainDetailFalloff: {
      stockReach: 1.5,
      stockStart: 0.3,
      reliefReach: 80,
      reliefStart: 0.4,
    },
    shadowedFog: true,
    fogShadowStrength: 0.25,
    fogVariation: 0.75,
    sunHazeStrength: 0,
    horizonAtmosphere: 0.4,
    cloudShadowStrength: 0.8,
    sunStrength: 1.5,
    skyStrength: 0,
    exteriorLightmapFill: 0,
    exteriorFixtureGlow: 2,
  });
});
