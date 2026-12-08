import { swampMudGlsl } from "./swampBankShader";
import { SHORE_WASH_RANGE } from "./shoreWashShader";

/** Drifting algae rafts and open-water lanes on the swamp surface. */
export const swampFragmentPars = /* glsl */ `
#ifdef WATER_SWAMP
#ifdef WATER_SWAMP_RELIEF
uniform sampler2D uSwampNormal;
#endif
#ifdef WATER_FLOATING_LEAVES
uniform sampler2D uFloatingLeaves;
#endif
#ifdef WATER_FLOATING_RELIEF
uniform sampler2D uFloatingSlopes;
vec2 floatingSlope(vec2 sampleRG, float angle, float relativeScale) {
  return rotateUV((sampleRG*255.0-128.0)*(1.5/127.0), -angle)*relativeScale;
}
#endif

${swampMudGlsl}

struct SwampShore {
  float liquid;
  float body;
  float algae;
  float pigment;
  vec2 leaves; // coverage and pigment of the brown leaves
  vec2 leafSlope;
  vec2 algaeSlope;
  vec4 wash; // lit linear pigment and coverage of the surface scum
};

SwampShore swampContact(vec3 p, vec2 dx, vec2 dy, vec3 ray, float sunVisibility) {
  SwampShore shore = SwampShore(1.0,1.0,0.0,0.0,vec2(0),vec2(0),vec2(0),vec4(0));
  if (uTerrainSpan <= 0.0) return shore;
  float bed = bankHeight(p.xz);
  float depth = p.y - bed;
  float meanDepth = uRiverLevel-bed;
  if (depth >= 1.8 && meanDepth >= 2.1) return shore;
  shore.liquid = smoothstep(0.0,0.40,depth);
  if (vDistance >= ${SHORE_WASH_RANGE}.0) return shore;
  float near = 1.0 - smoothstep(52.0,${SHORE_WASH_RANGE}.0,vDistance);
  vec2 gradient = bankProfile(p.xz,bed).xy;
  float grade = clamp(length(gradient), 0.12, 1.5);
  vec3 mud = swampMud(p.xz, max(length(dx),length(dy)));
  float deposit = swampDeposit(p.xz,-meanDepth,grade,mud);
  float over = depth - mud.z*deposit;
  // Resolve toes and hollows along a straight terrain face. The water and
  // its foam use the same indented contact; the peat stays on the terrain.
  if (over < 0.8*grade) {
    vec2 bank = shoreAnchor(p.xz, over, gradient);
    float toe = shorePatch(bank*1.72 + vec2(0.75,-0.45)*shorePatch(bank*0.63));
    float inset = 0.012 + 0.14*smoothstep(0.22,0.77,0.75*toe + 0.25*mud.x);
    // A toe can extend farther across a shelf than up a steep bank.
    over -= inset*(grade/(1.0+1.6*grade))*(1.0-smoothstep(0.36,0.8,over/grade));
  }
  shore.liquid = mix(shore.liquid, smoothstep(-0.008,0.018,over), near);
  shore.body = 1.0 - near * exp(-2.9*max(0.0,over)) * (1.0-smoothstep(1.1,1.8,depth));

  #ifdef WATER_SHORE_FOAM
    // The wash follows the instantaneous intersection, even on bare banks
    // outside the pockets favored by floating colonies and submerged algae.
    if (over > -0.008 && over < 1.18*clamp(length(gradient),0.05,1.9)) {
      shore.wash = shoreMarks(p.xz, over, gradient, surfaceWave(p.y), vDistance,
                              shorePatch(p.xz*0.32), shorePatch(p.xz*2.3), dx, dy, sunVisibility);
      shore.wash.a *= shore.liquid;
    }
  #endif

  // Sheltered stretches collect rafts at several scales. Use the fixed bed
  // to place them and the actual surface to reveal growth as a wave passes.
  float bend = shorePatch(p.xz*0.37 + vec2(7.4,2.8));
  vec2 eddy = p.xz + vec2(0.76,-0.58)*(bend-0.5);
  float pocket = 0.48*bend + 0.52*shorePatch(eddy*1.12);
  float spread = smoothstep(0.23,0.76,pocket);
  float distanceToBank = max(0.0,meanDepth)/grade;
  float fringe = near * (1.0-smoothstep(0.10,0.50+2.9*spread,distanceToBank)) *
                 (1.0-smoothstep(0.8,2.1,meanDepth)) * smoothstep(0.005,0.09,over);
  if (fringe <= 0.0) return shore;
  vec2 filmUv = rotateUV(eddy,-0.63)*0.86 + vec2(0.21,0.15)*bend;
  vec3 fibers = textureGrad(uSwampFilm,filmUv,rotateUV(dx,-0.63)*0.86,rotateUV(dy,-0.63)*0.86).rgb;
  float island = 0.55*pocket + 0.28*fibers.b + 0.17*shorePatch(eddy*4.7);
  shore.algae = fringe * smoothstep(0.32,0.61,island);
  shore.pigment = clamp(0.66*fibers.g + 0.34*fibers.b,0.0,1.0);
  #ifdef WATER_SWAMP_RELIEF
    vec3 fiberNormal = textureGrad(uSwampNormal,filmUv,rotateUV(dx,-0.63)*0.86,rotateUV(dy,-0.63)*0.86).rgb;
    shore.algaeSlope = 0.55*tileSlope(fiberNormal,-0.63);
  #endif
  #ifdef WATER_FLOATING_LEAVES
    // Look through a few centimetres of water to the older leaves. Pale
    // curled tips show more of their ochre pigment than the soaked blades.
    float immersion = min(max(0.0,over),0.008+0.032*bend);
    vec2 leafPos = p.xz + ray.xz*(immersion/max(0.5,-ray.y)) +
                   0.016*sin(vec2(0.12,0.17)*uTime + 5.0*pocket);
    vec2 leafUv = rotateUV(leafPos,0.93)/3.1 + vec2(0.34,-0.27)*bend;
    vec4 leaf = textureGrad(uFloatingLeaves,leafUv,rotateUV(dx,0.93)/3.1,rotateUV(dy,0.93)/3.1);
    float rank = (1.0-leaf.a)/max(leaf.b,0.001);
    float colony = smoothstep(0.26,0.74, 0.63*pocket + 0.37*shorePatch(eddy*0.65+8.2));
    shore.leaves = vec2(fringe*leaf.r*smoothstep(rank-0.04,rank+0.04,colony)*colony,
                        clamp(leaf.g/max(leaf.r,0.001),0.0,1.0));
    #ifdef WATER_FLOATING_RELIEF
      vec2 rg = textureGrad(uFloatingSlopes,leafUv,rotateUV(dx,0.93)/3.1,rotateUV(dy,0.93)/3.1).rg;
      shore.leafSlope = floatingSlope(rg,0.93,3.8/3.1)*exp(-24.0*immersion);
    #endif
  #endif
  return shore;
}

// Each corner supplies a drift offset and a choice of mat size. Interpolate
// them in world space so a raft stays continuous across tiles and camera cuts.
vec3 swampPatch(vec2 cell) {
  vec3 h = fract(cell.xyx * vec3(0.1031, 0.11369, 0.13787));
  h += dot(h, h.yzx + 19.19);
  return fract((h.xxy + h.yzz) * h.zyx);
}

// Change the heading and origin per patch without distorting round leaves
// or slender twigs. Tile boundaries must not enter the texture derivatives.
struct ScatterTile { vec2 uv; vec2 dx; vec2 dy; };
ScatterTile swampTile(vec2 p, vec2 dx, vec2 dy, float angle, vec2 offset, float scale) {
  return ScatterTile(rotateUV(p,angle)/scale + offset,
                     rotateUV(dx,angle)/scale,rotateUV(dy,angle)/scale);
}

#ifdef WATER_SHORE_DEBRIS
vec4 swampDebris(vec2 world, vec2 dx, vec2 dy, out vec2 slope) {
  vec2 sway = vec2(0.063, 0.051)*sin(vec2(0.16, 0.21)*uTime + world.yx*0.28);
  vec2 p = world + sway;
  vec2 site = rotateUV(p, -0.87)/3.7 + vec2(0.37, -0.28)*shorePatch(p*0.18);
  vec3 seed = swampPatch(floor(site) + vec2(5.1, 13.7));
  vec2 edge = min(fract(site), 1.0-fract(site));
  float fringe = smoothstep(0.0, 0.13, min(edge.x, edge.y));
  float density = fringe * mix(0.22, 0.72, seed.z);
  float angle = 6.28318*seed.x, scale = mix(3.8,5.2,seed.y);
  ScatterTile tile = swampTile(p, dx, dy, angle, seed.yz, scale);
  vec4 bits = textureGrad(uShoreDebris,tile.uv,tile.dx,tile.dy);
  vec4 litter = debrisPigmentSRGB(debrisAtDensity(bits,density)*fringe);
  slope = vec2(0);
  #ifdef WATER_FLOATING_RELIEF
    if (litter.a > 0.001) {
      slope = floatingSlope(textureGrad(uFloatingSlopes,tile.uv,tile.dx,tile.dy).ba,angle,4.0/scale);
    }
  #endif
  return litter;
}
#endif

struct SwampPads { float cover; float pigment; float meniscus; float side; vec2 slope; };

#ifdef WATER_FLOATING_LEAVES
float leafVisibility(vec4 leaf, float density) {
  float rank = (1.0-leaf.a)/max(leaf.b,0.001);
  return smoothstep(0.0,0.06,density)*smoothstep(rank-0.045,rank+0.045,density);
}

SwampPads swampPads(vec2 world, vec2 dx, vec2 dy, vec3 layoutNoise, float shelter, vec3 eye) {
  vec2 sway = vec2(0.028, 0.021) * sin(vec2(0.12, 0.17)*uTime + 6.0*layoutNoise.yz);
  vec2 p = world + sway;
  // Each colony has its own orientation, scale and offset into the leaf art.
  // Skew the sites and let the outermost rosettes thin out before a seam.
  vec2 site = rotateUV(p, 0.48) / 8.7 + 0.58 * (layoutNoise.xy - 0.5);
  vec2 f = fract(site);
  vec3 seed = swampPatch(floor(site) + vec2(12.3, 57.8));
  vec2 offset = f - 0.5 - 0.36*(seed.xy - 0.5);
  float margin = min(min(f.x, f.y), min(1.0-f.x, 1.0-f.y));
  float colony = (1.0 - smoothstep(0.16, 0.54, length(offset))) * smoothstep(0.012, 0.12, margin);
  float density = colony * smoothstep(0.34, 0.68, shelter + 0.39*(seed.z-0.5));
  float angle = 6.28318*seed.x, scale = mix(3.2,4.4,seed.y);
  ScatterTile tile = swampTile(p, dx, dy, angle, seed.yz, scale);
  if (density <= 0.0) return SwampPads(0.0,0.0,0.0,0.0,vec2(0));
  vec4 foot = textureGrad(uFloatingLeaves,tile.uv,tile.dx,tile.dy);
  float base = leafVisibility(foot,density);
  SwampPads pads = SwampPads(foot.r*base,foot.g/max(0.001,foot.r),
                             max(0.0,foot.b-foot.r)*base,0.0,vec2(0));
  #ifdef WATER_FLOATING_RELIEF
    // Intersect the view ray with the top of the leaf, 4.5 mm above its
    // footprint. Where the footprint peeks out, we see the wet sidewall.
    vec2 shift = 0.0045*eye.xz/max(0.28,eye.y)*step(0.0,eye.y);
    vec2 topUV = tile.uv + rotateUV(shift,angle)/scale;
    vec4 top = textureGrad(uFloatingLeaves,topUV,tile.dx,tile.dy);
    float face = top.r*leafVisibility(top,density);
    pads.cover = max(pads.cover,face);
    if (pads.cover <= 0.001) return pads;
    pads.side = (pads.cover-face)/max(0.001,pads.cover);
    pads.pigment = mix(top.g/max(0.001,top.r),pads.pigment,pads.side);
    vec2 rg = textureGrad(uFloatingSlopes,topUV,tile.dx,tile.dy).rg;
    pads.slope = mix(floatingSlope(rg,angle,3.8/scale),eye.xz*0.85,pads.side);
  #endif
  return pads;
}
#endif

// Blend three nearby swatches on a triangular lattice. Each one runs out
// before its tile can repeat. Use continuous world gradients for mip choice
// across the boundary where the next swatch takes over.
void swampSwatches(vec2 p, vec2 dx, vec2 dy, out vec3 mat, out vec2 duckweed,
                   out vec2 relief, out vec2 frondSlope, out float roughness) {
  vec2 grid = vec2(p.x - 0.57735*p.y, 1.15470*p.y) / 3.4;
  ivec2 cell = ivec2(floor(grid));
  vec2 f = fract(grid);
  float upper = step(1.0, f.x + f.y);
  // Finish the corner ID in integer space. Folding a floating-point corner
  // offset into the hash salt can give the same corner two different seeds.
  ivec2 corners[3] = ivec2[3](cell + ivec2(1,0), cell + ivec2(0,1), cell + int(upper));
  vec3 w = mix(vec3(f, 1.0-f.x-f.y), vec3(1.0-f.yx, f.x+f.y-1.0), upper);
  // Let negligible swatches run out smoothly, including across lattice edges.
  w = max(w*w - 0.006, vec3(0));
  w /= dot(w, vec3(1));
  float fine = 1.0 - smoothstep(0.015, 0.060, max(length(dx), length(dy)));
  mat = vec3(0);
  duckweed = vec2(0, 0.58);
  relief = vec2(0);
  frondSlope = vec2(0);
  roughness = 0.53;
  for (int i = 0; i < 3; ++i) {
    if (w[i] == 0.0) continue;
    vec3 seed = swampPatch(vec2(corners[i]) + vec2(31.4, 17.2));
    float angle = 6.28318*seed.x, scale = mix(3.8, 6.3, seed.y);
    vec2 uv = rotateUV(p, angle)/scale + seed.yz;
    vec2 gx = rotateUV(dx, angle)/scale, gy = rotateUV(dy, angle)/scale;
    mat += w[i]*textureGrad(uSwampFilm, uv, gx, gy).rgb;
    if (fine > 0.0) {
      vec2 detail = textureGrad(uSwampFilm, uv*3.7, gx*3.7, gy*3.7).rg;
      duckweed += w[i]*fine*(detail - vec2(0, 0.58));
      #ifdef WATER_SWAMP_RELIEF
        if (detail.r > 0.76) {
          vec3 ribs = textureGrad(uSwampNormal,uv*3.7,gx*3.7,gy*3.7).rgb;
          frondSlope += w[i]*tileSlope(ribs,angle)*(4.3/scale);
        }
      #endif
    }
    #ifdef WATER_SWAMP_RELIEF
      vec4 normal = textureGrad(uSwampNormal, uv, gx, gy);
      relief += w[i]*tileSlope(normal.rgb, angle)*(4.3/scale);
      roughness += w[i]*(normal.a - 0.53);
    #endif
  }
}

// Follow a refracted ray a short way into the murk. The broad field is shared
// with the floating islands; smaller pieces can hang below the open lanes.
float suspendedAlgae(vec2 p, float shelter, vec3 ray) {
  float depth = mix(0.38, 0.10, smoothstep(0.30, 0.70, shelter));
  depth = min(depth, max(0.0, vRiverBank.x));
  float path = depth / max(0.5, -ray.y);
  vec2 below = p + ray.xz * path;
  float lobes = shorePatch(rotateUV(below, -0.27)*0.87);
  vec2 strands = rotateUV(below, 0.69) * vec2(1.45, 3.2) + 1.6*lobes;
  float tufts = shorePatch(strands);
  // Sample the raft artwork through a wider footprint as the length of
  // water above it grows. Near the surface its frayed edges are still visible.
  vec2 uv = rotateUV(below, 1.02)/1.45 + 0.36*vec2(lobes, tufts);
  float footprint = max(length(dFdx(uv)), length(dFdy(uv)));
  float blur = max(footprint, (0.006 + 0.085*path)/1.45);
  vec3 fibers = textureLod(uSwampFilm, uv, log2(blur*float(textureSize(uSwampFilm, 0).x))).rgb;
  float grain = 0.27*(fibers.b - 0.5) + 0.11*(fibers.g - 0.58);
  float skirt = smoothstep(0.32, 0.63, shelter) *
                smoothstep(0.33, 0.78, 0.70*lobes + 0.30*tufts + grain);
  float loose = smoothstep(0.60, 0.83, 0.68*tufts + 0.32*lobes + grain);
  return max(skirt, loose) * exp(-2.8*path);
}

vec4 swampCover(vec2 world, vec3 ray, vec3 eye, vec2 worldDx, vec2 worldDy, float footprint, float afloat, out vec2 relief, out float roughness,
                out SwampPads pads, out float suspended) {
  const float patchSize = 19.0, bend = 7.0;
  vec2 cell = floor(world / patchSize), f = fract(world / patchSize);
  vec2 w = f*f*(3.0 - 2.0*f);
  vec3 a = swampPatch(cell), b = swampPatch(cell + vec2(1.0, 0.0));
  vec3 c = swampPatch(cell + vec2(0.0, 1.0)), d = swampPatch(cell + 1.0);
  vec3 row0 = mix(a, b, w.x), row1 = mix(c, d, w.x);
  vec3 layoutNoise = mix(row0, row1, w.y);
  vec2 bank = world + bend * (layoutNoise.xy - 0.5);
  vec2 sway = vec2(0.045, 0.036) * sin(vec2(0.073, 0.11)*uTime + 6.0*layoutNoise.zx);
  vec2 warped = bank + sway;

  // Lay out open water and sheltered pockets in metres across the whole
  // basin. The repeating pigment swatches only break up a raft's edges.
  float basin = shorePatch(rotateUV(bank, 0.63) / 38.0);
  float pocket = shorePatch(rotateUV(bank, -0.91) / 8.7 + vec2(4.7, 9.3));
  float shallow = 1.0 - smoothstep(0.4, 6.0, vRiverBank.x);
  float shelter = 0.45*basin + 0.29*layoutNoise.z + 0.26*pocket + 0.065*shallow;
  float fresh = smoothstep(0.43, 0.71, 0.58*pocket + 0.42*layoutNoise.x);
  vec2 dx = dFdx(warped), dy = dFdy(warped);
  pads = SwampPads(0.0,0.0,0.0,0.0,vec2(0));
  #ifdef WATER_FLOATING_LEAVES
    // Individual leaves resolve up close. Their tiny contribution to the
    // distant average fades into the larger mats before the extra lookups stop.
    float leafDetail = afloat*(1.0-smoothstep(0.065,0.22,footprint));
    if (leafDetail > 0.0) {
      pads = swampPads(world, worldDx, worldDy, layoutNoise, shelter, eye);
      pads.cover *= leafDetail;
      pads.meniscus *= leafDetail;
    }
  #endif
  suspended = suspendedAlgae(warped, shelter, ray);
  // Even the brightest swatch cannot cross a growth threshold out here.
  if (shelter < 0.38 || pads.cover >= 1.0) {
    relief = vec2(0.0);
    roughness = 0.53;
    return vec4(0.0, 0.0, 0.0, fresh);
  }
  vec3 local;
  vec2 duckweed, frondSlope;
  swampSwatches(warped, dx, dy, local, duckweed, relief, frondSlope, roughness);
  float field = shelter + 0.20*(local.b - 0.53);
  // Resolve the ragged perimeter into individual fronds. The fine pigment
  // also opens small holes in the film where dark water shows through.
  float edge = field + 0.10 * (local.g - 0.58) + 0.07 * (duckweed.g - 0.58);
  float islands = 0.61*shorePatch(rotateUV(warped, -0.27)*0.87) + 0.39*local.b;
  float film = smoothstep(0.55, 0.685, edge) * smoothstep(0.41, 0.62, islands);
  float leaves = local.r * smoothstep(0.53, 0.68, field) * smoothstep(0.27, 0.56, islands);
  // Only the little painted fronds reach full red in the film texture.
  // Loose clusters spill past the mat edge and cast a thin dark rim on it.
  float cluster = smoothstep(0.50, 0.64, field);
  float fronds = cluster * smoothstep(0.81, 0.95, duckweed.r);
  float rim = cluster * smoothstep(0.78, 0.90, duckweed.r) * (1.0 - fronds);
  leaves = max(leaves, fronds);
  float pigment = local.g + 0.42 * (duckweed.g - 0.58) * film - 0.18 * rim;
  pigment = mix(pigment, 0.30 + 0.68 * duckweed.g, fronds);

  #ifdef WATER_SWAMP_RELIEF
    relief = mix(relief,frondSlope,fronds);
    // Transform the sampled slope back through the same bend as the pigment.
    vec2 dw = (6.0 * bend / patchSize) * f * (1.0 - f);
    vec2 offsetX = mix(b.xy - a.xy, d.xy - c.xy, w.y) * dw.x;
    vec2 offsetZ = (row1.xy - row0.xy) * dw.y;
    relief += vec2(dot(relief, offsetX), dot(relief, offsetZ));
  #endif
  return vec4(film, leaves, pigment, fresh);
}

vec3 swampPigment(vec3 paint, vec4 litter, vec4 cover, SwampPads pads, float suspended, SwampShore shore) {
  float value = dot(paint, vec3(0.27, 0.62, 0.11));
  float fresh = cover.w;
  vec3 water = mix(vec3(0.10, 0.14, 0.095), vec3(0.19, 0.25, 0.16), value);
  water += fresh * vec3(0.0, 0.035, -0.040);
  vec3 submerged = mix(vec3(0.235, 0.30, 0.165), vec3(0.31, 0.39, 0.165), fresh);
  water = mix(water, submerged, suspended);
  vec3 peatAlgae = mix(vec3(0.16,0.17,0.075),vec3(0.34,0.36,0.155),shore.pigment);
  water = mix(water,peatAlgae,0.80*shore.algae);
  vec3 bottom = mix(water, litter.rgb * vec3(0.82, 0.86, 0.80), litter.a);
  float fleck = smoothstep(0.20, 0.88, cover.z);
  vec3 film = mix(vec3(0.20, 0.245, 0.14), vec3(0.46, 0.50, 0.27), fleck);
  vec3 frond = mix(vec3(0.20, 0.27, 0.13), vec3(0.54, 0.60, 0.31), fleck);
  film += fresh * mix(vec3(0.015, 0.073, -0.040), vec3(0.13, 0.17, 0.015), fleck);
  frond += fresh * mix(vec3(-0.008, 0.068, -0.035), vec3(0.13, 0.15, 0.025), fleck);
  vec3 surface = mix(mix(bottom, film, cover.x), frond, cover.y);
  vec3 oldLeaf = mix(vec3(0.235,0.205,0.104),vec3(0.64,0.46,0.235),shore.leaves.y);
  surface = mix(surface,oldLeaf,shore.leaves.x*(0.62+0.38*shore.leaves.y));
  vec3 blade = mix(vec3(0.20, 0.31, 0.16), vec3(0.60, 0.68, 0.40), pads.pigment);
  blade += fresh * mix(vec3(-0.012, 0.047, -0.045), vec3(0.19, 0.16, -0.012), pads.pigment);
  blade *= 1.0 - 0.40*pads.side;
  return mix(surface * (1.0 - 0.48 * pads.meniscus), blade, pads.cover);
}
#endif
`;
