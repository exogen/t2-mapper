import * as reliefShader from "../modern/terrainReliefShader";
import { packTerrainMasks } from "../textureUtils";
import {
  DataTexture,
  DataArrayTexture,
  ShaderLib,
  Texture,
  Vector4,
  type WebGLRenderer,
} from "three";
import { expect, it } from "vitest";
import { terrainSurfaceLayerCount } from "../modern/terrainSurfaceLayout";
import { textureToUrl } from "../loaders";
import { settingsStore } from "../state/settingsStore";
import type { ShaderSource } from "../shaderUtils";
import {
  createBlendedTerrainMaterial,
  terrainDetailTextureUrls,
} from "./terrainTileMaterial";

it("reuses the stock grain when the selected LushDet2 is the four-copy HD tile", () => {
  const previous = settingsStore.getState().hdTexturesEnabled;
  try {
    settingsStore.setState({ hdTexturesEnabled: false });
    const stock = textureToUrl("details/LushDet2");
    settingsStore.setState({ hdTexturesEnabled: true });
    expect(textureToUrl("details/LushDet2")).not.toBe(stock);
    expect(terrainDetailTextureUrls("details/LushDet2")).toEqual([stock]);
    expect(terrainDetailTextureUrls("details/LushDet1")).toEqual([
      textureToUrl("details/LushDet1"),
    ]);
  } finally {
    settingsStore.setState({ hdTexturesEnabled: previous });
  }
});

