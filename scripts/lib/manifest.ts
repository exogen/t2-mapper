/**
 * Builds `src/manifest.json` from an extracted game asset directory: the
 * resource index with per-source casing and alternate encodings, and the
 * mission list. DTS mount transforms are written beside it in a separate
 * generated file.
 */
import fs from "node:fs/promises";
import path from "node:path";
import orderBy from "lodash.orderby";
import ignore from "ignore";
import {
  ASSET_BASE_DIR,
  parseResourceVariantPath,
  resourceVariantPath,
  sourceFilePath,
  winningSourcePath,
  type ResourceEntry,
  type InteriorPaint,
} from "@/src/resourcePaths";
import { parseRenderProfile } from "@/src/assets/renderProfileSchema";
import { parse } from "@/src/torqueScript/parser";
import { registerMaterialColor } from "@/src/torqueScript/materialMappings";
import { normalizePath } from "@/src/stringUtils";
import { renderingFormatIgnoreList } from "./assetIgnore";
import { buildMissionMountTable } from "./mounts";
import { walkDirectory } from "./fileUtils";
import { parseMissionScript } from "@/src/mission";

export interface MissionEntry {
  resourcePath: string;
  displayName: string | null;
  missionTypes: string[];
}

export interface Manifest {
  materialColors?: Record<string, number[]>;
  resources: Record<string, ResourceEntry>;
  missions: Record<string, MissionEntry>;
}

export interface ManifestBuildResult {
  manifest: Manifest;
}

/**
 * Most files we're not interested in would have already been ignored by the
 * `extract-assets` script - but some extra files still may have popped up
 * from the host system.
 */
const ignoreList = ignore().add(`
.DS_Store
._*
__MACOSX/
desktop.ini
*.glb
!**/@*.dts/**/*.glb
!**/@*.dif/**/*.glb
*.ogg
*.md
*.db
.gitattributes
.gitignore
`);

/**
 * The lowercased VL2 basename, which is all the engine's layering order
 * looks at: a path in a lexicographically-higher VL2 wins over the same
 * path outside a VL2 or in a lower one.
 */
export function archiveSortKey(archivePath: string): string {
  return path.basename(archivePath).toLowerCase();
}

/** The on-disk location of a resource's winning source. */
export function resolveResourcePath(
  baseDir: string,
  entry: ResourceEntry,
): string {
  return path.join(baseDir, winningSourcePath(entry));
}

/** Fold duplicates into their original sources only when every path can be recovered. */
function compactResourceVariants(
  fileSources: Map<string, ResourceEntry>,
): void {
  for (const [key, [firstVariantPath, ...variantSources]] of fileSources) {
    const alternate = parseResourceVariantPath(key);
    if (!alternate) continue;
    const original = fileSources.get(alternate.sourcePath);
    if (!original) continue;

    const [firstSourcePath, ...sources] = original;
    const matches = variantSources.map(([archive, variantPath]) =>
      sources.findIndex(
        ([source, sourcePath]) =>
          source === archive &&
          resourceVariantPath(
            sourcePath ?? firstSourcePath,
            alternate.variant,
          ) === (variantPath ?? firstVariantPath),
      ),
    );
    if (matches.some((index) => index < 0)) continue;

    for (const index of matches) {
      const [source, sourcePath, metadata] = sources[index];
      const formats = Array.isArray(metadata) ? metadata : [];
      if (formats.includes(alternate.variant)) continue;
      original[index + 1] = [
        source,
        sourcePath ?? null,
        [...formats, alternate.variant],
      ];
    }
    fileSources.delete(key);
  }
}

