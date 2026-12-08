import {
  BufferGeometry,
  Float32BufferAttribute,
  Mesh,
  ShaderMaterial,
  UniformsLib,
  UniformsUtils,
  Vector2,
  Vector3,
  Vector4,
  type Object3D,
} from "three";
import { collisionState } from "../collision/collisionContext";
import { terrainTrianglesInBox } from "../collision/terrainCollision";
import {
  WATER_REPEAT,
  WATER_WAVE_SCALE,
  type WaterInfo,
} from "../collision/waterLevel";
import { injectCustomFog } from "../fogShader";
import { globalFogUniforms } from "../globalFogUniforms";
import { glslColorSpace } from "../shaderUtils";
import {
  SHORE_FOAM_RISE,
  SHORE_WASH_RANGE,
  SAND_WET_RISE,
  SAND_WET_DEPTH,
  bankWaveGlsl,
  sandContactGlsl,
  shoreWashGlsl,
} from "./shoreWashShader";
import { bankHeightGlsl, bankProfileGlsl } from "./riverWaterShader";
import {
  SWAMP_MUD_DEPTH,
  SWAMP_MUD_RISE,
  swampMudGlsl,
} from "./swampBankShader";
import { cloudShadowUniforms } from "./outdoorAtmosphere";
import {
  waterShadowVertexPars,
  waterShadowFragmentPars,
} from "./waterShadowShader";
import { FramePriority } from "../engine/framePriority";
import { trackWeatherMaterial } from "../engine/weatherShaders";
import type { GameEngine } from "../engine/gameEngine";
import { isModernRendering } from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import { reaction } from "../engine/storeReaction";
import { createSwampBankPlants } from "./swampBankPlants";

const SECTOR = 32;
type BankFinish = "wash" | "sand" | "swamp";

function overlapsWater(lo: number, hi: number, origin: number, size: number) {
  const start =
    origin + WATER_REPEAT * Math.floor((hi - origin) / WATER_REPEAT);
  return lo <= start + size;
}

// Clip a convex polygon against one horizontal plane. Reuse the two polygon
// buffers across faces when the camera enters a new sector.
function clipBankHeight(
  points: number[],
  out: number[],
  height: number,
  keepAbove: boolean,
) {
  out.length = 0;
  for (let i = 0, j = points.length - 3; i < points.length; j = i, i += 3) {
    const a = points[j + 1] - height,
      b = points[i + 1] - height;
    if (a * b < 0) {
      const t = a / (a - b);
      out.push(
        points[j] + t * (points[i] - points[j]),
        height,
        points[j + 2] + t * (points[i + 2] - points[j + 2]),
      );
    }
    if (keepAbove ? b >= 0 : b <= 0)
      out.push(points[i], points[i + 1], points[i + 2]);
  }
}

