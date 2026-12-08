import {
  Camera,
  Color,
  CompressedTexture,
  GLSL3,
  MathUtils,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  SRGBColorSpace,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type WebGLRenderer,
  type BufferGeometry,
  type Texture,
} from "three";
import { srgbToLinear, srgbByteToLinear } from "../colorUtils";
import {
  TERRAIN_BASE_REPEATS,
  TERRAIN_SIZE,
  type TerrainFile,
} from "../terrain";
import {
  TERRAIN_DETAIL_TEXELS_PER_UNIT,
  exposedRockBlend,
  faultPigmentGain,
  stockMudCoverage,
  terrainDetailPedestal,
  type TerrainDetailUniforms,
} from "../terrainMaterial";
import {
  terrainPaints,
  lightRockSlice,
  mossyDirtSlice,
  terrainBaseSliceCount,
  terrainGroupCount,
  terrainBroadSlopeRange,
  terrainProminenceSlice,
  type TerrainSurfaceMaps,
} from "../modern/terrainSurfaceLayout";

export interface FoliageSources {
  textures: readonly Texture[];
  grassHeights?: readonly (number | undefined)[];
  stockSlices?: readonly number[];
  renderer?: WebGLRenderer;
  normals?: BufferGeometry["attributes"][string];
  normalStrength?: { value: number };
  surfaces: TerrainSurfaceMaps | null;
  detail?: TerrainDetailUniforms;
}

interface Pixels {
  data: ArrayLike<number>;
  width: number;
  height: number;
  offset?: number;
}

const imagePixels = new WeakMap<object, Map<string, Pixels>>();
function mipLevel(width: number, limit: number) {
  return Math.max(0, Math.ceil(Math.log2(width / limit)));
}

function renderCompressedMip(
  renderer: WebGLRenderer,
  texture: CompressedTexture,
  target: WebGLRenderTarget,
  level: number,
) {
  // Compressed mips are sampleable but cannot be framebuffer attachments.
  // Matching the target's color space preserves the source color bytes.
  const material = new ShaderMaterial({
    glslVersion: GLSL3,
    uniforms: { sourceMap: { value: texture }, sourceLevel: { value: level } },
    vertexShader: `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: `
      uniform highp sampler2D sourceMap;
      uniform int sourceLevel;
      out vec4 sampledColor;
      void main() {
        sampledColor = texelFetch(sourceMap, ivec2(gl_FragCoord.xy), sourceLevel);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  try {
    renderer.setRenderTarget(target);
    renderer.render(mesh, new Camera());
  } finally {
    mesh.geometry.dispose();
    material.dispose();
  }
}

/** Read a clump-sized mip once from the exact texture bound to the ground.
 * A 2D canvas color-corrects the stock PNGs' gAMA metadata and makes them
 * much darker than the raw bytes sampled by the terrain's WebGL material. */
function pixelsFor(
  texture: Texture,
  widthLimit: number,
  renderer?: WebGLRenderer,
): Pixels | undefined {
  const image = texture.image as {
    width: number;
    height: number;
    data?: ArrayLike<number>;
  } | null;
  if (!image?.width || !image.height) return;
  const compressed = texture instanceof CompressedTexture;
  if (compressed && !texture.mipmaps.length) return;
  const mip = mipLevel(image.width, widthLimit);
  const level = compressed ? Math.min(mip, texture.mipmaps.length - 1) : mip;
  const width = Math.max(1, image.width >> level),
    height = Math.max(1, image.height >> level);
  let sizes = imagePixels.get(image);
  if (!sizes) {
    sizes = new Map();
    imagePixels.set(image, sizes);
  }
  const key = `${texture.colorSpace}:${level}`;
  const cached = sizes.get(key);
  if (cached) return cached;
  if (image.data && level === 0) return { width, height, data: image.data };
  if (!renderer) return;
  const target = new WebGLRenderTarget(width, height, { depthBuffer: false });
  target.texture.colorSpace = texture.colorSpace;
  const previous = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace();
  const previousMip = renderer.getActiveMipmapLevel();
  try {
    if (compressed) {
      renderCompressedMip(renderer, texture, target, level);
    } else {
      renderer.initTexture(texture);
      renderer.initRenderTarget(target);
      renderer.copyTextureToTexture(texture, target.texture, null, null, level);
    }
    const data = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, data);
    const pixels = { width, height, data };
    sizes.set(key, pixels);
    return pixels;
  } finally {
    renderer.setRenderTarget(previous, face, previousMip);
    target.dispose();
  }
}

/** A local patch of the original paint, averaged before lighting. Reuse one
 * small mip per source image across every placement with that paint. */
export function foliageAlbedoSampler(
  texture: Texture,
  renderer?: WebGLRenderer,
) {
  const pixels = pixelsFor(texture, 32, renderer);
  if (!pixels) return;
  const texel = new Vector4();
  return (u: number, v: number, out: Color) => {
    sample(pixels, u, v, texel);
    return out.setRGB(
      texel.x / 255,
      texel.y / 255,
      texel.z / 255,
      SRGBColorSpace,
    );
  };
}

/** Both terrain and DIF albedos keep row zero at V=0 and repeat on both axes. */
function sample(p: Pixels, u: number, v: number, out: Vector4) {
  const x = (u - Math.floor(u)) * p.width - 0.5,
    y = (v - Math.floor(v)) * p.height - 0.5;
  const ix = Math.floor(x),
    iy = Math.floor(y),
    fx = x - ix,
    fy = y - iy;
  const x0 = (ix + p.width) % p.width,
    x1 = (ix + 1) % p.width;
  const y0 = (iy + p.height) % p.height,
    y1 = (iy + 1) % p.height;
  const o = p.offset ?? 0;
  const a = o + 4 * (y0 * p.width + x0),
    b = o + 4 * (y0 * p.width + x1),
    c = o + 4 * (y1 * p.width + x0),
    d = o + 4 * (y1 * p.width + x1);
  for (let i = 0; i < 4; i++)
    out.setComponent(
      i,
      (p.data[a + i] * (1 - fx) + p.data[b + i] * fx) * (1 - fy) +
        (p.data[c + i] * (1 - fx) + p.data[d + i] * fx) * fy,
    );
}

// Box-filter relief at the scale of a root cluster. Microrelief can tip a
// stalk, but one sharp texel should never lay an entire grass crown sideways.
function reliefMip(image: Pixels, limit: number): Pixels {
  const level = mipLevel(image.width, limit);
  if (level === 0) return image;
  const width = Math.max(1, image.width >> level),
    height = Math.max(1, image.height >> level);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * image.height) / height),
      y1 = Math.floor(((y + 1) * image.height) / height);
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * image.width) / width),
        x1 = Math.floor(((x + 1) * image.width) / width);
      const area = (x1 - x0) * (y1 - y0);
      let r = 0,
        g = 0;
      for (let j = y0; j < y1; j++)
        for (let k = x0; k < x1; k++) {
          const pos = (image.offset ?? 0) + (j * image.width + k) * 4;
          r += image.data[pos];
          g += image.data[pos + 1];
        }
      const pos = (y * width + x) * 4;
      data[pos] = Math.round(r / area);
      data[pos + 1] = Math.round(g / area);
    }
  }
  return { width, height, data };
}

