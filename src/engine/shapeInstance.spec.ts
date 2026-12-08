import { describe, expect, it, vi } from "vitest";
import {
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Texture,
} from "three";
import { buildDTS } from "../dts/dtsBuilder";
import { DTSNode, DTSRigidMeshBatch, type DTSShape } from "../dts/dtsModel";
import { batchDTSRigidMeshes } from "../dts/dtsRigidBatch";
import {
  createDTSRigidTestShape,
  createDTSTestShape,
} from "../dts/dtsTestFixtures";
import { DTSMaterialFlags } from "../dts/dtsTypes";
import { getDTSObject } from "../dts/dtsScene";
import { loadShapeImageLists } from "../iflAtlas";
import { FramePriority } from "./framePriority";
import type { FrameContext } from "./frameScheduler";
import { GameEngine } from "./gameEngine";
import {
  bindShapeCompanionMaterials,
  bindStaticMaterials,
} from "./staticMaterials";
import { settingsStore } from "../state/settingsStore";
import { createShapeInstance } from "./shapeInstance";

const surfaceMapUrl = vi.hoisted(() =>
  vi.fn<(url: string, kind: string) => string | undefined>(),
);
const loadImageFrameList = vi.hoisted(() =>
  vi.fn<() => Promise<{ name: string; frameCount: number }[]>>(),
);
const loadBitmap = vi.hoisted(() => vi.fn<(url: string) => void>());
const loadPhysicalSurfaces = vi.hoisted(() => vi.fn());
const loadTreeSurfaces = vi.hoisted(() => vi.fn());
const loadRenderProfiles = vi.hoisted(() => vi.fn());
vi.mock("../modern/staticSurface", async (importOriginal) => {
  loadPhysicalSurfaces();
  return importOriginal<typeof import("../modern/staticSurface")>();
});
vi.mock("../modern/treeSurfaces", async (importOriginal) => {
  loadTreeSurfaces();
  return importOriginal<typeof import("../modern/treeSurfaces")>();
});
vi.mock("../assets/renderProfiles", async (importOriginal) => {
  loadRenderProfiles();
  return importOriginal<typeof import("../assets/renderProfiles")>();
});
vi.mock("../loaders", () => ({
  renderProfileUrl: () => undefined,
  shapeToUrl: (name: string) => name,
  textureToUrl: (name: string) => name,
  textureImageToUrl: (name: string) => name,
  iflTextureToUrl: (name: string) => name,
  loadImageFrameList,
  surfaceMapUrl,
}));
vi.mock("../assets/bitmapTextures", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../assets/bitmapTextures")>();
  const { Texture } = await import("three");
  const images = new Map<string, Texture>();
  const decodedBitmap = (url: string) => {
    loadBitmap(url);
    const texture = new Texture({ width: 2, height: 2 });
    texture.name = url;
    return texture;
  };
  return {
    ...actual,
    bitmapTextureUrl: (texture: Texture | null) => texture?.name,
    loadBitmapTextureAsync: async (url: string) => decodedBitmap(url),
    loadBitmapTextureInstance: (
      resolve: string | (() => readonly string[]),
    ) => {
      const url = typeof resolve === "string" ? resolve : resolve()[0];
      let shared = images.get(url);
      if (!shared) {
        shared = new Texture();
        shared.image = { width: 2, height: 2 };
        images.set(url, shared);
      }
      const texture = new Texture();
      texture.name = url;
      texture.source = shared.source;
      return texture;
    },
  };
});

function meshes(scene: DTSShape) {
  const result: Mesh[] = [];
  scene.traverse((object) => {
    if (object instanceof Mesh) result.push(object);
  });
  return result;
}

function material(mesh: Mesh): MeshLambertMaterial {
  const result = Array.isArray(mesh.material)
    ? mesh.material[0]
    : mesh.material;
  expect(result).toBeInstanceOf(MeshLambertMaterial);
  return result as MeshLambertMaterial;
}

