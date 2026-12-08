import type { Camera, Scene, WebGLRenderer } from "three";
import { FramePriority, type FrameStage } from "./framePriority";

/** What every frame callback gets: computed once per frame. */
export interface FrameContext {
  /** Seconds since the previous frame, capped so a stalled or hidden page
   *  resumes rather than fast-forwarding (see mountEngineCanvas). */
  delta: number;
  /** Seconds the renderer has run, not counting time the page was hidden. */
  elapsed: number;
  /** Frame counter, incremented once per rendered frame. */
  frame: number;
  /** The camera this frame renders through: the command circuit's
   *  orthographic rig while it's open, otherwise the perspective camera. */
  camera: Camera;
  renderer: WebGLRenderer;
  scene: Scene;
}

export type FrameCallback = (frame: FrameContext) => void;

const STAGES: readonly FrameStage[] = [
  ...new Set(Object.values(FramePriority)),
].sort((a, b) => a - b);

interface Subscription {
  sequence: number;
  callback: FrameCallback;
}

interface StageBatch {
  stage: FrameStage;
  run: (callbacks: () => void) => void;
}

/**
 * Runs frame callbacks stage by stage, and within a stage in the order
 * they were added. A callback added while its stage runs starts with the
 * next run; a removed one never runs again, even later in the same pass
 * (an earlier callback may have disposed what it updates).
 */
export class FrameScheduler {
  private readonly callbacks = new Map<FrameStage, Set<Subscription>>();
  private sequence = 0;

  /** Every stage, lowest first. */
  static readonly stages = STAGES;

  add(stage: FrameStage, callback: FrameCallback): () => void {
    let subscriptions = this.callbacks.get(stage);
    if (!subscriptions) {
      subscriptions = new Set();
      this.callbacks.set(stage, subscriptions);
    }
    const subscription = { sequence: ++this.sequence, callback };
    subscriptions.add(subscription);
    return () => {
      if (subscriptions.delete(subscription) && !subscriptions.size)
        this.callbacks.delete(stage);
    };
  }

  run(stage: FrameStage, frame: FrameContext): void {
    const subscriptions = this.callbacks.get(stage);
    if (!subscriptions) return;
    // The Set preserves registration order and skips removals during a pass.
    // Stop before any new subscriptions added by the callbacks in this run.
    const sequence = this.sequence;
    for (const subscription of subscriptions) {
      if (subscription.sequence > sequence) break;
      subscription.callback(frame);
    }
  }

  /** Every stage in order, as one frame. */
  runAll(frame: FrameContext, batch?: StageBatch): void {
    for (const stage of STAGES) {
      if (batch?.stage === stage && this.callbacks.has(stage))
        batch.run(() => this.run(stage, frame));
      else this.run(stage, frame);
    }
  }
}
