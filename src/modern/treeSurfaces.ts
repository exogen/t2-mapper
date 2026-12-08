import { loadSurfaceTexture } from "../assets/compressedTextures";
import { loadBitmapTextureInstance } from "../assets/bitmapTextures";
import {
  BasicDepthPacking,
  ClampToEdgeWrapping,
  DoubleSide,
  type MeshDepthMaterial,
  type MeshStandardMaterial,
  ShaderLib,
  ShaderMaterial,
  type Texture,
  UniformsUtils,
} from "three";
import { loadHtmlTexture } from "../assets/htmlTextures";
import {
  loadRenderProfile,
  type TreePaintRole,
} from "../assets/renderProfiles";
import type { SceneAssets } from "../assets/sceneAssets";
import {
  optionalTextureUrl,
  surfaceMapUrl,
  textureCompanionUrl,
  textureToUrl,
} from "../loaders";
import { createLogger } from "../logger";
import {
  insertAfterChunk,
  insertBeforeChunk,
  replaceChunk,
  type ShaderSource,
} from "../shaderUtils";
import { sharedNoiseVolume, setupTexture } from "../textureUtils";
import type { GameEngine } from "../engine/gameEngine";
import { retainGpuResource } from "../engine/sharedGpuResources";
import type { DTSShape } from "../dts/dtsModel";
import { observeVisibleDTSMeshes } from "../dts/dtsScene";
import { DTSMaterialFlags } from "../dts/dtsTypes";
import { normalizePath } from "../stringUtils";
import { injectBarkRelief } from "./barkReliefShader";
import type { ShapeSurfacePreset } from "./staticSurface";

export const treeFinish = {
  bark: { roughness: 0.97, specularIntensity: 0 },
  foliage: { roughness: 0.94, specularIntensity: 0.18 },
};

const log = createLogger("ModernTrees");
function treeTile(
  assets: SceneAssets,
  url: string | undefined,
  noColorSpace: boolean,
) {
  if (!url) return;
  const cache = assets.cache<string, Texture>(treeTile, (t) => t.dispose());
  let texture = cache.get(url);
  if (!texture) {
    texture = setupTexture(
      loadBitmapTextureInstance(url, undefined, [], assets),
      { anisotropy: 4, noColorSpace },
    );
    cache.set(url, texture);
  }
  return texture;
}

export function barkWeatheringUrl(albedo: string) {
  return textureCompanionUrl(albedo, ".weathering.webp");
}

export function barkWeatheringMaps(assets: SceneAssets, url?: string) {
  const detail = treeTile(assets, url, true);
  if (detail) return { volume: sharedNoiseVolume(assets), detail };
}

export function treeVineSkin(assets: SceneAssets) {
  const wood = treeTile(
    assets,
    optionalTextureUrl("textures/trees/vine-skin.webp"),
    false,
  );
  if (wood) {
    const normal =
      treeTile(
        assets,
        optionalTextureUrl("textures/trees/vine-normal.webp"),
        true,
      ) ?? null;
    return { wood, normal };
  }
}

