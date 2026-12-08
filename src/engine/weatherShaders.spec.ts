import { BufferGeometry, Mesh, MeshLambertMaterial, ShaderChunk } from "three";
import { it, expect, vi } from "vitest";
import { settingsStore } from "../state/settingsStore";
import { createFoggedEffectMaterial } from "../fogShader";
import { DIFMaterial } from "../dif/difLoader";
import { bindPhysicalInteriorSurface } from "../modern/interiorPhysicalSurfaces";
import { createInteriorSurface } from "./interiorSurface";
import type { GameEngine } from "./gameEngine";
import { bindCanvasWeather, trackWeatherMaterial } from "./weatherShaders";

it("recompiles a shared material for Modern and restores native fog when both canvases switch back", async () => {
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "classic" });
  const a = bindCanvasWeather(vi.fn()),
    b = bindCanvasWeather(vi.fn());
  const material = trackWeatherMaterial(new MeshLambertMaterial());
  const effect = createFoggedEffectMaterial({
    vertexShader: "void main() { setEffectFog(vec4(0.0)); }",
    fragmentShader: "void main() {}",
  });
  const geometry = new BufferGeometry();
  const source = new DIFMaterial();
  const surface = createInteriorSurface(new Mesh(geometry, source), source);
  const { dispose: stopPhysical } = bindPhysicalInteriorSurface(
    surface,
    {} as GameEngine,
    false,
  );
  const physical = surface.mesh.material;
  const versionBeforeWeather = physical.version;
  const chunks = ShaderChunk as typeof ShaderChunk & { t2_fog_light: string };
  const classic = chunks.t2_fog_light;
  try {
    expect(a.bind).toBeUndefined();
    for (const shader of [effect.vertexShader, effect.fragmentShader])
      expect(shader).toContain("#ifndef T2_MODERN_WEATHER\n  #undef USE_FOG");
    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() => expect(b.bind).toBeTypeOf("function"));
    expect(chunks.t2_fog_light).toContain("texture2D(volumeFogAtlas");
    expect(material.defines?.T2_MODERN_WEATHER).toBe(1);
    expect(effect.defines.T2_MODERN_WEATHER).toBe(1);
    expect(physical.defines?.T2_MODERN_WEATHER).toBe(1);
    expect(physical.version).toBeGreaterThan(versionBeforeWeather);
    a.stop();
    expect(chunks.t2_fog_light).not.toBe(classic);
    const version = material.version;
    settingsStore.setState({ graphicsMode: "classic" });
    expect(b.bind).toBeUndefined();
    expect(material.version).toBeGreaterThan(version);
    expect(material.defines?.T2_MODERN_WEATHER).toBeUndefined();
    expect(effect.defines.T2_MODERN_WEATHER).toBeUndefined();
    expect(physical.defines?.T2_MODERN_WEATHER).toBeUndefined();
    expect(chunks.t2_fog_light).toBe(classic);
    settingsStore.setState({ graphicsMode: "modern" });
    settingsStore.setState({ graphicsMode: "classic" });
    await vi.dynamicImportSettled();
    expect(chunks.t2_fog_light).toBe(classic);
    expect(b.bind).toBeUndefined();
  } finally {
    a.stop();
    b.stop();
    material.dispose();
    effect.dispose();
    stopPhysical();
    source.dispose();
    geometry.dispose();
    settingsStore.setState({ graphicsMode });
  }
});
