import { CubeTexture, Vector4, type Color, type Matrix3 } from "three";
import type { FogState } from "../engine/fogState";

/** The visible sky and water share this sampler. A captured cube is in world
 * axes, whereas the source painting uses Torque's face orientation. */
export class SkyRadiance {
  horizon: Matrix3 | null = null;
  fog: FogState | undefined;
  readonly curve = { value: new Vector4(0.18, 0, 0, 0) };
  readonly allowSun = { value: false };
  /** A loaded moving layer can clear completely while the painting stays overcast. */
  readonly hasCloudLayers = { value: false };

  source: Color | CubeTexture | null = null;
  readonly map = { value: null as CubeTexture | null };
  readonly worldSpace = { value: false };

  setSource(source: Color | CubeTexture | null) {
    this.source = source;
    this.useCapture(null);
  }

  useCapture(cube: CubeTexture | null) {
    this.worldSpace.value = !!cube;
    this.map.value =
      cube ?? (this.source instanceof CubeTexture ? this.source : null);
  }
}

// Private to the capture's downward-facing camera. All ordinary views use layer zero.
export const SKY_BOTTOM_LAYER = 1;
