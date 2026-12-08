import {
  Group,
  MathUtils,
  SpotLight,
  type Vector3,
  type WebGLRenderer,
} from "three";
import { MAX_FLASHES, stormSkyUniforms } from "./stormAtmosphere";
import { readWorldShadowSize } from "../graphicsSettings";
import type { GameEngine } from "../engine/gameEngine";
import { worldShadowRevision } from "../engine/shadowControl";
import type { createModernLightning } from "./modernLightning";

export type ModernBolt = ReturnType<typeof createModernLightning>;

interface Flash {
  bolt: ModernBolt;
  energy: number;
  priority: number;
}

export class LightningLighting {
  private readonly slots: {
    light: SpotLight;
    bolt?: ModernBolt;
  }[] = [];
  private readonly flashes: Flash[] = [];
  private readonly cloudFlashes: Flash[] = [];
  private readonly sky: ReturnType<typeof stormSkyUniforms>;
  private readonly parent: Group;
  private shadowRevision = -1;
  private readonly shadowSize = Math.min(
    2048,
    readWorldShadowSize(typeof location === "undefined" ? "" : location.search),
  );
  constructor(engine: GameEngine, parent: Group) {
    this.parent = parent;
    this.sky = stormSkyUniforms(engine);
  }

  invalidateShadows() {
    for (const slot of this.slots) {
      slot.bolt = undefined;
      slot.light.shadow.needsUpdate = true;
    }
  }

  get castingShadows() {
    return this.slots.some(
      ({ light }) => light.intensity > 0 && light.castShadow,
    );
  }

  get needsShadowCasters() {
    return this.slots.some(
      ({ light }) =>
        light.intensity > 0 && light.castShadow && light.shadow.needsUpdate,
    );
  }

  beginFrame() {
    this.sky.stormFlashCount.value = 0;
    this.sky.stormSkyExposure.value = 1;
    this.flashes.length = 0;
    this.cloudFlashes.length = 0;
  }

  reset() {
    this.beginFrame();
    for (const slot of this.slots) {
      slot.bolt = undefined;
      slot.light.intensity = 0;
    }
  }

  dispose() {
    while (this.slots.length) {
      const { light } = this.slots.pop()!;
      light.removeFromParent();
      light.dispose();
    }
  }

  add(bolt: ModernBolt, energy: number, eye: Vector3) {
    const { r, g, b } = bolt.lightColor;
    const brightness = Math.max(r, g, b);
    const ground = brightness * energy,
      cloud = brightness * bolt.skyEnergy;
    if (Math.max(ground, cloud) < 0.003) return;
    const distance = bolt.lightPosition.distanceToSquared(eye);
    const attenuation = 1 / (1 + distance / Math.max(40, bolt.height) ** 2);
    // Rank the emitted light after the authored tint. Use the original energy
    // for shading, where the light colour already supplies that tint.
    const flash = { bolt, energy, priority: brightness * attenuation };
    if (ground >= 0.003) this.flashes.push(flash);
    if (cloud >= 0.003) {
      this.cloudFlashes.push(flash);
      // Broad cloud illumination follows the same pulse as the local glow.
      // Use a fixed footprint so switching active strokes cannot pump exposure.
      const reach = 2 * Math.max(40, bolt.height);
      const range = 1 + bolt.end.distanceToSquared(eye) / (reach * reach);
      const gain = (7 * cloud) / range;
      // Give the brightest return strokes roughly half a stop of headroom.
      // Weak cloud pulses stay on the original exposure curve.
      const peakLift = 1 + 0.48 * MathUtils.smoothstep(gain, 1.6, 4.8);
      this.sky.stormSkyExposure.value = Math.min(
        16,
        this.sky.stormSkyExposure.value + gain * peakLift,
      );
    }
  }

