import { expect, it } from "vitest";
import { FrameScheduler, type FrameContext } from "./frameScheduler";
import { FramePriority } from "./framePriority";

const frame = {} as FrameContext;

it("runs stages lowest first, and a stage's callbacks in the order added", () => {
  const scheduler = new FrameScheduler();
  const order: string[] = [];
  scheduler.add(FramePriority.PostCamera, () => order.push("labels"));
  scheduler.add(FramePriority.StreamPlayback, () => order.push("playback"));
  scheduler.add(FramePriority.CameraSelect, () => order.push("select 1"));
  scheduler.add(FramePriority.CameraSelect, () => order.push("select 2"));
  scheduler.add(FramePriority.Debris, () => order.push("debris"));
  scheduler.add(FramePriority.PlayerView, () => order.push("view"));
  scheduler.add(FramePriority.ShapeAnimation, () => order.push("animate"));
  scheduler.add(FramePriority.CameraStream, () => order.push("eye"));
  scheduler.runAll(frame);
  expect(order).toEqual([
    "playback",
    "select 1",
    "select 2",
    "view",
    "animate",
    "debris",
    "eye",
    "labels",
  ]);
});

it("skips a callback removed earlier in the same pass", () => {
  const scheduler = new FrameScheduler();
  const order: string[] = [];
  let removeSecond = () => {};
  scheduler.add(FramePriority.PostCamera, () => {
    order.push("first");
    removeSecond();
  });
  removeSecond = scheduler.add(FramePriority.PostCamera, () =>
    order.push("second"),
  );
  scheduler.runAll(frame);
  scheduler.runAll(frame);
  expect(order).toEqual(["first", "first"]);
});

it("wraps just the batched frame stage's callbacks", () => {
  const scheduler = new FrameScheduler();
  const order: string[] = [];
  const run = (callbacks: () => void) => {
    order.push("start");
    callbacks();
    order.push("end");
  };
  scheduler.add(FramePriority.ShapeAnimation, () => order.push("pose"));
  scheduler.add(FramePriority.WeaponEffects, () => order.push("effects"));
  const batch = { stage: FramePriority.WeaponPose, run };
  scheduler.runAll(frame, batch);
  expect(order.splice(0)).toEqual(["pose", "effects"]);

  scheduler.add(FramePriority.WeaponPose, () => order.push("weapon 1"));
  scheduler.add(FramePriority.WeaponPose, () => order.push("weapon 2"));
  scheduler.runAll(frame, batch);
  expect(order).toEqual([
    "pose",
    "start",
    "weapon 1",
    "weapon 2",
    "end",
    "effects",
  ]);
});

it("starts a callback added during a stage with its next run", () => {
  const scheduler = new FrameScheduler();
  const order: string[] = [];
  let added = false;
  scheduler.add(FramePriority.PostCamera, () => {
    order.push("first");
    if (added) return;
    added = true;
    scheduler.add(FramePriority.PostCamera, () => order.push("added"));
  });
  scheduler.runAll(frame);
  scheduler.runAll(frame);
  expect(order).toEqual(["first", "first", "added"]);
});

it("defers a replacement after the last callback unsubscribes during its stage", () => {
  const scheduler = new FrameScheduler();
  const order: string[] = [];
  const remove = scheduler.add(FramePriority.PostCamera, () => {
    order.push("original");
    remove();
    scheduler.add(FramePriority.PostCamera, () => order.push("replacement"));
  });

  scheduler.runAll(frame);
  expect(order).toEqual(["original"]);
  remove();
  scheduler.runAll(frame);
  expect(order).toEqual(["original", "replacement"]);
});
