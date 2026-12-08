import {
  BufferGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  Group,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  NormalBlending,
  type ShaderMaterial,
  Uint16BufferAttribute,
  Vector3,
} from "three";
import type { StreamingPlayback } from "../stream/types";
import { createFoggedEffectMaterial } from "../fogShader";
import type { SceneAssets } from "../assets/sceneAssets";
import type { GroundDecal } from "./GroundEffectSimulation";
import { getParticleTexture, particleTexturesReady } from "./particleRenderer";

const vertexShader = `
  attribute float spawnTime;
  uniform float expiryCutoff, inverseFadeDuration;
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    vUv = uv;
    vAlpha = clamp((spawnTime - expiryCutoff) * inverseFadeDuration, 0.0, 1.0);
    vec4 eye = modelViewMatrix * vec4(position, 1.0);
    setEffectFog(eye);
    gl_Position = projectionMatrix * eye;
  }
`;
const fragmentShader = `
  uniform sampler2D map;
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    gl_FragColor = texture2D(map, vUv) * vec4(1.0, 1.0, 1.0, vAlpha);
    if (gl_FragColor.a <= 0.1) discard;
    #include <fog_fragment>
  }
`;
interface Batch {
  mesh: Mesh<BufferGeometry, ShaderMaterial>;
  count: number;
  sizeX: number;
  sizeY: number;
  texture: import("three").Texture;
  decals: GroundDecal[];
  vertices: InterleavedBuffer;
  dirty: boolean;
}

/** DecalManager's bounded quad pool, grouped by DecalData/texture. No geometry
 * projection or material overlays on DTS models: these are world-space marks. */
export class WorldDecalRenderer {
  private batches = new Map<number, Batch>();
  private timeOrigin = 0;
  private normal = new Vector3();
  private x = new Vector3();
  private y = new Vector3();
  private p = new Vector3();
  private group: Group;
  private playback: StreamingPlayback;
  private capacity: number;
  private readonly assets?: SceneAssets;
  constructor(
    group: Group,
    playback: StreamingPlayback,
    capacity = 256,
    assets?: SceneAssets,
  ) {
    this.group = group;
    this.playback = playback;
    this.capacity = capacity;
    this.assets = assets;
  }
  private batch(id: number): Batch | undefined {
    let batch = this.batches.get(id);
    if (batch) return batch;
    const db = this.playback.getDataBlockData(id);
    if (!db || typeof db.textureName !== "string") return;
    const geometry = new BufferGeometry(),
      indices = new Uint16Array(this.capacity * 6),
      uv = new Float32Array(this.capacity * 8);
    for (let i = 0; i < this.capacity; i++) {
      indices.set(
        [i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3],
        i * 6,
      );
      uv.set([0, 0, 0, 1, 1, 1, 1, 0], i * 8);
    }
    geometry.setIndex(new Uint16BufferAttribute(indices, 1));
    geometry.setAttribute("uv", new Float32BufferAttribute(uv, 2));
    // Each corner's position and footprint birth time are written together.
    const vertices = new InterleavedBuffer(
      new Float32Array(this.capacity * 4 * 4),
      4,
    ).setUsage(DynamicDrawUsage);
    geometry.setAttribute(
      "position",
      new InterleavedBufferAttribute(vertices, 3, 0),
    );
    geometry.setAttribute(
      "spawnTime",
      new InterleavedBufferAttribute(vertices, 1, 3),
    );
    const texture = getParticleTexture(db.textureName, this.assets);
    const material = createFoggedEffectMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        map: { value: texture },
        expiryCutoff: { value: 0 },
        inverseFadeDuration: { value: 0 },
      },
      transparent: true,
      depthWrite: true,
      depthTest: true,
      side: DoubleSide,
      blending: NormalBlending,
    });
    const mesh = new Mesh(geometry, material);
    mesh.frustumCulled = false;
    this.group.add(mesh);
    batch = {
      mesh,
      count: 0,
      sizeX: Number(db.sizeX),
      sizeY: Number(db.sizeY),
      texture,
      decals: [],
      vertices,
      dirty: false,
    };
    this.batches.set(id, batch);
    return batch;
  }
  update(decals: readonly GroundDecal[], now: number, timeout: number): void {
    // Keep shader timestamps precise even after a long playback or large seek.
    const timeOrigin = Math.floor(now / 1024) * 1024;
    for (const batch of this.batches.values()) {
      batch.count = 0;
      batch.dirty = false;
      if (timeOrigin !== this.timeOrigin) batch.decals.length = 0;
    }
    this.timeOrigin = timeOrigin;
    for (const decal of decals) {
      const batch = this.batch(decal.dataBlockId);
      if (!batch || batch.count >= this.capacity) continue;
      const age = now - decal.timeSec;
      if (age < 0 || age > timeout) continue;
      if (batch.decals[batch.count] !== decal) {
        const pos = batch.mesh.geometry.getAttribute("position");
        const spawnTime = batch.mesh.geometry.getAttribute("spawnTime");
        this.normal.fromArray(decal.normal).normalize();
        this.y.fromArray(decal.forward);
        this.x
          .crossVectors(this.y, this.normal)
          .normalize()
          .multiplyScalar(batch.sizeX);
        this.y
          .crossVectors(this.normal, this.x)
          .normalize()
          .multiplyScalar(batch.sizeY);
        this.p.fromArray(decal.point).addScaledVector(this.normal, 0.008);
        for (let i = 0; i < 4; i++) {
          const sx = i < 2 ? 1 : -1,
            sy = i === 0 || i === 3 ? 1 : -1;
          const x = this.p.x + sx * this.x.x + sy * this.y.x,
            y = this.p.y + sx * this.x.y + sy * this.y.y,
            z = this.p.z + sx * this.x.z + sy * this.y.z;
          const vertex = batch.count * 4 + i;
          pos.setXYZ(vertex, y, z, x);
          spawnTime.setX(vertex, decal.timeSec - timeOrigin);
        }
        batch.dirty = true;
        batch.decals[batch.count] = decal;
      }
      batch.count++;
    }
    for (const batch of this.batches.values()) {
      const geometry = batch.mesh.geometry;
      batch.mesh.visible =
        batch.count > 0 && particleTexturesReady.has(batch.texture);
      geometry.setDrawRange(0, batch.count * 6);
      batch.decals.length = batch.count;
      const uniforms = batch.mesh.material.uniforms;
      uniforms.expiryCutoff.value = now - timeOrigin - timeout;
      uniforms.inverseFadeDuration.value = timeout > 0 ? 4 / timeout : 0;
      if (batch.dirty) {
        batch.vertices.clearUpdateRanges();
        batch.vertices.addUpdateRange(
          0,
          batch.count * 4 * batch.vertices.stride,
        );
        batch.vertices.needsUpdate = true;
      }
    }
  }
  updateTextureVisibility(): void {
    for (const batch of this.batches.values())
      batch.mesh.visible =
        batch.count > 0 && particleTexturesReady.has(batch.texture);
  }
  dispose(): void {
    for (const { mesh } of this.batches.values()) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    this.batches.clear();
  }
}
