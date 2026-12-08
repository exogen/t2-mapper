import { CubeTexture, Texture, Vector3 } from "three";
import { afterEach, expect, it, vi } from "vitest";
import {
  cloudShapePixels,
  acquireCloudShape,
  skyPaintProfile,
} from "./skyPaintAnalysis";

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])(
  "distinguishes an opaque wisp from a bank and wraps their shoulders (flipY=%s)",
  (flipY) => {
    const size = 64;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (x <= 10 || x >= 54 || x === 32) data[4 * (y * size + x) + 3] = 255;
      }
    }
    const pixels = cloudShapePixels(data, size, flipY);
    const at = (x: number, channel: number) => pixels[x * 4 + channel];
    expect(at(0, 2)).toBeGreaterThan(245);
    expect(at(32, 2)).toBeLessThan(40);
    expect(at(32, 3)).toBeGreaterThan(at(32, 2));
    expect(at(10, 0)).toBeGreaterThan(180);
    expect(at(54, 0)).toBeLessThan(76);
    expect(at(0, 0)).toBe(128);
    expect(at(0, 1)).toBe(128);
    // Flip the top/bottom orientation before deriving lighting slopes.
    const rows = new Uint8ClampedArray(data.length);
    rows.fill(255, 4 * size * 3, 4 * size * 12);
    const rowShape = cloudShapePixels(rows, size, flipY);
    const insideEdge = flipY ? size - 4 : 3;
    expect(Math.sign(rowShape[4 * size * insideEdge + 1] - 128)).toBe(
      flipY ? 1 : -1,
    );
  },
);
it("keeps painted folds inside a uniformly opaque bank independent of shadow coverage", () => {
  const size = 32;
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const gray = i % size < size / 2 ? 24 : 70;
    data.set([gray, gray, gray, 255], i * 4);
  }
  const pixels = cloudShapePixels(data, size, false);
  const start = 4 * (size / 2);
  expect(pixels[start]).toBeLessThan(90);
  expect([...pixels.slice(start + 1, start + 4)]).toEqual([128, 255, 255]);
});

function stubPainting(getImageData: () => { data: Uint8ClampedArray }) {
  const context = { drawImage: vi.fn(), getImageData: vi.fn(getImageData) };
  vi.stubGlobal("document", {
    createElement: () => ({ getContext: () => context }),
  });
  const faces = Array.from({ length: 6 }, () => ({ width: 64, height: 64 }));
  return { context, cube: new CubeTexture(faces) };
}

it("meters the upper sky once and leaves a black sky with bright stars dark", () => {
  const data = new Uint8ClampedArray(24 * 72 * 4);
  data.fill(255, 0, 4 * 32);
  const { context, cube } = stubPainting(() => ({ data }));
  expect(skyPaintProfile(cube).horizon).toBeNull();
  expect(skyPaintProfile(cube).allowSun).toBe(false);
  expect(skyPaintProfile(cube).curve.y).toBe(0);
  expect(
    context.drawImage.mock.calls.map(([face]) => cube.images.indexOf(face)),
  ).toEqual([2, 0, 1, 4, 5]);
  expect(skyPaintProfile(cube).curve.y).toBe(0);
  expect(context.getImageData).toHaveBeenCalledOnce();
});

it("preserves a compact painted sun and distinguishes a long bright cloud bank", () => {
  for (const compact of [true, false]) {
    const sample = stubPainting(() => ({ data: new Uint8ClampedArray() }));
    sample.context.getImageData.mockImplementationOnce(() => ({
      data: new Uint8ClampedArray(24 * 72 * 4).fill(120),
    }));
    const side = 96;
    const paint = new Uint8ClampedArray(side * side * 3 * 4).fill(120);
    const row = side * 29;
    const start = compact ? 52 : 0;
    const width = compact ? 1 : side;
    paint.fill(255, 4 * (row + start), 4 * (row + start + width));
    sample.context.getImageData.mockImplementationOnce(() => ({ data: paint }));
    expect(skyPaintProfile(sample.cube).allowSun).toBe(!compact);
    expect(skyPaintProfile(sample.cube).allowSun).toBe(!compact);
    expect(sample.context.getImageData).toHaveBeenCalledTimes(2);
  }
});

