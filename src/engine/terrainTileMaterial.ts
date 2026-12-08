import {
  DoubleSide,
  FrontSide,
  MeshStandardMaterial,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshLambertMaterial,
  NoColorSpace,
  type DataArrayTexture,
  type DataTexture,
  type Texture,
  type Vector4,
  type WebGLRenderer,
} from "three";
import {
  exactResourceUrl,
  FALLBACK_TEXTURE_URL,
  originalTextureUrl,
  preferredTextureUrl,
  RESOURCE_ROOT_URL,
  terrainTextureToUrl,
  textureToUrl,
} from "../loaders";
import { setupTexture } from "../textureUtils";
import {
  updateTerrainTextureShader,
  type TerrainReliefShader,
  type TerrainDetailUniforms,
  type TerrainFixtureLightmapUniforms,
} from "../terrainMaterial";
import { insertAfterChunk } from "../shaderUtils";
import { injectCustomFog } from "../fogShader";
import { globalFogUniforms } from "../globalFogUniforms";
import { injectBakedLightning } from "./weatherShaders";
import { injectSurfaceWeather, trackWeatherMaterial } from "./weatherShaders";
import { loadTextures } from "./textures";
import type {
  TerrainCompanionSlices,
  TerrainSurfaceMaps,
} from "../modern/terrainSurfaceLayout";
import type { SceneAssets } from "../assets/sceneAssets";

export function terrainBaseTextureUrls(textureNames: string[]): string[] {
  return textureNames.map((name) => terrainTextureToUrl(name));
}

export function terrainDetailTextureUrls(name: string): string[] {
  const url = textureToUrl(name);
  // This archive's 512² image is exactly four copies of the stock 256²
  // image. Both sample identically at Torque's fixed 62 texels per metre.
  // Match the complete source path so a pack with original art keeps it.
  if (
    originalTextureUrl(url) ===
    `${RESOURCE_ROOT_URL}@vl2/yHDTextures2.0.vl2/textures/details/LushDet2.png`
  ) {
    const stock = exactResourceUrl(
      "@vl2/textures.vl2/textures/details/LushDet2.png",
    );
    return [stock ? preferredTextureUrl(stock) : url];
  }
  return url === FALLBACK_TEXTURE_URL ? [] : [url];
}

/** Load and configure a terrain's color-byte textures before upload. */
export function loadTerrainTextures(
  urls: readonly string[],
  renderer: WebGLRenderer,
  signal?: AbortSignal,
  assets?: SceneAssets,
): Promise<Texture[]> {
  const anisotropy = renderer.capabilities.getMaxAnisotropy();
  return loadTextures(
    urls,
    renderer,
    (tex) => {
      tex.colorSpace = NoColorSpace;
      setupTexture(tex, { anisotropy, noColorSpace: true });
    },
    signal,
    assets,
  );
}

/**
 * Shown until the terrain's textures load.
 */
export function createTerrainFallbackMaterial(): MeshBasicMaterial {
  // Geometry is already CPU-displaced, so no displacementMap needed
  return new MeshBasicMaterial({ color: "rgb(0, 109, 56)", wireframe: true });
}

/** A single-sided heightfield casts from its visible surface. A slope-scaled
 * depth offset clears the PCF footprint even on a grazing hillside without
 * moving player or building shadows away from their contacts. */
export function createTerrainDepthMaterial(mask?: DataTexture) {
  const material = new MeshDepthMaterial({
    polygonOffset: true,
    polygonOffsetFactor: 3,
    polygonOffsetUnits: 2,
  });
  if (!mask) return material;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.terrainVisibility = { value: mask };
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      "varying vec2 vTerrainUv;",
    );
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "uv_vertex",
      "vTerrainUv = uv;",
    );
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "common",
      "varying vec2 vTerrainUv; uniform sampler2D terrainVisibility;",
    );
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "clipping_planes_fragment",
      "if (texture2D(terrainVisibility, vTerrainUv).r < 0.5) discard;",
    );
  };
  return material;
}

export interface BlendedTerrainMaterial {
  readonly material: MeshLambertMaterial | MeshStandardMaterial;
  /**
   * A re-bake replaced the lightmap texture: recompile with the new one.
   */
  setLightmap(lightmap: DataTexture): void;
  setReliefShader(shader: TerrainReliefShader): void;
  setSurfaceMaps(maps: TerrainSurfaceMaps | null): void;
  setMacroNormalMap(map: Texture | null): void;
  setDebugMode(debugMode: boolean): void;
}

/**
 * Both lighting modes use the native layer blend, detail texture and fog.
 * A lightmap selects the classic material. Modern tiles use Three's PBR lighting.
 *
 * Displacement is done on CPU — no displacementMap or map needed. UVs are
 * provided by vTerrainUv (injected in the vertex shader), avoiding an
 * unused `map` sampler that would waste a texture unit.
 */
