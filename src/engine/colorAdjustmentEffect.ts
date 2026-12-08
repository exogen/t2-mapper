import { BlendFunction, Effect } from "postprocessing";
import { Uniform, Vector3, Vector4 } from "three";
import type { ColorAdjustments } from "../graphicsSettings";

/** Grade the composited image, including authored fog and sky colors. */
export class ColorAdjustmentEffect extends Effect {
  private readonly balance = new Vector3();
  private readonly levels = new Vector3();
  private readonly chroma = new Vector4();
  private readonly shadows = new Vector3();
  private readonly midtones = new Vector3();
  private readonly highlights = new Vector3();

  constructor() {
    super(
      "ColorAdjustments",
      /* glsl */ `
      uniform vec3 balance;
      uniform vec3 levels;
      uniform vec3 shadows;
      uniform vec3 midtones;
      uniform vec3 highlights;
      uniform vec4 chroma;

      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        const vec3 luma = vec3(0.2126, 0.7152, 0.0722);
        vec3 linear = max(inputColor.rgb, vec3(0.0)) * balance;
        float lightness = sRGBTransferOETF(vec4(dot(linear, luma))).r;
        float dark = 1.0 - smoothstep(0.10, 0.55, lightness);
        float bright = smoothstep(0.45, 0.90, lightness);
        linear *= exp2(dark * shadows + (1.0 - dark - bright) * midtones + bright * highlights);

        vec3 rgb = sRGBTransferOETF(vec4(linear, 1.0)).rgb;
        rgb = pow(max((rgb - 0.5) * levels.y + 0.5 + levels.x, vec3(0.0)), vec3(levels.z));
        float y = dot(rgb, luma);
        float peak = max(rgb.r, max(rgb.g, rgb.b));
        float sat = (peak - min(rgb.r, min(rgb.g, rgb.b))) / max(peak, 1e-5);
        // Rotate the chroma components about neutral gray, preserving luma.
        vec2 cbcr = (rgb.br - vec2(y)) / vec2(1.8556, 1.5748);
        cbcr = mat2(chroma.z, chroma.w, -chroma.w, chroma.z) * cbcr;
        cbcr *= chroma.x * (1.0 + chroma.y * (1.0 - sat));
        rgb.br = vec2(y) + cbcr * vec2(1.8556, 1.5748);
        rgb.g = (y - dot(rgb.rb, luma.rb)) / luma.g;
        outputColor = sRGBTransferEOTF(vec4(max(rgb, vec3(0.0)), inputColor.a));
      }
    `,
      { blendFunction: BlendFunction.NORMAL },
    );
    for (const key of [
      "balance",
      "levels",
      "chroma",
      "shadows",
      "midtones",
      "highlights",
    ] as const)
      this.uniforms.set(key, new Uniform(this[key]));
  }

  setAdjustments(a: ColorAdjustments) {
    // Relative warm/cool and green/magenta gains; keep a gray card's luminance stable.
    const warm = (a.temperature ?? 0) * 0.65,
      tint = (a.tint ?? 0) * 0.45;
    this.balance.set(2 ** (warm + tint), 2 ** -tint, 2 ** (-warm + tint));
    this.balance.divideScalar(
      0.2126 * this.balance.x +
        0.7152 * this.balance.y +
        0.0722 * this.balance.z,
    );
    this.levels.set(a.brightness ?? 0, a.contrast ?? 1, 1 / (a.gamma ?? 1));
    const angle = ((a.hue ?? 0) * Math.PI) / 180;
    this.chroma.set(
      a.saturation ?? 1,
      a.vibrance ?? 0,
      Math.cos(angle),
      Math.sin(angle),
    );
    this.shadows
      .set(a.shadowRed ?? 0, a.shadowGreen ?? 0, a.shadowBlue ?? 0)
      .addScalar(a.shadows ?? 0);
    this.midtones
      .set(a.midtoneRed ?? 0, a.midtoneGreen ?? 0, a.midtoneBlue ?? 0)
      .addScalar(a.midtones ?? 0);
    this.highlights
      .set(a.highlightRed ?? 0, a.highlightGreen ?? 0, a.highlightBlue ?? 0)
      .addScalar(a.highlights ?? 0);
  }
}
