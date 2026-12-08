import {
  type BufferGeometry,
  Color,
  CompressedTexture,
  DataArrayTexture,
  DataTexture,
  type Mesh,
  RGB_S3TC_DXT1_Format,
  type ShaderMaterial,
  SRGBColorSpace,
  WebGLRenderTarget,
  type WebGLRenderer,
} from "three";
import { describe, expect, it, vi } from "vitest";
import { TERRAIN_SIZE } from "../terrain";
import { createTerrainDetail } from "../terrainMaterial";
import {
  terrainBroadSlopeRange,
  terrainBaseSliceCount,
  terrainProminenceSlice,
  terrainSurfaceLayerCount,
  firstTerrainDetailSlice,
} from "../modern/terrainSurfaceLayout";
import {
  createFoliageGround,
  foliageAlbedoSampler,
  type FoliageSources,
} from "./foliageGround";

const area = TERRAIN_SIZE ** 2;
it("tints rock pebbles from the local paint across repeated and negative UVs", () => {
  const texture = new DataTexture(
    new Uint8Array([
      112, 70, 38, 255, 81, 104, 65, 255, 93, 101, 122, 255, 167, 151, 114, 255,
    ]),
    2,
    2,
  );
  const sample = foliageAlbedoSampler(texture)!;
  const color = new Color();
  expect(sample(1.25, -0.25, color).getHex()).toBe(0x5d657a);
  expect(sample(-0.25, 1.25, color).getHex()).toBe(0x516841);
});

it("samples and caches an RGBA readback of a compressed paint mip", () => {
  const mips = [64, 32].map((size) => ({
    width: size,
    height: size,
    data: new Uint8Array((size / 4) ** 2 * 8),
  }));
  const texture = new CompressedTexture(mips, 64, 64, RGB_S3TC_DXT1_Format);
  texture.colorSpace = SRGBColorSpace;
  const previous = new WebGLRenderTarget();
  const render = vi.fn((mesh: Mesh<BufferGeometry, ShaderMaterial>) => {
    expect(mesh.material.uniforms.sourceMap.value).toBe(texture);
    expect(mesh.material.uniforms.sourceLevel.value).toBe(1);
  });
  const read = vi.fn(
    (
      target: WebGLRenderTarget,
      _x: number,
      _y: number,
      width: number,
      height: number,
      pixels: Uint8Array,
    ) => {
      expect([width, height]).toEqual([32, 32]);
      expect(target.texture.colorSpace).toBe(SRGBColorSpace);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels.set([55, 88, 33, 255], i);
      }
    },
  );
  const copy = vi.fn();
  const setTarget = vi.fn();
  const renderer = {
    getRenderTarget: () => previous,
    getActiveCubeFace: () => 2,
    getActiveMipmapLevel: () => 1,
    setRenderTarget: setTarget,
    initTexture: vi.fn(),
    initRenderTarget: vi.fn(),
    copyTextureToTexture: copy,
    render,
    readRenderTargetPixels: read,
  } as unknown as WebGLRenderer;

  for (let i = 0; i < 2; i++) {
    const sample = foliageAlbedoSampler(texture, renderer)!;
    expect(sample(0.5, 0.5, new Color()).getHex()).toBe(0x375821);
  }
  expect(render).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  expect(copy).not.toHaveBeenCalled();
  expect(setTarget).toHaveBeenLastCalledWith(previous, 2, 1);
});

const solid = (v: number) => new Uint8Array(area).fill(v);
const bitmap = (colors: number[][]) =>
  new DataTexture(
    new Uint8Array(colors.flatMap((c) => [...c, 255])),
    colors.length,
    1,
  );
