import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ASSET_BASE_DIR } from "../src/resourcePaths";
import { AssetCommandError, runAssetScript } from "./lib/assetProcess";

const { values } = parseArgs({
  options: {
    "textures-only": { type: "boolean", default: false },
    rebuild: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(
    "Usage: npm run build:assets -- [--textures-only] [--rebuild]\n\n" +
      "--textures-only  Build raster texture variants and refresh the asset indexes.\n" +
      "--rebuild        Regenerate raster texture variants from their sources.",
  );
  process.exit(0);
}

const root = fileURLToPath(new URL("../", import.meta.url));
const env = {
  ...process.env,
  BASE_DIR: join(root, ASSET_BASE_DIR),
  TSX_TSCONFIG_PATH: join(root, "tsconfig.node.json"),
};

const requiredTools = [
  ["magick", "-version"],
  ["ktx", "--version"],
  ["cwebp", "-version"],
  ...(values["textures-only"]
    ? []
    : [[process.env.FFMPEG_PATH || "ffmpeg", "-version"]]),
];

const tsx = [process.execPath, "--import", "tsx"];
const treeBake = "scripts/bake-modern-trees.ts";
const canBakeTrees = existsSync(join(root, treeBake));
const waterMaps = [
  "swamp-film",
  "swamp-normal",
  "swamp-floating-leaves",
  "swamp-floating-slopes",
  "shore-debris",
  "shore-foam",
].map((name) => join(env.BASE_DIR, "textures", "liquidtiles", `${name}.webp`));
const authoringSteps = [
  [
    "Encode texture companion maps",
    ...tsx,
    "scripts/encode-linear-ktx2.ts",
    "--companions",
    env.BASE_DIR,
  ],
  [
    "Encode the existing water maps",
    ...tsx,
    "scripts/encode-linear-ktx2.ts",
    ...waterMaps,
  ],
  ...(canBakeTrees ? [["Bake modern tree meshes", ...tsx, treeBake]] : []),
  ["Convert changed game audio", ...tsx, "scripts/convert-wav.ts", "--changed"],
];
const steps = [
  ...(values["textures-only"] ? [] : authoringSteps),
  [
    "Choose the best encoding for raster textures",
    ...tsx,
    "scripts/encode-raster-ktx2.ts",
    env.BASE_DIR,
    "--cache",
    ".cache/build-assets-textures.json",
    "--manifest-output",
    "src/manifest.json",
    ...(values.rebuild ? ["--rebuild"] : []),
  ],
];

await runAssetScript(async (commands) => {
  const settings = { cwd: root, env };
  const missing = [];
  for (const [tool, flag] of requiredTools) {
    try {
      await commands.run(tool, [flag], { ...settings, quiet: true });
    } catch {
      commands.check();
      missing.push(tool);
    }
  }
  if (missing.length) {
    console.error(
      `Install ${missing.join(", ")} before running npm run build:assets.`,
    );
    process.exitCode = 1;
    return;
  }

  if (!values["textures-only"] && !canBakeTrees)
    console.log("Using the checked-in tree meshes.");
  for (const [label, tool, ...args] of steps) {
    console.log(`\n${label}`);
    try {
      await commands.run(tool, args, {
        ...settings,
        inherit: true,
        forwardInterrupt: true,
      });
    } catch (error) {
      commands.check();
      console.error(`Asset build stopped at “${label}”.`);
      if (error instanceof AssetCommandError) process.exitCode = error.status;
      else throw error;
      return;
    }
  }
});
