/** Bounds of the deposits on the terrain, relative to the still pool level. */
export const SWAMP_MUD_RISE = 0.94;
export const SWAMP_MUD_DEPTH = 1.15;

// Both the wet earth and the water crossing it use this height in metres.
// The low channels flood first and the broken crowns emerge last.
export const swampMudGlsl = /* glsl */ `
vec3 swampMud(vec2 p, float footprint) {
  float hummock = shorePatch(p*1.62);
  vec2 bent = p + vec2(0.13, -0.18)*hummock;
  float clod = shorePatch(bent*5.1);
  float grit = shorePatch(bent*18.3 + vec2(3.5,1.8));
  float sand = mix(shorePatch(p*61.0), 0.5, smoothstep(0.005,0.024,footprint));
  float crown = smoothstep(0.34,0.68, 0.46*hummock + 0.38*clod + 0.16*grit);
  float height = 0.074*crown + 0.028*clod + 0.016*grit + 0.005*sand;
  return vec3(crown, 0.44*clod + 0.32*grit + 0.24*sand, height);
}

// Deposition is a property of the ground. The outermost lobes, cut-outs and
// small clods occupy the same world positions through the whole wave cycle.
float swampDeposit(vec2 p, float aboveMean, float grade, vec3 mud) {
  float inlet = shorePatch(p*0.28 + vec2(3.8,6.2));
  float tongue = shorePatch(p*1.05 + vec2(1.8,-1.3)*inlet);
  float field = 0.53*inlet + 0.30*tongue + 0.17*mud.x;
  float margin = 3.3*(field-0.40) + 0.29*(mud.y-0.5);
  float uphill = aboveMean/grade;
  float edge = 1.0-smoothstep(margin-0.21,margin+0.12,uphill);
  float gaps = smoothstep(0.31,0.55,field + 0.09*clamp(-uphill,0.0,1.0));
  return edge*gaps * (1.0-smoothstep(0.56,${SWAMP_MUD_RISE},aboveMean)) *
                     (1.0-smoothstep(0.62,${SWAMP_MUD_DEPTH},-aboveMean));
}
`;
