import { drawnStorm } from "./stormAtmosphere";
import { Color, Matrix3, Vector3, Vector4, type Texture } from "three";

/** World-space direction toward the active mission sun. The haze color
 * is display-encoded because the original fog blend is in display space. */
export const sunHazeUniforms = {
  ...drawnStorm,
  atmosphereSunDirection: { value: new Vector3(0, 1, 0) },
  hazeSunColor: { value: new Color(0, 0, 0) },
  horizonPaint: { value: new Matrix3() },
  horizonStrength: { value: 0 },
  solarAirTransmission: { value: new Color(1, 1, 1) },
};

/** Linear mission light for water glints, independent of the fog tint. */
export const waterLightUniforms = {
  waterSunColor: { value: new Color(0, 0, 0) },
  waterSkyStrength: { value: 1 },
  waterSunShare: { value: 0 },
};

export const cloudShadowUniforms = {
  atmosphereSunDirection: sunHazeUniforms.atmosphereSunDirection,
  cloudShadowTexture: { value: null as Texture | null },
  cloudShadowFlipY: { value: false },
  cloudMeanOpacity: { value: new Vector3() },
  cloudShadowLayers: { value: [new Vector4(), new Vector4(), new Vector4()] },
  cloudShadowRadius: { value: 1 },
  cloudShadowTerrainTop: { value: 0 },
  cloudShadowStrength: { value: 0 },
};
