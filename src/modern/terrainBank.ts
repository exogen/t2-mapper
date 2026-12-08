import { BufferGeometry, Float32BufferAttribute, Vector3 } from "three";
import { insertAfterChunk, type ShaderSource } from "../shaderUtils";
import { timelineRandom } from "../stream/timelineRandom";
import {
  appendBranch,
  createLitterMesh,
  finishLitterGeometry,
  glslLitterNoise,
  type LitterMeshData,
} from "./terrainLitter";

export const bankDetailReach = 18;

// Local +X is downhill, +Z follows the contour, and +Y is out of the bank.
function earthClod(
  mesh: LitterMeshData,
  x: number,
  z: number,
  length: number,
  width: number,
  height: number,
  random: () => number,
) {
  const start = mesh.positions.length / 3;
  const rim = Array.from({ length: 8 }, () => 0.56 + 0.58 * random());
  const pigment = 0.84 + 0.32 * random();
  for (const [radius, lift, offset] of [
    [0.32, 1, -0.04],
    [0.85, 0.66, 0.1],
    [1, -0.55, 0],
  ]) {
    for (let i = 0; i < rim.length; i++) {
      const a = (i * 2 * Math.PI) / rim.length;
      const u = x + (Math.cos(a) * radius * rim[i] + offset) * length;
      const v = z + Math.sin(a) * radius * rim[i] * width;
      const y =
        height * (lift * (0.48 + 0.72 * random()) - 0.24 + 0.16 * Math.sin(a));
      mesh.positions.push(u, y, v);
      mesh.coords.push(u, y, v);
      const tone = pigment * (0.77 + 0.3 * lift + 0.11 * random());
      mesh.colors.push(tone * 1.13, tone, tone * 0.81);
    }
  }
  for (let j = 0; j < rim.length; j++) {
    const a = start + j,
      b = start + ((j + 1) % rim.length);
    if (j > 0 && j < rim.length - 1) mesh.indices.push(start, b, a);
    for (let n = 0; n < 2; n++) {
      const p = a + n * rim.length,
        q = b + n * rim.length;
      mesh.indices.push(
        p,
        q,
        p + rim.length,
        q,
        q + rim.length,
        p + rim.length,
      );
    }
  }
}

function mulchChip(mesh: LitterMeshData, random: () => number) {
  const x = random() * 1.03 - 0.38,
    z = (random() - 0.5) * 1.03;
  const angle = (random() - 0.5) * 2.8;
  const dx = Math.cos(angle),
    dz = Math.sin(angle);
  const length = 0.027 + 0.12 * random(),
    width = length * (0.035 + 0.106 * random() ** 1.4);
  const tone = 0.71 + 0.95 * random();
  const first = mesh.positions.length / 3;
  // Split wood with one raised ridge, splintered ends, and a pale broken edge.
  for (const [t, side, lift, light] of [
    [0, 0.1, 0, 0.7],
    [0.32, -1, 0.16, 0.88],
    [0.62, 0, 0.75, 1.23],
    [1, -0.4, 0.22, 1.1],
    [0.72, 1, 0.04, 0.82],
  ]) {
    mesh.positions.push(
      x + dx * t * length - dz * side * width,
      0.002 + (lift - 0.17) * width,
      z + dz * t * length + dx * side * width,
    );
    mesh.coords.push(t, side, lift);
    mesh.colors.push(tone * light * 1.16, tone * light, tone * light * 0.81);
  }
  mesh.indices.push(
    first,
    first + 2,
    first + 1,
    first,
    first + 4,
    first + 2,
    first + 2,
    first + 3,
    first + 1,
    first + 2,
    first + 4,
    first + 3,
  );
}

