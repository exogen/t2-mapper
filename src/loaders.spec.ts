import { expect, it, vi } from "vitest";
import {
  assetCompanionUrl,
  audioToUrl,
  exactResourceUrl,
  getUrlForPath,
  guiTextureToUrl,
  optionalResourceUrl,
  optionalTextureUrl,
  originalTextureUrl,
  renderProfileUrl,
  RESOURCE_ROOT_URL,
  surfaceImageFallback,
  surfaceMapUrl,
  textureImageToUrl,
  textureToUrl,
} from "./loaders";
import * as manifest from "./manifest";
import { ResourceVariant } from "./resourcePaths";
import { settingsStore } from "./state/settingsStore";

it("prefers KTX2 and WebP for extensionless textures with eligible sources", () => {
  const stem = "textures/gui/test-preferred-format";
  const ktx2 = stem + ".ktx2";
  const webp = stem + ".webp";
  const jpg = stem + ".jpg";
  const png = stem + ".png";
  const resources = manifest.getResourceMap();
  const find = manifest.getStandardTextureResourceKey;

  try {
    resources[ktx2] = [ktx2, ["yHDTextures2.0.vl2"]];
    resources[webp] = [webp, ["textures.vl2"]];
    resources[jpg] = [jpg, ["textures.vl2"]];
    resources[png] = [png, ["textures.vl2"]];

    expect(find(stem)).toBe(ktx2);
    expect(find(stem, false)).toBe(webp);
    expect(find(png)).toBe(png);
    expect(textureImageToUrl("gui/test-preferred-format")).toBe(
      getUrlForPath(webp),
    );
    expect(guiTextureToUrl("test-preferred-format.ktx2")).toBe(
      getUrlForPath(webp),
    );
    expect(guiTextureToUrl("test-preferred-format.png")).toBe(
      getUrlForPath(png),
    );

    resources[ktx2].splice(1, 0, ["textures.vl2"]);
    expect(find(stem, false)).toBe(ktx2);
    expect(manifest.getWinningSourcePath(ktx2)).toContain("yHDTextures2.0.vl2");
    expect(manifest.getStandardDefinitionSourcePath(ktx2)).toContain(
      "textures.vl2",
    );

    resources[stem] = [stem, ["textures.vl2"]];
    expect(find(stem)).toBe(stem);

    delete resources[stem];
    delete resources[ktx2];
    delete resources[webp];
    expect(find(stem)).toBe(jpg);
  } finally {
    for (const key of [stem, ktx2, webp, jpg, png]) delete resources[key];
  }
});

it("finds the preferred raster fallback in the KTX2 source", () => {
  const stem = "textures/test-preferred-fallback";
  const ktx2 = stem + ".ktx2";
  const webp = stem + ".webp";
  const jpg = stem + ".jpg";
  const png = stem + ".png";
  const resources = manifest.getResourceMap();
  try {
    resources[ktx2] = [ktx2, ["textures.vl2"]];
    resources[webp] = [webp, ["skins.vl2"]];
    resources[jpg] = [jpg, ["textures.vl2"]];
    resources[png] = [png, ["textures.vl2"]];
    const url = getUrlForPath(ktx2) + "?v=1";

    expect(surfaceImageFallback(url)).toBe(getUrlForPath(jpg));
    delete resources[jpg];
    expect(surfaceImageFallback(url)).toBe(getUrlForPath(png));
  } finally {
    for (const key of [ktx2, webp, jpg, png]) delete resources[key];
  }
});

