export { injectBakedLightning } from "./lightningSurface";
import { cloudMapSize } from "./skyPaint";
import { MAX_FLASHES, bindStormAtmosphere } from "./stormAtmosphere";
import { bindHorizonAtmosphere } from "./outdoorSky";
import {
  glslRainWaterRipples,
  bindRainSurfaceWeather,
} from "./rainSurfaceShader";
import type { GameEngine } from "../engine/gameEngine";
export { injectRainWetness } from "./rainSurfaceShader";
export { injectCloudShadows } from "./cloudShadowShader";

export function bindWeather(engine?: GameEngine) {
  bindRainSurfaceWeather(engine);
  bindStormAtmosphere(engine);
  bindHorizonAtmosphere(engine);
}

const stormPars = /* glsl */ `
#ifndef STORM_SOURCES
#define STORM_SOURCES
uniform int stormFlashCount;
uniform vec4 stormFlashSource[${MAX_FLASHES}];
uniform vec3 stormFlashFoot[${MAX_FLASHES}];
uniform vec3 stormFlashColor[${MAX_FLASHES}];
#endif
`;

export const stormAirGlsl = /* glsl */ `
${stormPars}
// A local source scattered through the air. The mission's own haze blend
// determines how much lit air sits in front of a surface or cloud layer.
vec3 stormAirLight(vec3 eye, vec3 ray, float rayLength) {
  if (stormFlashCount == 0) return vec3(0.);
  vec3 sum = vec3(0.);
  for(int i=0; i<stormFlashCount; i++){
    vec3 a = stormFlashSource[i].xyz - eye;
    vec3 segment = stormFlashFoot[i] - stormFlashSource[i].xyz;
    float radius = stormFlashSource[i].w;
    // Closest approach between the finite discharge and the air actually
    // visible in front of this receiver. A wall cuts the sightline short.
    float axis = dot(ray, segment);
    float len2 = max(0.001, dot(segment, segment));
    float u = clamp((dot(a,ray)*axis - dot(a,segment)) / max(0.001, len2-axis*axis), 0., 1.);
    float along = clamp(dot(a + u*segment, ray), 0., rayLength);
    u = clamp(dot(along*ray - a, segment)/len2, 0., 1.);
    vec3 source = a + u*segment;
    vec3 gap = source - ray*clamp(dot(source,ray), 0., rayLength);
    float r2 = dot(gap,gap)/(radius*radius);
    float d2 = dot(source,source);
    float forward = smoothstep(-0.45,0.65,dot(source,ray)*inversesqrt(max(d2,0.001)));
    float scatter = 0.045 + forward*(1.20/(1.+9.*r2) + 0.62/(1.+0.20*r2));
    sum += stormFlashColor[i] * scatter / (1.+d2/(120.*radius*radius));
  }
  // This is the fraction mixed into display-encoded fog. Combine sources
  // before saturation so overlapping storms cannot turn the mist neon.
  return 1. - exp(-sum);
}
`;

