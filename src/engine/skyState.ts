import type { Color, CubeTexture } from "three";
import { createStore } from "zustand/vanilla";
import type { GameEngine } from "./gameEngine";
import type { SkyRadiance } from "../modern/skyRadiance";
import { reaction } from "./storeReaction";
export type Sky = Color | CubeTexture | null;

const createSkyStore = () =>
  createStore<{ sky: Sky; radiance?: SkyRadiance }>(() => ({ sky: null }));
export type SkyHost = Pick<GameEngine, "invalidate">;
const skies = new WeakMap<SkyHost, ReturnType<typeof createSkyStore>>();

export function skyStore(engine: SkyHost) {
  let store = skies.get(engine);
  if (!store) {
    store = createSkyStore();
    skies.set(engine, store);
  }
  return store;
}

/** Sky textures belong to the mission asset cache. Three caches their PMREM
 * per renderer and releases it when the source cubemap is disposed. */
export function publishOutdoorSky(
  engine: SkyHost,
  sky: Exclude<Sky, null>,
  radiance?: SkyRadiance,
) {
  const store = skyStore(engine);
  const state = { sky, radiance };
  store.setState(state, true);
  return () => {
    if (store.getState() === state) store.setState({ sky: null }, true);
  };
}

export function observeOutdoorSky(
  engine: SkyHost,
  update: (sky: Sky, radiance?: SkyRadiance) => void,
) {
  return reaction(
    skyStore(engine),
    (state) => state,
    ({ sky, radiance }) => update(sky, radiance),
  );
}