it("applies format preferences to explicit names, native images and companion maps", () => {
  const stem = "textures/gui/test-format-preferences";
  const png = stem + ".png";
  const webp = stem + ".webp";
  const ktx2 = webp + ".ktx2";
  const normalPng = `textures/gui/@test-format-preferences.png/test-format-preferences.normal.png`;
  const normalWebp = normalPng.replace(/\.png$/, ".webp");
  const normalKtx2 = normalPng.replace(/\.png$/, ".ktx2");
  const resources = manifest.getResourceMap();
  const keys = [png, webp, ktx2, normalPng, normalWebp, normalKtx2];
  const { loadKtx2Textures, loadWebpTextures } = settingsStore.getState();
  try {
    for (const key of keys) resources[key] = [key, ["textures.vl2"]];
    resources[png].push(["skins.vl2"]);
    const localPng = getUrlForPath(png).replace(
      "/skins.vl2/",
      "/textures.vl2/",
    );
    const albedo = getUrlForPath(png, undefined, false);
    const webpUrl = getUrlForPath(webp);
    const ktx2Url = getUrlForPath(ktx2);

    settingsStore.setState({ loadKtx2Textures: true, loadWebpTextures: true });
    expect(textureToUrl("gui/test-format-preferences.webp")).toBe(ktx2Url);
    expect(guiTextureToUrl("test-format-preferences.webp")).toBe(webpUrl);
    expect(surfaceMapUrl(localPng, "normal")).toBe(getUrlForPath(normalKtx2));

    settingsStore.setState({ loadKtx2Textures: false });
    expect(textureToUrl("gui/test-format-preferences")).toBe(webpUrl);
    expect(surfaceMapUrl(localPng, "normal")).toBe(getUrlForPath(normalWebp));

    settingsStore.setState({ loadWebpTextures: false });
    expect(textureToUrl("gui/test-format-preferences.webp")).toBe(localPng);
    expect(textureToUrl("gui/test-format-preferences.webp.ktx2")).toBe(
      localPng,
    );
    expect(guiTextureToUrl("test-format-preferences")).toBe(localPng);
    expect(optionalTextureUrl(webp)).toBe(localPng);
    expect(surfaceMapUrl(localPng, "normal")).toBe(getUrlForPath(normalPng));
    expect(surfaceImageFallback(ktx2Url)).toBe(localPng);

    settingsStore.setState({ loadKtx2Textures: true });
    expect(textureToUrl("gui/test-format-preferences.webp")).toBe(ktx2Url);
    expect(surfaceMapUrl(localPng, "normal")).toBe(getUrlForPath(normalKtx2));

    settingsStore.setState({ loadKtx2Textures: false });
    resources[png] = [png, ["skins.vl2"]];
    expect(textureToUrl("gui/test-format-preferences.webp")).toBe(webpUrl);
    expect(originalTextureUrl(ktx2Url)).toBe(webpUrl);
    expect(surfaceMapUrl(albedo, "normal")).toBeUndefined();
  } finally {
    for (const key of keys) delete resources[key];
    settingsStore.setState({ loadKtx2Textures, loadWebpTextures });
  }
});

