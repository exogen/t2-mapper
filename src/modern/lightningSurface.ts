import { insertBeforeChunk, type ShaderSource } from "../shaderUtils";

/** Classic materials replace the lit result with baked gamma-space lighting.
 * Add the storm's shadowed irradiance to that result in linear space. */
export function injectBakedLightning(
  shader: ShaderSource,
  albedo: string,
  classicShapesOnly = false,
) {
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "opaque_fragment",
    `
#if NUM_SPOT_LIGHTS > 0 ${classicShapesOnly ? "&& NUM_SUN_LIGHTS == 0" : ""}
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_SPOT_LIGHTS; i ++ ) {
    if (any(greaterThan(spotLights[ i ].color,vec3(0.)))) {
      IncidentLight flash;
      getSpotLightInfo(spotLights[ i ], -vViewPosition, flash);
      float cosTheta = max(0.,dot(normal,flash.direction));
      #if defined(USE_SHADOWMAP) && UNROLLED_LOOP_INDEX < NUM_SPOT_LIGHT_SHADOWS
        SpotLightShadow s = spotLightShadows[ i ];
        if (flash.visible && cosTheta>0.) flash.color *= getShadow(spotShadowMap[ i ],s.shadowMapSize,s.shadowIntensity,s.shadowBias,s.shadowRadius,vSpotLightCoord[ i ]);
      #endif
      outgoingLight += (${albedo}) * flash.color * (cosTheta * RECIPROCAL_PI);
    }
  }
  #pragma unroll_loop_end
#endif`,
  );
}
