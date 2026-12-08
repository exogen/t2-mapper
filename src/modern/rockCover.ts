import {
  BufferGeometry,
  Color,
  InstancedMesh,
  MathUtils,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  Triangle,
  Vector2,
  Vector3,
  type Box3,
} from "three";
import { defaultShapeLightUniforms } from "../shapeLighting";
import {
  insertAfterChunk,
  insertBeforeChunk,
  type ShaderSource,
} from "../shaderUtils";
import { injectRainWetness } from "./rainSurfaceShader";
import { timelineRandom } from "../stream/timelineRandom";
import type { GameEngine } from "../engine/gameEngine";
import { invalidateShadows } from "../engine/shadowControl";
import { trackWeatherMaterial } from "../engine/weatherShaders";
import { bindTerrainSky } from "./outdoorSky";
import { injectStaticLighting } from "./staticLighting";
import { glslLitterNoise } from "./terrainLitter";
import {
  acquireRockCoverGeometry,
  type RockCoverShape,
} from "./rockCoverGeometry";
import { bindRockTextures, type RockMaps } from "./rockTextures";
import { foliageAlbedoSampler } from "../engine/foliageGround";

export type RockFamily = "lush" | "lava" | "badlands";
export type RockPaints = ReadonlyMap<
  string,
  { maps: RockMaps; family: RockFamily }
>;
/** Thin moss cushions and settled soil follow gravity on each transformed DIF.
 * World coordinates only place the cover. The paint retains its native UVs. */
export function injectRockCover(
  shader: ShaderSource,
  family: RockFamily,
  coverage: { value: number },
) {
  shader.uniforms.rockCover = coverage;
  shader.uniforms.rockMoss = { value: family === "lush" ? 1 : 0 };
  shader.uniforms.rockSoilTint = {
    value: new Color(
      family === "lava" ? 0x50443c : family === "lush" ? 0x64563a : 0x876747,
    ),
  };
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `
    uniform float rockCover, rockMoss;
    uniform vec3 rockSoilTint;
    ${glslLitterNoise}
  `,
  );
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "lights_physical_fragment",
    /* glsl */ `
    if (rockCover > 0.0) {
      vec3 pos = cameraPosition - vViewPosition * mat3(viewMatrix);
      vec3 dx = dFdx(pos), dy = dFdy(pos);
      float up = normalize(vRockCoverageNormal).y;
      float ledge = smoothstep(mix(0.68,0.32,rockMoss),mix(0.91,0.78,rockMoss),up);
      vec2 p = pos.xz + pos.y * vec2(0.12, -0.09);
      float footprint = max(length(dFdx(p)), length(dFdy(p)));
      float deposit = 0., height = 0.;
      if (ledge > 0.) {
        float stain = litterNoise(p*0.56);
        float cushion = mix(0.5, litterNoise(p*3.2 + 1.7*stain), 1.0 - smoothstep(0.09,0.32,footprint));
        float tufts = 0.5;
        if (footprint < 0.14)
          tufts = mix(0.5, litterNoise(p*7.0), 1.0 - smoothstep(0.04,0.14,footprint));
        float edge = 0.60*stain + 0.32*cushion + 0.08*tufts;
        deposit = rockCover * ledge * smoothstep(0.50,0.70,edge);
        float moss = rockMoss * smoothstep(0.54,0.69,edge);
        vec3 green = mix(vec3(0.045,0.054,0.021),vec3(0.13,0.15,0.050),0.65*cushion+0.35*tufts);
        vec3 layer = mix(rockSoilTint*(0.76+0.48*cushion), green, moss);
        diffuseColor.rgb = mix(diffuseColor.rgb, layer, deposit * mix(0.52,0.70,moss));
        roughnessFactor = mix(roughnessFactor, 0.96, deposit);
        height = deposit*(0.002 + moss*(0.006*cushion+0.001*tufts));
      }
      // Differentiate outside the slope branch so a pixel quad crossing the
      // edge of a patch gets the same derivative on both sides.
      vec3 n = nonPerturbedNormal * mat3(viewMatrix);
      vec3 u = cross(dy,n), v = cross(n,dx);
      float det = dot(dx,u);
      vec3 gradient = (u*dFdx(height)+v*dFdy(height))*sign(det)/max(abs(det),1.e-9);
      normal = normalize(mix(normal,nonPerturbedNormal,0.32*deposit) -
        mat3(viewMatrix)*gradient/max(1.0,length(gradient)*2.0));
    }
  `,
  );
}