it.each([true, false])(
  "resolves generated KTX2 from the same archive when preferred (%s)",
  async (loadKtx2Textures) => {
    const generated = "textures/skins/oldwood.png.ktx2";
    const guiGenerated = "textures/gui/bloodeagle.png.ktx2";
    const detailGenerated = "textures/details/lushdet2.png.ktx2";
    const resources = manifest.getResourceMap();
    const previousResources = [generated, guiGenerated, detailGenerated].map(
      (key) => [key, resources[key]] as const,
    );
    const before = settingsStore.getState();
    try {
      resources[generated] = ["textures/skins/Oldwood.PNG.KTX2", ["skins.vl2"]];
      resources[guiGenerated] = [
        "textures/gui/bloodeagle.png.ktx2",
        ["textures.vl2"],
      ];
      resources[detailGenerated] = [
        "textures/details/LushDet2.png.ktx2",
        ["textures.vl2"],
        ["yHDTextures2.0.vl2"],
      ];
      settingsStore.setState({
        graphicsMode: "classic",
        hdTexturesEnabled: true,
        loadKtx2Textures,
      });
      const hd = getUrlForPath("textures/skins/oldwood.png");
      expect(hd).toContain("/@vl2/yHDTextures2.0.vl2/");
      expect(textureToUrl("skins/Oldwood")).toBe(hd);
      const { terrainDetailTextureUrls } =
        await import("./engine/terrainTileMaterial");
      expect(terrainDetailTextureUrls("details/LushDet2")).toEqual([
        getUrlForPath(
          loadKtx2Textures ? detailGenerated : "textures/details/lushdet2.png",
          undefined,
          false,
        ),
      ]);
      settingsStore.setState({ hdTexturesEnabled: false });
      const source = getUrlForPath(
        "textures/skins/oldwood.png",
        undefined,
        false,
      );
      const variant = getUrlForPath(generated);
      const selected = textureToUrl("skins/Oldwood.png");
      expect(selected).toBe(loadKtx2Textures ? variant : source);
      expect(textureToUrl("skins/Oldwood")).toBe(selected);
      expect(originalTextureUrl(variant)).toBe(source);
      expect(surfaceImageFallback(variant)).toBe(source);
      expect(renderProfileUrl(selected)).toMatch(/Oldwood\.render\.json$/);
      expect(renderProfileUrl(selected)).toBe(renderProfileUrl(source));
      expect(surfaceMapUrl(selected, "normal")).toBe(
        surfaceMapUrl(source, "normal"),
      );
      expect(guiTextureToUrl("bloodeagle")).toBe(
        getUrlForPath("textures/gui/bloodeagle.png", undefined, false),
      );

      settingsStore.setState({
        graphicsMode: "modern",
        hdTexturesEnabled: true,
      });
      expect(textureToUrl("skins/Oldwood.png")).toBe(selected);
    } finally {
      for (const [key, entry] of previousResources) {
        if (entry) resources[key] = entry;
        else delete resources[key];
      }
      settingsStore.setState({
        graphicsMode: before.graphicsMode,
        hdTexturesEnabled: before.hdTexturesEnabled,
        loadKtx2Textures: before.loadKtx2Textures,
      });
    }
  },
);

it("uses listed KTX2 variants from the selected VL2 with its original casing", () => {
  const source = "textures/skins/test-compact-variant.png";
  const variant = source + ".ktx2";
  const stock = "textures/skins/Test-Compact-Variant.PNG";
  const hd = "textures/SKINS/test-compact-variant.png";
  const stockUrl = `${RESOURCE_ROOT_URL}@vl2/skins.vl2/${stock}`;
  const hdUrl = `${RESOURCE_ROOT_URL}@vl2/yHDTextures2.0.vl2/${hd}`;
  const resources = manifest.getResourceMap();
  const before = settingsStore.getState();
  try {
    resources[source] = [
      stock,
      ["skins.vl2", null, [ResourceVariant.Ktx2]],
      ["yHDTextures2.0.vl2", hd],
    ];
    settingsStore.setState({
      graphicsMode: "classic",
      hdTexturesEnabled: true,
      loadKtx2Textures: true,
    });
    expect(textureToUrl("skins/test-compact-variant")).toBe(hdUrl);
    expect(getUrlForPath(variant)).toBe(stockUrl + ".ktx2");
    expect(
      exactResourceUrl(`@vl2/yHDTextures2.0.vl2/${hd}.ktx2`),
    ).toBeUndefined();
    expect(optionalResourceUrl(variant)).toBe(stockUrl + ".ktx2");
    expect(resources[variant]).toBeUndefined();

    resources[source][2] = ["yHDTextures2.0.vl2", hd, [ResourceVariant.Ktx2]];
    expect(textureToUrl("skins/test-compact-variant")).toBe(hdUrl + ".ktx2");
    expect(optionalResourceUrl(variant)).toBe(hdUrl + ".ktx2");
    expect(originalTextureUrl(hdUrl + ".ktx2")).toBe(hdUrl);

    settingsStore.setState({ hdTexturesEnabled: false });
    expect(textureToUrl("skins/test-compact-variant.png")).toBe(
      stockUrl + ".ktx2",
    );
    expect(surfaceImageFallback(stockUrl + ".ktx2")).toBe(stockUrl);
    settingsStore.setState({ loadKtx2Textures: false });
    expect(textureToUrl("skins/test-compact-variant.png")).toBe(stockUrl);
    expect(textureToUrl("skins/test-compact-variant.png.ktx2")).toBe(stockUrl);
  } finally {
    delete resources[source];
    settingsStore.setState({
      graphicsMode: before.graphicsMode,
      hdTexturesEnabled: before.hdTexturesEnabled,
      loadKtx2Textures: before.loadKtx2Textures,
    });
  }
});

