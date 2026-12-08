import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDTS } from "../../src/dts/dts";
import { getDTSObjectMountTransform } from "../../src/dts/dtsMount";
import { getDTSNodeLookup } from "../../src/dts/dtsNodeLookup";
import { winningSourcePath, type ResourceEntry } from "../../src/resourcePaths";
import type { MissionMountTable } from "../../src/torqueScript/missionMountData";

/** Bake the same default node transforms the engine uses, from each winning DTS. */
export async function buildMissionMountTable(
  resources: Record<string, ResourceEntry>,
  baseDir: string,
): Promise<MissionMountTable> {
  const table: MissionMountTable = {};
  for (const [key, entry] of Object.entries(resources)) {
    if (!key.endsWith(".dts")) continue;
    const source = winningSourcePath(entry);
    try {
      const bytes = await readFile(path.join(baseDir, source));
      const shape = parseDTS(
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ),
      );
      const mounts: MissionMountTable[string] = {};
      for (const [slot, node] of getDTSNodeLookup(shape).mounts.entries()) {
        if (node >= 0)
          mounts[`mount${slot}`] = getDTSObjectMountTransform(shape, slot)!;
      }
      const grip = getDTSObjectMountTransform(shape, "mountPoint");
      if (grip) mounts.mountpoint = grip;
      if (Object.keys(mounts).length) table[key] = mounts;
    } catch (cause) {
      throw new Error("Cannot bake mount transforms for " + source, { cause });
    }
  }
  return table;
}
