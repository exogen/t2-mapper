import { createStore } from "zustand/vanilla";
import {
  COLOR_ADJUSTMENTS,
  COLOR_ADJUSTMENT_KEYS,
  createDefaultGraphicsEffects,
  GRAPHICS_EFFECT_KEYS,
  hasSceneToneMapping,
  hasVisiblePostEffects,
  type ClipGraphicsEffects,
  type ColorAdjustment,
  type GraphicsEffects,
} from "../graphicsSettings";

/** Graphics experiments last for the current page load. */
export const graphicsEffectsStore = createStore(createDefaultGraphicsEffects);

export type GraphicsEffectsStore = typeof graphicsEffectsStore;

export function captureClipGraphicsEffects(
  effects: GraphicsEffects,
): ClipGraphicsEffects {
  const intensity: Partial<GraphicsEffects["intensity"]> = {};
  if (!effects.enabled) return { intensity };
  for (const effect of GRAPHICS_EFFECT_KEYS) {
    if (effects[effect] && effects.intensity[effect] > 0)
      intensity[effect] = effects.intensity[effect];
  }
  const adjustments: Partial<Record<ColorAdjustment, number>> = {};
  for (const key of COLOR_ADJUSTMENT_KEYS) {
    const value = effects.adjustments[key];
    if (value !== undefined && value !== COLOR_ADJUSTMENTS[key].neutral)
      adjustments[key] = value;
  }
  return {
    intensity,
    ...(effects.toneMapping !== "original" && {
      toneMapping: effects.toneMapping,
    }),
    ...(Object.keys(adjustments).length > 0 && { adjustments }),
    ...(effects.colorGrade !== "off" &&
      effects.gradeIntensity > 0 && {
        grade: { name: effects.colorGrade, intensity: effects.gradeIntensity },
      }),
  };
}

export function createClipGraphicsEffectsStore(
  snapshot: ClipGraphicsEffects,
): GraphicsEffectsStore {
  return createStore<GraphicsEffects>(() => {
    const defaults = graphicsEffectsStore.getInitialState();
    const effects = {
      ...defaults,
      toneMapping: snapshot.toneMapping ?? defaults.toneMapping,
      adjustments: { ...snapshot.adjustments },
      colorGrade: snapshot.grade?.name ?? defaults.colorGrade,
      gradeIntensity: snapshot.grade?.intensity ?? defaults.gradeIntensity,
      intensity: { ...defaults.intensity, ...snapshot.intensity },
    };
    for (const key of GRAPHICS_EFFECT_KEYS)
      effects[key] = (snapshot.intensity[key] ?? 0) > 0;
    effects.enabled =
      hasSceneToneMapping(effects) || hasVisiblePostEffects(effects);
    effects.awaitingFirstFrame = effects.enabled;
    return effects;
  });
}