interface Ledge {
  triangle: Triangle;
  normal: Vector3;
  area: number;
  end: number;
  paint: string;
  uvs: [Vector2, Vector2, Vector2];
  lightUVs?: [Vector2, Vector2, Vector2];
  surfaceIndex: number;
}

const up = new Vector3(0, 1, 0);
const chipColors = { lush: 0x736f52, lava: 0x4d4642, badlands: 0x836548 };

interface RockChip {
  matrix: Matrix4;
  paint: string;
  uv: Vector2;
  tint: Color;
  shelf?: {
    surfaceIndex: number;
    paint: [Vector3, Vector3];
    light?: [Vector3, Vector3];
  };
}

const maxWallLedges = 6;
const coverShapes = ["pebbles", "flakes", "shelf"] as const;

/** Scatter by world area so stretched DIF placements keep the same density. */
export function rockChipPlacements(
  surfaces: readonly Mesh<BufferGeometry>[],
  bounds: Box3,
  paints: RockPaints = new Map(),
) {
  const origin = bounds.getCenter(new Vector3());
  const tops: Ledge[] = [],
    walls: Ledge[] = [];
  for (const [surfaceIndex, mesh] of surfaces.entries()) {
    const index = mesh.geometry.index,
      vertices = mesh.geometry.getAttribute("position"),
      uv = mesh.geometry.getAttribute("uv");
    if (!index || !uv || Array.isArray(mesh.material)) continue;
    const paint = mesh.material.name;
    const lush = paints.get(paint)?.family === "lush";
    const point = (i: number) =>
      new Vector3()
        .fromBufferAttribute(vertices, index.getX(i))
        .applyMatrix4(mesh.matrixWorld);
    const chart = (
      attribute: typeof uv,
      i: number,
    ): [Vector2, Vector2, Vector2] => {
      const corner = (j: number) =>
        new Vector2(
          attribute.getX(index.getX(j)),
          attribute.getY(index.getX(j)),
        );
      return [corner(i), corner(i + 1), corner(i + 2)];
    };
    const lightUV = mesh.geometry.getAttribute("uv1");
    const flip = mesh.matrixWorld.determinant() < 0 ? -1 : 1;
    for (let i = 0; i < index.count; i += 3) {
      const triangle = new Triangle(point(i), point(i + 1), point(i + 2));
      const normal = triangle.getNormal(new Vector3()).multiplyScalar(flip);
      const top = normal.y > 0.84;
      const weight = top
        ? MathUtils.smoothstep(normal.y, 0.84, 0.97) * (lush ? 0.4 : 1)
        : MathUtils.smoothstep(normal.y, -0.09, 0.02) *
          (1 - MathUtils.smoothstep(normal.y, 0.33, 0.57));
      if (weight <= 0) continue;
      const area = triangle.getArea();
      if (!area) continue;
      const faces = top ? tops : walls;
      faces.push({
        triangle,
        normal,
        area,
        end: (faces.at(-1)?.end ?? 0) + area * weight,
        paint,
        surfaceIndex,
        uvs: chart(uv, i),
        lightUVs: !top && lightUV ? chart(lightUV, i) : undefined,
      });
    }
  }

  const chips: Record<RockCoverShape, RockChip[]> = {
    pebbles: [],
    flakes: [],
    shelf: [],
  };
  function scatter(faces: Ledge[], wall: boolean) {
    if (!faces.length) return;
    const random = timelineRandom(
      origin.x,
      origin.y,
      origin.z,
      ...(wall ? [1] : []),
    );
    const total = faces[faces.length - 1].end;
    // Top clusters previously used one candidate per 11 weighted square metres.
    const count = Math.min(
      wall ? maxWallLedges : 48,
      Math.floor(total * (wall ? 1 / 210 : 1.5 / 11) + random()),
    );
    let j = 0;
    for (let i = 0; i < count; i++) {
      const target = ((i + random()) * total) / count;
      while (j < faces.length - 1 && target >= faces[j].end) j++;
      const {
        triangle: { a, b, c },
        normal,
        area,
        uvs,
        paint,
      } = faces[j];
      const r = Math.sqrt(random());
      let wb = r * (1 - random()),
        wc = r - wb,
        wa = 1 - r;
      const sideA = b.distanceTo(c),
        sideB = c.distanceTo(a),
        sideC = a.distanceTo(b);
      let clearance = 2 * area * Math.min(wa / sideA, wb / sideB, wc / sideC);
      // Leave the same margin around loose clusters as the original scatter.
      if (!wall && clearance < 0.392) continue;
      const shape = wall ? "shelf" : random() < 0.46 ? "flakes" : "pebbles";
      // A few large stones among smaller chips. Shrink near triangle borders
      // so the complete footprint (including satellite stones) has support.
      const large = !wall && random() < 0.14;
      const desired = wall
        ? 0.95 + 1.25 * random()
        : large
          ? 3.65 + 1.65 * random()
          : 1.12 + 1.7 * random();
      const radius = wall ? 0.57 : shape === "flakes" ? 0.245 : 0.28;
      if (large && clearance < desired * radius) {
        // Move big stones inward on a broad face, so the edges don't crop
        // nearly every large candidate back to the size of an ordinary chip.
        const perimeter = sideA + sideB + sideC,
          inradius = (2 * area) / perimeter;
        const target = Math.min(desired * radius, 0.9 * inradius);
        if (target > clearance) {
          const t = (target - clearance) / (inradius - clearance);
          wa = MathUtils.lerp(wa, sideA / perimeter, t);
          wb = MathUtils.lerp(wb, sideB / perimeter, t);
          wc = 1 - wa - wb;
          clearance = target;
        }
      }
      const scale = Math.min(desired, clearance / radius);
      if (scale < (wall ? 0.85 : 1.12)) continue;
      const point = a
        .clone()
        .multiplyScalar(wa)
        .addScaledVector(b, wb)
        .addScaledVector(c, wc)
        .sub(origin);
      const turn = new Quaternion();
      if (wall) {
        const strike = new Vector3().crossVectors(up, normal).normalize();
        turn.setFromRotationMatrix(
          new Matrix4().makeBasis(
            strike,
            normal,
            new Vector3().crossVectors(strike, normal),
          ),
        );
      } else turn.setFromUnitVectors(up, normal);
      const angle = wall ? (random() - 0.5) * 0.3 : 2 * Math.PI * random();
      turn.multiply(new Quaternion().setFromAxisAngle(up, angle));
      const proportions = new Vector3(
        1,
        0.78 + 0.4 * random(),
        0.75 + 0.25 * random(),
      ).multiplyScalar(scale);
      const shade = wall ? 0.91 + 0.18 * random() : 0.72 + 0.62 * random();
      const warmth = (wall ? 0.045 : 0.11) * (2 * random() - 1);
      const matrix = new Matrix4().compose(point, turn, proportions);
      const uv = uvs[0]
        .clone()
        .multiplyScalar(wa)
        .addScaledVector(uvs[1], wb)
        .addScaledVector(uvs[2], wc);
      let shelf: RockChip["shelf"];
      if (wall) {
        // Extend the supporting face's authored UV plane onto the fracture.
        // The two tangent axes already include this instance's rotation and scale.
        const world = point.clone().add(origin);
        const anchor = new Vector3(wa, wb, wc);
        const delta = (column: number) => {
          const step = world
            .clone()
            .add(new Vector3().setFromMatrixColumn(matrix, column));
          return Triangle.getBarycoord(step, a, b, c, new Vector3())!.sub(
            anchor,
          );
        };
        const dx = delta(0),
          dz = delta(2);
        function rows(corners: Ledge["uvs"]): [Vector3, Vector3] {
          const row = (axis: "x" | "y") => {
            const values = new Vector3(
              corners[0][axis],
              corners[1][axis],
              corners[2][axis],
            );
            return new Vector3(
              values.dot(dx),
              values.dot(dz),
              values.dot(anchor),
            );
          };
          return [row("x"), row("y")];
        }
        const { surfaceIndex, lightUVs } = faces[j];
        shelf = {
          surfaceIndex,
          paint: rows(uvs),
          light: lightUVs && rows(lightUVs),
        };
      }
      chips[shape].push({
        matrix,
        paint,
        uv,
        shelf,
        tint: new Color(shade * (1 + warmth), shade, shade * (1 - warmth)),
      });
    }
  }
  scatter(tops, false);
  scatter(walls, true);
  return { origin, chips };
}