  private applySky() {
    // Rank cloud and ground contributions independently. An in-cloud flash
    // can coexist with a shadowed strike without using a spotlight slot.
    this.cloudFlashes.sort(
      (a, b) => b.bolt.skyEnergy * b.priority - a.bolt.skyEnergy * a.priority,
    );
    const count = Math.min(MAX_FLASHES, this.cloudFlashes.length);
    this.sky.stormFlashCount.value = count;
    for (let i = 0; i < count; i++) {
      const { bolt } = this.cloudFlashes[i];
      // The sky resolves the three entries individually. Haze uses their
      // energy-weighted centre to keep a single scattering segment per event.
      const source = this.sky.stormFlashSource.value[i].set(
        0,
        0,
        0,
        Math.max(16, bolt.height * 0.24),
      );
      for (let j = 0; j < bolt.clouds.length; j++) {
        const cloud = bolt.clouds[j];
        this.sky.stormCloudStrokes.value[i * 3 + j].copy(cloud);
        source.x += cloud.x * cloud.w;
        source.y += cloud.y * cloud.w;
        source.z += cloud.z * cloud.w;
      }
      // A buried discharge scatters nearby haze up in the cloud bank.
      this.sky.stormFlashFoot.value[i]
        .copy(bolt.end)
        .lerp(source, bolt.inCloudFraction);
      this.sky.stormFlashColor.value[i]
        .copy(bolt.lightColor)
        .multiplyScalar(bolt.skyEnergy);
    }
  }

  apply(renderer: WebGLRenderer, stormCount: number, shadows: boolean) {
    if (!stormCount) {
      this.dispose();
      return;
    }
    // A single volume can issue simultaneous strikes. Grow the pool on the
    // first overlap and keep it until weather is removed to avoid shader churn.
    const size = Math.min(
      MAX_FLASHES,
      Math.max(stormCount, this.flashes.length),
    );
    while (this.slots.length < size) {
      // A single wide shadow frustum covers the ground beneath the channel.
      // Keep slots on storm maps between flashes to avoid shader recompiles.
      const light = new SpotLight(0xffffff, 0, 8, 1.43, 0.15, 2);
      light.name = "Lightning channel";
      // An idle sampler only needs a valid depth texture. Grow it on the
      // first strike that actually uses this slot, then reuse it.
      light.shadow.mapSize.setScalar(1);
      light.shadow.radius = 0.65;
      light.shadow.autoUpdate = false;
      light.shadow.camera.near = 2;
      light.shadow.camera.userData.lightning = true;
      light.shadow.bias = -0.00015;
      light.shadow.normalBias = 0.16;
      this.parent.add(light);
      this.slots.push({ light });
    }
    for (const slot of this.slots) {
      if (slot.light.castShadow !== shadows) slot.bolt = undefined;
      slot.light.castShadow = shadows;
      slot.light.intensity = 0;
      if (!this.flashes.length) slot.bolt = undefined;
      const { light } = slot;
      // Comparison samplers need a depth texture even on an unlit frame.
      if (light.castShadow && !light.shadow.map) {
        light.shadow.needsUpdate = true;
        renderer.shadowMap.needsUpdate = true;
      }
    }
    this.applySky();
    if (!this.flashes.length) return;
    const revision = worldShadowRevision(renderer);
    const worldChanged = revision !== this.shadowRevision;
    this.shadowRevision = revision;
    this.flashes.sort((a, b) => b.energy * b.priority - a.energy * a.priority);
    const count = Math.min(this.slots.length, this.flashes.length);
    this.flashes.length = count;
    // Keep simultaneous sources in their slots when their brightness crosses.
    const free = this.slots.slice();
    for (let i = 0; i < count; i++) {
      const { bolt, energy } = this.flashes[i];
      const matched = free.find((s) => s.bolt === bolt);
      const slot =
        matched ??
        free.find((s) => !this.flashes.some((f) => f.bolt === s.bolt)) ??
        free[0];
      free.splice(free.indexOf(slot), 1);
      const { light } = slot;
      const h = Math.max(4, bolt.lightPosition.distanceTo(bolt.end));
      light.color.copy(bolt.lightColor);
      // Three applies inverse-square falloff and Lambert's 1/pi at the
      // receiver. Scale by height squared to light the storm footprint.
      light.intensity = energy * h * h * 70;
      if (
        worldChanged ||
        slot.bolt !== bolt ||
        !light.position.equals(bolt.lightPosition)
      ) {
        slot.bolt = bolt;
        light.position.copy(bolt.lightPosition);
        light.target.position.copy(bolt.end);
        light.target.updateMatrixWorld();
        light.distance = Math.max(50, h * 10);
        if (light.castShadow) {
          if (light.shadow.mapSize.x === 1) {
            light.shadow.mapSize.setScalar(this.shadowSize);
            light.shadow.map?.setSize(this.shadowSize, this.shadowSize);
          }
          light.shadow.needsUpdate = true;
          renderer.shadowMap.needsUpdate = true;
        }
      }
    }
    for (const slot of free) slot.bolt = undefined;
  }
}
