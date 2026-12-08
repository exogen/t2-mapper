import { createStore } from "zustand/vanilla";
import { createPreviewRainConfig } from "../weather/data";
import type { PrecipitationConfig } from "../weather/types";

export type RainParameters = Partial<
  Omit<
    PrecipitationConfig,
    | "type"
    | "enabled"
    | "storm"
    | "drawCount"
    | "spawnCount"
    | "averageSpeed"
    | "maxSize"
  >
>;

export interface RainMotionPreview {
  windEnabled?: boolean;
  windX?: number;
  windY?: number;
  gustStrength?: number;
}

export const dryRainConfig = createPreviewRainConfig();

export function previewRainConfig(
  authored: PrecipitationConfig,
  parameters: RainParameters,
) {
  const result = { ...authored, ...parameters };
  if (
    parameters.minVelocity !== undefined ||
    parameters.maxVelocity !== undefined
  )
    result.averageSpeed = (result.minVelocity + result.maxVelocity) * 0.325;
  if (parameters.percentage !== undefined) {
    const count = Math.round(result.maxDrops * result.percentage);
    result.enabled = count > 0;
    result.drawCount = result.spawnCount = count;
    result.storm = undefined;
  } else if (parameters.maxDrops !== undefined) {
    const scaled = (count: number | undefined) =>
      Math.trunc(
        result.maxDrops *
          (authored.maxDrops && count !== undefined
            ? count / authored.maxDrops
            : authored.percentage),
      );
    result.drawCount = scaled(authored.drawCount);
    result.spawnCount = scaled(authored.spawnCount);
  }
  return result;
}

export interface RainPreviewState {
  fieldId: string | null;
  mapConfig: PrecipitationConfig;
  mapPercentage: number;
  parameters: RainParameters;
  motion: RainMotionPreview;
}

/** Scoped to the canvas and reset when its scene is replaced. */
export function createRainPreviewStore() {
  return createStore<RainPreviewState>(() => ({
    fieldId: null,
    mapConfig: dryRainConfig,
    mapPercentage: 0,
    parameters: {},
    motion: {},
  }));
}

export function needsDryRainField(state: RainPreviewState) {
  return (
    state.fieldId === null &&
    Math.round(
      (state.parameters.percentage ?? 0) *
        (state.parameters.maxDrops ?? dryRainConfig.maxDrops),
    ) > 0
  );
}
