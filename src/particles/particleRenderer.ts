import {
  AdditiveBlending,
  BufferAttribute,
  DataTexture,
  DoubleSide,
  DynamicDrawUsage,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  InstancedBufferGeometry,
  LinearMipmapNearestFilter,
  NoColorSpace,
  NormalBlending,
  RepeatWrapping,
  RGBAFormat,
  type ShaderMaterial,
  Texture,
  TextureSource,
  UnsignedByteType,
} from "three";
import { textureToUrl } from "../loaders";
import { createFoggedEffectMaterial } from "../fogShader";
import type { AssetLoadPriority } from "../assets/assetLoadQueue";
import {
  loadBitmapTexture,
  loadBitmapTextureAsync,
  retainBitmapTexture,
} from "../assets/bitmapTextures";
import { sharedSceneAssets, type SceneAssets } from "../assets/sceneAssets";
import { setupEffectTexture } from "../stream/playbackUtils";
import { markTextureSamplerUpdate, transparentTexture } from "../textureUtils";
import { particleVertexShader, particleFragmentShader } from "./shaders";
import type { EmitterInstance } from "./ParticleSystem";
export interface ParticleBuffers {
  emitter: EmitterInstance;
  geometry: InstancedBufferGeometry;
  uploadedRevision?: number;
}
export const MAX_PARTICLES_PER_EMITTER = 256;
const QUAD_CORNERS = new Float32Array([
  -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5,
]);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

// ── Texture cache ──

interface ParticleTextureEntry {
  texture: Texture;
  retryAfter?: number;
}

const PARTICLE_TEXTURE_RETRY_MS = 5_000;
const textureCacheKey = {};
/** Set of textures whose image data has finished loading. */
export const particleTexturesReady = new WeakSet<Texture>();

/** Particles with no authored texture render in their datablock color. */
const untexturedParticle = new DataTexture(
  new Uint8Array([255, 255, 255, 255]),
  1,
  1,
  RGBAFormat,
  UnsignedByteType,
);
untexturedParticle.needsUpdate = true;

/**
 * ParticleData::preload loads its texture as type 4 (TextureManager
 * FUN_0044bbf0 / FUN_0044b730): mip levels are extruded and the GL filters
 * are GL_LINEAR_MIPMAP_NEAREST / GL_LINEAR with GL_REPEAT wrap, so a small
 * or distant particle samples an averaged blob rather than its full-res
 * peak. Colour space stays raw: the engine modulates 8-bit texels by the
 * datablock colour with no gamma handling.
 */
function setupParticleTexture(tex: Texture): void {
  setupEffectTexture(tex, NoColorSpace);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = LinearMipmapNearestFilter;
}

export function getParticleTexture(
  textureName: string,
  assets: SceneAssets = sharedSceneAssets,
): Texture {
  return textureName
    ? getParticleSampler(textureName, assets)
    : untexturedParticle;
}

/** Decode and bind the same sampler particle draws use. */
export async function warmParticleTexture(
  textureName: string,
  assets: SceneAssets,
  priority: AssetLoadPriority,
): Promise<Texture> {
  const images = assets.textures;
  const loaded = await loadBitmapTextureAsync(
    textureToUrl(textureName, null),
    images,
    priority,
  );
  images.signal.throwIfAborted();
  return getParticleSampler(textureName, assets, loaded);
}

function getParticleSampler(
  textureName: string,
  assets: SceneAssets,
  loaded?: Texture,
): Texture {
  const textureCache = assets.cache<string, ParticleTextureEntry>(
    textureCacheKey,
    ({ texture }) => {
      texture.dispose();
      particleTexturesReady.delete(texture);
    },
  );
  const cached = textureCache.get(textureName);
  if (cached) {
    if (loaded) bindParticleSampler(cached, loaded);
    else if (
      cached.retryAfter !== undefined &&
      performance.now() >= cached.retryAfter
    )
      loadParticleTexture(textureName, cached, assets);
    return cached.texture;
  }
  // Share decoded pixels, not sampler/color-space settings with other effects.
  const texture = new Texture();
  setupParticleTexture(texture);
  const entry = { texture };
  textureCache.set(textureName, entry);
  assets.onTexturesChanged(() =>
    loadParticleTexture(textureName, entry, assets),
  );
  if (loaded) bindParticleSampler(entry, loaded);
  else loadParticleTexture(textureName, entry, assets);
  return texture;
}

function bindParticleSampler(entry: ParticleTextureEntry, loaded: Texture) {
  const { texture } = entry;
  entry.retryAfter = undefined;
  if (particleTexturesReady.has(texture)) {
    if (texture.source === loaded.source) return;
    texture.dispose();
  }
  texture.source = loaded.source;
  markTextureSamplerUpdate(texture);
  particleTexturesReady.add(texture);
}

function loadParticleTexture(
  textureName: string,
  entry: ParticleTextureEntry,
  assets: SceneAssets,
): void {
  const { texture } = entry;
  const images = assets.textures;
  entry.retryAfter = undefined;
  const clear = () => {
    if (!particleTexturesReady.delete(texture)) return;
    // Remove GL storage while it still belongs to the previous Source. Effects
    // keep this sampler in their material uniforms throughout the refresh.
    texture.dispose();
    texture.source = new TextureSource(null);
    // Bind the renderer's empty texture until the new pixels arrive.
    texture.version = 0;
  };
  const isCurrent = () => !assets.disposed && images === assets.textures;
  const failed = () => {
    if (isCurrent())
      entry.retryAfter = performance.now() + PARTICLE_TEXTURE_RETRY_MS;
  };
  try {
    const url = textureToUrl(textureName, null);
    if (
      particleTexturesReady.has(texture) &&
      retainBitmapTexture(url, images, texture.source)
    )
      return;
    clear();
    const source = loadBitmapTexture(
      url,
      (loaded) => {
        if (isCurrent()) bindParticleSampler(entry, loaded);
      },
      failed,
      images,
    );
    texture.source = source.source;
  } catch {
    clear();
    failed();
  }
}