/**
 * Build the manifest for the given game asset directory. The assets used to
 * build the mapper are a filtered set of relevant files (map related assets)
 * from the `Tribes2/GameData/base` folder. The manifest consists of the set
 * of unique paths represented by the file tree AND the vl2 files as if they
 * had been unzipped. Keys are normalized (lowercased) paths for
 * case-insensitive lookup.
 *
 * Values are arrays where the first element is the first-seen casing of the
 * path, followed by source tuples. Each source tuple is either:
 * - [sourcePath] if the file has the same casing as firstSeenPath
 * - [sourcePath, actualPath] if the file has different casing in that source
 * - [sourcePath, actualPath or null, paint] for synchronous DIF paint roles
 * - [sourcePath, actualPath or null, formats] for named alternate encodings
 *
 * If the file appears outside of a vl2, the source path will be the empty
 * string. Each vl2 containing the file will then be listed in order. To
 * resolve an asset, the engine uses a layering approach where paths inside
 * lexicographically-higher vl2 files win over the same path outside of a vl2
 * or in a lexicographically-lower vl2 file. So, to choose the same final
 * asset as the engine, choose the last source in the list for any given
 * path.
 *
 * @example
 * ```
 * {
 *   "textures/terraintiles/green.png": [
 *     "textures/terrainTiles/green.png",
 *     ["textures.vl2"],
 *     ["otherTextures.vl2", "Textures/TerrainTiles/Green.PNG"]
 *   ]
 * }
 * ```
 */
