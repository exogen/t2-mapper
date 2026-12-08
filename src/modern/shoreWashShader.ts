import {
  WATER_WAVE_FREQUENCY,
  WATER_WAVE_SCALE,
} from "../collision/waterLevel";

export const SHORE_WASH_RANGE = 80;
/** Maximum vertical reach of froth clinging to the bank, in metres. */
export const SHORE_FOAM_RISE = 0.035;
// Sand stays damp above standing water. The shallow submerged bed shares the
// same finish, so its pigment carries continuously through the waterline.
export const SAND_WET_RISE = 0.18;
export const SAND_WET_DEPTH = 1.6;

/** Interpolate the native wave between the actual water mesh vertices. */
export const bankWaveGlsl = /* glsl */ `
  uniform vec4 uWaterBounds;
  uniform vec2 uWaterGrid;
  uniform float uTime, uWaveMagnitude;
  vec2 bankWave(vec2 p, vec2 local) {
    vec2 f = fract(local/uWaterGrid);
    vec2 phase = (p-f*uWaterGrid)*${WATER_WAVE_FREQUENCY} + uTime;
    vec2 next = phase + uWaterGrid*${WATER_WAVE_FREQUENCY};
    return uWaveMagnitude*${WATER_WAVE_SCALE}*vec2(
      dot(mix(sin(phase),sin(next),f),vec2(1)), dot(mix(cos(phase),cos(next),f),vec2(1)));
  }
`;

/** Both the free water surface and the film on the native terrain use this
 * contour. Distances are horizontal metres on the local bank (+ toward land). */
export const sandContactGlsl = /* glsl */ `
vec2 sandContact(vec2 p, float above, float roundedAbove, vec2 gradient) {
  float grade = clamp(length(gradient), 0.075, 1.5);
  float hummock = shorePatch(p*0.91);
  float grain = shorePatch(p*5.4);
  float seam = (hummock-0.5)*0.52 + (grain-0.5)*0.12;
  // Average the triangle crease over a few metres, then put the grain back
  // at the edge. Limit how far smoothing can move a steep bank's wet contour.
  float rounded = above + clamp(roundedAbove - above, -0.52*grade, 0.52*grade);
  float d = rounded/grade + seam;
  float margin = 0.33 + 0.65*shorePatch(p*0.49) + 0.20*grain;
  float damp = (1.0-smoothstep(0.04, margin, d))
             * (1.0-smoothstep(0.055, ${SAND_WET_RISE}, above));
  // Leave fingers of exposed, saturated sand in the last few cm of water.
  // The exact plane intersection ultimately limits the liquid surface.
  float liquid = smoothstep(0.0, 0.30, -d) * smoothstep(0.0, 0.17, -above/grade);
  return vec2(damp, liquid);
}
`;