export function createFoliageGround(
  terrain: TerrainFile,
  squareSize: number,
  modern: boolean,
  sources?: FoliageSources,
) {
  const block = squareSize * TERRAIN_SIZE,
    baseFootprint = Math.max(1, Math.ceil((block / TERRAIN_BASE_REPEATS) * 4));
  const layers = terrain.textureNames.map((_, i) => {
    const paint = terrainPaints[sources?.stockSlices?.[i] ?? -1];
    const grassHeight = sources?.grassHeights?.[i];
    const meadow =
      paint === "mixedGrass" ||
      paint === "darkGrass" ||
      paint === "lightGrass" ||
      paint === "dryGrass";
    const soil = paint === "mossyDirt";
    return {
      mask: terrain.alphaMaps[i],
      grass: meadow || grassHeight !== undefined,
      meadow,
      soil,
      sand: paint === "burntSand",
      mud: soil,
      bank: !!paint,
      tall:
        grassHeight ??
        (paint === "darkGrass"
          ? 0
          : paint === "mixedGrass" || paint === "dryGrass"
            ? 1
            : 0.7),
      stone: soil
        ? 0.52
        : paint === "mossyRock" || paint === "lightRock"
          ? 1
          : 0,
      color: undefined as Pixels | undefined,
    };
  });
  const hasGrass = layers.some((layer) => layer.grass);
  const hasStones = layers.some((layer) => layer.stone || layer.sand);
  const hasLitter = layers.some((layer) => layer.meadow || layer.soil);
  let loadedColors = false;
  function readColors() {
    if (!sources || loadedColors) return;
    loadedColors = true;
    layers.forEach((layer, i) => {
      if (sources.textures[i])
        layer.color = pixelsFor(
          sources.textures[i],
          baseFootprint,
          sources.renderer,
        );
    });
  }
  if (hasGrass || hasStones) readColors();
  const result = {
    color: new Color(),
    grass: 0,
    stone: 0,
    mud: 0,
    broadleaf: 0,
    twigs: 0,
    roots: 0,
    bank: 0,
    bankGreen: 0,
    tall: 0,
    normal: new Vector3(0, 1, 0),
  };
  const texel = new Vector4();
  const corner = new Vector3();
  const broadSlopeScale =
    (terrainBroadSlopeRange * 64 * TERRAIN_BASE_REPEATS) / block;
  const fineRepeats = Math.max(1, Math.round(block / 2));
  let lastMaps: TerrainSurfaceMaps | null | undefined,
    lastDetail: Texture | null | undefined;
  let lastDetailSlice = -1;
  let broad: (Pixels | undefined)[] = [],
    fine: (Pixels | undefined)[] = [],
    crack: Pixels | undefined,
    detail: Pixels | undefined;
  let gains: (Pixels | undefined)[] = [];
  const gainSamples = Array.from(
    { length: terrainGroupCount },
    () => new Vector4(),
  );
  const paintWeights = new Float64Array(layers.length);
  const colorWeights = new Float64Array(layers.length);
  const meanDetail = new Vector4();
  const clamp = MathUtils.clamp;
  return {
    get hasPaint() {
      readColors();
      return layers.some((layer) => layer.color);
    },
    hasGrass,
    hasStones,
    hasMud: layers.some((layer) => layer.mud && layer.color),
    hasLitter,
    hasBanks: layers.some((layer) => layer.bank && layer.color),
    sync() {
      const maps = sources?.surfaces,
        tex = sources?.detail?.detailTexture.value,
        detailSlice = sources?.detail?.detailSurfaceSlice.value ?? -1;
      if (
        maps === lastMaps &&
        tex === lastDetail &&
        detailSlice === lastDetailSlice
      )
        return false;
      if (maps !== lastMaps) {
        gains = [];
        broad = [];
        fine = [];
        if (maps) {
          const { data, width, height } = maps.texture.image;
          const slice = (i: number): Pixels => ({
            data: data as Uint8Array,
            width,
            height,
            offset: i * width * height * 4,
          });
          const offset = terrainBaseSliceCount;
          const mapped = new Set(maps.slices.filter((i) => i >= 0));
          if (mapped.size > 1) {
            for (const i of mapped) {
              const group = Math.floor(i / 3);
              gains[group] = slice(terrainProminenceSlice + group);
            }
          }
          broad = maps.slices.map((i) => (i >= 0 ? slice(i) : undefined));
          fine = maps.slices.map((i) =>
            i >= 0 ? reliefMip(slice(offset + i), 8) : undefined,
          );
        }
      }
      crack = undefined;
      if (maps && tex && detailSlice >= 0) {
        const { data, width, height } = maps.texture.image;
        // The sampling footprint is a quarter metre on either detail painting.
        const sourceWidth = (tex.image as { width: number }).width;
        crack = reliefMip(
          {
            data: data as Uint8Array,
            width,
            height,
            offset: detailSlice * width * height * 4,
          },
          Math.max(
            1,
            Math.round(sourceWidth / (TERRAIN_DETAIL_TEXELS_PER_UNIT / 4)),
          ),
        );
      }
      if (tex !== lastDetail) {
        detail = tex
          ? pixelsFor(
              tex,
              Math.max(
                1,
                Math.ceil(
                  (tex.image as { width: number }).width /
                    (TERRAIN_DETAIL_TEXELS_PER_UNIT / 4),
                ),
              ),
              sources?.renderer,
            )
          : undefined;
        if (modern && detail) {
          const { data, width, height } = detail;
          meanDetail.set(0, 0, 0, 0);
          for (let i = 0; i < width * height * 4; i += 4)
            meanDetail.add(texel.fromArray(data, i));
          meanDetail.multiplyScalar(1 / (width * height));
        }
      }
      lastMaps = maps;
      lastDetail = tex;
      lastDetailSlice = detailSlice;
      return true;
    },
    /** Results are reused until the next sample. Color is the material's diffuse
     * reflectance in linear light, before the mission sun, sky or fog. */
    sample(
      x: number,
      z: number,
      fineStrength: number,
      crackStrength: number,
      baseOnly = false,
    ) {
      readColors();
      const u = z / block + 0.5,
        v = x / block + 0.5,
        gx = u * TERRAIN_SIZE,
        gy = v * TERRAIN_SIZE;
      const ix = Math.floor(gx),
        iy = Math.floor(gy),
        fx = gx - ix,
        fy = gy - iy,
        m = TERRAIN_SIZE - 1;
      const tl = (iy & m) * TERRAIN_SIZE,
        bl = ((iy + 1) & m) * TERRAIN_SIZE,
        l = ix & m,
        r = (ix + 1) & m;
      const bu = u * TERRAIN_BASE_REPEATS,
        bv = v * TERRAIN_BASE_REPEATS;
      let R = 0,
        G = 0,
        B = 0,
        tall = 0,
        grass = 0,
        stone = 0,
        meadow = 0,
        sand = 0,
        soil = 0,
        bankSoil = 0,
        bankRock = 0,
        mud = 0,
        sx = 0,
        sz = 0,
        total = 0;
      // Match the pigment at a plant's roots to the raised material at this
      // UV. The mission's painted masks still control placement and density.
      for (let group = 0; group < gains.length; group++) {
        const map = gains[group];
        if (map) sample(map, bu, bv, gainSamples[group]);
      }
      let rock = 0;
      for (let i = 0; i < layers.length; i++) {
        const a = layers[i].mask;
        const w =
          ((a[tl + l] * (1 - fx) + a[tl + r] * fx) * (1 - fy) +
            (a[bl + l] * (1 - fx) + a[bl + r] * fx) * fy) /
          255;
        paintWeights[i] = w;
        if (lastMaps?.slices[i] === lightRockSlice) rock += w;
      }
      let scale = 1;
      if (gains.length > 0) {
        const rockPaint = MathUtils.smoothstep(rock, ...exposedRockBlend);
        let covered = 0,
          gainSum = 0;
        for (let i = 0; i < layers.length; i++) {
          const w = paintWeights[i];
          const slice = lastMaps?.slices[i] ?? -1;
          if (slice >= 0) {
            const gain = gainSamples[Math.floor(slice / 3)];
            const fault =
              slice === lightRockSlice || slice === mossyDirtSlice
                ? gain.w / 255
                : 0;
            colorWeights[i] =
              w *
              MathUtils.lerp(
                gain.getComponent(slice % 3) / 128,
                1 + faultPigmentGain * fault,
                rockPaint,
              );
            covered += w;
            gainSum += colorWeights[i];
          }
        }
        scale = gainSum > 0 ? covered / gainSum : 1;
      }
      for (let i = 0; i < layers.length; i++) {
        const layer = layers[i],
          w = paintWeights[i];
        if (w <= 0) continue;
        const paint =
          gains.length > 0 && (lastMaps?.slices[i] ?? -1) >= 0
            ? scale * colorWeights[i]
            : w;
        total += w;
        if (layer.grass) {
          grass += w;
          tall += w * layer.tall;
        }
        stone += w * layer.stone;
        if (layer.meadow) meadow += w;
        if (layer.sand) sand += w;
        if (layer.soil) soil += w;
        if (layer.bank && layer.color) {
          if (layer.grass || layer.soil) bankSoil += w;
          else bankRock += w;
        }
        if (layer.color) sample(layer.color, bu, bv, texel);
        else texel.set(45, 58, 31, 255);
        const lr = srgbByteToLinear[Math.round(texel.x)],
          lg = srgbByteToLinear[Math.round(texel.y)],
          lb = srgbByteToLinear[Math.round(texel.z)];
        const damp =
          layer.mud && layer.color ? stockMudCoverage(lr, lg, lb) : 0;
        mud += w * damp;
        R += (paint * texel.x) / 255;
        G += (paint * texel.y) / 255;
        B += (paint * texel.z) / 255;
        const broadMap = broad[i],
          fineMap = fine[i];
        if (broadMap && !baseOnly) {
          sample(broadMap, bu, bv, texel);
          sz += (broadSlopeScale * paint * (texel.x - 128)) / 127;
          sx += (broadSlopeScale * paint * (texel.y - 128)) / 127;
          if (fineMap && fineStrength > 0) {
            const amount =
              paint * fineStrength * Math.max(texel.w / 255, 0.85 * damp);
            sample(fineMap, u * fineRepeats, v * fineRepeats, texel);
            sz += (amount * (texel.x - 128)) / 127;
            sx += (amount * (texel.y - 128)) / 127;
          }
        }
      }
      sx /= total || 1;
      sz /= total || 1;
      if (!baseOnly && (detail || crack) && sources?.detail) {
        const tile = sources.detail.detailTiling.value,
          du = u * tile.x,
          dv = v * tile.y;
        if (detail) {
          sample(detail, du, dv, texel);
          if (modern) {
            const bias = 255 * (1 + terrainDetailPedestal);
            R *=
              (bias + texel.x - texel.w) / (bias + meanDetail.x - meanDetail.w);
            G *=
              (bias + texel.y - texel.w) / (bias + meanDetail.y - meanDetail.w);
            B *=
              (bias + texel.z - texel.w) / (bias + meanDetail.z - meanDetail.w);
          } else {
            R *= 1 + (texel.x - texel.w) / 255;
            G *= 1 + (texel.y - texel.w) / 255;
            B *= 1 + (texel.z - texel.w) / 255;
          }
        }
        if (crack && crackStrength > 0) {
          sample(crack, du, dv, texel);
          sx += (4 * crackStrength * (texel.y - 128)) / 127;
          sz += (4 * crackStrength * (texel.x - 128)) / 127;
        }
      }
      R = srgbToLinear(R);
      G = srgbToLinear(G);
      B = srgbToLinear(B);
      const green = clamp(0.45 + ((G - R) / (R + G + 0.008)) * 1.65, 0, 1);
      result.color.setRGB(R, G, B);
      result.tall = (tall / (grass || 1)) * (0.67 + 0.33 * green);
      // The mixed turf thins into short ochre blades along a sandy margin.
      result.tall *= 1 - 0.65 * sand;
      result.grass = clamp(
        grass * (0.42 + 0.72 * green) +
          stone * Math.max(0, green - 0.58) * 0.32,
        0,
        1,
      );
      result.stone =
        (stone + 0.12 * sand) * (1 - 0.73 * green) * (1 - 0.7 * grass);
      // Match the barycentric interpolation of the terrain mesh's smooth
      // vertex normals. Geometry rows run opposite to the .ter paint rows.
      const normals = sources?.normals;
      if (normals) {
        const diagonal = ((ix ^ iy) & 1) === 0;
        const d = diagonal ? Math.min(fx, fy) : Math.max(0, fx + fy - 1);
        const top = (TERRAIN_SIZE - (iy & m)) * (TERRAIN_SIZE + 1) + (ix & m);
        const bottom = top - (TERRAIN_SIZE + 1);
        result.normal
          .fromBufferAttribute(normals, top)
          .multiplyScalar(1 - fx - fy + d)
          .addScaledVector(corner.fromBufferAttribute(normals, top + 1), fx - d)
          .addScaledVector(corner.fromBufferAttribute(normals, bottom), fy - d)
          .addScaledVector(corner.fromBufferAttribute(normals, bottom + 1), d)
          .normalize();
      } else result.normal.set(0, 1, 0);
      const normalScale =
        result.normal.y * (sources?.normalStrength?.value ?? 1);
      result.normal.x += normalScale * sx;
      result.normal.z += normalScale * sz;
      result.normal.normalize();
      // A green streak can support a pocket of sod even on mossy rock.
      // Keep this independent of the upward-facing meadow canopy.
      result.bank = clamp(
        bankSoil + 0.38 * bankRock * MathUtils.smoothstep(green, 0.48, 0.82),
        0,
        1,
      );
      result.bankGreen = MathUtils.smoothstep(
        green + 0.16 * meadow - 0.1 * mud,
        0.16,
        0.95,
      );
      result.grass *= clamp((result.normal.y - 0.42) * 2.6, 0, 1);
      // A broken sward gives low plants space to spread. Use the green
      // pigment within mossy soil as well as the native layer transition.
      const edge = 4 * soil * meadow;
      const level = MathUtils.smoothstep(result.normal.y, 0.62, 0.92);
      result.mud = mud * (0.46 + 0.54 * level);
      result.grass *= 1 - 0.72 * result.mud;
      result.stone *= 1 - 0.65 * result.mud;
      result.broadleaf =
        clamp(
          meadow * (0.08 + 0.62 * green) * (1 - 0.7 * sand) +
            soil * (0.025 + 0.58 * green * green) +
            edge * 0.54,
          0,
          1,
        ) *
        (0.12 + 0.88 * level) *
        (1 - 0.8 * result.mud);
      result.twigs =
        (meadow * 0.045 + soil * (0.18 + 0.17 * (1 - green)) + edge * 0.23) *
        (0.38 + 0.62 * level);
      result.roots =
        soil * (0.08 + 0.19 * green + 0.42 * (1 - level)) + edge * 0.25;
      return result;
    },
  };
}

export type FoliageGround = ReturnType<typeof createFoliageGround>;

// The terrain owns this sampler. A world with only trees can initialize it
// lazily, and ground cover and bark then read the same decoded terrain layers.
export const terrainGroundSamplers = new WeakMap<object, () => FoliageGround>();