export const stormSkyGlsl = /* glsl */ `
${stormPars}
uniform float stormSkyExposure;
// Fixed cloud entry and fraction of the event's current light for each stroke.
uniform vec4 stormCloudStrokes[${MAX_FLASHES * 3}];
float stormHash(vec3 p) {
  p = fract(p * vec3(0.1031,0.11369,0.13787));
  p += dot(p,p.yxz+19.19);
  return fract((p.x+p.y)*p.z);
}
float stormFold(vec3 p) {
  vec3 cell=floor(p), f=fract(p);
  f=f*f*(3.-2.*f);
  vec4 lo=vec4(stormHash(cell),stormHash(cell+vec3(1,0,0)),stormHash(cell+vec3(0,1,0)),stormHash(cell+vec3(1,1,0)));
  vec4 hi=vec4(stormHash(cell+vec3(0,0,1)),stormHash(cell+vec3(1,0,1)),stormHash(cell+vec3(0,1,1)),stormHash(cell+1.));
  vec4 v=mix(lo,hi,f.z);
  return mix(mix(v.x,v.y,f.x),mix(v.z,v.w,f.x),f.y);
}
vec3 stormSkyLight(vec3 ray, vec3 paint, float coverage, vec3 eye) {
  if (ray.y <= -0.12) return vec3(0.);
  float body = dot(paint,vec3(0.2126,0.7152,0.0722));
  float fold = (0.48 + 0.80*sqrt(clamp(body,0.,1.))) * (0.80+0.45*coverage);
  vec3 scatter = vec3(0.);
  for (int i=0; i<stormFlashCount; i++) {
    float radius = stormFlashSource[i].w;
    // Diffusion through the cloud bank makes a broad shoulder around a hot
    // source. Existing folds and opacity break up the illuminated underside.
    // Sample the cloud folds once on the same shell throughout the flash.
    // Only the light moves as successive strokes enter different folds.
    vec3 uv = (eye + ray * distance(eye,stormCloudStrokes[i*3].xyz)) / radius;
    // Three bands of anchored optical thickness reveal lobes inside even
    // a flat painted overcast. The glow has a soft core and a diffuse rim.
    float bank = stormFold(uv*2.2) * 0.55 + stormFold(uv*5.5) * 0.3 + stormFold(uv*13.) * 0.15;
    float transmit = exp2((0.5-bank)*1.8);
    // Irradiance on a cloud underside from a local source falls as
    // cos(theta)/distance². A broader scattering lobe lights adjacent folds.
    float incident = 0.;
    for (int j=0; j<3; j++) {
      vec4 stroke = stormCloudStrokes[i*3+j];
      if (stroke.w <= 0.) continue;
      vec3 toCloud = stroke.xyz - eye;
      float distance2 = dot(toCloud,toCloud);
      vec3 miss = (ray*sqrt(distance2) - toCloud) / radius;
      float r2 = dot(miss,miss);
      float invRange = inversesqrt(1. + r2*(1.4 + 1.3*bank));
      float range2 = distance2/(radius*radius);
      float core = 5.4*invRange*invRange*invRange + 1.85/(1.+0.32*r2);
      // Multiple scattering lights a much wider area of cloud. This bank
      // stays centred on its entry point even beyond the mission fog range.
      float bankGlow = 0.95/(1.+0.055*r2);
      incident += stroke.w * (core/(1.+range2/120.) + bankGlow/(1.+range2/480.));
    }
    scatter += stormFlashColor[i] * fold * transmit * incident;
  }
  return scatter * smoothstep(-0.12,0.04,ray.y);
}`;

export const sunHazeGlsl = /* glsl */ `
uniform vec3 atmosphereSunDirection;
uniform vec3 hazeSunColor;
${stormAirGlsl}
uniform mat3 horizonPaint;
uniform float horizonStrength;
uniform vec3 solarAirTransmission;

// Additional optical depth of a low sky ray relative to the zenith.
// A finite aerosol layer limits the air mass at grazing angles.
float skyAirOpacity(float nativeFog, float elevation) {
  float sinHeight = clamp(elevation, 0.0, 1.0);
  float airMass = inversesqrt(0.0324 + sinHeight * sinHeight);
  float transmittance = exp2(-0.24 * max(airMass - 0.9842, 0.0));
  return nativeFog + (1.0 - nativeFog) * horizonStrength * (1.0 - transmittance);
}
vec3 sunlitFogColor(vec3 fog, vec3 eyeRay, vec3 eye, float rayLength) {
  vec3 flash = stormAirLight(eye, eyeRay, rayLength);
  float mu = clamp(dot(eyeRay, atmosphereSunDirection), -1.0, 1.0);
  float forward = max(mu, 0.0);
  float lobe = forward * forward * forward;
  float extinction = 1.0 - dot(solarAirTransmission, vec3(0.2126, 0.7152, 0.0722));
  vec3 sunThroughAir = hazeSunColor * sqrt(solarAirTransmission);
  vec3 classic = fog + (1.0 - clamp(fog, 0.0, 1.0)) * sunThroughAir
                        * mix(lobe * lobe, forward * lobe, 0.55 * extinction);
  if (horizonStrength <= 0.0) return classic + (1. - clamp(classic, 0., 1.)) * flash;

  vec3 paint = clamp(horizonPaint * vec3(1.0, eyeRay.x, eyeRay.z), 0.0, 1.0);
  // Keep the mission fog as the colour anchor even for painted mountains.
  vec3 air = fog + clamp(paint - fog, -0.26, 0.32);
  // Henyey–Greenstein, normalized to one looking into the sun (g = 0.55).
  float phase = inversesqrt(1.3025 - 1.1 * mu);
  float aerosol = 0.091125 * phase * phase * phase;
  // A long sun path spreads a tinted forward glow into the surrounding haze.
  float glow = mix(aerosol, forward * lobe, 0.55 * extinction);
  air += (1.0 - air) * sunThroughAir * (0.70 * glow);
  vec3 base = mix(classic, air, horizonStrength);
  return base + (1. - clamp(base, 0., 1.)) * flash;
}
`;

