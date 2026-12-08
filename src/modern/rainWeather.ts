import { setRainSurfaceWeather } from "./rainSurfaceShader";
import { worldDeltaSec } from "../state/engineStore";
import { settingsStore } from "../state/settingsStore";
import { isModernFeatureEnabled } from "../graphicsSettings";
import { FramePriority } from "../engine/framePriority";
import type { GameEngine } from "../engine/gameEngine";
import { createRainExposure } from "./rainExposure";

interface RainSample {
  density: number;
  impactIntensity: number;
  time: number;
}

interface RainWorld {
  sources: Set<RainSample>;
  exposure: ReturnType<typeof createRainExposure>;
  impactIntensity: number;
  time: number;
  wetness: number | undefined;
  stop: () => void;
}

const rainWorlds = new WeakMap<GameEngine, RainWorld>();

/** All precipitation ghosts in a scene share one exposure capture. */
export function registerRainWeather(engine: GameEngine) {
  let world = rainWorlds.get(engine);
  if (!world) {
    const exposure = createRainExposure(engine.entities.root);
    const sources = new Set<RainSample>();
    const state: RainWorld = {
      sources,
      exposure,
      wetness: undefined,
      impactIntensity: 0,
      time: 0,
      stop: engine.scheduler.add(FramePriority.RainExposure, (frame) => {
        let hasDrops = false;
        state.impactIntensity = 0;
        for (const sample of sources) {
          hasDrops ||= sample.density > 0;
          if (sample.impactIntensity >= state.impactIntensity) {
            state.impactIntensity = sample.impactIntensity;
            state.time = sample.time;
          }
        }
        const target = Math.min(1, state.impactIntensity);
        // An already-rainy map starts damp. Subsequent changes wet and dry
        // gradually, on the same clock that drives drops and water.
        const wetness = state.wetness ?? 0.52 * target;
        const dt = worldDeltaSec(frame.delta);
        const response = -Math.expm1(-dt / (target > wetness ? 8 : 22));
        state.wetness =
          Math.abs(target - wetness) < 0.002
            ? target
            : wetness + (target - wetness) * response;
        const modernRain = isModernFeatureEnabled(
          settingsStore.getState(),
          "modernRain",
        );
        // Suspended drops still need roofs even when nothing hits the ground.
        if (hasDrops || (modernRain && state.wetness > 0))
          exposure.update(frame);
        if (modernRain && dt > 0 && state.wetness !== target)
          engine.invalidate();
      }),
    };
    world = state;
    rainWorlds.set(engine, state);
    setRainSurfaceWeather(engine, state);
  }

  const state = world;
  const sample = { density: 0, impactIntensity: 0, time: 0 };
  state.sources.add(sample);
  return {
    exposure: state.exposure.uniforms,
    update(
      density: number,
      impactIntensity: number,
      time: number,
      reset: boolean,
    ) {
      sample.density = density;
      sample.impactIntensity = impactIntensity;
      sample.time = time;
      if (reset) {
        state.wetness = undefined;
        state.exposure.invalidate();
      }
    },
    dispose() {
      if (!state.sources.delete(sample) || state.sources.size) return;
      state.stop();
      state.exposure.dispose();
      rainWorlds.delete(engine);
      setRainSurfaceWeather(engine);
    },
  };
}
