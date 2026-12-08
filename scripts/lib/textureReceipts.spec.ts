import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fileDigest, openTextureReceipts } from "./textureReceipts";

let root: string;
const source = "image.png";

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "texture-receipts-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function open() {
  return openTextureReceipts(join(root, "cache.json"), root, root);
}

it("keeps the newer cached selection when the journal describes an acknowledged alternate", async () => {
  const receipts = await open();
  const { webp, ktx2 } = await receipts.variantPaths(source);
  await writeFile(webp, "published WebP");
  await writeFile(ktx2, "existing KTX2");
  const webpDigest = await fileDigest(webp);
  await receipts.recordPublication(source, {
    source: "previous art",
    variant: "webp",
    outputs: { webp: webpDigest },
  });

  const current = {
    source: "updated art",
    variant: "" as const,
    outputs: { webp: webpDigest, ktx2: await fileDigest(ktx2) },
  };
  await receipts.save({ [source]: current });
  // A failure elsewhere in the batch left the journal behind.
  expect((await open()).previous[source]).toEqual(current);
});

it("recovers a journaled replacement that reached disk before the cache was updated", async () => {
  const receipts = await open();
  const { webp } = await receipts.variantPaths(source);
  await writeFile(webp, "previous WebP");
  await receipts.save({
    [source]: {
      source: "previous art",
      variant: "webp",
      outputs: { webp: await fileDigest(webp) },
    },
  });
  const pending = join(root, "pending.webp");
  await writeFile(pending, "replacement WebP");
  const replacement = {
    source: "updated art",
    variant: "webp" as const,
    outputs: { webp: await fileDigest(pending) },
  };
  await receipts.recordPublication(source, replacement);
  expect((await open()).previous[source].source).toBe("previous art");

  await writeFile(webp, "replacement WebP");
  expect((await open()).previous[source]).toEqual(replacement);
});