export const volumeFogLayoutGlsl = /* glsl */ `
const int fogSlabs = 8;
uniform int volumeFogFirstSlab;
vec2 fogTileGrid() {
  return vec2(4.0, volumeFogFirstSlab == 0 ? 2.0 : 1.0);
}
float fogSlabEnd(float index, float farDistance) {
  float fraction = index / float(fogSlabs);
  return fraction * fraction * farDistance;
}
`;

export const volumeFogSamplingGlsl = /* glsl */ `
${volumeFogLayoutGlsl}
uniform sampler2D volumeFogAtlas;
uniform bool volumeFogActive, volumeCanThin;
uniform float volumeFogFar, volumeFogShadowStrength, volumeFogVariation;
uniform vec2 volumeFogInvScreen, volumeFogTileSize;
uniform vec3 volumeSunShare;

// Integrate only as far as this fragment. Translucent surfaces sample the
// same field at their own depth, independently of the opaque background.
void lightFogVolume(inout float amount, inout vec3 tint, vec3 baseFog, float rayDistance) {
  if (!volumeFogActive || amount <= 0.0) return;
  vec2 margin = 0.5 / volumeFogTileSize;
  vec2 uv = clamp(gl_FragCoord.xy * volumeFogInvScreen, margin, 1.0 - margin);
  vec4 sums = vec4(0.0);
  float start = fogSlabEnd(float(volumeFogFirstSlab), volumeFogFar);
  for (int i = volumeFogFirstSlab; i < fogSlabs; i++) {
    if (start >= rayDistance) break;
    float end = fogSlabEnd(float(i + 1), volumeFogFar);
    vec2 tile = vec2(i % 4, (i - volumeFogFirstSlab) / 4);
    vec4 field = texture2D(volumeFogAtlas, (tile + uv) / fogTileGrid());
    sums += field * min(1.0, (rayDistance - start) / (end - start));
    start = end;
  }
  if (sums.b <= 0.0) return;
  float occluded = clamp(sums.r / sums.b, 0.0, 1.0);
  vec3 litTint = mix(tint, baseFog * (1.0 - volumeSunShare), occluded);
  float shaft = clamp(sums.a / sums.b, 0.0, 1.0);
  litTint += max(vec3(0.0), 1.0 - litTint) * volumeSunShare * shaft;
  tint = mix(tint, litTint, volumeFogShadowStrength);
  float variation = 2.0 * sums.g / sums.b - 1.0;
  if (!volumeCanThin) variation = max(0.0, variation);
  amount += amount * (1.0 - amount) * clamp(variation, -1.0, 1.0) * volumeFogVariation;
}
`;

// The sun subtends the same angle across the entire draw. Sample in the
// vertex stage so both the halo and water glint see the same opening.
export const solarOpeningVertexGlsl = /* glsl */ `
uniform vec2 skySolarRadii;
uniform bool skyWorldSpace;
uniform int skyPaintMode;
varying float vSolarOpening;
float solarOpening(samplerCube sky, vec3 sun) {
  if (skyPaintMode != 2 || !skyWorldSpace || sun.y <= 0.0) return 1.0;
  // Rotate the horizontal basis onto the sun's tangent plane. This form
  // stays continuous through the zenith for an above-horizon sun.
  vec2 tilt = sun.xz / (1.0 + sun.y);
  vec3 right = vec3(1.0 - sun.x * tilt.x, -sun.x, -sun.x * tilt.y);
  vec3 up = vec3(-sun.z * tilt.x, -sun.z, 1.0 - sun.z * tilt.y);
  vec3 a = (right + up) * (0.5 * skySolarRadii.x);
  vec3 b = (right - up) * (0.5 * skySolarRadii.x);
  vec4 clear = 1.0 - clamp(vec4(
    textureLod(sky, sun + a, 0.0).a, textureLod(sky, sun - a, 0.0).a,
    textureLod(sky, sun + b, 0.0).a, textureLod(sky, sun - b, 0.0).a), 0.0, 1.0);
  return 0.25 * dot(clear, clear);
}`;