it.each(["classic", "modern"] as const)(
  "uses the appropriate lightmaps for primary and repeated %s terrain",
  (mode) => {
    const baseTextures = Array.from({ length: 6 }, () => new Texture());
    const mask = new DataArrayTexture();
    const lightmap = mode === "modern" ? null : new DataTexture();
    const options = {
      hasHoles: false,
      paintMasks: mask,
      squareSize: 8,
      detailViewportHeight: { value: 800 },
      terrainDetailStrength: { value: 1 },
      terrainCrackStrength: { value: 1 },
      terrainMapView: { value: 0 },
      terrainMacroNormalStrength: { value: 1 },
      terrainMacroNormalTiling: { value: 1 },
      terrainNormalStrength: { value: 1 },
      terrainParallaxStrength: { value: 1 },
      terrainDetailFalloff: { value: new Vector4() },
      lightmap,
      debugMode: false,
    };
    const fixtureLightmap = {
      terrainFixtureMap: { value: new DataTexture() },
      terrainFixtureBounds: { value: new Vector4(-10, 30, 0.25, 0.5) },
      terrainFixtureGain: { value: 1 },
    };
    const tile = createBlendedTerrainMaterial(baseTextures, {
      ...options,
      hasHoles: true,
      fixtureLightmap,
    });
    const primary = tile.material;
    const pooled = createBlendedTerrainMaterial(baseTextures, options).material;
    const compile = (material: typeof primary) => {
      const shader: ShaderSource = {
        ...(mode === "modern" ? ShaderLib.standard : ShaderLib.lambert),
        uniforms: {},
      };
      material.onBeforeCompile(
        shader as Parameters<typeof material.onBeforeCompile>[0],
        {} as WebGLRenderer,
      );
      return shader;
    };

    const shader = compile(primary);
    const pooledShader = compile(pooled);
    expect(shader.fragmentShader).toContain(
      "texelFetch(terrainLayers, ivec3(cell, 0), 0).a",
    );
    expect(pooledShader.fragmentShader).not.toContain(
      "texelFetch(terrainLayers",
    );

    expect(shader.fragmentShader).toContain(
      "textureLod(terrainLayers, vec3(alphaUv, 1.0), 0.0)",
    );
    tile.setReliefShader(reliefShader);
    tile.setSurfaceMaps({
      texture: new DataArrayTexture(),
      slices: [0, 1, 2, 3, 4, 5],
    });
    tile.setMacroNormalMap(new Texture());
    const full = compile(primary);
    expect(
      full.fragmentShader.match(/uniform highp sampler2DArray /g),
    ).toHaveLength(1);
    expect(full.fragmentShader).not.toContain("sampler2D mask");
    expect(full.fragmentShader).toContain(
      `texelFetch(terrainLayers, ivec3(cell, ${terrainSurfaceLayerCount}), 0).a`,
    );
    expect(full.fragmentShader).toContain(
      `textureLod(terrainLayers, vec3(alphaUv, ${terrainSurfaceLayerCount + 1}.0), 0.0)`,
    );
    expect(full.fragmentShader).toContain("textureGrad(terrainMacroNormalMap");
    if (mode === "classic") {
      expect(full.uniforms.terrainLightmap.value).toBe(lightmap);
      expect(full.fragmentShader).toContain("reliefSun * lightmapNdotL");
      expect(full.fragmentShader).not.toContain("roughnessFactor +=");
      expect(
        full.fragmentShader.indexOf("float lightmapNdotL"),
      ).toBeGreaterThan(full.fragmentShader.indexOf("vec3 macroNormal ="));
    }
    const maps = new DataArrayTexture();
    tile.setSurfaceMaps({
      texture: maps,
      slices: [],
      stock: false,
      companion: [{}, { normal: 2, orm: 3 }, {}, {}, {}, {}],
    });
    const companion = compile(primary);
    expect(companion.uniforms.terrainLayers.value).toBe(maps);
    expect(companion.fragmentShader).toContain(
      "texelFetch(terrainLayers, ivec3(cell, 0), 0).a",
    );
    expect(companion.fragmentShader).toContain("vec3(albedoUv, 2.0)");
    expect(companion.fragmentShader).toContain("vec3(albedoUv, 3.0)");
    expect(companion.fragmentShader).toContain(
      "1.0 - saturate(companionCavity)",
    );
    expect(companion.fragmentShader.includes("metalnessFactor +=")).toBe(
      mode === "modern",
    );
    tile.setSurfaceMaps(null);
    tile.setMacroNormalMap(null);
    expect(companion.uniforms.terrainLayers.value).toBe(mask);
    expect(compile(primary).fragmentShader).toBe(shader.fragmentShader);
    if (mode === "modern") {
      expect(shader.uniforms.terrainFixtureMap).toBe(
        fixtureLightmap.terrainFixtureMap,
      );
      expect(shader.uniforms.terrainFixtureBounds).toBe(
        fixtureLightmap.terrainFixtureBounds,
      );
      expect(shader.uniforms.terrainFixtureGain).toBe(
        fixtureLightmap.terrainFixtureGain,
      );
      expect(shader.vertexShader).toContain(
        "(terrainFixtureWorld - terrainFixtureBounds.xy) * terrainFixtureBounds.zw",
      );
      expect(shader.fragmentShader).toContain("terrainFixtureGain <= 0.0");
      expect(
        shader.fragmentShader.match(/textureLod\(terrainFixtureMap/g),
      ).toHaveLength(1);
      expect(shader.fragmentShader).toContain(
        "reflectedLight.directDiffuse += terrainFixtureLight() * diffuseColor.rgb",
      );
    } else {
      expect(shader.uniforms).not.toHaveProperty("terrainFixtureMap");
      expect(shader.vertexShader).not.toContain("vTerrainFixtureUv");
      expect(shader.fragmentShader).not.toContain("terrainFixture");
    }
    expect(pooledShader.uniforms.terrainFixtureMap).toBeUndefined();
    expect(pooledShader.fragmentShader).not.toContain("terrainFixtureMap");
    expect(primary.customProgramCacheKey()).not.toBe(
      pooled.customProgramCacheKey(),
    );
  },
);

it("packs terrain holes alongside the splats without changing their interpolation channels", () => {
  const paint = new Uint8Array([12, 34, 56, 78]);
  const holes = new Uint8Array([255, 0, 0, 255]);
  const packed = packTerrainMasks([paint, paint, paint, paint], 2, holes);
  expect(packed.image.depth).toBe(2);
  expect(Array.from(packed.image.data ?? [])).toEqual([
    12, 12, 12, 255, 34, 34, 34, 0, 56, 56, 56, 0, 78, 78, 78, 255,

    12, 0, 0, 255, 34, 0, 0, 255, 56, 0, 0, 255, 78, 0, 0, 255,
  ]);
  expect(packTerrainMasks([], 2, holes).image.depth).toBe(1);
});
