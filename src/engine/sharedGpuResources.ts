import { BufferGeometry, Float32BufferAttribute } from "three";
import type { SceneAssets } from "../assets/sceneAssets";
import type { GameEngine } from "./gameEngine";

interface Disposable {
  dispose(): void;
}

type Listener<T> = (value: T | undefined) => void;

/** One live host binding per scene and source. Late subscribers receive the
 * current value, and only the last subscriber tears down the underlying load. */
export function shareSceneBinding<T>(
  scene: SceneAssets,
  owner: object,
  key: string,
  start: (publish: Listener<T>) => () => void,
  apply: Listener<T>,
) {
  const cache = scene.cache<
    string,
    { listeners: Set<Listener<T>>; current?: T; stop(): void }
  >(owner, (entry) => entry.stop());
  let entry = cache.get(key);
  if (!entry) {
    const listeners = new Set<Listener<T>>();
    const state = { listeners, current: undefined as T | undefined };
    const stop = start((value) => {
      state.current = value;
      for (const notify of listeners) notify(value);
    });
    entry = Object.assign(state, { stop });
    cache.set(key, entry);
  }
  const notify: Listener<T> = (value) => apply(value);
  entry.listeners.add(notify);
  if (entry.current !== undefined) notify(entry.current);
  return () => {
    if (!entry.listeners.delete(notify)) return;
    if (entry.current !== undefined) notify(undefined);
    if (!entry.listeners.size && cache.get(key) === entry) {
      cache.delete(key);
      entry.stop();
    }
  };
}
const users = new WeakMap<Disposable, number>();

/** Caches own the CPU data. Release the GPU allocation with the last live binding. */
export function retainGpuResource(resource: Disposable) {
  users.set(resource, (users.get(resource) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = users.get(resource)! - 1;
    if (remaining) users.set(resource, remaining);
    else {
      users.delete(resource);
      resource.dispose();
    }
  };
}

const triangles = new WeakMap<GameEngine, BufferGeometry>();

export function acquireFullscreenTriangle(engine: GameEngine) {
  let geometry = triangles.get(engine);
  if (!geometry) {
    geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
    );
    triangles.set(engine, geometry);
  }
  return { geometry, release: retainGpuResource(geometry) };
}
