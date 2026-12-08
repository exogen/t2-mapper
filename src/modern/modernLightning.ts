import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  MathUtils,
  Mesh,
  ShaderMaterial,
  type Texture,
  Vector2,
  Vector3,
  Vector4,
} from "three";
import { timelineRandom } from "../stream/timelineRandom";
import { torqueVecToThree } from "../scene/coordinates";
import {
  lightningDrawColor,
  LightningStrikeSimulation,
  MAX_LIGHTNING_AFTERGLOW,
} from "../weather/lightning";
import type {
  LightningConfig,
  LightningStrike,
  WeatherPoint,
} from "../weather/types";

interface ChannelPoint {
  p: Vector3;
  /** Arrival of the stepped leader, from cloud (0) to contact (1). */
  progress: number;
  /** Distance along a side leader, in units of cloud-to-impact height. */
  travel?: number;
}

function subdivide(
  a: ChannelPoint,
  b: ChannelPoint,
  levels: number,
  random: () => number,
  out: ChannelPoint[],
) {
  if (!levels) {
    out.push(b);
    return;
  }
  const p = a.p.clone().lerp(b.p, 0.5);
  const spread = a.p.distanceTo(b.p) * 0.32;
  p.x += (random() - 0.5) * spread;
  p.z += (random() - 0.5) * spread;
  p.y += (random() - 0.5) * spread * 0.65;
  const middle = {
    p,
    progress: (a.progress + b.progress) / 2,
    travel: ((a.travel ?? 0) + (b.travel ?? 0)) / 2,
  };
  subdivide(a, middle, levels - 1, random, out);
  subdivide(middle, b, levels - 1, random, out);
}

// Travel is measured in cloud-to-impact heights. The sky samples the same
// handoff and recoil clock as the ribbon shader at each major fork junction.
const FORK_TRAVEL_TIME = 0.2;
const RECOIL_HANDOFF_SCALE = 1.6;
const RECOIL_DELAY = 0.076;
const RECOIL_TRAVEL_TIME = 0.12;
const STROKE_STRENGTH = [1, 0.74, 0.54] as const;
const TRACE_STRENGTH = [1, 0.86, 0.73] as const;
const STROKE_DECAY = [0.065, 0.06, 0.068] as const;

interface LightningPulse {
  source: "channel" | "fork" | "cloud";
  entry: number;
  start: number;
  strength: number;
  rise: number;
  duration: number;
}

function stroke(age: number, start: number, decay: number) {
  const t = age - start;
  return t < 0 ? 0 : (1 - Math.exp(-t / 0.003)) * Math.exp(-t / decay);
}

// A smooth profile along arc length survives both camera moves and restrikes.
// Each ribbon gets independent broad hot sections and finer fluctuations.
function sampleProfile(knots: number[], fraction: number) {
  const position = fraction * (knots.length - 1);
  const i = Math.min(Math.floor(position), knots.length - 2);
  const t = position - i;
  return knots[i] + (knots[i + 1] - knots[i]) * t * t * (3 - 2 * t);
}

