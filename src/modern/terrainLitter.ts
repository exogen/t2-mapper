import {
  BufferGeometry,
  Float32BufferAttribute,
  IcosahedronGeometry,
  Vector3,
} from "three";

import { retainGpuResource } from "../engine/sharedGpuResources";
import type { GameEngine } from "../engine/gameEngine";
import { timelineRandom } from "../stream/timelineRandom";
import { insertAfterChunk, type ShaderSource } from "../shaderUtils";

export type LitterKind = "stones" | "broadleaf" | "twigs" | "roots" | "mud";

export function createLitterMesh() {
  return {
    positions: [] as number[],
    colors: [] as number[],
    indices: [] as number[],
    coords: [] as number[],
    pivots: [] as number[],
  };
}

export type LitterMeshData = ReturnType<typeof createLitterMesh>;

export function finishLitterGeometry({
  positions,
  colors,
  indices,
  coords,
  pivots,
}: LitterMeshData) {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.setAttribute("litterCoord", new Float32BufferAttribute(coords, 3));
  if (pivots.length)
    geometry.setAttribute("pieceCenter", new Float32BufferAttribute(pivots, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

// Perimeter of a rounded blade with two basal lobes and a small notch at
// the petiole. Coordinates run from the attachment to the tip, then across.
const leafRim = [
  [0.08, 0],
  [-0.1, -0.35],
  [-0.11, -0.63],
  [0.02, -0.87],
  [0.24, -1],
  [0.52, -0.98],
  [0.77, -0.76],
  [0.93, -0.46],
  [1, -0.12],
  [0.96, 0.3],
  [0.83, 0.64],
  [0.59, 0.91],
  [0.27, 1],
  [0.06, 0.89],
  [-0.09, 0.65],
  [-0.07, 0.37],
];

function broadleafPatch(mesh: LitterMeshData, shoreline: boolean) {
  const rim = shoreline ? leafRim.filter((_, i) => i % 2 === 0) : leafRim;
  const random = timelineRandom(613);
  // Neighboring crowns overlap along a creeping mat. Rotate each crown as
  // one piece in the shader so the stalks still meet at their growing point.
  for (let crown = 0; crown < 7; crown++) {
    const turn = crown * 2.4 + 0.45 * random();
    const spread = 0.065 * Math.sqrt(crown);
    const x = spread * Math.cos(turn),
      z = spread * Math.sin(turn);
    const leaves = 3 + (crown % 3);
    for (let leaf = 0; leaf < leaves; leaf++) {
      const angle = turn + ((leaf + 0.35 * random()) * 2 * Math.PI) / leaves;
      const dx = Math.cos(angle),
        dz = Math.sin(angle);
      const stalk = 0.016 + 0.031 * random();
      const height = 0.018 + 0.04 * random();
      const length = 0.038 + 0.03 * random(),
        width = length * (0.41 + 0.22 * random());
      const lift = (random() - 0.44) * 0.045,
        roll = (random() - 0.5) * 0.024;
      const pigment = 0.82 + 0.35 * random();
      const vertex = (
        along: number,
        across: number,
        y: number,
        t: number,
        side: number,
        value: number,
        rim: number,
      ) => {
        mesh.positions.push(
          x + dx * along - dz * across,
          y,
          z + dz * along + dx * across,
        );
        mesh.coords.push(t, side, rim);
        mesh.pivots.push(x, z);
        mesh.colors.push(
          value * pigment,
          value,
          value * (0.89 + 0.12 * pigment),
        );
      };
      const hub = mesh.positions.length / 3;
      vertex(
        stalk + 0.38 * length,
        0,
        height + 0.38 * lift - 0.008,
        0.38,
        0,
        0.98,
        0,
      );
      for (const [t, side] of rim) {
        const cup = width * (0.4 * side * side + 0.16 * t * t - 0.12 * t);
        vertex(
          stalk + t * length,
          side * width,
          height + t * lift + cup + side * roll,
          t,
          side,
          0.73 + 0.31 * t + 0.17 * side * side,
          1,
        );
      }
      for (let i = 0; i < rim.length; i++)
        mesh.indices.push(hub, hub + 1 + ((i + 1) % rim.length), hub + 1 + i);
      // A slender stalk runs from the soil into the underside of each blade.
      const base = mesh.positions.length / 3;
      vertex(0, -0.002, -0.006, 0, -1, 0.48, 0);
      vertex(0, 0.002, -0.006, 0, 1, 0.48, 0);
      mesh.indices.push(base, base + 1, hub + 1);
    }
  }
}

type Section = [x: number, y: number, z: number, radius: number];

/** Sweep bark along each branch. Duplicate the cut end for a pale, sharp break. */
export function appendBranch(
  mesh: LitterMeshData,
  path: Section[],
  sides: number,
  broken: boolean,
) {
  const first = mesh.positions.length / 3;
  const along = new Vector3(),
    across = new Vector3(),
    up = new Vector3();
  let arc = 0;
  for (let i = 0; i < path.length; i++) {
    const [x, y, z, r] = path[i],
      prev = path[Math.max(0, i - 1)],
      next = path[Math.min(path.length - 1, i + 1)];
    arc += Math.hypot(x - prev[0], y - prev[1], z - prev[2]);
    along
      .set(next[0] - prev[0], next[1] - prev[1], next[2] - prev[2])
      .normalize();
    across.set(-along.z, 0, along.x).normalize();
    up.crossVectors(across, along);
    for (let j = 0; j < sides; j++) {
      const a = (2 * Math.PI * j) / sides;
      mesh.coords.push(arc, Math.sin(a), Math.cos(a));
      const irregular = r * (1 + 0.15 * Math.sin(3 * a + i * 0.37));
      const u = Math.sin(a) * irregular,
        v = Math.cos(a) * irregular;
      mesh.positions.push(
        x + across.x * u + up.x * v,
        y + up.y * v,
        z + across.z * u + up.z * v,
      );
      const aboveSoil = Math.min(1, Math.max(0, (y + up.y * v) / 0.065));
      const bark =
        (0.77 + 0.23 * aboveSoil) *
        (0.83 + 0.15 * Math.cos(a) + 0.1 * Math.sin(2 * a + i));
      mesh.colors.push(bark * 1.08, bark, bark * 0.87);
      if (i) {
        const p = first + (i - 1) * sides + j,
          q = first + (i - 1) * sides + ((j + 1) % sides);
        mesh.indices.push(p, q, p + sides, q, q + sides, p + sides);
      }
    }
  }
  if (broken) {
    // Give the exposed end its own vertices for a sharp cut and pale sapwood.
    const cap = mesh.positions.length / 3;
    for (let i = 0; i < sides; i++) {
      const p = (first + i) * 3;
      mesh.positions.push(
        mesh.positions[p],
        mesh.positions[p + 1],
        mesh.positions[p + 2],
      );
      mesh.coords.push(-1, 0, 0);
      mesh.colors.push(1.94, 1.42, 0.93);
    }
    for (let i = 1; i < sides - 1; i++)
      mesh.indices.push(cap, cap + i + 1, cap + i);
  }
}

function pebbles(mesh: LitterMeshData) {
  const worn = new IcosahedronGeometry(1, 1);
  const chipped = new IcosahedronGeometry(1, 0);
  const roundedNormals: number[] = [];
  const rounded = new Vector3();
  // One embedded stone with three chips of different shapes and sizes.
  for (const [x, z, length, height, width, turn] of [
    [0, 0, 0.145, 0.085, 0.11, 0.3],
    [-0.18, 0.055, 0.064, 0.036, 0.048, 2.1],
    [0.11, 0.19, 0.036, 0.023, 0.052, 0.9],
    [0.19, -0.045, 0.043, 0.029, 0.036, 1.6],
  ]) {
    const vertices = (length > 0.05 ? worn : chipped).attributes.position;
    for (let i = 0; i < vertices.count; i++) {
      const px = vertices.getX(i),
        py = vertices.getY(i),
        pz = vertices.getZ(i);
      mesh.coords.push(px, py, pz);
      mesh.pivots.push(x, z);
      const uneven = 1 + 0.2 * Math.sin(4 * px + 6 * pz + turn);
      const u = (px + 0.12 * py) * length * uneven,
        v = pz * width * uneven;
      mesh.indices.push(mesh.positions.length / 3);
      mesh.positions.push(
        x + Math.cos(turn) * u - Math.sin(turn) * v,
        height * (py * uneven - 0.22),
        z + Math.sin(turn) * u + Math.cos(turn) * v,
      );
      rounded
        .set(
          (Math.cos(turn) * px) / length - (Math.sin(turn) * pz) / width,
          py / height,
          (Math.sin(turn) * px) / length + (Math.cos(turn) * pz) / width,
        )
        .normalize();
      roundedNormals.push(rounded.x, rounded.y, rounded.z);
      const value = 0.94 + 0.2 * py + 0.1 * Math.sin(turn * 4);
      mesh.colors.push(value * 1.02, value, value * 0.95);
    }
  }
  worn.dispose();
  chipped.dispose();
  const geometry = finishLitterGeometry(mesh);
  const face = geometry.attributes.normal;
  // Round the shoulders but retain a little of the chipped face normal.
  for (let i = 0; i < face.count; i++) {
    rounded.fromArray(roundedNormals, 3 * i).multiplyScalar(0.65);
    rounded.x += 0.35 * face.getX(i);
    rounded.y += 0.35 * face.getY(i);
    rounded.z += 0.35 * face.getZ(i);
    rounded.normalize();
    face.setXYZ(i, rounded.x, rounded.y, rounded.z);
  }
  return geometry;
}

/** Broken ridges of earth, with smoother stones bedded into their flanks.
 * Only the exposed caps need triangles. Their skirts end below the ground. */
function mudAndGravel(mesh: LitterMeshData, shoreline: boolean) {
  const random = timelineRandom(1249);
  for (let i = 0; i < 21; i++) {
    const stone = i >= 6;
    const turn = 2 * Math.PI * random();
    const spread = i === 0 ? 0 : Math.sqrt(random()) * (stone ? 0.37 : 0.24);
    const x = spread * Math.cos(turn),
      z = spread * Math.sin(turn) * 0.8;
    const length =
      i === 0
        ? 0.138
        : stone
          ? 0.012 + 0.042 * random()
          : 0.053 + 0.066 * random();
    const width = length * (0.43 + 0.42 * random());
    const height = width * (stone ? 0.54 : 0.32 + 0.23 * random());
    const samples = stone ? 8 : 12;
    const stride = shoreline ? 2 : 1,
      sides = samples / stride;
    // Reuse each rim's outline across rings. Deep notches and offset crowns
    // make clods fracture in lumps, while the washed stones have rounder toes.
    const rim = Array.from({ length: samples }, () =>
      stone ? 0.88 + 0.18 * random() : 0.52 + 0.64 * random(),
    );
    const crest = Array.from({ length: samples }, () =>
      stone ? 0.94 + 0.1 * random() : 0.66 + 0.56 * random(),
    );
    const pigment = stone ? 1.25 + 0.95 * random() : 0.89 + 0.32 * random();
    const vertex = (u: number, y: number, v: number) => {
      mesh.positions.push(x + u, y, z + v);
      mesh.pivots.push(x, z);
      mesh.coords.push(u, stone ? 1 : 0, v);
      const face = Math.max(0, y / height);
      const value = (0.74 + 0.36 * face) * pigment;
      // A thin brown coating near grade gives way to mineral on exposed crowns.
      mesh.colors.push(
        value * (stone ? 1.14 : 1.1),
        value * (stone ? 1.0 : 0.86),
        value * (stone ? 0.85 + 0.35 * face : 0.68),
      );
    };
    const start = mesh.positions.length / 3;
    vertex(-0.16 * length, height, 0.04 * width);
    const profile = stone
      ? [
          [0.58, 0.79],
          [1, -0.4],
        ]
      : [
          [0.38, 0.92],
          [0.77, 0.69],
          [1, -0.4],
        ];
    for (const [radius, elevation] of profile) {
      for (let j = 0; j < sides; j++) {
        const angle = (j * 2 * Math.PI) / sides;
        vertex(
          length *
            (radius * rim[j * stride] * Math.cos(angle) - 0.16 * (1 - radius)),
          height * elevation * crest[j * stride],
          width * radius * rim[j * stride] * Math.sin(angle),
        );
      }
    }
    for (let j = 0; j < sides; j++) {
      const a = start + 1 + j,
        b = start + 1 + ((j + 1) % sides);
      mesh.indices.push(start, b, a);
      for (let ring = 0; ring < profile.length - 1; ring++) {
        const u = a + ring * sides,
          v = b + ring * sides;
        mesh.indices.push(u, v, u + sides, v, v + sides, u + sides);
      }
    }
  }
}

const pebbleClusters = new WeakMap<
  Pick<GameEngine, "invalidate">,
  BufferGeometry
>();

/** Terrain litter and rock ledges use the same immutable cluster shape. */
export function acquirePebbleGeometry(engine: Pick<GameEngine, "invalidate">) {
  let geometry = pebbleClusters.get(engine);
  if (!geometry) {
    geometry = groundLitterGeometry("stones");
    pebbleClusters.set(engine, geometry);
  }
  return { geometry, release: retainGpuResource(geometry) };
}

export function groundLitterGeometry(kind: LitterKind, shoreline = false) {
  const mesh = createLitterMesh();
  switch (kind) {
    case "stones":
      return pebbles(mesh);
    case "mud":
      mudAndGravel(mesh, shoreline);
      break;
    case "broadleaf":
      broadleafPatch(mesh, shoreline);
      break;
    case "twigs":
      appendBranch(
        mesh,
        [
          [-0.29, 0.025, 0.02, 0.021],
          [-0.13, 0.022, -0.012, 0.018],
          [0.02, 0.037, 0, 0.015],
          [0.16, 0.044, 0.05, 0.01],
          [0.32, 0.028, 0.086, 0.004],
        ],
        6,
        true,
      );
      appendBranch(
        mesh,
        [
          [-0.042, 0.032, -0.006, 0.011],
          [0.021, 0.052, -0.084, 0.009],
          [0.13, 0.058, -0.14, 0.003],
        ],
        5,
        false,
      );
      break;
    case "roots":
      appendBranch(
        mesh,
        [
          [-0.64, -0.1, 0.03, 0.074],
          [-0.45, 0.003, 0.068, 0.072],
          [-0.29, 0.044, 0.035, 0.062],
          [-0.09, 0.054, -0.039, 0.051],
          [0.14, 0.032, -0.025, 0.043],
          [0.32, 0.007, 0.048, 0.032],
          [0.55, -0.065, 0.092, 0.019],
        ],
        7,
        false,
      );
      appendBranch(
        mesh,
        [
          [-0.25, 0.032, 0.019, 0.04],
          [-0.1, 0.028, 0.12, 0.031],
          [0.026, 0.015, 0.16, 0.021],
          [0.18, -0.026, 0.22, 0.011],
        ],
        6,
        false,
      );
      appendBranch(
        mesh,
        [
          [0.08, 0.025, -0.028, 0.029],
          [0.2, 0.014, -0.105, 0.021],
          [0.32, -0.025, -0.185, 0.01],
        ],
        5,
        false,
      );
      break;
  }
  return finishLitterGeometry(mesh);
}

export const glslLitterNoise = `
    float litterHash(vec2 p) {
      vec3 q = fract(p.xyx * vec3(0.1031,0.11369,0.13787));
      q += dot(q,q.yzx+19.19);
      return fract((q.x+q.y)*q.z);
    }
    float litterNoise(vec2 p) {
      vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
      return mix(mix(litterHash(i),litterHash(i+vec2(1.,0.)),f.x),
                 mix(litterHash(i+vec2(0.,1.)),litterHash(i+vec2(1.)),f.x),f.y);
    }`;

/** Coordinates follow the curved branch and leaf surfaces, so their markings
 * turn with them. Fade narrow features before they become smaller than a pixel. */
export function shadeGroundLitter(
  shader: ShaderSource,
  kind: LitterKind,
  modern: boolean,
) {
  const hasPivots = kind === "stones" || kind === "broadleaf" || kind === "mud";
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    `
    attribute vec3 litterCoord;
    ${hasPivots ? "attribute vec2 pieceCenter;" : ""}
    varying vec3 vLitterCoord;
    varying float vLitterSeed;`,
  );
  // beginnormal_vertex precedes the instanced normal transform, and variables
  // declared here stay in scope for the matching position transform below.
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "beginnormal_vertex",
    `
    vLitterCoord = litterCoord;
    vLitterSeed = fract(dot(${kind === "broadleaf" ? "fract(instanceMatrix[3].xz*0.37)" : "instanceMatrix[0].xz"}, vec2(12.613, 27.479)) ${hasPivots ? "+ dot(pieceCenter, vec2(19.71,43.53))" : ""});
    ${
      hasPivots
        ? `
      float pieceAngle = vLitterSeed * 6.283185;
      mat2 pieceTurn = mat2(cos(pieceAngle),sin(pieceAngle),-sin(pieceAngle),cos(pieceAngle));
      objectNormal.xz = pieceTurn * objectNormal.xz;
    `
        : `
      float woodBend = (vLitterSeed - 0.5) * 1.25;
      objectNormal.x -= objectNormal.z * (2.0 * position.x * woodBend);
    `
    }`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "begin_vertex",
    hasPivots
      ? `
    float pieceSize = 0.64 + 0.58 * fract(9.13*vLitterSeed);
    transformed.xz = pieceTurn * ((position.xz-pieceCenter)*pieceSize) + pieceCenter*${kind === "broadleaf" ? "(0.90+0.20*vLitterSeed)" : "(0.64+1.10*vLitterSeed)"};
    transformed.y *= pieceSize;
  `
      : `
    transformed.z += woodBend*position.x*position.x;
  `,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `
    varying vec3 vLitterCoord;
    varying float vLitterSeed;
    ${glslLitterNoise}`,
  );
  let finish: string;
  if (kind === "broadleaf") {
    finish = `
      float t=vLitterCoord.x, side=abs(vLitterCoord.y);
      float detail=1.0-smoothstep(0.05,0.32,fwidth(t)+fwidth(side));
      // Palmate veins fan out from the petiole into the rounded lobes.
      float rib=1.0-smoothstep(0.015,0.085,side);
      float fan=abs(side-(0.10+0.94*t-0.48*t*t));
      float veins=max(rib,0.68*(1.0-smoothstep(0.012,0.075,fan)));
      veins*=smoothstep(-0.04,0.18,t)*(1.0-smoothstep(0.50,0.91,t));
      float tissue=litterNoise(vLitterCoord.xy*vec2(6.,3.)+vLitterSeed*27.0);
      float margin=smoothstep(0.76,1.0,vLitterCoord.z);
      diffuseColor.rgb *= 1.0+detail*(0.25*(tissue-0.5)+0.35*veins+0.13*margin);
    `;
  } else if (kind === "mud") {
    finish = `
      vec2 soilUv = vLitterCoord.xz + vec2(0.37,0.81)*vLitterSeed;
      float stone = vLitterCoord.y;
      float coarse = litterNoise(soilUv*37.);
      vec2 grainUv = soilUv*117.;
      vec2 cell = floor(grainUv);
      vec2 center = vec2(litterHash(cell),litterHash(cell+17.));
      vec2 delta = fract(grainUv)-mix(vec2(0.32),vec2(0.68),center);
      delta.x = 1.22*delta.x + (center.y-0.5)*0.48*delta.y;
      float crumb = max(0.,1.-dot(delta,delta)/(0.030+0.056*center.x));
      float footprint = length(fwidth(grainUv));
      float resolved = 1.-smoothstep(0.18,0.95,footprint);
      float grit = (litterNoise(soilUv*260.)-0.5)*(1.-smoothstep(0.1,0.48,footprint));
      float earthValue = dot(diffuseColor.rgb,vec3(0.2126,0.7152,0.0722));
      diffuseColor.rgb = mix(diffuseColor.rgb,earthValue*vec3(1.18,1.02,0.79),0.22+0.56*stone);
      diffuseColor.rgb *= 0.72+0.48*coarse+0.62*grit;
      diffuseColor.rgb += (diffuseColor.rgb+vec3(0.012,0.009,0.005))*crumb*resolved*(0.60-0.39*stone);
    `;
    if (modern) {
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "roughnessmap_fragment",
        `
        // A damp binder between grains, with chalkier, rougher mineral crowns.
        roughnessFactor = mix(0.48+0.28*coarse,0.65+0.15*coarse,stone) + 0.17*crumb*resolved + 0.09*grit;
      `,
      );
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "normal_fragment_begin",
        `
        // The screen-space gradient of a millimetre-scale crumb heightfield.
        vec3 mudDx=dFdx(-vViewPosition), mudDy=dFdy(-vViewPosition);
        vec3 mudU=cross(mudDy,normal), mudV=cross(normal,mudDx);
        float mudDet=dot(mudDx,mudU);
        float mudHeight=mix(0.0070,0.0011,stone)*coarse;
        vec2 mudGradient=vec2(dFdx(mudHeight),dFdy(mudHeight))*(1.-smoothstep(0.7,2.8,footprint));
        mudGradient+=mix(0.0016,0.0003,stone)*resolved*vec2(dFdx(crumb),dFdy(crumb));
        normal=normalize(max(abs(mudDet),1.e-10)*normal
          -sign(mudDet)*(mudGradient.x*mudU+mudGradient.y*mudV));
      `,
      );
    }
  } else if (kind === "stones") {
    finish = `
      vec2 p=(vLitterCoord.xz+vec2(0.3,0.6)*vLitterCoord.y)*3.0 + vLitterSeed*21.;
      float mineral=litterNoise(p), grit=litterNoise(p*9.);
      float fine=1.0-smoothstep(0.06,0.20,length(fwidth(p)));
      diffuseColor.rgb *= 0.76+0.52*mineral+fine*(0.28*grit-0.14);
    `;
  } else {
    finish = `
      if(vLitterCoord.x>=0.0){
        float s=vLitterCoord.x;
        vec2 ring=vLitterCoord.yz;
        float warp=litterNoise(vec2(s*5.0+vLitterSeed*23.,ring.x*2.0+ring.y*3.0));
        float phase=atan(ring.x,ring.y)*${kind === "roots" ? "11.0" : "7.0"} + 4.8*warp + 1.3*sin(s*9.0+ring.y);
        float fracture=litterNoise(vec2(15.0*s+vLitterSeed,ring.y*3.0+ring.x*6.0));
        float grooves=smoothstep(0.38,0.93,cos(phase+2.0*fracture)) * smoothstep(0.16,0.72,fracture);
        float fine=1.0-smoothstep(0.07,0.32,length(fwidth(ring)));
        float grain=litterNoise(vec2(s*33.+vLitterSeed*13.,(ring.x+ring.y)*12.));
        diffuseColor.rgb *= (0.77+0.54*warp) * (1.0+fine*(0.10-0.47*grooves+0.42*(grain-0.5)));
      }`;
  }
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "color_fragment",
    finish,
  );
}