// ── Geometry builder ──

// Float offsets in a particle record. Interpolation extends the base record.
const POSITION = 0, COLOR = 3, SIZE = 7, SPIN = 8, ORIENTATION = 9;
const VELOCITY = 12, ACCELERATION = 15, SPIN_RATE = 18;
const BASIC_STRIDE = ORIENTATION + 3, INTERPOLATED_STRIDE = SPIN_RATE + 1;

export function createParticleGeometry(
  maxParticles: number,
  interpolate = false,
): InstancedBufferGeometry {
  const geo = new InstancedBufferGeometry();
  // Share the immutable quad arrays. Each wrapper owns its own GPU buffer,
  // since Three.js deletes a geometry's attributes when it is disposed.
  geo.setIndex(new BufferAttribute(QUAD_INDICES, 1));
  geo.setAttribute("quadCorner", new BufferAttribute(QUAD_CORNERS, 2));
  // All live particle fields change on the same simulation tick. Upload them
  // together and leave the static billboard corners in their own buffer.
  const stride = interpolate ? INTERPOLATED_STRIDE : BASIC_STRIDE;
  const instances = new InstancedInterleavedBuffer(
    new Float32Array(maxParticles * stride),
    stride,
  ).setUsage(DynamicDrawUsage);
  function attribute(name: string, size: number, offset: number) {
    geo.setAttribute(name, new InterleavedBufferAttribute(instances, size, offset));
  }
  // Three.js also reads position when sorting transparent draws.
  attribute("position", 3, POSITION);
  attribute("particleColor", 4, COLOR);
  attribute("particleSize", 1, SIZE);
  attribute("particleSpin", 1, SPIN);
  attribute("orientDir", 3, ORIENTATION);
  if (interpolate) {
    attribute("particleVelocity", 3, VELOCITY);
    attribute("particleAcceleration", 3, ACCELERATION);
    attribute("particleSpinRate", 1, SPIN_RATE);
  }

  geo.instanceCount = 0;
  return geo;
}

export function createParticleMaterial(
  texture: Texture,
  useInvAlpha: boolean,
  orientParticles = false,
  interpolate = false,
): ShaderMaterial {
  const ready =
    texture === untexturedParticle || particleTexturesReady.has(texture);
  return createFoggedEffectMaterial({
    defines: interpolate ? { INTERPOLATE_PARTICLES: 1 } : {},
    vertexShader: particleVertexShader,
    fragmentShader: particleFragmentShader,
    uniforms: {
      particleTexture: { value: ready ? texture : transparentTexture },
      hasTexture: { value: true },
      debugOpacity: { value: 1.0 },
      uOrientParticles: { value: orientParticles },
      renderDelta: { value: 0 },
    },
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    blending: useInvAlpha ? NormalBlending : AdditiveBlending,
  });
}

// ── Update GPU buffers from particle state ──

export function syncBuffers(active: ParticleBuffers): void {
  if (active.uploadedRevision === active.emitter.revision) return;
  active.uploadedRevision = active.emitter.revision;
  const particles = active.emitter.particles;
  const geo = active.geometry;
  const position = geo.getAttribute("position") as InterleavedBufferAttribute;
  const instances = position.data;
  const values = instances.array;
  const stride = instances.stride;
  const count = Math.min(particles.length, instances.count);
  const useVelocity = active.emitter.data.orientOnVelocity;
  const { dragCoefficient, gravityCoefficient } = active.emitter.data.particles;
  const gravity = active.emitter.worldGravity * gravityCoefficient;

  for (let i = 0, base = 0; i < count; i++, base += stride) {
    const p = particles[i];
    // Swizzle Torque [x,y,z] to Three.js [y,z,x]. Colors stay in the
    // authored gamma space used directly by the particle shader.
    values[base + POSITION] = p.pos[1];
    values[base + POSITION + 1] = p.pos[2];
    values[base + POSITION + 2] = p.pos[0];
    values[base + COLOR] = p.r;
    values[base + COLOR + 1] = p.g;
    values[base + COLOR + 2] = p.b;
    values[base + COLOR + 3] = p.a;
    values[base + SIZE] = p.size;
    values[base + SPIN] = p.currentSpin;
    const dir = useVelocity ? p.vel : p.orientDir;
    values[base + ORIENTATION] = dir[1];
    values[base + ORIENTATION + 1] = dir[2];
    values[base + ORIENTATION + 2] = dir[0];
    if (stride === INTERPOLATED_STRIDE) {
      values[base + VELOCITY] = p.vel[1];
      values[base + VELOCITY + 1] = p.vel[2];
      values[base + VELOCITY + 2] = p.vel[0];
      values[base + ACCELERATION] = p.acc[1] - p.vel[1] * dragCoefficient;
      values[base + ACCELERATION + 1] = p.acc[2] - p.vel[2] * dragCoefficient + gravity;
      values[base + ACCELERATION + 2] = p.acc[0] - p.vel[0] * dragCoefficient;
      values[base + SPIN_RATE] = (p.spinSpeed * Math.PI) / 180;
    }
  }

  instances.clearUpdateRanges();
  if (count > 0) {
    instances.addUpdateRange(0, count * instances.stride);
    instances.needsUpdate = true;
  }
  geo.instanceCount = count;
}
