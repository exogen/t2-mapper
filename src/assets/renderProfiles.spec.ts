import { DefaultLoadingManager } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { renderProfileUrl } from "../loaders";
import { loadRenderProfile, parseRenderProfile } from "./renderProfiles";
import { SceneAssets } from "./sceneAssets";

vi.mock("../loaders", () => ({ renderProfileUrl: vi.fn() }));
vi.mock("../logger", () => ({ createLogger: () => ({ warn: vi.fn() }) }));

const source = "/base/@vl2/skins.vl2/textures/skins/Oldwood.png";
const companion =
  "/base/@vl2/skins.vl2/textures/skins/@Oldwood.png/Oldwood.render.json";

afterEach(() => {
  vi.mocked(renderProfileUrl).mockReset();
  vi.restoreAllMocks();
});

it("requests a render profile only when the selected source has a companion", () => {
  const assets = new SceneAssets();
  const fetch = vi.spyOn(globalThis, "fetch");
  const hd = source.replace("skins.vl2", "yHDTextures2.0.vl2");
  expect(loadRenderProfile(hd, assets)).toBeUndefined();
  expect(renderProfileUrl).toHaveBeenCalledExactlyOnceWith(hd);
  expect(fetch).not.toHaveBeenCalled();
  assets.dispose();
});

it("shares a valid profile by resolved URL within the scene", async () => {
  vi.mocked(renderProfileUrl).mockReturnValue(companion);
  const profile = { version: 1, treePaint: "bark" };
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(profile))
    .mockResolvedValueOnce(Response.json(profile));
  const assets = new SceneAssets();
  const otherAssets = new SceneAssets();

  const loading = loadRenderProfile(source, assets);
  expect(loadRenderProfile(`${source}?cache=2`, assets)).toBe(loading);
  await expect(loading).resolves.toEqual(profile);
  expect(loadRenderProfile(source, assets)).toBe(loading);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(companion, {
    signal: assets.signal,
  });

  await expect(loadRenderProfile(source, otherAssets)).resolves.toEqual(
    profile,
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  assets.dispose();
  otherAssets.dispose();
});

it("uses the same URL modifier as the accompanying mesh and textures", async () => {
  vi.mocked(renderProfileUrl).mockReturnValue(companion);
  const resolve = vi
    .spyOn(DefaultLoadingManager, "resolveURL")
    .mockReturnValue(`${companion}?resolved`);
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ version: 1 }));
  const assets = new SceneAssets();

  await expect(loadRenderProfile(source, assets)).resolves.toEqual({
    version: 1,
  });
  expect(resolve).toHaveBeenCalledExactlyOnceWith(companion);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${companion}?resolved`, {
    signal: assets.signal,
  });
  assets.dispose();
});

it("retries unavailable and invalid companion responses", async () => {
  vi.mocked(renderProfileUrl).mockReturnValue(companion);
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ version: 1, treePaint: "metal" }))
    .mockResolvedValueOnce(Response.json({ version: 1, treePaint: "bark" }));
  const assets = new SceneAssets();

  await expect(loadRenderProfile(source, assets)).resolves.toBeUndefined();
  await expect(loadRenderProfile(source, assets)).resolves.toBeUndefined();
  await expect(loadRenderProfile(source, assets)).resolves.toEqual({
    version: 1,
    treePaint: "bark",
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  assets.dispose();
});

it("drops a response received after scene disposal", async () => {
  vi.mocked(renderProfileUrl).mockReturnValue(companion);
  let respond!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => (respond = resolve));
  const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(response);
  const assets = new SceneAssets();

  const loading = loadRenderProfile(source, assets);
  assets.dispose();
  expect(assets.signal.aborted).toBe(true);
  respond(Response.json({ version: 1, treePaint: "bark" }));

  await expect(loading).resolves.toBeUndefined();
  expect(loadRenderProfile(source, assets)).toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
});

it("accepts DTS slot spelling and normalizes it like resource lookup", () => {
  const profile = {
    version: 1,
    treePaint: "bark",
    treeGround: true,
    treeSlots: { "skins/oldwood": "wood", "skins/branch3": "crown" },
  };
  expect(parseRenderProfile(profile)).toEqual(profile);
  expect(
    parseRenderProfile({
      ...profile,
      treeSlots: { "skins\\Oldwood": "wood", "Skins//Branch3": "crown" },
    }),
  ).toEqual(profile);
  const slots = parseRenderProfile({ version: 1, treeSlots: {} })?.treeSlots;
  expect(slots?.constructor).toBeUndefined();
});

it.each([
  null,
  [],
  { version: 2 },
  { version: 1, treePaint: "metal" },
  { version: 1, treeGround: false },
  { version: 1, interiorRock: "unknown" },
  { version: 1, treeSlots: [] },
  { version: 1, treeSlots: { "": "wood" } },
  {
    version: 1,
    treeSlots: { "skins/Oldwood": "wood", "skins\\oldwood": "crown" },
  },
  { version: 1, treeSlots: { "skins/oldwood": "metal" } },
])("rejects invalid profile data %j", (value) => {
  expect(parseRenderProfile(value)).toBeUndefined();
});