it("fits a continuous world-space horizon from the four walls above the skyline", () => {
  const data = new Uint8ClampedArray(24 * 72 * 4).fill(120);
  // +X and -X cube faces carry a north/south blue gradient.
  // +Z and -Z carry a west/east red gradient, under the stock sky rotation.
  const walls = [
    [120, 120, 160],
    [120, 120, 80],
    [70, 120, 120],
    [170, 120, 120],
  ];
  for (const [face, rgb] of walls.entries()) {
    for (let y = 8; y <= 10; y++) {
      for (let x = 0; x < 24; x++) {
        data.set(rgb, 4 * ((24 + face * 12 + y) * 24 + x));
      }
    }
  }
  const { cube } = stubPainting(() => ({ data }));
  const basis = skyPaintProfile(cube).horizon!;
  const at = (x: number, z: number) =>
    new Vector3(1, x, z).applyMatrix3(basis).multiplyScalar(255);
  expect(at(1, 0).x).toBeCloseTo(170);
  expect(at(-1, 0).x).toBeCloseTo(70);
  expect(at(0, 1).z).toBeCloseTo(160);
  expect(at(0, -1).z).toBeCloseTo(80);
  expect(at(Math.SQRT1_2, Math.SQRT1_2).y).toBeCloseTo(120);
  expect(skyPaintProfile(cube).horizon).toBe(basis);
});

it("keeps the original textures usable when the browser denies image readback", () => {
  const { cube } = stubPainting(() => {
    throw new DOMException("Unavailable", "SecurityError");
  });
  expect(skyPaintProfile(cube).curve.y).toBe(0);
  expect(skyPaintProfile(cube).horizon).toBeNull();
  expect(acquireCloudShape(new Texture(cube.images[0]))).toBeNull();
});

it("uses broad highlights to meter the painting and discounts isolated white flecks", () => {
  const data = new Uint8ClampedArray(24 * 72 * 4).fill(100);
  const profile = () =>
    skyPaintProfile(stubPainting(() => ({ data })).cube).curve;
  data.fill(255, 0, 4 * 12);
  expect(profile().w).toBe(0);
  data.fill(156, 0, 4 * 160);
  const muted = profile();
  data.fill(245, 0, 4 * 160);
  const bright = profile();
  expect(muted.x).toBe(bright.x);
  expect(muted.w).toBeGreaterThan(bright.w);
});

it("meters gaps from painted opacity independently of cloud colour", () => {
  const data = new Uint8ClampedArray(64 * 64 * 4);
  for (let i = 3; i < data.length / 4; i += 4) data[i] = 255;
  const { cube, context } = stubPainting(() => ({ data }));
  const texture = new Texture(cube.images[0]);
  const opacity = acquireCloudShape(texture)!;
  expect(opacity.meanOpacity).toBe(0.25);
  const again = acquireCloudShape(texture)!;
  expect(again.map).toBe(opacity.map);
  expect(context.getImageData).toHaveBeenCalledOnce();
  const dispose = vi.fn();
  opacity.map.addEventListener("dispose", dispose);
  again.release();
  again.release();
  expect(dispose).not.toHaveBeenCalled();
  opacity.release();
  expect(dispose).toHaveBeenCalledOnce();
  const reloaded = acquireCloudShape(texture)!;
  expect(reloaded.map).toBe(opacity.map);
  expect(context.getImageData).toHaveBeenCalledOnce();
  texture.flipY = !texture.flipY;
  const flipped = acquireCloudShape(texture)!;
  expect(flipped.map).not.toBe(reloaded.map);
  const freeFlipped = vi.spyOn(flipped.map, "dispose");
  reloaded.release();
  expect(freeFlipped).not.toHaveBeenCalled();
  flipped.release();
  expect(freeFlipped).toHaveBeenCalledOnce();
  texture.dispose();
  cube.dispose();
});

it("reserves diffuse shadow fill for paintings with a dim upper sky and deep shadows", () => {
  function profile(shadow: number, highlight: number) {
    const data = new Uint8ClampedArray(24 * 72 * 4);
    for (let i = 0; i < data.length; i += 4) {
      const gray =
        i < data.length / 4
          ? shadow
          : i < (3 * data.length) / 4
            ? 92
            : highlight;
      data.set([gray, gray, gray, 255], i);
    }
    return skyPaintProfile(stubPainting(() => ({ data })).cube).curve;
  }
  const storm = profile(38, 120);
  const clear = profile(38, 220);
  expect(storm.x).toBe(clear.x);
  expect(storm.z).toBeGreaterThan(0.6);
  expect(clear.z).toBe(0);
  expect(profile(92, 120).z).toBe(0);
});
