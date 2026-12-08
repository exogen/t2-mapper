import { injectMacroNormal } from "./macroNormal";
import {
  injectRockCover,
  installRockChips,
  type RockFamily,
  type RockPlacement,
} from "./rockCover";
import { injectRockTextureBlending } from "./rockRelief";
import {
  FrontSide,
  MathUtils,
  Vector3,
  MeshDepthMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  type Texture,
} from "three";
import type { DIFMaterial } from "../dif/difLoader";
import {
  effectLightUniforms,
  glslEffectLightUniforms,
  glslSurfaceEffectLights,
} from "../effectLightUniforms";
import { injectCustomFog } from "../fogShader";
import { globalFogUniforms } from "../globalFogUniforms";
import {
  injectDIFSmoothNormals,
  injectInteriorDebugGrid,
} from "../interiorMaterial";
import type { InteriorPaint } from "../resourcePaths";
import type { RenderProfile } from "../assets/renderProfiles";
import { surfaceMapUrl, textureToUrl, type SurfaceMapKind } from "../loaders";
import { createLogger } from "../logger";
import { injectRainWetness } from "./rainSurfaceShader";
import { glslColorSpace, insertAfterChunk, replaceChunk } from "../shaderUtils";
import { isModernFeatureEnabled, selectDebugMode } from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import { setupTexture } from "../textureUtils";
import type { GameEngine } from "../engine/gameEngine";
import { trackWeatherMaterial } from "../engine/weatherShaders";
import {
  injectInteriorContact,
  type InteriorContactUniforms,
} from "../engine/interiorContactShader";
import { glslInteriorFixtureMask } from "./interiorFixtureMask";
import { bindOutdoorSky, bindTerrainSky } from "./outdoorSky";
import {
  combineCleanups,
  installWhenReady,
  reaction,
} from "../engine/storeReaction";
import { loadTextures } from "../engine/textures";
import {
  bindRockTextures,
  rockSurfaceMaps,
  type RockTextures,
  type RockMaps,
} from "./rockTextures";

import type { InteriorSurface } from "../engine/interiorSurface";

type OutdoorLighting = "building" | "terrain";

const log = createLogger("InteriorSurface");
const DEFAULT_ROUGHNESS = 0.85;
interface RockDetail {
  macro: { value: Texture | null };
  coverage: { value: number };
}

type RockShading = RockDetail | "seams";

/** Record the sun-facing surface of solid rocks. A slope-scaled depth
 * offset keeps exposed facets from shadowing themselves under PCF. */
function rockShadowDepth(engine: GameEngine) {
  const cache = engine.sceneAssets.cache<string, MeshDepthMaterial>(
    rockShadowDepth,
    (material) => material.dispose(),
  );
  let depth = cache.get("depth");
  if (!depth) {
    depth = new MeshDepthMaterial({
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 2,
    });
    cache.set("depth", depth);
  }
  return depth;
}

