import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  buildManifest,
  resolveResourcePath,
  writeAssetIndexes,
} from "./manifest";
import { derivedPath } from "./assets";
import { createDTSTestBuffer } from "../../src/dts/dtsTestFixtures";
import { createDIFTestBuffer } from "../../src/dif/difTestFixtures";

it("accepts a DIF-only archive without a converted GLB", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "dif-manifest-"));
  try {
    const dir = path.join(baseDir, "@vl2", "native.vl2", "interiors");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "test.dif"),
      new Uint8Array(createDIFTestBuffer().buffer),
    );
    const { manifest } = await buildManifest({ baseDir });
    expect(manifest.resources["interiors/test.dif"]).toEqual([
      "interiors/test.dif",
      ["native.vl2"],
    ]);
    expect(derivedPath("interiors/test.dif")).toBeNull();
    expect(derivedPath("shapes/test.dts")).toBeNull();
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it("indexes DTS files without parsing shape data", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "dts-manifest-"));
  try {
    const dir = path.join(baseDir, "@vl2", "native.vl2", "shapes");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "test.dts"), "");
    const { manifest } = await buildManifest({ baseDir });
    expect(manifest.resources["shapes/test.dts"]).toEqual([
      "shapes/test.dts",
      ["native.vl2"],
    ]);
    expect(manifest).not.toHaveProperty("mounts");
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it("writes mount transforms beside the manifest for the winning shape at each full path", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mission-mounts-"));
  const baseDir = path.join(root, "base");
  const manifestFile = path.join(root, "manifest.json");
  try {
    const previousPath = "scripts/shape-mounts.json";
    await mkdir(path.join(baseDir, "scripts"), { recursive: true });
    await writeFile(path.join(baseDir, previousPath), "{}");
    for (const [file, node] of [
      ["shapes/Pad.dts", "mount1"],
      ["@vl2/override.vl2/shapes/PAD.DTS", "MOUNT0"],
      ["shapes/sub/Pad.dts", "AIRepairNode"],
      ["shapes/tool.dts", "mountPoint"],
      ["shapes/plain.dts", "Root"],
    ]) {
      const target = path.join(baseDir, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(
        target,
        new Uint8Array(
          createDTSTestBuffer(24, "Detail1", {
            name: node,
            translation: [1, 2, 3],
          }),
        ),
      );
    }
    const { manifest } = await buildManifest({ baseDir });
    await writeAssetIndexes(manifest, manifestFile, baseDir);
    const mounts = JSON.parse(
      await readFile(path.join(root, "dtsShapeMounts.json"), "utf8"),
    );
    expect(Object.keys(mounts)).toEqual([
      "shapes/pad.dts",
      "shapes/sub/pad.dts",
      "shapes/tool.dts",
    ]);
    expect(Object.keys(mounts["shapes/pad.dts"])).toEqual(["mount0"]);
    expect(mounts["shapes/sub/pad.dts"].mount31).toEqual(
      mounts["shapes/pad.dts"].mount0,
    );
    expect(mounts["shapes/tool.dts"].mountpoint).toEqual(
      mounts["shapes/pad.dts"].mount0,
    );
    const rebuilt = (await buildManifest({ baseDir })).manifest;
    expect(rebuilt.resources[previousPath]).toBeUndefined();
    expect(await readFile(manifestFile, "utf8")).toBe(JSON.stringify(rebuilt));
    expect(rebuilt).not.toHaveProperty("mounts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("indexes modern meshes and textures with normal archive precedence", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "modern-manifest-"));
  try {
    const override = "@vl2/mappacks/zOverride.vl2/shapes/@Tree.dts/tree.GLB";
    for (const file of [
      "Shapes/@Tree.DTS/Tree.GLB",
      "@vl2/native.vl2/shapes/@tree.dts/tree.glb",
      "@vl2/native.vl2/textures/@Ground.png/Ground.normal.KTX2",
      "@vl2/native.vl2/shapes/tree.glb",
      override,
      "Modern/Models/Tree.GLB",
      "@vl2/legacy.vl2/modern/models/tree.glb",
    ]) {
      const target = path.join(baseDir, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "");
    }
    const { manifest } = await buildManifest({ baseDir });
    const model = manifest.resources["shapes/@tree.dts/tree.glb"];
    expect(model).toEqual([
      "Shapes/@Tree.DTS/Tree.GLB",
      [""],
      ["native.vl2", "shapes/@tree.dts/tree.glb"],
      ["mappacks/zOverride.vl2", "shapes/@Tree.dts/tree.GLB"],
    ]);
    expect(resolveResourcePath(baseDir, model)).toBe(
      path.join(baseDir, override),
    );
    expect(
      manifest.resources["textures/@ground.png/ground.normal.ktx2"],
    ).toEqual(["textures/@Ground.png/Ground.normal.KTX2", ["native.vl2"]]);
    expect(manifest.resources["modern/models/tree.glb"]).toBeUndefined();
    expect(manifest.resources["shapes/tree.glb"]).toBeUndefined();
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it("indexes native companions and textures in loose files and archives", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "companion-manifest-"));
  try {
    const stockFit = "interiors/@Base.DIF/light.fit.json";
    const alternateFit = "Interiors/@base.dif/Light.FIT.JSON";
    const treeMesh = "shapes/@Tree.DTS/mesh.GLB";
    const treeProfile = "shapes/@Tree.DTS/Tree.render.json";
    const alternateProfile = "Shapes/@tree.dts/tree.render.json";
    const interiorMesh = "interiors/@Base.DIF/mesh.glb";
    const ground = "materials/weather/Ground.WebP";
    const mask = "effects/clouds/Mask.KTX";
    for (const file of [
      "@vl2/native.vl2/interiors/Base.DIF",
      `@vl2/native.vl2/${stockFit}`,
      `@vl2/maps/zAlternate.vl2/${alternateFit}`,
      `@vl2/native.vl2/${treeMesh}`,
      `@vl2/native.vl2/${treeProfile}`,
      `@vl2/maps/zAlternate.vl2/${alternateProfile}`,
      "@vl2/native.vl2/shapes/@Tree.DTS/unrelated.json",
      "@vl2/native.vl2/shapes/Unrelated.render.json",
      `@vl2/native.vl2/${interiorMesh}`,
      "@vl2/native.vl2/shapes/@Tree.PNG/mesh.glb",
      `@vl2/native.vl2/${ground}`,
      `@vl2/maps/zAlternate.vl2/${mask}`,
      ground,
    ]) {
      const target = path.join(baseDir, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "");
    }
    const { resources } = (await buildManifest({ baseDir })).manifest;
    expect(resources[stockFit.toLowerCase()]).toBeUndefined();
    expect(resources[treeMesh.toLowerCase()]).toEqual([
      treeMesh,
      ["native.vl2"],
    ]);
    expect(resources[treeProfile.toLowerCase()]).toEqual([
      treeProfile,
      ["native.vl2"],
      ["maps/zAlternate.vl2", alternateProfile],
    ]);
    expect(resources["shapes/@tree.dts/unrelated.json"]).toBeUndefined();
    expect(resources["shapes/unrelated.render.json"]).toBeUndefined();
    expect(resources[interiorMesh.toLowerCase()]).toEqual([
      interiorMesh,
      ["native.vl2"],
    ]);
    expect(resources[ground.toLowerCase()]).toEqual([
      ground,
      [""],
      ["native.vl2"],
    ]);
    expect(resources[mask.toLowerCase()]).toEqual([
      mask,
      ["maps/zAlternate.vl2"],
    ]);
    expect(resources["shapes/@tree.png/mesh.glb"]).toBeUndefined();
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it("lists generated formats only on their original sources", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "variant-manifest-"));
  try {
    for (const file of [
      "audio/Rotor.WAV",
      "audio/Rotor.m4a",
      "@vl2/a.vl2/audio/ROTOR.wav",
      "@vl2/a.vl2/audio/ROTOR.m4a",
      "@vl2/z.vl2/audio/rotor.wav",
      "textures/Wood.png",
      "textures/Wood.png.ktx2",
      "@vl2/a.vl2/textures/wood.PNG",
      "@vl2/a.vl2/textures/wood.PNG.webp",
      "@vl2/z.vl2/textures/wood.png",
      "@vl2/z.vl2/textures/wood.webp",
    ]) {
      const dest = path.join(baseDir, file);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, "");
    }
    const { resources } = (await buildManifest({ baseDir })).manifest;
    expect(resources).toEqual({
      "audio/rotor.wav": [
        "audio/Rotor.WAV",
        ["", null, ["m4a"]],
        ["a.vl2", "audio/ROTOR.wav", ["m4a"]],
        ["z.vl2", "audio/rotor.wav"],
      ],
      "textures/wood.png": [
        "textures/Wood.png",
        ["", null, ["ktx2"]],
        ["a.vl2", "textures/wood.PNG", ["webp"]],
        ["z.vl2", "textures/wood.png"],
      ],
      "textures/wood.webp": ["textures/wood.webp", ["z.vl2"]],
    });
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it("leaves out a retired variant only in its physical archive", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "retiring-variant-"));
  const oldVariant = "@vl2/mappacks/a.vl2/Textures/Coast.PNG.ktx2";
  try {
    for (const name of [
      "Textures/Coast.PNG",
      "Textures/Coast.PNG.ktx2",
      "@vl2/mappacks/a.vl2/Textures/Coast.PNG",
      oldVariant,
      "@vl2/mappacks/a.vl2/Textures/Coast.PNG.webp",
      "@vl2/z.vl2/textures/coast.png",
      "@vl2/z.vl2/textures/coast.png.ktx2",
    ]) {
      const file = path.join(baseDir, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "");
    }

    const { resources } = (
      await buildManifest({ baseDir, excludePaths: [oldVariant] })
    ).manifest;
    expect(resources["textures/coast.png"]).toEqual([
      "Textures/Coast.PNG",
      ["", null, ["ktx2"]],
      ["mappacks/a.vl2", null, ["webp"]],
      ["z.vl2", "textures/coast.png", ["ktx2"]],
    ]);
    expect(resources["textures/coast.png.ktx2"]).toBeUndefined();
    expect(resources["textures/coast.png.webp"]).toBeUndefined();
    expect(await readFile(path.join(baseDir, oldVariant), "utf8")).toBe("");
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it("keeps standalone and irregular variants in the resource index", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "irregular-variant-"));
  try {
    for (const file of [
      "audio/Alarm.wav",
      "audio/Alarm.m4a",
      "@vl2/no-original.vl2/audio/Alarm.m4a",
      "audio/Standalone.m4a",
      "textures/Soil.PNG",
      "textures/Soil.PNG.KTX2",
      "textures/Normal.ktx2",
      "textures/Unpaired.png.ktx2",
    ]) {
      const dest = path.join(baseDir, file);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, "");
    }
    const { resources } = (await buildManifest({ baseDir })).manifest;
    expect(resources).toEqual({
      "audio/alarm.m4a": ["audio/Alarm.m4a", [""], ["no-original.vl2"]],
      "audio/alarm.wav": ["audio/Alarm.wav", [""]],
      "audio/standalone.m4a": ["audio/Standalone.m4a", [""]],
      "textures/normal.ktx2": ["textures/Normal.ktx2", [""]],
      "textures/soil.png": ["textures/Soil.PNG", [""]],
      "textures/soil.png.ktx2": ["textures/Soil.PNG.KTX2", [""]],
      "textures/unpaired.png.ktx2": ["textures/Unpaired.png.ktx2", [""]],
    });
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it("keeps fixture roles on the declaring archive and reads native material color overrides", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "paint-manifest-"));
  const paint = "textures/@Renamed.png/Renamed.render.json";
  const files = {
    ["@vl2/a.vl2/" + paint]: JSON.stringify({
      version: 1,
      exteriorFixture: true,
    }),
    ["@vl2/z.vl2/" + paint]: JSON.stringify({ version: 1 }),
    "scripts/customPropMap.cs":
      'addMaterialMapping("terrain/Renamed", "color: 1 0 0 1 0");',
    "scripts/autoexec/customPropMap.cs":
      'addMaterialMapping("terrain/RENAMED", "color: 0 1 0 0.8 0");',
  };
  try {
    for (const [name, content] of Object.entries(files)) {
      const dest = path.join(baseDir, name);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, content);
    }
    const { manifest } = await buildManifest({ baseDir });
    expect(manifest.resources[paint.toLowerCase()]).toEqual([
      paint,
      ["a.vl2", null, { exteriorFixture: true }],
      ["z.vl2"],
    ]);
    expect(manifest.materialColors?.["terrain/renamed"]).toEqual([
      0, 1, 0, 0.8, 0,
    ]);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});
