import {
  BackSide,
  BoxGeometry,
  Color,
  CubeCamera,
  CubeTexture,
  HalfFloatType,
  Layers,
  LinearFilter,
  LinearSRGBColorSpace,
  Mesh,
  Scene,
  ShaderMaterial,
  WebGLCubeRenderTarget,
  type Group,
  type WebGLRenderer,
} from "three";
import { SKY_BOTTOM_LAYER } from "./skyRadiance";

/** No camera-dependent fog in this cube. The main view and water each apply
 * their own haze after sampling it. Light and cloud alpha blend in linear RGB. */
export class CloudSkyCapture {
  readonly scene = new Scene();
  readonly target: WebGLCubeRenderTarget;
  private readonly camera: CubeCamera;
  private readonly background: Mesh<BoxGeometry, ShaderMaterial>;

  readonly renderer: WebGLRenderer;
  readonly source: Color | CubeTexture;
  constructor(renderer: WebGLRenderer, source: Color | CubeTexture) {
    this.renderer = renderer;
    this.source = source;
    const cube = source instanceof CubeTexture ? source : null;
    // Stock cloud tiles are 256px. Preserve up to 512px of face detail in the composite.
    const size = Math.min(
      512,
      Math.max(
        256,
        (cube?.images[0] as HTMLImageElement | undefined)?.width ?? 0,
      ),
    );
    this.target = new WebGLCubeRenderTarget(size, {
      type: HalfFloatType,
      colorSpace: LinearSRGBColorSpace,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      generateMipmaps: false,
      depthBuffer: false,
    });
    this.target.texture.name = "Linear sky and clouds";
    this.camera = new CubeCamera(0.01, 1e6, this.target);
    // CubeCamera normally shares one Layers instance across all six cameras.
    const bottom = this.camera.children[3];
    bottom.layers = new Layers();
    bottom.layers.set(SKY_BOTTOM_LAYER);
    this.background = new Mesh(
      new BoxGeometry(2, 2, 2),
      new ShaderMaterial({
        side: BackSide,
        depthTest: false,
        depthWrite: false,
        uniforms: {
          painting: { value: cube },
          tint: { value: source instanceof Color ? source : new Color() },
        },
        vertexShader: `
        varying vec3 ray;
        void main() {
          ray = position;
          vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_Position = p.xyww;
        }`,
        fragmentShader: `
        varying vec3 ray;
        uniform samplerCube painting;
        uniform vec3 tint;
        void main() {
          // Standard source-over blending accumulates cloud coverage in alpha.
          gl_FragColor = vec4(${cube ? "textureCube(painting, vec3(ray.z, ray.y, -ray.x)).rgb" : "tint"}, 0.0);
        }`,
      }),
    );
    this.background.layers.enable(SKY_BOTTOM_LAYER);
    this.background.renderOrder = -1000;
    this.background.frustumCulled = false;
    this.scene.add(this.background);
  }

  render(group: Group) {
    const r = this.renderer;
    if (group.parent !== this.scene) this.scene.add(group);
    group.position.set(0, 0, 0);
    // The opaque painting covers every texel. Retain the caller's clear state.
    const clear = r.autoClear;
    r.autoClear = false;
    try {
      this.camera.update(r, this.scene);
    } finally {
      r.autoClear = clear;
    }
  }

  dispose() {
    this.background.geometry.dispose();
    this.background.material.dispose();
    this.target.dispose();
  }
}
