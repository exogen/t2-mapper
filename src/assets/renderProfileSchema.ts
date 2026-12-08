import type { InteriorPaint } from "../resourcePaths";
import { normalizePath } from "../stringUtils";
import { terrainPaints, terrainDetails } from "../modern/terrainSurfaceLayout";

const treePaintRoles = [
  "bark",
  "foliage",
  "wood",
  "crown",
  "twigs",
  "plant",
] as const;
export type TreePaintRole = (typeof treePaintRoles)[number];

const waterBanks = ["swamp", "riverSand", "wash"] as const;

function member<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((entry) => entry === value);
}

export type RenderProfile = Readonly<
  InteriorPaint & {
    version: 1;
    terrainPaint?: (typeof terrainPaints)[number];
    grassHeight?: number;
    terrainDetail?: (typeof terrainDetails)[number];
    waterBank?: (typeof waterBanks)[number];
    shapeFeature?: "trees";
    treePaint?: TreePaintRole;
    canopyAtlas?: string;
    treeGround?: true;
    /** Blended rocks also join native UV seams and use relief where the paint supplies it. */
    interiorRock?: "standard" | "blended";
    treeSlots?: Readonly<Record<string, TreePaintRole>>;
  }
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTreePaintRole(value: unknown): value is TreePaintRole {
  return treePaintRoles.some((role) => role === value);
}

export function parseRenderProfile(value: unknown): RenderProfile | undefined {
  if (!isRecord(value) || value.version !== 1) return;
  const { treePaint, treeGround, treeSlots, interiorRock } = value;
  const { terrainPaint, terrainDetail, waterBank } = value;
  const grassHeight = value.grassHeight;
  if (
    grassHeight !== undefined &&
    (typeof grassHeight !== "number" ||
      !Number.isFinite(grassHeight) ||
      grassHeight < 0 ||
      grassHeight > 1)
  )
    return;
  const { canopyAtlas, exteriorFixture, rockFamily } = value;
  if (
    canopyAtlas !== undefined &&
    (typeof canopyAtlas !== "string" ||
      !/^textures\/(?:[\w.-]+\/)*[\w.-]+$/i.test(canopyAtlas) ||
      canopyAtlas.split("/").some((part) => part === "." || part === ".."))
  )
    return;
  if (exteriorFixture !== undefined && exteriorFixture !== true) return;
  if (
    rockFamily !== undefined &&
    !member(["lush", "lava", "badlands"] as const, rockFamily)
  )
    return;
  if (terrainPaint !== undefined && !member(terrainPaints, terrainPaint))
    return;
  if (terrainDetail !== undefined && !member(terrainDetails, terrainDetail))
    return;
  if (waterBank !== undefined && !member(waterBanks, waterBank)) return;
  if (
    interiorRock !== undefined &&
    interiorRock !== "standard" &&
    interiorRock !== "blended"
  )
    return;
  if (value.shapeFeature !== undefined && value.shapeFeature !== "trees")
    return;
  if (treePaint !== undefined && !isTreePaintRole(treePaint)) return;
  if (treeGround !== undefined && treeGround !== true) return;

  let slots: Record<string, TreePaintRole> | undefined;
  if (treeSlots !== undefined) {
    if (!isRecord(treeSlots)) return;
    slots = Object.create(null) as Record<string, TreePaintRole>;
    for (const [name, role] of Object.entries(treeSlots)) {
      const slot = normalizePath(name).toLowerCase();
      if (!slot || !isTreePaintRole(role) || Object.hasOwn(slots, slot)) return;
      slots[slot] = role;
    }
  }

  return {
    version: 1,
    ...(terrainPaint && { terrainPaint }),
    ...(grassHeight !== undefined && { grassHeight }),
    ...(terrainDetail && { terrainDetail }),
    ...(waterBank && { waterBank }),
    ...(interiorRock && { interiorRock }),
    ...(value.shapeFeature && { shapeFeature: value.shapeFeature }),
    ...(canopyAtlas && { canopyAtlas }),
    ...(exteriorFixture && { exteriorFixture }),
    ...(rockFamily && { rockFamily }),
    ...(treePaint && { treePaint }),
    ...(treeGround && { treeGround }),
    ...(slots && { treeSlots: slots }),
  };
}
