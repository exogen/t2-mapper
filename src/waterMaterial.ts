import { trackWeatherMaterial } from "./engine/weatherShaders";
import { volumeFogUniforms } from "./modern/volumetricFogShader";
import {
  ShaderMaterial,
  Texture,
  Vector4,
  DoubleSide,
  Color,
  UniformsLib,
  UniformsUtils,
} from "three";
import {
  cloudShadowUniforms,
  sunHazeUniforms,
  waterLightUniforms,
} from "./modern/outdoorAtmosphere";
import { toneMapDisplayColor } from "./shaderUtils";
import {
  isWaterType,
  LIQUID_TYPES,
  WATER_WAVE_FREQUENCY,
  WATER_WAVE_SCALE,
} from "./collision/waterLevel";
import { globalFogUniforms } from "./globalFogUniforms";
import { fogFragmentShader } from "./fogShader";
import { rainSurfaceUniforms } from "./modern/rainSurfaceWeather";

/**
 * Tribes 2 WaterBlock shader material
 *
 * Based on analysis of the Torque V12 engine fluid rendering code.
 * The original engine renders water in multiple passes:
 * - Phase 1a: Base texture rotated 30°
 * - Phase 1b: Base texture rotated 60° with drift animation
 * - Phase 3: Environment/specular map with reflection UVs
 * - Fog: Integrated with Three.js scene fog (original used custom fog overlay)
 *
 * Key animation parameters from the engine:
 * - Wave motion: sin(X*0.05 + time) + sin(Y*0.05 + time)
 * - Base texture tiles at 1/48 world units
 * - Drift cycle time: 8 seconds
 * - Drift rate: 0.02 linear, 0.03 cosine amplitude
 * - Cross-fade swing: (A1+A2)*0.15 + 0.5 where A1/A2 are time-modulated
 */

