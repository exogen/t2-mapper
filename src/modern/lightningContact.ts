import {
  BufferGeometry,
  Color,
  DataTexture,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  InstancedBufferGeometry,
  LinearFilter,
  LinearMipmapLinearFilter,
  MathUtils,
  Mesh,
  RedFormat,
  RepeatWrapping,
  type ShaderMaterial,
  type Texture,
  Sphere,
  Vector2,
  Vector3,
} from "three";
import { loadBitmapTextureInstance } from "../assets/bitmapTextures";
import { createFoggedEffectMaterial } from "../fogShader";
import { optionalTextureUrl } from "../loaders";
import type { GameEngine } from "../engine/gameEngine";
import { torqueVecToThree } from "../scene/coordinates";
import { createEffectLight } from "../engine/effectLights";
import { terrainTrianglesInBox } from "../collision/terrainCollision";
import { timelineRandom } from "../stream/timelineRandom";
import {
  lightningDrawColor,
  LIGHTNING_SCORCH_LIFETIME,
  MODERN_STRIKE_LIFETIME,
} from "../weather/lightning";
import type {
  LightningConfig,
  LightningStrike,
  WeatherPoint,
} from "../weather/types";

import {
  LIGHTNING_SMOKE_LIFETIME,
  type ContactSurface,
} from "./lightningTiming";

const WHITE = new Color(1, 1, 1);
// Linear data. R is the width and coverage of open fissures; GB are the
// tangent-plane normal components of their raised charcoal lips.
const charLayersAsset = "textures/special/lightning-char.webp";
export function lightningContactScale(strikeWidth: number) {
  return MathUtils.clamp(Math.sqrt(strikeWidth / 2.5), 0.58, 1.75);
}
// The instanced quads draw ejecta, advecting smoke and the contact bloom.
// The optical bloom composites over smoke near the attachment. One buffer serves
// every strike. Animation is an absolute-time function, including after seeks.
const SPARKS = 24,
  PUFFS = 7;
const vertexShader = `
uniform float age, heat, afterglow, size, seed, viewport;
uniform int firstInstance;
uniform vec3 starts, surfaceNormal;
uniform vec3 impactFlash;
varying vec2 p;
varying vec3 emission;
varying float kind, opacity, phase, clearance;
float hash(float x) { return fract(sin(mod(x*37.17+seed, 739.0))*4375.21); }
void main() {
  int particle = (firstInstance + gl_InstanceID + 1) % ${1 + SPARKS + PUFFS};
  float id = float(particle);
  float r = hash(id+1.), s = hash(id+36.), q = hash(id+69.);
  vec3 center = vec3(0.);
  vec2 extent, axis = vec2(1.,0.);
  p = position.xy;
  phase = q*18.+age*.65;
  kind = 0.; opacity = 1.; emission = vec3(0.);
  if (particle == 0) {
    // A compact white core and a larger amber envelope share the same centre.
    center = size*(.17*vec3(0.,1.,0.) + .27*surfaceNormal);
    extent = size * vec2(7.,4.6) * (.57+.43*sqrt(min(heat+afterglow,1.5)));
    float pulse = max(impactFlash.r, max(impactFlash.g, impactFlash.b));
    float spread = 1. + 1.6*sqrt(pulse);
    extent *= spread;
    emission = vec3(heat,afterglow,spread);
    opacity = step(.0001,heat+afterglow);
  } else if (particle <= ${SPARKS}) {
    kind = 1.;
    int stroke = (particle-1)%3;
    float t = age-starts[stroke]-.035*q;
    float life = .24+.53*s;
    opacity = step(0., t) * (1.-smoothstep(.38*life,life,t));
    t = max(0.,t);
    float angle = 6.283185*r;
    vec3 velocity = vec3(cos(angle)*(2.+7.*q), 3.6+8.*s, sin(angle)*(2.+7.*q));
    center = size * (velocity*t - vec3(0.,7.8*t*t,0.));
    vec2 tangent = (mat3(viewMatrix)*(velocity-vec3(0.,15.6*t,0.))).xy;
    axis = normalize(tangent + vec2(.0001,0.));
    extent = size*vec2(.045+.017*length(tangent), .025+.045*q);
    emission = mix(vec3(1.,.24,.025),vec3(1.,.82,.44),max(0.,1.-t/life)) * opacity;
  } else {
    kind = 2.;
    float t = age-(.26+(id-${SPARKS + 1}.)*.19 + .14*r);
    float life = 1.6 + 1.75*s;
    opacity = .21*smoothstep(0.,.3,t)*(1.-smoothstep(.32*life,life,t));
    t = max(t,0.);
    center = size * vec3((r-.45)*.8 + t*(.30+.16*s), .22+t*(1.2+.65*q),
      (q-.5)*.8 + .22*sin(1.2*t+6.*s)*t);
    extent = vec2(.39+.62*t)*size*vec2(.86,1.);
  }
  vec4 eye = modelViewMatrix*vec4(center,1.);
  // Draw the near face of the incandescent gas. A disc through its centre
  // intersects the receiver in a hard straight line when viewed from above.
  if(kind==0.) eye.xyz -= normalize(eye.xyz + vec3(0.,0.,-.0001))*min(.85*size,.1*length(eye.xyz));
  if (kind == 1.) {
    float pixel = 2.*max(0.,-eye.z)/(viewport*projectionMatrix[1][1]);
    float width = max(extent.y,.56*pixel);
    emission *= extent.y/width;
    extent = vec2(max(extent.x,width),width);
  }
  eye.xy += axis*p.x*extent.x + vec2(-axis.y,axis.x)*p.y*extent.y;
  // Fade the airborne emission into the receiver before depth testing clips
  // it. The scorch shader supplies the soft pool on the other side of the seam.
  clearance = 1.;
  if (kind==0. && dot(surfaceNormal,surfaceNormal)>.5)
    clearance = dot(eye.xyz-modelViewMatrix[3].xyz,mat3(viewMatrix)*surfaceNormal)/size;
  setEffectFog(eye);
  gl_Position = opacity <= .0001 ? vec4(2.,2.,2.,1.) : projectionMatrix*eye;
}`;