const vertexShader = /* glsl */ `
  attribute vec3 tangentLine;
  // Radius, leader progress, filament brightness, stroke (major paths use -1-index).
  attribute vec4 channel;
  attribute float filamentEnergy;
  // Stroke mask, travel from trunk, fork preference (-early/+late), handoff time.
  attribute vec4 route;
  uniform vec4 motionOrigin;
  uniform vec3 channelPose;
  uniform vec3 strokeStarts, coolingEnvelope, coolingSheath;
  uniform vec2 channelSurge; // Conducting stroke bit and current pulse strength.
  uniform float age, viewportHeight, leaderDuration, inverseTrunkWidth, inverseContactRadius;
  varying vec3 vChannel;
  varying vec4 vEmission;
  varying float vDistance, vPixel;
  vec3 discharge(float onset, float lineEnergy, float tail, float sheath) {
    float since = age - onset;
    float t = max(0., since);
    float front = smoothstep(0., 0.0035, since - (1. - channel.y) * 0.005);
    float hot = front * (1.65 * exp(-t * 13.) + 0.67 * (1. - smoothstep(0.09, 0.24, t)));
    // The outer glow fades first. A dimmer column stays on the same path.
    // Deposited light modestly slows cooling; each section fades continuously.
    float heat = lineEnergy / (1. + lineEnergy);
    float halfLife = mix(0.26, 0.46, heat);
    return vec3(hot, tail*exp2(-t/halfLife), sheath);
  }
  void main() {
    vec3 p = position;
    bool major = channel.w < 0.;
    vec3 local = (position - motionOrigin.xyz) / max(0.0001, abs(motionOrigin.w));
    float h = clamp(local.y * sign(motionOrigin.w), 0., 1.);
    // Brief changes of course around the leaders. The cooled trace then holds
    // its final pose. World coordinates keep both sides of a junction together.
    int owner = int(major ? -1.-channel.w : channel.w);
    float pose = channelPose[owner];
    float k = 19.*local.y + 4.*local.x - 3.*local.z;
    vec2 wander = vec2(sin(k + pose), cos(1.21*k - pose))
      + 0.31*vec2(sin(2.65*k - pose), cos(2.32*k + pose));
    p.xz += wander * abs(motionOrigin.w) * (0.035*h*(1.-h));
    if (route.w > 0.) {
      // The outer bends take a nearby route when the fork lights again.
      // Travel is zero at the trunk and continuous through fork junctions.
      float t = age - strokeStarts[owner] - ${FORK_TRAVEL_TIME}*route.y;
      float handoff = route.w;
      float turn = smoothstep(handoff-0.018, handoff+0.004, t)
                 - 1.65*smoothstep(${RECOIL_HANDOFF_SCALE}*handoff+0.054, ${RECOIL_HANDOFF_SCALE}*handoff+0.073, t);
      // Shift neighbouring points together. A spatial wave amplified by
      // distance along the fork could wrap its outer sections into loops.
      float bearing = 103.*handoff + 2.4*float(owner) + 0.35*route.z;
      vec3 offset = vec3(cos(bearing), 0.32*sin(1.9*bearing), sin(bearing));
      float flex = min(5., 0.020*abs(motionOrigin.w)) * smoothstep(0., 0.20, route.y);
      p += offset * flex * (turn + 0.35*sin(pose+bearing));
    }
    float phase = channel.y * 37. + channel.w * 9.;
    float warmth = 0.5 + 0.34*sin(phase) + 0.16*sin(phase*2.43);
    float radius = channel.x * (0.10 + 0.82 * filamentEnergy);
    float brightness = channel.z * filamentEnergy;
    // Emitted light across the channel, before projection or pixel filtering.
    float lineEnergy = (radius * inverseTrunkWidth) * brightness;
    float leader = 0.;
    vec3 emission = vec3(0.);
    int mask = int(route.x);
    for (int i=0; i<3; i++) {
      if ((mask & (1 << i)) == 0) continue;
      float onset = strokeStarts[i];
      float leaderStart = max(0., onset - leaderDuration);
      float advance = (age - leaderStart) / max(0.0001, onset - leaderStart);
      float front = smoothstep(channel.y - 0.035, channel.y + 0.001, advance);
      float extension = major ? 1. : smoothstep(-0.025, 0.007, age - onset - ${FORK_TRAVEL_TIME}*route.y);
      float strength = vec3(${TRACE_STRENGTH.join(", ")})[i];
      vec3 light = discharge(onset, strength*lineEnergy, coolingEnvelope[i], coolingSheath[i]);
      if (route.w > 0.) {
        // Run current along the common stem, first into one tip, then into
        // its neighbour. The handoff travels outwards from their junction.
        float t = age - onset - ${FORK_TRAVEL_TIME}*route.y;
        float handoff = route.w;
        float early = extension * (1.-smoothstep(handoff-0.009, handoff+0.016, t));
        float nextFront = smoothstep(handoff-0.008, handoff+0.008, t);
        float late = nextFront * (1.-smoothstep(handoff+0.035, handoff+0.075, t));
        // A short reillumination runs back along the fading outer arm
        // while the main stroke still carries current.
        float backTime = age - onset - (${RECOIL_HANDOFF_SCALE}*handoff+${RECOIL_DELAY}) + ${RECOIL_TRAVEL_TIME}*route.y;
        float back = smoothstep(0., 0.012, backTime) * (1.-smoothstep(0.028, 0.070, backTime));
        early = max(early, back);
        // A restrike carrying current through this fork can choose its other tip first.
        float tip = i == owner ? route.z : -route.z;
        float activity = mix(max(early,late), tip < 0. ? early : late, abs(tip));
        float reached = mix(extension, tip > 0. ? nextFront : extension, abs(tip));
        light.x = activity * max(2.4*light.x, 5.5*max(late,back));
        light.yz *= reached * (0.38 + 0.62*activity);
        extension = activity;
      } else {
        light *= extension;
      }
      leader = max(leader, strength*extension*front*0.48*exp(-max(0.,age-onset)*17.));
      emission = max(emission, strength*light);
    }
    // A return surge retraces one connected major channel, including any
    // shared section below its junction. The cooling trace persists between pulses.
    if (major && (mask & int(channelSurge.x)) != 0)
      emission.x += 2.1 * channelSurge.y;
    emission.yz *= 0.70 + 0.30*warmth;
    if (route.w > 0.) radius *= 1. + 0.32*min(1., emission.x);
    vEmission = vec4(leader, emission) * brightness;
    vec4 view = modelViewMatrix * vec4(p, 1.);
    vec3 tangent = mat3(modelViewMatrix) * tangentLine;
    vec3 across = cross(tangent, view.xyz);
    across /= max(length(across), 0.00001);
    float pixel = max(0.0001, -2. * view.z / (projectionMatrix[1][1] * viewportHeight));
    // Leave room for the low-intensity tail of the optical spread. Subpixel
    // forks get enough raster coverage to sample, carrying only their share of light.
    float sampledRadius = max(radius, 1.15 * pixel);
    vPixel = pixel / sampledRadius;
    vEmission *= radius / sampledRadius;
    // Each cross section has three indexed vertices: left, centre, right.
    float acrossChannel = 3.6 * float(gl_VertexID % 3 - 1);
    view.xyz += across * acrossChannel * sampledRadius;
    // Interpolate distance along the drawn channel, even across a long final segment.
    float contactDistance = inverseContactRadius > 0. ? length(p-motionOrigin.xyz)*inverseContactRadius : 1.;
    vChannel = vec3(acrossChannel, channel.y, contactDistance);
    vDistance = length(view.xyz);
    gl_Position = projectionMatrix * view;
    // Emissive channels are visible through haze beyond the terrain far
    // plane. Opaque geometry still occludes them through the depth test.
    gl_Position.z = min(gl_Position.z, gl_Position.w * 0.999999);
  }
`;

