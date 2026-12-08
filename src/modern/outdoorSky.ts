import { injectCloudShadows } from "./cloudShadowShader";
import { sunHazeUniforms } from "./outdoorAtmosphere";
import { Color, Vector3, CubeTexture, type MeshStandardMaterial } from "three";
import {
  insertAfterChunk,
  replaceChunk,
  type ShaderSource,
} from "../shaderUtils";
import { selectFogEnabled, selectSkyRendering } from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import { reaction } from "../engine/storeReaction";
import { retainGpuResource } from "../engine/sharedGpuResources";
import { createTerrainEnvironment } from "./terrainEnvironment";

import {
  skyStore,
  observeOutdoorSky,
  type SkyHost,
  type Sky,
} from "../engine/skyState";
export { publishOutdoorSky, observeOutdoorSky } from "../engine/skyState";
const sunwardPaint = new Vector3();
/** Fog shaders share uniforms. Bind the painting for this canvas, including
 * nested reflection passes, then release it when the scene draw finishes. */
export function bindHorizonAtmosphere(engine?: SkyHost) {
  const radiance = engine && skyStore(engine).getState().radiance;
  const settings = settingsStore.getState();
  const strength =
    radiance?.fog?.enabled &&
    selectFogEnabled(settings) &&
    selectSkyRendering(settings) === "lit"
      ? settings.horizonAtmosphere
      : 0;
  sunHazeUniforms.horizonStrength.value = radiance?.horizon
    ? strength * radiance.curve.value.y
    : 0;
  if (radiance?.horizon) sunHazeUniforms.horizonPaint.value = radiance.horizon;
  const transmission = sunHazeUniforms.solarAirTransmission.value;
  const sun = sunHazeUniforms.atmosphereSunDirection.value;
  if (
    !strength ||
    !radiance?.fog ||
    !(radiance.source instanceof CubeTexture) ||
    sun.y <= 0
  ) {
    transmission.setRGB(1, 1, 1);
    return;
  }
  // Extra air mass relative to overhead sunlight. Use the mission's haze
  // distances and the sunward painting to estimate extinction per channel.
  const { visibleDistance, fogDistance } = radiance.fog;
  const haze = 1 - Math.min(1, Math.max(0, fogDistance / visibleDistance));
  const airMass = 1 / Math.sqrt(0.0324 + sun.y * sun.y) - 1 / Math.sqrt(1.0324);
  const depth =
    strength *
    haze *
    Math.min(1, 400 / visibleDistance) *
    (0.4 * Math.max(0, airMass));
  if (radiance.horizon) {
    sunwardPaint
      .set(1, sun.x, sun.z)
      .applyMatrix3(radiance.horizon)
      .clampScalar(0, 1);
  } else {
    // Dark paintings have no fitted horizon. Their existing sunlit mist
    // still has the mission fog colour, even when the disc is suppressed.
    transmission.copy(radiance.fog.fogColor).convertLinearToSRGB();
    sunwardPaint.set(transmission.r, transmission.g, transmission.b);
  }
  const peak = Math.max(0.1, sunwardPaint.x, sunwardPaint.y, sunwardPaint.z);
  const throughAir = (paint: number) => Math.exp(-depth * (1.7 - paint / peak));
  transmission.setRGB(
    throughAir(sunwardPaint.x),
    throughAir(sunwardPaint.y),
    throughAir(sunwardPaint.z),
  );
}

export function bindOutdoorSky(
  engine: SkyHost,
  material: MeshStandardMaterial,
) {
  const tint = { value: new Color(1, 1, 1) };
  const update = (sky: Sky) => {
    const cube = sky && "isCubeTexture" in sky ? sky : null;
    if (cube !== material.envMap) {
      material.envMap = cube;
      material.needsUpdate = true;
    }
    if (sky instanceof Color) tint.value.copy(sky);
    else tint.value.setRGB(1, 1, 1);
    engine.invalidate();
  };
  configureSkyLighting(material, tint);
  return observeOutdoorSky(engine, update);
}

// A fresh sky publication owns fresh paint (including re-published solid colours).
const terrainEnvironments = new WeakMap<{ sky: Sky }, CubeTexture | null>();

/** Terrain blocks and their capture variants share the cube and its Three.js PMREM. */
export function bindTerrainSky(
  engine: SkyHost,
  materials: MeshStandardMaterial[],
) {
  const tint = { value: new Color(1, 1, 1) };
  for (const material of materials) configureSkyLighting(material, tint, true);
  return reaction(
    skyStore(engine),
    (state) => state,
    (state) => {
      const sky = state.sky;
      let environment = terrainEnvironments.get(state);
      if (sky && environment === undefined) {
        environment = createTerrainEnvironment(sky) ?? null;
        terrainEnvironments.set(state, environment);
      }
      for (const material of materials) {
        material.envMap =
          environment ?? (sky && "isCubeTexture" in sky ? sky : null);
        material.needsUpdate = true;
      }
      engine.invalidate();
      return environment ? retainGpuResource(environment) : undefined;
    },
  );
}

function configureSkyLighting(
  material: MeshStandardMaterial,
  tint: { value: Color },
  terrain = false,
) {
  const compile = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    compile.call(material, shader, renderer);
    applySkyLighting(shader, tint, terrain);
    injectCloudShadows(shader);
  };
}

function applySkyLighting(
  shader: ShaderSource,
  tint: { value: Color },
  terrain = false,
) {
  shader.uniforms.missionSkyTint = tint;
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    "uniform vec3 missionSkyTint;",
  );
  // The sky dome samples (z,y,-x). Three's PMREM of an image cubemap
  // already reverses X, so its world-space lookup must be (-z,y,-x).
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "envmap_physical_pars_fragment",
    `
#define envMapRotation mat3(0.,0.,-1., 0.,1.,0., -1.,0.,0.)
#include <envmap_physical_pars_fragment>
#undef envMapRotation`,
  );
  // Split the authored ambient budget between uniform fill and the painted
  // sky. A dark mission therefore also has dark sky fill and reflections.
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "lights_fragment_maps",
    `
// Scale ambient fill before the material adds its authored lightmap.
#ifdef USE_ENVMAP
  irradiance *= ${terrain ? "0.25" : "0.5"};
#else
  irradiance *= ${
    terrain
      ? "0.48 + 0.32 * dot(geometryNormal, viewMatrix[1].xyz)"
      : "mix(vec3(1.0), missionSkyTint, 0.5)"
  };
#endif
#include <lights_fragment_maps>
#ifdef USE_ENVMAP
  vec3 missionSkyIntensity = ambientLightColor * RECIPROCAL_PI;
  ${
    terrain
      ? `// The mission ambient already sets the outdoor light's colour.
  // Keep directional sky brightness and a trace of the painted sky tint.
  iblIrradiance = mix(vec3(dot(iblIrradiance, vec3(0.2126, 0.7152, 0.0722))), iblIrradiance, 0.20);`
      : ""
  }
  iblIrradiance *= ${terrain ? "0.55" : "0.5"} * missionSkyIntensity;
  radiance *= missionSkyIntensity;
#endif`,
  );
}