const noiseShader = `
float hash2(vec2 v) {
  vec3 a = fract(v.xyx*vec3(.1031,.11369,.13787));
  a += dot(a,a.yzx+19.19);
  return fract((a.x+a.y)*a.z);
}
float noise2(vec2 v) {
  vec2 i=floor(v), f=fract(v); f=f*f*(3.-2.*f);
  return mix(mix(hash2(i),hash2(i+vec2(1,0)),f.x),
             mix(hash2(i+vec2(0,1)),hash2(i+1.),f.x),f.y);
}`;
const fragmentShader = `
uniform vec3 burnTint, impactFlash;
varying vec2 p;
varying vec3 emission;
varying float kind, opacity, phase, clearance;
${noiseShader}
void main() {
  float r2 = dot(p,p);
  if(r2>=1.) discard;
  float edge = 1.-smoothstep(.55,1.,r2);
  // Emission uses additive RGB and zero coverage; smoke uses premultiplied alpha.
  if (kind < .5) {
    // The return stroke lights a wider volume of air around the hot attachment.
    // Keep the warm core in world units as the outer halo expands and contracts.
    float hotR2 = r2 * emission.z * emission.z;
    vec3 fringe = mix(vec3(1.,.32,.075), burnTint, mix(.18,.68,smoothstep(0.,.30,hotR2)));
    vec3 amber = vec3(1.,.38,.065);
    vec3 white = vec3(1.,.98,.93);
    // Wide coloured bloom, a warm inner sheath and a compact white-hot core.
    float halo = exp(-3.7*hotR2), inner = exp(-17.*hotR2), core = exp(-142.*hotR2);
    vec3 hot = .70*fringe*halo + 1.6*amber*inner + 2.8*white*core;
    vec3 cooling = .84*fringe*halo + 1.38*amber*inner + 1.9*white*core;
    float aboveSurface = smoothstep(0.,1.,clearance);
    vec3 glow = (hot*emission.x + cooling*emission.y)*(1.-smoothstep(.55,1.,hotR2));
    glow += .66 * impactFlash * exp(-3.7*r2) * edge;
    gl_FragColor=vec4(glow*aboveSurface,0.);
  } else if(kind < 1.5) {
    gl_FragColor=vec4(emission*(1.65*exp(-3.1*r2))*edge,0.);
  } else {
    vec2 uv = p * 2.7 + vec2(phase,-phase*.6);
    float billow = .67*noise2(uv)+.33*noise2(uv*2.24);
    float density = opacity*smoothstep(.04,.7,1.-r2+(billow-.63)*.95);
    density *= .38+.62*billow;
    vec3 smoke = mix(vec3(.40,.38,.35), vec3(.20,.177,.158), billow);
    gl_FragColor=vec4(smoke*density,density);
  }
  #include <fog_fragment>
}`;

