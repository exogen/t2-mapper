import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { realPathForOutput } from "./assetPaths";
import {
  variantExtensions,
  type VariantExtension,
} from "./rasterTextureEncoding";

type VariantDigests = Partial<Record<VariantExtension, string>>;

export type TextureReceipt = {
  source?: string;
  outputs?: VariantDigests;
  output?: string;
  recipe?: string;
  variant?: VariantExtension | "";
  preset?: string;
  sourceGpuBytes?: number;
  gpuBytes?: number;
};

type ReceiptState = Record<string, TextureReceipt>;

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

async function readIfPresent(file: string) {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

async function unlinkIfPresent(file: string) {
  try {
    await fs.unlink(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function fileFingerprint(file: string) {
  const digest = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    digest.update(chunk);
    size += chunk.length;
  }
  return { digest: digest.digest("hex"), size };
}

export async function fileDigest(file: string) {
  return (await fileFingerprint(file)).digest;
}

/** Returns undefined for an absent alternate and false for a non-regular file. */
export async function regularOutput(file: string) {
  try {
    return (await fs.lstat(file)).isFile();
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export async function existingDigest(file: string) {
  if (await regularOutput(file)) {
    try {
      return await fileDigest(file);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
}

export function ownedOutputs(receipt: TextureReceipt): VariantDigests {
  if (isRecord(receipt.outputs)) {
    const outputs: VariantDigests = {};
    for (const variant of variantExtensions) {
      const digest = receipt.outputs[variant];
      if (typeof digest === "string") outputs[variant] = digest;
    }
    return outputs;
  }
  return typeof receipt.output === "string" ? { ktx2: receipt.output } : {};
}

export async function retireGenerated(file: string, expected: string) {
  const regular = await regularOutput(file);
  if (regular === undefined) return "absent";
  if (regular && expected && (await existingDigest(file)) === expected) {
    await unlinkIfPresent(file);
    return "removed";
  }
  return "preserved";
}

function asciiJson(value: unknown, sort = false) {
  function sortKeys(_key: string, value: unknown) {
    return isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value;
  }
  const json = sort ? JSON.stringify(value, sortKeys) : JSON.stringify(value);
  return json.replace(
    /[\u007f-\uffff]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function withinDirectory(directory: string, file: string) {
  const relative = path.relative(directory, file);
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}

export async function openTextureReceipts(
  cache: string,
  root: string,
  outputRoot: string,
  cancellation?: { check(): void },
) {
  // Preserve the original Python key and journal name, including the space
  // after the comma and JSON's ASCII escaping. Existing receipts still apply.
  const scope = `[${asciiJson(root)}, ${asciiJson(outputRoot)}]`;
  const scopeId = createHash("sha256").update(scope).digest("hex").slice(0, 16);
  const { dir, name } = path.parse(cache);
  const journal = path.join(dir, `${name}.${scopeId}.journal`);
  const raw = await readIfPresent(cache);
  const data: unknown = raw ? JSON.parse(raw.toString()) : {};
  if (!isRecord(data)) throw new Error(`Invalid texture cache: ${cache}`);
  const cacheData = data;
  const scoped = cacheData[scope];
  const previous: ReceiptState = isRecord(scoped)
    ? Object.fromEntries(
        Object.entries(scoped).filter(
          (entry): entry is [string, TextureReceipt] => isRecord(entry[1]),
        ),
      )
    : {};

  async function variantPaths(
    name: string,
  ): Promise<Record<VariantExtension, string>> {
    const ktx2 = path.resolve(outputRoot, `${name}.ktx2`);
    if (
      !withinDirectory(outputRoot, ktx2) ||
      !withinDirectory(outputRoot, await realPathForOutput(path.dirname(ktx2)))
    ) {
      throw new Error(`Output directory leaves the asset tree: ${name}`);
    }
    return { ktx2, webp: path.resolve(outputRoot, `${name}.webp`) };
  }

  const publications = await readIfPresent(journal);
  if (publications) {
    const completeBytes = publications.lastIndexOf(0x0a) + 1;
    if (completeBytes !== publications.length) {
      // The interrupted writer could not have published the corresponding file.
      await fs.truncate(journal, completeBytes);
    }
    for (const line of publications
      .subarray(0, completeBytes)
      .toString()
      .split("\n")
      .slice(0, -1)) {
      cancellation?.check();
      const [name, receipt] = JSON.parse(line) as [string, TextureReceipt];
      const variant = receipt.variant;
      if (variant) {
        const digest = ownedOutputs(receipt)[variant];
        // If the cache already acknowledged these bytes, preserve its later
        // selection and ownership. A failed batch can leave old plans behind
        // even after a newer decision to serve the original has been saved.
        const acknowledged = ownedOutputs(previous[name] ?? {})[variant];
        if (
          digest &&
          digest !== acknowledged &&
          (await existingDigest((await variantPaths(name))[variant])) === digest
        ) {
          previous[name] = receipt;
        }
      }
    }
  }

  let pendingPublication = Promise.resolve();
  function recordPublication(name: string, receipt: TextureReceipt) {
    const entry = `${JSON.stringify([name, receipt])}\n`;
    const write = pendingPublication.then(() =>
      fs.appendFile(journal, entry, { flush: true }),
    );
    // A failed append can leave a torn tail. Do not append another line to it.
    pendingPublication = write;
    void write.catch(() => {});
    return write;
  }

  async function save(state: ReceiptState) {
    cacheData[scope] = state;
    const updated = `${asciiJson(cacheData, true)}\n`;
    if ((await readIfPresent(cache))?.toString() === updated) return;
    const temporary = await fs.mkdtemp(path.join(dir || ".", "texture-cache-"));
    try {
      const staged = path.join(temporary, path.basename(cache));
      await fs.writeFile(staged, updated, { flush: true });
      await fs.rename(staged, cache);
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }

  return {
    previous,
    variantPaths,
    recordPublication,
    save,
    clearJournal: () => unlinkIfPresent(journal),
  };
}
