import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { withTextureCacheLock } from "./lib/assetBuildLock";
import { realPathForOutput } from "./lib/assetPaths";
import { runAssetScript, type AssetProcess } from "./lib/assetProcess";
import {
  chooseEncoding,
  encodingRecipe,
  nativeImageTexture,
  sourceTextures,
  variantExtensions,
  type VariantExtension,
} from "./lib/rasterTextureEncoding";
import {
  existingDigest,
  fileDigest,
  fileFingerprint,
  openTextureReceipts,
  ownedOutputs,
  regularOutput,
  retireGenerated,
  type TextureReceipt,
} from "./lib/textureReceipts";

type VariantPaths = Record<VariantExtension, string>;
type BuildOptions = {
  cache: string;
  root: string;
  outputRoot: string;
  manifestOutput?: string;
  node: string;
  rebuild: boolean;
  jobs: number;
};

async function bake(
  source: string,
  outputs: VariantPaths,
  recipe: string,
  record: TextureReceipt,
  commands: AssetProcess,
  recordPublication: (receipt: TextureReceipt) => Promise<void>,
  nativeImage: boolean,
  rebuild: boolean,
) {
  commands.check();
  const sourceInfo = await stat(source);
  if (!sourceInfo.isFile()) throw new Error("Source is not a regular file");
  const { digest, size: sourceSize } = await fileFingerprint(source);
  const owned = ownedOutputs(record);
  const present: ReturnType<typeof ownedOutputs> = {};
  for (const kind of variantExtensions) {
    if ((await regularOutput(outputs[kind])) === false)
      return { status: "preserved" };
    const current = await existingDigest(outputs[kind]);
    if (current) present[kind] = current;
  }
  if (rebuild) {
    Object.assign(owned, present);
  } else if (
    record.recipe === recipe &&
    record.source === digest &&
    variantExtensions.every((kind) => present[kind] === owned[kind])
  ) {
    const selectedSize = record.variant
      ? (await stat(outputs[record.variant])).size
      : sourceSize;
    if (selectedSize <= sourceSize) {
      return { status: "cached", sourceSize, selectedSize };
    }
  }

  commands.check();
  const parent = dirname(outputs.ktx2);
  await mkdir(parent, { recursive: true });
  const work = await mkdtemp(join(parent, "._texture-"));
  try {
    const { winner, rgbaBytes } = await chooseEncoding(
      source,
      work,
      sourceSize,
      commands,
      {
        nativeImage,
      },
    );
    const variant = winner?.extension || "";
    const encoded =
      variant && winner ? await fileDigest(winner.file) : undefined;
    const unknown = new Map<VariantExtension, string>();
    for (const kind of variantExtensions) {
      if ((await regularOutput(outputs[kind])) === false)
        return { status: "preserved" };
      const current = await existingDigest(outputs[kind]);
      if (
        current &&
        current !== owned[kind] &&
        (kind !== variant || current !== encoded)
      ) {
        unknown.set(kind, current);
      }
    }
    // Before publication receipts, a previous winner could survive a failed
    // build. Claim it only if the same source reproduces its exact bytes.
    if (unknown.size && record.source === digest) {
      const legacyRecipes = nativeImage
        ? (["firstTwo", "all"] as const)
        : (["firstTwo"] as const);
      for (const legacyEtc1s of legacyRecipes) {
        const legacy = join(work, `legacy-${legacyEtc1s}`);
        await mkdir(legacy);
        const { winner: oldWinner } = await chooseEncoding(
          source,
          legacy,
          sourceSize,
          commands,
          {
            legacyEtc1s,
          },
        );
        if (!oldWinner?.extension) continue;
        const kind = oldWinner.extension;
        const expected = unknown.get(kind);
        if (expected && (await fileDigest(oldWinner.file)) === expected) {
          owned[kind] = expected;
          unknown.delete(kind);
          break;
        }
      }
    }
    if (unknown.size) return { status: "preserved" };
    if (digest !== (await fileDigest(source)))
      throw new Error("Source changed during encoding");

    const preset = winner?.recipe ?? "animated";
    const receipt: TextureReceipt = {
      source: digest,
      outputs: owned,
      recipe,
      variant,
      preset,
      ...(winner && { sourceGpuBytes: rgbaBytes, gpuBytes: winner.gpuBytes }),
    };
    commands.check();
    if (variant && winner && encoded) {
      const output = outputs[variant];
      receipt.outputs = { ...owned, [variant]: encoded };
      // Record the expected bytes before exposing them to the manifest scan.
      await recordPublication(receipt);
      commands.check();
      if ((await regularOutput(output)) === false)
        return { status: "preserved" };
      const current = await existingDigest(output);
      commands.check();
      if (!current) {
        try {
          await link(winner.file, output);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if ((await existingDigest(output)) !== encoded)
            return { status: "preserved" };
        }
      } else if (current !== encoded) {
        if (current !== owned[variant]) return { status: "preserved" };
        await rename(winner.file, output);
      }
    }
    return {
      status: variant || preset,
      sourceSize,
      selectedSize: winner?.fileBytes ?? sourceSize,
      receipt,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function style(text: string, color: number) {
  return process.stdout.isTTY &&
    !process.env.NO_COLOR &&
    process.env.TERM !== "dumb"
    ? `\x1b[${color}m${text}\x1b[0m`
    : text;
}

function decimal(value: number) {
  return value.toFixed(1).replace(/\.0$/, "");
}

function size(bytes: number) {
  if (bytes >= 1_000_000) return [decimal(bytes / 1_000_000), "MB"];
  if (bytes >= 1_000) return [decimal(bytes / 1_000), "kB"];
  return [String(bytes), "B"];
}

function sizeChange(before: number, after: number) {
  const [original, originalUnit] = size(before);
  const [selected, selectedUnit] = size(after);
  const originalSize =
    originalUnit === selectedUnit ? original : `${original} ${originalUnit}`;
  const change = `${originalSize}${style("→", 2)}${selected} ${selectedUnit}`;
  if (!before) return change;
  const percent = decimal((100 * after) / before);
  return `${change} (${style(`${percent}%`, percent === "100" ? 2 : after < before ? 32 : 31)})`;
}

function formatPreset(preset: string) {
  return /^(ETC1S|UASTC) /.test(preset)
    ? preset
        .split(", ")
        .map((part) => part.replace(" ", ":"))
        .join("/")
    : preset;
}

function displayPath(path: string) {
  return path.replace(/^@vl2\//, "");
}

function formatCount(number: number) {
  return number.toLocaleString("en-US");
}

async function publishManifest(
  args: BuildOptions,
  manifestOutput: string,
  exclusions: string[],
  commands: AssetProcess,
) {
  console.log("\nRefresh the asset manifest");
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const work = await mkdtemp(join(tmpdir(), "texture-index-"));
  try {
    const excluded = join(work, "exclude.json");
    await writeFile(excluded, JSON.stringify(exclusions));
    const output = await commands.run(
      args.node,
      [
        "--import",
        "tsx",
        join(repo, "scripts/generate-manifest.ts"),
        "--quiet",
        "-o",
        manifestOutput,
        "--exclude-paths",
        excluded,
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          BASE_DIR: args.root,
          TSX_TSCONFIG_PATH: join(repo, "tsconfig.node.json"),
        },
      },
    );
    if (output.length) process.stdout.write(output);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function build(args: BuildOptions, commands: AssetProcess) {
  const recipe = await encodingRecipe(commands);
  console.log(`Scanning ${args.root} for textures`);
  const textures = await sourceTextures(args.root, commands);
  const total = formatCount(textures.length);
  console.log(
    `${args.rebuild ? "Rebuilding" : "Checking"} ${total} source textures with ${args.jobs} workers`,
  );
  const receipts = await openTextureReceipts(
    args.cache,
    args.root,
    args.outputRoot,
    commands,
  );
  const state = { ...receipts.previous };
  const evaluated = new Set<string>();
  const counts = new Map<string, number>();
  const count = (status: string) =>
    counts.set(status, (counts.get(status) ?? 0) + 1);
  const separator = ` ${style("—", 2)} `;
  let completed = 0;
  let sourceBytes = 0;
  let selectedBytes = 0;
  const pending = textures.values();

  async function worker() {
    for (const name of pending) {
      if (commands.cancelled) return;
      let result: Awaited<ReturnType<typeof bake>>;
      let failure = "";
      try {
        result = await bake(
          join(args.root, name),
          await receipts.variantPaths(name),
          recipe,
          receipts.previous[name] ?? {},
          commands,
          (receipt) => receipts.recordPublication(name, receipt),
          nativeImageTexture(name),
          args.rebuild,
        );
      } catch (error) {
        if (commands.cancelled) return;
        result = { status: "failed" };
        failure = error instanceof Error ? error.message : String(error);
      }

      const { status, sourceSize = 0, selectedSize = 0 } = result;
      count(status);
      completed += 1;
      if (result.receipt) state[name] = result.receipt;
      const progress = `${style(`[${formatCount(completed)}/${total}]`, 2)} ${displayPath(name)}`;
      if (status === "failed") {
        console.log(
          `${progress}${separator}failed: ${failure.trim().replace(/\s*\r?\n\s*/g, " ")}`,
        );
      } else if (status === "preserved") {
        console.log(`${progress}${separator}kept existing alternate`);
      } else {
        evaluated.add(name);
        sourceBytes += sourceSize;
        selectedBytes += selectedSize;
        if (commands.cancelled) return;
        const record = state[name];
        const preset = formatPreset(record.preset ?? status);
        const choice = status === "cached" ? `${preset} (cached)` : preset;
        const gpu =
          record.sourceGpuBytes !== undefined && record.gpuBytes !== undefined
            ? `, GPU ${sizeChange(record.sourceGpuBytes, record.gpuBytes)}`
            : "";
        console.log(
          `${progress}${separator}${choice}${separator}${sizeChange(sourceSize, selectedSize)}${gpu}`,
        );
      }
    }
  }

  // Each worker takes its next source only after completing its current one.
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(args.jobs, textures.length) }, worker),
  );
  const failedWorker = workers.find((worker) => worker.status === "rejected");
  if (failedWorker) throw failedWorker.reason;
  await receipts.save(state);
  if (!commands.cancelled && !counts.get("failed"))
    await receipts.clearJournal();
  commands.check();

  if (args.manifestOutput && !counts.get("failed")) {
    const requested = new Set(textures);
    const orphaned = Object.keys(receipts.previous).filter(
      (name) => !requested.has(name),
    );
    const retirements = [];
    const exclusions = [];
    // Publish an index excluding owned, superseded files while the previous
    // manifest can still serve them. Retire the files only after that succeeds.
    for (const name of [...evaluated, ...orphaned].sort()) {
      commands.check();
      const selected = requested.has(name) ? state[name].variant : undefined;
      for (const [kind, expected] of Object.entries(
        ownedOutputs(state[name]),
      )) {
        if (kind === selected) continue;
        const extension = kind as VariantExtension;
        const output = (await receipts.variantPaths(name))[extension];
        if ((await existingDigest(output)) === expected) {
          exclusions.push(relative(args.root, output).split(sep).join("/"));
        }
        retirements.push({ name, extension, expected, output });
      }
    }
    await publishManifest(args, args.manifestOutput, exclusions, commands);
    for (const { name, extension, expected, output } of retirements) {
      if (commands.cancelled) break;
      let status;
      try {
        status = await retireGenerated(output, expected);
      } catch (error) {
        status = "failed";
        console.log(
          `Failed to retire ${displayPath(name)}.${extension}: ${error}`,
        );
      }
      if (status === "removed" || status === "absent") {
        const record = state[name];
        const remaining = ownedOutputs(record);
        delete remaining[extension];
        delete record.output;
        record.outputs = remaining;
      }
      if (status !== "absent") count(status);
    }
    for (const name of orphaned) {
      if (!Object.keys(ownedOutputs(state[name])).length) delete state[name];
    }
    await receipts.save(state);
  }

  commands.check();
  console.log(
    [...counts.keys()]
      .sort()
      .map((status) => `${formatCount(counts.get(status)!)} ${status}`)
      .join(", "),
  );
  console.log(`Total: ${sizeChange(sourceBytes, selectedBytes)}`);
  if (counts.get("failed")) process.exitCode = 1;
}

await runAssetScript(async (commands) => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "output-root": { type: "string" },
      "manifest-output": { type: "string" },
      rebuild: { type: "boolean", default: false },
      node: { type: "string", default: process.execPath },
      cache: { type: "string", default: ".cache/build-assets-textures.json" },
      jobs: {
        type: "string",
        default: String(Math.min(8, availableParallelism())),
      },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: node --import tsx scripts/encode-raster-ktx2.ts <asset-root> [options]\n\n" +
        "--output-root <dir>       Write variants under a separate directory.\n" +
        "--manifest-output <file> Refresh the manifest before retiring old variants.\n" +
        "--rebuild                Reevaluate existing generated variants.\n" +
        "--cache <file>           Store source and encoder fingerprints.\n" +
        "--jobs <count>           Limit concurrent encodes.\n" +
        "--node <path>            Node executable for the manifest step.",
    );
    return;
  }
  const jobs = Number(values.jobs);
  if (positionals.length !== 1 || !Number.isSafeInteger(jobs) || jobs < 1) {
    throw new Error("Supply an asset directory and a positive worker count.");
  }
  const root = await realpath(positionals[0]);
  if (!(await stat(root)).isDirectory())
    throw new Error(`Not an asset directory: ${root}`);
  const outputRoot = values["output-root"]
    ? await realPathForOutput(values["output-root"])
    : root;
  const manifestOutput = values["manifest-output"]
    ? await realPathForOutput(values["manifest-output"])
    : undefined;
  if (manifestOutput && outputRoot !== root) {
    throw new Error(
      "--manifest-output requires variants beside their sources.",
    );
  }
  const cache = await realPathForOutput(values.cache);
  console.log(`Acquiring texture build lock (${values.cache})`);
  await withTextureCacheLock(cache, commands, () =>
    build(
      {
        cache,
        root,
        outputRoot,
        manifestOutput,
        node: values.node,
        rebuild: values.rebuild,
        jobs,
      },
      commands,
    ),
  );
}, "Texture build");