function drapedBlade(
  mesh: LitterMeshData,
  x: number,
  z: number,
  random: () => number,
) {
  const first = mesh.positions.length / 3;
  const angle = (random() - 0.5) * 3.75;
  const dx = Math.cos(angle),
    dz = Math.sin(angle);
  const short = random() < 0.18;
  const length = short ? 0.13 + 0.17 * random() : 0.35 + 0.41 * random();
  const rise = short ? 0.11 + 0.08 * random() : 0.059 + 0.079 * random();
  const width = 0.006 + 0.008 * random(),
    end = 0.009 + 0.026 * random();
  const curl = (random() - 0.5) * 0.16;
  const straw = random() ** 3;
  const sections = short ? [0, 0.25, 0.56, 1] : [0, 0.16, 0.37, 0.62, 0.82, 1];
  const centerline = sections.map((t) => {
    // The crown fans out, then the free end turns into the fall line. Longer
    // blades crest early and spend the last half of their length close to soil.
    const along = length * t * (0.48 + 0.52 * t);
    const trail = (short ? 0.22 : 0.71) * t;
    const u = x + along * (dx * (1 - trail) + trail);
    const v = z + along * dz * (1 - trail) + curl * t * Math.sin(3.8 * t);
    const y = -0.008 * (1 - t) + 8.2 * rise * t * (1 - t) ** 3.2 + end * t;
    return new Vector3(u, y, v);
  });
  for (const [i, t] of sections.entries()) {
    const { x: u, y, z: v } = centerline[i];
    // The blade turns across its initial heading as it trails downhill.
    // Orient each ribbon section across the local tangent to keep its width.
    const before = centerline[Math.max(0, i - 1)];
    const after = centerline[Math.min(i + 1, sections.length - 1)];
    const tx = after.x - before.x,
      tz = after.z - before.z;
    const span = Math.hypot(tx, tz);
    for (const side of t === 1 ? [0] : [-1, 1]) {
      const w = side * width * (1 - t ** 1.15);
      mesh.positions.push(u - (tz / span) * w, y, v + (tx / span) * w);
      mesh.coords.push(t, side, 0);
      const light = (0.65 + 0.9 * t) * (1 + side * 0.075);
      mesh.colors.push(
        light * (0.84 + 0.55 * straw),
        light * (1.08 + 0.1 * straw),
        light * (0.83 - 0.14 * straw),
      );
    }
  }
  let a = first;
  for (let i = 2; i < sections.length; i++, a += 2)
    mesh.indices.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
  mesh.indices.push(a, a + 1, a + 2);
}