function createPhysicalMaterial(
  source: DIFMaterial,
  debug: boolean,
  hasSmoothNormals: () => boolean,
  rockEdgeSlots: () => number,
  contactUniforms: InteriorContactUniforms,
  hasTerrainContact: () => boolean,
  outdoorSky: OutdoorLighting | false,
  fixtureGlow?: { value: number },
  rockShading?: RockShading,
  paint?: InteriorPaint,
) {
  const rock = rockShading === "seams" ? undefined : rockShading;
  const outside = source.outsideVisible;
  const isFixture = paint?.exteriorFixture;
  const glow = outside && isFixture ? fixtureGlow : undefined;
  const rainWetness = outside && !isFixture;
  const material = new MeshStandardMaterial({
    name: source.name,
    map: source.map,
    lightMap: source.lightMap,
    lightMapIntensity: 1,
    roughness: DEFAULT_ROUGHNESS,
    metalness: 0,
  });
  material.defines = { ...material.defines, DEBUG_MODE: Number(debug) };
  trackWeatherMaterial(material);
  material.customProgramCacheKey = () =>
    `dif:physical:${outside}:${outdoorSky}:${!!glow}:${hasTerrainContact()}${rock ? (rock.macro.value ? ":rock-macro" : ":rock") : hasSmoothNormals() ? ":smooth" : ""}${rockShading === "seams" ? ":rock-seams" : ""}${rainWetness ? ":wet" : ""}:edge${rockEdgeSlots()}`;
  material.onBeforeCompile = (shader) => {
    injectCustomFog(shader, globalFogUniforms);
    injectDIFSmoothNormals(
      shader,
      !!rock || hasSmoothNormals(),
      rock ? "difRockNormal" : "difSmoothNormal",
      rockEdgeSlots(),
    );
    injectInteriorDebugGrid(shader, outside);
    if (hasTerrainContact()) {
      injectInteriorContact(
        shader,
        contactUniforms,
        rock ? "vRockCoverageNormal.y" : undefined,
      );
    } else {
      // Three retains one uniform table per material across compiled programs.
      // A cached contact program still needs its bindings after this compiles.
      Object.assign(shader.uniforms, contactUniforms);
    }
    // Share the packed sample across the three physical properties.
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "roughnessmap_fragment",
      `
float roughnessFactor = roughness;
#ifdef USE_ROUGHNESSMAP
  #ifdef DIF_ROCK_BLEND
  vec3 interiorORM = rockORM / rockTotal;
  #else
  vec3 interiorORM = texture2D(roughnessMap, vRoughnessMapUv).rgb;
  #endif
  roughnessFactor *= interiorORM.g;
#endif`,
    );
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "metalnessmap_fragment",
      `
float metalnessFactor = metalness;
#ifdef USE_METALNESSMAP
  metalnessFactor *= interiorORM.b;
#endif`,
    );
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "aomap_fragment",
      `
#ifdef USE_AOMAP
  float ambientOcclusion = (interiorORM.r - 1.0) * aoMapIntensity + 1.0;
  reflectedLight.indirectDiffuse *= ambientOcclusion;
  #ifdef USE_ENVMAP
    float dotNV = saturate(dot(geometryNormal, geometryViewDir));
    reflectedLight.indirectSpecular *= computeSpecularOcclusion(dotNV, ambientOcclusion, material.roughness);
  #endif
#endif

// Torque adds the scene light and the bake before multiplying by albedo in
// sRGB. Equivalently, add the two shaded colors and cap at the albedo.
// Keep brighter values from the live lighting, including transient flashes.
#ifdef USE_LIGHTMAP
  float bakedScale = lightMapIntensity * (1.0 - metalnessFactor);
  #ifdef USE_AOMAP
    bakedScale *= ambientOcclusion;
  #endif
  if (bakedScale > 0.0) {
    vec3 sceneDiffuse = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse;
    vec3 sceneSRGB = torqueLinearToSRGB(sceneDiffuse);
    vec3 bakedSRGB = bakedScale == 1.0
      ? authoredDiffuseSRGB
      : torqueLinearToSRGB(torqueSRGBToLinear(authoredDiffuseSRGB) * bakedScale);
    vec3 combinedSRGB = min(sceneSRGB + bakedSRGB, max(albedoSRGB, sceneSRGB));
    reflectedLight.indirectDiffuse += torqueSRGBToLinear(combinedSRGB) - sceneDiffuse;
  }
#endif`,
    );
    Object.assign(shader.uniforms, effectLightUniforms);
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "common",
      `${glslColorSpace}\n${glslEffectLightUniforms}`,
    );
    if (glow) {
      shader.uniforms.exteriorFixtureGlow = glow;
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "common",
        `uniform float exteriorFixtureGlow;\n${glslInteriorFixtureMask}`,
      );
    }
    // Sample the authored bake independently of Three's irradiance term.
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "lights_fragment_maps",
      /* glsl */ `
#ifdef USE_LIGHTMAP
  #define DIF_BAKED_LIGHTMAP
  #undef USE_LIGHTMAP
#endif
#include <lights_fragment_maps>
#ifdef DIF_BAKED_LIGHTMAP
  #undef DIF_BAKED_LIGHTMAP
  #define USE_LIGHTMAP
  vec3 lightMapColor = texture2D(lightMap, vLightMapUv).rgb;
  vec3 albedoSRGB = torqueLinearToSRGB(diffuseColor.rgb);
  vec3 lightMapSRGB = torqueLinearToSRGB(lightMapColor);
  vec3 authoredDiffuseSRGB = clamp(albedoSRGB * lightMapSRGB, 0.0, 1.0);
  ${
    glow
      ? `
  #ifdef USE_MAP
  float fixtureMask = smoothstep(0.25, 0.75, max3(lightMapColor));
  fixtureMask *= interiorFixtureMask(albedoSRGB);
  totalEmissiveRadiance += torqueSRGBToLinear(authoredDiffuseSRGB) * fixtureMask * exteriorFixtureGlow;
  #endif`
      : ""
  }
