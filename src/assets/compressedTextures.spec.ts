import {
  CompressedTexture,
  LinearFilter,
  NoColorSpace,
  RepeatWrapping,
  RGBA_ASTC_4x4_Format,
  RGBA_ETC2_EAC_Format,
  SRGBColorSpace,
  type WebGLRenderer,
} from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneAssets } from "./sceneAssets";
import {
  surfaceImageFallback,
  surfaceMapUrl,
  RESOURCE_ROOT_URL,
} from "../loaders";
import {
  loadCompressedSurfaceTexture,
  loadKtx2ColorTexture,
  loadSurfaceTexture,
} from "./compressedTextures";
import { setupTexture } from "../textureUtils";
import { loadAssetTexture, retainAssetTexture } from "./htmlTextures";

const decoder = vi.hoisted(() => ({
  init: vi.fn(async () => {}),
  parse:
    vi.fn<
      (
        bytes: ArrayBuffer,
        complete: (texture: CompressedTexture) => void,
      ) => void
    >(),
  dispose: vi.fn(),
}));

vi.mock("three/addons/loaders/KTX2Loader.js", () => ({
  KTX2Loader: class {
    init = decoder.init;
    parse = decoder.parse;
    dispose = decoder.dispose;

    setTranscoderPath() {
      return this;
    }
    detectSupport() {
      return this;
    }
  },
}));

const url = "/base/textures/rocks.normal.ktx2";

function renderer(astc = true) {
  return {
    capabilities: { getMaxAnisotropy: () => 1 },
    extensions: {
      has: (name: string) => astc && name === "WEBGL_compressed_texture_astc",
    },
  } as unknown as WebGLRenderer;
}

it("keeps standard color textures compressed with one mip level on ETC2", async () => {
  const assets = new SceneAssets();
  const mip = { data: new Uint8Array(16), width: 4, height: 4 };
  const decoded = new CompressedTexture([mip], 4, 4, RGBA_ETC2_EAC_Format);
  decoder.parse.mockImplementation((_bytes, complete) => complete(decoded));
  const loadImage = vi.fn();
  try {
    const texture = await loadKtx2ColorTexture(
      url,
      renderer(false),
      assets,
      "demand",
      loadImage,
    );
    setupTexture(texture);
    expect(texture).toBe(decoded);
    expect(texture.minFilter).toBe(LinearFilter);
    expect(texture.generateMipmaps).toBe(false);
    expect(loadImage).not.toHaveBeenCalled();
  } finally {
    assets.dispose();
  }
});

it("keeps an installed KTX2 draw texture alive across texture-scope refreshes", async () => {
  const gpu = renderer();
  const assets = new SceneAssets(() => gpu);
  const texture = decodedTexture();
  decoder.parse.mockImplementation((_bytes, complete) => complete(texture));
  const dispose = vi.fn();
  texture.addEventListener("dispose", dispose);

  try {
    await expect(loadAssetTexture(url, assets.textures)).resolves.toBe(texture);
    const bind = vi.fn();
    const stop = assets.bindTextures(bind, (next) =>
      retainAssetTexture(url, next),
    );
    assets.refreshTextures();
    assets.refreshTextures();
    await expect(loadAssetTexture(url, assets.textures)).resolves.toBe(texture);
    expect(bind).toHaveBeenCalledOnce();
    expect(decoder.parse).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    stop();
  } finally {
    assets.dispose();
  }
  expect(dispose).toHaveBeenCalledOnce();
  expect(texture.image).toBeNull();
});

function decodedTexture() {
  const mips = [5, 2, 1].map((dimension) => ({
    data: new Uint8Array(16 * Math.ceil(dimension / 4) ** 2),
    width: dimension,
    height: dimension,
  }));
  const texture = new CompressedTexture(mips, 5, 5, RGBA_ASTC_4x4_Format);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

beforeEach(() => {
  decoder.init.mockClear();
  decoder.parse.mockReset();
  decoder.dispose.mockClear();
  vi.stubGlobal("Worker", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([42]))),
  );
});

afterEach(() => vi.unstubAllGlobals());

