import {
  Box3,
  BufferAttribute,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Matrix3,
  Sphere,
  Vector3,
  type Color,
  type Matrix4,
} from "three";
import {
  insertAfterChunk,
  replaceChunk,
  type ShaderSource,
} from "../shaderUtils";

const ivyProfile = [
  [0.1, 0.44],
  [0.18, 0.89],
  [0.24, 1],
  [0.32, 0.75],
  [0.39, 0.64],
  [0.46, 0.71],
  [0.53, 0.81],
  [0.59, 0.64],
  [0.67, 0.51],
  [0.82, 0.28],
];

export interface IvyLeaf {
  base: Vector3;
  direction: Vector3;
  face: Vector3;
  length: number;
  width: number;
  pigment: Color;
}

function createTemplate() {
  const position: number[] = [],
    uv: number[] = [],
    colors: number[] = [],
    indices: number[] = [];
  function vertex(t: number, side: number, breadth: number) {
    const index = position.length / 3;
    position.push(side, t, breadth);
    uv.push(side * breadth, t);
    const light = 0.79 + 0.19 * t + 0.1 * (1 - Math.abs(side)) + 0.05 * side;
    colors.push(light, light, light);
    return index;
  }
  const base = vertex(0, 0, 0);
  const rim = ivyProfile.map(([t, breadth]) => ({
    left: vertex(t, -1, breadth),
    right: vertex(t, 1, breadth),
  }));
  const tip = vertex(1, 0, 0);
  const midrib = ivyProfile.flatMap(([t, breadth], row) =>
    row % 2 === 0 ? [vertex(t, 0, breadth)] : [],
  );
  indices.push(base, rim[0].left, midrib[0], base, midrib[0], rim[0].right);

  // Stitch both sides across the same coarser midrib while retaining all
  // outline segments, including the notches between lobes.
  for (let i = 0; i + 1 < midrib.length; i++) {
    const start = rim[2 * i],
      middle = rim[2 * i + 1],
      end = rim[2 * i + 2];
    const lower = midrib[i],
      upper = midrib[i + 1];
    indices.push(start.left, middle.left, lower);
    indices.push(middle.left, upper, lower);
    indices.push(middle.left, end.left, upper);
    indices.push(lower, middle.right, start.right);
    indices.push(lower, upper, middle.right);
    indices.push(upper, end.right, middle.right);
  }
  const middle = midrib.at(-1)!;
  const end = rim[2 * (midrib.length - 1)];
  const tail = rim.at(-1)!;
  indices.push(end.left, tail.left, middle);
  indices.push(tail.left, tip, middle);
  indices.push(middle, tail.right, end.right);
  indices.push(middle, tip, tail.right);
  return {
    position: new Float32Array(position),
    uv: new Float32Array(uv),
    colors: new Float32Array(colors),
    indices: new Uint16Array(indices),
  };
}

let leafTemplate: ReturnType<typeof createTemplate> | undefined;

/** Each blade uses the same topology. Its basis is in trunk space so both
 * near LODs can share the instance buffers, even on scaled or sloping trees. */
export function buildIvyGeometry(leaves: IvyLeaf[], worldToTrunk: Matrix4) {
  if (!leaves.length) return;
  const template = (leafTemplate ??= createTemplate());
  const geometry = new InstancedBufferGeometry();
  geometry.setIndex(new BufferAttribute(template.indices, 1));
  geometry.setAttribute("position", new BufferAttribute(template.position, 3));
  geometry.setAttribute("uv", new BufferAttribute(template.uv, 2));
  geometry.setAttribute("color", new BufferAttribute(template.colors, 3));
  const anchor = new InstancedBufferAttribute(
    new Float32Array(leaves.length * 4),
    4,
  );
  const axis = new InstancedBufferAttribute(
    new Float32Array(leaves.length * 3),
    3,
  );
  const side = axis.clone(),
    surface = axis.clone(),
    sag = axis.clone(),
    pigment = axis.clone();
  const basis = new Matrix3().setFromMatrix4(worldToTrunk);
  const down = new Vector3(0, -0.18, 0).applyMatrix3(basis);
  const position = new Vector3(),
    forward = new Vector3(),
    across = new Vector3(),
    outward = new Vector3(),
    envelope = new Vector3(),
    dip = new Vector3(),
    corner = new Vector3();
  const bounds = new Box3();
  leaves.forEach((leaf, i) => {
    forward.copy(leaf.direction).normalize();
    across.crossVectors(leaf.face, forward).normalize();
    outward.crossVectors(forward, across).normalize();
    forward.multiplyScalar(leaf.length).applyMatrix3(basis);
    across.multiplyScalar(leaf.width).applyMatrix3(basis);
    outward.multiplyScalar(leaf.width).applyMatrix3(basis);
    dip.copy(down).multiplyScalar(leaf.length);
    position.copy(leaf.base).applyMatrix4(worldToTrunk);
    anchor.setXYZW(
      i,
      position.x,
      position.y,
      position.z,
      Math.sin(1.7 * leaf.base.x + 1.4 * leaf.base.z),
    );
    axis.setXYZ(i, forward.x, forward.y, forward.z);
    side.setXYZ(i, across.x, across.y, across.z);
    surface.setXYZ(i, outward.x, outward.y, outward.z);
    sag.setXYZ(i, dip.x, dip.y, dip.z);
    pigment.setXYZ(i, leaf.pigment.r, leaf.pigment.g, leaf.pigment.b);
    for (let c = 0; c < 3; c++)
      envelope.setComponent(
        c,
        1.24 * Math.abs(forward.getComponent(c)) +
          1.1 * Math.abs(across.getComponent(c)) +
          0.64 * Math.abs(outward.getComponent(c)) +
          Math.abs(dip.getComponent(c)),
      );
    bounds.expandByPoint(corner.copy(position).sub(envelope));
    bounds.expandByPoint(corner.copy(position).add(envelope));
  });
  geometry.setAttribute("ivyAnchor", anchor);
  geometry.setAttribute("ivyAxis", axis);
  geometry.setAttribute("ivySide", side);
  geometry.setAttribute("ivySurface", surface);
  geometry.setAttribute("ivySag", sag);
  geometry.setAttribute("ivyPigment", pigment);
  geometry.instanceCount = leaves.length;
  geometry.boundingBox = bounds;
  geometry.boundingSphere = bounds.getBoundingSphere(new Sphere());
  return geometry;
}

