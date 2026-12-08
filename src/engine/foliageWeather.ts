import { Vector4 } from "three";
import { engineStore, worldDeltaSec } from "../state/engineStore";
import { gameEntityStore, selectSkyData } from "../state/gameEntityStore";
import { settingsStore } from "../state/settingsStore";
import { streamClock } from "../state/streamPlaybackStore";
import { FramePriority } from "./framePriority";
import type { GameEngine } from "./gameEngine";

type FoliageEngine = Pick<GameEngine, "scheduler" | "invalidate">;
const winds = new WeakMap<
  FoliageEngine,
  { value: Vector4; users: number; stop: () => void }
>();

export function hasAnimatedFoliage(engine: FoliageEngine) {
  return winds.has(engine);
}

/** One wind sample for every blade, branch and shadow in this canvas. */
export function acquireFoliageWind(engine: FoliageEngine) {
  let state = winds.get(engine);
  if (!state) {
    const value = new Vector4(0, 0, 0, 0);
    const stop = engine.scheduler.add(
      FramePriority.PostCamera,
      ({ elapsed, delta }) => {
        const sky = selectSkyData(gameEntityStore.getState());
        const flow = sky?.weather?.renderWind ?? sky?.windVelocity;
        // The sky vector scrolls cloud UVs and points up a stock rain streak.
        // Travel downwind in the opposite direction, swapping Torque X/Y to world Z/X.
        const x = -(flow?.y ?? 0),
          z = -(flow?.x ?? 0);
        const speed = Math.hypot(x, z);
        const strength = settingsStore.getState().animationEnabled
          ? speed / (2.5 + speed)
          : 0;
        const time = engineStore.getState().playback.recording
          ? streamClock.worldTime
          : elapsed;
        value.set(x / (speed || 1), z / (speed || 1), strength, time);
        if (strength > 0 && worldDeltaSec(delta) > 0) engine.invalidate();
      },
    );
    winds.set(engine, (state = { value, stop, users: 0 }));
  }
  const wind = state;
  wind.users++;
  return {
    wind,
    release() {
      if (--wind.users === 0) {
        wind.stop();
        winds.delete(engine);
      }
    },
  };
}

export const glslFoliageWind = /* glsl */ `
uniform vec4 foliageWind; // world XZ direction, strength, world seconds
float foliageGust(vec2 worldXZ) {
  float along = dot(worldXZ, foliageWind.xy);
  float slow = sin(along * 0.22 - foliageWind.w * 0.82);
  float fast = sin(along * 0.37 - foliageWind.w * 2.1 + 0.55 * slow);
  // Faster gusts carry more of the load as the wind picks up. Both phases
  // keep running through a change of strength, including replay seeks.
  return 0.58 + mix(0.34*slow + 0.08*fast, 0.10*slow + 0.32*fast, foliageWind.z);
}`;
