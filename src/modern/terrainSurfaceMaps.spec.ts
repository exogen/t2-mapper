import * as reliefShader from "./terrainReliefShader";
import { readFileSync } from "node:fs";
import { getAssetCompanionPath } from "../manifest";
import { parseRenderProfile } from "../assets/renderProfiles";
function profile(url: string) {
  const path = getAssetCompanionPath(
    url.replace(/^\/base\//, ""),
    ".render.json",
  );
  if (path)
    return parseRenderProfile(
      JSON.parse(readFileSync("docs/base/" + path, "utf8")),
    );
}
import {
  DataArrayTexture,
  DataTexture,
  ShaderLib,
  Texture,
  Vector4,
  type WebGLRenderer,
} from "three";
import { expect, it } from "vitest";
import { getStandardDefinitionSourcePath } from "../manifest";
import { createTerrainDetail } from "../terrainMaterial";
import { createBlendedTerrainMaterial } from "../engine/terrainTileMaterial";
import {
  firstTerrainDetailSlice,
  terrainDetailSurfaceSlice,
  terrainSurfaceSlices,
  terrainHeightSlice,
  terrainSurfaceLayerCount,
} from "./terrainSurfaceLayout";
import { unpackTerrainSurfacePixels } from "./terrainSurfaceMaps";

it("uses stock relief for stock detail paint and preserves native texel scale", () => {
  const url =
    "/base/" + getStandardDefinitionSourcePath("textures/details/lushdet1.png");
  const detail = createTerrainDetail(8);
  const image = new DataTexture(undefined, 256, 256);
  detail.setTexture(image, terrainDetailSurfaceSlice(profile(url)));
  expect(detail.uniforms.detailSurfaceSlice.value).toBe(
    firstTerrainDetailSlice,
  );
  expect(detail.uniforms.detailTiling.value.toArray()).toEqual([496, 496]);
  const desert =
    "/base/" +
    getStandardDefinitionSourcePath("textures/details/desertdet1.png");
  detail.setTexture(image, terrainDetailSurfaceSlice(profile(desert)));
  expect(detail.uniforms.detailSurfaceSlice.value).toBe(
    firstTerrainDetailSlice + 1,
  );
  const hd = desert.replace("textures.vl2", "yHDTextures2.0.vl2");
  detail.setTexture(
    new DataTexture(undefined, 512, 512),
    terrainDetailSurfaceSlice(profile(hd)),
  );
  expect(detail.uniforms.detailSurfaceSlice.value).toBe(-1);
  expect(detail.uniforms.detailTiling.value.toArray()).toEqual([248, 248]);
  expect(detail.uniforms.detailEnabled.value).toBe(true);
  detail.setTexture(
    image,
    terrainDetailSurfaceSlice(
      profile(desert.replace("textures.vl2", "override.vl2")),
    ),
  );
  expect(detail.uniforms.detailSurfaceSlice.value).toBe(-1);
  expect(detail.uniforms.detailEnabled.value).toBe(true);
  detail.setTexture(null, firstTerrainDetailSlice);
  expect(detail.uniforms.detailSurfaceSlice.value).toBe(-1);
});

it("unpacks coverage, exposed grit, sky occlusion and crack depth with the broad cavity layers before mipmapping", () => {
  // One pixel per tile, including a nonzero byte offset into the backing store.
  const pixels = new Uint8ClampedArray(
    (terrainSurfaceLayerCount + 9) * 4,
  ).subarray(4);
  const base = [
    [120, 135, 231, 255],
    [129, 112, 170, 255],
    [128, 128, 185, 255],
    [118, 109, 190, 255],
    [111, 132, 223, 255],
    [132, 128, 212, 255],
    [130, 133, 224, 255],
    [131, 122, 219, 255],
    [129, 130, 208, 255],
  ];
  const fine = [
    [97, 104, 0xf0, 255],
    [143, 165, 0x38, 255],
    [134, 130, 0x0f, 255],
    [102, 118, 0xff, 255],
    [149, 110, 0x78, 255],
    [129, 115, 0x81, 255],
    [136, 150, 0x91, 255],
    [103, 120, 0xa2, 255],
    [122, 128, 0xc4, 255],
  ];
  const cavities = [
    [5, 17, 9, 255],
    [12, 6, 28, 255],
    [3, 21, 8, 255],
  ];
  const details = [
    [113, 172, 91, 255],
    [127, 132, 8, 255],
  ];
  const auxiliary = [94, 186, 0, 255],
    depths = [186, 39, 0, 255];
  const grain = [118, 133, 124, 255];
  const pages = Array.from({ length: 27 }, (_, i) => [120 + i, 86, 0, 255]);
  const scores = Array.from({ length: 6 }, (_, i) => [
    3 * i,
    3 * i + 1,
    3 * i + 2,
    255,
  ]);
  const gain = [
    [81, 128, 190, 255],
    [144, 70, 146, 255],
    [138, 123, 117, 255],
  ];
  pixels.set(
    [
      ...base,
      ...fine,
      ...cavities,
      grain,
      ...pages,
      ...scores,
      ...gain,
      ...details,
      auxiliary,
      depths,
    ].flat(),
  );
  const masks = new Uint8Array([11, 22, 33, 0, 44, 55, 66, 255]);
  const gpu = unpackTerrainSurfacePixels(pixels, 1, masks);
  expect(gpu.byteOffset).toBe(4);
  expect(gpu.byteLength).toBe(terrainSurfaceLayerCount * 4 + masks.length);
  expect(gpu.slice(terrainSurfaceLayerCount * 4)).toEqual(masks);
  const layers = Array.from({ length: terrainSurfaceLayerCount }, (_, i) => [
    ...gpu.subarray(i * 4, i * 4 + 4),
  ]);
  expect(layers.slice(0, 9).map((pixel) => pixel[3])).toEqual([
    255, 51, 0, 255, 119, 136, 153, 170, 204,
  ]);
  expect(layers.slice(9, 18).map((pixel) => pixel[2])).toEqual([
    0, 73, 255, 255, 73, 1, 1, 5, 18,
  ]);
  expect(layers[10]).toEqual([143, 165, 73, 94]);
  expect(layers.slice(18, 21)).toEqual(cavities);
  expect(layers[21]).toEqual(grain);
  expect(layers.slice(terrainHeightSlice, -5)).toEqual(
    pages.map((p, i) => [
      ...p.slice(0, 3),
      i < 9 ? 9 + i : i < 18 ? i - 9 : 255,
    ]),
  );
  expect(layers.slice(-5, -2)).toEqual([
    [...gain[0].slice(0, 3), 187],
    [...gain[1].slice(0, 3), 170],
    gain[2],
  ]);
  expect(layers.slice(-2)).toEqual(
    details.map((p, i) => [...p.slice(0, 3), depths[i]]),
  );
});

it("matches the resolved stock art even in a reordered or partly covered terrain palette", () => {
  const stock = (name: string) =>
    "/base/" +
    getStandardDefinitionSourcePath(`textures/terrain/lushworld.${name}.png`);
  expect(
    terrainSurfaceSlices(
      [
        stock("rocklight"),
        stock("lakebed"),
        stock("grassmixed"),
        stock("rockmossy").replace("textures.vl2", "override.vl2"),
        stock("grassdark"),
        stock("dirtmossy"),
        stock("rockmossy"),
        "/base/" +
          getStandardDefinitionSourcePath(
            "textures/terrain/gmd.grassmixed.png",
          ),
        stock("grasslight"),
        "/base/" +
          getStandardDefinitionSourcePath("textures/terrain/gmd.sandburnt.png"),
        "/base/@vl2/custom.vl2/textures/terrain/GMD.SandBurnt.png",
        "/white.png",
      ].map(profile),
    ),
  ).toEqual([4, 5, 3, -1, 0, 1, 2, 6, 7, 8, -1, -1]);
});

it("keeps the cached shader's surface sampler current across disable and re-enable", () => {
  const mask = new DataArrayTexture();
  const terrainDetailStrength = { value: 0.65 };
  const terrainMacroNormalTiling = { value: 4 };
  const tile = createBlendedTerrainMaterial([new Texture(), new Texture()], {
    hasHoles: false,
    paintMasks: mask,
    squareSize: 8,
    detailViewportHeight: { value: 600 },
    terrainDetailStrength,
    terrainCrackStrength: { value: 1 },
    terrainMapView: { value: 0 },
    terrainMacroNormalStrength: { value: 1 },
    terrainMacroNormalTiling,
    terrainNormalStrength: { value: 1 },
    terrainParallaxStrength: { value: 1 },
    terrainDetailFalloff: { value: new Vector4(1, 0, 40, 0.25) },
    detail: createTerrainDetail(8).uniforms,
    lightmap: null,
    debugMode: false,
  });
  tile.setReliefShader(reliefShader);
  const shader = () => {
    const program = {
      ...ShaderLib.standard,
      uniforms: {} as Record<string, { value: unknown }>,
    };
    tile.material.onBeforeCompile(
      program as Parameters<typeof tile.material.onBeforeCompile>[0],
      {} as WebGLRenderer,
    );
    return program;
  };
  const initial = shader();
  const plainKey = tile.material.customProgramCacheKey();
  // A custom palette can use the world-space macro map on its own.
  const macro = new Texture();
  tile.setMacroNormalMap(macro);
  expect(tile.material.customProgramCacheKey()).not.toBe(plainKey);
  const standalone = shader();
  expect(standalone.uniforms.terrainMacroNormalMap.value).toBe(macro);
  expect(standalone.uniforms.terrainMacroNormalTiling).toBe(
    terrainMacroNormalTiling,
  );
  expect(standalone.fragmentShader).toContain(
    "textureGrad(terrainMacroNormalMap",
  );
  expect(standalone.fragmentShader).not.toContain(
    "uniform float terrainSurfaceAnisotropy",
  );
  tile.setMacroNormalMap(null);
  expect(standalone.uniforms.terrainMacroNormalMap.value).toBeNull();
  expect(tile.material.customProgramCacheKey()).toBe(plainKey);
  expect(initial.fragmentShader).not.toContain(
    "uniform float terrainSurfaceAnisotropy",
  );
  // A pending or disabled relief pack still paints the same stock diffuse
  // color. Only the relief variant may read depth from the array.
  expect(initial.fragmentShader).toContain(
    "if (detailEnabled && vTerrainDetailFade > 0.0)",
  );
  expect(initial.fragmentShader).toContain(
    "textureGrad(detailTexture, crackUv",
  );
  expect(initial.fragmentShader).not.toContain("traceTerrainCrack(");
  const slices = [-1, 2];
  tile.setSurfaceMaps({ slices, texture: new DataArrayTexture() });
  const authoredKey = tile.material.customProgramCacheKey();
  expect(authoredKey).not.toBe(plainKey);
  const mapped = shader();
  expect(mapped.fragmentShader).toContain("crackUv = traceTerrainCrack(");
  expect(mapped.fragmentShader).toContain("vec3(albedoUv, 2.0)");
  expect(mapped.fragmentShader).toContain("fineOffset + 2.0");
  expect(mapped.uniforms.terrainFineRepeats.value).toBe(1024);
  expect(mapped.uniforms.terrainDetailStrength).toBe(terrainDetailStrength);
  expect(mapped.fragmentShader).not.toContain("vec3(albedoUv, 0.0)");
  expect(mapped.fragmentShader).toContain("terrainDepthAt(");
  expect(mapped.fragmentShader).not.toContain("scores.x = heights.a");
  expect(initial.fragmentShader).not.toContain("terrainDepthAt(");
  tile.setSurfaceMaps(null);
  expect(tile.material.customProgramCacheKey()).toBe(plainKey);
  expect(mapped.uniforms.terrainLayers.value).toBe(mask);
  const replacement = new DataArrayTexture();
  tile.setSurfaceMaps({ slices, texture: replacement });
  expect(tile.material.customProgramCacheKey()).toBe(authoredKey);
  expect(initial.uniforms.terrainLayers.value).toBe(replacement);
  expect(mapped.uniforms.terrainLayers.value).toBe(replacement);
  const version = tile.material.version;
  const newPixels = new DataArrayTexture();
  tile.setSurfaceMaps({ slices: [...slices], texture: newPixels });
  expect(tile.material.version).toBe(version);
  expect(mapped.uniforms.terrainLayers.value).toBe(newPixels);
  tile.setSurfaceMaps({ slices: [0, -1], texture: newPixels });
  expect(tile.material.version).toBeGreaterThan(version);
  expect(tile.material.customProgramCacheKey()).not.toBe(authoredKey);
  expect(shader().fragmentShader).toContain("vec3(albedoUv, 0.0)");
  // The alpha masks are in mission order. The two pigment channels have a
  // fixed atlas order, even when another mission reverses the pair.
  for (const [slices, grass, dirt] of [
    [[3, 1], "a0", "a1"],
    [[1, 3], "a1", "a0"],
  ] as const) {
    tile.setSurfaceMaps({ slices, texture: newPixels });
    const source = shader().fragmentShader;
    expect(source).toContain(
      `reliefWeights.paint[1] = vec3(${grass}, 0.0, 0.0)`,
    );
    expect(source).toContain(
      `reliefWeights.paint[0] = vec3(0.0, ${dirt}, 0.0)`,
    );
    expect(source).toContain("grainWorld += reliefOffset");
    expect(source).toContain("baseUv = albedoUv /");
  }
});