export async function buildManifest({
  baseDir = ASSET_BASE_DIR,
  excludePaths = [],
  onResource,
}: {
  baseDir?: string;
  /** Exact paths relative to the asset root, with their on-disk casing. */
  excludePaths?: readonly string[];
  /** Called per resource in key order, for progress logging. */
  onResource?: (resourceKey: string, entry: ResourceEntry) => void;
} = {}): Promise<ManifestBuildResult> {
  // Map from normalized (lowercased) path to [firstSeenActualPath, ...sourceTuples]
  const fileSources = new Map<string, ResourceEntry>();
  const excluded = new Set(excludePaths.map(normalizePath));

  const addSource = (resourcePath: string, source: string) => {
    const filename = sourceFilePath({ source, actualPath: resourcePath });
    if (
      excluded.has(filename) ||
      ignoreList.ignores(resourcePath) ||
      renderingFormatIgnoreList.ignores(filename)
    ) {
      return;
    }
    const normalizedKey = resourcePath.toLowerCase();
    const existing = fileSources.get(normalizedKey);
    if (existing) {
      const [firstSeenPath] = existing;
      if (resourcePath === firstSeenPath) {
        existing.push([source]);
      } else {
        existing.push([source, resourcePath]);
      }
    } else {
      fileSources.set(normalizedKey, [resourcePath, [source]]);
    }
  };

  await walkDirectory(baseDir, {
    onFile: ({ entry }) => {
      const resourcePath = normalizePath(
        path.relative(baseDir, path.join(entry.parentPath, entry.name)),
      );
      addSource(resourcePath, "");
    },
    onDir: ({ entry }) => {
      return entry.name !== "@vl2";
    },
  });

  let archiveDirs: string[] = [];
  await walkDirectory(`${baseDir}/@vl2`, {
    onFile: () => {},
    onDir: ({ entry }) => {
      if (/\.vl2$/i.test(entry.name)) {
        archiveDirs.push(path.join(entry.parentPath, entry.name));
      }
      return true;
    },
  });
  archiveDirs = orderBy(archiveDirs, [archiveSortKey], ["asc"]);

  for (const archivePath of archiveDirs) {
    const relativeArchivePath = normalizePath(
      path.relative(`${baseDir}/@vl2`, archivePath),
    );
    await walkDirectory(archivePath, {
      onFile: ({ entry }) => {
        const resourcePath = normalizePath(
          path.relative(archivePath, path.join(entry.parentPath, entry.name)),
        );
        addSource(resourcePath, relativeArchivePath);
      },
    });
  }

  compactResourceVariants(fileSources);
  const resources: Record<string, ResourceEntry> = {};
  const missions: Record<string, MissionEntry> = {};

  for (const resourceKey of [...fileSources.keys()].sort()) {
    const entry = fileSources.get(resourceKey)!;
    resources[resourceKey] = entry;
    if (
      resourceKey.startsWith("textures/") &&
      resourceKey.endsWith(".render.json")
    ) {
      const [firstSeen, ...sources] = entry;
      for (const [i, [archive, actual]] of sources.entries()) {
        const file = sourceFilePath({
          source: archive,
          actualPath: actual ?? firstSeen,
        });
        let profile;
        try {
          profile = parseRenderProfile(
            JSON.parse(await fs.readFile(path.join(baseDir, file), "utf8")),
          );
        } catch (cause) {
          throw new Error("Could not read render profile " + file, { cause });
        }
        if (!profile) throw new Error(`Invalid render profile: ${file}`);
        const paint: InteriorPaint = {};
        if (profile.exteriorFixture === true) paint.exteriorFixture = true;
        if (profile.rockFamily) paint.rockFamily = profile.rockFamily;
        if (paint.exteriorFixture || paint.rockFamily)
          entry[i + 1] = [archive, actual ?? null, paint];
      }
    }
    onResource?.(resourceKey, entry);
    if (resourceKey.endsWith(".mis")) {
      const resolvedPath = resolveResourcePath(baseDir, entry);
      const missionScript = await fs.readFile(resolvedPath, "utf8");
      const mission = parseMissionScript(missionScript);
      missions[path.basename(entry[0], ".mis")] = {
        resourcePath: resourceKey,
        displayName: mission.displayName,
        missionTypes: mission.missionTypes,
      };
    }
  }

  // Replays do not execute client startup scripts. Preserve the winning
  // property scripts' literal declarations, applying autoexec overrides last.
  const colorTable = new Map<string, number[]>();
  const propScripts = Object.keys(resources)
    .filter((key) => /^scripts\/(?:autoexec\/)?[^/]*propmap\.cs$/i.test(key))
    .sort(
      (a, b) =>
        Number(a.startsWith("scripts/autoexec/")) -
        Number(b.startsWith("scripts/autoexec/")),
    );
  for (const key of propScripts) {
    const code = await fs.readFile(
      resolveResourcePath(baseDir, resources[key]),
      "utf8",
    );
    for (const stmt of parse(code).body) {
      if (stmt.type !== "ExpressionStatement") continue;
      const call = stmt.expression;
      if (
        call.type !== "CallExpression" ||
        call.callee.type !== "Identifier" ||
        call.callee.name.toLowerCase() !== "addmaterialmapping"
      )
        continue;
      const [material, ...properties] = call.arguments;
      if (material?.type === "StringLiteral")
        registerMaterialColor(
          colorTable,
          material.value,
          properties.flatMap((p) =>
            p.type === "StringLiteral" ? [p.value] : [],
          ),
        );
    }
  }
  return {
    manifest: {
      resources,
      missions,
      materialColors: Object.fromEntries(colorTable),
    },
  };
}

async function writeJsonIfChanged(file: string, value: unknown) {
  const json = JSON.stringify(value);
  const existing = await fs
    .readFile(file, "utf8")
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  if (existing === json) return;
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temp = await fs.mkdtemp(path.join(dir, ".asset-index-"));
  try {
    const staged = path.join(temp, "index.json");
    await fs.writeFile(staged, json, "utf8");
    await fs.rename(staged, file);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export function shapeMountsOutputPath(manifestPath: string): string {
  return path.join(path.dirname(manifestPath), "dtsShapeMounts.json");
}

/** Write the manifest and its companion table from the same set of resources. */
export async function writeAssetIndexes(
  manifest: Manifest,
  output: string,
  baseDir = ASSET_BASE_DIR,
) {
  const mounts = await buildMissionMountTable(manifest.resources, baseDir);
  await writeJsonIfChanged(shapeMountsOutputPath(output), mounts);
  await writeJsonIfChanged(output, manifest);
}