/** Keep the native paint and wave path common to both water programs. */
export function createWaterShaders(
  parts: {
    vertexParameters?: string;
    riverParameters?: string;
    vertexSlope?: string;
    vertexBank?: string;
    vertexShadow?: string;
    reflectionFog?: string;
    fragmentOptics?: string;
    frontSurface?: string;
  } = {},
) {
  const vertexShader = /* glsl */ `
  #include <fog_pars_vertex>

  #ifdef USE_FOG
    #define USE_FOG_WORLD_POSITION
    varying vec3 vFogWorldPosition;
  #endif

  uniform float uTime;
  uniform float uWaveMagnitude;
${parts.vertexParameters ?? ""}
  varying vec3 vWorldPosition;
  varying vec3 vViewVector;
  varying float vDistance;
  ${parts.riverParameters ?? ""}

  void main() {
    // Apply instance transform when using InstancedMesh.
    #ifdef USE_INSTANCING
      mat4 localModel = modelMatrix * instanceMatrix;
    #else
      mat4 localModel = modelMatrix;
    #endif

    // Get world position for wave calculation
    vec4 worldPos = localModel * vec4(position, 1.0);
    vWorldPosition = worldPos.xyz;

    vec2 phase = worldPos.xz * ${WATER_WAVE_FREQUENCY} + uTime;
    float amplitude = uWaveMagnitude * ${WATER_WAVE_SCALE};
    worldPos.y += (sin(phase.x) + sin(phase.y)) * amplitude;
${parts.vertexSlope ?? ""}
    // Calculate final world position after displacement for fog
    #ifdef USE_FOG
      vFogWorldPosition = worldPos.xyz;
    #endif

    // Calculate view vector for environment mapping
    vViewVector = cameraPosition - vWorldPosition;
    vDistance = length(vViewVector);
${parts.vertexBank ?? ""}
    vec4 mvPosition = viewMatrix * worldPos;
${parts.vertexShadow ?? ""}
    gl_Position = projectionMatrix * mvPosition;

    // Set fog depth (distance from camera) - normally done by fog_vertex include
    // but we can't use that include because it references 'transformed' which we don't have
    #ifdef USE_FOG
      vFogDepth = length(mvPosition.xyz);
    #endif
  }
`;

  const fragmentShader = /* glsl */ `
  #define HAS_FOG_DISTANCE_SCALE
  #include <fog_pars_fragment>

  // Enable volumetric fog (must be defined before fog uniforms)
  #ifdef USE_FOG
    #define USE_VOLUMETRIC_FOG
    #define USE_FOG_WORLD_POSITION
  #endif

  uniform float uTime;
  uniform float uOpacity;
  uniform float uEnvMapIntensity;
  uniform sampler2D uBaseTexture;
  uniform sampler2D uEnvMapTexture;

  // Volumetric fog uniforms
  #ifdef USE_FOG
    uniform vec4 fogVolumeData[3];
    uniform float cameraHeight;
    uniform float fogRowBase;
    uniform float fogRowStep;
    uniform bool fogEnabled;
    #include <t2_sun_haze>
${parts.reflectionFog ?? ""}
  #include <t2_fog_light>
    varying vec3 vFogWorldPosition;
  #endif

  varying vec3 vWorldPosition;
  varying vec3 vViewVector;
  varying float vDistance;

  #define TWO_PI 6.283185307179586

  // Constants from Tribes 2 engine
  #define BASE_DRIFT_CYCLE_TIME 8.0
  #define BASE_DRIFT_RATE 0.02
  #define BASE_DRIFT_SCALAR 0.03
  #define TEXTURE_SCALE (1.0 / 48.0)

  // Environment map UV wobble constants
  #define Q1 150.0
  #define Q2 2.0
  #define Q3 0.01

  // Rotate UV coordinates
  vec2 rotateUV(vec2 uv, float angle) {
    float c = cos(angle);
    float s = sin(angle);
    return vec2(
      uv.x * c - uv.y * s,
      uv.x * s + uv.y * c
    );
  }

  vec4 missionReflection(vec2 direction, vec2 offset) {
    return texture2D(uEnvMapTexture, direction * 0.5 + 0.5 + offset);
  }

  #if defined(MODERN_WATER) || defined(WATER_ALGAE_NORMAL)
    // Rotate each tangent-space normal back from its tile's UV frame.
    vec2 tileSlope(vec3 texel, float angle) {
      return rotateUV((texel.rg * 255.0 - 128.0) / max(1.0, texel.b * 255.0 - 128.0), -angle);
    }
  #endif

  #if defined(WATER_ALGAE_NORMAL) || defined(WATER_SURFACE_NORMAL)
    uniform sampler2D uSurfaceNormal;
    vec3 scrollingWaterNormal(vec2 uvA, vec2 uvB, float swing) {
      vec4 a = texture2D(uSurfaceNormal, uvA);
      vec4 b = texture2D(uSurfaceNormal, uvB);
      vec2 slope = mix(tileSlope(a.rgb, radians(30.0)), tileSlope(b.rgb, radians(60.0)), swing);
      return vec3(slope, mix(a.a, b.a, swing));
    }
  #endif

  #ifdef RAIN_RECEIVING_WATER
    #include <t2_rain_ripples>
  #endif

${parts.fragmentOptics ?? ""}
  void main() {
    // Calculate base texture UVs using world position (1/48 tiling)
    vec2 baseUV = vWorldPosition.xz * TEXTURE_SCALE;

    // Phase (time in radians for drift cycle)
    float phase = mod(uTime * (TWO_PI / BASE_DRIFT_CYCLE_TIME), TWO_PI);

    // Base texture drift
    float baseDriftX = uTime * BASE_DRIFT_RATE;
    float baseDriftY = cos(phase) * BASE_DRIFT_SCALAR;

    // === Phase 1a: First base texture pass (rotated 30 degrees) ===
    vec2 uv1a = rotateUV(baseUV, radians(30.0));

    // === Phase 1b: Second base texture pass (rotated 60 degrees total, with drift) ===
    vec2 uv1b = rotateUV(baseUV + vec2(baseDriftX, baseDriftY), radians(60.0));

    // Calculate cross-fade swing value
    float A1 = cos(((vWorldPosition.x / Q1) + (uTime / Q2)) * 6.0);
    float A2 = sin(((vWorldPosition.z / Q1) + (uTime / Q2)) * TWO_PI);
    float swing = (A1 + A2) * 0.15 + 0.5;

    // Cross-fade alpha calculation from engine
    float alpha1a = ((1.0 - swing) * uOpacity) / max(1.0 - (swing * uOpacity), 0.001);
    float alpha1b = swing * uOpacity;

    // Sample base texture for both passes
    vec4 texColor1a = texture2D(uBaseTexture, uv1a);
    vec4 texColor1b = texture2D(uBaseTexture, uv1b);

    // Combined alpha and color
    float combinedAlpha = 1.0 - (1.0 - alpha1a) * (1.0 - alpha1b);
    vec3 baseColor = (texColor1a.rgb * alpha1a * (1.0 - alpha1b) + texColor1b.rgb * alpha1b) / max(combinedAlpha, 0.001);

    vec2 envOffset = vec2(A1, A2) * Q3;
    vec3 finalColor;
${parts.frontSurface ?? ""}
    {
      // The underside uses the same environment lookup as classic water.
      vec2 direction = vec2(0.0);
      if (vDistance >= 0.001) {
        float height = max(abs(vViewVector.y), 0.001);
        direction = -vViewVector.xz * ((vDistance - height) / (vDistance * vDistance));
        #if defined(WATER_ALGAE_NORMAL) && !defined(MODERN_WATER)
          if (gl_FrontFacing) {
            vec2 slope = scrollingWaterNormal(uv1a, uv1b, swing).xy;
            vec3 n = normalize(vec3(slope.x, 1.0, slope.y));
            vec3 reflected = reflect(-vViewVector / vDistance, n);
            direction = reflected.xz * (1.0 - abs(reflected.y));
          }
        #endif
      }
      #if defined(RAIN_RECEIVING_WATER) && !defined(MODERN_WATER)
        if (gl_FrontFacing) direction += rainWaterSlope(vWorldPosition);
      #endif
      vec4 envColor = missionReflection(direction, envOffset);
      finalColor = baseColor + envColor.rgb * envColor.a * uEnvMapIntensity;
      ${toneMapDisplayColor("finalColor")}
    }

    gl_FragColor = vec4(finalColor, combinedAlpha);

    // Apply volumetric fog using shared Torque-style fog shader
    ${fogFragmentShader}
    #include <premultiplied_alpha_fragment>
    #ifdef PREMULTIPLIED_ALPHA
      // Stochastic rounding at display precision prevents low-contrast water
      // gradients from collecting into visible contours over a dark bed.
      float rounding = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
      gl_FragColor.rgb += (rounding / 255.0) * smoothstep(0.0, 0.03, gl_FragColor.a);
    #endif
  }
`;

  return { vertexShader, fragmentShader };
}