// The sky supplies the sharp disc. Water supplies its own roughness-filtered
// direct highlight, so its reflected environment includes only the wider glow.
export const skySunGlsl = /* glsl */ `
uniform vec3 skySolarColor;
uniform vec2 skySolarRadii;
uniform bool allowSkySun;
uniform bool skyHasCloudLayers;
varying float vSolarOpening;
vec3 solarRadiance(vec3 ray, float cloudCover, bool drawDisc) {
  if (skyPaintMode != 2 || !allowSkySun || skyPaintCurve.y <= 0.0 ||
      atmosphereSunDirection.y <= 0.0 || !any(greaterThan(skySolarColor, vec3(0.0)))) return vec3(0.0);
  vec3 delta = ray - atmosphereSunDirection;
  float distanceSq = dot(delta, delta);
  float pixel = drawDisc ? max(0.00001, length(fwidth(ray)) * 0.5) : 0.0;
  float overcast = smoothstep(0.13, 0.62, skyPaintCurve.z);
  float haloRadius = skySolarRadii.y * mix(1.0, 2.8, overcast);
  float reach = max(skySolarRadii.x + pixel, haloRadius * 4.0);
  if (distanceSq > reach * reach) return vec3(0.0);
  float clear = 1.0 - clamp(cloudCover, 0.0, 1.0);
  float halo = 0.0;
  if (haloRadius > 0.0) {
    float r2 = distanceSq / (haloRadius * haloRadius);
    // Thin cloud softens the source and spreads its light across the opening.
    float veil = 4.0 * cloudCover * clear;
    halo = vSolarOpening * (0.34 * clear * exp2(-1.65 * r2) +
              (0.10 * clear + 0.46 * veil) * exp2(-0.5 * r2));
  }
  float disc = 0.0;
  if (drawDisc && skySolarRadii.x > 0.0) {
    float radius = max(skySolarRadii.x, pixel);
    float mask = 1.0 - smoothstep(radius - pixel, radius + pixel, sqrt(distanceSq));
    float area = skySolarRadii.x / radius;
    // Resolve the passing edge locally, letting a break in a layered
    // overcast reveal a disc even on a generally subdued painting.
    float breakInClouds = skyHasCloudLayers ? 0.85 * vSolarOpening : 0.0;
    disc = 5.0 * mask * area * area * clear * clear * (1.0 - overcast * (1.0 - breakInClouds));
  }
  return skySolarColor * solarAirTransmission * skyPaintCurve.y * (disc + halo);
}`;

export const skyPaintGlsl = /* glsl */ `
uniform vec4 skyPaintCurve;
uniform bool skyWorldSpace;
uniform int skyPaintMode;
vec3 exposeSkyPaint(vec3 rgb, float cosSun, vec3 sunColor) {
  if (skyPaintMode == 0 || skyPaintCurve.y == 0.0) return rgb;
  float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  float pivot = skyPaintCurve.x;
  float shadows = 1.0 - smoothstep(0.0, pivot, y);
  // Diffuse light from the rest of the sky reaches the cloud underside.
  // Meter the fill from the painting so the storm keeps its original palette.
  vec3 fillTint = mix(vec3(1.0), rgb / max(y, 0.015), 0.4);
  rgb = mix(rgb, pivot * fillTint, shadows * skyPaintCurve.y * skyPaintCurve.z * 0.48);
  float knee = 0.86;
  if (skyPaintMode == 2) {
    float brightPaint = smoothstep(pivot, pivot + max(0.16, 1.15 * pivot), y);
    float sunward = smoothstep(0.20, 0.96, cosSun)
                  * min(1.0, dot(sunColor, vec3(0.2126, 0.7152, 0.0722)));
    float stops = skyPaintCurve.w + sunward * mix(1.9, 0.32, skyPaintCurve.z);
    rgb *= exp2(stops * skyPaintCurve.y * brightPaint);
    knee = 0.72;
  } else {
    float highlights = smoothstep(pivot, pivot + max(0.09, 0.65 * pivot), y);
    float gain = exp2(skyPaintCurve.y * highlights * mix(0.32, -0.38, skyPaintCurve.z));
    float peak = max(rgb.r, max(rgb.g, rgb.b));
    rgb *= gain / (1.0 + min(peak, 1.0) * (gain - 1.0));
  }
  // Reserve display range for highlights above 1.0 and roll off all
  // channels together to preserve the colour of a sunset or silver edge.
  float peak = max(rgb.r, max(rgb.g, rgb.b));
  float excess = max(peak - knee, 0.0);
  return rgb * ((knee + excess / (1.0 + excess / (1.0 - knee))) / max(peak, knee));
}
vec3 skySampleDirection(vec3 ray) {
  return skyWorldSpace ? ray : vec3(ray.z, ray.y, -ray.x);
}`;

