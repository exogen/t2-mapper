import {
  AmbientLight,
  DepthTexture,
  Fog,
  LessEqualCompare,
  Mesh,
  type MeshBasicMaterial,
  type BufferGeometry,
  OrthographicCamera,
  Scene,
  Vector2,
  WebGLRenderTarget,
  type Camera,
  type WebGLRenderer,
} from "three";
import { SunLight } from "three/addons/lights/SunLight.js";
import { expect, it, vi } from "vitest";
import { globalFogUniforms } from "../globalFogUniforms";
import { settingsStore } from "../state/settingsStore";
import { sharedNoiseVolume } from "../textureUtils";
import { volumeFogUniforms } from "./volumetricFogShader";
import { GameEngine } from "../engine/gameEngine";
import { installVolumetricFog } from "./volumetricFog";

it("builds the fog field for the active perspective view and releases it on teardown", () => {
  const engine = new GameEngine();
  const scene = new Scene();
  const camera = engine.cameras.perspective;
  const sun = new SunLight();
  sun.castShadow = true;
  sun.shadow.map = new WebGLRenderTarget();
  sun.shadow.map.depthTexture = new DepthTexture(1, 1);
  sun.shadow.map.depthTexture.compareFunction = LessEqualCompare;
  const settings = settingsStore.getState();
  const wasFogged = globalFogUniforms.fogEnabled.value;
  const oldBands = globalFogUniforms.fogVolumeData.value.slice();
  const size = new Vector2(701, 500);
  const renderer = {
    capabilities: { maxTextureSize: 4096 },
    extensions: { has: () => true },
    shadowMap: { enabled: true },
    render: vi.fn(),
    getRenderTarget: () => null,
    setRenderTarget: vi.fn(),
    getDrawingBufferSize: (out: Vector2) => out.copy(size),
  };
  const stop = installVolumetricFog(
    engine,
    { scene, renderer: renderer as unknown as WebGLRenderer },
    sun,
    new AmbientLight(),
  );
  const trigger = scene.getObjectByName("Volumetric fog") as Mesh<
    BufferGeometry,
    MeshBasicMaterial
  >;
  const draw = (c: Camera = camera) =>
    trigger.onBeforeRender(
      renderer as unknown as WebGLRenderer,
      scene,
      c,
      trigger.geometry,
      trigger.material,
      null!,
    );
  try {
    globalFogUniforms.fogVolumeData.value.fill(0);
    scene.fog = new Fog(0x888888, 45, 500);
    globalFogUniforms.fogEnabled.value = true;
    settingsStore.setState({ fogVariation: 0, fogShadowStrength: 1 });
    draw();
    expect(volumeFogUniforms.volumeFogActive.value).toBe(true);
    expect(volumeFogUniforms.volumeFogShadowStrength.value).toBe(1);
    expect(volumeFogUniforms.volumeFogTileSize.value.toArray()).toEqual([
      351, 250,
    ]);
    expect(renderer.setRenderTarget).toHaveBeenLastCalledWith(null);
    const texture = volumeFogUniforms.volumeFogAtlas.value;
    settingsStore.setState({ fogShadowStrength: 0.25 });
    draw();
    expect(volumeFogUniforms.volumeFogShadowStrength.value).toBe(0.25);
    expect(volumeFogUniforms.volumeFogAtlas.value).toBe(texture);
    const target = renderer.setRenderTarget.mock
      .calls[0][0] as WebGLRenderTarget;
    expect([target.height, volumeFogUniforms.volumeFogFirstSlab.value]).toEqual(
      [500, 0],
    );
    scene.fog.near = 220;
    draw();
    expect([target.height, volumeFogUniforms.volumeFogFirstSlab.value]).toEqual(
      [250, 4],
    );
    for (const slot of [0, 4, 8]) {
      globalFogUniforms.fogVolumeData.value[slot] = 0.01;
      draw();
      expect([
        target.height,
        volumeFogUniforms.volumeFogFirstSlab.value,
      ]).toEqual([500, 0]);
      globalFogUniforms.fogVolumeData.value[slot] = 0;
    }
    size.set(2000, 1000);
    draw();
    expect(volumeFogUniforms.volumeFogTileSize.value.toArray()).toEqual([
      640, 320,
    ]);
    expect(volumeFogUniforms.volumeFogAtlas.value).toBe(texture);
    renderer.render.mockClear();
    draw(new OrthographicCamera());
    expect(volumeFogUniforms.volumeFogActive.value).toBe(false);
    globalFogUniforms.fogEnabled.value = false;
    draw();
    globalFogUniforms.fogEnabled.value = true;
    sun.castShadow = false;
    draw();
    sun.castShadow = true;
    settingsStore.setState({ fogShadowStrength: 0 });
    draw();
    expect(volumeFogUniforms.volumeFogActive.value).toBe(false);
    expect(renderer.render).not.toHaveBeenCalled();
    settingsStore.setState({
      fogVariation: 1,
      access: { ...settings.access, canDisableFog: false },
    });
    draw();
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(volumeFogUniforms.volumeFogShadowStrength.value).toBe(0);
    expect(volumeFogUniforms.volumeFogVariation.value).toBe(1);
    expect(volumeFogUniforms.volumeCanThin.value).toBe(false);
    const noise = sharedNoiseVolume(engine.sceneAssets);
    expect(sharedNoiseVolume(engine.sceneAssets)).toBe(noise);
    const freeNoise = vi.fn();
    noise.addEventListener("dispose", freeNoise);
    const dispose = vi.fn();
    target.addEventListener("dispose", dispose);
    stop();
    expect(scene.children).not.toContain(trigger);
    expect(volumeFogUniforms.volumeFogAtlas.value).toBeNull();
    expect(dispose).toHaveBeenCalled();
    expect(freeNoise).not.toHaveBeenCalled();
    engine.releaseSceneAssets();
    expect(freeNoise).toHaveBeenCalledOnce();
  } finally {
    if (trigger.parent) stop();
    sun.dispose();
    globalFogUniforms.fogVolumeData.value.set(oldBands);
    globalFogUniforms.fogEnabled.value = wasFogged;
    settingsStore.setState(settings);
  }
});