// Clip the nearby shoreline to the finish's vertical reach. The collision
// mesh supplies the native diagonals, wrapped coordinates and terrain holes.
export function bankWashGeometry(
  body: WaterInfo,
  centerX: number,
  centerZ: number,
  finish: BankFinish = "wash",
) {
  const bounds = SHORE_WASH_RANGE + SECTOR / 2;
  const originX = body.minY - WATER_REPEAT / 2,
    originZ = body.minX - WATER_REPEAT / 2;
  const extent =
    finish === "swamp"
      ? 0
      : 2 * Math.abs(body.waveMagnitude) * WATER_WAVE_SCALE;
  const reach = {
    min:
      body.surfaceZ -
      extent -
      (finish === "swamp"
        ? SWAMP_MUD_DEPTH
        : finish === "sand"
          ? SAND_WET_DEPTH
          : 0),
    max:
      body.surfaceZ +
      extent +
      (finish === "swamp"
        ? SWAMP_MUD_RISE
        : finish === "sand"
          ? SAND_WET_RISE
          : SHORE_FOAM_RISE),
  };
  if (
    !overlapsWater(centerX - bounds, centerX + bounds, originX, body.sizeY) ||
    !overlapsWater(centerZ - bounds, centerZ + bounds, originZ, body.sizeX)
  )
    return null;
  const vertices: number[] = [];
  terrainTrianglesInBox(
    centerZ - bounds,
    centerX - bounds,
    centerZ + bounds,
    centerX + bounds,
    vertices,
    undefined,
    reach,
  );
  const shore: number[] = [];
  const face: number[] = [],
    clipped: number[] = [];
  for (let a = 0; a < vertices.length; a += 9) {
    const b = a + 3,
      c = a + 6;
    const ay = vertices[a + 1],
      by = vertices[b + 1],
      cy = vertices[c + 1];
    const low = Math.min(ay, by, cy),
      high = Math.max(ay, by, cy);
    if (low > reach.max || high < reach.min) continue;
    const ax = vertices[a],
      bx = vertices[b],
      cx = vertices[c];
    const az = vertices[a + 2],
      bz = vertices[b + 2],
      cz = vertices[c + 2];
    if (
      !overlapsWater(
        Math.min(ax, bx, cx),
        Math.max(ax, bx, cx),
        originX,
        body.sizeY,
      ) ||
      !overlapsWater(
        Math.min(az, bz, cz),
        Math.max(az, bz, cz),
        originZ,
        body.sizeX,
      )
    )
      continue;
    // Reverse the collision winding, and rasterize only the band of the
    // original face that a wave could expose. Clipping preserves its plane.
    if (low >= reach.min && high <= reach.max) {
      shore.push(ax, ay, az, cx, cy, cz, bx, by, bz);
      continue;
    }
    face.length = 0;
    face.push(ax, ay, az, cx, cy, cz, bx, by, bz);
    clipBankHeight(face, clipped, reach.min, true);
    clipBankHeight(clipped, face, reach.max, false);
    for (let i = 3; i + 3 < face.length; i += 3)
      shore.push(
        face[0],
        face[1],
        face[2],
        face[i],
        face[i + 1],
        face[i + 2],
        face[i + 3],
        face[i + 4],
        face[i + 5],
      );
  }
  if (!shore.length) return null;
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(shore, 3));
  geometry.computeVertexNormals();
  return geometry;
}