export function installRockChips(
  engine: GameEngine,
  surfaces: readonly Mesh<BufferGeometry>[],
  placement: RockPlacement,
  modernSunlight: boolean,
  paints: RockPaints,
) {
  const parent = surfaces[0]?.parent;
  if (!parent) return;
  const { origin, chips } = (placement.ledges ??= rockChipPlacements(
    surfaces,
    placement.bounds,
    paints,
  ));
  if (!coverShapes.some((shape) => chips[shape].length)) return;
  const cleanups: (() => void)[] = [];
  const color = new Color();
  const byPaint = new Map<
    string,
    { chip: RockChip; mesh: InstancedMesh; index: number }[]
  >();
  const local = parent.matrixWorld
    .clone()
    .invert()
    .multiply(new Matrix4().makeTranslation(origin));
  function batch(
    shape: RockCoverShape,
    group: RockChip[],
    material: MeshStandardMaterial,
  ) {
    const { geometry, release } = acquireRockCoverGeometry(engine, shape);
    const mesh = new InstancedMesh(geometry, material, group.length);
    mesh.name = shape === "shelf" ? "Rock face ledges" : "Rock ledge pebbles";
    mesh.castShadow = mesh.receiveShadow = true;
    group.forEach((chip, index) => {
      mesh.setMatrixAt(index, chip.matrix);
      if (shape === "shelf") mesh.setColorAt(index, chip.tint);
      else {
        mesh.setColorAt(
          index,
          color
            .setHex(chipColors[paints.get(chip.paint)?.family ?? "badlands"])
            .multiply(chip.tint),
        );
        const entry = { chip, mesh, index };
        const existing = byPaint.get(chip.paint);
        if (existing) existing.push(entry);
        else byPaint.set(chip.paint, [entry]);
      }
    });
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(local);
    parent!.add(mesh);
    mesh.updateMatrixWorld(true);
    mesh.computeBoundingSphere();
    cleanups.push(() => {
      mesh.removeFromParent();
      mesh.dispose();
      release();
    });
  }
  if (chips.pebbles.length || chips.flakes.length) {
    const { material, release } = acquireChipMaterial(engine, modernSunlight);
    for (const shape of ["pebbles", "flakes"] as const)
      if (chips[shape].length) batch(shape, chips[shape], material);
    cleanups.push(release);
  }
  for (const id of new Set(
    chips.shelf.map((chip) => chip.shelf!.surfaceIndex),
  )) {
    const group = chips.shelf.filter((chip) => chip.shelf!.surfaceIndex === id);
    const host = surfaces[id].material;
    const { material, release } = createShelfMaterial(
      engine,
      modernSunlight,
      group,
      paints,
      host instanceof MeshStandardMaterial ? host : undefined,
    );
    batch("shelf", group, material);
    cleanups.push(release);
  }
  const stopPaints: (() => void)[] = [];
  for (const [paint, entries] of byPaint) {
    const maps = paints.get(paint)?.maps;
    if (!maps) continue;
    stopPaints.push(
      bindRockTextures(engine, maps, (textures) => {
        const renderer = engine.currentHost?.renderer;
        if (!textures || !renderer) return;
        const sample = foliageAlbedoSampler(textures.albedo, renderer);
        if (!sample) return;
        for (const { chip, mesh, index } of entries) {
          mesh.setColorAt(
            index,
            sample(chip.uv.x, chip.uv.y, color).multiply(chip.tint),
          );
          mesh.instanceColor!.needsUpdate = true;
        }
        engine.invalidate();
      }),
    );
  }
  invalidateShadows();
  return () => {
    for (const stop of stopPaints) stop();
    for (const cleanup of cleanups) cleanup();
    invalidateShadows();
  };
}