export function injectIvyGeometry(shader: ShaderSource) {
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    /* glsl */ `
    attribute vec4 ivyAnchor;
    attribute vec3 ivyAxis;
    attribute vec3 ivySide;
    attribute vec3 ivySurface;
    attribute vec3 ivySag;
    attribute vec3 ivyPigment;
  `,
  );
  shader.vertexShader = replaceChunk(
    shader.vertexShader,
    "begin_vertex",
    /* glsl */ `
    float ivyT = position.y;
    float ivyEdge = position.x;
    float ivyAcross = ivyEdge * position.z;
    float ivyLobeDistance = (ivyT - 0.22) / 0.14;
    float ivyLobe = exp(-ivyLobeDistance * ivyLobeDistance) * abs(ivyEdge);
    float ivyTwist = ivyAnchor.w;
    vec3 transformed = ivyAnchor.xyz
      + ivyAxis * (ivyT - 0.2 * ivyLobe * (1.0 + 0.18 * ivyEdge * ivyTwist))
      + ivySide * (ivyAcross + 0.1 * ivyTwist * ivyT * ivyT)
      + ivySurface * (0.22 * sin(PI * ivyT) - 0.26 * abs(ivyAcross)
        + 0.16 * ivyTwist * ivyAcross * ivyT)
      + ivySag * (ivyT * ivyT);
  `,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "color_vertex",
    "vColor.rgb *= ivyPigment;",
  );
  shader.vertexShader = replaceChunk(
    shader.vertexShader,
    "beginnormal_vertex",
    /* glsl */ `
    mat3 ivyWorldBasis = mat3(modelMatrix);
    vec3 ivyWorldNormal = normalize(ivyWorldBasis * ivySurface)
      + 0.32 * position.x * normalize(ivyWorldBasis * ivySide) + vec3(0.0, 0.3, 0.0);
    vec3 objectNormal = transpose(ivyWorldBasis) * normalize(ivyWorldNormal);
  `,
  );
}

/** Reconstruct a local vertex from the data submitted to the shader. */
export function ivyVertexPosition(
  geometry: InstancedBufferGeometry,
  leaf: number,
  vertex: number,
  target = new Vector3(),
): Vector3 {
  const p = geometry.getAttribute("position");
  const anchor = geometry.getAttribute("ivyAnchor");
  const t = p.getY(vertex),
    edge = p.getX(vertex),
    across = edge * p.getZ(vertex),
    twist = anchor.getW(leaf);
  const lobe = Math.exp(-(((t - 0.22) / 0.14) ** 2)) * Math.abs(edge);
  const basis = new Vector3();
  return target
    .fromBufferAttribute(anchor, leaf)
    .addScaledVector(
      basis.fromBufferAttribute(geometry.getAttribute("ivyAxis"), leaf),
      t - 0.2 * lobe * (1 + 0.18 * edge * twist),
    )
    .addScaledVector(
      basis.fromBufferAttribute(geometry.getAttribute("ivySide"), leaf),
      across + 0.1 * twist * t * t,
    )
    .addScaledVector(
      basis.fromBufferAttribute(geometry.getAttribute("ivySurface"), leaf),
      0.22 * Math.sin(Math.PI * t) -
        0.26 * Math.abs(across) +
        0.16 * twist * across * t,
    )
    .addScaledVector(
      basis.fromBufferAttribute(geometry.getAttribute("ivySag"), leaf),
      t * t,
    );
}
