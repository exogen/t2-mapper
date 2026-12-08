import { describe, expect, it, vi } from "vitest";
import { runServer } from "./index";
import type { TorqueRuntimeOptions } from "./types";

function createRuntimeOptions(
  files: Record<string, string>,
): TorqueRuntimeOptions {
  const normalizedFiles = Object.fromEntries(
    Object.entries(files).map(([path, source]) => [
      path.replace(/\\/g, "/").toLowerCase(),
      source,
    ]),
  );

  return {
    loadScript: async (path: string) =>
      normalizedFiles[path.replace(/\\/g, "/").toLowerCase()] ?? null,
    fileSystem: {
      findFiles: (pattern: string) => {
        if (pattern.toLowerCase() === "scripts/*game.cs") {
          return [];
        }
        return [];
      },
      isFile: (path: string) =>
        normalizedFiles[path.replace(/\\/g, "/").toLowerCase()] != null,
    },
  };
}

describe("runServer", () => {
  it("resolves bundled mounts during startup and from a later timer", async () => {
    const runtimeOptions = createRuntimeOptions({
      "scripts/server.cs": `
        function CreateServer(%mission, %missionType) {
          exec("missions/TestMap.mis");
          $startupMount = Pad.getSlotTransform(0);
          $missionRunning = true;
        }
        function queryMount(%name) {
          PadData.shapeFile = %name;
          $mount = getWords(Pad.getSlotTransform(0), 0, 2);
        }
      `,
      "missions/TestMap.mis": `
        datablock StaticShapeData(PadData) { shapeFile = "vehicle_pad.dts"; };
        new StaticShape(Pad) { dataBlock = PadData; position = "10 20 30"; };
      `,
    });
    const loadScript = vi.fn(runtimeOptions.loadScript!);
    const { runtime, ready } = runServer({
      missionName: "TestMap",
      missionType: "CTF",
      runtimeOptions: { ...runtimeOptions, loadScript },
    });
    try {
      await ready;
      const [x, y, z] = String(runtime.$g.get("startupMount"))
        .split(" ")
        .map(Number);
      expect([x, y, z]).toEqual([
        expect.closeTo(9.92066, 4),
        expect.closeTo(33.06814, 4),
        expect.closeTo(33.21005, 4),
      ]);
      runtime.$g.set("lateShape", "BASE/Shapes/Vehicle_Pad.DTS");
      (
        await runtime.loadFromSource("schedule(1, 0, queryMount, $lateShape);")
      ).execute();
      await vi.waitFor(() =>
        expect(runtime.$g.get("mount")).toBe([x, y, z].join(" ")),
      );
      expect(loadScript.mock.calls.map(([path]) => path)).toEqual([
        "scripts/server.cs",
        "missions/TestMap.mis",
      ]);
    } finally {
      runtime.destroy();
    }
  });

  it("resolves when mission is running and notifies missionLoadDone callback", async () => {
    const runtimeOptions = createRuntimeOptions({
      "scripts/server.cs": `
        function DefaultGame::missionLoadDone(%game) {
          %game.ready = true;
        }

        function CreateServer(%mission, %missionType) {
          new ScriptObject(Game) {
            class = "DefaultGame";
          };
          Game.missionLoadDone();
          $missionRunning = true;
        }
      `,
      "missions/TestMap.mis": "",
    });
    const onMissionLoadDone = vi.fn();

    const { runtime, ready } = runServer({
      missionName: "TestMap",
      missionType: "CTF",
      runtimeOptions,
      onMissionLoadDone,
    });

    await ready;

    expect(onMissionLoadDone).toHaveBeenCalledTimes(1);
    expect(onMissionLoadDone.mock.calls[0][0]._name).toBe("Game");
    expect(runtime.$g.get("missionRunning")).toBe(true);
    runtime.destroy();
  });

  it("does not resolve readiness from missionLoadDone alone", async () => {
    const runtimeOptions = createRuntimeOptions({
      "scripts/server.cs": `
        function DefaultGame::missionLoadDone(%game) {
          %game.ready = true;
        }

        function CreateServer(%mission, %missionType) {
          new ScriptObject(Game) {
            class = "DefaultGame";
          };
          Game.missionLoadDone();
        }
      `,
      "missions/TestMap.mis": "",
    });
    const controller = new AbortController();
    const onMissionLoadDone = vi.fn();

    const { runtime, ready } = runServer({
      missionName: "TestMap",
      missionType: "CTF",
      runtimeOptions: {
        ...runtimeOptions,
        signal: controller.signal,
      },
      onMissionLoadDone,
    });

    await Promise.resolve();
    expect(onMissionLoadDone).toHaveBeenCalledTimes(0);
    controller.abort();
    await ready;

    expect(onMissionLoadDone).toHaveBeenCalledTimes(0);
    runtime.destroy();
  });
});
