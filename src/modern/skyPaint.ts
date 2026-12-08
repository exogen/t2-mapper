import { DataTexture, LinearFilter, RepeatWrapping } from "three";
import { selectSkyRendering } from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";

export const skyPaintMode = {
  get value() {
    const mode = selectSkyRendering(settingsStore.getState());
    return mode === "lit" ? 2 : mode === "exposure" ? 1 : 0;
  },
};

export function readPaintPixels(
  width: number,
  height: number,
  draw: (context: CanvasRenderingContext2D) => void,
  options?: CanvasRenderingContext2DSettings,
) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", options);
  if (!context) return;
  try {
    draw(context);
    return context.getImageData(0, 0, width, height).data;
  } catch (error) {
    // Some image providers disallow readback. The artwork still renders.
    if (!(error instanceof DOMException)) throw error;
  }
}

export const cloudMapSize = 64;

export function makeCloudMap(pixels: Uint8Array<ArrayBuffer>, name: string) {
  const map = new DataTexture(pixels, cloudMapSize, cloudMapSize);
  map.name = name;
  map.wrapS = map.wrapT = RepeatWrapping;
  map.minFilter = map.magFilter = LinearFilter;
  map.needsUpdate = true;
  return map;
}
