import {
  Color,
  DoubleSide,
  FrontSide,
  Matrix4,
  MeshStandardMaterial,
  Ray,
  Vector3,
  type BufferGeometry,
} from "three";
import { terrainHeightAt, terrainHoleAt } from "../collision/terrainCollision";
import { waterLevelAt } from "../collision/waterLevel";
import { getGeometryBVH } from "../collision/worldCollision";
import { injectRainWetness } from "./rainSurfaceShader";
import { defaultShapeLightUniforms } from "../shapeLighting";
import { insertAfterChunk } from "../shaderUtils";
import { timelineRandom } from "../stream/timelineRandom";
import type { GameEngine } from "../engine/gameEngine";
import { trackWeatherMaterial } from "../engine/weatherShaders";
import { bindOutdoorSky } from "./outdoorSky";
import { injectStaticLighting } from "./staticLighting";
import type { DTSMeshData } from "../dts/dtsTypes";
import { trunkCleft, trunkClimbers } from "./treeBark";
import { addWoodTube, buffers, geometry } from "./treeGeometry";
import { buildIvyGeometry, injectIvyGeometry, type IvyLeaf } from "./treeIvy";

const tau = Math.PI * 2;
const upright = new Vector3(0, 1, 0);
const mature = new Color(0x49633a),
  young = new Color(0x79894b);
const ivy = new Color(0x365834);
const weed = new Color(0x657a43),
  straw = new Color(0x9d905c);
export function understoryMaterials(engine: GameEngine, forIvy: boolean) {
  const cache = engine.sceneAssets.cache<
    boolean,
    {
      material: MeshStandardMaterial;
      release: () => void;
    }
  >(understoryMaterials, ({ material, release }) => {
    release();
    material.dispose();
  });
  const existing = cache.get(forIvy);
  if (existing) return existing;
  const material = new MeshStandardMaterial({
    name: forIvy ? "Woodland ivy" : "Woodland understory",
    vertexColors: true,
    roughness: 0.94,
    side: DoubleSide,
  });
  material.customProgramCacheKey = () =>
    forIvy ? "tree-foot-ivy" : "tree-foot-plants";
  trackWeatherMaterial(material).onBeforeCompile = (shader) => {
    if (forIvy) injectIvyGeometry(shader);
    injectStaticLighting(shader, defaultShapeLightUniforms);
    injectRainWetness(shader, "foliage");
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      "varying vec2 vBlade;",
    );
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "begin_vertex",
      "vBlade=uv;",
    );
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "common",
      "varying vec2 vBlade;",
    );
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "color_fragment",
      `
      if (vBlade.y>0.) {
        float s=abs(vBlade.x), t=vBlade.y;
        // Pale side veins open out from the petiole and the main rib.
        float w=max(.009, fwidth(vBlade.x)*.8);
        float midrib=(1.-smoothstep(0.,w+.022*(1.-t),s))*(1.-.65*t);
        float forks=min(abs(t-.12-.20*s),min(abs(t-.29-.36*s),abs(t-.55-.44*s)));
        float vein=(1.-smoothstep(.004,max(.016,fwidth(t)+.44*w),forks))
                   * smoothstep(0.,.12,s)*(1.-.75*s);
        float fade=1.-smoothstep(.024,.12,w);
        // Soft variation between the veins, still visible when a leaf
        // turns away from the sun. Vertex pigment varies between plants.
        float cells=sin(18.*t+5.*vBlade.x)*cos(9.*vBlade.x-6.*t);
        diffuseColor.rgb*=1. + fade*(vec3(.085,.062,.038)*cells+
                            vec3(.35,.38,.20)*(midrib+.68*vein));
      }`,
    );
  };
  const result = {
    material,
    release: bindOutdoorSky(engine, material),
  };
  cache.set(forIvy, result);
  return result;
}

type PlantBuffers = ReturnType<typeof buffers>;
const weedProfile = [
  [0.22, 0.62],
  [0.48, 1],
  [0.73, 0.66],
];

