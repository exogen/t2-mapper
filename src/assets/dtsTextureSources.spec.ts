import {
  CompressedTexture,
  DataTexture,
  RGBA_ASTC_4x4_Format,
  type WebGLRenderer,
} from "three";
import { afterEach, expect, it, vi } from "vitest";
import { surfaceImageFallback } from "../loaders";
import { decodeKtx2ColorTexture } from "./compressedTextures";
import {
  dtsKtx2TextureUrl,
  loadDtsKtx2Texture,
  readyDtsKtx2Texture,
} from "./dtsTextureSources";
import { SceneAssets } from "./sceneAssets";

vi.mock("./compressedTextures", () => ({ decodeKtx2ColorTexture: vi.fn() }));
vi.mock("../loaders", () => ({ surfaceImageFallback: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function refresh(world: SceneAssets, url: string) {
  let ready;
  const unsubscribe = world.onTexturesChanged(() => {
    ready = readyDtsKtx2Texture(url, world.textures);
  });
  world.refreshTextures();
  unsubscribe();
  return ready;
}

it("deduplicates DTS transcodes, promotes queued work and retains the texture across refresh", async () => {
  const url = "/textures/example.ktx2";
  const world = new SceneAssets();
  const initial = world.textures;
  const mip = { data: new Uint8Array(16), width: 4, height: 4 };
  const texture = new CompressedTexture([mip], 4, 4, RGBA_ASTC_4x4_Format);
  const dispose = vi.spyOn(texture, "dispose");
  vi.mocked(decodeKtx2ColorTexture).mockResolvedValueOnce(texture);

  try {
    const preload = loadDtsKtx2Texture(url, initial, "speculative");
    expect(loadDtsKtx2Texture(url, initial, "critical")).toBe(preload);
    expect(await preload).toBe(texture);
    expect(decodeKtx2ColorTexture).toHaveBeenCalledExactlyOnceWith(
      url,
      undefined,
      initial,
      "critical",
      expect.any(Object),
    );
    expect(dtsKtx2TextureUrl(texture.clone())).toBe(url);
    expect(refresh(world, url)).toBe(texture);
    expect(await loadDtsKtx2Texture(url, world.textures)).toBe(texture);
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    world.dispose();
  }
  expect(dispose).toHaveBeenCalledOnce();
});

it("retains a raster fallback and its real source across refresh", async () => {
  const url = "/textures/fallback.ktx2";
  const webp = "/textures/fallback.webp";
  const world = new SceneAssets();
  const image = { width: 4, height: 4, close: vi.fn() };
  vi.mocked(decodeKtx2ColorTexture).mockRejectedValueOnce(
    new Error("decoding failed"),
  );
  vi.mocked(surfaceImageFallback).mockReturnValueOnce(webp);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => image),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Blob())),
  );

  try {
    const texture = await loadDtsKtx2Texture(url, world.textures);
    expect(texture.image).toBe(image);
    expect(dtsKtx2TextureUrl(texture)).toBe(webp);
    expect(refresh(world, url)).toBe(texture);
    expect(image.close).not.toHaveBeenCalled();
  } finally {
    world.dispose();
  }
  expect(image.close).toHaveBeenCalledOnce();
});

it("decodes for the renderer after a renderer-less preload has settled", async () => {
  const url = "/textures/early.ktx2";
  let renderer: WebGLRenderer | undefined;
  const world = new SceneAssets(() => renderer);
  const initial = world.textures;
  const rgba = new DataTexture(new Uint8Array(64), 4, 4);
  const mip = { data: new Uint8Array(16), width: 4, height: 4 };
  const compressed = new CompressedTexture([mip], 4, 4, RGBA_ASTC_4x4_Format);
  const disposeRgba = vi.spyOn(rgba, "dispose");
  const disposeCompressed = vi.spyOn(compressed, "dispose");
  // KTX2Loader's declaration says CompressedTexture, but it can also return
  // a DataTexture for a raw uncompressed KTX2.
  vi.mocked(decodeKtx2ColorTexture).mockImplementation(async (_url, target) =>
    target ? compressed : (rgba as unknown as CompressedTexture),
  );

  try {
    expect(await loadDtsKtx2Texture(url, initial, "speculative")).toBe(rgba);
    renderer = {} as WebGLRenderer;
    expect(readyDtsKtx2Texture(url, initial)).toBeUndefined();
    expect(await loadDtsKtx2Texture(url, initial)).toBe(compressed);
    expect(refresh(world, url)).toBe(compressed);
    expect(disposeRgba).toHaveBeenCalledOnce();
    expect(disposeCompressed).not.toHaveBeenCalled();
  } finally {
    world.dispose();
  }
  expect(disposeCompressed).toHaveBeenCalledOnce();
});
