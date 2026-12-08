import { expect, it, vi } from "vitest";
import { SceneAssets } from "../assets/sceneAssets";
import { loadSharedDetailMapList } from "./detailMapList";

it("shares an in-flight sky list and retries after an HTTP error", async () => {
  const assets = new SceneAssets();
  const name = "sky_lush_morestars.dml";
  const fetchList = vi
    .fn()
    .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
    .mockResolvedValueOnce(new Response("; sky faces\r\nnorth\r\neast"));
  vi.stubGlobal("fetch", fetchList);
  try {
    const failed = loadSharedDetailMapList(name, assets);
    expect(loadSharedDetailMapList(name, assets)).toBe(failed);
    await expect(failed).rejects.toThrow("503");
    const retried = loadSharedDetailMapList(name, assets);
    await expect(retried).resolves.toEqual(["north", "east"]);
    expect(loadSharedDetailMapList(name, assets)).toBe(retried);
    expect(fetchList).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    assets.dispose();
  }
});