export function terrainBankGeometry() {
  const mesh = createLitterMesh(),
    parts: number[] = [];
  const random = timelineRandom(2927);
  const baseIndices: number[] = [],
    fineIndices: number[] = [];
  let taggedIndices = 0;
  // Each connected piece shares one rank across all its vertices, including
  // forks. This lets the shader expose whole pieces as the local pigment varies.
  const tag = (kind: number, rank: number, fine: boolean) => {
    const first = parts.length;
    // Chips and woody runs start at the embedded end. The two vertices
    // across the blade base straddle its attachment point.
    const x =
      kind === 3
        ? (mesh.positions[first] + mesh.positions[first + 3]) / 2
        : mesh.positions[first];
    const z =
      kind === 3
        ? (mesh.positions[first + 2] + mesh.positions[first + 5]) / 2
        : mesh.positions[first + 2];
    while (parts.length < mesh.positions.length) {
      parts.push(kind, rank, Number(fine));
      mesh.pivots.push(x, z);
    }
    const indices = fine ? fineIndices : baseIndices;
    while (taggedIndices < mesh.indices.length)
      indices.push(mesh.indices[taggedIndices++]);
  };
  earthClod(mesh, -0.055, 0, 0.17, 0.24, 0.071, random);
  tag(0, 0.13, false);
  earthClod(mesh, 0.035, -0.185, 0.1, 0.13, 0.058, random);
  tag(0, 0.48, true);
  earthClod(mesh, 0.21, 0.11, 0.095, 0.075, 0.049, random);
  tag(0, 0.79, true);
  // Each woody run emerges, divides, then re-enters the soil. Some follow
  // the face diagonally and others cross under the lip of turf.
  for (let i = 0; i < 4; i++) {
    const x = -0.21 + 0.31 * random(),
      z = (random() - 0.5) * 0.53;
    const fan = i % 2 ? -0.34 - 0.18 * random() : 0.14 + 0.23 * random();
    const len = 0.34 + random() * 0.41,
      r = 0.009 + random() * 0.015;
    const k = x + len * 0.51,
      elbow = z + fan * 0.39;
    appendBranch(
      mesh,
      [
        [x, -0.027, z, r * 1.4],
        [x + 0.11, 0.015, z + fan * 0.11, r],
        [k, 0.012, elbow, r * 0.72],
        [x + len * 0.72, -0.002, z + fan * 0.8, r * 0.48],
        [x + len, 0.004, z + fan, r * 0.2],
        [x + len + 0.08, -0.022, z + fan * 0.96, r * 0.09],
      ],
      4,
      false,
    );
    appendBranch(
      mesh,
      [
        [k, 0.012, elbow, r * 0.67],
        [k + 0.08, 0.005, elbow - fan * 0.16, r * 0.4],
        [k + 0.17, -0.012, elbow - fan * 0.35, r * 0.13],
      ],
      3,
      false,
    );
    tag(1, random(), i % 2 !== 0);
  }
  for (let i = 0; i < 27; i++) {
    mulchChip(mesh, random);
    tag(2, random(), i % 4 !== 0);
  }
  for (let crown = 0; crown < 7; crown++) {
    const x = -0.062 + (random() - 0.5) * 0.24,
      z = (crown / 6 - 0.5) * 0.52;
    for (let n = 0; n < 5; n++) {
      drapedBlade(
        mesh,
        x + (random() - 0.5) * 0.062,
        z + (random() - 0.5) * 0.055,
        random,
      );
      tag(3, random(), n % 3 !== 0);
    }
  }
  const geometry = finishLitterGeometry(mesh);
  geometry.setAttribute("bankPart", new Float32BufferAttribute(parts, 3));
  // A folded leaf receives sky across its curved canopy. Roll each edge
  // slightly while keeping the crest lit when it bends back toward the bank.
  const normals = geometry.getAttribute("normal"),
    n = new Vector3();
  for (let i = 0; i < normals.count; i++) {
    if (parts[3 * i] !== 3) continue;
    n.fromBufferAttribute(normals, i);
    n.set(
      0.4 * n.x,
      0.76 + 0.24 * n.y,
      0.4 * n.z + 0.17 * mesh.coords[i * 3 + 1],
    ).normalize();
    normals.setXYZ(i, n.x, n.y, n.z);
  }
  // Distant clumps retain the same sod lip, branching roots and trailing tips.
  // The close-up pieces use the same vertex and instance buffers in a second draw.
  const fine = new BufferGeometry();
  for (const [name, attr] of Object.entries(geometry.attributes))
    fine.setAttribute(name, attr);
  geometry.setIndex(baseIndices);
  fine.setIndex(fineIndices);
  return { base: geometry, fine };
}

