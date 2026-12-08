import { getLocalFilePath } from "../manifest";
import { loadDtsData } from "../dts/nodeDts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only the native Starwolf spelling should win, even when a dotted variant exists.
vi.mock("../manifest.json", async (importOriginal) => {
  const { default: manifest } = await importOriginal<{
    default: typeof import("../manifest.json");
  }>();
  const alternate = "textures/skins/swolf.hmale_512.png";
  return {
    default: {
      ...manifest,
      resources: {
        ...manifest.resources,
        [alternate]: [alternate, ["skins.vl2"]],
      },
    },
  };
});

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function manifestResponse(status = 200) {
  const customSkins = { lmale: ["custom", "beagle"] };
  return new Response(JSON.stringify({ customSkins }), { status });
}

async function materialUrls(shape: string, path: string) {
  const { getPlayerSkinSelection, playerSkinUrls } =
    await import("./playerSkins");
  return (preferred?: string, team?: string) =>
    playerSkinUrls(path, getPlayerSkinSelection(shape, preferred, team));
}

describe("player skin manifest", () => {
  it("switches both archive overrides and native high-resolution skins on a warm lookup", async () => {
    const urls = await materialUrls("light_male.dts", "skins/base.lmale");
    const { settingsStore } = await import("../state/settingsStore");
    const { FALLBACK_TEXTURE_URL, iflTextureToUrl, textureToUrl } =
      await import("../loaders");
    for (const enabled of [true, false, true]) {
      settingsStore.setState({ hdTexturesEnabled: enabled });
      const pack = enabled ? "yHDTextures2.0.vl2" : "skins.vl2";
      expect(urls("base")[0]).toContain(
        `/${pack}/textures/skins/base.lmale.png`,
      );
      const beagle = "/skins.vl2/textures/skins/beagle.lmale";
      expect(urls("beagle")).toEqual(
        (enabled
          ? [`${beagle}_512.png`, `${beagle}.png`]
          : [`${beagle}.png`]
        ).map((path) => expect.stringContaining(path)),
      );
      expect(
        iflTextureToUrl("disc00.PNG", "textures/skins/disc00.ifl"),
      ).toContain(
        `/${pack}/textures/skins/${enabled ? "disc00.png" : "disc00.PNG"}`,
      );
      expect(textureToUrl("skins/base.flag")).toContain(
        enabled ? "/z_textures/zflags.vl2/" : "/skins.vl2/",
      );
      expect(textureToUrl("lava/ds_iwal01a")).toContain(
        "/z_mappacks/zDMP-4.7.3DX.vl2/",
      );
      expect(textureToUrl("emap")).toContain(
        enabled
          ? "/yHDTextures2.0.vl2/textures/emap.png"
          : "/textures.vl2/textures/emap.bmp",
      );
      if (!enabled) {
        expect(textureToUrl("emap.png")).toBe(FALLBACK_TEXTURE_URL);
        expect(() => textureToUrl("emap.png", null)).toThrow(
          "No standard-definition source",
        );
      }
    }
  });

  it.each([
    ["heavy_male.dts", "Beagle", "textures/skins/beagle.hmale_512.png"],
    ["heavy_male.dts", "swolf", "textures/skins/swolf_hmale_512.png"],
    ["light_female.dts", "cotp", "textures/skins/cotp_lfemale_512.png"],
    ["medium_female.dts", "DSword", "textures/skins/ds.mfemale_512.png"],
    ["bioderm_light.dts", "base", "textures/skins/a.lbioderm_512.png"],
    ["bioderm_medium.dts", "baseb", "textures/skins/b.mbioderm_512.png"],
    ["bioderm_heavy.dts", "horde", "textures/skins/base.hbioderm_512.png"],
    ["medium_male.dts", "basebot", "textures/skins/a.mrobot_512.png"],
    ["heavy_male.dts", "basebbot", "textures/skins/b.hrobot_512.png"],
    ["tr2light_male.dts", "tr2-1", "textures/tr2-1.lmale.png"],
    ["tr2heavy_male.dts", "swolf", "textures/skins/swolf_hmale_512.png"],
    ["light_male.dts", "base", "textures/skins/base.lmale.png"],
    ["heavy_male.dts", "baseb", "textures/skins/baseb.hmale.png"],
  ])(
    "resolves %s with %s to %s from the built-in manifest",
    async (shape, skin, path) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const data = await loadDtsData(getLocalFilePath(`shapes/${shape}`));
      const base = data.materials.find((material) =>
        material.name.includes("base."),
      )!;
      const urls = await materialUrls(shape, base.name.replaceAll("\\", "/"));
      const { getUrlForPath, originalTextureUrl } = await import("../loaders");
      expect(originalTextureUrl(urls(skin)[0])).toBe(getUrlForPath(path));
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("uses the regular team texture when the preference is absent or unavailable", async () => {
    const urls = await materialUrls("light_male.dts", "skins/base.lmale");
    const { getUrlForPath, originalTextureUrl } = await import("../loaders");
    const teamUrl = getUrlForPath("textures/skins/beagle.lmale.png");
    expect(originalTextureUrl(urls(undefined, "beagle")[0])).toBe(teamUrl);
    expect(originalTextureUrl(urls("missing", "beagle")[0])).toBe(teamUrl);
    expect(originalTextureUrl(urls("baseb", "beagle")[0])).toBe(
      getUrlForPath("textures/skins/baseb.lmale.png"),
    );
    expect(urls("missing", "alsoMissing")[0]).toBeUndefined();
  });

  it("resolves a cached skin again when its texture format changes", async () => {
    const urls = await materialUrls("light_male.dts", "skins/base.lmale");
    const { getResourceMap } = await import("../manifest");
    const { getUrlForPath } = await import("../loaders");
    const { settingsStore } = await import("../state/settingsStore");
    const path = "textures/skins/beagle.lmale.png";
    const variant = path + ".ktx2";
    const resources = getResourceMap();
    const previous = resources[variant];
    try {
      resources[variant] = [variant, ["skins.vl2"]];
      settingsStore.setState({
        hdTexturesEnabled: false,
        loadKtx2Textures: true,
      });
      expect(urls("beagle")[0]).toBe(getUrlForPath(variant));
      settingsStore.setState({ loadKtx2Textures: false });
      expect(urls("beagle")[0]).toBe(getUrlForPath(path));
    } finally {
      if (previous) resources[variant] = previous;
      else delete resources[variant];
    }
  });

  it("shares the pending request and caches its custom skin lookup", async () => {
    const fetch = vi.fn().mockResolvedValue(manifestResponse());
    vi.stubGlobal("fetch", fetch);
    const { loadSkinManifest } = await import("./playerSkins");
    const light = await materialUrls("LIGHT_MALE.DTS", "skins/base.lmale");
    const heavy = await materialUrls("heavy_male.dts", "skins/base.hmale");
    const pending = loadSkinManifest();
    expect(loadSkinManifest()).toBe(pending);
    expect(light("custom")).toEqual([]);
    await pending;
    const { originalTextureUrl } = await import("../loaders");
    expect(originalTextureUrl(light("beagle")[0])).toMatch(
      /\/skins\/beagle\.lmale_512\.png$/,
    );
    expect(light("custom", "beagle")).toEqual([
      "https://assets.tribes2.online/skins/files/custom.lmale.png",
    ]);
    expect(light("missing")).toEqual([]);
    expect(heavy("custom")).toEqual([]);
    expect(loadSkinManifest()).toBe(pending);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses the published @1x variant only for the models with an HD original", async () => {
    const name = "Team PSYOP";
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          customSkins: { lmale: [name], hmale: [name] },
          sizeMultiplier: { "Team PSYOP.lmale.png": 2 },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const { settingsStore } = await import("../state/settingsStore");
    const { getPlayerSkinSelection, loadSkinManifest, playerSkinUrls } =
      await import("./playerSkins");
    await loadSkinManifest();
    // A mounted model keeps its selection while quality changes.
    const preferred = getPlayerSkinSelection("light_male.dts", name);
    const team = getPlayerSkinSelection("light_male.dts", undefined, name);
    const heavy = getPlayerSkinSelection("heavy_male.dts", name);
    const missing = getPlayerSkinSelection("light_male.dts", "Missing");

    const root = "https://assets.tribes2.online/skins/files/Team%20PSYOP";
    for (const [graphicsMode, hdTexturesEnabled, suffix] of [
      ["classic", false, "@1x"],
      ["classic", true, ""],
      ["modern", true, "@1x"],
      ["classic", true, ""],
    ] as const) {
      settingsStore.setState({ graphicsMode, hdTexturesEnabled });
      const lightUrl = `${root}.lmale${suffix}.png`;
      expect(playerSkinUrls("skins/base.lmale", preferred)).toEqual([lightUrl]);
      expect(playerSkinUrls("skins/base.lmale", team)).toEqual([lightUrl]);
      expect(playerSkinUrls("skins/base.hmale", heavy)).toEqual([
        `${root}.hmale.png`,
      ]);
      expect(playerSkinUrls("skins/base.lmale", missing)).toEqual([]);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["network", "HTTP"])("retries one %s failure", async (failure) => {
    const fetch = vi.fn();
    if (failure === "network")
      fetch.mockRejectedValueOnce(new Error("Offline"));
    else fetch.mockResolvedValueOnce(manifestResponse(503));
    fetch.mockResolvedValueOnce(manifestResponse());
    vi.stubGlobal("fetch", fetch);
    const { loadSkinManifest } = await import("./playerSkins");
    const urls = await materialUrls("light_male.dts", "skins/base.lmale");
    await loadSkinManifest();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(urls("custom")[0]).toContain("/custom.lmale.png");
  });

  it("settles and caches failure after exactly one retry", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("Offline"));
    vi.stubGlobal("fetch", fetch);
    const { loadSkinManifest } = await import("./playerSkins");
    const urls = await materialUrls("light_male.dts", "skins/base.lmale");
    const pending = loadSkinManifest();
    await expect(pending).resolves.toBeUndefined();
    expect(loadSkinManifest()).toBe(pending);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(urls("custom")[0]).toBeUndefined();
  });

  it("aborts stalled attempts and settles after the retry also times out", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(1));
    const signals: AbortSignal[] = [];
    const fetch = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    });
    vi.stubGlobal("fetch", fetch);
    const { loadSkinManifest } = await import("./playerSkins");
    await expect(loadSkinManifest()).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
