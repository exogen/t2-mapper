import {
  Color,
  CubeTexture,
  DataTexture,
  DataUtils,
  HalfFloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  RGBAFormat,
} from "three";
import { srgbByteToLinear } from "../colorUtils";
import { readPaintPixels } from "./skyPaint";

// The rough terrain lobes only need the broad features of the sky. Three
// convolves this linear radiance cube once and shares its PMREM across tiles.
const size = 32;

export function createTerrainEnvironment(sky: CubeTexture | Color) {
  let paint: Uint8ClampedArray | undefined;
  if (sky instanceof CubeTexture) {
    const images = sky.images as CanvasImageSource[];
    // The lower face contributes only ground bounce. Batch the five painted
    // faces into one canvas readback; each gets its own transparent backing.
    paint = readPaintPixels(
      size,
      5 * size,
      (ctx) => {
        for (const [tile, face] of [0, 1, 2, 4, 5].entries()) {
          ctx.drawImage(images[face], 0, tile * size, size, size);
        }
      },
      { willReadFrequently: true },
    );
    if (!paint) return;
  }
  const solid = sky instanceof Color ? sky : new Color(1, 1, 1);
  const upper = new Color(0, 0, 0);
  const pixel = new Color();
  let totalWeight = 0;
  const faces = Array.from({ length: 6 }, (_, face) => {
    const values = new Float32Array(size * size * 4);
    const tileStart = (face > 3 ? face - 1 : face) * size * size * 4;
    for (let y = 0; y < size; y++) {
      const v = (2 * (y + 0.5)) / size - 1;
      for (let x = 0; x < size; x++) {
        const u = (2 * (x + 0.5)) / size - 1;
        const invLength = 1 / Math.sqrt(1 + u * u + v * v);
        // WebGL cube face order is +X, -X, +Y, -Y, +Z, -Z.
        const elevation = (face === 2 ? 1 : face === 3 ? -1 : -v) * invLength;
        const i = 4 * (y * size + x);
        if (paint && face !== 3)
          pixel.setRGB(
            srgbByteToLinear[paint[tileStart + i]],
            srgbByteToLinear[paint[tileStart + i + 1]],
            srgbByteToLinear[paint[tileStart + i + 2]],
          );
        else pixel.copy(solid);
        // A solid-colour mission still has an open upper hemisphere.
        if (!paint) pixel.multiplyScalar((1 + 2 * Math.max(0, elevation)) / 3);
        values[i] = pixel.r;
        values[i + 1] = pixel.g;
        values[i + 2] = pixel.b;
        values[i + 3] = elevation;
        // Cube texel solid angle times the cosine for a level receiver.
        const weight = Math.max(0, elevation) * invLength ** 3;
        totalWeight += weight;
        upper.r += weight * pixel.r;
        upper.g += weight * pixel.g;
        upper.b += weight * pixel.b;
      }
    }
    return values;
  });
  upper.multiplyScalar(1 / totalWeight);
  // Mission ambient sets exposure. Keep the sky's chromaticity and limit
  // the lift on very dark paintings so night skies can still be dark.
  const gain =
    1 / Math.max(0.14, 0.2126 * upper.r + 0.7152 * upper.g + 0.0722 * upper.b);
  const ground = upper.clone().multiplyScalar(0.14);
  const images = faces.map((face) => {
    const data = new Uint16Array(face.length);
    for (let i = 0; i < face.length; i += 4) {
      // Replace the stock cube's painted underside with diffuse ground bounce.
      // Blend over the horizon so a rough highlight cannot find a hard seam.
      const skyWeight = Math.min(1, Math.max(0, 0.5 + face[i + 3] / 0.18));
      pixel
        .fromArray(face, i)
        .lerp(ground, 1 - skyWeight)
        .multiplyScalar(gain);
      data[i] = DataUtils.toHalfFloat(pixel.r);
      data[i + 1] = DataUtils.toHalfFloat(pixel.g);
      data[i + 2] = DataUtils.toHalfFloat(pixel.b);
      data[i + 3] = 0x3c00;
    }
    return new DataTexture(data, size, size, RGBAFormat, HalfFloatType);
  });
  const cube = new CubeTexture(images);
  cube.name = "Terrain lighting environment";
  cube.type = HalfFloatType;
  cube.colorSpace = LinearSRGBColorSpace;
  cube.generateMipmaps = false;
  cube.minFilter = cube.magFilter = LinearFilter;
  cube.needsUpdate = true;
  return cube;
}
