import { readFile } from "node:fs/promises";
import { Float16BufferAttribute } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { SceneAssets } from "../assets/sceneAssets";
import { loadCompanionShape } from "./companionShape";
import { decodeTreeMeshGlb } from "./treeMeshAssets";

async function bakedTree(name: string): Promise<ArrayBuffer> {
  const file = await readFile(
    `docs/base/@vl2/shapes.vl2/shapes/@${name}.dts/${name}.glb`,
  );
  return new Uint8Array(file).buffer;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

afterEach(() => vi.restoreAllMocks());

it("decodes indexed tree parts with their material groups and half-float animation attributes", async () => {
  const parts = await decodeTreeMeshGlb(await bakedTree("borg19"));
  try {
    const geometry = [...parts.values()];
    expect(geometry.some((part) => part.groups.length === 0)).toBe(true);
    const wood = geometry.find((part) => part.groups.length > 1)!;
    expect(wood.groups.map((group) => group.materialIndex)).toEqual([0, 1]);
    expect(wood.groups[1].start).toBe(wood.groups[0].count);
    expect(wood.groups[1].start + wood.groups[1].count).toBe(wood.index!.count);
    expect(wood.getAttribute("color")).toBeInstanceOf(Float16BufferAttribute);
    for (const [name, size] of [
      ["leafDetail", 4],
      ["bladeWind", 2],
    ] as const) {
      const part = geometry.find((part) => part.hasAttribute(name))!;
      const attribute = part.getAttribute(name);
      expect(attribute).toBeInstanceOf(Float16BufferAttribute);
      expect(attribute.itemSize).toBe(size);
      expect(attribute.count).toBe(part.getAttribute("position").count);
      expect(attribute.getX(0)).toBeLessThan(16);
    }
    const fibers = parts.get("fibers_0_0")!;
    expect(fibers.index).toBeNull();
    expect(fibers.getAttribute("position").count).toBeGreaterThan(0);
    expect(fibers.getAttribute("fiberWidth")).toBeInstanceOf(
      Float16BufferAttribute,
    );
    expect(fibers.getAttribute("fiberBend").count).toBe(
      fibers.getAttribute("position").count,
    );
  } finally {
    for (const part of new Set(parts.values())) part.dispose();
  }
});

it("shares identical branch geometry between native LODs", async () => {
  const parts = await decodeTreeMeshGlb(await bakedTree("borg16"));
  try {
    const branch = parts.get("wood_0_1");
    expect(branch).toBeDefined();
    expect(parts.get("wood_1_1")).toBe(branch);
  } finally {
    for (const part of new Set(parts.values())) part.dispose();
  }
});

it("rejects an unindexed external glTF image before making a request for it", async () => {
  const gltf = {
    asset: { version: "2.0" },
    scenes: [{}],
    images: [{ uri: "unlisted-leaves.png" }],
  };
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json(gltf));
  const assets = new SceneAssets();
  try {
    await expect(
      loadCompanionShape(assets, "/base/shapes/@plant.dts/plant.glb"),
    ).rejects.toThrow("Missing glTF dependency in the asset manifest");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    assets.dispose();
  }
});

it("shares pending and decoded loads, retries a failed fetch, and disposes geometry with the scene", async () => {
  const plant = await bakedTree("borg1");
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(plant));
  const assets = new SceneAssets();
  const url = "/base/plant.glb";
  try {
    const unavailable = loadCompanionShape(assets, url);
    expect(loadCompanionShape(assets, url)).toBe(unavailable);
    await expect(unavailable).rejects.toThrow("HTTP 503");

    const loading = loadCompanionShape(assets, url);
    expect(loadCompanionShape(assets, url)).toBe(loading);
    const decoded = await loading;
    expect(decoded.tree!.parts.size).toBeGreaterThan(0);
    expect(await loadCompanionShape(assets, url)).toBe(decoded);
    expect(fetch).toHaveBeenCalledTimes(2);

    const dispose = [...decoded.tree!.parts.values()].map((part) =>
      vi.spyOn(part, "dispose"),
    );
    assets.dispose();
    await Promise.resolve();
    expect(dispose.every((spy) => spy.mock.calls.length === 1)).toBe(true);
    await expect(loadCompanionShape(assets, url)).rejects.toBe(
      assets.signal.reason,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    assets.dispose();
  }
});

it("aborts a pending scene request and drops a response that arrived after disposal", async () => {
  const plant = await bakedTree("borg1");
  const response = deferred<Response>();
  const requested = deferred<AbortSignal | undefined>();
  vi.spyOn(globalThis, "fetch").mockImplementation((_url, options) => {
    requested.resolve(options?.signal ?? undefined);
    return response.promise;
  });
  const assets = new SceneAssets();
  const pending = loadCompanionShape(assets, "/base/plant.glb");
  const signal = await requested.promise;
  assets.dispose();
  expect(signal?.aborted).toBe(true);
  response.resolve(new Response(plant));
  await expect(pending).rejects.toBe(assets.signal.reason);
});