/** One static placement lifetime, including changes of lighting and cover. */
export interface RockPlacement {
  bounds: Box3;
  ledges?: ReturnType<typeof rockChipPlacements>;
}

function createShelfMaterial(
  engine: GameEngine,
  modernSunlight: boolean,
  chips: RockChip[],
  paints: RockPaints,
  host?: MeshStandardMaterial,
) {
  // Two affine rows per UV set keep the geometry, compiled shader and
  // textures shared across placements. Only the chart uniforms are per batch.
  const paint = chips[0].paint;
  const empty = new Vector3();
  const rows = (chart: "paint" | "light", axis: 0 | 1) =>
    Array.from(
      { length: maxWallLedges },
      (_, i) => chips[i]?.shelf?.[chart]?.[axis] ?? empty,
    );
  const u = rows("paint", 0),
    v = rows("paint", 1),
    lightU = rows("light", 0),
    lightV = rows("light", 1);
  const material = new MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    color: chipColors[paints.get(paint)?.family ?? "badlands"],
  });
  trackWeatherMaterial(material);
  if (host) {
    // The placement's native atlas can finish decoding or switch lighting state.
    // Project it with the supporting face so the rim meets the same baked light.
    const syncLighting = () => {
      if (material.lightMap !== host.lightMap) {
        material.lightMap = host.lightMap;
        material.needsUpdate = true;
      }
      material.lightMapIntensity = host.lightMapIntensity;
    };
    syncLighting();
    material.onBeforeRender = syncLighting;
    material.normalScale.copy(host.normalScale);
  }
  material.customProgramCacheKey = () => "rock-fracture-" + modernSunlight;
  material.onBeforeCompile = (shader) => {
    injectStaticLighting(shader, defaultShapeLightUniforms);
    injectRainWetness(shader, "prop");
    shader.uniforms.shelfU = { value: u };
    shader.uniforms.shelfV = { value: v };
    shader.uniforms.shelfLightU = { value: lightU };
    shader.uniforms.shelfLightV = { value: lightV };
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      `uniform vec3 shelfU[${maxWallLedges}], shelfV[${maxWallLedges}];
#ifdef USE_LIGHTMAP
uniform vec3 shelfLightU[${maxWallLedges}], shelfLightV[${maxWallLedges}];
#endif`,
    );
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "uv_vertex",
      `
      #ifdef USE_LIGHTMAP
        vec3 foot=vec3(position.xz,1.);
        vLightMapUv=vec2(dot(shelfLightU[gl_InstanceID],foot),dot(shelfLightV[gl_InstanceID],foot));
      #endif
      #ifdef USE_MAP
        // A slight offset over the exposed lip gives its return faces texture.
        // At the point where the shelf emerges, its UV equals the parent's UV.
        vec3 plane=vec3(position.xz + max(position.y,0.)*vec2(0.12,0.54),1.);
        vMapUv=vec2(dot(shelfU[gl_InstanceID],plane),dot(shelfV[gl_InstanceID],plane));
        #ifdef USE_NORMALMAP
          vNormalMapUv=vMapUv;
        #endif
        #ifdef USE_ROUGHNESSMAP
          vRoughnessMapUv=vMapUv;
        #endif
        #ifdef USE_AOMAP
          vAoMapUv=vMapUv;
        #endif
      #endif`,
    );
  };
  const sky = modernSunlight ? bindTerrainSky(engine, [material]) : undefined;
  const maps = paints.get(paint)?.maps;
  const stop =
    maps &&
    bindRockTextures(engine, maps, (textures) => {
      material.map = textures?.albedo ?? null;
      material.normalMap = textures?.normal ?? null;
      material.roughnessMap = material.aoMap = textures?.orm ?? null;
      material.color.setHex(
        textures
          ? 0xffffff
          : chipColors[paints.get(paint)?.family ?? "badlands"],
      );
      material.roughness = textures ? 1 : 0.92;
      material.needsUpdate = true;
      engine.invalidate();
    });
  return {
    material,
    release() {
      stop?.();
      sky?.();
      material.dispose();
    },
  };
}

function acquireChipMaterial(engine: GameEngine, modernSunlight: boolean) {
  const cache = engine.sceneAssets.cache<
    boolean,
    {
      material: MeshStandardMaterial;
      users: number;
      releaseSky?: () => void;
    }
  >(acquireChipMaterial);
  let entry = cache.get(modernSunlight);
  if (!entry) {
    const material = new MeshStandardMaterial({
      roughness: 0.91,
      metalness: 0,
      vertexColors: true,
    });
    trackWeatherMaterial(material);
    material.onBeforeCompile = (shader) => {
      injectStaticLighting(shader, defaultShapeLightUniforms);
      injectRainWetness(shader, "prop");
    };
    material.customProgramCacheKey = () => `rock-chips-${modernSunlight}`;
    entry = {
      material,
      users: 0,
      releaseSky: modernSunlight
        ? bindTerrainSky(engine, [material])
        : undefined,
    };
    cache.set(modernSunlight, entry);
  }
  entry.users++;
  return {
    material: entry.material,
    release() {
      if (--entry.users) return;
      cache.delete(modernSunlight);
      entry.releaseSky?.();
      entry.material.dispose();
    },
  };
}
