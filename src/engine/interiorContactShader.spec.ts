import {
  BufferGeometry,
  Mesh,
  MeshStandardMaterial,
  ShaderLib,
  Texture,
  Vector2,
  Vector4,
  type Material,
  type WebGLRenderer,
} from "three";
import { expect, it } from "vitest";
import { DIFSurfaceFlags } from "../dif/dif";
import { DIFMaterial } from "../dif/difLoader";
import { injectInteriorLighting } from "../interiorMaterial";
import { bindPhysicalInteriorSurface } from "../modern/interiorPhysicalSurfaces";
import type { GameEngine } from "./gameEngine";
import type { InteriorContactUniforms } from "./interiorContactShader";
import { createInteriorSurface } from "./interiorSurface";

it("keeps contact on each Modern interior and restores the native material", () => {
  const geometry = new BufferGeometry();
  const shared = new DIFMaterial();
  shared.surfaceFlags = DIFSurfaceFlags.OutsideVisible;
  shared.customProgramCacheKey = () => "dif:true";
  shared.onBeforeCompile = (shader) =>
    injectInteriorLighting(shader, { surfaceOutsideVisible: true });
  const a = createInteriorSurface(new Mesh(geometry, shared), shared);
  const b = createInteriorSurface(new Mesh(geometry, shared), shared);
  const patch = (x: number): InteriorContactUniforms => ({
    interiorContactMap: { value: new Texture() },
    interiorContactBounds: { value: new Vector4(x, 3, 0.5, 0.25) },
    interiorContactHeights: { value: new Vector2(8, 10) },
  });
  const first = patch(2);
  const next = { ...patch(3), interiorContactLit: { value: 1 } };
  const neighbor = patch(7);
  const renderer = {} as WebGLRenderer;
  const engine = {} as GameEngine;
  const compile = (material: Material, template: typeof ShaderLib.lambert) => {
    const shader = { ...template, uniforms: {} } as Parameters<
      typeof material.onBeforeCompile
    >[0];
    material.onBeforeCompile(shader, renderer);
    return shader;
  };

  a.setTerrainContact(first);
  expect(a.mesh.material).toBe(shared);
  expect(b.mesh.material).toBe(shared);
  const lambert = compile(a.mesh.material, ShaderLib.lambert);
  expect(lambert.fragmentShader).toContain("vec3 textureSRGB");
  expect(lambert.fragmentShader).not.toContain("interiorContactMap");
  expect(lambert.uniforms).not.toHaveProperty("interiorContactMap");

  shared.map = new Texture();
  shared.lightMap = new Texture();

  const { dispose: stopPhysical } = bindPhysicalInteriorSurface(
    a,
    engine,
    true,
  );
  const physical = a.mesh.material;
  const physicalVariant = physical.customProgramCacheKey();
  const standard = compile(physical, ShaderLib.standard);
  b.setTerrainContact(neighbor);
  const { dispose: stopNeighborPhysical } = bindPhysicalInteriorSurface(
    b,
    engine,
    true,
  );
  const neighborStandard = compile(b.mesh.material, ShaderLib.standard);
  expect(physical).toBeInstanceOf(MeshStandardMaterial);
  expect(b.mesh.material.customProgramCacheKey()).toBe(physicalVariant);
  expect(standard.fragmentShader).toContain("roughnessFactor = mix");
  expect(standard.fragmentShader).toContain("metalnessFactor *= 1.0 -");
  expect(standard.uniforms).toHaveProperty("interiorContactLit.value", 0);
  a.setTerrainContact(next);
  expect(a.mesh.material).toBe(physical);
  expect(physical.customProgramCacheKey()).toBe(physicalVariant);
  expect(standard.uniforms).toHaveProperty(
    "interiorContactMap.value",
    next.interiorContactMap.value,
  );
  expect(standard.uniforms).toHaveProperty("interiorContactLit.value", 1);
  expect(neighborStandard.uniforms).toHaveProperty(
    "interiorContactBounds.value",
    neighbor.interiorContactBounds.value,
  );
  expect(neighborStandard.uniforms).toHaveProperty(
    "interiorContactMap.value",
    neighbor.interiorContactMap.value,
  );

  a.setTerrainContact(undefined);
  expect(physical.customProgramCacheKey()).not.toBe(physicalVariant);
  const withoutContact = compile(physical, ShaderLib.standard);
  expect(withoutContact.fragmentShader).not.toContain("interiorContactMap");
  expect(withoutContact.uniforms.interiorContactMap).toBe(
    standard.uniforms.interiorContactMap,
  );
  // The renderer retains the last variant's table when selecting a previously
  // cached program. Both tables need to follow this material's patch.
  a.setTerrainContact(first);
  expect(physical.customProgramCacheKey()).toBe(physicalVariant);
  expect(withoutContact.uniforms).toHaveProperty(
    "interiorContactMap.value",
    first.interiorContactMap.value,
  );
  expect(withoutContact.uniforms).toHaveProperty("interiorContactLit.value", 0);
  a.setTerrainContact(undefined);
  b.setTerrainContact(undefined);
  stopPhysical();
  stopNeighborPhysical();
  expect(a.mesh.material).toBe(shared);
  expect(b.mesh.material).toBe(shared);

  first.interiorContactMap.value.dispose();
  next.interiorContactMap.value.dispose();
  neighbor.interiorContactMap.value.dispose();
  shared.map.dispose();
  shared.lightMap.dispose();
  shared.dispose();
  geometry.dispose();
});