it("skips compressed data maps and the decoder without a high-quality GPU format", async () => {
  const assets = new SceneAssets();
  expect(
    await loadCompressedSurfaceTexture(url, renderer(false), assets, 1),
  ).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  expect(decoder.init).not.toHaveBeenCalled();
  assets.dispose();
});

it("selects a generic paint's KTX2 and falls back to its own image on an unsupported GPU or a failed decode", async () => {
  const source =
    RESOURCE_ROOT_URL + "@vl2/skins.vl2/textures/skins/Oldwood.png";
  const url = surfaceMapUrl(source, "normal")!;
  expect(url).toMatch(/Oldwood\.normal\.ktx2$/);
  expect(
    surfaceMapUrl(source.replace("skins.vl2", "other.vl2"), "normal"),
  ).toBeUndefined();
  const image = vi.fn(async (_url: string) => decodedTexture());
  const assets = new SceneAssets();
  try {
    await loadSurfaceTexture(url, renderer(false), assets, 1, image);
    expect(image).toHaveBeenCalledWith(surfaceImageFallback(url));
    expect(fetch).not.toHaveBeenCalled();
    decoder.parse.mockImplementation((_bytes, done) => done(decodedTexture()));
    const loaded = await loadSurfaceTexture(url, renderer(), assets, 1, image);
    expect(loaded.name).toBe(url);
    expect(image).toHaveBeenCalledOnce();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await loadSurfaceTexture(url, renderer(), assets, 1, image);
    expect(image).toHaveBeenCalledTimes(2);
  } finally {
    assets.dispose();
  }
});

it("shares valid scene textures by renderer and keeps their packed channels linear", async () => {
  const assets = new SceneAssets();
  const host = renderer();
  decoder.parse.mockImplementation((_buffer, complete) =>
    complete(decodedTexture()),
  );

  const [first, second] = await Promise.all([
    loadCompressedSurfaceTexture(url, host, assets, 4),
    loadCompressedSurfaceTexture(url, host, assets, 4),
  ]);
  const nextHost = await loadCompressedSurfaceTexture(
    url,
    renderer(),
    assets,
    4,
  );
  expect(first).toBe(second);
  expect(first).not.toBe(nextHost);
  expect(first).toMatchObject({
    colorSpace: NoColorSpace,
    wrapS: RepeatWrapping,
    wrapT: RepeatWrapping,
    anisotropy: 4,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(decoder.parse).toHaveBeenCalledTimes(2);
  assets.dispose();
  await vi.waitFor(() => expect(decoder.dispose).toHaveBeenCalledTimes(2));
});

it("shares the world decoder across rock, interior and refreshed texture scopes", async () => {
  const host = renderer();
  const world = new SceneAssets(() => host);
  decoder.parse.mockImplementation((_bytes, done) => done(decodedTexture()));
  try {
    await Promise.all(
      [world, world.textures].map((scope) =>
        loadCompressedSurfaceTexture(url, host, scope, 4),
      ),
    );
    world.refreshTextures();
    await loadCompressedSurfaceTexture(url, host, world.textures, 4);
    expect(decoder.init).toHaveBeenCalledOnce();
    expect(decoder.dispose).not.toHaveBeenCalled();
  } finally {
    world.dispose();
  }
  await vi.waitFor(() => expect(decoder.dispose).toHaveBeenCalledOnce());
});

it("allows an in-flight transcode to finish before disposing its retired scene decoder", async () => {
  const assets = new SceneAssets();
  const decoded = decodedTexture();
  const textureDisposal = vi.spyOn(decoded, "dispose");
  const pending = loadCompressedSurfaceTexture(url, renderer(), assets, 4);
  const rejection = expect(pending).rejects.toMatchObject({
    name: "AbortError",
  });
  await vi.waitFor(() => expect(decoder.parse).toHaveBeenCalledOnce());
  assets.dispose();
  expect(decoder.dispose).not.toHaveBeenCalled();

  const [, complete] = decoder.parse.mock.calls[0];
  complete(decoded);
  await rejection;
  expect(textureDisposal).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(decoder.dispose).toHaveBeenCalledOnce());
});