describe("createShapeInstance", () => {
  it("shares native geometry and decoded images while isolating materials and samplers", () => {
    const model = buildDTS(createDTSRigidTestShape());
    const first = createShapeInstance({
      model,
      skinUrl: "custom.lmale.png",
      anisotropy: 8,
      emap: true,
    });
    const second = createShapeInstance({
      model,
      skinUrl: "custom.lmale.png",
      anisotropy: 2,
      emap: false,
    });
    const sourceMeshes = meshes(model.scene);
    const firstMeshes = meshes(first.scene);
    const secondMeshes = meshes(second.scene);
    expect(firstMeshes).toHaveLength(sourceMeshes.length);
    expect(first.scene.matrixAutoUpdate).toBe(false);
    for (let index = 0; index < firstMeshes.length; index++) {
      expect(firstMeshes[index].geometry).toBe(sourceMeshes[index].geometry);
      expect(firstMeshes[index].matrixAutoUpdate).toBe(false);
      const a = material(firstMeshes[index]);
      const b = material(secondMeshes[index]);
      expect(a).not.toBe(b);
      expect(a).not.toBe(sourceMeshes[index].material);
      expect(a.map).toBeInstanceOf(Texture);
      expect(a.map!.name).toBe("custom.lmale.png");
      expect(a.map).not.toBe(b.map);
      expect(a.map!.source).toBe(b.map!.source);
      expect(a.map!.anisotropy).toBe(8);
      expect(b.map!.anisotropy).toBe(2);
      a.map!.repeat.set(3, 4);
      expect(b.map!.repeat.toArray()).toEqual([1, 1]);
    }
    first.dispose();
    second.dispose();
  });

  it("owns the cloned skeleton and releases instance resources without invalidating another instance", () => {
    const model = buildDTS(createDTSRigidTestShape());
    const [sourceBatch] = batchDTSRigidMeshes(model.scene);
    expect(sourceBatch).toBeInstanceOf(DTSRigidMeshBatch);
    const first = createShapeInstance({ model });
    const second = createShapeInstance({ model });
    const firstBatch = meshes(first.scene).find(
      (mesh): mesh is DTSRigidMeshBatch => mesh instanceof DTSRigidMeshBatch,
    )!;
    const secondBatch = meshes(second.scene).find(
      (mesh): mesh is DTSRigidMeshBatch => mesh instanceof DTSRigidMeshBatch,
    )!;
    const sourceSkeleton = (sourceBatch as DTSRigidMeshBatch).skeleton;
    expect(firstBatch.skeleton).not.toBe(sourceSkeleton);
    expect(
      firstBatch.skeleton.bones.every(
        (bone) =>
          bone instanceof DTSNode &&
          bone === first.scene.getNode(bone.nodeIndex),
      ),
    ).toBe(true);
    firstBatch.skeleton.bones[0].position.x = 20;
    expect(secondBatch.skeleton.bones[0].position.x).not.toBe(20);
    expect(sourceSkeleton.bones[0].position.x).not.toBe(20);

    const geometryDisposed = vi.fn();
    firstBatch.geometry.addEventListener("dispose", geometryDisposed);
    const firstSkeletonDisposed = vi.spyOn(firstBatch.skeleton, "dispose");
    const secondSkeletonDisposed = vi.spyOn(secondBatch.skeleton, "dispose");
    const sourceSkeletonDisposed = vi.spyOn(sourceSkeleton, "dispose");
    const firstMaterial = material(firstBatch);
    const materialDisposed = vi.fn();
    firstMaterial.addEventListener("dispose", materialDisposed);
    const textureDisposed = vi.fn();
    firstMaterial.map!.addEventListener("dispose", textureDisposed);
    first.dispose();
    expect(firstSkeletonDisposed).toHaveBeenCalledOnce();
    expect(materialDisposed).toHaveBeenCalledOnce();
    expect(textureDisposed).toHaveBeenCalledOnce();
    expect(geometryDisposed).not.toHaveBeenCalled();
    expect(secondSkeletonDisposed).not.toHaveBeenCalled();
    expect(sourceSkeletonDisposed).not.toHaveBeenCalled();
    second.dispose();
  });

  it("processes and freezes DTS details realized after the instance was created", () => {
    const data = createDTSTestShape();
    data.materials[0].name = "skins\\base.lmale";
    data.objects[0].numMeshes = 2;
    data.meshes.push({ ...data.meshes[0] });
    data.details.push({ ...data.details[0], objectDetail: 1, size: 0.1 });
    const model = buildDTS(data);
    const instance = createShapeInstance({ model, skinName: "beagle" });
    const initial = new Set(meshes(instance.scene));
    instance.scene.ensureDetail(1);
    const realized = meshes(instance.scene).filter(
      (mesh) => !initial.has(mesh),
    );
    expect(realized).not.toHaveLength(0);
    for (const mesh of realized) {
      expect(mesh.matrixAutoUpdate).toBe(false);
      expect(material(mesh).map!.name).toBe("skins/beagle.lmale");
    }
    instance.dispose();
  });
});