#endif`,
    );
    // Indoor faces receive their fixture lighting and local effects. The sun and
    // scene ambient only reach faces marked OutsideVisible by the DIF compiler.
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "lights_fragment_begin",
      `
      ${
        outside
          ? ""
          : `reflectedLight.directDiffuse = vec3(0.0);
      reflectedLight.directSpecular = vec3(0.0);
      irradiance = vec3(0.0);`
      }
      ${glslSurfaceEffectLights}`,
    );
    if (rockShading) injectRockTextureBlending(shader, !!rock);
    if (rock) {
      const family = paint?.rockFamily ?? "badlands";
      shader.uniforms.terrainMacroNormalMap = rock.macro;
      if (rock.macro.value)
        injectMacroNormal(shader, "1.0 / 14.0", "0.34", {
          normal: "normalize(vRockCoverageNormal)",
          resolution: 256,
        });
      injectRockCover(shader, family, rock.coverage);
    }
    if (rainWetness) injectRainWetness(shader, "masonry");
  };
  return material;
}

export function bindPhysicalInteriorSurface(
  surface: InteriorSurface,
  engine: GameEngine,
  debug: boolean,
  fixtureGlow?: { value: number },
  outdoorSky: OutdoorLighting | false = false,
  rock?: RockShading,
  paint?: InteriorPaint,
) {
  const { material: source, mesh } = surface;
  const material = createPhysicalMaterial(
    source,
    debug,
    surface.hasSmoothNormals,
    surface.rockEdgeSlots,
    surface.contactUniforms,
    surface.hasTerrainContact,
    outdoorSky,
    fixtureGlow,
    rock,
    paint,
  );
  const solidRock = outdoorSky === "terrain";
  if (solidRock) {
    // A receiver inside the rock is behind its first surface in light space.
    material.shadowSide = FrontSide;
    mesh.customDepthMaterial = rockShadowDepth(engine);
  }
  const releaseSky = outdoorSky
    ? outdoorSky === "terrain"
      ? bindTerrainSky(engine, [material])
      : bindOutdoorSky(engine, material)
    : undefined;
  const syncMaps = () => {
    const map = source.map;
    const lightMap = source.lightMap;
    if (!!material.map !== !!map || !!material.lightMap !== !!lightMap)
      material.needsUpdate = true;
    material.map = map;
    material.lightMap = lightMap;
  };
  const release = surface.attachPhysical(material, syncMaps, () => {
    if (solidRock) mesh.customDepthMaterial = undefined;
  });
  const setSurfaceMap = (
    kind: SurfaceMapKind,
    texture: Texture | null,
    useMetalness = true,
  ) => {
    if (kind === "normal") material.normalMap = texture;
    else {
      material.aoMap = kind === "orm" ? texture : null;
      material.roughnessMap = texture;
      material.metalnessMap = useMetalness ? material.aoMap : null;
      material.metalness = material.metalnessMap ? 1 : 0;
      material.roughness = texture ? 1 : DEFAULT_ROUGHNESS;
    }
    material.needsUpdate = true;
  };
  return {
    setSurfaceMap,
    setRockTextures(textures: RockTextures | undefined) {
      setSurfaceMap("normal", textures?.normal ?? null);
      // These paints are dielectric. Ignore tiny blue-channel compression errors.
      setSurfaceMap("orm", textures?.orm ?? null, false);
    },
    dispose: combineCleanups(release, releaseSky),
  };
}

type BoundInteriorSurface = ReturnType<typeof bindPhysicalInteriorSurface>;

/** Install optional data maps for one native texture shared by a building's batches. */
function bindSurfaceMap(
  engine: GameEngine,
  surfaces: BoundInteriorSurface[],
  resolveMap: () => { kind: SurfaceMapKind; url: string } | undefined,
) {
  const apply = (kind: SurfaceMapKind, texture: Texture | null) => {
    for (const surface of surfaces) surface.setSurfaceMap(kind, texture);
    engine.invalidate();
  };
  return engine.prepareTextureWithHost(
    async ({ renderer }, signal, assets) => {
      const map = resolveMap();
      if (!map) return;
      const [texture] = await loadTextures(
        [map.url],
        renderer,
        (texture) => {
          texture.colorSpace = NoColorSpace;
          setupTexture(texture, {
            noColorSpace: true,
            anisotropy: renderer.capabilities.getMaxAnisotropy(),
          });
        },
        signal,
        assets,
        "surface",
      );
      return { kind: map.kind, texture };
    },
    (map) => {
      if (!map?.texture) return;
      apply(map.kind, map.texture);
      return () => apply(map.kind, null);
    },
    (error) => log.warn("Failed to load %s: %o", resolveMap()?.url, error),
    () => {
      const url = resolveMap()?.url;
      return url ? [url] : [];
    },
  );
}

export { installInteriorTerrainContact } from "../engine/interiorContactView";

