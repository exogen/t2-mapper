import { Color, Vector3, Vector4 } from "three";
import type { GameEngine } from "../engine/gameEngine";

export const MAX_FLASHES = 2;
function skyUniforms() {
  return {
    stormFlashCount: { value: 0 },
    stormSkyExposure: { value: 1 },
    stormFlashSource: {
      value: Array.from({ length: MAX_FLASHES }, () => new Vector4()),
    },
    stormCloudStrokes: {
      value: Array.from({ length: MAX_FLASHES * 3 }, () => new Vector4()),
    },
    stormFlashFoot: {
      value: Array.from({ length: MAX_FLASHES }, () => new Vector3()),
    },
    stormFlashColor: {
      value: Array.from({ length: MAX_FLASHES }, () => new Color()),
    },
  };
}
const skies = new WeakMap<GameEngine, ReturnType<typeof skyUniforms>>();
export function stormSkyUniforms(engine: GameEngine) {
  let sky = skies.get(engine);
  if (!sky) {
    sky = skyUniforms();
    skies.set(engine, sky);
  }
  return sky;
}

const emptyStorm = skyUniforms();
export const drawnStorm = skyUniforms();

/** Materials can be shared between worlds. Bind the sources of the canvas
 * being drawn, including its water reflections, for the duration of the draw. */
export function bindStormAtmosphere(engine?: GameEngine) {
  const u = (engine && skies.get(engine)) || emptyStorm;
  drawnStorm.stormFlashCount.value = u.stormFlashCount.value;
  drawnStorm.stormSkyExposure.value = u.stormSkyExposure.value;
  drawnStorm.stormFlashSource.value = u.stormFlashSource.value;
  drawnStorm.stormCloudStrokes.value = u.stormCloudStrokes.value;
  drawnStorm.stormFlashFoot.value = u.stormFlashFoot.value;
  drawnStorm.stormFlashColor.value = u.stormFlashColor.value;
}
