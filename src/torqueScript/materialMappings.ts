/** Torque material property arguments are strings such as "color: r g b a0 a1". */
export function registerMaterialColor(
  colors: Map<string, number[]>,
  material: string,
  properties: readonly string[],
) {
  for (const property of properties) {
    const match = /^\s*color\s*:\s*(.+?)\s*$/i.exec(property);
    if (!match) continue;
    const values = match[1].split(/\s+/).map(Number);
    if (values.length === 5 && values.every(Number.isFinite))
      colors.set(material.replaceAll("\\", "/").toLowerCase(), values);
  }
}