const terrain = {
  version: 1,
  minHeight: 0,
  maxHeight: 0,
  heightMap: new Uint16Array(area),
  textureNames: ["LushWorld.GrassMixed", "LushWorld.DirtMossy"],
  alphaMaps: [solid(128), solid(127)],
};
describe("terrain-driven ground cover", () => {
  it("grows meadow cover on Raindance turf and thins it across the burnt sand margin", () => {
    const sample = (grass: number) =>
      createFoliageGround(
        {
          ...terrain,
          textureNames: ["GMD.GrassMixed", "GMD.SandBurnt"],
          alphaMaps: [solid(grass), solid(255 - grass)],
        },
        8,
        true,
        {
          stockSlices: [6, 8],
          textures: [bitmap([[55, 75, 28]]), bitmap([[119, 90, 49]])],
          surfaces: null,
        },
      ).sample(0, 0, 0, 0);
    const turf = sample(255),
      edge = sample(128),
      sand = sample(0);
    expect(turf.broadleaf).toBeGreaterThan(edge.broadleaf);
    expect(edge.broadleaf).toBeGreaterThan(0);
    expect(edge.tall).toBeLessThan(turf.tall);
    expect(sand.grass + sand.broadleaf + sand.mud).toBe(0);
    expect(sand.stone).toBeGreaterThan(0);
  });
  it("samples the resolved albedos at terrain UVs, including negative tiles and the native grid-corner paint interpolation", () => {
    const grass = bitmap([
        [32, 100, 18],
        [84, 58, 43],
      ]),
      soil = bitmap([[90, 44, 28]]);
    const red = Array.from(terrain.alphaMaps, (mask) => mask.slice());
    // World Z advances along paint columns and texture U. At Z=4 the grass
    // weight is halfway between 128/255 and 1. The soil fills the balance.
    red[0][128 * 256 + 129] = 255;
    red[1][128 * 256 + 129] = 0;
    const ground = createFoliageGround(
      { ...terrain, alphaMaps: red },
      8,
      true,
      { textures: [grass, soil], stockSlices: [3, 1], surfaces: null },
    );
    ground.sync();
    const value = ground.sample(0, 4, 0, 0).color.clone();
    const grassWeight = (128 / 255 + 1) / 2;
    // U * 32 = 16 + 4/64. Two texels repeat with their centers at .25/.75.
    const leaf = new Color(51.5 / 255, 84.25 / 255, 27.375 / 255);
    const brown = new Color(90 / 255, 44 / 255, 28 / 255);
    const mixed = brown.lerp(leaf, grassWeight).convertSRGBToLinear();
    expect(value.r).toBeCloseTo(mixed.r, 5);
    expect(value.g).toBeCloseTo(mixed.g, 5);
    expect(value.b).toBeCloseTo(mixed.b, 5);
    expect(ground.sample(-2048, 4 - 2048, 0, 0).color).toEqual(value);
    const grassOnly = createFoliageGround(
      { ...terrain, alphaMaps: [solid(255), solid(0)] },
      8,
      true,
      { textures: [grass, soil], stockSlices: [3, 1], surfaces: null },
    );
    const lush = grassOnly.sample(0, 16, 0, 0).grass;
    expect(grassOnly.sample(0, 48, 0, 0).grass).toBeLessThan(lush);
    const soilOnly = createFoliageGround(
      { ...terrain, alphaMaps: [solid(0), solid(255)] },
      8,
      true,
      { textures: [grass, soil], stockSlices: [3, 1], surfaces: null },
    );
    const exposed = soilOnly.sample(0, 16, 0, 0);
    expect(exposed.grass).toBe(0);
    expect(exposed.stone).toBeGreaterThan(0);
  });
  it.each([
    [3, 1], // LushWorld mixed turf and mossy dirt
    [6, 8], // Raindance mixed turf and sand in the third RGB group
  ])(
    "blends raised slice %i with recessed slice %i while preserving uncovered layers",
    (raised, recessed) => {
      const depth = terrainSurfaceLayerCount;
      const pixels = new Uint8Array(depth * 4).fill(128);
      const gainByte = (slice: number) =>
        (terrainProminenceSlice + Math.floor(slice / 3)) * 4 + (slice % 3);
      pixels[gainByte(recessed)] = 64;
      pixels[gainByte(raised)] = 192;
      const ground = createFoliageGround(
        {
          ...terrain,
          textureNames: [...terrain.textureNames, "custom"],
          alphaMaps: [solid(85), solid(85), solid(85)],
        },
        8,
        true,
        {
          textures: [
            bitmap([[255, 0, 0]]),
            bitmap([[0, 255, 0]]),
            bitmap([[0, 0, 255]]),
          ],
          surfaces: {
            slices: [raised, recessed, -1],
            texture: new DataArrayTexture(pixels, 1, 1, depth),
          },
        },
      );
      ground.sync();
      const color = ground
        .sample(0, 0, 0, 0)
        .color.clone()
        .convertLinearToSRGB();
      expect(color.r).toBeCloseTo(1 / 2);
      expect(color.g).toBeCloseTo(1 / 6);
      expect(color.b).toBeCloseTo(1 / 3);
    },
  );
  it("retains mineral paint between faults and reinforces only the material carrying the seam", () => {
    const depth = terrainSurfaceLayerCount;
    const pixels = new Uint8Array(depth * 4).fill(128);
    const soil = terrainProminenceSlice * 4;
    const rock = soil + 4;
    // Deliberately opposite prominence on the two faces.
    pixels.set([128, 40, 128, 0], soil);
    pixels.set([128, 238, 128, 0], rock);
    const ground = createFoliageGround(
      { ...terrain, alphaMaps: [solid(128), solid(127)] },
      8,
      true,
      {
        textures: [bitmap([[255, 0, 0]]), bitmap([[0, 255, 0]])],
        surfaces: {
          slices: [4, 1],
          texture: new DataArrayTexture(pixels, 1, 1, depth),
        },
      },
    );
    ground.sync();
    const pigment = () =>
      ground.sample(0, 0, 0, 0).color.clone().convertLinearToSRGB();
    const flat = pigment();
    expect(flat.r).toBeCloseTo(128 / 255);
    expect(flat.g).toBeCloseTo(127 / 255);
    pixels[soil + 3] = 255;
    const seam = pigment();
    expect(seam.g).toBeGreaterThan(flat.g);
    expect(seam.r + seam.g).toBeCloseTo(1);
  });
  it("combines signed surface slopes in world axes and drops them when the surface maps are disabled", () => {
    const pixels = new Uint8Array(terrainSurfaceLayerCount * 4).fill(128);
    pixels.set([255, 128, 245, 255, 128, 1, 245, 255]);
    pixels.set([255, 128, 0, 255, 128, 1, 0, 255], terrainBaseSliceCount * 4);
    const packed = new DataArrayTexture(pixels, 1, 1, terrainSurfaceLayerCount);
    const sources: FoliageSources = {
      textures: [],
      stockSlices: [0, 1],
      surfaces: { texture: packed, slices: [0, 1] },
    };
    const ground = createFoliageGround(terrain, 8, true, sources);
    expect(ground.sync()).toBe(true);
    const {
      normal: n,
      broadleaf: bankLeaves,
      roots: bankRoots,
    } = ground.sample(0, 0, 1, 0);
    expect(n.x / n.y).toBeCloseTo(((1 + terrainBroadSlopeRange) * -127) / 255);
    expect(n.z / n.y).toBeCloseTo(((1 + terrainBroadSlopeRange) * 128) / 255);
    expect(ground.sync()).toBe(false);
    sources.surfaces = null;
    expect(ground.sync()).toBe(true);
    const flat = ground.sample(0, 0, 1, 0);
    expect(flat.normal.toArray()).toEqual([0, 1, 0]);
    expect(flat.broadleaf).toBeGreaterThan(bankLeaves);
    expect(flat.roots).toBeLessThan(bankRoots);
  });

  it("keeps the mean authored colour across the modern detail fade and preserves local contrast", () => {
    const paint = bitmap([[82, 57, 43]]);
    // A dark, coloured tile with varying alpha exercises each channel's gain.
    const detail = createTerrainDetail(8);
    detail.setTexture(
      new DataTexture(
        new Uint8Array([12, 24, 48, 255, 110, 88, 60, 180]),
        1,
        2,
      ),
    );
    detail.uniforms.detailTiling.value.set(1, 1);
    const ground = createFoliageGround(terrain, 8, true, {
      textures: [paint, paint],
      detail: detail.uniforms,
      surfaces: null,
    });
    ground.sync();
    const base = ground
      .sample(0, 0, 0, 0, true)
      .color.clone()
      .convertLinearToSRGB();
    const left = ground
      .sample(-512, 0, 0, 0)
      .color.clone()
      .convertLinearToSRGB();
    const right = ground
      .sample(512, 0, 0, 0)
      .color.clone()
      .convertLinearToSRGB();
    expect(right.r).toBeGreaterThan(left.r);
    for (const c of ["r", "g", "b"] as const)
      expect((right[c] + left[c]) / 2).toBeCloseTo(base[c], 5);
  });

  it("includes both repeat edges when filtering crack slopes at the foliage detail mip", () => {
    const size = 256;
    const pageBytes = size * size * 4;
    // Neighbouring detail slices and the paint mask carry unrelated values.
    const atlas = new Uint8Array((terrainSurfaceLayerCount + 1) * pageBytes);
    const data = atlas.subarray(
      (firstTerrainDetailSlice + 1) * pageBytes,
      (firstTerrainDetailSlice + 2) * pageBytes,
    );
    data.fill(128);
    for (let i = 0; i < size; i++) {
      data[(i * size + size - 1) * 4] = 255;
      data[((size - 1) * size + i) * 4 + 1] = 255;
    }
    const detail = createTerrainDetail(8);
    const paint = new DataTexture(new Uint8Array(pageBytes), size, size);
    detail.setTexture(paint, firstTerrainDetailSlice + 1);
    detail.uniforms.detailTiling.value.set(1, 1);
    const ground = createFoliageGround(terrain, 8, true, {
      textures: [],
      detail: detail.uniforms,
      surfaces: {
        texture: new DataArrayTexture(
          atlas,
          size,
          size,
          terrainSurfaceLayerCount + 1,
        ),
        slices: [-1, -1],
      },
    });
    ground.sync();
    // Last mip texel center, tile edge, and the same center one tile back.
    for (const [pos, delta] of [
      [960, 8],
      [1024, 4],
      [-1088, 8],
    ]) {
      const n = ground.sample(pos, pos, 0, 1).normal;
      expect(n.x / n.y).toBeCloseTo((4 * delta) / 127);
      expect(n.z / n.y).toBeCloseTo((4 * delta) / 127);
    }
    detail.setTexture(paint);
    expect(ground.sync()).toBe(true);
    expect(ground.sample(960, 960, 0, 1).normal.toArray()).toEqual([0, 1, 0]);
  });
});