export function installPhysicalSurfaces(
  engine: GameEngine,
  groups: ReadonlyMap<string, InteriorSurface[]>,
  profile?: RenderProfile,
  rockPlacement?: RockPlacement,
  paints: ReadonlyMap<string, InteriorPaint> = new Map(),
): () => void {
  // A different winning albedo may gain or lose the rock relief maps.
  // Rebuild the material variant and its chips together when that happens.
  if (rockPlacement) {
    let sources: string[];
    const paths = [...groups.keys()];
    return engine.sceneAssets.bindTextures(
      () => {
        sources = paths.map((path) => textureToUrl(path));
        return bindMaterials(engine, groups, profile, rockPlacement, paints);
      },
      () => paths.every((path, i) => textureToUrl(path) === sources[i]),
    );
  }
  return bindMaterials(engine, groups, profile, undefined, paints);
}

function bindMaterials(
  engine: GameEngine,
  groups: ReadonlyMap<string, InteriorSurface[]>,
  profile?: RenderProfile,
  rockPlacement?: RockPlacement,
  paints: ReadonlyMap<string, InteriorPaint> = new Map(),
): () => void {
  const debug = selectDebugMode(settingsStore.getState());
  const cleanups: (() => void)[] = [];
  const exteriors: InteriorSurface[] = [];
  const fixtureGlow = { value: settingsStore.getState().exteriorFixtureGlow };
  const detail: RockDetail | undefined = rockPlacement
    ? {
        macro: { value: null },
        coverage: { value: 0 },
      }
    : undefined;
  const rockPaints = new Map<string, { maps: RockMaps; family: RockFamily }>();
  const rockMeshes: InteriorSurface["mesh"][] = [];
  for (const [path, group] of groups) {
    const paint = paints.get(path);
    const rock = detail && rockSurfaceMaps(textureToUrl(path));
    if (rock)
      rockPaints.set(path, {
        maps: rock,
        family: paint?.rockFamily ?? "badlands",
      });
    const surfaces = group.map((surface) => {
      const exterior = surface.material.outsideVisible;
      const binding = bindPhysicalInteriorSurface(
        surface,
        engine,
        debug,
        exterior && !rock ? fixtureGlow : undefined,
        exterior && (profile?.interiorRock ? "terrain" : "building"),
        rock ? detail : rockPlacement ? "seams" : undefined,
        paint,
      );
      cleanups.push(binding.dispose);
      if (exterior) exteriors.push(surface);
      if (rock) rockMeshes.push(surface.mesh);
      return binding;
    });
    if (rock) {
      cleanups.push(
        bindRockTextures(engine, rock, (textures) => {
          for (const surface of surfaces) surface.setRockTextures(textures);
          engine.invalidate();
        }),
      );
      continue;
    }
    // Resolve again on texture-quality changes, including when the current
    // albedo has no maps at all. Packed ORM also supplies roughness.
    for (const kinds of [["normal"], ["orm", "roughness"]] as const) {
      cleanups.push(
        bindSurfaceMap(engine, surfaces, () => {
          const albedo = textureToUrl(path);
          for (const kind of kinds) {
            const url = surfaceMapUrl(albedo, kind);
            if (url) return { kind, url };
          }
        }),
      );
    }
  }
  if (detail && rockPlacement && rockMeshes.length) {
    const placement: RockPlacement = { bounds: rockPlacement.bounds };
    const span = placement.bounds.getSize(new Vector3());
    const abundance = MathUtils.smoothstep(
      Math.max(span.x, span.y, span.z),
      1.5,
      14,
    );
    cleanups.push(
      installWhenReady(
        import("./terrainSurfaceMaps"),
        ({ bindRockMacroNormal }) =>
          bindRockMacroNormal(engine, (map) => {
            const changeProgram = !!map !== !!detail.macro.value;
            detail.macro.value = map;
            if (changeProgram)
              for (const mesh of rockMeshes) mesh.material.needsUpdate = true;
            engine.invalidate();
          }),
        (error) => log.warn("Could not load rock macro normal: %o", error),
      ),
      reaction(
        settingsStore,
        (settings) => isModernFeatureEnabled(settings, "terrainGrass"),
        (enabled) => {
          detail.coverage.value = enabled ? abundance : 0;
          engine.invalidate();
          if (enabled && abundance > 0)
            return installRockChips(
              engine,
              rockMeshes,
              placement,
              true,
              rockPaints,
            );
        },
      ),
    );
  }
  if (exteriors.length) {
    cleanups.push(
      reaction(
        settingsStore,
        (s) => [s.exteriorLightmapFill, s.exteriorFixtureGlow] as const,
        ([fill, glow]) => {
          fixtureGlow.value = glow;
          for (const { mesh } of exteriors)
            mesh.material.lightMapIntensity = fill;
          engine.invalidate();
        },
        (a, b) => a[0] === b[0] && a[1] === b[1],
      ),
    );
  }
  engine.invalidate();
  return combineCleanups(() => engine.invalidate(), ...cleanups);
}
