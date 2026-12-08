import { AmbientLight, type Color, DirectionalLight, Vector3 } from "three";
import { SunLight } from "three/addons/lights/SunLight.js";
import {
  cloudShadowUniforms,
  sunHazeUniforms,
  waterLightUniforms,
} from "../modern/outdoorAtmosphere";
import { settingsStore } from "../state/settingsStore";
import { createLogger } from "../logger";
import {
  gameEntityStore,
  selectSkyData,
  selectSunData,
} from "../state/gameEntityStore";
import type { SceneSun } from "../scene/types";
import { torqueToThree } from "../scene/coordinates";
import { updateGlobalSunUniforms } from "../globalSunUniforms";
import { updateSkySun } from "../modern/skySun";
import { setShapeSun } from "../shapeLighting";
import { onShadowBoundsChanged, shadowCasterSphere } from "../shadowBounds";
import {
  invalidateShadows,
  registerBakedSun,
  registerCascadeSun,
} from "./shadowControl";
import { combineCleanups, installWhenReady, reaction } from "./storeReaction";
import type { GameEngine } from "./gameEngine";
import { isModernRendering, selectWorldShadowSize } from "../graphicsSettings";
import { estimateRenderTargetBytes } from "../diagnostics/resourceEstimates";
import { registerMetricSource } from "../diagnostics/resourceMetricRegistry";

const log = createLogger("SceneLighting");

