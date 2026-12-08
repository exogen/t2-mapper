import { Color, DataUtils, type Box3, type DataTexture } from "three";
import { collisionState } from "../collision/collisionContext";
import { terrainGroundSamplers } from "./foliageGround";
import { FramePriority } from "./framePriority";
import type { GameEngine } from "./gameEngine";
import type { createInteriorSurface } from "./interiorSurface";
import {
  bakeInteriorTerrainContact,
  invalidContactHeight,
  paintInteriorTerrainContact,
  traceInteriorTerrainContacts,
  type InteriorTerrainContactPatch,
} from "./interiorTerrainContact";
import { terrainContactCaptures } from "./terrainContactCapture";

type InteriorSurface = ReturnType<typeof createInteriorSurface>;
const lastBakeFrame = new WeakMap<GameEngine, number>();
const activeCapture = new WeakSet<GameEngine>();
const capturedColor = Uint16Array.from({ length: 256 }, (_, i) => {
  const value = i / 255;
  return DataUtils.toHalfFloat(
    new Color(value, value, value).convertSRGBToLinear().r,
  );
});
function applyCapturedColor(texture: DataTexture, capture: Uint8Array) {
  const data = texture.image.data as Uint16Array;
  let covered = false;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== invalidContactHeight && capture[i + 3] > 0) {
      covered = true;
      break;
    }
  }
  if (!covered) return false;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === invalidContactHeight) continue;
    if (capture[i + 3] === 0) {
      data[i + 3] = invalidContactHeight;
      continue;
    }
    data[i] = capturedColor[capture[i]];
    data[i + 1] = capturedColor[capture[i + 1]];
    data[i + 2] = capturedColor[capture[i + 2]];
  }
  return true;
}

// Build a patch on approach, then retain it through camera passes. Collision
// and texture ownership tell us when the heightfield or its paint changes.
export function installInteriorTerrainContact(
  engine: GameEngine,
  surfaces: readonly InteriorSurface[],
  bounds: Box3,
  fixtures: ReadonlySet<string>,
) {
  const candidates = surfaces.filter(
    ({ material }) =>
      material.outsideVisible &&
      !material.transparent &&
      !material.alphaTest &&
      !fixtures.has(material.resourcePath) &&
      !/(?:^|[\\/])(?:null|origin|trigger|forcefield)(?:\.[^/\\]+)?$/i.test(
        material.resourcePath,
      ),
  );
  if (!candidates.length) return;

  const meshes = candidates.map(({ mesh }) => mesh);
  let terrain: ReturnType<typeof collisionState>["terrain"] | undefined;
  let groundSource: ReturnType<typeof terrainGroundSamplers.get>;
  let contact:
    | ReturnType<typeof traceInteriorTerrainContacts<(typeof meshes)[number]>>
    | undefined;
  let texture: DataTexture | undefined;
  let built = false;
  let lastAppearance: ReturnType<typeof terrainContactCaptures.get>;
  let lastRevision: string | undefined;
  let retriedCapture = false;
  let pending: InteriorTerrainContactPatch | undefined;
  let blended: InteriorSurface[] = [];
  const clear = () => {
    for (const surface of blended) surface.setTerrainContact(undefined);
    blended = [];
    texture?.dispose();
    texture = undefined;
    built = false;
    retriedCapture = false;
    pending = undefined;
  };

  const stop = engine.scheduler.add(FramePriority.PostCamera, (frame) => {
    const nextTerrain = collisionState().terrain;
    const nextSource = terrainGroundSamplers.get(engine);
    if (nextTerrain !== terrain || nextSource !== groundSource) {
      if (nextTerrain !== terrain) contact = undefined;
      const hadPatch = Boolean(texture);
      clear();
      terrain = nextTerrain;
      groundSource = nextSource;
      if (hadPatch) engine.invalidate();
    }
    if (
      !terrain ||
      !groundSource ||
      bounds.distanceToPoint(frame.camera.position) > 72
    )
      return;
    const appearance = terrainContactCaptures.get(engine);
    const revision = appearance?.revision();
    if (appearance === lastAppearance && revision === lastRevision) {
      if (built) return;
    } else {
      built = false;
      retriedCapture = false;
    }
    const ground = groundSource();
    if (!ground.hasPaint) return;
    const { segments, meshes: touched } = (contact ??=
      traceInteriorTerrainContacts(meshes));
    if (!segments.length) return;
    if (activeCapture.has(engine)) return;
    // Multiple buildings can enter range at once. Limit GPU readback and
    // height/paint rasterization to one patch per rendered frame.
    if (lastBakeFrame.get(engine) === frame.frame) {
      engine.invalidate();
      return;
    }
    lastBakeFrame.set(engine, frame.frame);
    lastAppearance = appearance;
    lastRevision = revision;

    const patch = bakeInteriorTerrainContact(segments);
    built = true;
    if (!patch) return;
    const { width, height } = patch.texture.image;
    const capture = appearance?.capture(frame, patch.bounds, width, height);
    const bind = (pixels?: Uint8Array) => {
      const lit = pixels ? applyCapturedColor(patch.texture, pixels) : false;
      if (!lit) paintInteriorTerrainContact(patch, ground);
      const previous = texture;
      texture = patch.texture;
      const uniforms = {
        interiorContactMap: { value: texture },
        interiorContactBounds: { value: patch.bounds },
        interiorContactHeights: { value: patch.heights },
        interiorContactLit: { value: Number(lit) },
      };
      blended = candidates.filter(({ mesh }) => touched.has(mesh));
      for (const surface of blended) surface.setTerrainContact(uniforms);
      previous?.dispose();
      engine.invalidate();
    };
    if (capture) {
      pending = patch;
      activeCapture.add(engine);
      const finish = (pixels?: Uint8Array) => {
        activeCapture.delete(engine);
        if (pending !== patch) {
          patch.texture.dispose();
          engine.invalidate();
          return;
        }
        pending = undefined;
        if (
          collisionState().terrain !== nextTerrain ||
          terrainGroundSamplers.get(engine) !== nextSource ||
          terrainContactCaptures.get(engine) !== appearance ||
          appearance?.revision() !== revision
        ) {
          patch.texture.dispose();
          built = false;
          engine.invalidate();
          return;
        }
        bind(pixels);
      };
      void capture.then(finish, () => finish());
      return;
    }
    if (appearance && !retriedCapture) {
      // The main view may still need to initialize its shadow atlas.
      patch.texture.dispose();
      retriedCapture = true;
      built = false;
      engine.invalidate();
      return;
    }
    bind();
  });

  return () => {
    stop();
    clear();
  };
}
