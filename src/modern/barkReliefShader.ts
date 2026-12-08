import {
  insertAfterChunk,
  replaceChunk,
  type ShaderSource,
} from "../shaderUtils";

/** Oldwood stores depth, roughness and cavity sky visibility in RGB. All
 * samples use the original UV gradients, including across ray-hit boundaries. */
export function injectBarkRelief(shader: ShaderSource, weathering = false) {
  if (weathering) {
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      "varying vec4 vBarkSite;",
    );
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "begin_vertex",
      `
      // Cross-seam distribution on the resting wood. Rotate the volume axes
      // so its interpolation grid does not follow the vertical trunk or ground.
      vec3 barkWorld = (modelMatrix * vec4(position,1.)).xyz;
      vBarkSite = vec4(.0115*vec3(dot(barkWorld,vec3(.80,0.,.60)),
                                 dot(barkWorld,vec3(.36,.80,-.48)),
                                 dot(barkWorld,vec3(-.48,.60,.64))),
                       dot(treeHeight,vec4(position,1.)));`,
    );
  }
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `
#if defined(USE_NORMALMAP_TANGENTSPACE) && defined(USE_ROUGHNESSMAP) && defined(USE_MAP)
  #define USE_BARK_RELIEF
  vec2 barkHit, barkDx, barkDy;
  vec3 barkSurface;
  mat3 barkFrame;
  float barkNear;
  ${
    weathering
      ? `varying vec4 vBarkSite;
  uniform sampler2D barkWeatherMap;
  uniform highp sampler3D barkDepositVolume;
  vec3 barkFinish; // moss, worn wood, lodged dirt
  vec3 barkGrain;
  float barkDetail, barkLichen;`
      : ""
  }
#endif`,
  );
  // Relief needs the tangent frame before the color sample. Build it once
  // with Three's face orientation and reuse it for normal mapping and the sun.
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "normal_fragment_begin",
    "#ifndef USE_BARK_RELIEF\n#include <normal_fragment_begin>\n#endif",
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "map_fragment",
    `
#ifdef USE_BARK_RELIEF
  barkDx = dFdx(vMapUv);
  barkDy = dFdy(vMapUv);
  barkHit = vMapUv;
  #include <normal_fragment_begin>
  barkFrame = tbn;
  float footprint = 256.0 * max(length(barkDx), length(barkDy));
  barkNear = (1.0-smoothstep(1.0,3.0,footprint)) * (1.0-smoothstep(14.,36.,length(vViewPosition)));
  ${
    weathering
      ? `// Two spatial scales delimit individual colonies on each side of a stem.
    float island = texture(barkDepositVolume,vBarkSite.xyz).r;
    float pocket = texture(barkDepositVolume,2.46*vBarkSite.zxy+vec3(.31,.57,.19)).r;
    float heel = 1.-smoothstep(.08,.34,vBarkSite.w);
    float ledge = smoothstep(.0,.72,dot(normalize(vNormal),viewMatrix[1].xyz));
    float damp = 0., wound = 0.;
    #ifdef USE_COLOR
      damp = saturate(2.9*(vColor.g-vColor.r));
      wound = smoothstep(.035,.108,vColor.r-vColor.g);
    #endif
    // The soil line climbs the uphill side of the trunk. Before the terrain
    // patch is resident, normalized tree height approximates the root zone.
    float rootZone = .78*(1.-smoothstep(.015,.14,vBarkSite.w));
    #ifdef USE_TREE_ROOT_PAINT
      if (rootGroundOrigin.w>0.)
        rootZone = 1.-smoothstep(.07,.70+.94*pocket,rootSoil.a);
    #endif
    float moisture = max(rootZone,.32*heel);
    // Broad cushions at the feet give way to the small peaks of the finer
    // field on sheltered upper ledges. Both use the same two noise samples.
    float habitat = mix(pocket,island,mix(.30,.59,moisture))+.065*damp+.052*ledge;
    float threshold = mix(.725,.435,moisture);
    barkFinish.x = smoothstep(threshold,threshold+.16,habitat)*(1.-wound);
    barkFinish.y = wound;
    barkFinish.z = (1.-smoothstep(.29,.55,island))*smoothstep(.43,.67,pocket)
                 * (.26+.46*heel+.23*damp)*(1.-wound);
    float peelSite = smoothstep(.58,.79,island)*(1.-smoothstep(.34,.56,pocket));
    barkLichen = (1.-smoothstep(.32,.57,island))*smoothstep(.44,.69,pocket);
    barkDetail = barkNear;
    barkNear *= 1. - dot(barkFinish,vec3(.53,.84,.14));`
      : ""
  }
  if (barkNear > 0.001) {
    vec3 eye = normalize(vViewPosition) * barkFrame;
    // About four texels from a plate lip to the deepest split, matching the normal map.
    vec2 ray = eye.xy * (4.25/256.) * barkNear / max(.38,eye.z);
    float travel = 256.*length(ray)/max(1.,footprint);
    if (travel > 1.75) {
      float stepDepth = ${weathering ? "barkNear < .51 ? .25 : .125" : ".125"};
      vec2 stride = ray * stepDepth;
      float layer = 0.0;
      float gap = textureGrad(roughnessMap,barkHit,barkDx,barkDy).r;
      vec2 firstHit = barkHit - ray * gap;
      for (int i=0;i<8;i++) {
        if (gap<=0.0) break;
        barkHit -= stride;
        layer += stepDepth;
        float next = textureGrad(roughnessMap,barkHit,barkDx,barkDy).r - layer;
        if(next<=0.0) barkHit += stride * (-next/max(gap-next,0.0001));
        gap = next;
      }
      barkHit = mix(firstHit,barkHit,smoothstep(1.75,2.5,travel));
    } else if (travel > .25) {
      // A short ray stays on the same plate. One depth sample keeps its
      // offset continuous as the view turns head-on or the grain minifies.
      float depth = textureGrad(roughnessMap,barkHit,barkDx,barkDy).r;
      barkHit -= ray * depth * smoothstep(.25,.65,travel);
    }
  }
  vec4 barkSample = textureGrad(roughnessMap,barkHit,barkDx,barkDy);
  barkSurface = barkSample.rgb;
  diffuseColor *= textureGrad(map,barkHit,barkDx,barkDy);
  ${
    weathering
      ? `// Use all four channels of the same filtered sample. Elongation is
  // authored only into peeling bark; the lichen and moss have ragged margins.
  vec4 finishDetail = vec4(.5);
  if (barkDetail > .001) {
    vec2 scale = vec2(2.,3.);
    vec4 fine = textureGrad(barkWeatherMap,barkHit*scale,barkDx*scale,barkDy*scale);
    if (fine.g+fine.b > .001) finishDetail = mix(finishDetail,fine,barkDetail);
  }
  barkGrain = finishDetail.gba;
  barkFinish.y = max(wound,peelSite*smoothstep(.59,.83,finishDetail.r));
  barkFinish.x = smoothstep(.14,.87,barkFinish.x+.46*(barkGrain.x-.5))*(1.-barkFinish.y);
  barkFinish.z *= (1.-barkFinish.x)*(1.-barkFinish.y);
  // The volume locates colonies. Their actual coverage is broken into flakes
  // on individual bark plates, with bare pockets even at the heart of a patch.
  float chips = smoothstep(.33,.64,.75*finishDetail.a+.25*finishDetail.g);
  float flakes = 2.*(1.-barkSample.a)*mix(.57,chips,barkDetail);
  barkLichen = smoothstep(.23,.86,barkLichen+.22*(barkGrain.z-.5))
             * flakes*(1.-barkFinish.x)*(1.-barkFinish.y);`
      : ""
  }
#else
  #include <map_fragment>
#endif`,
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "roughnessmap_fragment",
    `
#ifdef USE_BARK_RELIEF
  float roughnessFactor = roughness*barkSurface.g;
  ${
    weathering
      ? `roughnessFactor = mix(roughnessFactor,.76+.12*barkGrain.y,barkFinish.y);
  roughnessFactor = mix(roughnessFactor,.99,barkFinish.x+barkFinish.z);`
      : ""
  }
#else
  #include <roughnessmap_fragment>
#endif`,
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "normal_fragment_maps",
    `
#ifdef USE_BARK_RELIEF
  vec3 barkNormal = textureGrad(normalMap,barkHit,barkDx,barkDy).xyz * 2.0 - 1.0;
  ${weathering ? `barkNormal.xy *= 1.-dot(barkFinish, vec3(.64,.83,.18));` : ""}
  barkNormal.xy *= normalScale;
  normal = normalize(tbn*barkNormal);
  ${
    weathering
      ? `// Differentiate the filtered height of the tufts and plates on
  // the actual surface. Fade unresolved microrelief before it can shimmer.
  float grainHeight = .008*(1.-barkFinish.y)*(1.-barkFinish.x)*(barkGrain.z-.5)
                    + dot(barkFinish, vec3(.012,.004,.010)*(barkGrain-.5));
  vec3 dpX = dFdx(-vViewPosition), dpY = dFdy(-vViewPosition);
  vec3 a = cross(dpY, normal), b = cross(normal, dpX);
  float det = dot(dpX,a);
  normal = normalize(normal-sign(det)*(a*dFdx(grainHeight)+b*dFdy(grainHeight))/max(abs(det),1.e-8));`
      : ""
  }
#else
  #include <normal_fragment_maps>
#endif`,
  );
  if (weathering)
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "color_fragment",
      `
    #ifdef USE_BARK_RELIEF
    float plate=1.-smoothstep(0.17,0.73,barkSurface.r);
    float value=dot(diffuseColor.rgb,vec3(0.2126,0.7152,0.0722));
    diffuseColor.rgb=mix(diffuseColor.rgb,value*vec3(1.13,1.04,0.94),0.07+0.18*plate)
        *(1.025+0.16*plate);
    // Pigments are linear reflectances. Keep dark Oldwood islands between
    // deposits and let the underlying plate edges break up each margin.
    float crack=smoothstep(.20,.67,barkSurface.r);
    float tuft=smoothstep(.16,.76,barkGrain.x+.20*crack);
    float moss=barkFinish.x*(.30+.65*tuft);
    float stripped=barkFinish.y;
    float dirt=barkFinish.z*(.10+.90*crack);
    // A new split retains half the warmth of the exposed inner wood.
    // Older knot faces weather to buff, with dark fibres under the rolled lip.
    float fiber=smoothstep(.19,.80,barkGrain.y);
    vec3 heartwood=mix(vec3(.072,.021,.011),vec3(.219,.073,.032),fiber);
    vec3 knotwood=mix(vec3(.073,.059,.045),vec3(.194,.166,.132),fiber);
    vec3 exposed=mix(heartwood,knotwood,wound);
    diffuseColor.rgb=mix(diffuseColor.rgb,exposed,mix(.45,.88,wound)*stripped);
    vec3 loam=vec3(.055,.039,.024)*(.52+.94*barkGrain.z);
    diffuseColor.rgb=mix(diffuseColor.rgb,loam,.82*dirt);
    vec3 crust=mix(vec3(.095,.131,.104),vec3(.207,.275,.214),barkGrain.z);
    diffuseColor.rgb=mix(diffuseColor.rgb,crust,.72*barkLichen);
    vec3 cushion=mix(vec3(.028,.038,.016),vec3(.115,.143,.044),barkGrain.x);
    diffuseColor.rgb=mix(diffuseColor.rgb,cushion*(.82+.28*plate),.88*moss);
    diffuseColor.rgb*=1.+.19*(barkGrain.z-.5)*(1.-max(moss,stripped));
    #endif`,
    );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "roughnessmap_pars_fragment",
    `
  void barkSun(const in IncidentLight light, const in vec3 p, const in vec3 n, const in vec3 eye,
    const in vec3 coat, const in PhysicalMaterial wood, inout ReflectedLight result) {
    IncidentLight sun = light;
#ifdef USE_BARK_RELIEF
    if (barkNear > 0.001 && dot(light.color,vec3(1.0)) > 0.0) {
      // A plate between a fissure and the sun shades its floor. Evaluate a
      // short horizon toward the actual light on the same depth field.
      vec3 l = light.direction * barkFrame;
      vec2 stepUV = l.xy * (3.0/256.0);
      float upper = textureGrad(roughnessMap,barkHit+stepUV,barkDx,barkDy).r;
      float blocked = barkSurface.r-upper-0.71*max(l.z,0.0);
      sun.color *= 1.0 - 0.65*barkNear*smoothstep(0.03,0.33,blocked);
    }
#endif
    RE_Direct(sun,p,n,eye,coat,wood,result);
  }`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "lights_fragment_end",
    `
#ifdef USE_BARK_RELIEF
  // A recessed split sees less sky even when the whole trunk is in shade.
  // Redistribute ambient fill over upward-facing lips using the perturbed normal.
  vec3 up = viewMatrix[1].xyz;
  float sky = clamp(1.0 + 0.95*dot(normal-nonPerturbedNormal,up),0.48,1.58);
  float cavity = barkSurface.b;
  ${weathering ? `cavity = mix(cavity,1.,dot(barkFinish,vec3(.57,.82,.21)));` : ""}
  reflectedLight.indirectDiffuse *= sky*cavity;
  reflectedLight.indirectSpecular *= barkSurface.b;
#endif`,
  );
}