export const weatherChunks = {
  t2_sun_opening: solarOpeningVertexGlsl,
  t2_solar_radiance: skySunGlsl,
  t2_sky_paint: skyPaintGlsl,
  t2_cloud_light: /* glsl */ `
    if (skyPaintMode > 0 && skyPaintCurve.y > 0.0) {
      vec3 rgb = torqueSRGBToLinear(color);
      if (skyPaintMode == 2 && hasCloudOcclusion) {
        // The broad body and folded shoulders travel with the original paint.
        vec4 shape = texture2D(cloudOcclusion, vUv);
        vec2 shoulder = (shape.rg * 255.0 - 128.0) / 127.0;
        vec2 sunUv = atmosphereSunDirection.xz * vec2(1.0, -1.0);
        // A brighter environment fills the lee side of a cloud. Compress the
        // directional relief there so pale cloud sheets do not look polished.
        float reliefContrast = mix(1.0, 0.48, smoothstep(0.12, 0.34, skyPaintCurve.x));
        float facing = dot(shoulder, sunUv) * reliefContrast;
        float bank = shape.b;
        float density = shape.a;
        float body = smoothstep(0.08, 0.76, bank) * smoothstep(0.02, 0.62, density);
        float forward = max(0.0, dot(normalize(vEyeRay), atmosphereSunDirection));
        float backlight = forward * forward;
        vec3 direct = skyPaintCurve.y * clamp(sqrt(cloudSunColor), 0.0, 1.0);
        float relief = facing * mix(0.75, 2.8, body) - 0.42 * body;
        vec3 lit = rgb * exp2(relief * direct);
        float thinEdge = max(0.0, facing) * mix(0.31, 0.11, body)
                       + 0.46 * max(0.0, texColor.a - bank);
        float sun = 1.0;
        if (upperCloudCount > 0) sun *= transmission(upperCloudChannels[0], vUpperCloud[0]);
        if (upperCloudCount > 1) sun *= transmission(upperCloudChannels[1], vUpperCloud[1]);
        // Look along the light within this painting. A ridge thicker than
        // the receiver shelters the fold behind it. A flat sheet has no ridge.
        vec2 stepUv = sunUv / (${cloudMapSize.toFixed(1)} * max(0.32, atmosphereSunDirection.y));
        vec4 nearFold = texture2D(cloudOcclusion, vUv + stepUv);
        vec4 farFold = texture2D(cloudOcclusion, vUv + 3.0 * stepUv);
        float ridge = max(nearFold.a - density, 0.65 * (farFold.b - bank));
        // At full opacity the painted slopes still describe relief.
        vec2 uphill = (128.0 - 255.0 * nearFold.rg) / 127.0;
        ridge += 0.45 * max(0.0, dot(uphill, sunUv));
        sun *= 1.0 - 0.70 * smoothstep(0.02, 0.40, ridge) * smoothstep(0.06, 0.52, density);
        vec3 fillTint = mix(vec3(0.80, 0.87, 1.0), torqueSRGBToLinear(cloudFogColor), 0.25);
        // Light scattered into view has the colour of the illuminant, even
        // where the artist painted a dark cloud. Occluding layers absorb it.
        float forwardLobe = backlight * backlight;
        float scatter = (0.12 + 0.55 * forwardLobe) * (1.0 - density)
                      + (0.60 + 2.8 * forwardLobe) * thinEdge;
        vec3 shaded = rgb * 0.48 + fillTint * (0.10 * skyPaintCurve.x);
        rgb = mix(lit, shaded, (1.0 - sun * sun) * direct);
        // Diffuse skylight reaches folded undersides even in another bank's shadow.
        rgb += fillTint * skyPaintCurve.x * skyPaintCurve.y * body
             * (0.21 + 0.48 * reliefContrast * dot(shoulder, shoulder));
        rgb += fillTint * skyPaintCurve.x * skyPaintCurve.y * max(facing, 0.0)
             * body * (0.55 + 0.85 * sun);
        scatter += body * max(facing, 0.0) * (1.45 + 0.35 * forwardLobe);
        rgb += (0.48 + 0.55 * rgb) * scatter * cloudSunColor * skyPaintCurve.y * sun * sun;
      }
      if (cloudRadiancePass) {
        gl_FragColor = vec4(rgb, finalAlpha);
        return;
      }
      color = torqueLinearToSRGB(exposeSkyPaint(rgb, dot(normalize(vEyeRay), atmosphereSunDirection), cloudSunColor));
    }

    if (!cloudRadiancePass && stormFlashCount > 0) {
      vec3 paint = torqueSRGBToLinear(color);
      color = torqueLinearToSRGB(paint * stormSkyExposure + stormSkyLight(normalize(vEyeRay), paint, texColor.a, cameraPosition));
    }

`,
  t2_sky_flash: stormSkyGlsl,
  t2_sun_haze: sunHazeGlsl,
  t2_fog_light: volumeFogSamplingGlsl,
  t2_rain_ripples: glslRainWaterRipples,
};