// Bake a few single-channel masks once. Mipmaps keep the narrowing forks
// stable at a distance. Each strike rotates and scales its footprint.
function scorchMask(variant: number) {
  const n = 192,
    mid = n / 2;
  const pixels = new Uint8Array(n * n);
  const random = timelineRandom(variant, 7041);
  function dab(x: number, y: number, r: number) {
    for (
      let j = Math.max(0, Math.floor(y - r));
      j <= Math.min(n - 1, y + r);
      j++
    )
      for (
        let i = Math.max(0, Math.floor(x - r));
        i <= Math.min(n - 1, x + r);
        i++
      ) {
        const d = Math.hypot(i - x, j - y) / r;
        if (d >= 1) continue;
        const idx = j * n + i;
        pixels[idx] = Math.max(
          pixels[idx],
          Math.round(255 * (1 - MathUtils.smoothstep(d, 0.32, 1))),
        );
      }
  }
  function branch(
    x: number,
    y: number,
    angle: number,
    length: number,
    width: number,
    depth: number,
  ) {
    const steps = Math.ceil(length / 1.3),
      fork = Math.floor(steps * (0.3 + 0.3 * random()));
    let turn = 0;
    for (let i = 0; i < steps; i++) {
      const t = i / steps;
      turn = 0.66 * turn + (random() - 0.5) * 0.37;
      angle += turn;
      x += 1.3 * Math.cos(angle);
      y += 1.3 * Math.sin(angle);
      dab(x, y, 0.65 + width * (1 - t) * (0.78 + 0.38 * random()));
      if (depth && i === fork)
        branch(
          x,
          y,
          angle + (random() < 0.5 ? -1 : 1) * (0.42 + 0.48 * random()),
          length * (0.28 + 0.22 * random()),
          width * 0.53,
          depth - 1,
        );
    }
  }
  const arms = 6 + Math.floor(3 * random());
  dab(mid, mid, 8);
  for (let i = 0; i < arms; i++)
    branch(
      mid,
      mid,
      ((i + 0.65 * random()) * 2 * Math.PI) / arms,
      43 + 41 * random(),
      1.8 + 2.5 * random(),
      2,
    );
  const texture = new DataTexture(pixels, n, n, RedFormat);
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

function scorchGeometry(point: WeatherPoint, radius: number) {
  const [x, y, z] = point;
  const positions: number[] = [];
  terrainTrianglesInBox(
    x - radius,
    y - radius,
    x + radius,
    y + radius,
    positions,
    undefined,
    undefined,
    "rendered",
  );
  if (!positions.length) return;
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] -= y;
    positions[i + 1] -= z;
    positions[i + 2] -= x;
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  return geometry;
}

