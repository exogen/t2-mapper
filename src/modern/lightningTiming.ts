import { LIGHTNING_SCORCH_LIFETIME } from "../weather/lightning";

export type ContactSurface = "terrain" | "object" | "water" | "air";

export const LIGHTNING_SMOKE_LIFETIME = 4.8;

export function contactLifetime(surface: ContactSurface) {
  if (surface === "terrain") return LIGHTNING_SCORCH_LIFETIME;
  return surface === "object" ? LIGHTNING_SMOKE_LIFETIME : 1;
}