export const classicWaterShaders = createWaterShaders();

export function createWaterMaterial(options?: {
  opacity?: number;
  waveMagnitude?: number;
  envMapIntensity?: number;
  baseTexture?: Texture | null;
  envMapTexture?: Texture | null;
  liquidType?: number;
}): ShaderMaterial {
  const stagnant = options?.liquidType === LIQUID_TYPES.stagnantwater;
  const ocean = options?.liquidType === LIQUID_TYPES.oceanwater;
  const waveMagnitude = options?.waveMagnitude ?? 1;
  const material = new ShaderMaterial({
    defines: isWaterType(options?.liquidType ?? LIQUID_TYPES.water)
      ? { RAIN_RECEIVING_WATER: 1 }
      : {},
    uniforms: {
      ...UniformsUtils.clone(UniformsLib.lights),
      ...cloudShadowUniforms,
      uTime: { value: 0 },
      uOpacity: { value: options?.opacity ?? 0.75 },
      uWaveMagnitude: { value: waveMagnitude },
      uRippleSlope: {
        value:
          (stagnant ? 0.052 : ocean ? 0.12 : 0.095) *
          Math.min(2, Math.sqrt(Math.abs(waveMagnitude))),
      },
      uRoughness: { value: stagnant ? 0.24 : ocean ? 0.2 : 0.22 },
      uRippleNormal: { value: null },
      uShoreDebris: { value: null },
      uShoreFoam: { value: null },
      uRiverLevel: { value: 0 },
      uSurfaceNormal: { value: null },
      uBlueCurrent: { value: null },
      uSwampFilm: { value: null },
      uSwampNormal: { value: null },
      uFloatingLeaves: { value: null },
      uFloatingSlopes: { value: null },
      uSkyCube: { value: null },
      allowSkySun: { value: false },
      skyPaintCurve: { value: new Vector4(0.18, 0, 0, 0) },
      skyWorldSpace: { value: false },
      fogBands: { value: new Vector4(0, 60, 0, 0) },
      skyRadius: { value: 300 },
      uSkyTint: { value: new Color() },
      uSkyKind: { value: 0 },
      ...waterLightUniforms,
      ...rainSurfaceUniforms,
      uEnvMapIntensity: { value: options?.envMapIntensity ?? 1.0 },
      uBaseTexture: { value: options?.baseTexture ?? null },
      uEnvMapTexture: { value: options?.envMapTexture ?? null },
      // Fog uniforms (Three.js populates these from scene fog when fog: true)
      fogColor: { value: new Color() },
      fogNear: { value: 1 },
      fogFar: { value: 2000 },
      // Volumetric fog uniforms (shared with global fog system)
      ...sunHazeUniforms,
      ...volumeFogUniforms,
      fogVolumeData: globalFogUniforms.fogVolumeData,
      cameraHeight: globalFogUniforms.cameraHeight,
      fogEnabled: globalFogUniforms.fogEnabled,
      fogDistanceScale: globalFogUniforms.fogDistanceScale,
      fogRowBase: globalFogUniforms.fogRowBase,
      fogRowStep: globalFogUniforms.fogRowStep,
    },
    ...classicWaterShaders,
    transparent: true,
    side: DoubleSide,
    // NOTE: Engine uses glDepthMask(GL_FALSE) for water, but we use depthWrite: true
    // so that force fields (which render after water with depthWrite: false) are
    // correctly occluded per-pixel when underwater.
    depthWrite: true,
    fog: true,
  });

  return trackWeatherMaterial(material);
}
