import { Color, SRGBColorSpace, Vector2 } from "three";
import { defaultSunFlare } from "../scene/types";

export const skySunUniforms = {
  skySolarColor: { value: new Color(0, 0, 0) },
  skySolarRadii: { value: new Vector2() },
};

/** Convert the mission's relative flare sizes into angular radii. A stock
 * clear-sky disc spans about half a degree regardless of FOV or skybox size. */
export function updateSkySun(
  light: Color | null,
  strength = 1,
  flare = defaultSunFlare,
) {
  const color = skySunUniforms.skySolarColor.value;
  if (!light || strength <= 0) {
    color.setRGB(0, 0, 0);
    return;
  }
  color
    .setRGB(flare.color.r, flare.color.g, flare.color.b, SRGBColorSpace)
    .multiply(light)
    .multiplyScalar(
      strength * Math.max(0, flare.intensity) * Math.max(0, flare.color.a),
    );
  const scale = Math.max(0, flare.scale) / defaultSunFlare.scale;
  skySunUniforms.skySolarRadii.value.set(
    0.00465 *
      Math.min(
        6,
        (scale * Math.max(0, flare.frontSize)) / defaultSunFlare.frontSize,
      ),
    0.055 *
      Math.min(
        4,
        (scale * Math.max(0, flare.backSize)) / defaultSunFlare.backSize,
      ),
  );
}