it("uses generated WebP without changing the selected source or its material companions", () => {
  const path = "textures/skins/test-generated-webp.png";
  const stock = "textures/skins/Test-Generated-WebP.PNG";
  const stockUrl = `${RESOURCE_ROOT_URL}@vl2/skins.vl2/${stock}`;
  const hdUrl = `${RESOURCE_ROOT_URL}@vl2/yHDTextures2.0.vl2/${path}`;
  const companion =
    "textures/skins/@Test-Generated-WebP.PNG/Test-Generated-WebP.normal.png";
  const resources = manifest.getResourceMap();
  const before = settingsStore.getState();

  try {
    resources[path] = [
      stock,
      ["skins.vl2", null, [ResourceVariant.Webp]],
      ["yHDTextures2.0.vl2", path],
    ];
    resources[companion.toLowerCase()] = [companion, ["skins.vl2"]];
    settingsStore.setState({
      graphicsMode: "classic",
      hdTexturesEnabled: true,
      loadWebpTextures: true,
      loadKtx2Textures: true,
    });
    expect(textureToUrl("skins/test-generated-webp")).toBe(hdUrl);
    expect(textureImageToUrl("skins/test-generated-webp.png")).toBe(hdUrl);
    expect(resources[path + ".webp"]).toBeUndefined();

    settingsStore.setState({ hdTexturesEnabled: false });
    const variant = stockUrl + ".webp";
    expect(textureToUrl("skins/test-generated-webp")).toBe(variant);
    expect(textureImageToUrl("skins/test-generated-webp.png")).toBe(variant);
    expect(originalTextureUrl(variant)).toBe(stockUrl);
    expect(assetCompanionUrl(variant, ".normal.png")).toBe(
      RESOURCE_ROOT_URL + "@vl2/skins.vl2/" + companion,
    );

    resources[path][1] = [
      "skins.vl2",
      null,
      [ResourceVariant.Ktx2, ResourceVariant.Webp],
    ];
    expect(textureToUrl("skins/test-generated-webp")).toBe(stockUrl + ".ktx2");
    expect(surfaceImageFallback(stockUrl + ".ktx2")).toBe(variant);
    settingsStore.setState({
      loadWebpTextures: false,
      loadKtx2Textures: false,
    });
    expect(textureToUrl("skins/test-generated-webp")).toBe(stockUrl);
    expect(textureToUrl("skins/test-generated-webp.png.webp")).toBe(stockUrl);
  } finally {
    delete resources[path];
    delete resources[companion.toLowerCase()];
    settingsStore.setState({
      graphicsMode: before.graphicsMode,
      hdTexturesEnabled: before.hdTexturesEnabled,
      loadKtx2Textures: before.loadKtx2Textures,
      loadWebpTextures: before.loadWebpTextures,
    });
  }
});