it("places ground cover from both the native paint and the pigment within a layer", () => {
  const soil = bitmap([
    [42, 86, 29],
    [115, 73, 42],
  ]);
  const layers = (name: string, paint: Uint8Array[], slice: number) =>
    createFoliageGround(
      {
        ...terrain,
        textureNames: [name, "LushWorld.DirtMossy"],
        alphaMaps: paint,
      },
      8,
      true,
      { textures: [soil, soil], stockSlices: [slice, 1], surfaces: null },
    );
  const moss = layers("Custom.Meadow", [solid(0), solid(255)], 3);
  const lush = { ...moss.sample(0, 16, 0, 0) };
  const bare = { ...moss.sample(0, 48, 0, 0) };
  expect(lush.broadleaf).toBeGreaterThan(bare.broadleaf);
  expect(bare.twigs).toBeGreaterThan(lush.twigs);
  expect(bare.stone).toBeGreaterThan(lush.stone);
  const edge = layers("Custom.Meadow", [solid(128), solid(127)], 3);
  expect(edge.sample(0, 16, 0, 0).broadleaf).toBeGreaterThan(lush.broadleaf);
  expect(edge.sample(0, 16, 0, 0).roots).toBeGreaterThan(0);
  for (const name of ["LushWorld.RockMossy", "IceWorld.Snow"]) {
    const ground = layers(
      name,
      [solid(255), solid(0)],
      name === "IceWorld.Snow" ? -1 : 2,
    );
    expect(ground.sample(0, 16, 0, 0)).toMatchObject({
      broadleaf: 0,
      twigs: 0,
      roots: 0,
    });
  }
});

