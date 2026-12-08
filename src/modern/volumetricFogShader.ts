import { Color, Vector2, type Texture } from "three";

/** Eight distance intervals. The atlas omits the near row when it has zero density. */
export const volumeFogUniforms = {
  volumeFogAtlas: { value: null as Texture | null },
  volumeFogActive: { value: false },
  volumeFogInvScreen: { value: new Vector2() },
  volumeFogFirstSlab: { value: 0 },
  volumeFogTileSize: { value: new Vector2(1, 1) },
  volumeFogFar: { value: 1 },
  volumeSunShare: { value: new Color() },
  volumeFogShadowStrength: { value: 0 },
  volumeFogVariation: { value: 0 },
  volumeCanThin: { value: true },
};