export function createBlendedTerrainMaterial(
  baseTextures: Texture[],
  {
    hasHoles,
    paintMasks,
    squareSize,
    detailViewportHeight,
    terrainMapView,
    terrainNormalStrength,
    terrainMacroNormalStrength,
    terrainMacroNormalTiling,
    terrainParallaxStrength,
    terrainDetailStrength,
    terrainCrackStrength,
    terrainDetailFalloff,
    detail,
    lightmap: initialLightmap,
    fixtureLightmap,
    debugMode,
  }: {
    hasHoles: boolean;
    paintMasks: DataArrayTexture;
    squareSize: number;
    detailViewportHeight: { value: number };
    terrainMapView: { value: number };
    terrainMacroNormalStrength: { value: number };
    terrainMacroNormalTiling: { value: number };
    terrainNormalStrength: { value: number };
    terrainParallaxStrength: { value: number };
    terrainDetailStrength: { value: number };
    terrainCrackStrength: { value: number };
    terrainDetailFalloff: { value: Vector4 };
    detail?: TerrainDetailUniforms;
    lightmap: DataTexture | null;
    fixtureLightmap?: TerrainFixtureLightmapUniforms;
    debugMode: boolean;
  },
): BlendedTerrainMaterial {
  let relief: TerrainReliefShader | undefined;
  let lightmap = initialLightmap;
  let surfaceSlices: readonly number[] | undefined;
  let companionSlices: readonly TerrainCompanionSlices[] | undefined;
  let surfaceLayout = "";
  const surfaceAnisotropy = { value: 1 };
  const terrainLayers = { value: paintMasks };
  const macroNormalMap = { value: null as Texture | null };
  const physical = !initialLightmap;
  const material = physical
    ? new MeshStandardMaterial({
        roughness: 0.95,
        metalness: 0,
        shadowSide: DoubleSide,
      })
    : new MeshLambertMaterial({ depthWrite: true, side: FrontSide });
  material.defines = { ...material.defines, DEBUG_MODE: debugMode ? 1 : 0 };
  trackWeatherMaterial(material);
  material.onBeforeCompile = (shader) => {
    // Three can reuse a previously compiled program on the next toggle.
    // Its uniform must then point to the newly installed array.
    shader.uniforms.terrainLayers = terrainLayers;
    shader.uniforms.terrainMapView = terrainMapView;
    if (physical || surfaceSlices || companionSlices || macroNormalMap.value) {
      shader.uniforms.terrainParallaxStrength = terrainParallaxStrength;
      shader.uniforms.terrainMacroNormalMap = macroNormalMap;
      shader.uniforms.terrainMacroNormalStrength = terrainMacroNormalStrength;
      shader.uniforms.terrainMacroNormalTiling = terrainMacroNormalTiling;
      shader.uniforms.terrainNormalStrength = terrainNormalStrength;
      shader.uniforms.terrainSurfaceAnisotropy = surfaceAnisotropy;
      shader.uniforms.terrainDetailStrength = terrainDetailStrength;
      shader.uniforms.terrainCrackStrength = terrainCrackStrength;
      shader.uniforms.terrainDetailFalloff = terrainDetailFalloff;
    }
    updateTerrainTextureShader({
      shader,
      baseTextures,
      hasHoles,
      hasMacroNormal: !!macroNormalMap.value,
      squareSize,
      detailViewportHeight,
      detail,
      lightmap,
      fixtureLightmap,
      physical,
      surfaceSlices,
      companionSlices,
      relief,
    });

    // Inject volumetric fog using global uniforms
    injectCustomFog(shader, globalFogUniforms);
    injectSurfaceWeather(shader, "terrain", physical);
    if (!physical)
      injectBakedLightning(shader, "torqueSRGBToLinear(diffuseColor.rgb)");
  };
  // A unique program cache key so Three.js recompiles the shader when
  // textures change between maps. Without this, onBeforeCompile may not be
  // called because the program cache hash is identical.
  const textureIds = baseTextures.map((t) => t.id).join(",");
  material.customProgramCacheKey = () =>
    [
      textureIds,
      lightmap?.id ?? "physical",
      detail ? "detail" : "none",
      physical && fixtureLightmap ? "fixtures" : "no-fixtures",
      hasHoles ? "holes" : "solid",
      macroNormalMap.value ? "macro" : "no-macro",
      surfaceLayout,
    ].join("|");

  return {
    material,
    setReliefShader(shader) {
      relief = shader;
    },
    setSurfaceMaps(next) {
      terrainLayers.value = next?.texture ?? paintMasks;
      surfaceAnisotropy.value = Math.max(1, next?.texture.anisotropy ?? 1);
      // The shader embeds slice numbers. Rebinding the same atlas with a
      // different layer order changes the program; swapping only pixels doesn't.
      const stock = next && next.stock !== false ? next.slices : undefined;
      const companion = next?.companion;
      const layout = next
        ? [
            stock ? stock.join(",") || "relief" : "",
            companion
              ?.map(({ normal, orm }) => `${normal ?? ""}/${orm ?? ""}`)
              .join(",") ?? "",
          ].join(":")
        : "";
      if (layout === surfaceLayout) return;
      surfaceLayout = layout;
      surfaceSlices = stock;
      companionSlices = companion;
      material.needsUpdate = true;
    },
    setMacroNormalMap(map) {
      if (!!macroNormalMap.value !== !!map) material.needsUpdate = true;
      macroNormalMap.value = map;
    },
    setLightmap(next) {
      if (physical || next === lightmap) return;
      lightmap = next;
      material.needsUpdate = true;
    },
    setDebugMode(next) {
      // A define only takes effect through a recompile.
      material.defines ??= {};
      material.defines.DEBUG_MODE = next ? 1 : 0;
      material.needsUpdate = true;
    },
  };
}