export function bindRiverBankWash(
  engine: GameEngine,
  parent: Object3D,
  water: ShaderMaterial,
  body: WaterInfo,
  grid: Vector2,
  finish: BankFinish = "wash",
) {
  const sand = finish === "sand";
  const swamp = finish === "swamp";
  const footprint = new Vector4(
    body.minY - WATER_REPEAT / 2,
    body.minX - WATER_REPEAT / 2,
    body.sizeY,
    body.sizeX,
  );
  const interpolateBankWave = { value: false };
  const u = water.uniforms;
  const material = new ShaderMaterial({
    defines: swamp
      ? { WATER_SWAMP_MUD: 1, WATER_SHORE_DEBRIS: 1 }
      : sand
        ? { WATER_DAMP_SAND: 1 }
        : { WATER_SHORE_DEBRIS: 1, WATER_SHORE_FOAM: 1 },
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    toneMapped: false,
    lights: true,
    fog: true,
    uniforms: {
      ...UniformsUtils.merge([UniformsLib.lights, UniformsLib.fog]),
      ...cloudShadowUniforms,
      uTime: u.uTime,
      uWaveMagnitude: u.uWaveMagnitude,
      uOpacity: u.uOpacity,
      uRiverLevel: u.uRiverLevel,
      uBankHeights: u.uBankHeights,
      uTerrainSpan: u.uTerrainSpan,
      uShoreDebris: u.uShoreDebris,
      uShoreFoam: u.uShoreFoam,
      uBaseTexture: u.uBaseTexture,
      uSkyCube: u.uSkyCube,
      uSkyTint: u.uSkyTint,
      uSkyKind: u.uSkyKind,
      waterSkyStrength: u.waterSkyStrength,
      waterSunColor: u.waterSunColor,
      waterSunShare: u.waterSunShare,
      uWaterBounds: { value: footprint },
      uWaterGrid: { value: grid },
      uInterpolateBankWave: interpolateBankWave,
    },
    vertexShader: /* glsl */ `
      #include <fog_pars_vertex>
      varying vec3 vBankPoint;
      ${bankWaveGlsl}
      #ifndef WATER_SWAMP_MUD
        uniform bool uInterpolateBankWave;
        varying vec2 vBankWave;
      #endif
      ${waterShadowVertexPars}
      void main() {
        vec3 transformed = position;
        vBankPoint = position;
        #ifndef WATER_SWAMP_MUD
        vBankWave = uInterpolateBankWave
          ? bankWave(position.xz, mod(position.xz-uWaterBounds.xy,${WATER_REPEAT}.0)) : vec2(0.0);
        #endif
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        projectWaterShadow(position, -mvPosition.z, normal);
        #include <fog_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <fog_pars_fragment>
      ${waterShadowFragmentPars}
      varying vec3 vBankPoint;
      ${bankWaveGlsl}
      #ifndef WATER_SWAMP_MUD
        uniform bool uInterpolateBankWave;
        varying vec2 vBankWave;
      #endif
      uniform float uOpacity, waterSkyStrength;
      uniform sampler2D uBaseTexture;
      uniform samplerCube uSkyCube;
      uniform vec3 uSkyTint;
      uniform int uSkyKind;
      uniform vec3 waterSunColor;
      #ifndef USE_FOG
        uniform vec3 atmosphereSunDirection;
      #endif
      ${glslColorSpace}
      ${bankHeightGlsl}
      ${bankProfileGlsl}
      ${shoreWashGlsl}
      #ifdef WATER_DAMP_SAND
        ${sandContactGlsl}
      #endif
      #ifdef WATER_SWAMP_MUD
        ${swampMudGlsl}
      #endif

      // With the native 1 rad/s wave, phase since the falling crossing is
      // elapsed time in seconds. This also works when playback jumps or pauses.
      float bankWetness(vec2 wave, float amplitude, float bedAboveMean) {
        if (amplitude < 0.001 || bedAboveMean >= amplitude) return 0.0;
        float phase = acos(clamp(wave.x/amplitude, -1.0, 1.0));
        if (wave.y > 0.0) phase = 6.2831853 - phase;
        float crossing = acos(clamp(bedAboveMean/amplitude, -1.0, 1.0));
        float wetted = smoothstep(0.0, min(0.045, 0.35*amplitude), amplitude-bedAboveMean);
        return wetted * (1.0 - smoothstep(0.0, 3.5, phase-crossing));
      }

      vec3 bankFilmColor(vec3 n, vec3 eye, float sunVisibility) {
        vec3 r = reflect(-eye, n);
        vec3 sky = uSkyKind == 1 ? uSkyTint : vec3(0.0);
        if (uSkyKind == 2) sky = textureLod(uSkyCube, vec3(r.z,r.y,-r.x), 5.0).rgb;
        float grazing = pow(1.0-clamp(dot(n,eye),0.0,1.0), 3.0);
        float glint = pow(max(0.0,dot(r,atmosphereSunDirection)), 20.0)
                    * max(0.0,dot(n,atmosphereSunDirection));
        return torqueLinearToSRGB(sky * waterSkyStrength) * (0.04 + 0.40*grazing)
               * smoothstep(-0.05,0.25,r.y) + torqueLinearToSRGB(waterSunColor * sunVisibility) * (0.57*glint);
      }

      void main() {
        vec3 dx = dFdx(vBankPoint), dy = dFdy(vBankPoint);
        vec2 p = vBankPoint.xz;
        vec2 local = mod(p-uWaterBounds.xy, ${WATER_REPEAT}.0);
        float dist = distance(cameraPosition,vBankPoint);
        if (dist >= ${SHORE_WASH_RANGE}.0 || any(greaterThanEqual(local,uWaterBounds.zw))) discard;
        float bedAboveMean = vBankPoint.y-uRiverLevel;
        #ifndef WATER_SWAMP_MUD
        vec2 wave = uInterpolateBankWave ? vBankWave : bankWave(p,local);
        float amplitude = length(wave);
        float gap = wave.x-bedAboveMean;
        #ifndef WATER_DAMP_SAND
          if (gap >= 0.0 || bedAboveMean > amplitude+${SHORE_FOAM_RISE}) discard;
        #endif
        #endif
        vec3 normal = cross(dx,dy);
        vec2 gradient = -normal.xz * sign(normal.y) / max(abs(normal.y),1e-12);
        vec3 profile = vec3(gradient, vBankPoint.y);
        if (uTerrainSpan > 0.0) profile = bankProfile(p,vBankPoint.y);
        gradient = profile.xy;
        #ifdef WATER_SWAMP_MUD
        vec3 mud = swampMud(p, max(length(dx.xz),length(dy.xz)));
        // Shade the relief at its own scale on the original terrain plane.
        vec3 raisedNormal = cross(dx+vec3(0,dFdx(mud.z),0), dy+vec3(0,dFdy(mud.z),0));
        vec3 n = normalize(raisedNormal) * sign(raisedNormal.y);
        float grade = clamp(length(gradient), 0.12, 1.5);
        float pocket = shorePatch(p*0.83+vec2(7.4,2.8));
        float over = -bedAboveMean-mud.z;
        float bank = swampDeposit(p,bedAboveMean,grade,mud);
        float alpha = 0.96 * uOpacity * bank *
                      (1.0-smoothstep(52.0,${SHORE_WASH_RANGE}.0,dist));
        if (alpha < 0.002) discard;
        float sunVisibility = waterSunVisibility();
        float grit = smoothstep(0.20,0.78,mud.y);
        vec3 earth = mix(vec3(0.135,0.091,0.055), vec3(0.41,0.315,0.205),
                         0.68*grit + 0.32*mud.x);
        // Grit embedded in the clay catches light on one shoulder. Let its
        // sub-pixel highlights resolve to the underlying fine-soil colour.
        vec2 grains = p*49.0 + vec2(2.1,-1.7)*mud.y;
        vec2 grainKey = floor(grains);
        vec2 gritCenter = 0.25 + 0.5*vec2(shoreHash(grainKey),shoreHash(grainKey+27.0));
        vec2 g = fract(grains)-gritCenter;
        float chip = (1.0-smoothstep(0.03,0.13,dot(g,g))) * smoothstep(0.38,0.82,gritCenter.x+0.32*mud.y);
        chip *= 1.0-smoothstep(0.18,0.78,49.0*max(length(dx.xz),length(dy.xz)));
        earth += chip * (0.056 - 0.22*g.y) * vec3(1.0,0.88,0.71);
        float moss = smoothstep(0.43,0.73,0.55*pocket + 0.45*mud.y) * smoothstep(-0.14,0.18,over);
        earth = mix(earth, mix(vec3(0.115,0.14,0.055),vec3(0.255,0.27,0.115),grit), 0.85*moss);
        vec3 light = ambientLightColor*RECIPROCAL_PI +
                     waterSunColor*sunVisibility*max(0.0,dot(n,atmosphereSunDirection));
        vec3 color = torqueSRGBToLinear(earth) * light;
        vec3 eye = isOrthographic ? vec3(viewMatrix[0][2],viewMatrix[1][2],viewMatrix[2][2])
                                  : normalize(cameraPosition-vBankPoint);
        float slick = (1.0-mud.x*0.79) * (1.0-smoothstep(0.06,0.38,abs(over)));
        color += torqueSRGBToLinear(bankFilmColor(n,eye,sunVisibility)) * slick * 0.60;
        if (textureSize(uShoreDebris,0).x > 1) {
          vec3 wrack = debrisAtDensity(textureGrad(uShoreDebris,p*0.68,dx.xz*0.68,dy.xz*0.68),
                                       0.34+0.54*pocket);
          vec4 bits = debrisPigment(wrack);
          color = mix(color,bits.rgb*light*0.75,bits.a);
        }
        #elif defined(WATER_DAMP_SAND)
        float damp = sandContact(p, -gap, profile.z-uRiverLevel-wave.x, gradient).x;
        float range = 1.0 - smoothstep(56.0,${SHORE_WASH_RANGE}.0,dist);
        damp *= range * (1.0-smoothstep(1.0,${SAND_WET_DEPTH},gap));
        // Absorption darkens the underlying grains. Only the film right at
        // the strand catches sky light, strongest when sighting along it.
        float alpha = damp * uOpacity * 0.73;
        if (alpha < 0.002) discard;
        float sunVisibility = waterSunVisibility();
        vec3 eye = isOrthographic ? vec3(viewMatrix[0][2],viewMatrix[1][2],viewMatrix[2][2])
                                  : normalize(cameraPosition-vBankPoint);
        vec3 n = normalize(vec3(-gradient.x,1.0,-gradient.y));
        float sheen = smoothstep(-0.10, -0.008,gap) * (1.0-smoothstep(0.0,0.17,gap));
        vec3 color = torqueSRGBToLinear(bankFilmColor(n,eye,sunVisibility) * (0.07+0.58*sheen));
        #else
        float sunVisibility = waterSunVisibility();
        vec4 marks = shoreMarks(p, gap, gradient, wave, dist,
                                shorePatch(p*0.32), shorePatch(p*2.3), dx.xz,dy.xz,sunVisibility);
        float wet = bankWetness(wave, amplitude, bedAboveMean) * smoothstep(0.0,0.025,-gap)
                  * (1.0-smoothstep(48.0,${SHORE_WASH_RANGE}.0,dist));
        // Composite the clear film behind the froth. The terrain's colour and grain
        // show through; wet soil darkens except where the sky or sun catches it.
        float filmAlpha = 0.24*wet*(1.0-marks.a);
        float alpha = marks.a + filmAlpha;
        if (alpha*uOpacity < 0.001) discard;
        vec3 color = marks.rgb;
        if (filmAlpha > 0.001) {
          vec3 eye = isOrthographic ? vec3(viewMatrix[0][2],viewMatrix[1][2],viewMatrix[2][2])
                                    : normalize(cameraPosition-vBankPoint);
          vec3 n = normalize(vec3(-gradient.x,1.0,-gradient.y));
          color = mix(color,torqueSRGBToLinear(bankFilmColor(n,eye,sunVisibility)),filmAlpha/alpha);
        }
        alpha *= uOpacity;
        #endif
        gl_FragColor = vec4(color, alpha);
        #include <colorspace_fragment>
        #include <fog_fragment>
      }
    `,
  });
  injectCustomFog(material, globalFogUniforms);
  trackWeatherMaterial(material);
  const mesh = new Mesh(new BufferGeometry(), material);
  mesh.receiveShadow = true;
  mesh.name = swamp
    ? "Swamp bank mud"
    : sand
      ? "Wet sand at waterline"
      : "Riverbank foam and debris";
  // The river's refraction capture should include the saturated bed. Floating
  // foam, on the other hand, composites after the water.
  mesh.renderOrder = finish === "wash" ? -1 : -3;
  mesh.visible = false;
  parent.add(mesh);
  let lastTerrain = collisionState().terrain,
    lastX = NaN,
    lastZ = NaN;
  let plants: ReturnType<typeof createSwampBankPlants> | undefined;
  let plantsEnabled = false;
  const stopPlants = swamp
    ? reaction(
        settingsStore,
        (s) => isModernRendering(s) && s.terrainGrass,
        (enabled) => {
          if (!enabled) return;
          plantsEnabled = true;
          return () => {
            plantsEnabled = false;
            plants?.dispose();
            plants = undefined;
          };
        },
      )
    : undefined;
  const eye = new Vector3();
  const stop = engine.scheduler.add(FramePriority.WaterVisibility, () => {
    engine.cameras.active.getWorldPosition(eye);
    const terrain = collisionState().terrain;
    if (
      !terrain ||
      Math.abs(eye.y - body.surfaceZ) >
        SHORE_WASH_RANGE + Math.abs(body.waveMagnitude)
    ) {
      mesh.visible = false;
      return;
    }
    const cx = (Math.floor(eye.x / SECTOR) + 0.5) * SECTOR;
    const cz = (Math.floor(eye.z / SECTOR) + 0.5) * SECTOR;
    if (cx !== lastX || cz !== lastZ || terrain !== lastTerrain) {
      // Within one native water square the displaced surface and its velocity
      // are affine (one linear term per axis). Terrain faces can interpolate
      // both exactly if every water grid line is also a terrain grid line.
      const sq = terrain.squareSize;
      interpolateBankWave.value =
        Number.isInteger(grid.x / sq) &&
        Number.isInteger(grid.y / sq) &&
        Number.isInteger(footprint.x / sq) &&
        Number.isInteger(footprint.y / sq) &&
        Number.isInteger(WATER_REPEAT / grid.x) &&
        Number.isInteger(WATER_REPEAT / grid.y);
      lastX = cx;
      lastZ = cz;
      lastTerrain = terrain;
      const geometry = bankWashGeometry(body, cx, cz, finish);
      mesh.geometry.dispose();
      mesh.geometry = geometry ?? new BufferGeometry();
    }
    mesh.visible = !!mesh.geometry.getAttribute("position");
    if (mesh.visible && plantsEnabled) {
      plants ??= createSwampBankPlants(engine, mesh, true, material);
      plants.update(mesh.geometry, body, cx, cz, eye);
    }
  });
  return () => {
    stop();
    stopPlants?.();
    mesh.removeFromParent();
    mesh.geometry.dispose();
    material.dispose();
  };
}
