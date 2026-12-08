import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, open } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { AssetCommandError, type AssetProcess } from "./assetProcess";

async function withWindowsLock<T>(
  cache: string,
  commands: AssetProcess,
  build: () => Promise<T>,
) {
  // Windows reserves the pipe name until its last handle closes.
  const key = createHash("sha256").update(cache.toLowerCase()).digest("hex");
  const pipe = String.raw`\\.\pipe\t2-assets-${key}`;
  const lock = createServer((socket) => socket.destroy());
  try {
    while (true) {
      commands.check();
      try {
        await once(lock.listen(pipe), "listening");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        await setTimeout(100);
      }
    }
    commands.check();
    return await build();
  } finally {
    if (lock.listening) await once(lock.close(), "close");
  }
}

/** Serializes cache replay, publication, and retirement between local builds. */
export async function withTextureCacheLock<T>(
  cache: string,
  commands: AssetProcess,
  build: () => Promise<T>,
): Promise<T> {
  if (process.platform === "win32")
    return withWindowsLock(cache, commands, build);
  await mkdir(dirname(cache), { recursive: true });
  const lock = await open(`${cache}.lock`, "a+");
  // The helper locks the inherited descriptor. Node keeps it open through
  // the build, so the kernel releases the lock even if Node is killed.
  const [tool, ...args] =
    process.platform === "darwin" || process.platform === "freebsd"
      ? ["lockf", "-s", "-t", "0", "3"]
      : ["flock", "-n", "-E", "75", "3"];
  try {
    while (true) {
      try {
        await commands.run(tool, args, { fd: lock.fd });
        break;
      } catch (error) {
        if (!(error instanceof AssetCommandError) || error.status !== 75)
          throw error;
        await setTimeout(100);
      }
    }
    return await build();
  } finally {
    await lock.close();
  }
}