/** Frustum radius used until a caster registers its bounds. */
const FALLBACK_SHADOW_RADIUS = 4096;
const MAX_CASCADE_DISTANCE = 600;
const luminance = (c: Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

/**
 * Scene-global lights (directional sun + ambient) from the mission's Sun
 * entity. Classic uses a fixed shadow map for buildings. Modern uses
 * camera-relative cascades and linear-light mission colors.
 */
export function installSceneLighting(engine: GameEngine): () => void {
  // Interiors and modern water can receive the fixed map. Classic terrain
  // bakes its ground shadows but still casts into the map.
  const shadowSelection = selectWorldShadowSize(
    typeof location === "undefined" ? "" : location.search,
  );
  const shadowMapSize = shadowSelection.size;
  const fallbackAmbient = new AmbientLight("#888888", 1);
  const ambient = new AmbientLight(0xffffff, 1);
  const sun = new DirectionalLight(0xffffff, 1);
  sun.castShadow = true;
  sun.shadow.mapSize.set(shadowMapSize, shadowMapSize);
  sun.shadow.bias = -0.00001;
  sun.shadow.radius = 1;
  const direction = new Vector3();
  const daylight = new SunLight(0xffffff, Math.PI);
  const skyFill = new AmbientLight(0xffffff, Math.PI);
  // Two camera-relative cascades share the world's shadow texture budget.
  const cascadeSize = Math.min(2048, shadowMapSize / 2);
  daylight.shadow.mapSize.set(cascadeSize, cascadeSize);
  daylight.shadow.normalBias = 0.08;
  daylight.shadow.bias = -0.0001;

  // Fit the ortho shadow frustum to what actually casts. A fixed box wasted
  // most of the map's texels on empty space, and the resulting coarse texels
  // are what force a large normalBias, which is in turn what detaches a
  // shadow from the thing casting it. Before any caster has registered (the
  // terrain is still loading) this falls back to a fixed box, so the light
  // is always somewhere sensible.
  const fitShadow = () => {
    const sphere = shadowCasterSphere();
    const center = sphere ? sphere.center : new Vector3(0, 0, 0);
    const radius = sphere ? sphere.radius : FALLBACK_SHADOW_RADIUS;
    const distance = Math.max(radius * 2, 1000);
    // The light sits back along the sun direction from the centre of what
    // it has to cover, which is what makes the ortho frustum symmetric.
    sun.position.copy(center).addScaledVector(direction, -distance);
    // `target` is not part of the scene graph, so its world matrix has to
    // be updated by hand; it never moves again afterwards.
    sun.target.position.copy(center);
    sun.target.updateMatrixWorld();
    const camera = sun.shadow.camera;
    camera.left = -radius;
    camera.right = radius;
    camera.top = radius;
    camera.bottom = -radius;
    camera.near = Math.max(distance - radius, 1);
    camera.far = distance + radius;
    camera.updateProjectionMatrix();
    // Bias scales with texel size: it exists to push the comparison past a
    // texel's worth of depth error, and it is what detaches a shadow from
    // its caster, so a tighter frustum has to spend less of it. The old
    // fixed 0.4 was a fifth of the old 2 m texel; keep that ratio.
    const texelSize = (radius * 2) / shadowMapSize;
    sun.shadow.normalBias = Math.max(texelSize * 0.2, 0.02);
    // The shadow map is frozen (see shadowControl.ts); re-render it when
    // the light itself changes.
    invalidateShadows();
    log.debug(
      "shadow camera fitted: radius %d m, texel %s m, normalBias %s",
      Math.round(radius),
      texelSize.toFixed(2),
      sun.shadow.normalBias.toFixed(3),
    );
  };

  const applySun = (data: SceneSun) => {
    log.debug(
      "sunData: dir=(%s, %s, %s) color=(%s, %s, %s) ambient=(%s, %s, %s)",
      data.direction.x.toFixed(3),
      data.direction.y.toFixed(3),
      data.direction.z.toFixed(3),
      data.color.r.toFixed(3),
      data.color.g.toFixed(3),
      data.color.b.toFixed(3),
      data.ambient.r.toFixed(3),
      data.ambient.g.toFixed(3),
      data.ambient.b.toFixed(3),
    );
    const [x, y, z] = torqueToThree(data.direction);
    direction.set(x, y, z).normalize();
    sun.color.setRGB(data.color.r, data.color.g, data.color.b);
    ambient.color.setRGB(data.ambient.r, data.ambient.g, data.ambient.b);
    daylight.position.copy(direction).negate();
    daylight.color.copy(sun.color).convertSRGBToLinear();
    skyFill.color.copy(ambient.color).convertSRGBToLinear();
    updateGlobalSunUniforms(direction.y < 0);
    // Shapes light themselves from the sun's colour, ambient and direction
    // (toward the light) rather than from Three's directional light.
    setShapeSun(sun.color, ambient.color, direction.clone().negate());
  };

  return engine.withHost(({ scene, renderer }) => {
    const releaseBakedSun = registerBakedSun(renderer, sun.shadow);
    const releaseCascadeSun = registerCascadeSun(renderer, daylight);
    let data: SceneSun | null = null;
    let modern = false;
    const updateAtmosphere = () => {
      const settings = settingsStore.getState();
      const modernSunlight = isModernRendering(settings);
      const active =
        modernSunlight &&
        data &&
        daylight.position.y > 0 &&
        settings.sunStrength > 0;
      sunHazeUniforms.atmosphereSunDirection.value.copy(daylight.position);
      updateSkySun(
        active ? daylight.color : null,
        settings.sunStrength,
        data?.flare,
      );
      waterLightUniforms.waterSunColor.value
        .copy(daylight.color)
        .multiplyScalar(
          data && daylight.position.y > 0
            ? modernSunlight
              ? settings.sunStrength
              : 1
            : 0,
        );
      waterLightUniforms.waterSkyStrength.value = modernSunlight
        ? settings.skyStrength
        : 1;
      // The native water texture already depicts a lit river. Estimate how
      // much of that brightness came from the sun on a horizontal surface.
      const direct =
        luminance(waterLightUniforms.waterSunColor.value) *
        Math.max(0, daylight.position.y);
      const fill =
        luminance(skyFill.color) * waterLightUniforms.waterSkyStrength.value;
      waterLightUniforms.waterSunShare.value =
        settings.shadowsEnabled && direct > 0 ? direct / (direct + fill) : 0;
      sunHazeUniforms.hazeSunColor.value
        .copy(sun.color)
        .multiplyScalar(
          active
            ? Math.min(1, settings.sunHazeStrength * settings.sunStrength)
            : 0,
        );
      cloudShadowUniforms.cloudShadowStrength.value =
        active && settings.shadowsEnabled
          ? settings.cloudShadowStrength *
            Math.min(1, daylight.position.y / 0.05)
          : 0;
    };
    const update = () => {
      const settings = settingsStore.getState();
      const modernSunlight = isModernRendering(settings);
      if (modern !== modernSunlight) {
        const previous = (modern ? daylight : sun).shadow;
        previous.dispose();
        previous.map = previous.mapPass = null;
      }
      modern = modernSunlight;
      scene.remove(fallbackAmbient, sun, ambient, daylight, skyFill);
      if (data) applySun(data);
      updateAtmosphere();
      if (modern) {
        // The mission colors describe diffuse brightness. A Lambertian
        // surface returns irradiance / π, so π preserves that calibration.
        daylight.intensity = data ? Math.PI * settings.sunStrength : 0;
        skyFill.intensity = Math.PI * settings.skyStrength;
        daylight.castShadow = !!data && settings.shadowsEnabled;
        if (!data) skyFill.color.copy(fallbackAmbient.color);
        scene.add(daylight, skyFill);
      } else if (data) {
        scene.add(sun, ambient);
        fitShadow();
      } else {
        scene.add(fallbackAmbient);
      }
      renderer.shadowMap.autoUpdate = modern && daylight.castShadow;
      renderer.shadowMap.needsUpdate = true;
      engine.invalidate();
    };
    const stopMetrics = registerMetricSource("sunShadow", () => {
      const { map, mapSize } = (modern ? daylight : sun).shadow;
      return {
        requestedSize: mapSize.x,
        deviceConstrained: shadowSelection.constrained ? 1 : 0,
        explicitOverride: shadowSelection.source === "override" ? 1 : 0,
        allocatedSize: map?.width ?? 0,
        estimatedTargetBytes: map ? estimateRenderTargetBytes(map) : 0,
      };
    });
    return combineCleanups(
      releaseBakedSun,
      releaseCascadeSun,
      () => {
        scene.remove(fallbackAmbient, sun, ambient, daylight, skyFill);
        renderer.shadowMap.autoUpdate = false;
        sunHazeUniforms.hazeSunColor.value.setRGB(0, 0, 0);
        updateSkySun(null);
        waterLightUniforms.waterSunColor.value.setRGB(0, 0, 0);
        waterLightUniforms.waterSkyStrength.value = 1;
        waterLightUniforms.waterSunShare.value = 0;
        cloudShadowUniforms.cloudShadowStrength.value = 0;
        sun.dispose();
        daylight.dispose();
      },
      stopMetrics,
      reaction(gameEntityStore, selectSunData, (next) => {
        data = next;
        update();
      }),
      reaction(
        settingsStore,
        (s) =>
          [
            isModernRendering(s),
            s.shadowsEnabled,
            s.sunStrength,
            s.skyStrength,
          ] as const,
        () => update(),
        (a, b) => a.every((v, i) => v === b[i]),
      ),
      reaction(
        gameEntityStore,
        (s) => selectSkyData(s)?.visibleDistance,
        (distance) => {
          daylight.shadow.camera.far =
            distance && distance > 0
              ? Math.min(MAX_CASCADE_DISTANCE, distance)
              : MAX_CASCADE_DISTANCE;
          if (modern) engine.invalidate();
        },
      ),
      reaction(
        settingsStore,
        (s) => [s.sunHazeStrength, s.cloudShadowStrength] as const,
        () => {
          updateAtmosphere();
          engine.invalidate();
        },
        (a, b) => a[0] === b[0] && a[1] === b[1],
      ),
      reaction(
        settingsStore,
        (s) => isModernRendering(s) && s.shadowedFog,
        (enabled) => {
          engine.invalidate();
          if (!enabled) return;
          return installWhenReady(
            import("../modern/volumetricFog"),
            ({ installVolumetricFog }) => {
              const stop = installVolumetricFog(
                engine,
                { scene, renderer },
                daylight,
                skyFill,
              );
              engine.invalidate();
              return stop;
            },
            (error) => log.warn("Could not install shadowed fog: %o", error),
          );
        },
      ),
      reaction(
        settingsStore,
        (s) => [s.fogShadowStrength, s.fogVariation] as const,
        () => {
          engine.invalidate();
        },
        (a, b) => a[0] === b[0] && a[1] === b[1],
      ),
      onShadowBoundsChanged(() => {
        if (data && !modern) fitShadow();
      }),
    );
  });
}
