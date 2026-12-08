import {
  Group,
  Mesh,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector2,
  Vector3,
  Vector4,
  type FramebufferTexture,
  type InstancedBufferGeometry,
  type ShaderMaterial,
  type WebGLRenderer,
} from "three";
import { expect, it, vi } from "vitest";
import type { GameEngine } from "../engine/gameEngine";
import { createModernRain, type ModernRainFrame } from "./modernRain";

function testRain() {
  const exposureMap = new Texture();
  const rain = createModernRain({} as GameEngine, {
    rainExposureMap: { value: exposureMap },
    rainExposureBounds: { value: new Vector4() },
    rainExposureVertical: { value: new Vector2() },
    rainExposureEnabled: { value: 0 },
  });
  const streaks = rain.root.children[0] as Mesh<
    InstancedBufferGeometry,
    ShaderMaterial
  >;
  return { rain, streaks, exposureMap };
}

const frame: ModernRainFrame = {
  position: new Vector3(),
  time: 1,
  intensity: 1,
  impactIntensity: 1,
  maxRadius: 80,
  minVelocity: 1.25,
  maxVelocity: 4,
  sizeX: 0.2,
  sizeY: 0.45,
  wind: new Vector3(),
  colors: [[0.4, 0.45, 0.48, 1]],
  gustStrength: 1,
  clip: [-0.375, -0.5, 0.125, 0],
};

it("doubles the authored streak radius up to 160 m and keeps impacts local", () => {
  const { rain, streaks, exposureMap } = testRain();
  const { modernRainRadius, rainImpactRadius } = streaks.material.uniforms;
  try {
    for (const [authored, streakRadius, impactRadius] of [
      [12, 24, 12],
      [80, 160, 22.8],
      [200, 160, 22.8],
    ]) {
      rain.setFrame({ ...frame, maxRadius: authored });
      expect(modernRainRadius.value).toBe(streakRadius);
      expect(rainImpactRadius.value).toBe(impactRadius);
    }
  } finally {
    rain.dispose();
    exposureMap.dispose();
  }
});

it("captures an offset portal in drawing-buffer pixels and reuses the texture as the portal moves", () => {
  const { rain, streaks, exposureMap } = testRain();
  const copy = vi.fn<(texture: FramebufferTexture, origin: Vector2) => void>();
  const renderTarget = vi.fn<() => object | null>(() => null);
  const renderer = {
    getCurrentViewport: (viewport: Vector4) => viewport.set(64, 32, 640, 384),
    getDrawingBufferSize: (size: Vector2) => size.set(768, 480),
    getRenderTarget: renderTarget,
    copyFramebufferToTexture: copy,
    xr: { isPresenting: false },
  } as unknown as WebGLRenderer;
  const camera = new PerspectiveCamera();
  const scene = new Scene();
  const group = new Group();
  const render = () =>
    streaks.onBeforeRender(
      renderer,
      scene,
      camera,
      streaks.geometry,
      streaks.material,
      group,
    );
  try {
    rain.setFrame(frame);
    render();
    const [[texture, origin]] = copy.mock.calls;
    expect(origin.toArray()).toEqual([256, 128]);
    expect(texture.image).toMatchObject({ width: 192, height: 128 });
    expect(streaks.material.uniforms.modernRainPortal.value.toArray()).toEqual([
      264, 128, 424, 224,
    ]);

    rain.setFrame({ ...frame, clip: [-0.37, -0.5, 0.13, 0] });
    render();
    expect(copy.mock.calls[1][0]).toBe(texture);

    renderTarget.mockReturnValue({});
    render();
    expect(copy).toHaveBeenCalledTimes(2);
    expect(streaks.material.uniforms.rainSceneReady.value).toBe(false);
  } finally {
    rain.dispose();
    exposureMap.dispose();
  }
});