export class LightningContactResources {
  readonly particles = new InstancedBufferGeometry();
  readonly plume = createFoggedEffectMaterial({
    uniforms: {
      age: { value: 0 },
      starts: { value: new Vector3() },
      surfaceNormal: { value: new Vector3() },
      heat: { value: 0 },
      afterglow: { value: 0 },
      burnTint: { value: new Color() },
      impactFlash: { value: new Color() },
      size: { value: 1 },
      seed: { value: 0 },
      firstInstance: { value: 0 },
      viewport: { value: 1 },
    },
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    premultipliedAlpha: true,
  });
  readonly scorch = createFoggedEffectMaterial({
    uniforms: {
      mask: { value: null },
      uvRotationScale: { value: new Vector2() },
      charLayers: { value: null },
      hasCharLayers: { value: false },
      storedHeat: { value: 0 },
      fade: { value: 1 },
      elapsed: { value: 0 },
      heat: { value: 0 },
      afterglow: { value: 0 },
      burnTint: { value: new Color() },
    },
    vertexShader: `uniform vec2 uvRotationScale;
      varying vec2 vUv;
      void main() {
        vec2 p = position.xz;
        vUv = 0.5 + 0.5 * vec2(dot(p, uvRotationScale), dot(vec2(p.y, -p.x), uvRotationScale));
        vec4 eye = modelViewMatrix * vec4(position, 1.);
        setEffectFog(eye);
        gl_Position = projectionMatrix * eye;
      }`,
    fragmentShader: `uniform sampler2D mask, charLayers;
      uniform bool hasCharLayers;
      uniform vec3 burnTint;
      uniform float fade,heat,afterglow,storedHeat,elapsed;
      varying vec2 vUv;
      ${noiseShader}
      vec4 scorchColor(){
        vec2 p=vUv-.5;
        if(dot(p,p)>.25) discard;
        float grain=noise2(vUv*153.);
        float ash=texture2D(mask,vUv+(vec2(grain,noise2(vUv*112.))-.5)*.005).r;
        float radius=length(p);
        float arrival=.21*radius;
        ash *= smoothstep(arrival,arrival+.025,elapsed);
        // Heat breaks the crust first at the attachment, then along the roots.
        // The broad mark stays in terrain UVs; the close detail has its own scale.
        float edgeNoise = noise2(vUv*42.);
        float rim = radius + .036*(edgeNoise-.5) - .025*ash;
        float crust = (1.-smoothstep(.041,.104,rim)) * smoothstep(.29*rim,.29*rim+.13,elapsed);
        vec2 detailUv=p*3.65+.5;
        vec2 dx=dFdx(detailUv), dy=dFdy(detailUv);
        if (crust<=0. && ash==0. && heat+afterglow<.0001) discard;
        vec3 layer = crust>0. && hasCharLayers
          ? textureGrad(charLayers,detailUv,dx,dy).rgb : vec3(0.,.5,.5);
        vec2 towardCore = -p/max(radius,.003);
        float bevel = dot(2.*layer.gb-1.,towardCore);
        float fissure = layer.r*crust;
        float coverage = max(ash*(.75+.25*grain),crust*(.66+.24*grain))*fade;
        vec3 pigment = mix(vec3(.21,.115,.052),vec3(.057,.045,.038),ash);
        vec3 flake = vec3(.102,.086,.069) * (.58+.65*grain+.55*bevel);
        pigment = mix(pigment,flake*(1.-.68*layer.r),crust);
        if (elapsed>=1. && heat+afterglow+storedHeat==0.) {
          return vec4(pigment*coverage,coverage);
        }

        float ember=ash*(.24+.76*grain)*exp(-5.*max(0.,elapsed-arrival)-5.*radius)
          *(1.-smoothstep(.75,1.,elapsed));
        float rootHeat=.43*afterglow*ash*(.55+.45*grain)*exp(-8.*radius);
        vec3 fringe=mix(vec3(1.,.34,.08),burnTint,mix(.22,.62,smoothstep(.025,.11,radius)));
        vec3 cinders=mix(vec3(1.,.38,.09),burnTint,.36)*(ember+rootHeat);

        // The plates mask the hot soil below. The cuts open irregularly and
        // lose yellow first as they cool to a few red-orange embers.
        float warmth = (heat+afterglow)*exp(-10.*radius) + storedHeat*(.38+.62*edgeNoise);
        float opening = smoothstep(.025,.28,elapsed-.40*max(0.,rim));
        // A few seams near the centre hold embers. Elsewhere the broken
        // surface is mostly charcoal, with intermittent heat along the roots.
        float fuel = mix(.19,1.,smoothstep(.28,.72,edgeNoise+.20*(grain-.5)));
        float feed = max(ash*.76,exp(-445.*dot(p,p)));
        float molten = fissure*opening*warmth*fuel*(.18+.82*feed);
        vec3 inside = mix(vec3(1.,.18,.025),vec3(1.,.58,.12),smoothstep(.18,1.1,warmth));
        vec3 embers = inside * molten * (1.15+.72*layer.r);
        float r2=dot(p,p);
        vec3 glow=.60*fringe*exp(-150.*r2)+vec3(1.,.44,.09)*1.18*exp(-475.*r2)
          +vec3(1.,.97,.91)*1.55*exp(-2300.*r2);
        embers+=vec3(.32,.093,.019)*max(0.,bevel)*crust*warmth*fuel*feed;
        float exposed = mix(.62+.38*ash,.23+.77*layer.r,crust);
        return vec4(pigment*coverage+glow*(heat+afterglow)*exposed+cinders+embers,coverage);
      }
      void main() {
        gl_FragColor = scorchColor();
        #include <fog_fragment>
      }`,
    side: DoubleSide,
    forceSinglePass: true,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    transparent: true,
    depthWrite: false,
    premultipliedAlpha: true,
  });
  private readonly masks = new Map<number, DataTexture>();
  private readonly charLayers: Texture;
  constructor(engine: GameEngine) {
    this.charLayers = loadBitmapTextureInstance(
      () => {
        const url = optionalTextureUrl(charLayersAsset);
        return url ? [url] : [];
      },
      undefined,
      undefined,
      engine.sceneAssets,
    );
    this.charLayers.wrapS = this.charLayers.wrapT = RepeatWrapping;
    this.scorch.uniforms.charLayers.value = this.charLayers;
    this.particles.setAttribute(
      "position",
      new Float32BufferAttribute([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0], 3),
    );
    this.particles.setIndex([0, 1, 2, 2, 1, 3]);
    this.particles.instanceCount = 1 + SPARKS + PUFFS;
    this.particles.boundingSphere = new Sphere(new Vector3(), 32);
  }
  mask(variant: number) {
    let texture = this.masks.get(variant);
    if (!texture) {
      texture = scorchMask(variant);
      this.masks.set(variant, texture);
    }
    return texture;
  }
  dispose() {
    this.charLayers.dispose();
    this.particles.dispose();
    this.plume.dispose();
    this.scorch.dispose();
    for (const mask of this.masks.values()) mask.dispose();
  }
}

