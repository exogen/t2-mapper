import { shapeResourcePath } from "../resourcePaths";
import { normalizePath } from "../stringUtils";
import type { ThreeTransform } from "./vecMath";

/** Full normalized shape path → mount name → default transform in object space. */
export type MissionMountTable = Record<string, Record<string, ThreeTransform>>;

export function missionMountShapePath(value: string): string {
  const name = normalizePath(value.trim())
    .toLowerCase()
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/^base\/(?=shapes\/)/, "");
  if (!name || name.endsWith("/")) return "";
  const file = name.endsWith(".dts") ? name : `${name}.dts`;
  return file.startsWith("shapes/") ? file : shapeResourcePath(file);
}