// The tangent-space tile follows the grain around bends. Fuzzy patches
// soften the underlying cork and add their own much shallower surface relief.
export function injectVineSkin(
  shader: ShaderSource,
  skin: NonNullable<ReturnType<typeof treeVineSkin>>,
) {
  shader.uniforms.vineSkinMap = { value: skin.wood };
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    "varying vec2 vVineUv;",
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "begin_vertex",
    "vVineUv=uv;",
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    "varying vec2 vVineUv; uniform sampler2D vineSkinMap; vec4 vineSkin, vineDetail; float felt, napHeight;",
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "map_fragment",
    `
    vec2 vineDx=dFdx(vVineUv), vineDy=dFdy(vVineUv);
    felt=0.; napHeight=0.;
    vineDetail=vec4(.5,.5,1.,.42);
    if(vVineUv.x<0.) {
      vineSkin=vec4(.155,.130,.102,.32);
    } else {
      vineSkin=textureGrad(vineSkinMap,vVineUv,vineDx,vineDy);
      #ifdef USE_NORMALMAP_TANGENTSPACE
        vec4 detail=textureGrad(normalMap,vNormalMapUv,vineDx,vineDy);
        if(detail.b>0.) vineDetail=detail;
      #endif
      felt=smoothstep(.18,.64,vColor.r-vColor.b);
      if(felt>0.) {
        float nap=vineDetail.a;
        napHeight=felt*(nap-.42);
        vineSkin.rgb=mix(vineSkin.rgb,vec3(.118,.094,.075)*(.29+1.8*nap),.87*felt);
        vineSkin.a=mix(vineSkin.a,.21+.28*nap,felt);
      }
    }
    diffuseColor.rgb*=vineSkin.rgb;`,
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "roughnessmap_fragment",
    "float roughnessFactor=0.96-0.16*smoothstep(0.40,0.65,vineSkin.a);",
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "normal_fragment_maps",
    `
    #ifdef USE_NORMALMAP_TANGENTSPACE
    if(vVineUv.x>=0.) {
      vec2 xy=vineDetail.rg*2.-1.;
      vec3 cork=vec3(xy,sqrt(max(.0001,1.-dot(xy,xy))));
      cork.xy*=normalScale*(1.-.80*felt);
      normal=normalize(tbn*cork);
    }
    #endif
    vec3 dx=dFdx(-vViewPosition),dy=dFdy(-vViewPosition);
    vec2 napGradient=vec2(dFdx(napHeight),dFdy(napHeight));
    if(felt>0.) {
      vec3 a=cross(dy,normal),b=cross(normal,dx);
      float det=dot(dx,a);
      normal=normalize(normal-.004*sign(det)*(a*napGradient.x+b*napGradient.y)/max(abs(det),1e-8));
    }`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "lights_fragment_end",
    `float skyExposure=dot(normal-nonPerturbedNormal,viewMatrix[1].xyz);
     reflectedLight.indirectDiffuse*=clamp(1.+.60*skyExposure,.73,1.33)*vineDetail.b;
     reflectedLight.indirectSpecular*=vineDetail.b;`,
  );
}
export function hasBakedTreePaint(role: TreePaintRole | undefined) {
  return (
    role === "wood" || role === "crown" || role === "twigs" || role === "plant"
  );
}

function leafReliefUrl(albedo: string) {
  return (
    textureCompanionUrl(albedo, ".relief.webp") ??
    textureCompanionUrl(albedo, ".relief.png")
  );
}

function canopyMaps(assets: SceneAssets, source: string, atlas?: string) {
  const local = textureCompanionUrl(source, ".canopy.webp");
  if (!local && !atlas) return;
  const maps = {
    color: treeTile(
      assets,
      local ?? optionalTextureUrl(`${atlas}.webp`),
      false,
    ),
    relief: treeTile(
      assets,
      local
        ? textureCompanionUrl(source, ".canopy-relief.webp")
        : optionalTextureUrl(`${atlas}-relief.webp`),
      true,
    ),
  };
  for (const tile of [maps.color, maps.relief])
    if (tile) tile.wrapS = tile.wrapT = ClampToEdgeWrapping;
  return maps;
}

export function treeLeafColor(
  assets: SceneAssets,
  albedo: string,
  anisotropy: number,
) {
  const modern =
    textureCompanionUrl(albedo, ".basecolor.webp") ??
    textureCompanionUrl(albedo, ".basecolor.png");
  const url = modern ?? albedo;
  const cache = assets.cache<string, Texture>(treeLeafColor, (texture) =>
    texture.dispose(),
  );
  const key = url + "@" + anisotropy;
  let texture = cache.get(key);
  if (!texture) {
    texture = setupTexture(
      loadBitmapTextureInstance(url, undefined, modern ? [albedo] : [], assets),
      { anisotropy },
    );
    texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
    cache.set(key, texture);
  }
  return texture;
}

// One set of immutable data maps per original painting across the forest.
function surfaceMaps(
  engine: GameEngine,
  assets: SceneAssets,
  source: string,
  role: TreePaintRole,
  anisotropy: number,
) {
  if (role === "plant") {
    const relief = treeTile(assets, leafReliefUrl(source), true);
    if (relief) relief.wrapS = relief.wrapT = ClampToEdgeWrapping;
    return Promise.resolve([relief ?? null]);
  }
  const urls =
    role === "wood"
      ? [surfaceMapUrl(source, "normal"), surfaceMapUrl(source, "roughness")]
      : [leafReliefUrl(source)];
  const key = JSON.stringify([anisotropy, role, urls]);
  const cache = assets.cache<string, Promise<(Texture | null)[]>>(
    surfaceMaps,
    (pending) =>
      void pending.then((textures) => textures.forEach((t) => t?.dispose())),
  );
  let pending = cache.get(key);
  if (!pending) {
    pending = Promise.all(
      urls.map((url) =>
        url
          ? loadSurfaceTexture(
              url,
              engine.currentHost?.renderer,
              assets,
              anisotropy,
              (image) => loadHtmlTexture(image, assets),
            )
          : null,
      ),
    )
      .then((sources) =>
        assets.disposed
          ? []
          : sources.map((source) => {
              if (!source) return null;
              // Sampler settings belong to this variant. Decoded pixels are shared.
              return setupTexture(source.clone(), {
                anisotropy,
                noColorSpace: true,
              });
            }),
      )
      .catch((error: unknown) => {
        cache.delete(key);
        if (!assets.disposed)
          log.warn("Could not load %s relief: %o", source, error);
        return [];
      });
    cache.set(key, pending);
  }
  return pending;
}