export class LightningContact {
  readonly group = new Group();
  private readonly plume: Mesh;
  private readonly surface: ContactSurface;
  private readonly starts: Vector3;
  private readonly mark?: Mesh<BufferGeometry, ShaderMaterial>;
  private light?: ReturnType<typeof createEffectLight>;
  private readonly size: number;
  private readonly lightColor = new Color();
  private readonly flashTint = new Color();
  private readonly lightOffset: Vector3;
  private pulse = 0;
  private age = 0;
  private heat = 0;
  private storedHeat = 0;
  private afterglow = 0;
  private readonly burnTint = new Color();
  private lastConfig?: LightningConfig;
  private flashStrength = 0;
  private viewport = 1;
  constructor(
    resources: LightningContactResources,
    event: LightningStrike,
    point: WeatherPoint,
    surface: ContactSurface,
    starts: Vector3,
    normal?: WeatherPoint,
  ) {
    this.surface = surface;
    this.starts = starts;
    this.group.name = "Lightning contact";
    this.group.position.set(point[1], point[2], point[0]);
    const random = timelineRandom(event.id, event.time, ...point, 972);
    const size = (this.size = lightningContactScale(event.config.strikeWidth));
    const surfaceNormal = new Vector3();
    if (normal) torqueVecToThree(normal, surfaceNormal).normalize();
    this.lightOffset = surfaceNormal.lengthSq()
      ? surfaceNormal.clone()
      : new Vector3(0, 1, 0);
    this.lightOffset.multiplyScalar(2 * size);
    const seed = random() * 700;
    this.plume = new Mesh(resources.particles, resources.plume);
    this.plume.name = "Lightning contact plume";
    this.plume.renderOrder = 51;
    this.plume.onBeforeRender = () => {
      const u = resources.plume.uniforms;
      u.age.value = this.age;
      u.heat.value = this.heat;
      u.afterglow.value = this.afterglow;
      u.burnTint.value.copy(this.burnTint);
      u.impactFlash.value.copy(this.flashTint).multiplyScalar(this.pulse);
      u.starts.value.copy(starts);
      u.surfaceNormal.value.copy(surfaceNormal);
      u.seed.value = seed;
      u.size.value = size;
      // The shared draw is ordered sparks, smoke, flare. Select a contiguous
      // range for this contact while preserving particle IDs and their seeds.
      const smokeOnly = this.age > MODERN_STRIKE_LIFETIME;
      const first =
        surface === "water" ? SPARKS + PUFFS : smokeOnly ? SPARKS : 0;
      u.firstInstance.value = first;
      resources.particles.instanceCount = smokeOnly
        ? PUFFS
        : 1 + SPARKS + PUFFS - first;
      u.viewport.value = this.viewport;
      resources.plume.uniformsNeedUpdate = true;
    };
    this.group.add(this.plume);
    if (surface === "terrain") {
      const radius = 1.65 * (7 + 3 * random()) * size;
      const angle = random() * 2 * Math.PI;
      const geometry = scorchGeometry(point, radius);
      if (geometry) {
        const uvRotationScale = new Vector2(
          Math.cos(angle) / radius,
          Math.sin(angle) / radius,
        );
        const mask = resources.mask(Math.floor(4 * random()));
        const mark = new Mesh(geometry, resources.scorch);
        mark.name = "Lightning terrain scorch";
        mark.renderOrder = 1;
        mark.onBeforeRender = () => {
          const u = resources.scorch.uniforms;
          u.mask.value = mask;
          u.uvRotationScale.value.copy(uvRotationScale);
          u.hasCharLayers.value = !!u.charLayers.value?.image;
          u.storedHeat.value = this.storedHeat;
          u.fade.value =
            1 - MathUtils.smoothstep(this.age, 0.7, LIGHTNING_SCORCH_LIFETIME);
          u.elapsed.value = this.age - this.starts.x;
          u.heat.value = this.heat;
          u.afterglow.value = this.afterglow;
          u.burnTint.value.copy(this.burnTint);
          resources.scorch.uniformsNeedUpdate = true;
        };
        this.mark = mark;
        this.group.add(mark);
      }
    }
  }
  update(
    age: number,
    config: LightningConfig,
    energy: number,
    afterglow: number,
    viewport: number,
  ) {
    if (config !== this.lastConfig) {
      this.lastConfig = config;
      const primary = lightningDrawColor(config.color);
      this.flashStrength = Math.max(primary[0], primary[1], primary[2]);
      this.flashTint.fromArray(primary);
      if (this.flashStrength > 0)
        this.flashTint.multiplyScalar(1 / this.flashStrength).lerp(WHITE, 0.3);
      this.burnTint.fromArray(lightningDrawColor(config.fadeColor));
      let peak = Math.max(this.burnTint.r, this.burnTint.g, this.burnTint.b);
      if (peak === 0) {
        this.burnTint.fromArray(primary);
        peak = this.flashStrength;
      }
      if (peak > 0) this.burnTint.multiplyScalar(1 / peak);
      this.lightColor.setRGB(1, 0.67, 0.35).lerp(this.burnTint, 0.35);
    }
    const first = this.starts.x;
    this.age = age;
    this.viewport = Math.max(1, viewport);
    this.group.visible = age >= first;
    // Anchor the slow decay to event age so a seek into the cooled scar
    // reconstructs the same heat without rebuilding the three stroke times.
    this.storedHeat = 0;
    if (this.mark && age < 4.2) {
      const t = Math.max(0, age - first);
      this.storedHeat =
        this.flashStrength *
        MathUtils.smoothstep(t, 0, 0.1) *
        2 ** (-age / 0.93) *
        (1 - MathUtils.smoothstep(age, 2.8, 4.2));
    }
    this.afterglow = afterglow;
    const residual =
      age < 1
        ? 0.38 *
          Math.exp(-5 * Math.max(0, age - first)) *
          (1 - MathUtils.smoothstep(age, 0.64, 1))
        : 0;
    this.heat = (1.25 * energy + residual) * this.flashStrength;
    this.pulse = Math.min(1, energy) * this.flashStrength;
    const lightPower = this.pulse + residual * this.flashStrength + afterglow;
    if (this.group.visible && lightPower >= 0.001) {
      const radius = (8 + 24 * Math.sqrt(this.pulse)) * this.size;
      this.light ??= createEffectLight(this.group, {
        radius,
        color: this.lightColor,
        offset: this.lightOffset,
        fogged: true,
      });
      this.light.light.radius = radius;
      this.light.light.color
        .copy(this.lightColor)
        .lerp(this.flashTint, this.pulse / lightPower);
      this.light.light.intensity = Math.min(1, lightPower);
    } else if (this.light) {
      this.light.dispose();
      this.light = undefined;
    }
    this.plume.visible =
      age < (this.surface === "water" ? 1 : LIGHTNING_SMOKE_LIFETIME);
  }
  dispose() {
    this.light?.dispose();
    this.mark?.geometry.dispose();
    this.group.removeFromParent();
  }
}
