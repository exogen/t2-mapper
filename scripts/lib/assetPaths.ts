import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

/** Resolve an output path, including any symlinks to targets yet to be created. */
export async function realPathForOutput(file: string): Promise<string> {
  const links = new Set<string>();

  async function resolveOutput(input: string): Promise<string> {
    try {
      // A symlink can change the directory that a subsequent `..` refers to.
      return await realpath(input);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(input);
      if (parent === input) throw error;
      const physicalParent = await resolveOutput(parent);
      const output = join(physicalParent, basename(input));
      const existing = await lstat(output).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
      if (!existing?.isSymbolicLink()) return output;

      if (links.has(output)) throw new Error(`Output symlink loop: ${output}`);
      links.add(output);
      try {
        const target = await readlink(output);
        return await resolveOutput(
          isAbsolute(target) ? target : `${physicalParent}${sep}${target}`,
        );
      } finally {
        links.delete(output);
      }
    }
  }

  return resolveOutput(file);
}
