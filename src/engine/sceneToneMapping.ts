import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  LinearToneMapping,
  NeutralToneMapping,
  ReinhardToneMapping,
  type Camera,
  type Scene,
  type WebGLRenderer,
} from "three";
import {
  hasSceneToneMapping,
  type GraphicsEffects,
  type ToneMapper,
} from "../graphicsSettings";

const curves = {
  original: LinearToneMapping,
  neutral: NeutralToneMapping,
  aces: ACESFilmicToneMapping,
  agx: AgXToneMapping,
  reinhard: ReinhardToneMapping,
} satisfies Record<ToneMapper, WebGLRenderer["toneMapping"]>;

/** Map scene-linear material output before the main framebuffer clips bright light. */
export function renderSceneWithToneMapping(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
  settings: GraphicsEffects,
) {
  if (!hasSceneToneMapping(settings)) {
    renderer.render(scene, camera);
    return;
  }
  const previousCurve = renderer.toneMapping;
  const previousExposure = renderer.toneMappingExposure;
  try {
    renderer.toneMapping = curves[settings.toneMapping];
    renderer.toneMappingExposure = 2 ** (settings.adjustments.exposure ?? 0);
    renderer.render(scene, camera);
  } finally {
    renderer.toneMapping = previousCurve;
    renderer.toneMappingExposure = previousExposure;
  }
}
