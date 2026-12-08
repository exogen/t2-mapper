import { ShaderChunk, type Material } from "three";
import type { ShaderSource } from "../shaderUtils";
import { isModernRendering } from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import { installWhenReady, reaction } from "./storeReaction";

type ModernWeather = typeof import("../modern/weatherShaders");

// The original renderer uses native fog colour, sky exposure and water normals.
// Three expands these includes at compile time for built-in and custom materials.
const classicChunks = {
  t2_sun_opening:
    "varying float vSolarOpening; float solarOpening(samplerCube sky, vec3 sun) { return 1.0; }",
  t2_solar_radiance:
    "vec3 solarRadiance(vec3 ray, float cloudCover, bool drawDisc) { return vec3(0.0); }",
  t2_sky_paint: `const int skyPaintMode = 0;
    const bool skyWorldSpace = false;
    const vec4 skyPaintCurve = vec4(0.0);
    vec3 exposeSkyPaint(vec3 rgb, float cosSun, vec3 sunColor) { return rgb; }
    vec3 skySampleDirection(vec3 ray) { return vec3(ray.z, ray.y, -ray.x); }`,
  t2_cloud_light: "",
  t2_sky_flash: `const int stormFlashCount = 0;
    const float stormSkyExposure = 1.0;
    vec3 stormSkyLight(vec3 ray, vec3 paint, float coverage, vec3 eye) { return vec3(0.0); }`,
  t2_sun_haze: `uniform vec3 atmosphereSunDirection;
    const float horizonStrength = 0.0;
    const vec3 solarAirTransmission = vec3(1.0);
    vec3 sunlitFogColor(vec3 color, vec3 ray, vec3 eye, float distanceToEye) { return color; }
    float skyAirOpacity(float fog, float elevation) { return fog; }`,
  t2_fog_light: `const float volumeFogFar = 0.0;
    void lightFogVolume(inout float fog, inout vec3 tint, vec3 base, float dist) {}`,
  t2_rain_ripples: "vec2 rainWaterSlope(vec3 world) { return vec2(0.0); }",
};
Object.assign(ShaderChunk, classicChunks);

let active: ModernWeather | undefined;
let modernCanvases = 0;
// Materials may leave the scene and be drawn again after a mode change.
const materials = new Set<WeakRef<Material>>();
const tracked = new WeakMap<Material, WeakRef<Material>>();
function forget({ target }: { target: Material }) {
  const ref = tracked.get(target);
  if (ref) materials.delete(ref);
  tracked.delete(target);
  target.removeEventListener("dispose", forget);
}
export function trackWeatherMaterial<T extends Material>(material: T): T {
  if (!tracked.has(material)) {
    const ref = new WeakRef(material);
    materials.add(ref);
    tracked.set(material, ref);
    material.addEventListener("dispose", forget);
    if (active)
      material.defines = { ...material.defines, T2_MODERN_WEATHER: 1 };
  }
  return material;
}
function useWeather(module?: ModernWeather) {
  if (module === active) return;
  active = module;
  Object.assign(ShaderChunk, module?.weatherChunks ?? classicChunks);
  for (const ref of materials) {
    const material = ref.deref();
    if (!material) {
      materials.delete(ref);
      continue;
    }
    material.defines ??= {};
    if (module) material.defines.T2_MODERN_WEATHER = 1;
    else delete material.defines.T2_MODERN_WEATHER;
    material.needsUpdate = true;
  }
}
export function bindCanvasWeather(invalidate: () => void) {
  let local: ModernWeather | undefined;
  const stop = reaction(settingsStore, isModernRendering, (modern) => {
    if (!modern) return;
    return installWhenReady(
      import("../modern/weatherShaders"),
      (module) => {
        local = module;
        modernCanvases++;
        useWeather(module);
        invalidate();
        return () => {
          local = undefined;
          if (--modernCanvases === 0) useWeather();
          invalidate();
        };
      },
      (error) => console.warn("Could not enable weather shaders", error),
    );
  });
  return {
    get bind() {
      return local?.bindWeather;
    },
    stop,
  };
}
export function injectSurfaceWeather(
  shader: ShaderSource,
  surface: Parameters<ModernWeather["injectRainWetness"]>[1],
  physical: boolean,
) {
  active?.injectRainWetness(shader, surface, physical);
}
export function injectSurfaceCloudShadows(shader: ShaderSource) {
  active?.injectCloudShadows(shader);
}

export function injectBakedLightning(
  shader: ShaderSource,
  albedo: string,
  classicShapesOnly = false,
) {
  active?.injectBakedLightning(shader, albedo, classicShapesOnly);
}
