import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { parseArgs } from "node:util";
import { realPathForOutput } from "./lib/assetPaths";
import { runAssetScript, type AssetProcess } from "./lib/assetProcess";

const mapKinds = ["normal", "roughness", "orm"];

async function statIfExists(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function discoverCompanions(root: string, runner: AssetProcess) {
  if (!(await statIfExists(root))?.isDirectory()) {
    throw new Error(`Missing asset root: ${root}`);
  }
  const sources: string[] = [];
  async function visit(directory: string) {
    runner.check();
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (
        entry.name.startsWith("@") &&
        (await statIfExists(path))?.isDirectory()
      ) {
        const original = entry.name.slice(1);
        if ((await statIfExists(join(directory, original)))?.isFile()) {
          const stem = basename(original, extname(original)).toLowerCase();
          const maps = new Set(mapKinds.map((kind) => `${stem}.${kind}`));
          for (const name of (await readdir(path)).sort()) {
            const extension = extname(name);
            const source = join(path, name);
            if (
              [".webp", ".png"].includes(extension.toLowerCase()) &&
              maps.has(basename(name, extension).toLowerCase()) &&
              (await statIfExists(source))?.isFile()
            ) {
              sources.push(source);
            }
          }
        }
      }
      if (entry.isDirectory()) await visit(path);
    }
  }
  await visit(await realpath(root));
  return sources;
}

async function encode(
  source: string,
  raster: string,
  texture: string,
  runner: AssetProcess,
) {
  // Preserve all four data channels through decoding and mip generation.
  await runner.run("magick", [
    source,
    "-strip",
    "-depth",
    "8",
    `PNG32:${raster}`,
  ]);
  await runner.run("ktx", [
    "create",
    "--format",
    "R8G8B8A8_UNORM",
    "--assign-tf",
    "linear",
    "--assign-primaries",
    "none",
    "--generate-mipmap",
    "--mipmap-filter",
    "box",
    "--mipmap-wrap",
    "wrap",
    "--encode",
    "uastc",
    "--uastc-quality",
    "3",
    "--zstd",
    "5",
    "--threads",
    "1",
    raster,
    texture,
  ]);
  await runner.run("ktx", ["validate", "--gltf-basisu", texture], {
    includeStdoutOnFailure: true,
  });
}

await runAssetScript(async (runner) => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      companions: { type: "string" },
      "output-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: node --import tsx scripts/encode-linear-ktx2.ts [--output-dir DIR] [--companions ASSET_ROOT] [SOURCES...]\n\n" +
        "Encode authored linear PNG and WebP data maps with ImageMagick and Khronos KTX-Software.\n" +
        "--output-dir  Write to this directory instead of beside each source.\n" +
        "--companions  Discover normal, ORM and roughness source maps in @asset folders.",
    );
    return;
  }

  const sources = [
    ...positionals,
    ...(values.companions
      ? await discoverCompanions(values.companions, runner)
      : []),
  ];
  if (!sources.length) throw new Error("No source maps found");

  const sourcePaths = new Set<string>();
  const sourceInputs = [];
  for (const input of sources) {
    runner.check();
    if (!(await statIfExists(input))?.isFile()) {
      throw new Error(`Source art not found: ${input}`);
    }
    const source = await realpath(input);
    sourceInputs.push({ input, source });
    sourcePaths.add(source);
  }
  const outputDir =
    values["output-dir"] && (await realPathForOutput(values["output-dir"]));
  const destinations = new Set<string>();
  const jobs = [];
  for (const { input, source } of sourceInputs) {
    runner.check();
    const filename = `${basename(input, extname(input))}.ktx2`;
    const output = join(
      outputDir ?? (await realpath(dirname(input))),
      filename,
    );
    const destination = await realPathForOutput(output);
    if (sourcePaths.has(destination)) {
      throw new Error(`Output would replace source art: ${output}`);
    }
    if (destinations.has(destination)) {
      throw new Error(`Multiple inputs resolve to the same output: ${output}`);
    }
    const existing = await statIfExists(destination);
    if (existing && !existing.isFile()) {
      throw new Error(`Output is not a file: ${output}`);
    }
    destinations.add(destination);
    jobs.push({ source, output: destination });
  }

  const stage = await mkdtemp(join(tmpdir(), "linear-ktx2-"));
  try {
    const raster = join(stage, "linear.png");
    const staged = [];
    for (const [index, { source, output }] of jobs.entries()) {
      const texture = join(stage, `${index}.ktx2`);
      await encode(source, raster, texture, runner);
      staged.push({ texture, output });
    }

    // Leave served assets alone until every texture has been validated.
    for (const { texture, output } of staged) {
      runner.check();
      const existing = await statIfExists(output);
      if (existing?.isFile() && existing.size === (await stat(texture)).size) {
        const [encoded, published] = await Promise.all([
          readFile(texture),
          readFile(output),
        ]);
        if (encoded.equals(published)) {
          console.log(`Verified ${output}`);
          continue;
        }
      }
      const parent = dirname(output);
      await mkdir(parent, { recursive: true });
      // A sibling staging file keeps replacement atomic across disks.
      const publish = await mkdtemp(join(parent, "._ktx2-"));
      try {
        const pending = join(publish, basename(output));
        await copyFile(texture, pending);
        runner.check();
        await rename(pending, output);
      } finally {
        await rm(publish, { recursive: true, force: true });
      }
      console.log(`Encoded ${output}`);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});
