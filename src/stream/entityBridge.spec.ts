import { describe, expect, it } from "vitest";
import {
  streamEntityToGameEntity,
  updateGameEntityFromStream,
} from "./entityBridge";
import type { StreamEntity } from "./types";
import type {
  PlayerEntity,
  ShapeEntity,
  ForceFieldBareEntity,
} from "../state/gameEntityTypes";
import { ForceFieldState } from "./forceFieldState";
import { sunFromGhost } from "../scene/ghostToScene";

function shape(overrides: Partial<StreamEntity> = {}): StreamEntity {
  return {
    id: "shape",
    type: "StaticShape",
    className: "StaticShape",
    dataBlock: "station_generator_large.dts",
    health: 1,
    damageState: 0,
    fadeVal: 1,
    cloakLevel: 0,
    ...overrides,
  };
}

describe("streamed render entity updates", () => {
  it("publishes a changed mission sun to the lighting selector", () => {
    const sun = sunFromGhost(7, { direction: { x: 0, y: 0, z: -1 } });
    const stream = shape({ type: "Sun", className: "Sun", sceneData: sun });
    const rendered = streamEntityToGameEntity(stream)!;
    const moved = sunFromGhost(7, { direction: { x: 1, y: 0, z: 0 } }, sun);
    expect(
      updateGameEntityFromStream(rendered, { ...stream, sceneData: moved }),
    ).toBe(true);
    expect(rendered.renderType === "Sun" && rendered.sunData).toBe(moved);
    expect(
      updateGameEntityFromStream(rendered, { ...stream, sceneData: moved }),
    ).toBe(false);
  });
  it("keeps target types current without remounting flag items", () => {
    const initial = shape({ type: "Item", targetTypeName: "Flag" });
    const rendered = streamEntityToGameEntity(initial) as ShapeEntity;
    expect(rendered.targetTypeName).toBe("Flag");
    expect(
      updateGameEntityFromStream(rendered, { ...initial, targetTypeName: "" }),
    ).toBe(false);
    expect(rendered.targetTypeName).toBe("");
  });
  it("preserves and refreshes target name colors without remounting the player", () => {
    const initial = shape({
      type: "Player",
      className: "Player",
      playerName: "PSYOP-Alice",
      playerRawName: "\x10\x0bPSYOP-\x08Alice\x11",
    });
    const rendered = streamEntityToGameEntity(initial) as PlayerEntity;
    expect(rendered.playerRawName).toBe(initial.playerRawName);
    for (const rawName of ["\x0cAlice", "\x0eAlice", undefined]) {
      expect(
        updateGameEntityFromStream(rendered, {
          ...initial,
          playerRawName: rawName,
        }),
      ).toBe(false);
      expect(rendered.playerRawName).toBe(rawName);
    }
  });

  it("preserves a link beam's source image slot through creation and updates", () => {
    const initial = shape({
      type: "Projectile",
      className: "RepairProjectile",
      linkSourceId: "player",
      linkTargetId: "generator",
      sourceSlot: 2,
      visual: {
        kind: "linkBeam",
        variant: "repair",
        texture: "redbump2",
        width: 0.2,
        alpha: 0.75,
        scrollSpeed: 5,
        texRepeat: 0.2,
        flareSize: 0.6,
      },
    });
    const rendered = streamEntityToGameEntity(initial);
    expect(rendered).toMatchObject({ renderType: "LinkBeam", sourceSlot: 2 });
    updateGameEntityFromStream(rendered, { ...initial, sourceSlot: 0 });
    expect(rendered).toMatchObject({ sourceSlot: 0 });
  });
  it.each(["StaticShape", "Player", "WheeledVehicle"])(
    "keeps %s damage, repair, fade and cloak current without a React update",
    (className) => {
      const initial = shape({ className });
      const rendered = streamEntityToGameEntity(initial) as
        ShapeEntity | PlayerEntity;
      for (const state of [
        { health: 0.5, damageState: 0, fadeVal: 0.5, cloakLevel: 0.25 },
        { health: 0, damageState: 2, fadeVal: 1, cloakLevel: 1 },
        { health: 1, damageState: 0, fadeVal: 1, cloakLevel: 0 },
      ]) {
        expect(
          updateGameEntityFromStream(rendered, { ...initial, ...state }),
        ).toBe(false);
        expect(rendered).toMatchObject(state);
      }
    },
  );

  it("initializes an already cloaked or faded player the same as later updates", () => {
    const initial = shape({ className: "Player" });
    const hidden = { ...initial, fadeVal: 0, cloakLevel: 1 };
    const rendered = streamEntityToGameEntity(initial);
    updateGameEntityFromStream(rendered, hidden);
    const fresh = streamEntityToGameEntity(hidden);
    expect(fresh).toMatchObject({ fadeVal: 0, cloakLevel: 1 });
    expect(rendered).toEqual(fresh);
  });

  it.each(["StaticShape", "Player"])(
    "requests a React update when %s changes or clears its skin",
    (className) => {
      const initial = shape({ className, skinName: "base" });
      const rendered = streamEntityToGameEntity(initial) as
        ShapeEntity | PlayerEntity;
      const changed = { ...initial, skinName: "beagle" };
      expect(updateGameEntityFromStream(rendered, changed)).toBe(true);
      expect(rendered.skinName).toBe("beagle");
      expect(updateGameEntityFromStream(rendered, changed)).toBe(false);
      expect(
        updateGameEntityFromStream(rendered, {
          ...initial,
          skinName: undefined,
        }),
      ).toBe(true);
      expect(rendered.skinName).toBeUndefined();
    },
  );

  it("updates a preferred player skin even when the base skin is unchanged", () => {
    const initial = shape({
      className: "Player",
      skinName: "base",
      skinPrefName: "customA",
    });
    const rendered = streamEntityToGameEntity(initial) as PlayerEntity;
    const changed = { ...initial, skinPrefName: "customB" };
    expect(updateGameEntityFromStream(rendered, changed)).toBe(true);
    expect(rendered.skinPrefName).toBe("customB");
    expect(updateGameEntityFromStream(rendered, changed)).toBe(false);
    expect(
      updateGameEntityFromStream(rendered, {
        ...initial,
        skinPrefName: undefined,
      }),
    ).toBe(true);
    expect(rendered.skinPrefName).toBeUndefined();
  });

  it("replaces wheel samples and steering on the existing vehicle, including stops and seeks", () => {
    const initial = shape({
      className: "WheeledVehicle",
      wheels: [
        {
          speed: 3,
          lateralSlip: 0,
          longitudinalSlip: 0,
          rotation: 0.2,
          timeSec: 10,
        },
      ],
      steeringYaw: 0.2,
      maxSteeringAngle: 0.3,
      frozen: false,
    });
    const rendered = streamEntityToGameEntity(initial) as ShapeEntity;
    for (const [speed, timeSec, frozen] of [
      [0, 20, true],
      [-1, 5, false],
    ] as const) {
      const changed = {
        ...initial,
        wheels: [{ ...initial.wheels![0], speed, timeSec, rotation: 0.8 }],
        steeringYaw: 0,
        maxSteeringAngle: 0.5,
        frozen,
      };
      expect(updateGameEntityFromStream(rendered, changed)).toBe(false);
      expect(rendered.wheels).toBe(changed.wheels);
      expect(rendered.steeringYaw).toBe(0);
      expect(rendered.maxSteeringAngle).toBe(0.5);
      expect(rendered.frozen).toBe(frozen);
      expect(rendered).toEqual(streamEntityToGameEntity(changed));
    }
  });

  it("still notifies React of mounting, unmounting and force field state changes", () => {
    const initial = shape();
    const rendered = streamEntityToGameEntity(initial);
    expect(
      updateGameEntityFromStream(rendered, {
        ...initial,
        mountObjectId: "mpb",
        mountNode: 2,
      }),
    ).toBe(true);
    expect(updateGameEntityFromStream(rendered, initial)).toBe(true);
    const field = shape({
      className: "ForceFieldBare",
      forceFieldState: ForceFieldState.Closed,
    });
    const renderedField = streamEntityToGameEntity(
      field,
    ) as ForceFieldBareEntity;
    expect(
      updateGameEntityFromStream(renderedField, {
        ...field,
        forceFieldState: ForceFieldState.Open,
      }),
    ).toBe(true);
    expect(renderedField.fieldOpen).toBe(true);
    expect(updateGameEntityFromStream(renderedField, field)).toBe(true);
    expect(renderedField.fieldOpen).toBeUndefined();
  });

  it("updates a streamed force field's Three.js collider pose", () => {
    const field = shape({
      className: "ForceFieldBare",
      position: [10, 20, 30],
      rotation: [0, 0, 0, 1],
    });
    const rendered = streamEntityToGameEntity(field) as ForceFieldBareEntity;
    expect(rendered.position).toEqual([20, 30, 10]);

    const moved = { ...field, position: [40, 50, 60] } satisfies StreamEntity;
    expect(updateGameEntityFromStream(rendered, moved)).toBe(true);
    expect(rendered.position).toEqual([50, 60, 40]);
    expect(updateGameEntityFromStream(rendered, moved)).toBe(false);

    const rotation = [0, Math.SQRT1_2, 0, Math.SQRT1_2] satisfies NonNullable<
      StreamEntity["rotation"]
    >;
    expect(updateGameEntityFromStream(rendered, { ...moved, rotation })).toBe(
      true,
    );
    expect(rendered.rotation).toBe(rotation);
  });
});
