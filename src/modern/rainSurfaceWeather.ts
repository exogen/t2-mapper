import { Vector2, Vector4, type Texture } from "three";
import type { GameEngine } from "../engine/gameEngine";
import { settingsStore } from "../state/settingsStore";
import { isModernFeatureEnabled } from "../graphicsSettings";
export interface RainExposureUniforms {
  rainExposureMap: { value: Texture };
  /** World min X/Z, followed by the inverse X/Z spans. */
  rainExposureBounds: { value: Vector4 };
  /** World minimum height and orthographic height span. */
  rainExposureVertical: { value: Vector2 };
  rainExposureEnabled: { value: number };
}

interface RainSurfaceWeather {
  exposure: { uniforms: RainExposureUniforms };
  impactIntensity: number;
  wetness: number | undefined;
  time: number;
}

const rainSurfaceWeather = new WeakMap<GameEngine, RainSurfaceWeather>();

export function setRainSurfaceWeather(
  engine: GameEngine,
  state?: RainSurfaceWeather,
) {
  if (state) rainSurfaceWeather.set(engine, state);
  else rainSurfaceWeather.delete(engine);
}

let exposure: RainExposureUniforms | undefined;
const emptyBounds = new Vector4();
const emptyVerticalRange = new Vector2();

export const rainSurfaceUniforms = {
  foliageRainIntensity: { value: 0 },
  rainSurfaceIntensity: { value: 0 },
  rainSurfaceWetness: { value: 0 },
  rainSurfaceTime: { value: 0 },
  rainExposureMap: {
    get value() {
      return exposure?.rainExposureMap.value ?? null;
    },
  },
  rainExposureBounds: {
    get value() {
      return exposure?.rainExposureBounds.value ?? emptyBounds;
    },
  },
  rainExposureVertical: {
    get value() {
      return exposure?.rainExposureVertical.value ?? emptyVerticalRange;
    },
  },
  rainExposureEnabled: {
    get value() {
      return exposure?.rainExposureEnabled.value ?? 0;
    },
  },
};

/** Shader hooks belong to reusable assets. Bind the world being drawn only
 * for the duration of its render so another canvas cannot inherit its rain. */
export function bindRainSurfaceWeather(engine?: GameEngine) {
  const state = engine && rainSurfaceWeather.get(engine);
  const settings = settingsStore.getState();
  const modernRain = isModernFeatureEnabled(settings, "modernRain");
  rainSurfaceUniforms.foliageRainIntensity.value = settings.animationEnabled
    ? (state?.impactIntensity ?? 0)
    : 0;
  rainSurfaceUniforms.rainSurfaceIntensity.value = modernRain
    ? (state?.impactIntensity ?? 0)
    : 0;
  rainSurfaceUniforms.rainSurfaceWetness.value = modernRain
    ? (state?.wetness ?? 0)
    : 0;
  rainSurfaceUniforms.rainSurfaceTime.value = state?.time ?? 0;
  exposure = state?.exposure.uniforms;
}
