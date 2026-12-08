import { spawn } from "node:child_process";

type InterruptSignal = "SIGINT" | "SIGTERM";

type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  inherit?: boolean;
  quiet?: boolean;
  forwardInterrupt?: boolean;
  includeStdoutOnFailure?: boolean;
  fd?: number;
};

export class AssetCommandError extends Error {
  constructor(tool: string, status: number, diagnostics: string) {
    super(diagnostics || `${tool} exited with status ${status}`);
    this.status = status;
  }

  readonly status: number;
}

export class AssetProcess {
  private interruption?: InterruptSignal;
  private readonly active = new Set<(signal: InterruptSignal) => void>();

  get cancelled() {
    return this.interruption !== undefined;
  }

  get exitStatus() {
    return this.interruption === "SIGINT" ? 130 : this.interruption ? 143 : 0;
  }

  interrupt(signal: InterruptSignal) {
    if (this.interruption) return;
    this.interruption = signal;
    for (const stop of this.active) stop(signal);
  }

  check() {
    if (this.cancelled) throw new Error("Interrupted");
  }

  async run(tool: string, args: readonly string[], options: RunOptions = {}) {
    this.check();
    const grouped = process.platform !== "win32";
    const child = spawn(tool, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.inherit
        ? "inherit"
        : options.quiet
          ? "ignore"
          : [
              "ignore",
              "pipe",
              "pipe",
              ...(options.fd === undefined ? [] : [options.fd]),
            ],
      detached: grouped,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (data: Buffer) => stdout.push(data));
    child.stderr?.on("data", (data: Buffer) => stderr.push(data));

    const stop = (signal: InterruptSignal) => {
      if (!child.pid) return;
      // Build steps clean up their own state. Encoders use scratch files and
      // can be killed immediately, along with any delegates holding pipes.
      const action = options.forwardInterrupt ? signal : "SIGKILL";
      try {
        if (grouped) process.kill(-child.pid, action);
        // Windows broadcasts console Ctrl-C to attached build steps.
        else if (action !== "SIGINT") child.kill(action);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          console.error(`Could not stop ${tool}.`, error);
        }
      }
    };
    this.active.add(stop);

    let spawnError: Error | undefined;
    child.once("error", (error) => {
      spawnError = error;
    });
    try {
      const status = await new Promise<number>((resolve) => {
        child.once("close", (code, received) => {
          resolve(
            code ??
              (received === "SIGINT" ? 130 : received === "SIGTERM" ? 143 : 1),
          );
        });
      });
      this.check();
      if (spawnError) throw spawnError;
      if (status !== 0) {
        const diagnostics = [Buffer.concat(stderr).toString().trim()];
        if (options.includeStdoutOnFailure) {
          diagnostics.push(Buffer.concat(stdout).toString().trim());
        }
        throw new AssetCommandError(
          tool,
          status,
          diagnostics.filter(Boolean).join("\n"),
        );
      }
      return Buffer.concat(stdout);
    } finally {
      this.active.delete(stop);
    }
  }
}

export async function runAssetScript(
  run: (commands: AssetProcess) => Promise<void>,
  label = "Asset build",
) {
  const commands = new AssetProcess();
  const onInterrupt = () => commands.interrupt("SIGINT");
  const onTerminate = () => commands.interrupt("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    await run(commands);
  } catch (error) {
    if (!commands.cancelled) {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = error instanceof AssetCommandError ? error.status : 1;
    }
  } finally {
    if (commands.cancelled) {
      console.error(`${label} cancelled.`);
      process.exitCode = commands.exitStatus;
    }
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}