// One folded blade, tapered at the stalk and the tip. Sedge leaves bend
// outward as their weight increases, with a wider sheath at the base.
function blade(
  out: PlantBuffers,
  base: Vector3,
  direction: Vector3,
  face: Vector3,
  length: number,
  width: number,
  pigment: Color,
  shape: "weed" | "sedge",
) {
  const axis = direction.clone().normalize(),
    side = face.clone().cross(axis).normalize();
  const normal = axis.clone().cross(side).normalize(),
    first = out.position.length / 3;
  function vertex(t: number, s: number, breadth: number) {
    const p = base
      .clone()
      .addScaledVector(axis, t * length)
      .addScaledVector(side, s * breadth * width)
      .addScaledVector(
        normal,
        width * (0.22 * Math.sin(Math.PI * t) - 0.26 * Math.abs(s) * breadth),
      );
    if (shape === "sedge") {
      p.x -= axis.x * length * t * (1 - t);
      p.z -= axis.z * length * t * (1 - t);
      p.y -= length * (0.12 + 0.26 * t) * t * t;
    } else p.y -= length * 0.3 * t * t;
    out.position.push(p.x, p.y, p.z);
    const n = normal
      .clone()
      .addScaledVector(side, 0.32 * s)
      .addScaledVector(upright, 0.3)
      .normalize();
    out.normal.push(n.x, n.y, n.z);
    // Sedge picks up its longitudinal fold from the mesh. Reserve the
    // branching vein pattern for broad leaves with a positive V coordinate.
    out.uv.push(s * breadth, shape === "sedge" ? 0 : t);
    const light = 0.79 + 0.19 * t + 0.1 * (1 - Math.abs(s)) + 0.05 * s;
    out.color.push(pigment.r * light, pigment.g * light, pigment.b * light);
  }
  vertex(0, 0, 0);
  let row = first + 1;
  for (const [t, breadth] of weedProfile) {
    for (const s of [-1, 0, 1])
      vertex(t, s, shape === "sedge" ? 1 - t * t : breadth);
    if (row === first + 1)
      out.indices.push(first, row, row + 1, first, row + 1, row + 2);
    else
      for (let k = 0; k < 2; k++)
        out.indices.push(
          row - 3 + k,
          row + k,
          row - 2 + k,
          row + k,
          row + 1 + k,
          row - 2 + k,
        );
    row += 3;
  }
  vertex(1, 0, 0);
  out.indices.push(row - 3, row, row - 2, row - 2, row, row - 1);
}

function soilHeight(p: Vector3) {
  const h = terrainHeightAt(p.z, p.x);
  if (
    h === null ||
    terrainHoleAt(p.z, p.x) ||
    h <= (waterLevelAt(p.z, p.x) ?? -Infinity)
  )
    return null;
  return h;
}