export function shadeTerrainBank(shader: ShaderSource, modern: boolean) {
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    `
    attribute vec4 bankGround;
    attribute vec3 bankPart;
    attribute vec3 litterCoord;
    attribute vec2 pieceCenter;
    varying vec3 vBankCoord;
    varying float vBankPart;
  `,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `
    varying vec3 vBankCoord;
    varying float vBankPart;
    ${glslLitterNoise}`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "uv_vertex",
    `
    vec2 bankRoot = instanceMatrix[3].xz;
    float seed = fract(dot(fract(bankRoot * vec2(.231,.163)), vec2(17.7,23.1)));
    float rank = fract(bankPart.y + seed);
    float cover = clamp(bankGround.a + .24*(seed-.5), 0., 1.);
    float keep = bankPart.x == 3. ? cover :
      (bankPart.x == 2. ? 1.-.82*cover : (bankPart.x == 1. ? .80-.53*cover : .70-.19*cover));
    // Every vertex of a suppressed piece clips at the same point.
    if (rank >= keep) { gl_Position = vec4(2.,2.,2.,1.); return; }
    float bend = (seed-.5)*1.30;
    float clodHeight = bankPart.x < .5 ? .43+.90*rank : 1.;
  `,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "beginnormal_vertex",
    `objectNormal.x -= objectNormal.z*bend*(2.*position.x+.12);
    objectNormal.y /= clodHeight;`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "color_vertex",
    `
    vBankPart = bankPart.x;
    vBankCoord = litterCoord;
    if (bankPart.x == 0.) vBankCoord.xz += fract(instanceMatrix[3].xz * .31);
    vec3 ground = bankGround.rgb;
    float value = dot(ground,vec3(.2126,.7152,.0722));
    vec3 pigment = mix(ground,value*vec3(1.12,.90,.73),.47);
    pigment = mix(pigment,ground*vec3(.94,1.08,.93),bankGround.a*smoothstep(-.015,.036,position.y));
    if (bankPart.x == 1.) pigment = mix(ground,value*vec3(1.05,.82,.66),.84);
    if (bankPart.x == 2.) pigment = mix(ground,value*vec3(1.21,1.06,.87),.82);
    if (bankPart.x == 3.) {
      vec3 foliage = mix(vec3(.81,1.56,.91),vec3(1.29,1.42,.78),.63*seed+.37*rank);
      pigment = mix(ground,value*foliage,.60) + vec3(.005,.009,.004);
    }
    vColor.rgb *= pigment;
  `,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "begin_vertex",
    `
    if (bankPart.x == 3. && litterCoord.x != 0.) {
      float lever = litterCoord.x * litterCoord.x;
      vec3 rootWorld = (modelMatrix * instanceMatrix[3]).xyz;
      if (foliageWind.z > 0.0)
        transformed.xz += localGrassWind() * (0.047 * lever * foliageGust(rootWorld.xz));
      if (foliageRainIntensity > 0.0) {
        float hit = foliageImpact(rootWorld.xz + 19.7 * pieceCenter, 0.25, rootWorld);
        transformed.y -= 0.026 * lever * hit;
      }
    }
    transformed.y *= clodHeight;
    transformed.z += bend * position.x * (position.x+.12);
    vec3 anchor = vec3(pieceCenter.x,-.07,pieceCenter.y + bend*pieceCenter.x*(pieceCenter.x+.12));
    transformed = mix(anchor,transformed,fade);
  `,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "color_fragment",
    `
    // Dry wood fibres, earth grains and fine longitudinal striations disappear
    // smoothly when their spacing is smaller than the pixel footprint.
    if (vBankPart < 0.5) {
      vec2 earthUv = vBankCoord.xz + vBankCoord.y*vec2(.46,.73);
      vec2 sandUv = earthUv*186.;
      float grains = (litterNoise(sandUv)-.5)*(1.-smoothstep(.18,.87,length(fwidth(sandUv))));
      float crust = litterNoise(earthUv*32.);
      diffuseColor.rgb *= .57+.86*crust+.80*grains;
    } else {
      float grainPhase = vBankPart < 1.5 ? 11.*atan(vBankCoord.y,vBankCoord.z)+8.*vBankCoord.x : 13.*vBankCoord.y+2.*vBankCoord.x;
      float resolved = 1.-smoothstep(.7,3.1,fwidth(grainPhase));
      diffuseColor.rgb *= 1.+(vBankPart<2.5 ? .12 : .035)*resolved*sin(grainPhase);
    }
  `,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "normal_fragment_begin",
    "if (vBankPart > 2.5) normal *= faceDirection;",
  );
  if (modern)
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "roughnessmap_fragment",
      "roughnessFactor = vBankPart > 2.5 ? 0.82 : 0.96;",
    );
}
