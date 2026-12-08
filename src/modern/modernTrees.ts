import {
  MeshLambertMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Vector3,
  type Material,
  Mesh,
  DoubleSide,
  type BufferGeometry,
  type Data3DTexture,
  type Matrix4,
  type Texture,
  type WebGLRenderer,
} from "three";
import {
  treeFinish,
  treeVineSkin,
  barkWeatheringUrl,
  barkWeatheringMaps,
  injectVineSkin,
  treeLeafColor,
  hasBakedTreePaint,
  injectLeafSurface,
  type TreeSurfaceMaps,
} from "./treeSurfaces";
import { injectBarkRelief } from "./barkReliefShader";
import type { SceneAssets } from "../assets/sceneAssets";
import { dtsVector } from "../dts/dtsGeometry";
import { DTSMesh, DTSStaticMeshBatch, type DTSShape } from "../dts/dtsModel";
import { observeVisibleDTSMeshes } from "../dts/dtsScene";
import type { DTSBounds } from "../dts/dtsTypes";
import { injectRainWetness } from "./rainSurfaceShader";
import { insertAfterChunk, replaceChunk } from "../shaderUtils";
import type { GameEngine } from "../engine/gameEngine";
import { attachFrozen } from "../engine/staticMatrices";
import { normalizePath } from "../stringUtils";
import {
  applyTreeMotion,
  treeDepthMaterial,
  treeHeightRow,
  type TreeMotion,
} from "./treeWind";
import { acquireFoliageWind } from "../engine/foliageWeather";
import { trackWeatherMaterial } from "../engine/weatherShaders";
import type { TreeGround } from "./treeGround";
import { treeMeshKey } from "./treeMeshKey";
import { treeVineFiberGeometry } from "./treeVineFibers";
import type { TreeMeshParts } from "./treeMeshAssets";
import { treeWoodMesh } from "./treeWoodMeshes";
import { defaultShapeLightUniforms, shapeSunWorldDir } from "../shapeLighting";
import { bindOutdoorSky } from "./outdoorSky";
import {
  injectStaticLighting,
  staticMaterialParameters,
} from "./staticLighting";

function crownNormals(bounds: DTSBounds) {
  const a = dtsVector(bounds.min),
    b = dtsVector(bounds.max);
  const radius = b.clone().sub(a).multiplyScalar(0.5);
  return {
    treeCenter: { value: a.add(b).multiplyScalar(0.5) },
    treeInvRadius: {
      value: new Vector3(
        ...radius.toArray().map((r) => 1 / Math.max(0.25, Math.abs(r))),
      ),
    },
  };
}

const screenMultisampling = new WeakMap<WebGLRenderer, boolean>();

// Opaque leaves cover depth samples, including where two sprays intersect
// inside a single draw. Use a regular cutout on single-sample render targets.
function selectLeafSamples(this: Material, renderer: WebGLRenderer) {
  const target = renderer.getRenderTarget();
  let msaa = screenMultisampling.get(renderer);
  if (msaa === undefined) {
    msaa = renderer.getContextAttributes()?.antialias === true;
    screenMultisampling.set(renderer, msaa);
  }
  const coverage = !this.transparent && (target ? target.samples > 0 : msaa);
  if (this.alphaToCoverage !== coverage) {
    this.alphaToCoverage = coverage;
    this.needsUpdate = true;
  }
}

