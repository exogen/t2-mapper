import { CastPanel } from "./CastPanel";
import { LiveCastControl } from "./LiveCastControl";
import { QuickCamPanel } from "./QuickCamPanel";
import { IffOptions } from "./IffOptions";
import { GraphicsEffects } from "./GraphicsEffects";
import { InterpolationControls } from "./InterpolationControls";
import { Select } from "./Select";
import {
  terrainMapViews,
  availableTerrainView,
  isTerrainMapView,
  DEFAULT_TERRAIN_DETAIL_FALLOFF,
  TERRAIN_DETAIL_FALLOFF_FIELDS,
  MAX_ROCK_EDGE_ANGLE,
  MIN_SMOOTHING_ANGLE,
  MAX_ROCK_EDGE_WIDTH_CM,
  MIN_MACRO_NORMAL_TILING,
  MAX_MACRO_NORMAL_TILING,
  skyRenderingModes,
  type SkyRendering,
  RENDER_SCALE_OPTIONS,
} from "../graphicsSettings";
import { TERRAIN_MACRO_NORMAL_METRES } from "../terrain";
import { RangeSlider } from "./RangeSlider";
import { Checkbox } from "./Checkbox";
import { SidebarRadioGroup, type RadioOption } from "./SidebarRadioGroup";
import { ChatHudControl, MatchHudControl } from "./HudControls";
import { useCommentaryTracks } from "../state/commentaryTracksStore";
import {
  MAX_PREFERRED_FOV,
  MAX_ZOOM_SPEED_MS,
  type FlagReturnCamera,
} from "../state/settingsStore";
import { RainPreviewControls } from "./RainPreviewControls";
import { memo } from "react";
import { BiSolidHelpCircle } from "react-icons/bi";
import { FaRotateRight } from "react-icons/fa6";
import {
  MAX_JOYSTICK_OPACITY,
  MAX_SPEED_MULTIPLIER,
  MIN_JOYSTICK_OPACITY,
  MIN_SPEED_MULTIPLIER,
  useControls,
  useDebug,
  useSettings,
  type CcPlayerNames,
  type HudStyle,
  type ScoreStyle,
  type HudPosition,
  type TouchMode,
} from "./SettingsProvider";
import { CopyCoordinatesButton } from "./CopyCoordinatesButton";
import { CopyDemoLinkButton } from "./CopyDemoLinkButton";
import { StartSharedReplayButton } from "./StartSharedReplayButton";
import { ClipEditorPanel, ClipRecordButton } from "./ClipControls";
import { CopyReplaySessionLinkButton } from "./CopyReplaySessionLinkButton";
import { EndReplaySessionButton } from "./EndReplaySessionButton";
import { useDemoLoad } from "../state/demoLoadStore";
import { LoadDemoButton } from "./LoadDemoButton";
import { JoinServerButton } from "./JoinServerButton";
import { Accordion, AccordionGroup } from "./Accordion";
import { useTouchDevice } from "./useTouchDevice";
import { DemoTimeline } from "./DemoTimeline";
import { useDemoTimelineFilters } from "./useDemoTimelineFilters";
import { MapTourPanel } from "./MapTourPanel";
import { CommandCircuitButton } from "./CommandCircuitButton";
import { showNewAddressDialog } from "./NewAddressDialog";
import { useFeatures } from "./FeaturesProvider";
import { StatsPanel } from "./StatsPanel";
import { JigglePhysicsPanel } from "./JigglePhysicsPanel";
import { useModeQueryState, useNavigationQueryState } from "./useQueryParams";
import { useRecording } from "./usePlayback";
import {
  isStreamingSource,
  useDataSource,
  useMissionName,
} from "../state/gameEntityStore";
import { useLiveSelector } from "../state/liveConnectionStore";
import { useIsWatchSpectator } from "./useIsWatchSpectator";
import { hasMission } from "../manifest";
import { ChooseMapButton } from "./ChooseMapButton";
import { MapInfoButton } from "./MapInfoButton";
import { ShowScoresButton } from "./ShowScoresButton";
import { DebugCastGeniusInfo } from "./DebugCastGeniusInfo";
import { DebugEntityList } from "./DebugEntityList";
import { DebugNetworkInfo } from "./DebugNetworkInfo";
import { DebugRendererInfo } from "./DebugRendererInfo";
import { DebugResources } from "./DebugResources";
import type { GameEngine } from "../engine/gameEngine";
import buttonStyles from "./Button.module.css";
import fieldsetStyles from "./SidebarFieldset.module.css";
import styles from "./InspectorControls.module.css";

const DEFAULT_PANELS = [
  "cast",
  "controls",
  "preferences",
  "audio",
  "timeline",
  "stats",
  "jiggle",
];

const FLAG_RETURN_OPTIONS: readonly RadioOption<FlagReturnCamera>[] = [
  {
    value: "followHome",
    label: "Stay on flag",
    description: "Camera will abruptly jump home with the flag.",
  },
  {
    value: "holdPosition",
    label: "Stop following",
    description:
      "Camera will stay where the flag was, watching the return action.",
  },
  {
    value: "delay",
    label: "Delayed follow",
    description:
      "Camera will briefly watch where the flag was, then resume following.",
  },
];

const GRAPHICS_MODE_OPTIONS = [
  {
    value: "classic",
    label: "Classic",
    description:
      "Follow the original Tribes 2 renderer as closely as possible.",
  },
  {
    value: "modern",
    label: "Modern",
    description:
      "Use modern rendering techniques for lighting, materials, and scenery.",
  },
] as const;

function renderLightingSlider({
  id,
  label,
  value,
  set,
  max = 2,
}: {
  id: string;
  label: string;
  value: number;
  set: (value: number) => void;
  max?: number;
}) {
  return (
    <div className={styles.Field} key={id}>
      <label id={id + "-label"} htmlFor={id}>
        {label}
      </label>
      <div className={styles.Control}>
        <output htmlFor={id}>{Math.round(value * 100)}%</output>
        <RangeSlider
          id={id}
          aria-labelledby={id + "-label"}
          aria-valuetext={Math.round(value * 100) + " percent"}
          min={0}
          max={max}
          step={0.05}
          value={value}
          onValueChange={set}
        />
      </div>
    </div>
  );
}