/** Texture metadata follows the exact resolved albedo, including overrides.
 * Authored shape roles determine which paint layouts are compatible with the UVs. */
export function createTreeSurfaceMaps(
  engine: GameEngine,
  anisotropy: number,
  roles: ReadonlyMap<string, TreePaintRole>,
) {
  const sources = new Map<string, string>();
  const atlases = new Map<string, string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    listeners.forEach((listener) => listener());
    engine.invalidate();
  };
  const assets = engine.sceneAssets;
  const bakedRoles = [...roles].filter(([, role]) => hasBakedTreePaint(role));
  const watchSources = () => {
    let active = true;
    let changed = false;
    const requests = bakedRoles.flatMap(([name, expected]) => {
      const source = textureToUrl(name);
      if (sources.get(name) === source) return [];
      changed = sources.delete(name) || changed;
      atlases.delete(name);
      const profile = loadRenderProfile(source, assets);
      return profile
        ? [
            profile.then((value) => ({
              name,
              source,
              atlas: value?.canopyAtlas,
              compatible: value?.treePaint === expected,
            })),
          ]
        : [];
    });
    if (changed) notify();
    if (requests.length)
      void Promise.all(requests).then((results) => {
        if (!active) return;
        let receivedPaint = false;
        for (const { name, source, compatible, atlas } of results) {
          if (compatible) {
            sources.set(name, source);
            if (atlas) atlases.set(name, atlas);
            receivedPaint = true;
          }
        }
        if (receivedPaint) notify();
      });
    return () => {
      active = false;
    };
  };
  const stopWatching = bakedRoles.length
    ? assets.bindTextures(() => {
        // Metadata and compatible maps are immutable by URL and shared across
        // texture refreshes. Check precedence with the new settings before using them.
        return watchSources();
      })
    : undefined;
  function bindGroup(name: string, role: TreePaintRole) {
    let source: string | undefined;
    let generation = 0;
    let maps: (Texture | null)[] = [];
    type MaterialBinding = {
      roughness: number;
      update?: (source?: string) => void;
    };
    const materials = new Map<MeshStandardMaterial, MaterialBinding>();
    const apply = (
      material: MeshStandardMaterial,
      { roughness, update }: MaterialBinding,
    ) => {
      const normal = maps[0] ?? null;
      let changed = material.normalMap !== normal;
      material.normalMap = normal;
      if (role === "wood") {
        const roughnessMap = maps[1] ?? null;
        changed ||= material.roughnessMap !== roughnessMap;
        material.roughnessMap = roughnessMap;
        material.roughness = roughnessMap ? 1 : roughness;
      }
      update?.(source);
      if (changed) material.needsUpdate = true;
    };
    const refresh = () => {
      const next = sources.get(name);
      if (next === source) return;
      source = next;
      const request = ++generation;
      maps = [];
      materials.forEach((binding, material) => apply(material, binding));
      if (!next) return;
      void surfaceMaps(engine, assets, next, role, anisotropy).then(
        (loaded) => {
          if (generation !== request || assets.disposed) return;
          maps = loaded;
          materials.forEach((binding, material) => apply(material, binding));
          engine.invalidate();
        },
      );
    };
    listeners.add(refresh);
    refresh();
    return {
      add(material: MeshStandardMaterial, update?: (source?: string) => void) {
        const binding = { roughness: material.roughness, update };
        materials.set(material, binding);
        apply(material, binding);
        return () => {
          materials.delete(material);
        };
      },
      dispose() {
        generation++;
        listeners.delete(refresh);
        materials.clear();
      },
    };
  }
  const groups = new Map<string, ReturnType<typeof bindGroup>>();
  function add(
    name: string,
    material: MeshStandardMaterial,
    update?: (source?: string) => void,
  ) {
    const role = roles.get(name);
    if (!role || !hasBakedTreePaint(role)) return;
    let group = groups.get(name);
    if (!group) {
      group = bindGroup(name, role);
      groups.set(name, group);
    }
    return group.add(material, update);
  }
  return {
    add,
    role: (name: string) => roles.get(name),
    canopyMaps(name: string) {
      const source = sources.get(name);
      return source ? canopyMaps(assets, source, atlases.get(name)) : undefined;
    },
    paintSource: (name: string) => sources.get(name),
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    preset(
      name: string,
      companionRequired = false,
    ): ShapeSurfacePreset | undefined {
      const role = roles.get(name);
      if (!role || role === "plant") return;
      const kind = role === "bark" || role === "wood" ? "bark" : "foliage";
      const barkRelief = role === "wood";
      const bind = hasBakedTreePaint(role) && !companionRequired;
      return {
        key: `${kind}-${barkRelief}-${bind}`,
        physical: treeFinish[kind],
        lighting: barkRelief
          ? "barkSun"
          : kind === "foliage"
            ? "leafSun"
            : undefined,
        wetness: kind,
        bind: bind ? (material) => add(name, material) : undefined,
        mapCompanions: !bind,
        inject(shader) {
          if (barkRelief) injectBarkRelief(shader);
          if (kind === "foliage")
            injectLeafSurface(shader, true, undefined, bind);
        },
      };
    },
    dispose() {
      stopWatching?.();
      groups.forEach((group) => group.dispose());
      groups.clear();
      sources.clear();
      listeners.clear();
    },
  };
}
export type TreeSurfaceMaps = ReturnType<typeof createTreeSurfaceMaps>;