it("loads physical surfaces on demand and preserves native visibility through a switch", async () => {
  const data = createDTSRigidTestShape();
  data.materials.push({
    ...data.materials[0],
    name: "skins/glowing",
    flags: DTSMaterialFlags.SelfIlluminating,
  });
  data.meshes[1].primitives = data.meshes[1].primitives.map((p) => ({
    ...p,
    material: p.material | 1,
  }));
  const engine = new GameEngine();
  const instance = createShapeInstance({
    model: buildDTS(data),
    assets: engine.sceneAssets,
  });
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "classic" });
  const parts = meshes(instance.scene);
  const lit = parts.find((m) => m.material instanceof MeshLambertMaterial)!;
  const glow = parts.find((m) => m.material instanceof MeshBasicMaterial)!;
  const original = material(lit),
    emissive = glow.material,
    owner = getDTSObject(lit)!;
  const fetchAsset = vi.spyOn(globalThis, "fetch");
  const stop = bindStaticMaterials(engine, instance.scene, "prop.dts", 1);
  try {
    expect(loadPhysicalSurfaces).not.toHaveBeenCalled();
    owner.opacity = 0.5;
    settingsStore.setState({ graphicsMode: "modern" });
    settingsStore.setState({ graphicsMode: "classic" });
    await vi.dynamicImportSettled();
    expect(loadPhysicalSurfaces).toHaveBeenCalledOnce();
    expect(lit.material).toBe(original);

    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() =>
      expect(lit.material).toBeInstanceOf(MeshStandardMaterial),
    );
    expect(loadTreeSurfaces).not.toHaveBeenCalled();
    expect(loadRenderProfiles).not.toHaveBeenCalled();
    expect(fetchAsset).not.toHaveBeenCalled();
    const physical = lit.material as MeshStandardMaterial;
    expect(physical).toBeInstanceOf(MeshStandardMaterial);
    expect(physical.map).toBe(original.map);
    expect(glow.material).toBe(emissive);
    expect(physical.transparent).toBe(true);
    owner.opacity = 1;
    expect(physical.transparent).toBe(false);
    expect(physical.depthWrite).toBe(true);
    const frame = new Texture();
    physical.map = frame;
    settingsStore.setState({ graphicsMode: "classic" });
    expect(lit.material).toBe(original);
    expect(original.map).toBe(frame);
    expect(original.opacity).toBe(1);
    expect(original.transparent).toBe(false);
    expect(glow.material).toBe(emissive);
    frame.dispose();
  } finally {
    stop();
    fetchAsset.mockRestore();
    settingsStore.setState({ graphicsMode });
    instance.dispose();
    engine.sceneAssets.dispose();
  }
});