export function buildTreeUndergrowth(
  wood: BufferGeometry,
  woodToWorld: Matrix4,
  trunkToWorld: Matrix4,
  rim: Vector3[],
  soil: Color,
  source: DTSMeshData,
) {
  if (!wood.attributes.position?.count || !wood.index?.count) return;
  const out = buffers(),
    ivyStems = buffers(),
    tree = new Vector3().setFromMatrixPosition(trunkToWorld);
  const leaves: IvyLeaf[] = [];
  const random = timelineRandom(tree.x, tree.z, 1279);
  const radius =
    rim.reduce((r, p) => r + Math.hypot(p.x - tree.x, p.z - tree.z), 0) /
    rim.length;
  const patches = Math.max(4, Math.min(13, Math.round((tau * radius) / 2.8)));
  const phase = random(),
    inverse = woodToWorld.clone().invert(),
    bark = getGeometryBVH(wood);
  const ray = new Ray(),
    start = new Vector3(),
    aim = new Vector3();
  const stemColor: [number, number, number] = [0.09, 0.068, 0.029];
  // Pick up texture pigment without losing the green of living tissue.
  const leafColor = (a: Color, b: Color) =>
    a
      .clone()
      .lerp(b, random() ** 1.5)
      .lerp(soil, 0.12);
  function stem(
    target: PlantBuffers,
    points: Vector3[],
    thickness: number,
    color = stemColor,
  ) {
    addWoodTube(
      target,
      points.map((p, i) => ({
        p,
        radius: thickness * (1 - (0.72 * i) / (points.length - 1)),
        color,
      })),
      thickness < 0.02 ? 3 : 4,
      upright,
      1,
    );
  }
  // Project onto the visible bark, including the ridges of both fused stems.
  // Rays and all lengths are in world space until the query enters the mesh.
  function surface(a: number, y: number) {
    aim.set(Math.cos(a), 0, Math.sin(a)).transformDirection(trunkToWorld);
    aim.y = 0;
    aim.normalize();
    start.copy(tree).addScaledVector(aim, 2.2 * radius + 2.5);
    start.y = y;
    ray.set(start, aim.clone().negate()).applyMatrix4(inverse);
    const hit = bark.raycastFirst(ray, DoubleSide);
    return hit?.point
      .clone()
      .applyMatrix4(woodToWorld)
      .addScaledVector(aim, 0.027);
  }
  function sprig(
    outward: Vector3,
    points: Vector3[],
    firstLeaf: number,
    onGround: number,
    scale: number,
    width: number,
    onTrunk = false,
  ) {
    const lateral = new Vector3(-outward.z, 0, outward.x);
    stem(ivyStems, points, width);
    for (let i = firstLeaf; i < points.length; i++) {
      const facing = outward
        .clone()
        .addScaledVector(upright, i < onGround ? 1.5 : 0.42);
      const dir = lateral
        .clone()
        .multiplyScalar((i % 2 ? 1 : -1) * (0.55 + random() * 0.55))
        .addScaledVector(outward, 0.4 + 0.2 * random())
        .addScaledVector(upright, random() * 0.75 - 0.16);
      const size =
        scale * (0.24 + 0.16 * random()) * (1.12 - (0.32 * i) / points.length);
      let base = points[i];
      if (onTrunk) {
        // Each leaf has a short stalk and can hang clear of the vine.
        const end = base
          .clone()
          .addScaledVector(dir, 0.13 * size)
          .addScaledVector(outward, 0.12 * size);
        stem(ivyStems, [base, end], 0.01);
        base = end;
        dir.y -= 0.16 + 0.33 * random();
      }
      leaves.push({
        base,
        direction: dir,
        face: facing,
        length: size,
        width: size * (0.39 + 0.12 * random()),
        pigment: leafColor(onTrunk ? ivy : mature, young),
      });
    }
  }
  for (let patch = 0; patch < patches; patch++) {
    const a = (tau * (patch + phase + (random() - 0.5) * 0.38)) / patches;
    const rimIndex = Math.round((a / tau) * rim.length) % rim.length;
    let y = rim[(rimIndex + rim.length) % rim.length].y;
    let heel: Vector3 | undefined;
    for (let i = 0; i < 4; i++) {
      heel = surface(a, y);
      if (!heel) break;
      const h = soilHeight(heel);
      if (h === null) {
        heel = undefined;
        break;
      }
      y = h;
    }
    if (!heel) continue;
    heel.y = y;
    const outward = heel.clone().sub(tree);
    outward.y = 0;
    outward.normalize();
    const lateral = new Vector3(-outward.z, 0, outward.x);
    const drift = (random() - 0.5) * 0.55,
      reach = 0.48 + 0.52 * random();
    const path: Vector3[] = [];
    for (let j = 0; j < 5; j++) {
      const f = 1 - j / 4;
      const p = heel
        .clone()
        .addScaledVector(outward, f * reach)
        .addScaledVector(lateral, f * drift + 0.09 * Math.sin(f * Math.PI));
      const h = soilHeight(p);
      if (h === null) break;
      p.y = h + 0.03 - 0.052 * f ** 6;
      path.push(p);
    }
    if (path.length !== 5) continue;
    const base = path[0];
    // Short ivy roots against the local bank. The tall, load-bearing wood is
    // part of the tree mesh and follows its detail levels through the fork.
    const thickness = 0.025 + 0.012 * random();
    const climb = 1.12 + 1.4 * random();
    const twist = (random() < 0.5 ? -1 : 1) * (0.42 + 0.46 * random());
    const count = Math.ceil(climb / 0.2);
    const heading = (t: number) =>
      a + (twist * t + 0.2 * Math.sin(5 * t)) / Math.max(radius, 0.65);
    for (let i = 1; i <= count; i++) {
      const t = i / count,
        p = surface(heading(t), y + t * climb);
      // A ray at the edge of the cleft can hit the far stem. End the shoot
      // here if the next piece would bridge open air.
      if (!p || p.distanceTo(path[path.length - 1]) > 0.68) break;
      path.push(p);
    }
    sprig(outward, path, 2, 5, 1, thickness);
    // A lateral shoot grows from a node on the main vine and follows a
    // different bark furrow. Leave occasional shoots unbranched.
    const joint = 4 + Math.floor(count * 0.32);
    if (patch % 3 !== 1 && joint < path.length) {
      const fork = [path[joint]],
        offset = heading((joint - 4) / count);
      const run = (twist > 0 ? -1 : 1) * (0.5 + 0.45 * random()),
        rise = 0.37 + 0.48 * random();
      for (let j = 1; j <= 5; j++) {
        const t = j / 5;
        const p = surface(
          offset + (t * run) / Math.max(radius, 0.65),
          path[joint].y + t * rise,
        );
        if (!p || p.distanceTo(fork[fork.length - 1]) > 0.68) break;
        fork.push(p);
      }
      if (fork.length > 1) sprig(outward, fork, 1, 0, 0.84, thickness * 0.49);
    }
    // A few taller broadleaf weeds emerge in untidy pockets around the runner.
    // The crowns have their own ground contact and remain clear of buried wood.
    const shoots = 2 + Math.floor(2 * random());
    for (let j = 0; j < shoots; j++) {
      const p = base
        .clone()
        .addScaledVector(lateral, (random() - 0.5) * 0.85)
        .addScaledVector(outward, random() * 0.5);
      const h = soilHeight(p);
      if (h === null) continue;
      p.y = h - 0.025;
      const az = tau * random(),
        rise = 0.46 + 0.48 * random();
      const bend = new Vector3(Math.cos(az), 0, Math.sin(az)).multiplyScalar(
        0.14 + 0.16 * random(),
      );
      const at = (t: number) =>
        p
          .clone()
          .addScaledVector(upright, rise * t)
          .addScaledVector(bend, t * t);
      stem(out, [p, at(0.5), at(1)], 0.012);
      if (j === 0)
        for (let k = 0; k < 6; k++) {
          const sedge = patch % 3 !== 1;
          const angle = az + k * 2.4,
            size = (0.41 + 0.24 * random()) * (sedge ? 3 : 1);
          const direction = new Vector3(
            Math.cos(angle),
            0.85 + random(),
            Math.sin(angle),
          );
          if (sedge) direction.addScaledVector(outward, 0.76);
          blade(
            out,
            p,
            direction,
            upright,
            size,
            size * (0.14 + 0.07 * random()) * (sedge ? 0.16 : 1),
            leafColor(mature, weed),
            sedge ? "sedge" : "weed",
          );
        }
      for (let k = 0; k < 6; k++) {
        const t = (k + 0.7) / 6,
          heading = k * 2.4 + az,
          dir = new Vector3(
            Math.cos(heading),
            1.35 - 0.65 * t,
            Math.sin(heading),
          );
        const length = (0.22 + 0.13 * random()) * (1.16 - 0.47 * t);
        blade(
          out,
          at(t),
          dir,
          upright,
          length,
          length * (0.14 + 0.06 * random()),
          leafColor(weed, straw),
          "weed",
        );
      }
    }
  }
  // A handful of live side shoots grow directly from the exposed lianas.
  // Use the rendered wood to seat them even on scaled or leaning instances.
  for (const { points, primary } of trunkClimbers(source)) {
    const candidates = points.filter(
      (k) =>
        k.p.y > Math.max(1.8, points[0].p.y + 0.3) &&
        k.p.y < (primary ? 8.4 : 7.4) &&
        k.radius > 0.09,
    );
    const clusters = primary ? 4 : 2;
    for (let j = 0; candidates.length && j < clusters; j++) {
      const knot =
        candidates[Math.floor(((j + random()) * candidates.length) / clusters)];
      const radial = new Vector3(
        Math.cos(knot.bearing),
        0,
        Math.sin(knot.bearing),
      );
      const anchor = knot.p
        .clone()
        .addScaledVector(radial, knot.radius)
        .applyMatrix4(trunkToWorld);
      const outward = radial.transformDirection(trunkToWorld);
      ray
        .set(
          start.copy(anchor).addScaledVector(outward, 0.6),
          aim.copy(outward).negate(),
        )
        .applyMatrix4(inverse);
      const hit = bark.raycastFirst(ray, DoubleSide);
      if (!hit) continue;
      const seated = hit.point.clone().applyMatrix4(woodToWorld);
      if (seated.distanceTo(anchor) > 0.55) continue;
      const h = soilHeight(seated);
      if (h === null || seated.y < h + 0.24) continue;
      seated.addScaledVector(outward, -0.015);
      const lateral = upright
        .clone()
        .cross(outward)
        .normalize()
        .multiplyScalar(random() < 0.5 ? -1 : 1);
      const reach = 0.34 + 0.43 * random(),
        curl = (random() - 0.5) * 0.23;
      const path = Array.from({ length: 5 }, (_, i) => {
        const t = i / 4;
        return seated
          .clone()
          .addScaledVector(lateral, reach * t)
          .addScaledVector(outward, 0.28 * t + 0.12 * Math.sin(Math.PI * t))
          .addScaledVector(upright, (0.19 + curl) * t - 0.29 * t * t);
      });
      if (j % 3 === 1) {
        // A snapped side shoot bears bare, tapering forks among the ivy.
        stem(out, path, 0.022);
        for (const i of [2, 3]) {
          const elbow = path[i]
            .clone()
            .addScaledVector(outward, 0.1)
            .addScaledVector(upright, i === 2 ? 0.13 : -0.1);
          const tip = elbow
            .clone()
            .addScaledVector(lateral, 0.14 + 0.14 * random())
            .addScaledVector(upright, i === 2 ? 0.12 : -0.06);
          stem(out, [path[i], elbow, tip], 0.012);
        }
      } else sprig(outward, path, 1, 0, 0.96 + 0.31 * random(), 0.017, true);
    }
  }
  const cleft = trunkCleft(source);
  if (cleft) {
    // A twig enters from the ground at one mouth. An ivy runner occupies
    // the opposite lip, leaving the upper opening visible from either bank.
    const mouth = random() < 0.5 ? 1 : -1;
    const wall = random() < 0.5 ? 1 : -1;
    const dryWood: [number, number, number] = [0.14, 0.095, 0.061];
    const inside = (t: number, depth: number, side: number) => {
      const { p, across } = cleft(t, depth);
      p.applyMatrix4(trunkToWorld);
      across.transformDirection(trunkToWorld).multiplyScalar(side < 0 ? -1 : 1);
      ray.set(p, across).applyMatrix4(inverse);
      const hit = bark.raycastFirst(ray, FrontSide);
      if (!hit) return;
      const barkPoint = hit.point.clone().applyMatrix4(woodToWorld);
      if (p.distanceTo(barkPoint) > radius * 0.52) return;
      return p.lerp(barkPoint, Math.abs(side));
    };
    for (const woody of [true, false]) {
      const depth = woody
        ? mouth * (0.45 + 0.18 * random())
        : -mouth * (0.57 + 0.15 * random());
      // The bank can bury either mouth at a different height.
      let base = 0.035;
      for (; base < 0.87; base += 0.065) {
        const p = cleft(base, depth).p.applyMatrix4(trunkToWorld);
        const h = soilHeight(p);
        if (h !== null && p.y >= h + 0.035) break;
      }
      if (base >= 0.87) continue;
      const rise =
        (1 - base) * (woody ? 0.51 + 0.15 * random() : 0.67 + 0.12 * random());
      const path: Vector3[] = [];
      for (let j = 0; j <= 5; j++) {
        const t = j / 5;
        const p = inside(
          base + rise * t,
          depth * (1 - 0.19 * t),
          woody
            ? wall * (0.65 - 1.15 * t + 0.15 * Math.sin(5 * t))
            : -wall * 0.97,
        );
        if (!p) break;
        path.push(p);
      }
      if (path.length < 3) continue;
      const h = soilHeight(path[0]);
      if (h === null) continue;
      if (woody) {
        const heel = path[0].clone();
        heel.y = h - 0.045;
        const girth = Math.min(0.052, 0.025 + 0.0035 * radius);
        stem(out, [heel, ...path], girth, dryWood);
        for (const j of [1, 3]) {
          if (j + 1 >= path.length) continue;
          const t = j / 5;
          const tip = inside(
            base + rise * (t + 0.25),
            depth * (j === 1 ? 0.74 : 1.14),
            wall * (j === 1 ? -0.72 : 0.78),
          );
          if (!tip) continue;
          const elbow = path[j].clone().lerp(tip, 0.45);
          elbow.y -= 0.07;
          stem(out, [path[j], elbow, tip], 0.51 * girth, dryWood);
        }
      } else {
        const { across } = cleft(base, depth);
        const outward = across
          .transformDirection(trunkToWorld)
          .multiplyScalar(wall);
        // Cant the leaves towards the mouth so their lobes catch the skylight.
        const along = upright.clone().cross(outward);
        outward
          .addScaledVector(along, 0.64 * Math.sign(depth) * wall)
          .normalize();
        sprig(outward, path, 1, 0, 0.84 + 0.18 * random(), 0.021, true);
      }
    }
  }
  if (!out.indices.length && !ivyStems.indices.length && !leaves.length) return;
  const worldToTrunk = trunkToWorld.clone().invert();
  return {
    plants: out.indices.length
      ? geometry(out).applyMatrix4(worldToTrunk)
      : undefined,
    ivyStems: ivyStems.indices.length
      ? geometry(ivyStems).applyMatrix4(worldToTrunk)
      : undefined,
    ivy: buildIvyGeometry(leaves, worldToTrunk),
  };
}
