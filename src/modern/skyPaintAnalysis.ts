import {
  Color,
  Matrix3,
  Vector4,
  type CubeTexture,
  type DataTexture,
  type Texture,
} from "three";
import { srgbByteToLinear } from "../colorUtils";
import { retainGpuResource } from "../engine/sharedGpuResources";
import { cloudMapSize, makeCloudMap, readPaintPixels } from "./skyPaint";

interface SkyPaintProfile {
  curve: Vector4;
  horizon: Matrix3 | null;
  allowSun: boolean;
}
const profiles = new WeakMap<CubeTexture, SkyPaintProfile>();

/** Fit the broad horizontal gradient to the four cube walls. Sample just
 * above the painted skyline to avoid the artificial lower hemisphere.
 * The columns are mean colour and its world X and Z variations. */
function fitPaintedHorizon(data: Uint8ClampedArray, side: number): Matrix3 {
  const faces = Array.from({ length: 4 }, (_, face) => {
    const color = new Color(0, 0, 0);
    const start = side + (face * side) / 2;
    let samples = 0;
    for (let y = side / 3; y < side / 2 - 1; y++) {
      for (let x = 0; x < side; x++) {
        const i = 4 * ((start + y) * side + x);
        color.r += srgbByteToLinear[data[i]];
        color.g += srgbByteToLinear[data[i + 1]];
        color.b += srgbByteToLinear[data[i + 2]];
        samples++;
      }
    }
    // The fog tint is display-encoded throughout Torque's material shaders.
    return color.multiplyScalar(1 / samples).convertLinearToSRGB();
  });
  // The stock painting is sampled at (world.z, world.y, -world.x).
  const [north, south, west, east] = faces;
  const mean = north
    .clone()
    .add(south)
    .add(east)
    .add(west)
    .multiplyScalar(0.25);
  return new Matrix3().set(
    mean.r,
    (east.r - west.r) / 2,
    (north.r - south.r) / 2,
    mean.g,
    (east.g - west.g) / 2,
    (north.g - south.g) / 2,
    mean.b,
    (east.b - west.b) / 2,
    (north.b - south.b) / 2,
  );
}

function readUpperSky(faces: HTMLImageElement[], side: number) {
  return readPaintPixels(side, side * 3, (ctx) => {
    ctx.drawImage(faces[2], 0, 0, side, side);
    let y = side;
    for (const index of [0, 1, 4, 5]) {
      const image = faces[index];
      ctx.drawImage(
        image,
        0,
        0,
        image.width,
        image.height / 2,
        0,
        y,
        side,
        side / 2,
      );
      y += side / 2;
    }
  });
}

/** A painted solar core is luminous even in its weakest channel. Check both
 * its edge and its surroundings so long bright cloud banks and dim moons
 * preserve the mission sun. Work once per painting, including HD replacements. */
function hasPaintedSun(faces: HTMLImageElement[]): boolean {
  const side = 96;
  const data = readUpperSky(faces, side);
  if (!data) return true;
  const coreLight = (x: number, y: number) => {
    const i = 4 * (y * side + x);
    return srgbByteToLinear[Math.min(data[i], data[i + 1], data[i + 2])];
  };
  for (let face = 0; face < 5; face++) {
    const top = face === 0 ? 0 : side + ((face - 1) * side) / 2;
    const bottom = top + (face === 0 ? side : side / 2);
    const ringPeak = (x: number, y: number, radius: number) => {
      let peak = 0,
        count = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const u = x + dx * radius,
            v = y + dy * radius;
          if (u < 0 || u >= side || v < top || v >= bottom) continue;
          peak = Math.max(peak, coreLight(u, v));
          count++;
        }
      }
      return count >= 5 ? peak : 1;
    };
    for (let y = top; y < bottom; y++) {
      for (let x = 0; x < side; x++) {
        const core = coreLight(x, y);
        if (
          core >= 0.73 &&
          ringPeak(x, y, 2) < 0.76 * core &&
          (ringPeak(x, y, 5) < 0.65 * core || ringPeak(x, y, 8) < 0.65 * core)
        )
          return true;
      }
    }
  }
  return false;
}

/** Measure a fixed midtone for the entire painted sky. Ignore the synthetic
 * lower hemisphere and keep stars from setting the exposure of a night sky. */
export function skyPaintProfile(cube: CubeTexture): SkyPaintProfile {
  const cached = profiles.get(cube);
  if (cached) return cached;
  const result: SkyPaintProfile = {
    curve: new Vector4(0.18, 0, 0, 0),
    horizon: null,
    allowSun: false,
  };
  const faces = cube.images as HTMLImageElement[];
  if (![0, 1, 2, 4, 5].every((i) => faces[i]?.width)) return result;
  profiles.set(cube, result);
  const side = 24;
  const data = readUpperSky(faces, side);
  if (!data) return result;
  const luma = new Float32Array(data.length / 4);
  for (let i = 0; i < luma.length; i++) {
    luma[i] =
      0.2126 * srgbByteToLinear[data[4 * i]] +
      0.7152 * srgbByteToLinear[data[4 * i + 1]] +
      0.0722 * srgbByteToLinear[data[4 * i + 2]];
  }
  luma.sort();
  const middle = luma[Math.floor(luma.length / 2)];
  // A dim upper decile with deep shadows indicates a muted painting with
  // bright openings, like Damnation. Give those shadows diffuse sky fill.
  const low = luma[Math.floor(luma.length * 0.1)];
  const high = luma[Math.floor(luma.length * 0.9)];
  const white = luma[Math.floor(luma.length * 0.96)];
  // Infer highlight headroom from the upper sky, discounting flat paintings
  // and point sources. All views and reflections share this fixed exposure.
  const span = Math.min(1, (white - middle) / Math.max(0.08, middle));
  const highlightStops =
    span * Math.min(0.7, Math.max(0, Math.log2(1.05 / Math.max(0.001, white))));
  const subdued = 1 - Math.min(1, Math.max(0, (high - 0.24) / 0.26));
  const shadowDepth = 1 - Math.min(1, low / Math.max(0.001, middle));
  result.curve.set(
    Math.max(0.025, middle),
    Math.min(1, Math.max(0, (middle - 0.003) / 0.107)),
    subdued * shadowDepth,
    highlightStops,
  );
  if (result.curve.y > 0) {
    result.horizon = fitPaintedHorizon(data, side);
    result.allowSun = !hasPaintedSun(faces);
  }
  return result;
}

