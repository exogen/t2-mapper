/**
 * Generic texture setup utilities.
 */
import {
  Data3DTexture,
  DataArrayTexture,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  RedFormat,
  RepeatWrapping,
  SRGBColorSpace,
  Texture,
} from "three";
import type { SceneAssets } from "./assets/sceneAssets";

export function isKtx2TextureUrl(url: string): boolean {
  return /^[^?#]*\.ktx2(?:[?#]|$)/i.test(url);
}

/** Keep an effect invisible while its authored texture is pending. */
export const transparentTexture = new DataTexture(new Uint8Array(4), 1, 1);
transparentTexture.needsUpdate = true;

/** A repeatable, linearly filtered field with one byte per voxel. */
export function sharedNoiseVolume(assets: SceneAssets): Data3DTexture {
  const cache = assets.cache<string, Data3DTexture>(sharedNoiseVolume, (t) =>
    t.dispose(),
  );
  const existing = cache.get("noise");
  if (existing) return existing;
  const voxels = new Uint8Array(32 ** 3);
  let seed = 0x41c64e6d;
  for (let i = 0; i < voxels.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    voxels[i] = seed >>> 24;
  }
  const texture = new Data3DTexture(voxels, 32, 32, 32);
  texture.format = RedFormat;
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.wrapS = texture.wrapT = texture.wrapR = RepeatWrapping;
  texture.needsUpdate = true;
  cache.set("noise", texture);
  return texture;
}

/** Recheck the sampler's GPU cache key while preserving the shared pixels'
 * revision. Three uploads new sampler variants and reuses resident ones.
 * An upload hook, such as DTS zero-border mipmap generation, needs to run
 * even when a matching variant is already resident. */
export function markTextureSamplerUpdate(texture: Texture): void {
  if (texture.onUpdate) texture.needsUpdate = true;
  else texture.version++;
}

export interface TextureSetupOptions {
  /** Texture repeat values [x, y]. Default: [1, 1] */
  repeat?: [number, number];
  /** Disable mipmaps (for alpha-tested textures to prevent artifacts). Default: false */
  disableMipmaps?: boolean;
  /** Override anisotropy level. Default: max supported by the GPU. */
  anisotropy?: number;
  /** Skip sRGB colorspace assignment (for textures sampled in sRGB space). */
  noColorSpace?: boolean;
}

/**
 * Setup a color texture with standard settings for the viewer.
 *
 * @param tex - The texture to configure
 * @param options - Optional configuration
 * @returns The configured texture
 */
export function setupTexture<T extends Texture>(
  tex: T,
  options: TextureSetupOptions = {},
): T {
  const {
    repeat = [1, 1],
    disableMipmaps = false,
    anisotropy,
    noColorSpace = false,
  } = options;

  tex.wrapS = tex.wrapT = RepeatWrapping;
  if (!noColorSpace) {
    tex.colorSpace = SRGBColorSpace;
  }
  tex.repeat.set(...repeat);
  tex.flipY = false; // DDS/DIF textures are already flipped
  tex.anisotropy = anisotropy ?? 1;

  if (disableMipmaps) {
    // Disable mipmaps - prevents checkerboard artifacts on alpha-tested materials
    // because alpha values get averaged at lower mip levels
    tex.generateMipmaps = false;
    tex.minFilter = LinearFilter;
  } else {
    tex.generateMipmaps = !("isCompressedTexture" in tex);
    tex.minFilter =
      !tex.generateMipmaps && tex.mipmaps?.length === 1
        ? LinearFilter
        : LinearMipmapLinearFilter;
  }
  tex.magFilter = LinearFilter;

  // The bitmap loader marks pending samplers once the pixels arrive.
  if (tex.image) markTextureSamplerUpdate(tex);

  return tex;
}

/** Three paint weights per RGBA slice, with primary-tile visibility in the
 * first alpha channel. All six terrain paints share one fragment sampler. */
export function packTerrainMasks(
  masks: readonly Uint8Array[],
  size: number,
  visibility?: ArrayLike<number>,
): DataArrayTexture {
  const depth = Math.max(1, Math.ceil(masks.length / 3));
  const pixels = size * size;
  const rgba = new Uint8Array(depth * pixels * 4);
  for (let layer = 0; layer < depth; layer++) {
    const [r, g, b] = masks.slice(layer * 3, layer * 3 + 3);
    for (let j = 0; j < pixels; j++) {
      const offset = (layer * pixels + j) * 4;
      rgba[offset] = r?.[j] ?? 0;
      rgba[offset + 1] = g?.[j] ?? 0;
      rgba[offset + 2] = b?.[j] ?? 0;
      rgba[offset + 3] = layer === 0 && visibility ? visibility[j] : 255;
    }
  }
  return setupTexture(new DataArrayTexture(rgba, size, size, depth), {
    noColorSpace: true,
    disableMipmaps: true,
  });
}
