import {
  Box3,
  DataUtils,
  Float16BufferAttribute,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Sphere,
  type BufferGeometry,
} from "three";
import type { SceneAssets } from "../assets/sceneAssets";
import { insertAfterChunk, type ShaderSource } from "../shaderUtils";

export const fiberAttributes = [
  ["fiberWidth", "_FIBERWIDTH", "VEC4"],
  ["fiberBend", "_FIBERBEND", "VEC4"],
  ["fiberTip", "_FIBERTIP", "VEC3"],
  ["fiberNormal", "_FIBERNORMAL", "VEC3"],
] as const;

/** Draw every fiber from the same five-vertex ribbon, in its original local pose. */
export function treeVineFiberGeometry(
  assets: SceneAssets,
  source: BufferGeometry,
): InstancedBufferGeometry {
  const cache = assets.cache<BufferGeometry, InstancedBufferGeometry>(
    treeVineFiberGeometry,
    (geometry) => geometry.dispose(),
  );
  const existing = cache.get(source);
  if (existing) return existing;

  const geometry = new InstancedBufferGeometry();
  const profiles = source.getAttribute("fiberWidth");
  let ribbon = false;
  for (let i = 0; i < profiles.count && !ribbon; i++)
    ribbon = profiles.getW(i) !== 0;
  const vertices = ribbon ? 5 : 3;
  geometry.setIndex(ribbon ? [0, 1, 2, 2, 1, 3, 2, 3, 4] : [0, 1, 2]);
  const template = new Float32BufferAttribute(vertices * 3, 3);
  const uv = new Float32BufferAttribute(vertices * 2, 2);
  for (let i = 0; i < vertices; i++) {
    template.setX(i, i);
    uv.setX(i, -1);
  }
  geometry.setAttribute("position", template);
  geometry.setAttribute("normal", new Float32BufferAttribute(vertices * 3, 3));
  geometry.setAttribute(
    "color",
    new Float32BufferAttribute(new Float32Array(vertices * 3).fill(1), 3),
  );
  geometry.setAttribute("uv", uv);

  const roots = source.getAttribute("position");
  geometry.instanceCount = roots.count;
  const copyAttribute = (name: string, target: string) => {
    const onto = source.getAttribute(name);
    const data = new Float32Array(onto.count * onto.itemSize);
    const half = onto instanceof Float16BufferAttribute;
    for (let i = 0; i < onto.count; i++) {
      for (let component = 0; component < onto.itemSize; component++) {
        const value = onto.getComponent(i, component);
        data[i * onto.itemSize + component] = half
          ? DataUtils.fromHalfFloat(value)
          : value;
      }
    }
    geometry.setAttribute(
      target,
      new InstancedBufferAttribute(data, onto.itemSize),
    );
  };
  copyAttribute("position", "fiberRoot");
  for (const [name] of fiberAttributes) copyAttribute(name, name);

  const bounds = new Box3().setFromBufferAttribute(
    roots as Float32BufferAttribute,
  );
  const width = geometry.getAttribute("fiberWidth");
  const bend = geometry.getAttribute("fiberBend");
  const tip = geometry.getAttribute("fiberTip");
  let reach = 0;
  for (let i = 0; i < roots.count; i++)
    reach = Math.max(
      reach,
      Math.hypot(width.getX(i), width.getY(i), width.getZ(i)) +
        Math.max(
          Math.hypot(bend.getX(i), bend.getY(i), bend.getZ(i)),
          Math.hypot(tip.getX(i), tip.getY(i), tip.getZ(i)),
        ),
    );
  bounds.expandByScalar(reach + 0.2);
  geometry.boundingBox = bounds;
  geometry.boundingSphere = bounds.getBoundingSphere(new Sphere());
  cache.set(source, geometry);
  return geometry;
}

export function injectVineFiberVertices(shader: ShaderSource) {
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    `
    attribute vec3 fiberRoot, fiberTip, fiberNormal;
    attribute vec4 fiberWidth, fiberBend;
    vec3 vineFiberPosition() {
      float corner = position.x;
      if (corner < 1.5) {
        float width = fiberWidth.w == 1.0 ? 0.0 : 1.0;
        return fiberRoot + (2.0*corner-1.0)*width*fiberWidth.xyz;
      }
      if (corner > 3.5 || fiberWidth.w == 0.0) return fiberRoot + fiberTip;
      float width = fiberWidth.w == 2.0 ? 0.69 : 0.85;
      return fiberRoot + fiberBend.xyz + (2.0*corner-5.0)*width*fiberWidth.xyz;
    }`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "begin_vertex",
    `
    transformed = vineFiberPosition();
    #ifdef USE_ALPHAHASH
      vPosition = transformed;
    #endif`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "beginnormal_vertex",
    "objectNormal = fiberNormal;",
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "color_vertex",
    `
    float fiberLight = position.x < 1.5 ? 0.7 : (position.x > 3.5 || fiberWidth.w == 0.0 ? 1.54 : 1.12);
    vColor.rgb *= vec3(1.14,0.89,0.70)*fiberBend.w*fiberLight;`,
  );
}