it("binds companions by a native shape's albedo in Modern", async () => {
  const engine = new GameEngine();
  const instance = createShapeInstance({
    model: buildDTS(createDTSRigidTestShape()),
    assets: engine.sceneAssets,
  });
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "classic" });
  const mesh = meshes(instance.scene).find(
    (part) => part.material instanceof MeshLambertMaterial,
  )!;
  const classic = material(mesh);
  const albedo = classic.map!.name;
  surfaceMapUrl.mockImplementation((url, role) =>
    url === albedo && role === "orm" ? "surface.orm" : undefined,
  );
  const stop = bindShapeCompanionMaterials(engine, instance.scene);
  const replacement = classic.map!.clone();
  replacement.repeat.set(3, 4);
  try {
    expect(mesh.material).toBe(classic);
    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() =>
      expect(mesh.material).toBeInstanceOf(MeshStandardMaterial),
    );
    const physical = mesh.material as MeshStandardMaterial;
    expect(physical).toBeInstanceOf(MeshStandardMaterial);
    await vi.waitFor(() => expect(physical.aoMap?.name).toBe("surface.orm"));
    expect(physical.roughnessMap).toBe(physical.aoMap);
    expect(physical.metalnessMap).toBe(physical.aoMap);
    expect(physical.map!.source).toBe(replacement.source);
    physical.map = replacement;
    Reflect.apply(physical.onBeforeRender, physical, []);
    await vi.waitFor(() =>
      expect(physical.aoMap?.repeat.toArray()).toEqual([3, 4]),
    );
    settingsStore.setState({ graphicsMode: "classic" });
    expect(mesh.material).toBe(classic);
  } finally {
    stop();
    surfaceMapUrl.mockReset();
    settingsStore.setState({ graphicsMode });
    instance.dispose();
    replacement.dispose();
    engine.sceneAssets.dispose();
  }
});

it("uses the current IFL frame's extra maps with full UVs even when color is packed", async () => {
  const idle = "@vl2/skins.vl2/textures/skins/screen-idle.png";
  const active = "@vl2/skins.vl2/textures/skins/screen-active.png";
  const fade = "@vl2/skins.vl2/textures/skins/screen-fade.png";
  const normal = "screen-active.normal.webp";
  const orm = "screen-active.orm.webp";
  const roughness = "screen-fade.roughness.webp";
  loadImageFrameList.mockResolvedValueOnce([
    { name: idle, frameCount: 6 },
    { name: active, frameCount: 3 },
    { name: fade, frameCount: 9 },
  ]);
  surfaceMapUrl.mockImplementation((url, kind) => {
    if (url === active && kind === "normal") return normal;
    if (url === active && kind === "orm") return orm;
    if (url === fade && kind === "roughness") return roughness;
  });
  loadBitmap.mockClear();
  vi.stubGlobal("document", {
    createElement: () => ({ getContext: () => ({ drawImage() {} }) }),
  });

  const data = createDTSTestShape();
  data.materials[0].flags = DTSMaterialFlags.IflMaterial;
  data.iflMaterials = [
    {
      nameIndex: data.names.push("skins/screen.ifl") - 1,
      materialSlot: 0,
      firstFrame: 0,
      firstFrameOffTimeIndex: 0,
      numFrames: 3,
    },
  ];
  const engine = new GameEngine();
  const model = buildDTS(data);
  const instance = createShapeInstance({ model, assets: engine.sceneAssets });
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "classic" });
  const camera = new PerspectiveCamera();
  camera.position.z = 5;
  camera.updateMatrixWorld();
  const mesh = meshes(instance.scene).find(
    (part) => part.material instanceof MeshLambertMaterial,
  )!;
  const classic = material(mesh);
  const stop = bindShapeCompanionMaterials(engine, instance.scene);
  const setFrame = (time: number) => {
    instance.scene.setImageAnimationTime(time);
    instance.scene.update(camera);
  };
  try {
    // Instances may already be visible when the shared IFL frames arrive.
    await loadShapeImageLists(model, engine.sceneAssets.textures);
    const [idleFrame, activeFrame, fadeFrame] =
      model.scene.imageAnimations[0].frames.map(({ texture }) => texture);
    expect(activeFrame.source).toBe(idleFrame.source);
    expect(fadeFrame.source).toBe(idleFrame.source);
    expect(activeFrame.repeat.toArray()).toEqual([0.5, 0.5]);
    setFrame(0.25);
    expect(classic.map).toBe(activeFrame);
    expect(loadBitmap.mock.calls.map(([url]) => url)).toEqual([
      idle,
      active,
      fade,
    ]);

    setFrame(0.1);
    settingsStore.setState({ graphicsMode: "modern" });
    await vi.waitFor(() => {
      engine.scheduler.run(FramePriority.PostCamera, {} as FrameContext);
      expect(mesh.material).toBeInstanceOf(MeshStandardMaterial);
    });
    const physical = mesh.material as MeshStandardMaterial;
    const drawFrame = (time: number) => {
      setFrame(time);
      Reflect.apply(physical.onBeforeRender, physical, []);
    };
    drawFrame(0.1);
    expect(physical.map).toBe(idleFrame);
    expect(physical.normalMap).toBeNull();
    expect(physical.roughnessMap).toBeNull();

    await vi.waitFor(() => {
      drawFrame(0.25);
      expect(physical.normalMap?.name).toBe(normal);
      expect(physical.aoMap?.name).toBe(orm);
      expect(loadBitmap).toHaveBeenCalledWith(roughness);
    });
    expect(physical.map).toBe(activeFrame);
    expect(physical.normalMap!.repeat.toArray()).toEqual([1, 1]);
    expect(physical.normalMap!.offset.toArray()).toEqual([0, 0]);
    expect(physical.roughnessMap).toBe(physical.aoMap);
    expect(physical.metalnessMap).toBe(physical.aoMap);

    drawFrame(0.35);
    expect(physical.map).toBe(fadeFrame);
    expect(physical.normalMap).toBeNull();
    expect(physical.aoMap).toBeNull();
    expect(physical.metalnessMap).toBeNull();
    expect(physical.roughnessMap?.name).toBe(roughness);

    drawFrame(0.1);
    expect(physical.roughnessMap).toBeNull();
    drawFrame(0.25);
    expect(physical.normalMap?.name).toBe(normal);

    settingsStore.setState({ graphicsMode: "classic" });
    expect(mesh.material).toBe(classic);
    expect(classic.map).toBe(activeFrame);
  } finally {
    stop();
    surfaceMapUrl.mockReset();
    settingsStore.setState({ graphicsMode });
    instance.dispose();
    engine.sceneAssets.dispose();
    vi.unstubAllGlobals();
  }
});

