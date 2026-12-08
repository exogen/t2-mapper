/** Native shape geometry in Node: no images, workers, or Draco decoder. */
import { open, readFile, type FileHandle } from "node:fs/promises";
import { parseDTS } from "./dts";
import {
  decodeBakedShapeCollision,
  type BakedShapeCollision,
} from "./dtsBakedCollision";
import { buildDTS } from "./dtsBuilder";
import { mergeDTSSequenceSources, type DTSSequenceSource } from "./dsq";
import type { DTSShape } from "./dtsModel";
import type { DTSShapeData } from "./dtsTypes";

const dataFiles = new Map<string, Promise<DTSShapeData>>();
const animatedFiles = new Map<string, Promise<DTSShapeData>>();

async function readBytes(file: string): Promise<ArrayBuffer> {
  const bytes = await readFile(file);
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
}

function loadRawData(file: string): Promise<DTSShapeData> {
  let pending = dataFiles.get(file);
  if (!pending) {
    pending = readBytes(file)
      .then(parseDTS)
      .catch((error) => {
        dataFiles.delete(file);
        throw error;
      });
    dataFiles.set(file, pending);
  }
  return pending;
}

/** Shape metadata with optional external animation streams. */
export function loadDtsData(
  file: string,
  sequences: readonly DTSSequenceSource[] = [],
): Promise<DTSShapeData> {
  if (!sequences.length) return loadRawData(file);
  const key = JSON.stringify([file, sequences]);
  let pending = animatedFiles.get(key);
  if (!pending) {
    pending = loadRawData(file)
      .then((data) => mergeDTSSequenceSources(data, sequences, readBytes))
      .catch((error) => {
        animatedFiles.delete(key);
        throw error;
      });
    animatedFiles.set(key, pending);
  }
  return pending;
}

const scenes = new Map<string, Promise<DTSShape>>();
export function loadDtsScene(file: string): Promise<DTSShape> {
  let result = scenes.get(file);
  if (!result) {
    result = loadDtsData(file)
      .then((data) => buildDTS(data).scene)
      .catch((error) => {
        scenes.delete(file);
        throw error;
      });
    scenes.set(file, result);
  }
  return result;
}

const bakedScenes = new Map<string, Promise<BakedShapeCollision | undefined>>();

async function readExactly(
  handle: FileHandle,
  bytes: Buffer,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      bytes.length - offset,
      position + offset,
    );
    if (!bytesRead) throw new Error("Truncated shape GLB");
    offset += bytesRead;
  }
}

async function readBakedShapeCollision(file: string) {
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(20);
    await readExactly(handle, header, 0);
    const length = header.readUInt32LE(12);
    if (
      header.readUInt32LE(0) !== 0x46546c67 ||
      header.readUInt32LE(4) !== 2 ||
      header.readUInt32LE(8) !== (await handle.stat()).size ||
      header.readUInt32LE(16) !== 0x4e4f534a ||
      !length ||
      length % 4 ||
      length > header.readUInt32LE(8) - header.length
    )
      throw new Error(`Invalid shape GLB header: ${file}`);

    const json = Buffer.alloc(length);
    await readExactly(handle, json, header.length);
    const asset: { extras?: { shapeCollision?: unknown } } = JSON.parse(
      json.toString("utf8"),
    );
    return decodeBakedShapeCollision(asset.extras?.shapeCollision);
  } finally {
    await handle.close();
  }
}

/** Read a GLB's collision metadata without opening its geometry chunk. */
export function loadBakedShapeCollision(
  file: string,
): Promise<BakedShapeCollision | undefined> {
  let result = bakedScenes.get(file);
  if (!result) {
    result = readBakedShapeCollision(file).catch(
      (error: NodeJS.ErrnoException) => {
        // An alternate local asset root may only contain the original game assets.
        if (error.code === "ENOENT") return undefined;
        bakedScenes.delete(file);
        throw error;
      },
    );
    bakedScenes.set(file, result);
  }
  return result;
}