const canopyDepth = new WeakMap<GameEngine, ShaderMaterial>();
function getCanopyDepth(engine: GameEngine) {
  const shared = canopyDepth.get(engine);
  if (shared) return shared;
  const depth = new ShaderMaterial({
    vertexShader: ShaderLib.depth.vertexShader,
    fragmentShader: insertAfterChunk(
      ShaderLib.depth.fragmentShader,
      "alphatest_fragment",
      "if (diffuseColor.a < 0.35) discard;",
    ),
    defines: { DEPTH_PACKING: BasicDepthPacking },
    uniforms: UniformsUtils.clone(ShaderLib.depth.uniforms),
  });
  depth.userData.lightningFoliage = true;
  depth.addEventListener("dispose", () => canopyDepth.delete(engine));
  canopyDepth.set(engine, depth);
  return depth;
}

/** Use a cutout silhouette for declared leaves in lightning shadow draws. */
export function bindNativeCanopyDepth(
  engine: GameEngine,
  scene: DTSShape,
  roles: ReadonlyMap<string, TreePaintRole>,
) {
  const foliage = scene.data.materials.map((m) => {
    const role = roles.get(normalizePath(m.name).toLowerCase());
    return (
      !!(m.flags & DTSMaterialFlags.Translucent) &&
      (role === "foliage" || role === "crown" || role === "twigs")
    );
  });
  if (!foliage.some(Boolean)) return;
  const depth = getCanopyDepth(engine);
  const release = retainGpuResource(depth);
  const restore: (() => void)[] = [];
  const stop = observeVisibleDTSMeshes(scene, (mesh, binding, used) => {
    const leaves = used
      ? used.size > 0 && [...used].every((i) => foliage[i])
      : foliage[binding.materialIndex];
    if (!leaves || mesh.customDepthMaterial) return;
    const before = mesh.onBeforeShadow;
    mesh.customDepthMaterial = depth;
    mesh.onBeforeShadow = function (...args) {
      before.apply(this, args);
      // Three selects the current DTS paint and winding for each group.
      const [, , , shadowCamera, , drawMaterial] = args;
      const map = (drawMaterial as MeshDepthMaterial).map;
      depth.depthWrite = depth.colorWrite =
        !!map && !!shadowCamera.userData.lightning;
      depth.side = DoubleSide;
      depth.uniforms.map.value = map;
      if (map) {
        if (map.matrixAutoUpdate) map.updateMatrix();
        depth.uniforms.mapTransform.value.copy(map.matrix);
      }
      depth.uniformsNeedUpdate = true;
    };
    restore.push(() => {
      mesh.onBeforeShadow = before;
      mesh.customDepthMaterial = undefined;
    });
  });
  return () => {
    stop();
    for (const reset of restore) reset();
    release();
  };
}

