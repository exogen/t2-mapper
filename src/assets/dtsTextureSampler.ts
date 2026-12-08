import {
  LinearFilter,
  LinearMipmapLinearFilter,
  RGBAFormat,
  Texture,
  TextureSource,
  UnsignedByteType,
  type CompressedTexture,
  type DataTexture,
} from "three";
import { invalidateDTSZeroBorderMipmaps } from "../dts/dtsMipmaps";

/** DTS models and their view clones keep the same sampler during a load or rebind. */
export class DTSTextureSampler extends Texture {
  declare readonly isCompressedTexture?: true;
  declare readonly isDataTexture?: true;
  private useMipmaps: boolean;

  constructor(useMipmaps = true) {
    super();
    this.useMipmaps = useMipmaps;
  }

  override copy(source: Texture): this {
    super.copy(source);
    if (source instanceof DTSTextureSampler)
      this.useMipmaps = source.useMipmaps;
    this.setStorageType(source);
    return this;
  }

  private setStorageType(texture?: Texture) {
    const storage = this as {
      isCompressedTexture?: true;
      isDataTexture?: true;
    };
    if (
      (texture as Partial<CompressedTexture> | undefined)?.isCompressedTexture
    )
      storage.isCompressedTexture = true;
    else delete storage.isCompressedTexture;
    if ((texture as Partial<DataTexture> | undefined)?.isDataTexture)
      storage.isDataTexture = true;
    else delete storage.isDataTexture;
  }

  bindSource(texture?: Texture): void {
    this.setStorageType(texture);
    this.source = texture?.source ?? new TextureSource(null);
    this.mipmaps = texture?.mipmaps ?? [];
    this.format = texture?.format ?? RGBAFormat;
    this.internalFormat = texture?.internalFormat ?? null;
    this.type = texture?.type ?? UnsignedByteType;
    this.normalized = texture?.normalized ?? false;
    this.unpackAlignment = texture?.unpackAlignment ?? 4;
    this.premultiplyAlpha = texture?.premultiplyAlpha ?? false;
    const authoredMipmaps = this.isCompressedTexture || this.isDataTexture;
    this.generateMipmaps =
      this.useMipmaps && (!authoredMipmaps || !!texture?.generateMipmaps);
    this.minFilter =
      this.useMipmaps && (this.generateMipmaps || this.mipmaps.length > 1)
        ? LinearMipmapLinearFilter
        : LinearFilter;
  }
}

export function bindBitmapSamplerSource(
  target: Texture,
  source?: Texture,
): void {
  if (target instanceof DTSTextureSampler) {
    target.bindSource(source);
  } else if (target.source !== source?.source) {
    target.source = source?.source ?? new TextureSource(null);
    invalidateDTSZeroBorderMipmaps(target);
  }
}