it("uses the stock albedo and its companion in Modern despite a saved HD preference", () => {
  const { graphicsMode, hdTexturesEnabled } = settingsStore.getState();
  try {
    settingsStore.setState({
      graphicsMode: "classic",
      hdTexturesEnabled: true,
    });
    const hd = textureToUrl("skins/Oldwood");
    expect(hd).toContain("/@vl2/yHDTextures2.0.vl2/textures/skins/");
    expect(assetCompanionUrl(hd, ".normal.webp")).toBeUndefined();
    expect(assetCompanionUrl(hd, ".render.json")).toBeUndefined();
    const hdGui = guiTextureToUrl("bloodeagle");
    expect(hdGui).toContain("/@vl2/yHDTextures2.0.vl2/");

    settingsStore.setState({ graphicsMode: "modern" });
    const stock = textureToUrl("skins/Oldwood");
    const original = originalTextureUrl(stock);
    expect(stock).toContain("/@vl2/skins.vl2/textures/skins/");
    expect(assetCompanionUrl(stock, ".normal.webp")).toBe(
      original.replace(/Oldwood\.png$/, "@Oldwood.png/Oldwood.normal.webp"),
    );
    expect(assetCompanionUrl(stock, ".render.json")).toBe(
      original.replace(/Oldwood\.png$/, "@Oldwood.png/Oldwood.render.json"),
    );
    expect(guiTextureToUrl("bloodeagle")).toContain("/@vl2/textures.vl2/");

    settingsStore.setState({ graphicsMode: "classic" });
    expect(textureToUrl("skins/Oldwood")).toBe(hd);
    expect(guiTextureToUrl("bloodeagle")).toBe(hdGui);
  } finally {
    settingsStore.setState({ graphicsMode, hdTexturesEnabled });
  }
});

it("keeps rock surface maps with the stock albedo when the HD pack overrides it", () => {
  const key = "textures/lush/be_eterrain02b.png";
  const hd = getUrlForPath(key);
  const stock = getUrlForPath(key, undefined, false);
  expect(hd).toContain("/@vl2/yHDTextures2.0.vl2/");
  expect(stock).toContain("/@vl2/lush.vl2/");
  for (const kind of ["normal", "orm"]) {
    const suffix = `.${kind}.webp`;
    expect(assetCompanionUrl(hd, suffix)).toBeUndefined();
    expect(assetCompanionUrl(stock, suffix)).toBe(
      stock.replace(
        /be_eterrain02b\.png$/i,
        `@be_eterrain02b.png/be_eterrain02b${suffix}`,
      ),
    );
  }
});

it("loads converted audio only from the archive that supplied the WAV", () => {
  const wav = getUrlForPath("audio/fx/misc/flag_capture.wav");
  const converted = wav.replace(/\.wav$/i, ".m4a");
  expect(audioToUrl("fx/misc/flag_capture")).toBe(converted);
  const resolve = vi
    .spyOn(manifest, "getExactSourcePath")
    .mockReturnValue(undefined);
  try {
    expect(audioToUrl("fx/misc/flag_capture.wav")).toBe(wav);
    expect(resolve).toHaveBeenCalledWith(
      expect.stringMatching(/@vl2\/.+\/audio\/fx\/misc\/flag_capture\.m4a$/i),
    );
  } finally {
    resolve.mockRestore();
  }
});

it("uses listed M4A variants from the selected archive", () => {
  const source = "audio/fx/test-compact-variant.wav";
  const variant = "audio/fx/test-compact-variant.m4a";
  const stock = "audio/fx/Test-Compact-Variant.WAV";
  const custom = "audio/FX/test-compact-variant.wav";
  const stockUrl = `${RESOURCE_ROOT_URL}@vl2/audio.vl2/${stock}`;
  const customUrl = `${RESOURCE_ROOT_URL}@vl2/zcustom.vl2/${custom}`;
  const resources = manifest.getResourceMap();
  try {
    resources[source] = [
      stock,
      ["audio.vl2", null, [ResourceVariant.M4a]],
      ["zcustom.vl2", custom],
    ];
    expect(audioToUrl("fx/test-compact-variant")).toBe(customUrl);
    expect(optionalResourceUrl(variant)).toBe(
      stockUrl.replace(/\.WAV$/, ".m4a"),
    );
    expect(exactResourceUrl(`@vl2/zcustom.vl2/${variant}`)).toBeUndefined();
    expect(resources[variant]).toBeUndefined();

    resources[source][2] = ["zcustom.vl2", custom, [ResourceVariant.M4a]];
    const converted = customUrl.replace(/\.wav$/, ".m4a");
    expect(audioToUrl("fx/test-compact-variant")).toBe(converted);
    expect(audioToUrl("fx/test-compact-variant.m4a")).toBe(converted);
  } finally {
    delete resources[source];
  }
});