it("checks a stable native albedo again on texture refresh without polling every frame", async () => {
  const engine = new GameEngine();
  const instance = createShapeInstance({
    model: buildDTS(createDTSRigidTestShape()),
    assets: engine.sceneAssets,
  });
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern" });
  const mesh = meshes(instance.scene).find(
    (part) => part.material instanceof MeshLambertMaterial,
  )!;
  const native = material(mesh);
  const schedule = vi.spyOn(engine.scheduler, "add");
  const stop = bindShapeCompanionMaterials(engine, instance.scene);
  try {
    await vi.waitFor(() => expect(surfaceMapUrl).toHaveBeenCalled());
    expect(mesh.material).toBe(native);
    expect(schedule).not.toHaveBeenCalled();

    native.map!.name = "refreshed-albedo";
    surfaceMapUrl.mockImplementation((url, role) =>
      url === "refreshed-albedo" && role === "normal"
        ? "refreshed.normal"
        : undefined,
    );
    engine.sceneAssets.refreshTextures();
    expect(schedule).toHaveBeenCalledOnce();
    engine.scheduler.run(FramePriority.PostCamera, {} as FrameContext);
    expect(mesh.material).toBeInstanceOf(MeshStandardMaterial);
    const physical = mesh.material as MeshStandardMaterial;
    await vi.waitFor(() =>
      expect(physical.normalMap?.name).toBe("refreshed.normal"),
    );
  } finally {
    stop();
    surfaceMapUrl.mockReset();
    schedule.mockRestore();
    settingsStore.setState({ graphicsMode });
    instance.dispose();
    engine.sceneAssets.dispose();
  }
});

