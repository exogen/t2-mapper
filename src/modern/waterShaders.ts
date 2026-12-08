import { WATER_WAVE_FREQUENCY } from "../collision/waterLevel";
import { glslColorSpace } from "../shaderUtils";
import { skyFogAlphaGlsl } from "../skyFogBands";
import { createWaterShaders } from "../waterMaterial";
import {
  RIVER_REFLECTION_DISTANCE,
  riverFragmentPars,
  riverVertexPars,
} from "./riverWaterShader";
import { skyPaintMode } from "./skyPaint";
import { skySunUniforms } from "./skySun";
import {
  stormSkyGlsl,
  skySunGlsl,
  solarOpeningVertexGlsl,
  skyPaintGlsl,
} from "./weatherShaders";
import { swampFragmentPars } from "./swampWaterShader";
import {
  waterShadowFragmentPars,
  waterShadowVertexPars,
} from "./waterShadowShader";

export { RIVER_REFLECTION_DISTANCE };
export const modernWaterUniforms = { skyPaintMode, ...skySunUniforms };

export const modernWaterShaders = createWaterShaders({
  riverParameters: riverVertexPars,
  vertexParameters: /* glsl */ `
  #ifdef MODERN_WATER
    varying vec2 vWaveSlope;
    ${waterShadowVertexPars}
    #if NUM_SUN_LIGHTS == 0
      uniform vec3 atmosphereSunDirection;
    #endif
    uniform samplerCube uSkyCube;
    ${solarOpeningVertexGlsl}
  #endif
  `,
  vertexSlope: /* glsl */ `
    #ifdef MODERN_WATER
      vWorldPosition = worldPos.xyz;
      vWaveSlope = cos(phase) * (${WATER_WAVE_FREQUENCY} * amplitude);
      vSolarOpening = solarOpening(uSkyCube, atmosphereSunDirection);
    #endif
  `,
  vertexBank: /* glsl */ `
    #ifdef WATER_RIVER
      vRiverBank = riverBank(worldPos.xyz, vViewVector, vWaveSlope);
    #endif
  `,
  vertexShadow: /* glsl */ `
    #ifdef MODERN_WATER
      projectWaterShadow(worldPos.xyz, -mvPosition.z, normalize(vec3(-vWaveSlope.x, 1.0, -vWaveSlope.y)));
    #endif
  `,
  reflectionFog: /* glsl */ `
    #ifdef MODERN_WATER
      ${skyFogAlphaGlsl}
    #endif
  `,
  fragmentOptics: /* glsl */ `
  #ifdef MODERN_WATER
    #include <common>
    ${waterShadowFragmentPars}
    ${glslColorSpace}
    #ifndef USE_FOG
      uniform vec3 atmosphereSunDirection;
      uniform vec3 solarAirTransmission;
    #endif
    uniform vec3 waterSunColor;
    uniform float waterSkyStrength;
    uniform float uRippleSlope, uRoughness;
    uniform samplerCube uSkyCube;
    ${skyPaintGlsl}
    ${skySunGlsl}
    ${stormSkyGlsl}
    uniform vec3 uSkyTint;
    uniform int uSkyKind;
    varying vec2 vWaveSlope;
    #ifdef WATER_BLUE_CURRENT
      uniform sampler2D uBlueCurrent;
    #endif

    #ifdef WATER_RIPPLE_MAP
      uniform sampler2D uRippleNormal;
    #endif

    ${riverFragmentPars}
    ${swampFragmentPars}

    vec2 waterSlope(vec2 uvA, vec2 uvB, float swing, out float roughness, out float matCover) {
      vec2 ripples = vec2(0.0);
      #ifdef WATER_RIPPLE_MAP
        vec2 p = vWorldPosition.xz;
        #if defined(WATER_RIVER) && !defined(WATER_SWAMP)
          p *= 1.65;
        #endif
        vec2 rippleA = rotateUV(p, 0.42) / 19.5 + vec2(-0.028, 0.003) * uTime;
        vec2 rippleB = rotateUV(p, -0.74) / 8.2 + vec2(-0.036, -0.005) * uTime;
        ripples = 1.65 * tileSlope(texture2D(uRippleNormal, rippleA).rgb, 0.42)
                + 0.85 * tileSlope(texture2D(uRippleNormal, rippleB).rgb, -0.74);
      #endif
      vec2 matNormal = vec2(0.0);
      roughness = uRoughness;
      matCover = 0.0;
      #ifdef WATER_SURFACE_NORMAL
        matNormal = scrollingWaterNormal(uvA, uvB, swing).xy;
      #endif
      #ifdef WATER_BLUE_RIVER
        // Short capillary waves can tilt highlights on a flat collision surface.
        #ifdef WATER_BLUE_CURRENT
          vec4 a = texture2D(uBlueCurrent, uvA);
          vec4 b = texture2D(uBlueCurrent, uvB);
          matNormal = mix(tileSlope(a.rgb, radians(30.0)), tileSlope(b.rgb, radians(60.0)), swing);
          roughness = mix(0.13, 0.19, smoothstep(0.015, 0.11, length(matNormal)));
        #endif
        float breeze = mix(0.30, 1.0, shorePatch(vWorldPosition.xz*0.19 + vec2(0.016*uTime,0.0)));
        return 0.48*matNormal - vWaveSlope + breeze * max(0.022, uRippleSlope) * ripples;
      #endif
      #if defined(WATER_ALGAE_NORMAL) && !defined(WATER_SWAMP)
        vec3 algaeNormal = scrollingWaterNormal(uvA, uvB, swing);
        matNormal = algaeNormal.xy;
        roughness = algaeNormal.z;
        matCover = clamp((roughness - 0.24) / 0.38, 0.0, 1.0);
      #endif
      return matNormal - vWaveSlope + uRippleSlope * (1.0 - 0.78 * matCover) * ripples;
    }

    float fresnel(float cosine) {
      return 0.0204 + 0.9796 * pow(1.0 - clamp(cosine, 0.0, 1.0), 5.0);
    }

    // GGX distribution and joint Smith visibility, for a single distant sun.
    float sunGlint(vec3 n, vec3 v, float roughness) {
      vec3 l = atmosphereSunDirection;
      vec3 h = normalize(v + l + vec3(0.0, 1e-6, 0.0));
      float nv = max(0.001, dot(n, v)), nl = max(0.0, dot(n, l));
      float nh = clamp(dot(n, h), 0.0, 1.0);
      float a2 = pow(roughness, 4.0);
      float d = 1.0 - nh * nh * (1.0 - a2);
      float vis = 0.5 / max(0.001, nl * sqrt(a2 + (1.0-a2)*nv*nv) + nv * sqrt(a2 + (1.0-a2)*nl*nl));
      return (a2 / (d*d)) * vis * nl * fresnel(dot(v,h));
    }

    vec3 litWater(vec3 baseColor, vec2 uv1a, vec2 uv1b, float swing, vec2 envOffset, inout float opacity) {
      vec3 eye = isOrthographic
        ? vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2])
        : vViewVector / max(length(vViewVector), 0.0001);
      float roughness, matCover;
      float sunVisibility = waterSunVisibility();
      vec2 slope = waterSlope(uv1a, uv1b, swing, roughness, matCover);
      float bodyOpacity = 1.0;
      #ifdef WATER_SWAMP
        vec2 filmSlope;
        float filmRoughness;
        vec2 world = vWorldPosition.xz;
        SwampPads pads;
        float suspended;
        vec3 waterNormal = normalize(vec3(slope.x, 1.0, slope.y));
        vec3 waterRay = refract(-eye, waterNormal, 1.0/1.333);
        vec2 dx = dFdx(world), dy = dFdy(world);
        float footprint = min(length(dx),length(dy));
        SwampShore shore = swampContact(vWorldPosition, dx, dy, waterRay, sunVisibility);
        float afloat = smoothstep(0.0,0.34,shore.body);
        vec4 cover = swampCover(world, waterRay, eye, dx, dy, footprint, afloat, filmSlope, filmRoughness, pads, suspended);
        // Floating mats break up over the clods. The darker bed growth and
        // rooted shoots carry the last few centimetres into exposed mud.
        cover.xy *= smoothstep(0.015,0.65,shore.body) * (1.0-0.79*shore.algae);
        vec4 litter = vec4(0.0);
        vec2 litterSlope = vec2(0);
        #ifdef WATER_SHORE_DEBRIS
          float twigDetail = 1.0-smoothstep(0.025,0.10,footprint);
          if (twigDetail > 0.0 && max(max(cover.x,cover.y),pads.cover) < 1.0) {
            litter = swampDebris(world,dx,dy,litterSlope);
            litter.a *= twigDetail;
          }
        #endif
        // The same bottom-to-top coverage weights govern pigment and optics.
        // A twig disappears under a solid raft, including its roughness.
        float algae = mix(cover.x,1.0,cover.y);
        slope = mix(slope,-vWaveSlope,0.45);
        slope = mix(slope,-vWaveSlope + shore.algaeSlope,0.62*shore.algae);
        slope = mix(slope,-vWaveSlope + litterSlope,litter.a);
        slope = mix(slope, -vWaveSlope + filmSlope, algae);
        float soaked = shore.leaves.x*(0.62+0.38*shore.leaves.y);
        slope = mix(slope,-vWaveSlope + shore.leafSlope,soaked);
        slope = mix(slope,-vWaveSlope + pads.slope,pads.cover);
        float blades = mix(soaked,1.0,pads.cover);
        roughness = mix(mix(0.18,0.46,shore.algae),0.48,litter.a);
        roughness = mix(roughness,filmRoughness,algae);
        roughness = mix(mix(roughness,0.46,soaked),0.34,pads.cover);
        matCover = mix(mix(mix(0.62*shore.algae,1.0,litter.a),1.0,algae),1.0,blades);
        bodyOpacity = mix(shore.body, 1.0, matCover);
        shore.wash.a *= (1.0 - blades) * (1.0 - cover.y);
        baseColor = swampPigment(baseColor, litter, cover, pads, suspended, shore);
      #elif defined(WATER_RIVER)
        float channel = 0.65, contact = 1.0, depth = 0.0;
        vec4 marks = vec4(0);
        if (uTerrainSpan > 0.0) {
          riverShore(vWorldPosition, dFdx(vWorldPosition.xz), dFdy(vWorldPosition.xz), sunVisibility, depth, contact, marks);
          // Optical path through the water follows the refracted view ray (IOR 1.33).
          float viewUp = clamp(eye.y, 0.0, 1.0);
          float cosUnderwater = sqrt(1.0 - 0.565 * (1.0 - viewUp*viewUp));
          #ifdef WATER_BLUE_RIVER
            channel = 1.0 - exp(-0.48 * depth / cosUnderwater);
          #else
            channel = 1.0 - exp(-0.32 * depth / cosUnderwater);
          #endif
          bodyOpacity = mix(0.055, 1.0, channel);
        }
        #ifdef WATER_BLUE_RIVER
        // Shallow rain pools on an ochre bed. Most of the colour comes from
        // the visible sand and the reflected bank and overcast sky.
        vec3 silt = mix(vec3(0.24, 0.26, 0.23), vec3(0.10, 0.22, 0.26), channel);
        baseColor = silt * (0.84 + 0.40 * baseColor.g);
        #else
        float current = smoothstep(0.31, 0.55, dot(baseColor, vec3(0.27, 0.62, 0.11)));
        slope = mix(-vWaveSlope, slope, mix(0.28, 0.62, current));
        roughness = mix(0.19, 0.25, current);
        // The native mottling carries through both the olive shallows and the green channel.
        baseColor *= mix(vec3(1.22, 0.97, 0.71), vec3(0.51, 0.79, 0.83), channel);
        #endif
      #endif
      #ifdef RAIN_RECEIVING_WATER
        slope += (1.0 - 0.78 * matCover) * rainWaterSlope(vWorldPosition);
      #endif
      vec3 n = normalize(vec3(slope.x, 1.0, slope.y));
      vec3 reflected = reflect(-eye, n);
      vec4 envColor = missionReflection(reflected.xz * (1.0 - abs(reflected.y)), envOffset);
      float reflectivity = clamp(uEnvMapIntensity, 0.0, 1.0);
      float mapFill = mix(0.65, 0.43, matCover) * envColor.a * uEnvMapIntensity;
      #ifdef WATER_SWAMP
        mapFill *= mix(0.35, 0.08, matCover);
        // Suspended algae obscures the bed even in the lanes. The rafts
        // intercept most of the remaining transmission.
        opacity += (1.0 - opacity) * opacity * mix(0.62, 1.0, matCover);
      #endif
      vec3 painted = torqueSRGBToLinear(baseColor + envColor.rgb * mapFill);
      painted *= 1.0 - waterSunShare * (1.0 - sunVisibility);
      vec3 environment = torqueSRGBToLinear(envColor.rgb);
      vec3 sky = uSkyTint;
      if (uSkyKind == 2 || skyWorldSpace) {
        vec4 paint = textureCube(uSkyCube, skySampleDirection(reflected), 1.0);
        vec3 glow = solarRadiance(reflected, skyWorldSpace ? paint.a : 0.0, false);
        sky = exposeSkyPaint(paint.rgb + glow, dot(reflected, atmosphereSunDirection), waterSunColor);
      }
      if (uSkyKind != 0) {
        sky *= stormSkyExposure;
        #ifdef USE_FOG
        if (fogEnabled && horizonStrength > 0.0) {
          // This is the sky-to-water path. View fog and its screen-space
          // shadow field apply separately, after the water has been shaded.
          float fog = skyAirOpacity(skyFogAlpha(reflected), reflected.y);
          vec3 air = torqueSRGBToLinear(sunlitFogColor(fogColor, reflected, vWorldPosition, 1e6));
          sky = mix(sky, air, fog * smoothstep(0.0, 0.5, horizonStrength));
        }
        #endif
        if (stormFlashCount > 0) sky += stormSkyLight(reflected, sky, 0.35, vWorldPosition);
        environment = mix(environment, sky, 0.72 * smoothstep(-0.08, 0.13, reflected.y));
      }
      float viewReflection = fresnel(dot(eye, n)) * sqrt(reflectivity) * (1.0 - 0.4 * matCover);
      environment *= waterSkyStrength;
      #ifdef WATER_RIVER
        float grazing = pow(1.0 - clamp(dot(eye,n), 0.0, 1.0), 3.5);
        viewReflection = (0.03 + 0.97 * grazing) * (1.0 - exp(-16.0 * reflectivity)) * (1.0 - 0.86 * matCover);
      #endif
      float reflection = viewReflection * envColor.a;
      // Combine reflection and body scattering into straight alpha. The remaining
      // coverage transmits the actual scene behind the water, including the bed.
      float coverage = reflection + (1.0 - reflection) * bodyOpacity;
      // Wet algae scatters some diffuse light. Its shaded edges and broader
      // highlight move with the painted rafts on both scrolling layers.
      vec3 diffuseResponse = waterSunColor;
      #ifdef WATER_SWAMP
        // The plant pigment depicts a lit horizontal leaf. Relight its folds
        // relative to that exposure, including the sky fill on the shaded side.
        float solids = mix(litter.a*(1.0-algae),1.0,blades);
        vec3 flatLight = vec3(0.14*waterSkyStrength) + waterSunColor*max(0.0,atmosphereSunDirection.y);
        diffuseResponse = mix(waterSunColor,waterSunColor/max(vec3(0.16),flatLight),solids);
        painted *= 1.0 - 0.35*solids*(1.0-n.y);
      #endif
      painted *= max(vec3(0.0), 1.0 + matCover * sunVisibility * diffuseResponse *
        (max(dot(n, atmosphereSunDirection), 0.0) - max(atmosphereSunDirection.y, 0.0)));
      float glintVisibility = min(sunVisibility, vSolarOpening);
      vec3 glint = waterSunColor * solarAirTransmission *
                   (glintVisibility * sqrt(reflectivity) * sunGlint(n, eye, roughness));
      vec3 highlight = glint / ((1.0 + glint) * max(coverage, 0.001));
      #ifdef WATER_RIVER
        // The bank and bed come from the already tone-mapped main framebuffer.
        // Map the local water and sky before mixing in either screen sample.
        #ifdef TONE_MAPPING
          painted = toneMapping(painted + highlight);
          environment = toneMapping(environment + highlight);
          highlight = vec3(0.0);
        #endif
        environment = bankReflection(environment, reflected, vWorldPosition, vDistance);
      #endif
      vec3 surface = mix(painted, environment, reflection / max(coverage, 0.001)) + highlight;
      float waterAlpha = opacity * coverage;
      #ifdef WATER_SWAMP
        waterAlpha *= shore.liquid;
        float foamAlpha = shore.wash.a * opacity;
        waterAlpha += (1.0 - waterAlpha) * foamAlpha;
        #if defined(TONE_MAPPING) && defined(WATER_RIVER)
          shore.wash.rgb = toneMapping(shore.wash.rgb);
        #endif
        surface = mix(surface, shore.wash.rgb, foamAlpha / max(0.00001, waterAlpha));
      #endif
      #if defined(TONE_MAPPING) && !defined(WATER_RIVER)
        surface = toneMapping(surface);
      #endif
      vec3 color = torqueLinearToSRGB(surface);
      #if defined(WATER_RIVER) && !defined(WATER_SWAMP)
        // Fade the whole surface, including its reflected bank and sun glint.
        waterAlpha *= contact;
        vec4 bed = shallowTransmission(vWorldPosition, eye, n, depth, contact, sunVisibility);
        float filtered = (1.0 - waterAlpha) * bed.a * opacity;
        waterAlpha += filtered;
        color = mix(color, bed.rgb, filtered / max(0.00001, waterAlpha));
        float markAlpha = marks.a * opacity;
        waterAlpha = markAlpha + (1.0 - markAlpha)*waterAlpha;
        if (markAlpha > 0.0) {
          #ifdef TONE_MAPPING
            marks.rgb = toneMapping(marks.rgb);
          #endif
          color = torqueLinearToSRGB(mix(torqueSRGBToLinear(color), marks.rgb, markAlpha / waterAlpha));
        }
      #endif
      opacity = waterAlpha;
      return color;
    }
  #endif
  `,
  frontSurface: /* glsl */ `
    #ifdef MODERN_WATER
      if (gl_FrontFacing) {
        finalColor = litWater(baseColor, uv1a, uv1b, swing, envOffset, combinedAlpha);
      } else
    #endif
  `,
});