/** A thin diffuse sheet. Direct transmission uses the shadowed incident light.
 * The opposite sky hemisphere supplies diffuse transmission even in sun shadow. */
export function injectLeafSurface(
  shader: ShaderSource,
  physical: boolean,
  crown?: "spray" | "plant" | "twigs" | "rosette",
  packed = true,
) {
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `
    vec3 leafTransmittance, leafFace;
    vec2 canopyVisibility;
    ${crown ? "varying vec3 vCrownOffset; varying vec2 vCrownProjection;" : ""}
  `,
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "normal_fragment_maps",
    `
      // A sorted DTS spray draws the same vertices with both windings. Its
      // shared vertex normal cannot tell which face the viewer is looking at.
      vec3 posX = dFdx(-vViewPosition), posY = dFdy(-vViewPosition);
      vec3 plane = cross(posX,posY);
      vec3 eyeDir = isOrthographic ? vec3(0.,0.,1.) : normalize(vViewPosition);
      leafFace = dot(plane,plane)>1.e-20 ? normalize(plane) : normal;
      if (dot(leafFace,eyeDir)<0.) leafFace = -leafFace;
      vec3 smoothFace = dot(normal,leafFace)<0. ? -normal : normal;
      normal = normalize(mix(leafFace,smoothFace,0.35*smoothstep(0.45,0.85,dot(smoothFace,leafFace))));
      ${
        packed
          ? `
      #ifdef USE_NORMALMAP_TANGENTSPACE
        vec4 leafRelief = ${crown === "plant" ? "vNormalMapUv.y > 1.5 ? vec4(0.5,0.5,0.28,0.68) :" : ""} texture2D(normalMap, vNormalMapUv);
        vec2 slope = leafRelief.rg * 2.0 - 1.0;
        vec2 uvX = dFdx(vNormalMapUv), uvY = dFdy(vNormalMapUv);
        vec3 alongY = cross(posY,normal), alongX = cross(normal,posX);
        vec3 tangent = alongY*uvX.x + alongX*uvY.x;
        vec3 bitangent = alongY*uvX.y + alongX*uvY.y;
        float scale = inversesqrt(max(1.e-20, max(dot(tangent,tangent),dot(bitangent,bitangent))));
        normal = normalize((tangent*slope.x + bitangent*slope.y)*scale +
          normal*sqrt(max(0.001,1.0-dot(slope,slope))));
        float stem = ${crown === "rosette" ? "0.0" : "saturate((128.0-leafRelief.a*255.0)/64.0)"};
        if (stem > 0.0) {
          float axisX = leafRelief.b*2.0-1.0;
          vec2 along = vec2(axisX, -sqrt(max(0.0, 1.0-axisX*axisX)));
          // Invert the UV Jacobian up to scale. Its sign also orients "across"
          // correctly on the reverse of the card and on mirrored UV islands.
          vec3 axis = posX*(along.x*uvY.y-along.y*uvY.x)
                    + posY*(along.y*uvX.x-along.x*uvX.y);
          vec3 across = cross(eyeDir,axis);
          if (dot(across,across) > 1.e-20) {
            across = normalize(across);
            vec3 front = normalize(cross(axis,across));
            float tilt = clamp(dot(slope,vec2(-along.y,along.x)),-0.95,0.95);
            vec3 woodNormal = front*sqrt(1.0-tilt*tilt) + across*tilt;
            normal = normalize(mix(normal,woodNormal,stem));
          }
          // Match the reddish Oldwood plates, retaining grain and dark cracks.
          // Apply the correction to reflectance so a shadow still shades the wood.
          vec3 barkPigment = diffuseColor.rgb*vec3(1.12,1.16,1.19)
                           + diffuse*vec3(0.012,0.007,0.007);
          diffuseColor.rgb = mix(diffuseColor.rgb,barkPigment,stem);
        }
      #else
        #include <normal_fragment_maps>
      #endif`
          : "#include <normal_fragment_maps>"
      }
      ${
        crown === "plant"
          ? `
      #ifdef USE_MAP
        if (vMapUv.y > 1.5) { normal = smoothFace; leafFace = smoothFace; }
      #endif`
          : ""
      }`,
  );
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "emissivemap_fragment",
    `
    ${
      crown
        ? `
      // Ray length from the shaded point to the edge of the crown, measured
      // in unit-ellipsoid space. Project the corners first and interpolate
      // position so the middle of a wide card can still be inside the crown.
      float radiusSq = dot(vCrownOffset,vCrownOffset);
      vec2 h = vCrownProjection * inversesqrt(max(1.0,radiusSq));
      vec2 path = sqrt(max(vec2(0.0),vec2(1.0-min(radiusSq,1.0))+h*h))-h;
      canopyVisibility = exp2(-path * ${crown === "spray" || crown === "plant" ? "vec2(0.66,0.38)" : "vec2(0.38,0.23)"});
    `
        : "canopyVisibility = vec2(1.0);"
    }
      float leafPigment = smoothstep(0.90,1.30,diffuseColor.g/max(diffuseColor.r,0.001));
      float thinness = 0.67*leafPigment;
      ${
        packed
          ? `#ifdef USE_NORMALMAP_TANGENTSPACE
        thinness = saturate((leafRelief.a*255.0-128.0)/127.0);
        // Only leaves need the crown's extra layer of diffuse occlusion.
        // Wood on both sides of the mesh-to-card joint receives scene shadows.
        canopyVisibility = mix(canopyVisibility,vec2(1.0),stem);
      #endif`
          : ""
      }
    // The stock paintings include dark lighting. A separately tinted transmission
    // color estimates the shorter optical path through a single blade.
    leafTransmittance = thinness * ${crown ? "mix(diffuseColor.rgb,sqrt(diffuseColor.rgb),.68)" : "sqrt(diffuseColor.rgb)"} * vec3(0.41,0.59,0.29);
  `,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    physical ? "lights_physical_pars_fragment" : "lights_lambert_pars_fragment",
    `
    void leafSun(const in IncidentLight light, const in vec3 pos, const in vec3 n,
      const in vec3 eye, const in vec3 coat, const in ${physical ? "PhysicalMaterial" : "LambertMaterial"} leaf,
      inout ReflectedLight result) {
      IncidentLight sun = light;
      float facing = dot(leafFace,light.direction);
      sun.color *= canopyVisibility.x * smoothstep(0.0,0.12,facing);
      RE_Direct(sun,pos,n,eye,coat,leaf,result);
      float back = saturate((0.22-facing)/1.22);
      float forwardScatter = 0.78 + 0.22*pow2(saturate(-dot(light.direction,eye)));
      result.directDiffuse += light.color * canopyVisibility.x * BRDF_Lambert(leafTransmittance) * (0.58*back) * forwardScatter;
    }`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "lights_fragment_end",
    `
    ${
      packed
        ? `#ifdef USE_NORMALMAP_TANGENTSPACE
      float skyTilt = dot(normal - leafFace,viewMatrix[1].xyz);
      float leafSky = clamp(1.0+0.45*skyTilt,0.76,1.24)*mix(0.85,1.03,leafRelief.b);
      reflectedLight.indirectDiffuse *= mix(leafSky,1.0,stem);
    #endif`
        : ""
    }
    ${physical ? "if (shapeLightMode != 1)" : ""}
    {
      float backSky = 0.5 - 0.5*dot(normal,viewMatrix[1].xyz);
      ${
        crown
          ? `// A down-facing blade sees the ground hemisphere. Keep a diffuse
      // transmission term for the sky above it, modulated by blade thickness.
      float skyFacing = smoothstep(-.82,.88,dot(leafFace,viewMatrix[1].xyz));
      reflectedLight.indirectDiffuse *= mix(1.,mix(.59,1.08,skyFacing),leafPigment);`
          : ""
      }
      reflectedLight.indirectDiffuse += ambientLightColor * BRDF_Lambert(leafTransmittance)
        * ${crown ? "mix(.24,.59,backSky)" : "mix(.25,.94,backSky)"};
      reflectedLight.indirectDiffuse *= canopyVisibility.y;
    }`,
  );
  if (physical) {
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "lights_physical_fragment",
      `
      float leafWax = 0.22 * leafPigment;
      ${
        packed
          ? `#ifdef USE_NORMALMAP_TANGENTSPACE
        leafWax = (1.0-stem) * leafPigment * smoothstep(0.25,0.72,leafRelief.b);
      #endif`
          : ""
      }
      leafWax *= mix(0.20,1.0,smoothstep(-0.20,0.45,dot(leafFace,viewMatrix[1].xyz)));
      roughnessFactor = mix(roughnessFactor, 0.60, leafWax);
      float leafSpecular = specularIntensity * leafWax;
      #define specularIntensity leafSpecular
        #include <lights_physical_fragment>
      #undef specularIntensity`,
    );
  }
}