// The two filter widths distinguish an opaque wisp from an opaque bank.
// A separable binomial kernel preserves the mean and wraps over the UV seam.
// Transpose each pass so both axes use the same wrapped five-tap kernel.
function blurCloudRows(
  source: Float32Array,
  target: Float32Array,
  size: number,
  step: number,
) {
  for (let x = 0; x < size; x++) {
    const l2 = (x - 2 * step + size) % size;
    const l1 = (x - step + size) % size;
    const r1 = (x + step) % size;
    const r2 = (x + 2 * step) % size;
    for (let y = 0; y < size; y++) {
      const row = y * size;
      target[x * size + y] =
        (source[row + l2] +
          4 * source[row + l1] +
          6 * source[row + x] +
          4 * source[row + r1] +
          source[row + r2]) /
        16;
    }
  }
}

export function cloudShapePixels(
  rgba: Uint8ClampedArray,
  size: number,
  flipY: boolean,
) {
  const alpha = new Float32Array(size * size);
  const pigment = new Float32Array(alpha.length);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const src = 4 * ((flipY ? size - y - 1 : y) * size + x);
      alpha[i] = rgba[src + 3] / 255;
      pigment[i] =
        (alpha[i] *
          (0.2126 * rgba[src] +
            0.7152 * rgba[src + 1] +
            0.0722 * rgba[src + 2])) /
        255;
    }
  }
  const scratch = new Float32Array(alpha.length);
  const blur = (field: Float32Array, step: number) => {
    blurCloudRows(field, scratch, size, step);
    blurCloudRows(scratch, field, size, step);
    return field;
  };
  const local = blur(alpha, 1);
  const bank = blur(blur(local.slice(), 2), 4);
  // Within an opaque bank, the painting carries folds its silhouette cannot
  // describe. Compare pigment against its own local background, alpha-weighted
  // on both scales so colour from transparent texels cannot emboss an edge.
  const folds = blur(pigment, 1);
  const broadPigment = blur(blur(folds.slice(), 2), 4);
  for (let i = 0; i < folds.length; i++) {
    const background = broadPigment[i] / Math.max(bank[i], 0.01);
    folds[i] = (folds[i] - background * local[i]) / (0.12 + background);
  }
  const pixels = new Uint8Array(size * size * 4);
  const slope = (
    left: number,
    right: number,
    farLeft: number,
    farRight: number,
  ) =>
    2.7 * (folds[left] - folds[right]) +
    2.2 * (local[left] - local[right]) +
    4.0 * (bank[farLeft] - bank[farRight]);
  for (let y = 0; y < size; y++) {
    const row = y * size;
    const up = ((y + size - 1) % size) * size,
      down = ((y + 1) % size) * size;
    const farUp = ((y + size - 2) % size) * size,
      farDown = ((y + 2) % size) * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      const sx = slope(
        row + ((x + size - 1) % size),
        row + ((x + 1) % size),
        row + ((x + size - 2) % size),
        row + ((x + 2) % size),
      );
      const sy = slope(up + x, down + x, farUp + x, farDown + x);
      const scale = 127 / Math.hypot(1, sx, sy);
      pixels[4 * i] = Math.round(128 + sx * scale);
      pixels[4 * i + 1] = Math.round(128 + sy * scale);
      pixels[4 * i + 2] = Math.round(255 * bank[i]);
      pixels[4 * i + 3] = Math.round(255 * local[i]);
    }
  }
  return pixels;
}

const cloudShapes = new WeakMap<
  Texture,
  {
    image: HTMLImageElement;
    flipY: boolean;
    map: DataTexture;
    meanOpacity: number;
  }
>();

export function acquireCloudShape(texture: Texture) {
  const image = texture.image as HTMLImageElement;
  if (!image?.width) return null;
  let shape = cloudShapes.get(texture);
  if (!shape || shape.image !== image || shape.flipY !== texture.flipY) {
    const size = cloudMapSize;
    const rgba = readPaintPixels(size, size, (context) =>
      context.drawImage(image, 0, 0, size, size),
    );
    if (!rgba) return null;
    const pixels = cloudShapePixels(rgba, size, texture.flipY);
    let alphaSum = 0;
    for (let i = 3; i < rgba.length; i += 4) alphaSum += rgba[i];
    shape = {
      image,
      flipY: texture.flipY,
      map: makeCloudMap(pixels, "Cloud slopes, bank thickness and opacity"),
      meanOpacity: alphaSum / (255 * size * size),
    };
    cloudShapes.set(texture, shape);
  }
  return {
    map: shape.map,
    meanOpacity: shape.meanOpacity,
    release: retainGpuResource(shape.map),
  };
}
