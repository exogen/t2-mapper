import { DefaultLoadingManager } from "three";
import { renderProfileUrl } from "../loaders";
import { createLogger } from "../logger";
import type { SceneAssets } from "./sceneAssets";
import { parseRenderProfile, type RenderProfile } from "./renderProfileSchema";
export {
  parseRenderProfile,
  type RenderProfile,
  type TreePaintRole,
} from "./renderProfileSchema";
const log = createLogger("renderProfiles");
const profileCacheKey = {};
async function fetchRenderProfile(url: string, signal: AbortSignal) {
  const response = await fetch(DefaultLoadingManager.resolveURL(url), {
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const profile = parseRenderProfile(await response.json());
  signal.throwIfAborted();
  if (!profile) throw new Error("Invalid render profile");
  return profile;
}

/** Only fetch companions declared in the manifest for the selected source. */
export function loadRenderProfile(
  sourceUrl: string,
  assets: SceneAssets,
): Promise<RenderProfile | undefined> | undefined {
  if (assets.disposed) return;
  const url = renderProfileUrl(sourceUrl);
  if (!url) return;

  const cache = assets.cache<string, Promise<RenderProfile | undefined>>(
    profileCacheKey,
  );
  const cached = cache.get(url);
  if (cached) return cached;

  const request = fetchRenderProfile(url, assets.signal).catch(
    (error: unknown) => {
      cache.delete(url);
      if (!assets.disposed) log.warn("Could not load %s: %o", url, error);
      return undefined;
    },
  );
  cache.set(url, request);
  return request;
}
