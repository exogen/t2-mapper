import { treeGrowth } from "./treeGrowth";
import { ensureTreeFeet, type TreeFoot } from "./treeFootprints";
import {
  Color,
  type BufferGeometry,
  type Material,
  DataTexture,
  DataUtils,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  Mesh,
  RGBAFormat,
  Vector3,
  Vector4,
} from "three";
import { collisionState } from "../collision/collisionContext";
import { terrainHeightAt, terrainHoleAt } from "../collision/terrainCollision";
import type { DTSShape } from "../dts/dtsModel";
import { settingsStore } from "../state/settingsStore";
import { isModernFeatureEnabled } from "../graphicsSettings";
import {
  type FoliageGround,
  terrainGroundSamplers,
} from "../engine/foliageGround";
import { FramePriority } from "../engine/framePriority";
import type { GameEngine } from "../engine/gameEngine";
import { attachFrozen } from "../engine/staticMatrices";
import { reaction } from "../engine/storeReaction";
import { buildTreeUndergrowth, understoryMaterials } from "./treeUndergrowth";
import { buildGroundRoots, trunkFootprint } from "./treeBark";
import { treeNodeTransform } from "./treeGeometry";
import {
  insertAfterChunk,
  insertBeforeChunk,
  type ShaderSource,
} from "../shaderUtils";

const rimSamples = 16,
  paintSize = 32;