/** Shared surface pattern on floating water and the terrain exposed by a wave. */
export const shoreWashGlsl = /* glsl */ `
uniform float uRiverLevel;
uniform vec3 ambientLightColor;
#ifdef WATER_SHORE_FOAM
uniform sampler2D uShoreFoam;
#endif
#ifdef WATER_SWAMP
uniform sampler2D uSwampFilm;
#endif

float shoreHash(vec2 cell) {
  vec3 h = fract(cell.xyx * vec3(0.1031, 0.11369, 0.13787));
  h += dot(h, h.yzx + 19.19);
  return fract((h.x + h.y) * h.z);
}

float shorePatch(vec2 p) {
  vec2 cell = floor(p), w = fract(p);
  w = w*w*(3.0 - 2.0*w);
  return mix(mix(shoreHash(cell), shoreHash(cell+vec2(1,0)), w.x),
             mix(shoreHash(cell+vec2(0,1)), shoreHash(cell+vec2(1)), w.x), w.y);
}

#ifdef WATER_SHORE_DEBRIS
uniform sampler2D uShoreDebris;
vec3 debrisAtDensity(vec4 sampleBits, float density) {
  float area = dot(sampleBits.rgb, vec3(1));
  float rank = (1.0 - sampleBits.a) / max(0.001, area);
  return sampleBits.rgb * smoothstep(rank-0.08, rank+0.08, density);
}
vec3 floatingDebris(vec2 p, float accumulation, vec2 dx, vec2 dy) {
  if (accumulation <= 0.001) return vec3(0);
  // Loose pieces rock and drift past denser pockets caught against the bank.
  float eddy = dot(p, vec2(0.63, -0.28));
  const mat2 turn = mat2(0.60, 0.80, -0.80, 0.60);
  p += 0.06 * vec2(sin(eddy + 0.38*uTime), cos(eddy*0.83 + 0.29*uTime));
  vec2 a = p + vec2(0.012, -0.007)*uTime;
  vec2 b = turn*(p/5.7) - vec2(0.004, 0.003)*uTime;
  vec3 caught = debrisAtDensity(textureGrad(uShoreDebris, a/4.0, dx/4.0, dy/4.0), accumulation);
  vec3 loose = debrisAtDensity(textureGrad(uShoreDebris, b, turn*(dx/5.7), turn*(dy/5.7)), accumulation*0.75);
  return caught + loose * (1.0 - min(1.0, dot(caught, vec3(1))));
}
vec4 debrisPigmentSRGB(vec3 bits) {
  float area = min(1.0, dot(bits, vec3(1)));
  vec3 pigment = (bits.r*vec3(0.23,0.16,0.10) + bits.g*vec3(0.36,0.42,0.19)
                + bits.b*vec3(0.73,0.61,0.39))/max(area, 0.00001);
  return vec4(pigment, area);
}
vec4 debrisPigment(vec3 bits) {
  vec4 pigment = debrisPigmentSRGB(bits);
  return vec4(torqueSRGBToLinear(pigment.rgb), pigment.a);
}
#endif

vec3 shoreDiffuseLight(float incidence, float sunVisibility) {
  // Modern sky fill is linear irradiance. Classic mission lights keep the
  // authored sRGB ambient in Three's uniform for the terrain lightmap.
  #if NUM_DIR_LIGHTS > 0 && NUM_SUN_LIGHTS == 0
    vec3 ambient = torqueSRGBToLinear(ambientLightColor);
  #else
    vec3 ambient = ambientLightColor * RECIPROCAL_PI;
  #endif
  return ambient + waterSunColor * (sunVisibility * clamp(incidence,0.0,1.0));
}

// Sample bends along the bank itself so they keep their shape across the wash.
vec2 shoreAnchor(vec2 p, float gap, vec2 gradient) {
  return p + gradient*(gap/max(0.0025,dot(gradient,gradient)));
}

// At one position both native waves have the same angular speed (1 rad/s).
// The instantaneous offset and velocity therefore also describe the last crest.
vec4 shoreMarks(vec2 p, float gap, vec2 gradient, vec2 wave, float distanceToEye,
                float eddy, float grit, vec2 dx, vec2 dy, float sunVisibility) {
  float grade = clamp(length(gradient), 0.05, 1.9);
  float shoreDistance = gap/grade;
  if (distanceToEye >= ${SHORE_WASH_RANGE}.0 || shoreDistance > 6.0) return vec4(0);
  float pocket = smoothstep(0.12, 0.86, eddy*0.77 + grit*0.23);
  // Highest surface in the past second, including a crest between the two samples.
  const vec2 cs = vec2(cos(1.0), sin(1.0));
  float earlier = dot(wave, vec2(cs.x, -cs.y));
  float high = max(wave.x, earlier);
  float amplitude = length(wave);
  if (wave.y < 0.0 && dot(wave, cs.yx) >= 0.0) high = amplitude;
  // Froth drains toward the moving contact, staying close even on gentle slopes.
  float retained = min(0.60*(high-wave.x), 0.22*grade);
  float washGap = gap + retained;
  if (washGap < -${SHORE_FOAM_RISE}) return vec4(0);
  float fringe = min(${SHORE_FOAM_RISE}, grade*(0.105 + 0.035*grit));
  float stranded = smoothstep(-fringe, 0.0, washGap);
  vec2 carry = gradient * ((wave.x + retained)/(dot(gradient,gradient) + 0.055));
  carry /= 1.0 + length(carry)/1.35;
  vec2 carried = p - carry*(1.0 - smoothstep(0.5, 5.0, abs(shoreDistance)));
  float density = (1.0 - smoothstep(0.12, 1.5 + 4.2*pocket, max(shoreDistance, 0.0)))
                * (0.46 + 0.54*pocket) * (1.0 - smoothstep(2.1, 4.0, gap));
  // Floating froth faces up. As the wave recedes the stranded film settles
  // onto the bank; keep the light continuous where the two passes meet.
  float strandedWeight = smoothstep(0.0, fringe, -gap);
  vec3 washNormal = normalize(vec3(-strandedWeight*gradient.x, 1.0, -strandedWeight*gradient.y));
  float incidence = dot(washNormal, atmosphereSunDirection);
  vec3 premul = vec3(0);
  float alpha = 0.0;
  #ifdef WATER_SHORE_FOAM
    if (shoreDistance < 1.18 && stranded > 0.001 && textureSize(uShoreFoam,0).x > 1) {
      // Float the foam in lobes along the bank. Each lobe bows into the river
      // or nestles against the soil while the real waterline passes through it.
      // Sample the bends along the contact. Sampling under each fragment would
      // squeeze a curl flat whenever the noise also changed across its width.
      vec2 bank = shoreAnchor(p, gap, gradient);
      float bend = shorePatch(0.74*bank + vec2(2.8,1.6));
      vec2 arcs = sin(vec2(dot(bank,vec2(2.7,2.1)), dot(bank,vec2(-2.3,3.4)))
                    + vec2(5.2,3.7)*bend);
      float sweep = clamp(0.48 + dot(arcs,vec2(0.30,0.22)) + 0.21*(bend-0.5), 0.0, 1.0);
      #ifdef WATER_SWAMP
      float center = mix(0.025, 0.42, sweep);
      float width = 0.065 + 0.11*pocket + 0.065*grit;
      #else
      float center = mix(-0.58*fringe/grade, 0.66, sweep);
      float width = 0.13 + 0.20*pocket + 0.085*grit;
      #endif
      vec2 uv = (carried + vec2(0.12*eddy, 0.075*grit))/1.12;
      vec3 cells = textureGrad(uShoreFoam, uv, dx/1.12, dy/1.12).rgb;
      float across = shoreDistance - center + 0.12*(cells.b-0.5);
      float outside = 1.0 - smoothstep(0.0, width, across);
      float rim = smoothstep(-1.45*width, 0.0, across);
      // A translucent web joins the floating edge to the soil. Only its uphill
      // part drains, so an outgoing wave never paints a second bright outline.
      float contact = smoothstep(-fringe, 0.0, gap);
      float fresh = 1.0 - smoothstep(0.0, retained+fringe, -gap);
      float deposit = mix(0.40*stranded*fresh, 1.0, contact);
      float white = smoothstep(0.36, 1.02, cells.r*0.87 + cells.g*0.72);
      float film = clamp(0.13*cells.b + 0.80*cells.r + 0.48*cells.g, 0.0, 1.0);
      #ifdef WATER_SWAMP
      // Mossy scum fills the web behind the aerated lip. Individual holes
      // in the bubble texture still transmit the darker water beneath it.
      vec3 fibers = textureGrad(uSwampFilm, carried*0.94 + vec2(0.24,0.37)*bend, dx*0.94, dy*0.94).rgb;
      float scum = smoothstep(0.18,0.83,0.52*fibers.r + 0.30*fibers.b + 0.18*grit);
      float strand = (1.0-smoothstep(0.006,0.034,abs(across - 0.38*width + 0.032*(fibers.b-0.5)))) * scum;
      alpha = outside * deposit * min(1.0, 0.13 + 0.34*film + 0.16*scum + rim*(0.21 + 0.47*film));
      alpha += (1.0-alpha)*0.66*strand*deposit;
      #else
      alpha = outside * deposit * (0.075 + 0.16*film + rim*(0.10 + 0.52*film));
      #endif
      // Shape the soil-facing edge separately from the larger floating scallops.
      // Clear pockets open toward the river, and bubble clusters feather onto
      // the damp bank within the same crest limit as the draining film.
      float innerDistance = shoreDistance + 0.45*retained/grade;
      if (innerDistance < 0.36) {
        float tuft = shorePatch(bank*3.8 + vec2(1.9*bend, 0.8*bend));
        float cut = smoothstep(0.32,0.73, 0.66*tuft + 0.34*grit);
        float lip = mix(-0.9*fringe/grade, 0.22, cut) + 0.06*(0.5-cells.b);
        float edge = innerDistance-lip;
        float feather = smoothstep(-0.050,0.085,edge);
        alpha *= mix(0.16,1.0,feather);
        float band = 1.0-smoothstep(0.025,0.11,abs(edge));
        float footprint = max(length(dx),length(dy));
        float close = 1.0-smoothstep(0.010,0.035,footprint);
        if (band*close > 0.001) {
          // Look up the millimetre-scale rims on top of a thin layer of froth.
          // At a low camera angle they can overlap the foot of the bank. The
          // layer thins to zero as the underlying soil rises out of the water.
          vec3 eye = isOrthographic ? vec3(viewMatrix[0][2],viewMatrix[1][2],viewMatrix[2][2])
                                    : cameraPosition-vec3(p.x,uRiverLevel+wave.x-min(gap,0.0),p.y);
          float lift = max(0.0, 0.009 + 0.015*cells.b + min(0.0,gap));
          vec2 shift = eye.xz * (lift/max(0.001,max(eye.y,0.30*length(eye.xz)))) * step(0.0,eye.y);
          const float fineScale = 2.65;
          vec3 fine = textureGrad(uShoreFoam, (carried+shift)*fineScale + vec2(0.37,0.81),
                                  dx*fineScale, dy*fineScale).rgb;
          float clusters = smoothstep(0.24,0.76,0.72*fine.b + 0.28*cells.b);
          // Fresh bubbles ride the current wave. The exposed strip above them
          // keeps only its draining film and wet sheen as the water drops.
          float bubbles = (0.60*fine.g + 0.40*fine.r*fine.r) * clusters * band * close * contact;
          alpha += (1.0-alpha)*bubbles;
          white = mix(white, min(1.0,0.59+fine.g), bubbles/max(alpha,0.0001));
        }
      }
      float foamIncidence = incidence;
      #ifdef WATER_SWAMP
      vec3 moss = mix(vec3(0.22,0.30,0.12), vec3(0.43,0.54,0.24), 0.52*scum + 0.48*fibers.g);
      float aerated = clamp(0.72*white + 0.27*rim, 0.0, 1.0) * (1.0-0.82*strand*(1.0-cells.g));
      vec3 pigment = mix(moss, vec3(0.65,0.75,0.46), aerated);
      // A thin bubble lip rises above the web. Its slope along the sun ray
      // gives the opposite sides of each rim a highlight and a shaded edge.
      float texel = 1.0/float(textureSize(uShoreFoam,0).x);
      vec2 offset = texel*atmosphereSunDirection.xz;
      vec2 up = textureGrad(uShoreFoam,uv+offset,dx/1.12,dy/1.12).rg;
      vec2 down = textureGrad(uShoreFoam,uv-offset,dx/1.12,dy/1.12).rg;
      float lipSlope = dot(down-up,vec2(0.0007,0.0025))/(2.0*texel*1.12);
      foamIncidence += clamp(lipSlope,-0.22,0.22);
      #else
      // The coarsest mip of the mission's water tile supplies the common tint
      // on land and water. Even the palest bubble rims keep some river colour.
      vec3 waterTint = textureLod(uBaseTexture, vec2(0.5), 12.0).rgb;
      vec3 pigment = mix(waterTint, vec3(0.96,0.94,0.77), 0.49 + 0.32*white);
      #endif
      premul = torqueSRGBToLinear(pigment) * shoreDiffuseLight(foamIncidence,sunVisibility) * alpha;
    }
  #endif
  #if defined(WATER_SHORE_DEBRIS) && !defined(WATER_SWAMP)
    if (gap < 0.0) {
      // Horizontal projection stretches a stranded twig up a steep face.
      // Measure its uphill axis along the soil, anchored at the waterline.
      // (sqrt(1+slope²)-1)/slope² = 1/(sqrt(1+slope²)+1), even on flats.
      vec2 stretch = gradient/(1.0+sqrt(1.0+dot(gradient,gradient)));
      carried -= gap*stretch;
      dx += dot(gradient,dx)*stretch;
      dy += dot(gradient,dy)*stretch;
    }
    vec4 litter = debrisPigment(floatingDebris(carried, density, dx, dy)*stranded);
    premul = mix(premul, litter.rgb*shoreDiffuseLight(incidence,sunVisibility), litter.a);
    alpha = litter.a + (1.0-litter.a)*alpha;
  #endif
  return vec4(premul/max(alpha,0.00001), alpha*(1.0-smoothstep(48.0,${SHORE_WASH_RANGE}.0,distanceToEye)));
}
`;