it("stops checking settled IFL frames without companions and checks again when their atlas is replaced", async () => {
  const data = createDTSTestShape();
  data.materials[0].flags =
    DTSMaterialFlags.IflMaterial | DTSMaterialFlags.SWrap;
  data.iflMaterials = [
    {
      nameIndex: data.names.push("skins/screen.ifl") - 1,
      materialSlot: 0,
      firstFrame: 0,
      firstFrameOffTimeIndex: 0,
      numFrames: 1,
    },
  ];
  const engine = new GameEngine();
  const model = buildDTS(data);
  const instance = createShapeInstance({ model, assets: engine.sceneAssets });
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern" });
  const mesh = meshes(instance.scene)[0];
  const native = material(mesh);
  const schedule = vi.spyOn(engine.scheduler, "add");
  const stop = bindShapeCompanionMaterials(engine, instance.scene);
  const frame = () =>
    engine.scheduler.run(FramePriority.PostCamera, {} as FrameContext);
  try {
    await vi.waitFor(() => expect(schedule).toHaveBeenCalledOnce());
    loadImageFrameList.mockRejectedValueOnce(new Error("Atlas unavailable"));
    await expect(
      loadShapeImageLists(model, engine.sceneAssets.textures),
    ).rejects.toThrow("Atlas unavailable");
    frame();

    loadImageFrameList.mockResolvedValueOnce([
      { name: "base-frame.png", frameCount: 6 },
    ]);
    await loadShapeImageLists(model, engine.sceneAssets.textures);
    frame();
    expect(surfaceMapUrl).toHaveBeenCalledWith("base-frame.png", "normal");
    expect(mesh.material).toBe(native);

    engine.sceneAssets.refreshTextures();
    expect(schedule).toHaveBeenCalledTimes(2);
    frame();
    expect(mesh.material).toBe(native);
    loadImageFrameList.mockResolvedValueOnce([
      { name: "refreshed-frame.png", frameCount: 6 },
    ]);
    surfaceMapUrl.mockImplementation((url, kind) =>
      url === "refreshed-frame.png" && kind === "normal"
        ? "refreshed-frame.normal.webp"
        : undefined,
    );
    await loadShapeImageLists(model, engine.sceneAssets.textures);
    frame();
    expect(mesh.material).toBeInstanceOf(MeshStandardMaterial);
  } finally {
    stop();
    surfaceMapUrl.mockReset();
    schedule.mockRestore();
    settingsStore.setState({ graphicsMode });
    instance.dispose();
    engine.sceneAssets.dispose();
  }
});

it("checks for texture companions after an already cloaked actor uncloaks", async () => {
  const engine = new GameEngine();
  const instance = createShapeInstance({
    model: buildDTS(createDTSRigidTestShape()),
    assets: engine.sceneAssets,
  });
  const { graphicsMode } = settingsStore.getState();
  settingsStore.setState({ graphicsMode: "modern" });
  const mesh = meshes(instance.scene).find(
    (part) => part.material instanceof MeshLambertMaterial,
  )!;
  const native = material(mesh);
  const original = native.map!;
  const cloak = original.clone();
  cloak.name = "cloak";
  native.userData._originalMap = original;
  native.map = cloak;
  surfaceMapUrl.mockImplementation((url, kind) =>
    url === original.name && kind === "normal" ? "body.normal" : undefined,
  );
  const stop = bindShapeCompanionMaterials(engine, instance.scene);
  try {
    await vi.waitFor(() =>
      expect(surfaceMapUrl).toHaveBeenCalledWith("cloak", "normal"),
    );
    expect(mesh.material).toBe(native);

    native.map = original;
    engine.scheduler.run(FramePriority.PostCamera, {} as FrameContext);
    expect(mesh.material).toBeInstanceOf(MeshStandardMaterial);
  } finally {
    stop();
    surfaceMapUrl.mockReset();
    settingsStore.setState({ graphicsMode });
    instance.dispose();
    cloak.dispose();
    engine.sceneAssets.dispose();
  }
});