it("reads mud from dark stock earth at terrain UVs and blends it out across the native paint", () => {
  const dirt = bitmap([
    [43, 36, 18],
    [108, 102, 61],
    [28, 42, 18],
    [36, 32, 15],
  ]);
  const make = (amount: number, slice: number) =>
    createFoliageGround(
      {
        ...terrain,
        textureNames: ["LushWorld.DirtMossy", "LushWorld.GrassDark"],
        alphaMaps: [solid(amount), solid(255 - amount)],
      },
      8,
      true,
      {
        textures: [dirt, bitmap([[20, 26, 12]])],
        stockSlices: [slice, 0],
        surfaces: null,
      },
    );
  const earth = make(255, 1),
    blend = make(128, 1);
  const dark = earth.sample(0, 8, 0, 0).mud;
  expect(dark).toBeGreaterThan(0.9);
  expect(earth.sample(0, 24, 0, 0).mud).toBe(0);
  expect(earth.sample(0, 40, 0, 0).mud).toBe(0);
  expect(earth.sample(-2048, 8 - 2048, 0, 0).mud).toBeCloseTo(dark);
  expect(blend.sample(0, 8, 0, 0).mud).toBeCloseTo((dark * 128) / 255);
  expect(make(0, 1).sample(0, 8, 0, 0).mud).toBe(0);
  const override = make(255, -1);
  expect(override.hasMud).toBe(false);
  expect(override.sample(0, 8, 0, 0).mud).toBe(0);
});

it("allows hillside pockets on green stock rock and excludes replacement art", () => {
  const rock = bitmap([
    [81, 80, 78],
    [57, 92, 43],
  ]);
  const ground = (slices: number[] | undefined) =>
    createFoliageGround(
      {
        ...terrain,
        textureNames: ["LushWorld.RockMossy"],
        alphaMaps: [solid(255)],
      },
      8,
      true,
      { textures: [rock], stockSlices: slices, surfaces: null },
    );
  const stock = ground([2]);
  expect(stock.hasBanks).toBe(true);
  expect(stock.sample(0, 16, 0, 0).bank).toBe(0);
  expect(stock.sample(0, 48, 0, 0).bank).toBeCloseTo(0.38);
  for (const slices of [[-1], undefined]) {
    const replacement = ground(slices);
    expect(replacement.hasBanks).toBe(false);
    expect(replacement.sample(0, 48, 0, 0).bank).toBe(0);
  }
});