function treeMaterial(
  assets: SceneAssets,
  source: MeshLambertMaterial,
  motion: TreeMotion,
  crown: ReturnType<typeof crownNormals> | undefined,
  site?: TreeGround,
  vineSkin?: ReturnType<typeof treeVineSkin>,
) {
  const base = staticMaterialParameters(source);
  const material = crown
    ? new MeshPhysicalMaterial({
        ...base,
        name: "Leaf canopy",
        ...treeFinish.foliage,
      })
    : new MeshPhysicalMaterial({
        ...base,
        ...treeFinish.bark,
        ...(vineSkin
          ? {
              map: null,
              normalMap: vineSkin.normal,
              vertexColors: true,
              specularIntensity: 0.17,
              name: "Climbing wood",
            }
          : { name: "Oldwood bark" }),
      });
  trackWeatherMaterial(material);
  const form = motion.kind;
  const directional = crown
    ? "leafSun"
    : form === "wood" && !vineSkin
      ? "barkSun"
      : undefined;
  const weathering =
    form === "wood" && !vineSkin
      ? {
          barkWeatherMap: { value: null as Texture | null },
          barkDepositVolume: { value: null as Data3DTexture | null },
        }
      : undefined;
  const updateWeathering = weathering
    ? (source?: string) => {
        const url =
          source && material.normalMap && material.roughnessMap
            ? barkWeatheringUrl(source)
            : undefined;
        const maps = barkWeatheringMaps(assets, url);
        weathering.barkWeatherMap.value = maps?.detail ?? null;
        weathering.barkDepositVolume.value = maps?.volume ?? null;
      }
    : undefined;
  material.customProgramCacheKey = () =>
    `dts-tree-${form}-${!!site}-${!!vineSkin}-${!!motion.vineFibers}-${!!weathering?.barkWeatherMap.value}`;
  material.onBeforeCompile = (shader) => {
    applyTreeMotion(shader, motion);
    injectStaticLighting(
      shader,
      source.userData.shapeLight ?? defaultShapeLightUniforms,
      directional,
    );
    if (form === "wood") {
      site?.injectRootPaint(shader, !!vineSkin);
      if (vineSkin) injectVineSkin(shader, vineSkin);
      else {
        // Three keeps a material's latest uniform table when reusing a cached
        // program. Give weathered and plain bark the same live bindings.
        Object.assign(shader.uniforms, weathering);
        injectBarkRelief(shader, !!weathering?.barkWeatherMap.value);
      }
    } else if (form === "branch") {
      // Fine terminal forks occupy only a few pixels. Match the weathered
      // parent wood while keeping their normal and roughness lookup cheap.
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "color_fragment",
        `
        #ifdef USE_ROUGHNESSMAP
        float twigValue=dot(diffuseColor.rgb,vec3(0.2126,0.7152,0.0722));
        diffuseColor.rgb=1.09*mix(diffuseColor.rgb,twigValue*vec3(1.13,1.04,0.94),0.12);
        #endif`,
      );
    }
    if (crown) {
      shader.fragmentShader = replaceChunk(
        shader.fragmentShader,
        "alphatest_fragment",
        `
        #if defined(USE_ALPHATEST) && defined(ALPHA_TO_COVERAGE)
          float edge = clamp(0.5*fwidth(diffuseColor.a), 0.20, 0.44);
          diffuseColor.a = smoothstep(alphaTest-edge, alphaTest+edge, diffuseColor.a);
          if (diffuseColor.a == 0.0) discard;
        #else
          #include <alphatest_fragment>
        #endif`,
      );
      injectLeafSurface(
        shader,
        true,
        form === "plant"
          ? "plant"
          : form === "twigCard"
            ? "twigs"
            : form === "twigs" || form === "rosette"
              ? form
              : "spray",
        true,
      );
      shader.uniforms.treeWorldSunDir = { value: shapeSunWorldDir };
      Object.assign(shader.uniforms, crown);
      shader.vertexShader = insertAfterChunk(
        shader.vertexShader,
        "common",
        `uniform vec3 treeCenter, treeInvRadius, treeWorldSunDir;
         varying vec3 vCrownOffset; varying vec2 vCrownProjection;`,
      );
      shader.vertexShader = insertAfterChunk(
        shader.vertexShader,
        "beginnormal_vertex",
        `
        vec3 radial = (position - treeCenter) * treeInvRadius;
        vCrownOffset = radial;
        // A row vector times the inverse-transpose normalMatrix takes a view
        // direction back into local space, including nonuniform mission scale.
        vec3 sunRay = (mat3(viewMatrix)*treeWorldSunDir) * normalMatrix * treeInvRadius;
        vec3 skyRay = viewMatrix[1].xyz * normalMatrix * treeInvRadius;
        vCrownProjection = vec2(dot(radial,normalize(sunRay)),dot(radial,normalize(skyRay)));`,
      );
    }
    injectRainWetness(shader, crown ? "foliage" : "bark");
  };
  return { material, updateWeathering };
}

