/**
 * Convert .wav files under `docs/base` to AAC M4A, placed alongside the
 * originals. Playback resolves the conversion in the source archive.
 * --new fills missing
 * outputs and --changed also verifies the source and output against a cache.
 */
import { parseArgs } from "node:util";
import {
  convertChangedWavs,
  convertWav,
  DEFAULT_BITRATE,
  FFMPEG_PATH,
  findUnconverted,
  globSources,
  toolAvailable,
} from "./lib/convert";
import { ASSET_BASE_DIR } from "../src/resourcePaths";

const { values } = parseArgs({
  options: {
    new: { type: "boolean", default: false, short: "n" },
    changed: { type: "boolean", default: false },
    bitrate: { type: "string", default: DEFAULT_BITRATE, short: "b" },
    concurrency: { type: "string", default: "8", short: "j" },
  },
});

if (values.new && values.changed)
  throw new Error("Use either --new or --changed.");
const all = await globSources(`${ASSET_BASE_DIR}/**/*.[wW][aA][vV]`);
const files = values.new ? await findUnconverted(all) : all;
if (files.length === 0) {
  console.log("No .wav files to convert.");
} else {
  if (!toolAvailable(FFMPEG_PATH, "-version"))
    throw new Error(`${FFMPEG_PATH} is required to convert WAV audio.`);
  console.log(
    `${values.changed ? "Checking" : "Converting"} ${files.length} .wav file(s) for AAC M4A (${values.bitrate})…`,
  );
  const options = {
    bitrate: values.bitrate,
    concurrency: Number(values.concurrency),
    onProgress: (done: number, total: number) =>
      process.stdout.write(`\r  ${done}/${total}`),
  };
  const { completed, failed } = values.changed
    ? await convertChangedWavs(files, ".cache/build-assets-audio.json", options)
    : await convertWav(files, options);
  const skipped = files.length - completed - failed.length;
  if (completed || failed.length) process.stdout.write("\n");
  console.log(
    `Done: ${completed} converted, ${skipped} already current, ${failed.length} failed.`,
  );
  if (failed.length > 0) process.exitCode = 1;
}