const fragmentShader = /* glsl */ `
  uniform float fogRange;
  uniform vec3 hotColor, strikeColor, fadeColor;
  uniform sampler2D boltTexture;
  uniform bool hasTexture;
  varying vec3 vChannel;
  varying vec4 vEmission;
  varying float vDistance, vPixel;
  // Approximate a pixel-filtered Gaussian, preserving line energy when a
  // thin filament projects to less than one pixel.
  float profile(float x, float width, float pixel) {
    float variance = width * width + pixel * pixel / 6.;
    return width * inversesqrt(variance) * exp(-x*x/variance);
  }
  void main() {
    float t = vChannel.y;
    vec3 tint = vec3(1.), glowTint = vec3(1.);
    float envelope = 1., glowEnvelope = 1., center = 0.;
    if (hasTexture) {
      // Read the artist's cross section at a coarse mip. The filament below
      // has its own continuous, pixel-filtered profile at any magnification.
      vec2 size = vec2(textureSize(boltTexture, 0));
      vec2 uv = vec2(t * 18., clamp(0.5 - 0.5 * vChannel.x, 0., 1.));
      vec2 footprint = fwidth(uv) * size;
      float lod = log2(max(1., max(max(footprint.x, footprint.y), size.y / 24.)));
      vec4 paint = textureLod(boltTexture, uv, lod);
      vec4 left = textureLod(boltTexture, vec2(uv.x, 0.75), lod);
      vec4 right = textureLod(boltTexture, vec2(uv.x, 0.25), lod);
      vec4 axis = textureLod(boltTexture, vec2(uv.x, 0.5), lod);
      center = 0.24 * (right.a - left.a) * sin(3.14159 * t);
      tint = paint.rgb;
      envelope = paint.a;
      // Light scattered beyond the painted edge comes from the luminous
      // column. A transparent border should not cut off its halo.
      glowEnvelope = (left.a + 2.*axis.a + right.a) * 0.25;
      glowTint = (left.rgb*left.a + 2.*axis.rgb*axis.a + right.rgb*right.a) / max(0.001, 4.*glowEnvelope);
    }
    float x = abs(vChannel.x - center);
    float pixel = vPixel;
    float core = profile(x, 0.30, pixel);
    float sheath = profile(x, 0.65, pixel);
    // Slightly different RGB spread gives the halo a coloured outer edge.
    // Its energy falls away with each fork and with the return stroke.
    vec3 halo = vec3(profile(x,1.55,pixel),profile(x,1.36,pixel),profile(x,1.78,pixel));
    halo *= 1. - smoothstep(2.8, 3.6, x);
    vec3 live = vEmission.y * (hotColor * tint * envelope * 1.65 * core
      + strikeColor * glowTint * glowEnvelope * (0.64 * sheath + 0.15 * halo));
    live += vEmission.x * (strikeColor * core + fadeColor * sheath * 0.35) * tint * envelope;
    vec3 residual = vEmission.z * fadeColor * core * core
      + vEmission.w * (0.24 * strikeColor * core + 0.52 * fadeColor * sheath);
    residual *= tint * envelope;
    float contact = 1. - smoothstep(0., 1., vChannel.z);
    float radiance = max(residual.r, max(residual.g, residual.b));
    vec3 attachment = mix(vec3(1.,.56,.24), vec3(1.,.96,.86), contact*contact);
    residual = mix(residual, radiance * attachment, .96 * contact);
    float transmission = exp(-vDistance * fogRange);
    float emergence = smoothstep(0., 0.025, t);
    gl_FragColor = vec4((live + residual) * emergence * transmission, 1.);

  }
`;

function toWorld(point: WeatherPoint) {
  return torqueVecToThree(point, new Vector3());
}

interface Ribbon {
  points: ChannelPoint[];
  radius: number;
  brightness: number;
  taper: boolean;
  strokeIndex: number;
  fork?: { splitTravel: number; tip: number; handoff: number; mask: number };
}

