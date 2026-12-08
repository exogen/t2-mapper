import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { basename, extname, join, posix } from "node:path";
import type { AssetProcess } from "./assetProcess";

const rasterExtensions = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".bmp",
  ".gif",
  ".webp",
]);
const ignoredDirectories = new Set(["fonts", "lighting", "prefs", "__macosx"]);
const dataMap =
  /[.-](?:normal|orm|roughness|metallic|occlusion|height|displacement|relief)$/i;
const pngSignature = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export const variantExtensions = ["ktx2", "webp"] as const;
export type VariantExtension = (typeof variantExtensions)[number];

// Bump this when changing the selection policy or how candidates are encoded.
const encodingRecipeVersion = 3;
const maxChannelError = 4;
const etc1sRecipes = [
  [
    "ETC1S 192, effort 1",
    ["--encode", "basis-lz", "--qlevel", "192", "--clevel", "1"],
  ],
  [
    "ETC1S 255, effort 6",
    ["--encode", "basis-lz", "--qlevel", "255", "--clevel", "6"],
  ],
  [
    "ETC1S 192, effort 6",
    ["--encode", "basis-lz", "--qlevel", "192", "--clevel", "6"],
  ],
] as const;
const uastcRecipes = ["0.25", "1"].map(
  (rdo) =>
    [
      `UASTC 3, RDO ${rdo}, Zstd 19`,
      [
        "--encode",
        "uastc",
        "--uastc-quality",
        "3",
        "--uastc-rdo",
        "--uastc-rdo-l",
        rdo,
        "--uastc-rdo-m",
        "--zstd",
        "19",
      ],
    ] as const,
);

export interface TextureCandidate {
  file: string;
  extension: VariantExtension | "";
  recipe: string;
  gpuBytes: number;
  fileBytes: number;
}

interface EncodingOptions {
  nativeImage?: boolean;
  legacyEtc1s?: "firstTwo" | "all";
}

export async function sourceTextures(
  root: string,
  processes: AssetProcess,
): Promise<string[]> {
  const files: string[] = [];
  const directories = [""];
  for (const directory of directories) {
    processes.check();
    for (const entry of await readdir(join(root, directory), {
      withFileTypes: true,
    })) {
      if (entry.name.startsWith("._")) continue;
      const path = posix.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name.toLowerCase()))
          directories.push(path);
      } else if (
        !entry.isSymbolicLink() ||
        !(await stat(join(root, path)).then(
          (target) => target.isDirectory(),
          () => false,
        ))
      ) {
        files.push(path);
      }
    }
  }

  const existingKtx2 = new Set(
    files
      .filter((path) => extname(path).toLowerCase() === ".ktx2")
      .map((path) => path.toLowerCase()),
  );
  return files.sort().filter((path) => {
    const suffix = posix.extname(path);
    const extension = suffix.toLowerCase();
    if (!rasterExtensions.has(extension)) return false;

    const stem = path.slice(0, -suffix.length);
    if (
      extension === ".webp" &&
      rasterExtensions.has(posix.extname(stem).toLowerCase())
    )
      return false;
    const folder = posix.basename(posix.dirname(path));
    if (
      folder.startsWith("@") &&
      folder.includes(".") &&
      path.toLowerCase().endsWith(".tips.png")
    )
      return false;

    // Hand-authored KTX2 can serve the art with its own encoding and mip filtering.
    return !existingKtx2.has(`${stem.toLowerCase()}.ktx2`);
  });
}

export function nativeImageTexture(path: string): boolean {
  let parts = path.toLowerCase().split("/");
  if (parts[0] === "@vl2") {
    // Archive names can follow one or more pack directories.
    const archive = parts.findIndex((part) => part.endsWith(".vl2"));
    parts = archive < 0 ? [] : parts.slice(archive + 1);
  }
  return (
    parts[0] === "textures" &&
    (parts[1] === "gui" ||
      (parts[1] === "commander" && parts[2] === "miniicons"))
  );
}

type FingerprintValue = number | string | readonly FingerprintValue[];

