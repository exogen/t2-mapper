import type { DataArrayTexture } from "three";

import type { RenderProfile } from "../assets/renderProfileSchema";
/** Order matches the authored terrain surface atlas. */
export const terrainPaints = [
  "darkGrass",
  "mossyDirt",
  "mossyRock",
  "mixedGrass",
  "lightRock",
  "lakebed",
  "dryGrass",
  "lightGrass",
  "burntSand",
] as const;
export const terrainDetails = ["lush", "desert"] as const;
export const lightRockSlice = terrainPaints.indexOf("lightRock");
export const mossyDirtSlice = terrainPaints.indexOf("mossyDirt");
export const mixedGrassSlice = terrainPaints.indexOf("mixedGrass");
export const terrainBaseSliceCount = terrainPaints.length;
export const terrainGroupCount = Math.ceil(terrainBaseSliceCount / 3);
// Signed world slope represented by a full RG channel in the broad atlas.
export const terrainBroadSlopeRange = 1.0;
// RGB in the metre-wide grain swatch: turf fibres, soil crumbs, mineral grains.
export const terrainGrainChannels = [
  "r",
  "g",
  "b",
  "r",
  "b",
  "g",
  "r",
  "r",
  "g",
] as const;
export const terrainGrainSlice = 2 * terrainBaseSliceCount + terrainGroupCount;
export const terrainHeightSlice = terrainGrainSlice + 1;
// Nine height pages per RGB group. The original turf and soil use alpha for their pigment scores.
export const terrainProminenceSlice =
  terrainHeightSlice + 9 * terrainGroupCount;
export const firstTerrainDetailSlice =
  terrainProminenceSlice + terrainGroupCount;
export const terrainSurfaceLayerCount =
  firstTerrainDetailSlice + terrainDetails.length;

export function terrainSurfaceSlices(
  profiles: readonly (RenderProfile | undefined)[],
): number[] {
  return profiles.map((profile) =>
    profile?.terrainPaint ? terrainPaints.indexOf(profile.terrainPaint) : -1,
  );
}

export function terrainDetailSurfaceSlice(profile?: RenderProfile): number {
  return profile?.terrainDetail
    ? firstTerrainDetailSlice + terrainDetails.indexOf(profile.terrainDetail)
    : -1;
}

export interface TerrainSurfaceMaps {
  texture: DataArrayTexture;
  slices: readonly number[];
  stock?: boolean;
  companion?: readonly TerrainCompanionSlices[];
}

export interface TerrainCompanionSlices {
  normal?: number;
  orm?: number;
}