export const InspectorControls = memo(function InspectorControls({
  missionName,
  missionType,
  onOpenMapInfo,
  onOpenShortcutHelp,
  onOpenScoreScreen,
  onOpenServerBrowser,
  onEnterDemoMode,
  onChooseMap,
  onCancelChoosingMap,
  choosingMap,
  engine,
  onClose,
}: {
  missionName: string;
  missionType?: string;
  onOpenMapInfo: () => void;
  onOpenShortcutHelp: () => void;
  onOpenScoreScreen?: () => void;
  onOpenServerBrowser?: () => void;
  onEnterDemoMode?: () => void;
  onChooseMap?: () => void;
  onCancelChoosingMap?: () => void;
  choosingMap?: boolean;
  /** The game canvas's engine, once it's mounted. */
  engine: GameEngine | null;
  onClose: () => void;
}) {
  const isTouch = useTouchDevice();
  const dataSource = useDataSource();
  const recording = useRecording();
  const timelineFilters = useDemoTimelineFilters();
  const demoSourceUrl = useDemoLoad((s) => s.sourceUrl);
  const features = useFeatures();
  const storeMissionName = useMissionName();
  const hasStreamData = isStreamingSource(dataSource);
  const hasCommentary = useCommentaryTracks((s) => s.hasCommentary);
  // When streaming, the URL query param may not reflect the actual map.
  // Use the store's mission name (from the server) for the manifest check.
  const effectiveMissionName = hasStreamData ? storeMissionName : missionName;
  const missionInManifest = effectiveMissionName
    ? hasMission(effectiveMissionName)
    : false;
  const isLiveConnected = useLiveSelector(
    (s) =>
      s.gameStatus === "connected" ||
      s.gameStatus === "authenticating" ||
      (s.role === "watcher" &&
        s.watchStatus !== null &&
        s.watchStatus !== "ended"),
  );
  // Live mode without a session shows the server browser in the content
  // area — the Live button reflects that too.
  const [mode] = useModeQueryState();
  const [route] = useNavigationQueryState();
  const viewingClip = mode === "demo" && !!route.clip;
  const isLiveMode = isLiveConnected || mode === "live";
  const {
    canDisableFog,
    clipPlaybackActive,
    clipHudLocked,
    fogEnabled,
    setFogEnabled,
    fov,
    setFov,
    zoomSpeedMs,
    setZoomSpeedMs,
    audioEnabled,
    setAudioEnabled,
    audioVolume,
    setAudioVolume,
    adjustAudioSpeed,
    setAdjustAudioSpeed,
    animationEnabled,
    setAnimationEnabled,
    graphicsMode,
    setGraphicsMode,
    shadowsEnabled,
    setShadowsEnabled,
    sunStrength,
    setSunStrength,
    skyStrength,
    setSkyStrength,
    sunHazeStrength,
    horizonAtmosphere,
    setHorizonAtmosphere,
    setSunHazeStrength,
    shadowedFog,
    setShadowedFog,
    fogShadowStrength,
    setFogShadowStrength,
    fogVariation,
    setFogVariation,
    cloudShadowStrength,
    setCloudShadowStrength,
    exteriorLightmapFill,
    setExteriorLightmapFill,
    exteriorFixtureGlow,
    setExteriorFixtureGlow,
    skyRendering,
    setSkyRendering,
    terrainParallaxStrength,
    setTerrainParallaxStrength,
    terrainMacroNormalStrength,
    setTerrainMacroNormalStrength,
    terrainMacroNormalTiling,
    setTerrainMacroNormalTiling,
    terrainNormalStrength,
    setTerrainNormalStrength,
    terrainDetailStrength,
    setTerrainDetailStrength,
    terrainCrackStrength,
    setTerrainCrackStrength,
    terrainDetailFalloff,
    setTerrainDetailFalloff,
    rockEdgeBlending,
    setRockEdgeBlending,
    rockEdgeAngle,
    setRockEdgeAngle,
    rockEdgeWidthCm,
    setRockEdgeWidthCm,
    modernWater,
    setModernWater,
    modernTrees,
    setModernTrees,
    modernRain,
    setModernRain,
    modernLightning,
    setModernLightning,
    terrainGrass,
    setTerrainGrass,
    hdTexturesEnabled,
    hdTexturesDefaultEnabled,
    setHdTexturesEnabled,
    fpsLimit,
    setFpsLimit,
    renderScale,
    setRenderScale,
    showInputOverlay,
    setShowInputOverlay,
    showChat,
    setShowChat,
    chatHudStyle,
    setChatHudStyle,
    showMatchHud,
    setShowMatchHud,
    matchHudStyle,
    setMatchHudStyle,
    scoreStyle,
    setScoreStyle,
    showScoreHud,
    setShowScoreHud,
    scoreHudPosition,
    setScoreHudPosition,
    scoreHudStyle,
    setScoreHudStyle,
    showReticle,
    setShowReticle,
    showCompass,
    setShowCompass,
    ccPlayerNames,
    setCcPlayerNames,
    followBehindPlayer,
    setFollowBehindPlayer,
    flagReturnCamera,
    setFlagReturnCamera,
  } = useSettings();
  const modernGraphics = graphicsMode === "modern";
  const {
    speedMultiplier,
    setSpeedMultiplier,
    mouseSensitivity,
    setMouseSensitivity,
    invertLookY,
    setInvertLookY,
    clickToCycle,
    setClickToCycle,
    touchMode,
    setTouchMode,
    joystickOpacity,
    setJoystickOpacity,
    invertScroll,
    setInvertScroll,
    invertDrag,
    setInvertDrag,
    invertJoystick,
    setInvertJoystick,
  } = useControls();
  const {
    terrainMapView,
    setTerrainMapView,
    showOriginalDIFLightmap,
    setShowOriginalDIFLightmap,
    canShowDebugVisuals,
    canShowEntityList,
    debugMode,
    setDebugMode,
    renderOnDemand,
    setRenderOnDemand,
    lodEnabled,
    setLodEnabled,
    showFpsMeter,
    setShowFpsMeter,
    loadKtx2Textures,
    setLoadKtx2Textures,
    loadWebpTextures,
    setLoadWebpTextures,
    aimCorrection,
    setAimCorrection,
  } = useDebug();
  const watching = useIsWatchSpectator();
  const showCasterControls =
    (dataSource === "live" && watching) || recording?.source === "demo";
  const fullTimelineLocked = viewingClip || clipPlaybackActive;
  const fogToggle = canDisableFog && (
    <div className={styles.CheckboxField}>
      <Checkbox
        id="fogInput"
        checked={fogEnabled}
        onChange={(event) => {
          setFogEnabled(event.target.checked);
        }}
      />
      <label className={styles.Label} htmlFor="fogInput">
        Enable fog
      </label>
    </div>
  );
  return (
    <div id="controls" className={styles.InspectorControls}>
      <div>
        <div className={styles.Dropdown} id="settingsPanel">
          <div className={styles.Tools}>
            <div className={buttonStyles.ButtonGroup}>
              <ChooseMapButton
                isActive={
                  (dataSource === "map" && !recording) || (choosingMap ?? false)
                }
                onClick={onChooseMap}
              />
              <LoadDemoButton
                isActive={
                  !choosingMap &&
                  (recording?.source === "demo" ||
                    mode === "demo" ||
                    mode === "replay")
                }
                choosingMap={choosingMap}
                onCancelChoosingMap={onCancelChoosingMap}
                onEnterDemoMode={onEnterDemoMode}
              />
              {onOpenServerBrowser && (
                <JoinServerButton
                  isActive={!choosingMap && isLiveMode}
                  onOpenServerBrowser={onOpenServerBrowser}
                />
              )}
            </div>
            {mode === "replay" ? (
              <>
                <EndReplaySessionButton />
                <CopyReplaySessionLinkButton />
              </>
            ) : recording?.source === "demo" ? (
              <>
                <ClipRecordButton />
                <StartSharedReplayButton />
              </>
            ) : null}
            {recording?.source === "demo" && demoSourceUrl != null ? (
              // An indexed demo is linked by its moment — the second and
              // the camera — since the link can name the demo. A local
              // upload has no URL to link to, so it keeps the coordinates
              // link like any other loaded map.
              <CopyDemoLinkButton />
            ) : mode !== "replay" ? (
              <CopyCoordinatesButton
                missionName={missionName}
                missionType={missionType}
                // Requires an actually loaded map (explore, demo, or live)
                // — the mission URL param alone has a default value.
                disabled={!missionInManifest || dataSource == null}
              />
            ) : null}
            <MapInfoButton missionName={missionName} onClick={onOpenMapInfo} />
            <CommandCircuitButton />
            {onOpenScoreScreen && (
              <ShowScoresButton onClick={onOpenScoreScreen} />
            )}
          </div>
          <div className={styles.Accordions}>
            <ClipEditorPanel />
            <AccordionGroup type="multiple" defaultValue={DEFAULT_PANELS}>
              {features.jiggle && (
                <Accordion value="jiggle" label="Flap Genius">
                  <JigglePhysicsPanel />
                </Accordion>
              )}
              {features.stats && recording?.source === "demo" && (
                <Accordion value="stats" label="Stats" noPadding>
                  <StatsPanel />
                </Accordion>
              )}
              {mode === "live" ? (
                <LiveCastControl />
              ) : recording?.source === "demo" && hasCommentary ? (
                <Accordion value="cast" label="Cast Genius">
                  <CastPanel />
                </Accordion>
              ) : null}
              {recording?.source === "demo" && (
                <Accordion
                  value="timeline"
                  label="Timeline"
                  noPadding
                  disabled={fullTimelineLocked}
                  title={
                    viewingClip
                      ? "Exit clip to view the full demo timeline"
                      : undefined
                  }
                >
                  <DemoTimeline filters={timelineFilters} />
                </Accordion>
              )}
              {dataSource === "map" && !recording && (
                <Accordion value="mapFeatures" label="Map Features" noPadding>
                  <MapTourPanel />
                </Accordion>
              )}
              <Accordion value="preferences" label="Preferences">
                <div className={styles.Field}>
                  <label id="fovInput-label" htmlFor="fovInput">
                    FOV
                  </label>
                  <div className={styles.Control}>
                    <output htmlFor="fovInput">{fov}&deg;</output>
                    <RangeSlider
                      id="fovInput"
                      aria-labelledby="fovInput-label"
                      aria-valuetext={`${fov} degrees`}
                      min={75}
                      max={MAX_PREFERRED_FOV}
                      step={5}
                      value={fov}
                      disabled={clipPlaybackActive}
                      onValueChange={setFov}
                    />
                  </div>
                </div>
                {hasStreamData && (
                  <>
                    <ChatHudControl
                      id="showChatInput"
                      disabled={clipHudLocked}
                      checked={showChat}
                      onCheckedChange={setShowChat}
                      value={chatHudStyle}
                      onValueChange={setChatHudStyle}
                    />
                    <div className={styles.CheckboxField}>
                      <Checkbox
                        id="showScoreHudInput"
                        checked={showScoreHud}
                        disabled={clipPlaybackActive}
                        onChange={(event) =>
                          setShowScoreHud(event.target.checked)
                        }
                      />
                      <label
                        className={styles.Label}
                        htmlFor="showScoreHudInput"
                      >
                        Mini score HUD
                      </label>
                      <div className={styles.Control}>
                        <Select
                          id="scoreHudPositionInput"
                          disabled={clipPlaybackActive}
                          aria-label="Mini score HUD position"
                          value={scoreHudPosition}
                          onChange={(value) =>
                            setScoreHudPosition(value as HudPosition)
                          }
                          options={[
                            { value: "left", label: "Left" },
                            { value: "right", label: "Right" },
                          ]}
                        />
                        <Select
                          id="scoreHudStyleInput"
                          disabled={clipPlaybackActive}
                          aria-label="Player scores HUD style"
                          value={scoreHudStyle}
                          onChange={(value) =>
                            setScoreHudStyle(value as HudStyle)
                          }
                          options={[
                            { value: "solid", label: "Solid" },
                            { value: "transparent", label: "Transparent" },
                          ]}
                        />
                      </div>
                    </div>
                    <MatchHudControl
                      id="showMatchHudInput"
                      disabled={clipHudLocked}
                      checked={showMatchHud}
                      onCheckedChange={setShowMatchHud}
                      value={matchHudStyle}
                      onValueChange={setMatchHudStyle}
                    />
                    <div className={styles.Field}>
                      <label
                        id="scoreStyleInput-label"
                        htmlFor="scoreStyleInput"
                      >
                        Score style
                      </label>
                      <div className={styles.Control}>
                        <Select
                          id="scoreStyleInput"
                          aria-labelledby="scoreStyleInput-label"
                          title="Competition shows captures only in CTF games."
                          value={scoreStyle}
                          onChange={(value) =>
                            setScoreStyle(value as ScoreStyle)
                          }
                          options={[
                            { value: "classic", label: "100, 200, 300" },
                            { value: "competition", label: "1, 2, 3" },
                          ]}
                        />
                      </div>
                      <p className={styles.Description}>
                        How team scores are displayed for CTF games: 100 points
                        per cap <em>Tribes 2</em> style, or 1 point per cap.
                      </p>
                    </div>
                  </>
                )}
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="showCompassInput"
                    checked={showCompass}
                    onChange={(event) => {
                      setShowCompass(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="showCompassInput">
                    Show compass
                  </label>
                </div>
                {hasStreamData && (
                  <div className={styles.CheckboxField}>
                    <Checkbox
                      id="showReticleInput"
                      checked={showReticle}
                      onChange={(event) => {
                        setShowReticle(event.target.checked);
                      }}
                    />
                    <label className={styles.Label} htmlFor="showReticleInput">
                      Show reticles
                    </label>
                  </div>
                )}
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="showInputOverlayInput"
                    checked={showInputOverlay}
                    disabled={clipPlaybackActive}
                    onChange={(event) => {
                      setShowInputOverlay(event.target.checked);
                    }}
                  />
                  <label
                    className={styles.Label}
                    htmlFor="showInputOverlayInput"
                  >
                    Show input overlay
                  </label>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="followBehindPlayerInput"
                    checked={followBehindPlayer}
                    disabled={clipPlaybackActive}
                    onChange={(event) => {
                      setFollowBehindPlayer(event.target.checked);
                    }}
                  />
                  <label
                    className={styles.Label}
                    htmlFor="followBehindPlayerInput"
                  >
                    Keep follow camera behind player
                  </label>
                </div>
                <SidebarRadioGroup
                  name="flagReturnCamera"
                  legend="When following a returned or capped flag:"
                  disabled={clipPlaybackActive}
                  value={flagReturnCamera}
                  onChange={setFlagReturnCamera}
                  options={FLAG_RETURN_OPTIONS}
                />
                <div className={styles.Field}>
                  <label
                    id="ccPlayerNamesInput-label"
                    htmlFor="ccPlayerNamesInput"
                  >
                    Names in command circuit
                  </label>
                  <div className={styles.Control}>
                    <Select
                      id="ccPlayerNamesInput"
                      aria-labelledby="ccPlayerNamesInput-label"
                      value={ccPlayerNames}
                      onChange={(value) =>
                        setCcPlayerNames(value as CcPlayerNames)
                      }
                      options={[
                        { value: "always", label: "Always" },
                        { value: "hover", label: "On hover" },
                        { value: "never", label: "Never" },
                      ]}
                    />
                  </div>
                </div>
                <IffOptions />
              </Accordion>
              {showCasterControls && (
                <Accordion value="quickCam" label="Quick cam">
                  <QuickCamPanel watching={dataSource === "live" && watching} />
                </Accordion>
              )}
              <Accordion value="controls" label="Controls">
                <div className={styles.Field}>
                  <label id="speedInput-label" htmlFor="speedInput">
                    Fly speed
                  </label>
                  <div className={styles.Control}>
                    <RangeSlider
                      id="speedInput"
                      aria-labelledby="speedInput-label"
                      aria-describedby="speedInput-description"
                      aria-valuetext={`${Math.round(speedMultiplier * 100)} percent`}
                      min={MIN_SPEED_MULTIPLIER * 100}
                      max={MAX_SPEED_MULTIPLIER * 100}
                      step={1}
                      value={Math.round(speedMultiplier * 100)}
                      onValueChange={(value) => setSpeedMultiplier(value / 100)}
                    />
                  </div>
                  <p id="speedInput-description" className={styles.Description}>
                    How fast you move in free-flying mode.
                    {isTouch === false
                      ? " Use your scroll wheel or trackpad to adjust while flying."
                      : ""}
                  </p>
                </div>
                {isTouch === false && (
                  <div className={styles.Field}>
                    <label
                      id="mouseSensitivityInput-label"
                      htmlFor="mouseSensitivityInput"
                    >
                      Mouse sensitivity
                    </label>
                    <div className={styles.Control}>
                      <RangeSlider
                        id="mouseSensitivityInput"
                        aria-labelledby="mouseSensitivityInput-label"
                        min={1}
                        max={256}
                        step={2}
                        value={Math.round(mouseSensitivity * 16000)}
                        onValueChange={(value) =>
                          setMouseSensitivity(value / 16000)
                        }
                      />
                    </div>
                  </div>
                )}
                {isTouch ? (
                  <div className={styles.Field}>
                    <label id="touchModeInput-label" htmlFor="touchModeInput">
                      Joystick
                    </label>{" "}
                    <div className={styles.Control}>
                      <Select
                        id="touchModeInput"
                        aria-labelledby="touchModeInput-label"
                        value={touchMode}
                        onChange={(value) => setTouchMode(value as TouchMode)}
                        options={[
                          { value: "dualStick", label: "Dual stick" },
                          { value: "moveLookStick", label: "Single stick" },
                        ]}
                      />
                    </div>
                    <p className={styles.Description}>
                      Single stick has a unified move + look control. Dual stick
                      has independent move + look.
                    </p>
                  </div>
                ) : null}
                {isTouch ? (
                  <div className={styles.Field}>
                    <label
                      id="joystickOpacityInput-label"
                      htmlFor="joystickOpacityInput"
                    >
                      Joystick opacity
                    </label>
                    <div className={styles.Control}>
                      <output htmlFor="joystickOpacityInput">
                        {Math.round(joystickOpacity * 100)}%
                      </output>
                      <RangeSlider
                        id="joystickOpacityInput"
                        aria-labelledby="joystickOpacityInput-label"
                        aria-valuetext={`${Math.round(joystickOpacity * 100)} percent`}
                        min={MIN_JOYSTICK_OPACITY * 100}
                        max={MAX_JOYSTICK_OPACITY * 100}
                        step={5}
                        value={Math.round(joystickOpacity * 100)}
                        onValueChange={(value) =>
                          setJoystickOpacity(value / 100)
                        }
                      />
                    </div>
                  </div>
                ) : null}
                {isTouch === false ? (
                  <div className={styles.CheckboxField}>
                    <Checkbox
                      id="invertScroll"
                      aria-describedby="invertScroll-description"
                      checked={invertScroll}
                      onChange={(event) => {
                        setInvertScroll(event.target.checked);
                      }}
                    />
                    <label className={styles.Label} htmlFor="invertScroll">
                      Invert scroll direction
                    </label>
                    <p
                      id="invertScroll-description"
                      className={styles.Description}
                    >
                      Reverse which scroll direction increases and decreases fly
                      speed.
                    </p>
                  </div>
                ) : null}
                {isTouch ? (
                  <div className={styles.CheckboxField}>
                    <Checkbox
                      id="invertJoystick"
                      aria-describedby="invertJoystick-description"
                      checked={invertJoystick}
                      onChange={(event) => {
                        setInvertJoystick(event.target.checked);
                      }}
                    />
                    <label className={styles.Label} htmlFor="invertJoystick">
                      Invert joystick direction
                    </label>
                    <p
                      id="invertJoystick-description"
                      className={styles.Description}
                    >
                      Reverse joystick look direction.
                    </p>
                  </div>
                ) : null}
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="invertDrag"
                    aria-describedby="invertDrag-description"
                    checked={invertDrag}
                    onChange={(event) => {
                      setInvertDrag(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="invertDrag">
                    Invert drag direction
                  </label>
                  <p id="invertDrag-description" className={styles.Description}>
                    Reverse how dragging the viewport aims the camera.
                  </p>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="invertLookY"
                    checked={invertLookY}
                    onChange={(event) => setInvertLookY(event.target.checked)}
                  />
                  <label className={styles.Label} htmlFor="invertLookY">
                    Invert look Y-axis
                  </label>
                </div>
                {isTouch === false && (
                  <div className={styles.CheckboxField}>
                    <Checkbox
                      id="clickToCycleInput"
                      aria-describedby="clickToCycleInput-description"
                      checked={clickToCycle}
                      onChange={(event) =>
                        setClickToCycle(event.target.checked)
                      }
                    />
                    <label className={styles.Label} htmlFor="clickToCycleInput">
                      Enable click to cycle
                    </label>
                    <p
                      id="clickToCycleInput-description"
                      className={styles.Description}
                    >
                      With the mouse captured, use left and right mouse buttons
                      to cycle the followed player.
                    </p>
                  </div>
                )}
                <div className={styles.Field}>
                  <label id="zoomSpeedInput-label" htmlFor="zoomSpeedInput">
                    Zoom speed
                  </label>
                  <div className={styles.Control}>
                    <RangeSlider
                      id="zoomSpeedInput"
                      aria-labelledby="zoomSpeedInput-label"
                      aria-describedby="zoomSpeedInput-description"
                      aria-valuetext={
                        zoomSpeedMs === 0
                          ? "Instant"
                          : `${zoomSpeedMs} milliseconds per 90 degrees`
                      }
                      min={0}
                      max={MAX_ZOOM_SPEED_MS}
                      step={50}
                      value={MAX_ZOOM_SPEED_MS - zoomSpeedMs}
                      disabled={clipPlaybackActive}
                      onValueChange={(value) =>
                        setZoomSpeedMs(MAX_ZOOM_SPEED_MS - value)
                      }
                    />
                  </div>
                  <p
                    id="zoomSpeedInput-description"
                    className={styles.Description}
                  >
                    Transition speed when pressing <strong>X</strong> to zoom.
                  </p>
                </div>
                <button
                  type="button"
                  className={styles.ShortcutHelpButton}
                  aria-haspopup="dialog"
                  title="Show keyboard and mouse shortcuts (?)"
                  onClick={onOpenShortcutHelp}
                >
                  <BiSolidHelpCircle aria-hidden="true" />
                  Keyboard shortcuts
                </button>
              </Accordion>
              <Accordion value="audio" label="Audio">
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="audioInput"
                    checked={audioEnabled}
                    onChange={(event) => {
                      setAudioEnabled(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="audioInput">
                    Enable audio
                  </label>
                </div>
                <div className={styles.Field}>
                  <label id="volumeInput-label" htmlFor="volumeInput">
                    Master volume
                  </label>
                  <div className={styles.Control}>
                    <output htmlFor="volumeInput">
                      {Math.round(audioVolume * 100)}%
                    </output>
                    <RangeSlider
                      id="volumeInput"
                      aria-labelledby="volumeInput-label"
                      aria-valuetext={`${Math.round(audioVolume * 100)} percent`}
                      min={0}
                      max={1}
                      step={0.05}
                      value={audioVolume}
                      onValueChange={setAudioVolume}
                    />
                  </div>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="adjustAudioSpeedInput"
                    checked={adjustAudioSpeed}
                    onChange={(event) => {
                      setAdjustAudioSpeed(event.target.checked);
                    }}
                  />
                  <label
                    className={styles.Label}
                    htmlFor="adjustAudioSpeedInput"
                  >
                    Adjust audio speed to match demo playback
                  </label>
                </div>
              </Accordion>
              <Accordion
                value="graphics"
                label="Graphics"
                className={styles.CompactFieldsets}
              >
                <SidebarRadioGroup
                  name="graphicsMode"
                  legend="Rendering:"
                  value={graphicsMode}
                  onChange={setGraphicsMode}
                  options={GRAPHICS_MODE_OPTIONS}
                />
                {modernGraphics && (
                  <>
                    <fieldset className={fieldsetStyles.Fieldset}>
                      <legend>Terrain</legend>
                      <div className={styles.CheckboxField}>
                        <Checkbox
                          id="terrainGrassInput"
                          checked={terrainGrass}
                          onChange={(event) =>
                            setTerrainGrass(event.target.checked)
                          }
                        />
                        <label
                          className={styles.Label}
                          htmlFor="terrainGrassInput"
                        >
                          Add grass and other foliage
                        </label>
                      </div>
                      {[
                        {
                          id: "terrainNormalStrength",
                          label: "Normal strength",
                          value: terrainNormalStrength,
                          set: setTerrainNormalStrength,
                          max: 2,
                        },
                        {
                          id: "terrainMacroNormalStrength",
                          label: "Macro normal strength",
                          value: terrainMacroNormalStrength,
                          set: setTerrainMacroNormalStrength,
                          max: 2,
                        },
                        {
                          id: "terrainMacroNormalTiling",
                          label: "Macro normal tiling",
                          value: terrainMacroNormalTiling,
                          set: setTerrainMacroNormalTiling,
                          min: MIN_MACRO_NORMAL_TILING,
                          max: MAX_MACRO_NORMAL_TILING,
                          step: 0.25,
                          display: `${terrainMacroNormalTiling}×`,
                          description: `One tile spans ${Number((TERRAIN_MACRO_NORMAL_METRES / terrainMacroNormalTiling).toFixed(2))} m.`,
                        },
                        {
                          id: "terrainParallaxStrength",
                          label: "Parallax strength",
                          value: terrainParallaxStrength,
                          set: setTerrainParallaxStrength,
                          max: 2,
                        },
                        {
                          id: "terrainDetailStrength",
                          label: "Close-up detail",
                          value: terrainDetailStrength,
                          set: setTerrainDetailStrength,
                          max: 1,
                        },
                        {
                          id: "terrainCrackStrength",
                          label: "Detail relief",
                          value: terrainCrackStrength,
                          set: setTerrainCrackStrength,
                          max: 2,
                        },
                      ].map(
                        ({
                          id,
                          label,
                          value,
                          set,
                          max,
                          min = 0,
                          step = 0.05,
                          display,
                          description,
                        }) => (
                          <div className={styles.Field} key={id}>
                            <label id={id + "-label"} htmlFor={id}>
                              {label}
                            </label>
                            <div className={styles.Control}>
                              <output htmlFor={id}>
                                {display ?? `${Math.round(value * 100)}%`}
                              </output>
                              <RangeSlider
                                id={id}
                                aria-labelledby={id + "-label"}
                                aria-valuetext={
                                  display ??
                                  Math.round(value * 100) + " percent"
                                }
                                aria-describedby={
                                  description ? id + "-description" : undefined
                                }
                                min={min}
                                max={max}
                                step={step}
                                value={value}
                                onValueChange={set}
                              />
                            </div>
                            {description && (
                              <p
                                className={styles.Description}
                                id={id + "-description"}
                              >
                                {description}
                              </p>
                            )}
                          </div>
                        ),
                      )}
                      <details className={styles.TerrainFalloff}>
                        <summary>Detail falloff</summary>
                        <p className={styles.Description}>
                          Stock reach scales the original viewing range. Each
                          fade start is a percentage of its reach.
                        </p>
                        {TERRAIN_DETAIL_FALLOFF_FIELDS.map(
                          ({ key, label, min, max, step, unit }) => {
                            const value = terrainDetailFalloff[key];
                            const id = "terrainFalloff-" + key;
                            const display =
                              unit === "%"
                                ? Math.round(value * 100) + "%"
                                : unit === "m"
                                  ? value + " m"
                                  : value.toFixed(2) + "×";
                            return (
                              <div key={key} className={styles.Field}>
                                <label id={id + "-label"} htmlFor={id}>
                                  {label}
                                </label>
                                <div className={styles.Control}>
                                  <output htmlFor={id}>{display}</output>
                                  <RangeSlider
                                    id={id}
                                    aria-labelledby={id + "-label"}
                                    aria-valuetext={display}
                                    min={min}
                                    max={max}
                                    step={step}
                                    value={value}
                                    onValueChange={(next) =>
                                      setTerrainDetailFalloff((prev) => ({
                                        ...prev,
                                        [key]: next,
                                      }))
                                    }
                                  />
                                </div>
                              </div>
                            );
                          },
                        )}
                        <button
                          type="button"
                          className={buttonStyles.SmallButton}
                          onClick={() =>
                            setTerrainDetailFalloff(
                              DEFAULT_TERRAIN_DETAIL_FALLOFF,
                            )
                          }
                        >
                          Reset falloff
                        </button>
                      </details>
                    </fieldset>
                    <fieldset className={fieldsetStyles.Fieldset}>
                      <legend>Rocks</legend>
                      <div className={styles.CheckboxField}>
                        <Checkbox
                          id="rockEdgeBlending"
                          checked={rockEdgeBlending}
                          onChange={(event) =>
                            setRockEdgeBlending(event.target.checked)
                          }
                        />
                        <label
                          className={styles.Label}
                          htmlFor="rockEdgeBlending"
                        >
                          Smooth edges
                        </label>
                      </div>
                      {rockEdgeBlending && (
                        <>
                          <div className={styles.Field}>
                            <label
                              id="rockEdgeAngle-label"
                              htmlFor="rockEdgeAngle"
                            >
                              Angle limit
                            </label>
                            <div className={styles.Control}>
                              <output htmlFor="rockEdgeAngle">
                                {rockEdgeAngle}°
                              </output>
                              <RangeSlider
                                id="rockEdgeAngle"
                                aria-labelledby="rockEdgeAngle-label"
                                aria-valuetext={`${rockEdgeAngle} degrees`}
                                min={MIN_SMOOTHING_ANGLE}
                                max={MAX_ROCK_EDGE_ANGLE}
                                value={rockEdgeAngle}
                                onValueChange={setRockEdgeAngle}
                              />
                            </div>
                          </div>
                          <div className={styles.Field}>
                            <label
                              id="rockEdgeWidth-label"
                              htmlFor="rockEdgeWidth"
                            >
                              Blend width
                            </label>
                            <div className={styles.Control}>
                              <output htmlFor="rockEdgeWidth">
                                {rockEdgeWidthCm} cm
                              </output>
                              <RangeSlider
                                id="rockEdgeWidth"
                                aria-labelledby="rockEdgeWidth-label"
                                aria-valuetext={
                                  rockEdgeWidthCm + " centimetres"
                                }
                                min={1}
                                max={MAX_ROCK_EDGE_WIDTH_CM}
                                step={1}
                                value={rockEdgeWidthCm}
                                onValueChange={setRockEdgeWidthCm}
                              />
                            </div>
                          </div>
                        </>
                      )}
                    </fieldset>
                    <fieldset className={fieldsetStyles.Fieldset}>
                      <legend>Interiors&thinsp;/&thinsp;DIFs</legend>
                      {[
                        {
                          id: "exteriorLightmapFill",
                          label: "Exterior lightmap fill",
                          value: exteriorLightmapFill,
                          set: setExteriorLightmapFill,
                        },
                        {
                          id: "exteriorFixtureGlow",
                          label: "Exterior fixture glow",
                          value: exteriorFixtureGlow,
                          set: setExteriorFixtureGlow,
                        },
                      ].map(renderLightingSlider)}
                    </fieldset>
                    <fieldset className={fieldsetStyles.Fieldset}>
                      <legend>Sun and sky</legend>
                      <div className={styles.Field}>
                        <label id="skyRendering-label" htmlFor="skyRendering">
                          Sky rendering
                        </label>
                        <div className={styles.Control}>
                          <Select
                            id="skyRendering"
                            aria-labelledby="skyRendering-label"
                            value={skyRendering}
                            onChange={(value) =>
                              setSkyRendering(value as SkyRendering)
                            }
                            options={Object.entries(skyRenderingModes).map(
                              ([value, label]) => ({ value, label }),
                            )}
                          />
                        </div>
                      </div>
                      {[
                        {
                          id: "sunStrength",
                          label: "Sun strength",
                          value: sunStrength,
                          set: setSunStrength,
                        },
                        {
                          id: "skyStrength",
                          label: "Sky fill",
                          value: skyStrength,
                          set: setSkyStrength,
                        },
                        ...(skyRendering === "lit"
                          ? [
                              {
                                id: "horizonAtmosphere",
                                label: "Horizon atmosphere",
                                value: horizonAtmosphere,
                                max: 1,
                                set: setHorizonAtmosphere,
                              },
                            ]
                          : []),
                        {
                          id: "cloudShadowStrength",
                          label: "Cloud shadows",
                          value: cloudShadowStrength,
                          max: 1,
                          set: setCloudShadowStrength,
                        },
                      ].map(renderLightingSlider)}
                    </fieldset>
                  </>
                )}
                {modernGraphics ? (
                  <fieldset className={fieldsetStyles.Fieldset}>
                    <legend>Fog</legend>
                    {fogToggle}
                    {renderLightingSlider({
                      id: "sunHazeStrength",
                      label: "Sunlit haze",
                      value: sunHazeStrength,
                      max: 1,
                      set: setSunHazeStrength,
                    })}
                    <div className={styles.CheckboxField}>
                      <Checkbox
                        id="shadowedFogInput"
                        checked={shadowedFog}
                        onChange={(event) =>
                          setShadowedFog(event.target.checked)
                        }
                      />
                      <label
                        className={styles.Label}
                        htmlFor="shadowedFogInput"
                      >
                        Shadowed volumetric fog
                      </label>
                    </div>
                    {shadowedFog && (!fogEnabled || !shadowsEnabled) && (
                      <p className={styles.Description}>
                        {fogEnabled
                          ? "Enable Shadows to see shafts of sunlight."
                          : "Enable Fog to see volumetric lighting."}
                      </p>
                    )}
                    {shadowedFog &&
                      [
                        {
                          id: "fogShadowStrength",
                          label: "Shadow strength",
                          max: 1,
                          value: fogShadowStrength,
                          set: setFogShadowStrength,
                        },
                        {
                          id: "fogVariation",
                          label: "Variation",
                          max: 1,
                          value: fogVariation,
                          set: setFogVariation,
                        },
                      ].map(renderLightingSlider)}
                  </fieldset>
                ) : (
                  fogToggle
                )}
                {modernGraphics && (
                  <fieldset className={fieldsetStyles.Fieldset}>
                    <legend>Other systems</legend>
                    <div className={styles.CheckboxField}>
                      <Checkbox
                        id="modernTreesInput"
                        checked={modernTrees}
                        onChange={(event) =>
                          setModernTrees(event.target.checked)
                        }
                      />
                      <label
                        className={styles.Label}
                        htmlFor="modernTreesInput"
                      >
                        Modern trees and plants
                      </label>
                    </div>
                    <div className={styles.CheckboxField}>
                      <Checkbox
                        id="modernWaterInput"
                        checked={modernWater}
                        onChange={(event) =>
                          setModernWater(event.target.checked)
                        }
                      />
                      <label
                        className={styles.Label}
                        htmlFor="modernWaterInput"
                      >
                        Modern water
                      </label>
                    </div>
                    <div className={styles.CheckboxField}>
                      <Checkbox
                        id="modernRainInput"
                        checked={modernRain}
                        onChange={(event) =>
                          setModernRain(event.target.checked)
                        }
                      />
                      <label className={styles.Label} htmlFor="modernRainInput">
                        Modern rain
                      </label>
                    </div>
                    <div className={styles.CheckboxField}>
                      <Checkbox
                        id="modernLightningInput"
                        checked={modernLightning}
                        onChange={(event) =>
                          setModernLightning(event.target.checked)
                        }
                      />
                      <label
                        className={styles.Label}
                        htmlFor="modernLightningInput"
                      >
                        Modern lightning
                      </label>
                    </div>
                  </fieldset>
                )}
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="animationInput"
                    checked={animationEnabled}
                    onChange={(event) => {
                      setAnimationEnabled(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="animationInput">
                    Enable animations
                  </label>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="shadowsInput"
                    checked={shadowsEnabled}
                    onChange={(event) => {
                      setShadowsEnabled(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="shadowsInput">
                    Enable shadows
                  </label>
                </div>
                {!modernGraphics && (
                  <div className={styles.CheckboxField}>
                    <Checkbox
                      id="hdTexturesEnabledInput"
                      aria-describedby="hdTexturesEnabledInput-description"
                      checked={hdTexturesEnabled}
                      onChange={(event) =>
                        setHdTexturesEnabled(event.target.checked)
                      }
                    />
                    <label
                      className={styles.Label}
                      htmlFor="hdTexturesEnabledInput"
                    >
                      Enable HD textures
                    </label>
                    <p
                      id="hdTexturesEnabledInput-description"
                      className={styles.Description}
                    >
                      Use higher resolution textures at the expense of memory.
                      Try disabling this if the page crashes. Based on your
                      device, the default is{" "}
                      <strong className={styles.OnOffLabel}>
                        {hdTexturesDefaultEnabled ? "on" : "off"}
                      </strong>
                      .
                    </p>
                  </div>
                )}
                <GraphicsEffects />
                <div className={styles.Field}>
                  <label id="renderScaleInput-label" htmlFor="renderScaleInput">
                    Render scale
                  </label>
                  <div className={styles.Control}>
                    <Select
                      id="renderScaleInput"
                      aria-labelledby="renderScaleInput-label"
                      value={String(renderScale)}
                      onChange={(value) => setRenderScale(parseFloat(value))}
                      options={RENDER_SCALE_OPTIONS.map((value) => ({
                        value: String(value),
                        label: `${Math.round(value * 100)}%`,
                      }))}
                    />
                  </div>
                  <p className={styles.Description}>
                    Resolution of the 3D view. Lower percentages render fewer
                    pixels and run faster.
                  </p>
                </div>
                <div className={styles.Field}>
                  <label id="fpsLimitInput-label" htmlFor="fpsLimitInput">
                    FPS limit
                  </label>
                  <div className={styles.Control}>
                    <Select
                      id="fpsLimitInput"
                      aria-labelledby="fpsLimitInput-label"
                      value={fpsLimit == null ? "" : String(fpsLimit)}
                      onChange={(value) =>
                        setFpsLimit(value === "" ? null : parseInt(value))
                      }
                      options={[
                        ...(import.meta.env.DEV
                          ? [{ value: "1", label: "1" }]
                          : []),
                        ...[20, 30, 60, 120, 144].map((value) => ({
                          value: String(value),
                          label: String(value),
                        })),
                        { value: "", label: "No limit" },
                      ]}
                    />
                  </div>
                  <p className={styles.Description}>
                    Give your device a break by capping the framerate.
                  </p>
                </div>
              </Accordion>
              {import.meta.env.DEV && engine && (
                <Accordion
                  value="mapSettings"
                  label="Map settings"
                  className={styles.CompactFieldsets}
                >
                  <RainPreviewControls
                    engine={engine}
                    modern={modernGraphics && modernRain}
                  />
                </Accordion>
              )}
              <Accordion value="debug" label="Debug">
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="fpsMeterInput"
                    checked={showFpsMeter}
                    onChange={(event) => {
                      setShowFpsMeter(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="fpsMeterInput">
                    Show FPS meter
                  </label>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="loadKtx2TexturesInput"
                    checked={loadKtx2Textures}
                    onChange={(event) =>
                      setLoadKtx2Textures(event.target.checked)
                    }
                  />
                  <label
                    className={styles.Label}
                    htmlFor="loadKtx2TexturesInput"
                  >
                    Load KTX2 textures
                  </label>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="loadWebpTexturesInput"
                    checked={loadWebpTextures}
                    onChange={(event) =>
                      setLoadWebpTextures(event.target.checked)
                    }
                  />
                  <label
                    className={styles.Label}
                    htmlFor="loadWebpTexturesInput"
                  >
                    Load WebP textures
                  </label>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="lodInput"
                    aria-describedby="lodInput-description"
                    checked={lodEnabled}
                    onChange={(event) => {
                      setLodEnabled(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="lodInput">
                    Enable LOD
                  </label>
                  <p id="lodInput-description" className={styles.Description}>
                    Level of detail selection: render simpler shapes when far
                    away. Turn off to always use full detail.
                  </p>
                </div>
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="aimCorrectionInput"
                    aria-describedby="aimCorrectionInput-description"
                    checked={aimCorrection}
                    onChange={(event) => {
                      setAimCorrection(event.target.checked);
                    }}
                  />
                  <label className={styles.Label} htmlFor="aimCorrectionInput">
                    Aim correction
                  </label>
                  <p
                    id="aimCorrectionInput-description"
                    className={styles.Description}
                  >
                    Estimate other players’ aim more precisely. The server
                    rounds aim angles down in roughly 3° steps.
                  </p>
                </div>
                {canShowDebugVisuals && (
                  <div className={styles.CheckboxField}>
                    <Checkbox
                      id="debugInput"
                      checked={debugMode}
                      onChange={(event) => {
                        setDebugMode(event.target.checked);
                      }}
                    />
                    <label className={styles.Label} htmlFor="debugInput">
                      Render debug visuals
                    </label>
                  </div>
                )}
                {canShowDebugVisuals && (
                  <div className={styles.Field}>
                    <label
                      id="interiorRendering-label"
                      htmlFor="interiorRendering"
                    >
                      Interior/DIF rendering
                    </label>
                    <div className={styles.Control}>
                      <Select
                        id="interiorRendering"
                        aria-labelledby="interiorRendering-label"
                        value={showOriginalDIFLightmap ? "lightmap" : "shaded"}
                        onChange={(value) =>
                          setShowOriginalDIFLightmap(value === "lightmap")
                        }
                        options={[
                          { value: "shaded", label: "Shaded surfaces" },
                          { value: "lightmap", label: "Lightmap only" },
                        ]}
                      />
                    </div>
                  </div>
                )}
                {canShowDebugVisuals && (
                  <div className={styles.Field}>
                    <label id="terrainMapView-label" htmlFor="terrainMapView">
                      Terrain rendering
                    </label>
                    <div className={styles.Control}>
                      <Select
                        id="terrainMapView"
                        aria-labelledby="terrainMapView-label"
                        value={terrainMapView}
                        onChange={(value) => {
                          if (isTerrainMapView(value)) setTerrainMapView(value);
                        }}
                        options={Object.entries(terrainMapViews)
                          .filter(
                            ([key]) =>
                              isTerrainMapView(key) &&
                              availableTerrainView(key, modernGraphics),
                          )
                          .map(([value, { label }]) => ({ value, label }))}
                      />
                    </div>
                    {terrainMapView === "crack" && (
                      <p className={styles.Description}>
                        Shows the grooves in LushDet1 and the spaces between
                        gravel in DesertDet1. Use Layer height for the
                        underlying terrain paint.
                      </p>
                    )}
                  </div>
                )}
                <div className={styles.CheckboxField}>
                  <Checkbox
                    id="onDemandInput"
                    aria-describedby="onDemandInput-description"
                    checked={renderOnDemand}
                    onChange={(event) => {
                      setRenderOnDemand(event.target.checked);
                    }}
                  />
                  <div className={styles.Label}>
                    <label htmlFor="onDemandInput">Render on demand </label>
                    <button
                      type="button"
                      className={styles.ForceRenderButton}
                      title="Force render"
                      aria-label="Force render"
                      onClick={() => engine?.invalidate()}
                    >
                      <FaRotateRight />
                    </button>
                  </div>
                  <p
                    id="onDemandInput-description"
                    className={styles.Description}
                  >
                    Significantly decreases CPU and GPU usage by only rendering
                    frames when requested. Helpful when developing parts of the
                    app unrelated to rendering.
                  </p>
                </div>
                {engine && <DebugRendererInfo engine={engine} />}
                <DebugResources showLookahead={mode === "demo"} />
                {recording?.source === "demo" && (
                  <InterpolationControls viewingClip={viewingClip} />
                )}
                <DebugNetworkInfo />
                <DebugCastGeniusInfo />
                {canShowEntityList && <DebugEntityList />}
                <div className={styles.DebugActionField}>
                  <button
                    type="button"
                    className={buttonStyles.SmallButton}
                    onClick={showNewAddressDialog}
                  >
                    <span className={buttonStyles.ButtonLabel}>
                      Show &ldquo;site moved&rdquo; dialog
                    </span>
                  </button>
                </div>
              </Accordion>
            </AccordionGroup>
          </div>
          <button className={styles.CloseSidebarButton} onClick={onClose}>
            <span className={buttonStyles.ButtonLabel}>Close</span>
          </button>
        </div>
      </div>
    </div>
  );
});