// Match the fingerprint written by the Python build so existing receipts remain valid.
function fingerprintJson(value: FingerprintValue): string {
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    return JSON.stringify(value).replace(
      /[\u007f-\uffff]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  return `[${value.map(fingerprintJson).join(", ")}]`;
}

export async function encodingRecipe(processes: AssetProcess): Promise<string> {
  const versions = [
    await processes.run("magick", ["-version"]),
    await processes.run("ktx", ["--version"]),
    await processes.run("cwebp", ["-version"]),
  ];
  const fingerprint = fingerprintJson([
    maxChannelError,
    [...etc1sRecipes, ...uastcRecipes].map(([, flags]) => flags),
    ...versions.map((version) =>
      version.toString("utf8").replace(/\r\n?/g, "\n"),
    ),
  ]);
  return `v${encodingRecipeVersion}:${createHash("sha256").update(fingerprint).digest("hex")}`;
}

async function* pngChunks(
  source: string,
  processes: AssetProcess,
): AsyncGenerator<string> {
  if (extname(source).toLowerCase() !== ".png") return;
  const file = await open(source, "r");
  try {
    const header = Buffer.alloc(8);
    if (
      (await file.read(header, 0, 8, 0)).bytesRead !== 8 ||
      !header.equals(pngSignature)
    )
      return;
    let position = 8;
    while ((await file.read(header, 0, 8, position)).bytesRead === 8) {
      processes.check();
      const chunk = header.toString("latin1", 4);
      yield chunk;
      if (chunk === "IEND") return;
      position += 8 + header.readUInt32BE(0) + 4;
    }
  } finally {
    await file.close();
  }
}

function gpuMipBytes(width: number, height: number, blockBytes = 0): number {
  let total = 0;
  while (true) {
    total += blockBytes
      ? Math.ceil(width / 4) * Math.ceil(height / 4) * blockBytes
      : width * height * 4;
    if (width === 1 && height === 1) return total;
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
  }
}

function withinErrorLimit(
  reference: Buffer,
  decoded: Buffer,
  processes: AssetProcess,
): boolean {
  if (decoded.length !== reference.length) {
    throw new Error(
      "Decoded candidate has a different pixel count from its source",
    );
  }
  // Separate channel budgets keep opaque alpha from hiding a color shift
  // and color from hiding damage to the alpha mask.
  const limit = maxChannelError * Math.floor(reference.length / 4);
  for (let channel = 0; channel < 4; channel++) {
    processes.check();
    let error = 0;
    for (let offset = channel; offset < reference.length; offset += 4) {
      error += Math.abs(reference[offset] - decoded[offset]);
    }
    if (error > limit) return false;
  }
  return true;
}

function costsLess(
  candidate: TextureCandidate,
  best: TextureCandidate,
): boolean {
  return (
    candidate.gpuBytes < best.gpuBytes ||
    (candidate.gpuBytes === best.gpuBytes &&
      candidate.fileBytes < best.fileBytes)
  );
}

export async function chooseEncoding(
  source: string,
  work: string,
  sourceBytes: number,
  processes: AssetProcess,
  { nativeImage = false, legacyEtc1s }: EncodingOptions = {},
): Promise<{ winner: TextureCandidate | null; rgbaBytes: number }> {
  const chunks = new Set<string>();
  for await (const chunk of pngChunks(source, processes)) {
    if (chunk === "acTL") return { winner: null, rgbaBytes: 0 };
    if (!nativeImage && chunk === "IDAT") break;
    chunks.add(chunk);
  }

  const suffix = extname(source);
  const linear = dataMap.test(basename(source, suffix));
  const raster = join(work, "image.png");
  const metadata = (
    await processes.run("magick", [
      "-limit",
      "thread",
      "1",
      source,
      "-format",
      "%w %h %[opaque]\n",
      "-write",
      "info:",
      ...(linear ? [] : ["-colorspace", "sRGB"]),
      "-strip",
      "-depth",
      "8",
      `PNG32:${raster}`,
    ])
  )
    .toString("utf8")
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "");
  const frames = metadata ? metadata.split("\n") : [];
  if (frames.length !== 1) {
    // More than one frame needs the browser's native animated image.
    return { winner: null, rgbaBytes: 0 };
  }
  const [widthText, heightText, opacity] = frames[0].trim().split(/\s+/);
  const width = Number(widthText);
  const height = Number(heightText);
  if (
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    !Number.isSafeInteger(height) ||
    height <= 0 ||
    !opacity
  ) {
    throw new Error(`Invalid ImageMagick texture metadata: ${metadata}`);
  }
  const opaque = opacity.toLowerCase() === "true";
  const rgbaBytes = gpuMipBytes(width, height);
  let best: TextureCandidate = {
    file: source,
    extension: "",
    recipe: "original",
    gpuBytes: rgbaBytes,
    fileBytes: sourceBytes,
  };

  if (nativeImage) {
    // The browser honors the source color profile and orientation for native
    // images. Only untagged or explicitly sRGB PNG can use untagged WebP.
    const srgb =
      chunks.has("IEND") &&
      !["iCCP", "cICP", "eXIf"].some((chunk) => chunks.has(chunk)) &&
      (chunks.has("sRGB") ||
        !["gAMA", "cHRM"].some((chunk) => chunks.has(chunk)));
    if (!srgb) return { winner: best, rgbaBytes };
  }

  const reference = await processes.run("magick", [
    raster,
    "-depth",
    "8",
    "rgba:-",
  ]);
  const transfer = linear ? "linear" : "srgb";
  const formatName = linear ? "R8G8B8A8_UNORM" : "R8G8B8A8_SRGB";
  const primaries = linear ? "none" : "bt709";
  // UASTC directly serves the ASTC and BC7 targets used for linear maps.
  const colorRecipes =
    legacyEtc1s === "firstTwo" ? etc1sRecipes.slice(0, 2) : etc1sRecipes;
  const recipes = nativeImage
    ? []
    : linear
      ? uastcRecipes
      : [...colorRecipes, ...uastcRecipes];
  for (const [index, [recipe, flags]] of recipes.entries()) {
    const texture = join(work, `${index}.ktx2`);
    await processes.run("ktx", [
      "create",
      "--testrun",
      "--threads",
      "1",
      "--format",
      formatName,
      "--assign-tf",
      transfer,
      "--assign-primaries",
      primaries,
      "--generate-mipmap",
      "--mipmap-filter",
      "box",
      "--mipmap-wrap",
      "wrap",
      ...flags,
      raster,
      texture,
    ]);
    const fileBytes = (await stat(texture)).size;
    if (fileBytes > sourceBytes) continue;
    const blockBytes = opaque && flags[1] === "basis-lz" ? 8 : 16;
    // Unaligned color textures expand to RGBA8 in the app.
    const gpuBytes =
      linear || (width % 4 === 0 && height % 4 === 0)
        ? gpuMipBytes(width, height, blockBytes)
        : rgbaBytes;
    const candidate: TextureCandidate = {
      file: texture,
      extension: "ktx2",
      recipe,
      gpuBytes,
      fileBytes,
    };
    if (costsLess(candidate, best)) {
      const decoded = await processes.run("ktx", [
        "extract",
        "--raw",
        "--transcode",
        "rgba8",
        texture,
        "-",
      ]);
      if (withinErrorLimit(reference, decoded, processes)) best = candidate;
    }
  }

  if (suffix.toLowerCase() !== ".webp" && Math.max(width, height) <= 16383) {
    const webp = join(work, "image.webp");
    await processes.run("cwebp", [
      "-quiet",
      "-lossless",
      "-exact",
      "-m",
      "6",
      raster,
      "-o",
      webp,
    ]);
    const candidate: TextureCandidate = {
      file: webp,
      extension: "webp",
      recipe: "lossless WebP",
      gpuBytes: rgbaBytes,
      fileBytes: (await stat(webp)).size,
    };
    if (costsLess(candidate, best)) {
      const decoded = await processes.run("magick", [
        webp,
        "-depth",
        "8",
        "rgba:-",
      ]);
      if (decoded.equals(reference)) best = candidate;
    }
  }

  if (best.extension === "ktx2")
    await processes.run("ktx", ["validate", best.file], {
      includeStdoutOnFailure: true,
    });
  return { winner: best, rgbaBytes };
}