function buildChannelGeometry(
  ribbons: Ribbon[],
  profileRandom: () => number,
  trunkMask: (strokeIndex: number, progress: number) => number,
) {
  const stride = 15;
  const sections = ribbons.reduce(
    (count, ribbon) => count + ribbon.points.length,
    0,
  );
  const vertexCount = sections * 3;
  const vertices = new Float32Array(vertexCount * stride);
  const Index = vertexCount > 65535 ? Uint32Array : Uint16Array;
  const indices = new Index((sections - ribbons.length) * 12);
  const tangent = new Vector3();
  let vertex = 0,
    index = 0;
  for (const {
    points,
    radius,
    brightness,
    taper,
    strokeIndex,
    fork,
  } of ribbons) {
    const distances = [0];
    for (let i = 1; i < points.length; i++)
      distances.push(
        distances[i - 1] + points[i].p.distanceTo(points[i - 1].p),
      );
    const length = Math.max(1e-6, distances[distances.length - 1]);
    const broad = Array.from({ length: taper ? 4 : 9 }, profileRandom);
    const fine = Array.from({ length: taper ? 7 : 24 }, profileRandom);
    // Transport the billboard across fine zigzags. Turning its full halo at
    // every sub-metre bend would fold triangles across the luminous core.
    const tangentSpan = 9 * radius;
    let lo = 0,
      hi = 1;
    for (let i = 0; i < points.length; i++) {
      const { p, progress } = points[i];
      while (lo + 1 < i && distances[lo + 1] <= distances[i] - tangentSpan)
        lo++;
      while (
        hi + 1 < points.length &&
        distances[hi] < distances[i] + tangentSpan
      )
        hi++;
      tangent.subVectors(points[hi].p, points[lo].p).normalize();
      const fraction = distances[i] / length;
      const heat = sampleProfile(broad, fraction);
      const energy =
        0.34 +
        0.45 * heat +
        0.78 * heat * heat +
        0.34 * sampleProfile(fine, fraction);
      const w = radius * (taper ? 1 - 0.78 * fraction : 1 + 0.22 * fraction);
      // Anchor the emissive ridge to the actual path even where a wide halo
      // changes radius abruptly at a bend.
      const mask = taper
        ? (fork?.mask ?? 1 << strokeIndex)
        : trunkMask(strokeIndex, progress);
      const intensity = brightness * (taper ? 1 - 0.5 * fraction : 1);
      const owner = taper ? strokeIndex : -1 - strokeIndex;
      const travel = points[i].travel ?? 0;
      const tip = fork
        ? fork.tip * MathUtils.smoothstep(travel - fork.splitTravel, 0, 0.018)
        : 0;
      // The three billboard vertices share their attributes. gl_VertexID
      // selects the edge in the shader.
      const offset = vertex * stride;
      vertices.set(
        [
          p.x,
          p.y,
          p.z,
          tangent.x,
          tangent.y,
          tangent.z,
          w,
          progress,
          intensity,
          owner,
          energy,
          mask,
          travel,
          tip,
          fork?.handoff ?? 0,
        ],
        offset,
      );
      vertices.copyWithin(offset + stride, offset, offset + stride);
      vertices.copyWithin(offset + 2 * stride, offset, offset + stride);
      if (i) {
        for (let j = vertex; j <= vertex + 1; j++) {
          indices.set([j - 3, j - 2, j, j, j - 2, j + 1], index);
          index += 6;
        }
      }
      vertex += 3;
    }
  }

  const geometry = new BufferGeometry();
  const buffer = new InterleavedBuffer(vertices, stride);
  geometry.setAttribute(
    "position",
    new InterleavedBufferAttribute(buffer, 3, 0),
  );
  geometry.setAttribute(
    "tangentLine",
    new InterleavedBufferAttribute(buffer, 3, 3),
  );
  geometry.setAttribute(
    "channel",
    new InterleavedBufferAttribute(buffer, 4, 6),
  );
  geometry.setAttribute(
    "filamentEnergy",
    new InterleavedBufferAttribute(buffer, 1, 10),
  );
  geometry.setAttribute("route", new InterleavedBufferAttribute(buffer, 4, 11));
  geometry.setIndex(new BufferAttribute(indices, 1));
  return geometry;
}