export function installModernTree(
  engine: GameEngine,
  scene: DTSShape,
  parts: TreeMeshParts,
  maps: TreeSurfaceMaps,
  site?: TreeGround,
) {
  const breeze = acquireFoliageWind(engine);
  const original = new Map<
    Mesh,
    {
      material: Mesh["material"];
      castShadow: boolean;
      receiveShadow: boolean;
      customDepthMaterial?: Material;
    }
  >();
  const owned = new Set<Material>(),
    surfaceCleanups: (() => void)[] = [];
  const details: { native: Material[]; meshes: Mesh[] }[] = [];
  const skins = scene.data.materials.map((m) =>
    normalizePath(m.name).toLowerCase(),
  );
  const roles = skins.map(maps.role);
  const woodSlot = roles.indexOf("wood");
  const twigSlot = roles.indexOf("twigs");
  const leafBindings: (() => void)[] = [];
  const compatiblePaints = () =>
    skins.every(
      (skin, slot) =>
        !hasBakedTreePaint(roles[slot]) || !!maps.paintSource(skin),
    );
  let compatible = compatiblePaints();
  const select = (detail: (typeof details)[number]) => {
    for (const child of detail.meshes) child.visible = compatible;
    for (const material of detail.native) material.visible = !compatible;
  };
  const stopTextures = maps.onChange(() => {
    compatible = compatiblePaints();
    details.forEach(select);
    leafBindings.forEach((bind) => bind());
  });
  const replacedCrowns = new Set<DTSMesh>();
  const bindCrownGeometry = (mesh: DTSMesh, build: () => BufferGeometry) => {
    const selectGeometry = () => {
      if (compatible) {
        if (replacedCrowns.has(mesh)) return;
        mesh.setStaticGeometryOverride(build());
        replacedCrowns.add(mesh);
      } else if (replacedCrowns.delete(mesh)) {
        mesh.setStaticGeometryOverride();
      }
    };
    selectGeometry();
    leafBindings.push(selectGeometry);
  };
  const stopMeshes = observeVisibleDTSMeshes(scene, (mesh, binding, used) => {
    const sourceTable = mesh.material,
      native: Material[] = [],
      children: Mesh[] = [];
    const obj = scene.data.objects[binding.objectIndex];
    const high = scene.data.meshes[obj.startMeshIndex],
      crown = crownNormals(high.bounds);
    const lod = Math.min(...binding.detailIndices);
    const batch = mesh instanceof DTSStaticMeshBatch ? mesh : undefined;
    const crownMesh = parts.get(treeMeshKey("crown", lod, [binding]));
    const plantMesh = parts.get(treeMeshKey("plant", lod, [binding]));
    const height = treeHeightRow(
      scene.data,
      mesh instanceof DTSStaticMeshBatch ? undefined : obj.nodeIndex,
    );
    const motion = (kind: TreeMotion["kind"]): TreeMotion => ({
      kind,
      wind: breeze.wind,
      height,
      bend: [0.9, 0.76, 0.45, 0.2][lod] ?? 0,
    });
    const rounded =
      !!crownMesh &&
      mesh instanceof DTSMesh &&
      lod < 2 &&
      !!used?.size &&
      [...used].every((i) => roles[i] === "crown");
    const firstRole = used?.size ? roles[[...used][0]] : undefined;
    const middleFork =
      !!crownMesh &&
      mesh instanceof DTSMesh &&
      lod === 1 &&
      !!binding.source.sorted &&
      used?.size === 1 &&
      firstRole === "twigs";
    const twigMotion = middleFork ? "twigCard" : "twigs";
    const sprayMotion = rounded
      ? "crown"
      : used?.size === 1 && firstRole === "plant"
        ? "plant"
        : "spray";
    // All drawable materials on a sorted canopy belong to the same visual object.
    const surface = (
      source: MeshLambertMaterial,
      slot: number,
      m: TreeMotion,
      leaf: boolean,
    ) => {
      const skin = skins[slot];
      const paintSource = () => maps.paintSource(skin);
      const { material: mat, updateWeathering } = treeMaterial(
        engine.sceneAssets,
        source,
        m,
        leaf ? crown : undefined,
        site,
      );
      const atlas = m.kind === "crown" || m.kind === "rosette";
      if (leaf) {
        const bind = () => {
          if (atlas) {
            const canopy = compatible ? maps.canopyMaps(skin) : undefined;
            mat.map = canopy?.color ?? source.map;
            mat.normalMap = canopy?.relief ?? null;
          } else {
            const paint = compatible ? paintSource() : undefined;
            mat.map = paint
              ? treeLeafColor(
                  engine.sceneAssets,
                  paint,
                  source.map?.anisotropy ?? 1,
                )
              : source.map;
          }
          const rebuiltPlant = roles[slot] === "plant" && !!plantMesh;
          mat.vertexColors =
            compatible && (atlas || rebuiltPlant) ? true : source.vertexColors;
          mat.transparent = compatible
            ? source.opacity < 0.99
            : source.transparent;
          mat.depthWrite = compatible ? !mat.transparent : source.depthWrite;
          mat.alphaTest =
            compatible && !mat.transparent ? 0.44 : source.alphaTest;
          mat.alphaToCoverage = compatible && !mat.transparent;
          mat.onBeforeRender = compatible
            ? selectLeafSamples
            : source.onBeforeRender;
          mat.needsUpdate = true;
          mat.side =
            ((m.kind === "crown" || m.kind === "twigCard" || rebuiltPlant) &&
              compatible) ||
            m.kind === "rosette"
              ? DoubleSide
              : source.side;
          // A thin twig card can face away from the light even when DTS
          // chose its winding for the camera. Either side blocks sunlight.
          mat.shadowSide = compatible ? DoubleSide : source.shadowSide;
        };
        bind();
        leafBindings.push(bind);
      }
      owned.add(mat);
      if (!atlas) {
        const stop = maps.add(skin, mat, updateWeathering);
        if (stop) surfaceCleanups.push(stop);
      }
      surfaceCleanups.push(bindOutdoorSky(engine, mat));
      return mat;
    };
    const replace = (source: Material, slot: number) => {
      const role = roles[slot];
      if (
        !(source instanceof MeshLambertMaterial) ||
        !source.map ||
        !hasBakedTreePaint(role) ||
        (used && !used.has(slot))
      )
        return source;
      const wood = role === "wood";
      const mat = surface(
        source,
        slot,
        motion(wood ? "wood" : role === "twigs" ? twigMotion : sprayMotion),
        !wood,
      );
      native.push(mat);
      return mat;
    };
    const result = Array.isArray(sourceTable)
      ? sourceTable.map(replace)
      : replace(sourceTable, binding.materialIndex);
    if (!native.length) return;
    original.set(mesh, {
      material: sourceTable,
      castShadow: mesh.castShadow,
      receiveShadow: mesh.receiveShadow,
      customDepthMaterial: mesh.customDepthMaterial,
    });
    mesh.material = result;
    mesh.receiveShadow = true;
    const attach = (
      g: BufferGeometry,
      mat: Material | Material[],
      m: TreeMotion,
      name: string,
      transform?: Matrix4,
    ) => {
      const child = new Mesh(g, mat);
      child.name = name;
      child.receiveShadow = true;
      child.raycast = () => {};
      child.matrixAutoUpdate = false;
      if (transform) child.matrix.copy(transform);
      if (m.vineFibers) child.userData.castsShadow = false;
      else {
        child.customDepthMaterial = treeDepthMaterial(m);
        owned.add(child.customDepthMaterial);
      }
      attachFrozen(mesh, child);
      children.push(child);
      return child;
    };
    if (
      sourceTable instanceof MeshLambertMaterial &&
      roles[binding.materialIndex] === "wood"
    ) {
      const g = treeWoodMesh(engine.sceneAssets, parts, lod, binding, batch);
      if (!g) return;
      const m = motion("wood");
      mesh.customDepthMaterial = treeDepthMaterial(m);
      owned.add(mesh.customDepthMaterial);
      const mat = surface(sourceTable, binding.materialIndex, m, false);
      mat.vertexColors = true;
      let finish: Material | Material[] = mat;
      const vine = g.groups.length
        ? treeVineSkin(engine.sceneAssets)
        : undefined;
      if (g.groups.length) {
        const { material: liana } = treeMaterial(
          engine.sceneAssets,
          sourceTable,
          m,
          undefined,
          site,
          vine,
        );
        owned.add(liana);
        surfaceCleanups.push(bindOutdoorSky(engine, liana));
        finish = [mat, liana];
      }
      const wood = attach(g, finish, m, "Rooted Oldwood");
      if (lod < 2) {
        const bindings = batch?.bindings ?? [binding];
        for (const [index, bound] of bindings.entries()) {
          const local = batch?.restTransforms[index];
          if (site?.trunkObjectIndex === bound.objectIndex)
            surfaceCleanups.push(site.bindRoots(wood, local));
          const fibers = parts.get(treeMeshKey("fibers", lod, [bound]));
          if (!fibers) continue;
          const fiberMotion: TreeMotion = {
            ...m,
            vineFibers: true,
            height: treeHeightRow(
              scene.data,
              scene.data.objects[bound.objectIndex].nodeIndex,
            ),
          };
          const { material: dryFiber } = treeMaterial(
            engine.sceneAssets,
            sourceTable,
            fiberMotion,
            undefined,
            site,
            vine,
          );
          dryFiber.vertexColors = true;
          owned.add(dryFiber);
          surfaceCleanups.push(bindOutdoorSky(engine, dryFiber));
          attach(
            treeVineFiberGeometry(engine.sceneAssets, fibers),
            dryFiber,
            fiberMotion,
            "Vine fibers",
            local,
          );
        }
      }
    } else if (
      Array.isArray(sourceTable) &&
      used?.size &&
      binding.source.sorted
    ) {
      const sparse = firstRole === "twigs";
      // The dense stock crowns are folded surfaces. Their interior vertices,
      // UV direction and per-face paintings determine the droop of each bough.
      mesh.castShadow = true;
      mesh.customDepthMaterial = treeDepthMaterial(
        motion(sparse ? twigMotion : sprayMotion),
      );
      owned.add(mesh.customDepthMaterial);
      if (firstRole === "plant") {
        if (plantMesh && mesh instanceof DTSMesh)
          bindCrownGeometry(mesh, () => plantMesh);
        return;
      }
      if (crownMesh && mesh instanceof DTSMesh)
        bindCrownGeometry(mesh, () => crownMesh);
      const bark = sourceTable[woodSlot],
        paint = sourceTable[twigSlot];
      const forkWood = parts.get(treeMeshKey("fork-wood", lod, [binding]));
      const forkLeaves = parts.get(treeMeshKey("fork-leaves", lod, [binding]));
      if (
        forkWood &&
        forkLeaves &&
        bark instanceof MeshLambertMaterial &&
        paint instanceof MeshLambertMaterial &&
        bark.map &&
        paint.map
      ) {
        // The GLB parts cover this card. Keep its current geometry fixed
        // while hidden so DTS can skip per-camera sorting.
        if (mesh instanceof DTSMesh)
          bindCrownGeometry(mesh, () => mesh.geometry);
        const branchMotion = motion("branch");
        const wood = surface(bark, woodSlot, branchMotion, false);
        if (wood instanceof MeshStandardMaterial)
          wood.normalScale.setScalar(0.35);
        attach(forkWood, wood, branchMotion, "Oldwood forks");
        const leafMotion = motion("rosette");
        const tips = surface(paint, twigSlot, leafMotion, true);
        attach(forkLeaves, tips, leafMotion, "Terminal leaf clusters");
      }
    }
    if (children.length) {
      const detail = { native, meshes: children };
      details.push(detail);
      select(detail);
    }
  });
  engine.invalidate();
  return () => {
    stopMeshes();
    stopTextures();
    for (const mesh of replacedCrowns) mesh.setStaticGeometryOverride();
    breeze.release();
    surfaceCleanups.forEach((stop) => stop());
    for (const detail of details)
      for (const child of detail.meshes) child.removeFromParent();
    for (const [mesh, state] of original) Object.assign(mesh, state);
    owned.forEach((mat) => mat.dispose());
    engine.invalidate();
  };
}