export function registerTreeGround(engine: GameEngine, scene: DTSShape) {
  const trunk =
    scene.data.objects.find((o) =>
      treeGrowth(scene.data.meshes[o.startMeshIndex]),
    ) ??
    scene.data.objects.find((o) => scene.data.names[o.nameIndex] === "Trunk");
  if (!trunk) return;
  const source = scene.data.meshes[trunk.startMeshIndex],
    rest = treeNodeTransform(scene.data, trunk.nodeIndex);
  const section = trunkFootprint(source),
    transform = new Matrix4(),
    world = new Matrix4(),
    inverse = new Matrix4();
  const foot: TreeFoot = {
    center: new Vector3(),
    radius: 0,
    rim: Array.from({ length: rimSamples }, () => new Vector3()),
  };
  const sites = ensureTreeFeet(engine);
  const pos = new Vector3();
  let support: ReturnType<typeof collisionState>["terrain"] | undefined;
  let getter: (() => FoliageGround) | undefined, paint: DataTexture | undefined;
  const uniforms = {
    rootGroundMap: { value: null as DataTexture | null },
    rootGroundOrigin: { value: new Vector4(0, 0, 0, 0) },
    rootGroundTop: { value: -1e10 },
  };
  // A DTS can draw its trunk as a rigid batch or an individual mesh at
  // either close LOD. Share site geometry and let its active parent select it.
  const parents = new Map<Mesh, { local?: Matrix4; children: Mesh[] }>();
  let roots: BufferGeometry | undefined,
    understory: ReturnType<typeof buildTreeUndergrowth>,
    built = false,
    nearby = false;
  function attachDetails(parent: Mesh) {
    const binding = parents.get(parent)!;
    const add = (
      g: BufferGeometry,
      material: Material | Material[],
      name: string,
      castsShadow = true,
    ) => {
      const child = new Mesh(g, material);
      child.name = name;
      child.visible = nearby;
      child.receiveShadow = true;
      child.castShadow = castsShadow && parent.castShadow;
      if (!castsShadow) child.userData.castsShadow = false;
      child.raycast = () => {};
      child.matrixAutoUpdate = false;
      if (binding.local) child.matrix.copy(binding.local);
      attachFrozen(parent, child);
      binding.children.push(child);
      return child;
    };
    if (roots)
      add(
        roots,
        Array.isArray(parent.material) ? parent.material[0] : parent.material,
        "Grounded buttresses",
      ).customDepthMaterial = parent.customDepthMaterial;
    if (understory?.plants)
      add(
        understory.plants,
        understoryMaterials(engine, false).material,
        "Tree foot plants",
      );
    if (understory?.ivyStems)
      add(
        understory.ivyStems,
        understoryMaterials(engine, false).material,
        "Tree foot ivy stems",
        false,
      );
    if (understory?.ivy)
      add(
        understory.ivy,
        understoryMaterials(engine, true).material,
        "Tree foot ivy",
        false,
      );
  }
  function clearRoots() {
    for (const { children } of parents.values()) {
      for (const child of children) child.removeFromParent();
      children.length = 0;
    }
    roots?.dispose();
    understory?.plants?.dispose();
    understory?.ivyStems?.dispose();
    understory?.ivy?.dispose();
    roots = understory = undefined;
    built = false;
  }
  function clearPaint() {
    paint?.dispose();
    paint = undefined;
    uniforms.rootGroundMap.value = null;
    uniforms.rootGroundOrigin.value.w = 0;
    uniforms.rootGroundTop.value = -1e10;
  }
  // Height and diffuse paint vary across a root fan on a bank. Cache both
  // on a small world-aligned patch; no render pass or per-frame readback.
  function samplePaint(ground: FoliageGround) {
    const { x, y, z } = foot.center,
      span = 2 * (foot.radius + 1.4);
    const pixels = new Uint16Array(paintSize * paintSize * 4);
    let highest = -Infinity;
    for (let v = 0; v < paintSize; v++)
      for (let u = 0; u < paintSize; u++) {
        const wx = x + span * ((u + 0.5) / paintSize - 0.5),
          wz = z + span * ((v + 0.5) / paintSize - 0.5);
        const h = terrainHoleAt(wz, wx) ? null : terrainHeightAt(wz, wx);
        const { color } = ground.sample(wx, wz, 0, 0, true),
          i = 4 * (v * paintSize + u);
        pixels[i] = DataUtils.toHalfFloat(color.r);
        pixels[i + 1] = DataUtils.toHalfFloat(color.g);
        pixels[i + 2] = DataUtils.toHalfFloat(color.b);
        pixels[i + 3] = DataUtils.toHalfFloat(h === null ? -1000 : h - y);
        if (h !== null) highest = Math.max(highest, h);
      }
    paint = new DataTexture(
      pixels,
      paintSize,
      paintSize,
      RGBAFormat,
      HalfFloatType,
    );
    paint.minFilter = paint.magFilter = LinearFilter;
    paint.name = "Tree foot terrain paint";
    paint.needsUpdate = true;
    uniforms.rootGroundMap.value = paint;
    uniforms.rootGroundOrigin.value.set(x, y, z, span);
    uniforms.rootGroundTop.value = highest + 1.7;
  }
  function updateFoot(terrain: typeof support) {
    support = terrain;
    transform.copy(scene.matrixWorld);
    world.multiplyMatrices(transform, rest);
    inverse.copy(world).invert();
    const center = foot.center.setFromMatrixPosition(world);
    const h = terrainHeightAt(center.z, center.x);
    let valid = false;
    if (h !== null && !terrainHoleAt(center.z, center.x)) {
      const y = pos.set(center.x, h, center.z).applyMatrix4(inverse).y;
      if (y >= -0.65 && y < source.bounds.max[2] * 0.6) {
        center.set(0, y, 0).applyMatrix4(world);
        center.y = terrainHeightAt(center.z, center.x) ?? h;
        foot.radius = 0;
        for (let i = 0; i < rimSamples; i++) {
          const angle = (2 * Math.PI * i) / rimSamples;
          let level = y;
          const p = foot.rim[i];
          for (let pass = 0; pass < 3; pass++) {
            p.copy(section(angle, level)).applyMatrix4(world);
            const height = terrainHeightAt(p.z, p.x) ?? center.y;
            level = pos.set(p.x, height, p.z).applyMatrix4(inverse).y;
          }
          foot.radius = Math.max(
            foot.radius,
            Math.hypot(p.x - center.x, p.z - center.z),
          );
        }
        valid = foot.radius > 0.1;
      }
    }
    if (valid) sites.feet.add(foot);
    else sites.feet.delete(foot);
    sites.revision++;
    clearRoots();
    clearPaint();
  }
  const stop = reaction(
    settingsStore,
    (s) =>
      isModernFeatureEnabled(s, "modernTrees") ||
      isModernFeatureEnabled(s, "terrainGrass"),
    (active) => {
      if (!active) return;
      const stopFrame = engine.scheduler.add(
        FramePriority.PostCamera,
        ({ camera }) => {
          const terrain = collisionState().terrain;
          if (terrain !== support || !transform.equals(scene.matrixWorld)) {
            updateFoot(terrain);
          }
          const current = terrainGroundSamplers.get(engine);
          if (current !== getter) {
            getter = current;
            clearPaint();
          }
          if (
            !sites.feet.has(foot) ||
            !isModernFeatureEnabled(settingsStore.getState(), "modernTrees")
          )
            return;
          pos.setFromMatrixPosition(camera.matrixWorld);
          const inRange =
            pos.distanceToSquared(foot.center) <=
            ((nearby ? 88 : 82) + foot.radius) ** 2;
          if (nearby !== inRange) {
            nearby = inRange;
            for (const { children } of parents.values())
              for (const child of children) child.visible = nearby;
          }
          if (!nearby || (paint && (built || !parents.size))) return;
          if (!paint && current) {
            const ground = current();
            if (ground.hasPaint) samplePaint(ground);
          }
          if (!built && parents.size) {
            const parent = parents.keys().next().value!;
            if (!parent.visible) return;
            const local = parents.get(parent)!.local;
            const woodToWorld = world.clone();
            if (local) woodToWorld.multiply(local.clone().invert());
            const soil = new Color(0x473e2a);
            if (paint) {
              const pixel = 4 * (paintSize * (paintSize / 2) + paintSize / 2),
                data = paint.image.data as Uint16Array;
              soil.setRGB(
                DataUtils.fromHalfFloat(data[pixel]),
                DataUtils.fromHalfFloat(data[pixel + 1]),
                DataUtils.fromHalfFloat(data[pixel + 2]),
              );
            }
            roots = buildGroundRoots(source, world, foot.rim);
            understory = buildTreeUndergrowth(
              parent.geometry,
              woodToWorld,
              world,
              foot.rim,
              soil,
              source,
            );
            built = true;
            parents.forEach((_, p) => attachDetails(p));
          }
        },
      );
      return () => {
        stopFrame();
        clearPaint();
        clearRoots();
        support = undefined;
        if (sites.feet.delete(foot)) sites.revision++;
      };
    },
  );
  return {
    trunkObjectIndex: scene.data.objects.indexOf(trunk),
    uniforms,
    injectRootPaint(shader: ShaderSource, vine: boolean) {
      injectRootPaint(shader, uniforms, vine);
    },
    bindRoots(parent: Mesh, local?: Matrix4) {
      const entry = { local, children: [] as Mesh[] };
      parents.set(parent, entry);
      if (built) attachDetails(parent);
      return () => {
        for (const child of entry.children) child.removeFromParent();
        parents.delete(parent);
        if (!parents.size) clearRoots();
      };
    },
    dispose: stop,
  };
}
export type TreeGround = NonNullable<ReturnType<typeof registerTreeGround>>;
function injectRootPaint(
  shader: ShaderSource,
  uniforms: ShaderSource["uniforms"],
  vine: boolean,
) {
  Object.assign(shader.uniforms, uniforms);
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    "varying vec3 vRootWorld;",
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "begin_vertex",
    "vRootWorld=(modelMatrix*vec4(position,1.)).xyz;",
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `
    #define USE_TREE_ROOT_PAINT
    varying vec3 vRootWorld;
    uniform sampler2D rootGroundMap;
    uniform vec4 rootGroundOrigin;
    uniform float rootGroundTop;`,
  );
  // One terrain sample supplies the clearance for bark weathering and the
  // soil color for the final root blend. Upper branches skip the lookup.
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "map_fragment",
    `
    ${vine ? "" : "#ifdef USE_BARK_RELIEF"}
    vec4 rootSoil=vec4(0.,0.,0.,1.e6);
    if (vRootWorld.y<rootGroundTop) {
      vec2 coord=(vRootWorld.xz-rootGroundOrigin.xz)/rootGroundOrigin.w;
      if(max(abs(coord.x),abs(coord.y))<0.5) {
        rootSoil=texture2D(rootGroundMap,coord+0.5);
        rootSoil.a=vRootWorld.y-rootGroundOrigin.y-rootSoil.a;
      }
    }
    ${vine ? "" : "#endif"}`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "color_fragment",
    `
    ${vine ? "" : "#ifdef USE_BARK_RELIEF"}
    if (rootSoil.a<1.5) {
      float crease=${vine ? "0.25*vineSkin.b" : "smoothstep(0.12,0.72,barkSurface.r)"};
      float grain=${vine ? "vineSkin.r" : "barkSurface.b"};
      float deposit=1.-smoothstep(0.035,0.38+0.91*crease+0.20*grain,rootSoil.a);
      diffuseColor.rgb=mix(diffuseColor.rgb,rootSoil.rgb*(0.80+0.24*grain),(0.31+0.40*crease)*deposit);
    }
    ${vine ? "" : "#endif"}`,
  );
}