/** Three seeded leaders and their shared return paths, uploaded once per event. */
export function createModernLightning(
  event: LightningStrike,
  impact: WeatherPoint,
  reusableMaterial?: ShaderMaterial,
  contactRadius = 0,
) {
  const random = timelineRandom(event.id, event.time, ...impact, 71);
  const profileRandom = timelineRandom(event.id, event.time, ...impact, 83);
  const bolts = LightningStrikeSimulation.fromEvent(event, impact).bolts.sort(
    (a, b) => a.renderTime - b.renderTime,
  );
  const starts = bolts.map((bolt) => bolt.renderTime);
  const [first, second, third] = starts;
  const pulses: LightningPulse[] = [];
  // Let the three authored strokes read first. Occasionally one channel
  // conducts again after a visible lull, and more rarely a second time.
  const surgeRandom = timelineRandom(event.id, event.time, ...impact, 211);
  const surgeStroke = Math.floor(3 * surgeRandom());
  if (surgeRandom() < 0.38) {
    const surge: LightningPulse = {
      source: "channel",
      entry: surgeStroke,
      start:
        Math.max(starts[surgeStroke] + 0.09, third + 0.045) +
        0.045 * surgeRandom(),
      strength: STROKE_STRENGTH[surgeStroke] * (0.44 + 0.18 * surgeRandom()),
      rise: 0.006,
      duration: 0.059,
    };
    pulses.push(surge);
    if (surgeRandom() < 0.18)
      pulses.push({
        ...surge,
        start: surge.start + 0.084 + 0.04 * surgeRandom(),
        strength: 0.55 * surge.strength,
        duration: 0.051,
      });
  }
  const end = toWorld(impact);
  const primary = bolts[0].primary;
  const cloud = toWorld(primary.major[0].point);
  const layoutRandom = timelineRandom(event.id, event.time, ...impact, 101);
  const widthScale = 0.44 + 0.42 * layoutRandom() ** 2;
  const grounded = 1 + Math.floor(layoutRandom() * 3);
  const trunkFor = [0, 1, 2];
  const height = Math.abs(cloud.y - end.y);
  const ribbons: Ribbon[] = [];
  const authoredWidth = Math.max(0, event.config.strikeWidth);
  // A later bolt can enter an earlier channel partway down. Only that
  // downstream section conducts both strokes.
  const sharedFrom = bolts.map(() => [Infinity, Infinity, Infinity]);
  function trunkMask(strokeIndex: number, progress: number) {
    let mask = 1 << strokeIndex;
    const joins = sharedFrom[strokeIndex];
    for (let i = 0; i < joins.length; i++)
      if (progress >= joins[i]) mask |= 1 << i;
    return mask;
  }
  // Pin the large bends to the native path. Inside each span, a stepped
  // leader can take a sideways elbow before heading for the next anchor.
  const bendRandom = timelineRandom(event.id, event.time, ...impact, 97);
  const paths = bolts.map(({ primary }) => {
    const nodes = primary.minor.flatMap((segment, i) => {
      const first = toWorld(segment[0].point);
      const last = toWorld(segment[segment.length - 1].point);
      const reach = first.distanceTo(last) * (0.07 + 0.19 * bendRandom());
      const heading = bendRandom() * 2 * Math.PI;
      const elbow = 0.25 + 0.5 * bendRandom();
      const offset = new Vector3(
        Math.cos(heading) * reach,
        0,
        Math.sin(heading) * reach,
      );
      const bent = segment.map((node, j) => {
        const t = j / (segment.length - 1);
        return toWorld(node.point).addScaledVector(
          offset,
          Math.min(t / elbow, (1 - t) / (1 - elbow)),
        );
      });
      return i ? bent.slice(1) : bent;
    });
    const trunk: ChannelPoint[] = [];
    for (const [i, p] of nodes.entries()) {
      const next = { p, progress: i / (nodes.length - 1) };
      if (i) subdivide(trunk[trunk.length - 1], next, 2, random, trunk);
      else trunk.push(next);
    }
    return trunk;
  });
  // Represent the luminous length of the channel with one shadowed source.
  // The upper half also lights slopes beyond the ridge around the impact.
  const lightNode = Math.round((paths[0].length - 1) * 0.4);
  const lights = paths.map((path) => path[lightNode].p);
  for (let i = grounded; i < 3; i++) {
    const parentIndex = Math.floor(layoutRandom() * grounded);
    trunkFor[i] = parentIndex;
    const parent = paths[parentIndex],
      child = paths[i];
    // With two forks on one path, reserve different bands for their junctions.
    const band = grounded === 1 ? (i === 1 ? 0.31 : 0.63) : 0.38;
    const join = Math.floor(
      (child.length - 1) *
        (band + layoutRandom() * (grounded === 1 ? 0.18 : 0.32)),
    );
    const correction = parent[join].p.clone().sub(child[join].p);
    const middle = Math.floor(join / 2);
    const outward = child[middle].p.clone().sub(parent[middle].p);
    outward.y = 0;
    if (outward.lengthSq() < 0.001) {
      const angle = layoutRandom() * Math.PI * 2;
      outward.set(Math.cos(angle), 0, Math.sin(angle));
    }
    outward.setLength(height * (0.046 + 0.054 * layoutRandom()));
    for (let j = 1; j < join; j++) {
      const t = j / join;
      child[j].p
        .addScaledVector(correction, t * t * (3 - 2 * t))
        .addScaledVector(outward, Math.sin(Math.PI * t));
    }
    child.length = join + 1;
    child[join] = parent[join];
    sharedFrom[parentIndex][i] = parent[join].progress;
    lights[i] = (join <= lightNode ? parent : child)[lightNode].p;
  }
  const width = authoredWidth * widthScale;
  paths.forEach((points, i) =>
    ribbons.push({
      points,
      radius: width * (i === 0 ? 1 : 0.71 + 0.16 * layoutRandom()),
      brightness: 1,
      taper: false,
      strokeIndex: i,
    }),
  );

  // A laterally advancing leader changes direction in steps. The large turns
  // set the silhouette; smaller irregularities break up each straight run.
  function lateral(
    root: ChannelPoint,
    length: number,
    heading: number,
    descent: number,
    endDescent = descent,
  ) {
    const path = [root];
    let last = root;
    const steps = Math.max(4, Math.round((26 * length) / Math.max(1, height)));
    const sweep = (random() - 0.5) * 1.7;
    let turn = 0;
    for (let i = 0; i < steps; i++) {
      // Keep advancing along the launch bearing as individual steps zigzag.
      turn = MathUtils.clamp(
        0.72 * turn + (random() - 0.5) * 1.25 + sweep / steps,
        -1.2,
        1.2,
      );
      const angle = heading + turn;
      const slope = MathUtils.lerp(descent, endDescent, i / (steps - 1));
      const step = (length * (0.7 + 0.6 * random())) / steps;
      const p = new Vector3(
        last.p.x + Math.cos(angle) * step,
        last.p.y - step * (slope + (random() - 0.5) * 0.78),
        last.p.z + Math.sin(angle) * step,
      );
      const next = {
        p,
        progress: Math.min(1, last.progress + step / Math.max(1, height)),
        travel: (last.travel ?? 0) + step / Math.max(1, height),
      };
      subdivide(last, next, 2, random, path);
      last = next;
    }
    return path;
  }
  function headingAt(path: ChannelPoint[], i: number) {
    const a = path[i - 1].p,
      b = path[i + 1].p;
    return Math.atan2(b.z - a.z, b.x - a.x);
  }
  const bearing = random() * Math.PI * 2;
  // One longer arm splits again near its tip. The other clusters are short
  // enough to leave open sky along most of the conducting path.
  const longGroup = Math.floor(random() * 2);
  const forkRandom = timelineRandom(event.id, event.time, ...impact, 149);
  const sideLeaders: Ribbon[] = [];
  for (let group = 0; group < 3; group++) {
    const trunk = paths[group];
    const fraction = 0.14 + group * 0.28 + random() * 0.12;
    const rootIndex = Math.floor(fraction * (trunk.length - 1));
    const direction = bearing + group * 2.4 + (random() - 0.5) * 0.9;
    const count = random() < 0.65 ? 2 : 1;
    for (let j = 0; j < count; j++) {
      const root = trunk[rootIndex + j * (2 + Math.floor(random() * 3))];
      const heading = direction + j * (0.55 + random() * 0.65);
      const longArm = group === longGroup && !j;
      const reach =
        (height *
          (longArm ? 0.26 + 0.11 * random() : 0.095 + 0.072 * random())) /
        (1 + j * 0.55);
      const climbs = group === (longGroup + 1) % 3 || j > 0;
      const path = lateral(
        root,
        reach,
        heading,
        0.12 + random() * 0.34 - (climbs ? 0.68 : 0),
      );
      const strokeIndex = group;
      const stemRadius = width * (longArm ? 0.44 : 0.25 + random() * 0.1);
      const stemPower = longArm ? 0.88 : 0.66;
      const split = Math.floor((path.length - 1) * (0.32 + random() * 0.22));
      const fork = {
        splitTravel: path[split].travel!,
        tip: forkRandom() < 0.5 ? -1 : 1,
        handoff: 0.039 + 0.047 * forkRandom(),
        mask: trunkMask(group, root.progress),
      };
      // The largest fork in each cluster contributes a small flash to its
      // cloud bank, including when a later stroke reuses the shared channel.
      if (j === 0) {
        for (let i = group; i < starts.length; i++) {
          if (!(fork.mask & (1 << i))) continue;
          const strength = STROKE_STRENGTH[i] * (longArm ? 0.23 : 0.13);
          pulses.push(
            {
              source: "fork",
              entry: group,
              start:
                starts[i] + fork.handoff + FORK_TRAVEL_TIME * fork.splitTravel,
              strength,
              rise: 0.009,
              duration: 0.068,
            },
            {
              source: "fork",
              entry: group,
              start:
                starts[i] +
                RECOIL_HANDOFF_SCALE * fork.handoff +
                RECOIL_DELAY -
                RECOIL_TRAVEL_TIME * fork.splitTravel,
              strength: strength * 0.66,
              rise: 0.012,
              duration: 0.07,
            },
          );
        }
      }
      const sibling = { ...fork, tip: -fork.tip };
      const stem = {
        points: path,
        radius: stemRadius,
        brightness: stemPower,
        taper: true,
        strokeIndex,
        fork,
      };
      ribbons.push(stem);
      if (j === 0) sideLeaders.push(stem);
      const splitHeading = headingAt(path, split);
      const sign = random() < 0.5 ? -1 : 1;
      const twig = lateral(
        path[split],
        reach * (0.4 + 0.18 * random()),
        splitHeading + sign * (0.38 + random() * 0.67),
        0.15 + random() * 0.36 - (climbs ? 0.3 : 0.88),
      );
      ribbons.push({
        points: twig,
        radius: stemRadius * 0.64,
        brightness: stemPower * 0.82,
        taper: true,
        strokeIndex,
        fork: sibling,
      });
      if (longArm || (!j && random() < 0.7)) {
        const tipRoot = Math.floor((path.length - 1) * 0.74);
        const tip = lateral(
          path[tipRoot],
          reach * 0.26,
          headingAt(path, tipRoot) - sign * 0.69,
          -0.14,
        );
        ribbons.push({
          points: tip,
          radius: stemRadius * 0.34,
          brightness: stemPower * 0.55,
          taper: true,
          strokeIndex,
          fork,
        });
      }
      if (longArm) {
        const twigRoot = Math.floor((twig.length - 1) * 0.66);
        const tip = lateral(
          twig[twigRoot],
          reach * 0.22,
          headingAt(twig, twigRoot) + sign * 0.72,
          0.18,
        );
        ribbons.push({
          points: tip,
          radius: stemRadius * 0.25,
          brightness: stemPower * 0.43,
          taper: true,
          strokeIndex,
          fork: sibling,
        });
      }
    }
  }
  // Short upward streamers converge on the one resolved attachment.
  for (let i = 0; i < 3; i++) {
    const reach = Math.min(height * 0.035, width * (1.2 + random() * 3));
    const tip = end
      .clone()
      .add(
        new Vector3((random() - 0.5) * reach, reach, (random() - 0.5) * reach),
      );
    const path = [{ p: end, progress: 0.91 }];
    subdivide(path[0], { p: tip, progress: 0.99 }, 3, random, path);
    ribbons.push({
      points: path,
      radius: width * 0.2,
      brightness: 0.54,
      taper: true,
      strokeIndex: 0,
    });
  }

  // Taller strikes and wider cloud origins favour extra forks. Both
  // contributions level off so even a large storm can have a sparse strike.
  const radius = Math.max(0, event.config.boltStartRadius);
  const spread =
    (0.55 * height) / (height + 230) + (0.45 * radius) / (radius + 25);
  for (const stem of sideLeaders) {
    const roll = timelineRandom(
      event.id,
      event.time,
      ...impact,
      239,
      stem.strokeIndex,
    );
    const chance =
      (0.16 + 0.77 * spread) * (stem.strokeIndex === longGroup ? 1 : 0.72);
    if (height < 1 || roll() >= chance) continue;

    // Peel off a bend in a conducting arm. All descendants inherit its
    // stroke mask, handoff and accumulated travel at the actual junction.
    const at = Math.floor((stem.points.length - 1) * (0.32 + 0.34 * roll()));
    const root = stem.points[at];
    const side = roll() < 0.5 ? -1 : 1;
    const heading = headingAt(stem.points, at) + side * (0.27 + 0.65 * roll());
    const stemLength = stem.points[stem.points.length - 1].travel! * height;
    const reach =
      (0.72 * stemLength + height * (0.045 + 0.17 * spread)) *
      (0.83 + 0.56 * roll());
    const drop = Math.min(
      0.34 + 0.96 * roll(),
      (0.8 * Math.max(0, root.p.y - end.y)) / reach,
    );
    const descent = roll() < 0.32 ? -0.12 - 0.34 * roll() : drop;
    const arm = lateral(root, reach, heading, descent, 0.2 * descent);
    ribbons.push({
      ...stem,
      points: arm,
      radius: stem.radius * 0.62,
      brightness: stem.brightness * 0.82,
    });

    if (roll() < 0.38 + 0.4 * spread) {
      const split = Math.floor((arm.length - 1) * (0.38 + 0.27 * roll()));
      const tip = lateral(
        arm[split],
        reach * (0.29 + 0.27 * roll()),
        headingAt(arm, split) - side * (0.52 + 0.6 * roll()),
        -0.45 * descent,
      );
      ribbons.push({
        ...stem,
        points: tip,
        radius: stem.radius * 0.32,
        brightness: stem.brightness * 0.59,
      });
    }
  }

  // A cloud-side leader can merge high up. Place this smaller, descending
  // fork by height on a channel that actually reaches the impact.
  const lowRoll = timelineRandom(event.id, event.time, ...impact, 263);
  if (cloud.y > end.y + 1 && lowRoll() < 0.19 + 0.25 * spread) {
    const owner = Math.floor(lowRoll() * grounded);
    const trunk = paths[owner];
    const altitude = end.y + height * (0.15 + 0.2 * lowRoll());
    let at = trunk.length - 1;
    while (at > 0 && trunk[at].p.y < altitude) at--;
    const root = trunk[at];
    const outward = Math.atan2(root.p.z - end.z, root.p.x - end.x);
    const reach = Math.min(
      height * (0.085 + 0.07 * lowRoll() + 0.035 * spread),
      0.5 * (root.p.y - end.y),
    );
    const path = lateral(
      root,
      reach,
      outward + (lowRoll() - 0.5) * 1.7,
      0.4 + 0.36 * lowRoll(),
      0.82,
    );
    const split = Math.floor((path.length - 1) * (0.38 + 0.2 * lowRoll()));
    const fork = {
      mask: trunkMask(owner, root.progress),
      splitTravel: path[split].travel!,
      handoff: 0.056 + 0.039 * lowRoll(),
      tip: -1,
    };
    const stem = {
      points: path,
      strokeIndex: owner,
      radius: width * (0.29 + 0.08 * lowRoll()),
      brightness: 0.81,
      taper: true,
      fork,
    };
    ribbons.push(stem);
    const yaw = (lowRoll() < 0.5 ? -1 : 1) * (0.48 + 0.58 * lowRoll());
    ribbons.push({
      ...stem,
      points: lateral(
        path[split],
        reach * (0.34 + 0.18 * lowRoll()),
        headingAt(path, split) + yaw,
        0.67 + 0.43 * lowRoll(),
      ),
      radius: stem.radius * 0.58,
      brightness: 0.63,
      fork: { ...fork, tip: 1 },
    });
  }

  const geometry = buildChannelGeometry(ribbons, profileRandom, trunkMask);
  const whiteCore = new Color();
  let lastConfig: LightningConfig | undefined;
  const motionSeed = 6.28 * layoutRandom();
  const clouds = paths.map(([{ p }]) => new Vector4(p.x, p.y, p.z, 0));
  // Discharges inside the same cloud bank can still light its underside
  // after the exposed channel has cooled. Give this sequence its own seed.
  const cloudRandom = timelineRandom(event.id, event.time, ...impact, 197);
  const entry = Math.floor(cloudRandom() * clouds.length);
  const echoStart = third + 0.27 + 0.15 * cloudRandom();
  const echoStrength = 0.14 + 0.07 * cloudRandom();
  pulses.push({
    source: "cloud",
    entry,
    start: echoStart,
    strength: echoStrength,
    rise: 0.015,
    duration: 0.14 + 0.02 * cloudRandom(),
  });
  if (cloudRandom() < 0.82) {
    pulses.push({
      source: "cloud",
      entry,
      start: echoStart + 0.16 + 0.32 * cloudRandom(),
      strength: echoStrength * (0.36 + 0.21 * cloudRandom()),
      rise: 0.018,
      duration: 0.16,
    });
  }
  const material =
    reusableMaterial ??
    new ShaderMaterial({
      uniforms: {
        age: { value: 0 },
        motionOrigin: { value: new Vector4() },
        channelPose: { value: new Vector3() },
        strokeStarts: { value: new Vector3() },
        channelSurge: { value: new Vector2() },
        leaderDuration: { value: 0 },
        coolingEnvelope: { value: new Vector3() },
        coolingSheath: { value: new Vector3() },
        inverseContactRadius: { value: 0 },
        inverseTrunkWidth: { value: 0 },
        hotColor: { value: new Color() },
        strikeColor: { value: new Color() },
        fadeColor: { value: new Color() },
        boltTexture: { value: null as Texture | null },
        hasTexture: { value: false },
        viewportHeight: { value: 1 },
        fogRange: { value: 0 },
      },
      vertexShader,
      fragmentShader,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      side: DoubleSide,
      forceSinglePass: true,
      toneMapped: false,
    });
  const uniforms = material.uniforms;
  uniforms.motionOrigin.value.set(end.x, end.y, end.z, cloud.y - end.y);
  uniforms.strokeStarts.value.set(first, second, third);
  uniforms.channelSurge.value.set(1 << surgeStroke, 0);
  uniforms.leaderDuration.value = Math.min(0.05, 0.016 + height / 9000);
  uniforms.inverseContactRadius.value =
    contactRadius > 0 ? 1 / contactRadius : 0;
  uniforms.inverseTrunkWidth.value = width > 0 ? 1 / width : 0;
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 50;
  return {
    modern: true as const,
    strokeStarts: uniforms.strokeStarts.value as Vector3,
    skyEnergy: 0,
    contactAfterglow: 0,
    inCloudFraction: 0,
    lightColor: new Color(),
    mesh,
    clouds,
    lightPosition: lights[0],
    end,
    height,
    update(
      age: number,
      config: LightningConfig,
      viewportHeight: number,
      fogRange: number,
    ) {
      for (const cloud of clouds) cloud.w = 0;
      let inCloud = 0,
        surge = 0;
      for (const pulse of pulses) {
        const t = age - pulse.start;
        if (t <= 0 || t >= pulse.duration) continue;
        const energy =
          pulse.strength *
          (t < pulse.rise
            ? MathUtils.smoothstep(t, 0, pulse.rise)
            : 1 - MathUtils.smoothstep(t, pulse.rise, pulse.duration));
        if (pulse.source === "channel") {
          surge = energy;
          clouds[pulse.entry].w += 0.22 * energy;
        } else {
          clouds[pulse.entry].w += energy;
          if (pulse.source === "cloud") inCloud += energy;
        }
      }
      uniforms.channelSurge.value.y = surge;
      const extraGround = 0.32 * surge;
      let peak = 0,
        corePeak = 0,
        coreTotal = 0;
      let contactTrace = 0,
        contactSheath = 0;
      this.lightPosition = lights[0];
      for (let i = 0; i < clouds.length; i++) {
        const start = starts[i];
        const t = Math.max(0, age - start);
        const cooling =
          MathUtils.smoothstep(t, 0, 0.045) *
          (1 -
            MathUtils.smoothstep(
              t,
              0.78 * MAX_LIGHTNING_AFTERGLOW,
              MAX_LIGHTNING_AFTERGLOW,
            ));
        uniforms.coolingEnvelope.value.setComponent(i, cooling);
        const sheath = cooling > 0 ? cooling * 2 ** (-t / 0.16) : 0;
        uniforms.coolingSheath.value.setComponent(i, sheath);
        contactSheath = Math.max(contactSheath, TRACE_STRENGTH[i] * sheath);
        // The glow at the receiver uses a trunk's typical cooling half-life.
        // Each ribbon still cools at its own rate under this same envelope.
        if (contactRadius > 0 && cooling > 0)
          contactTrace = Math.max(
            contactTrace,
            TRACE_STRENGTH[i] * cooling * 2 ** (-t / 0.4),
          );
        const core = STROKE_STRENGTH[i] * stroke(age, start, STROKE_DECAY[i]);
        coreTotal += core;
        corePeak = Math.max(corePeak, core);
        const ground = core + (i === surgeStroke ? extraGround : 0);
        if (ground > peak) {
          peak = ground;
          this.lightPosition = lights[i];
        }
        // The sky reaches its peak in 8 ms. Stretch only the falling edge.
        const release = Math.max(0, age - start - 0.008);
        clouds[i].w +=
          1.1 * STROKE_STRENGTH[i] * stroke(age - 0.35 * release, start, 0.036);
      }
      // The shader applies the surge only to its conducting route. Keep the
      // tint shared by all ribbons independent of that extra current.
      const corePower = corePeak + 0.2 * (coreTotal - corePeak);
      const power = peak + 0.2 * (coreTotal + extraGround - peak);
      const skyTotal = clouds[0].w + clouds[1].w + clouds[2].w;
      const skyPeak = Math.max(clouds[0].w, clouds[1].w, clouds[2].w);
      this.inCloudFraction = skyTotal > 0 ? inCloud / skyTotal : 0;
      for (const cloud of clouds)
        cloud.w = skyTotal > 0 ? cloud.w / skyTotal : 0;
      // Everyone on the same physical trunk moves together. An unrelated
      // return stroke cannot displace another trunk's cooling afterimage.
      const pose = uniforms.channelPose.value.setScalar(motionSeed);
      pose.x += 0.78 * MathUtils.smoothstep(age, first - 0.034, first + 0.02);
      for (let i = 1; i < 3; i++) {
        const trunk = trunkFor[i],
          start = uniforms.strokeStarts.value.getComponent(i);
        const step = MathUtils.smoothstep(age, start - 0.015, start + 0.023);
        pose.setComponent(
          trunk,
          pose.getComponent(trunk) + (i === 1 ? 1.34 : 1.26) * step,
        );
      }
      for (let i = grounded; i < 3; i++)
        pose.setComponent(i, pose.getComponent(trunkFor[i]));
      uniforms.age.value = age;
      uniforms.viewportHeight.value = Math.max(1, viewportHeight);
      uniforms.fogRange.value = fogRange;
      const strike = uniforms.strikeColor.value;
      if (config !== lastConfig) {
        strike.fromArray(lightningDrawColor(config.color));
        uniforms.fadeColor.value.fromArray(
          lightningDrawColor(config.fadeColor),
        );
        whiteCore.setScalar(Math.max(strike.r, strike.g, strike.b));
        lastConfig = config;
      }
      uniforms.hotColor.value
        .copy(strike)
        .lerp(whiteCore, 0.48 * Math.min(1, corePower));
      const enabled = width > 0;
      const fade = uniforms.fadeColor.value as Color;
      this.contactAfterglow =
        enabled && contactRadius > 0
          ? Math.max(
              contactTrace * Math.max(fade.r, fade.g, fade.b),
              0.24 * contactSheath * whiteCore.r,
            )
          : 0;
      this.skyEnergy = enabled ? skyPeak + 0.2 * (skyTotal - skyPeak) : 0;
      this.lightColor
        .copy(strike)
        .lerp(whiteCore, 0.65 * 0.48 * Math.min(1, power));
      mesh.visible =
        enabled &&
        age >= Math.max(0, first - uniforms.leaderDuration.value) &&
        age < third + MAX_LIGHTNING_AFTERGLOW;
      return enabled ? power : 0;
    },
  };
}
