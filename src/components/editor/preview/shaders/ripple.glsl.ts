export const rippleField = `
uniform float uRippleSize;

vec4 rippleSpectrumIntegral(vec4 position) {
  vec4 x = clamp(position, -1.0, 1.0);
  vec4 squared = x * x;
  return x * (1.0 + squared * (0.2 * squared - 2.0 / 3.0));
}

vec4 rippleOffsets(vec2 pixel, vec2 resolution) {
  vec4 offsets = vec4(0.0);
  float width = uCircleVideoWidth;
  for (int i = 0; i < 3; i++) {
    if (i >= uCircleCount) break;
    vec3 click = uCircles[i];
    vec2 delta = (pixel - click.yz * resolution) * uCircleTexelsPerPixel;
    float dist = length(delta);
    float startRadius = width * uRippleSize;
    float radius = startRadius + width * 0.2 * click.x;
    float band = (dist - radius) / (0.05 * width);
    if (abs(band) > 3.0 || dist == 0.0) continue;
    float ring = exp(-4.0 * band * band);
    float amplitude = exp(-3.0 * click.x) * sin(9.4 * click.x);
    float centerFade = startRadius > 0.5 ? smoothstep(0.35 * startRadius, startRadius, dist) : 1.0;
    vec2 direction = delta / dist * width * centerFade;
    offsets += vec4(direction * (0.015 * amplitude * ring),
      direction * (0.016 * abs(amplitude) * ring * (1.0 - ring)));
  }
  return offsets;
}

`;

const sceneSampler = `
// Interpolate premultiplied encoded texels before weighting the spectral reads.
vec4 encodedRippleTexel(vec2 uv) {
  vec4 color = texture2D(inputBuffer, uv);
  vec3 straight = clamp(color.rgb / max(color.a, 0.00001), 0.0, 1.0);
  return vec4(sRGBTransferOETF(vec4(straight, 1.0)).rgb * color.a, color.a);
}

vec4 filteredRippleTexel(vec2 uv, vec2 size) {
  vec2 pixel = uv * size - 0.5;
  vec2 low = (floor(pixel) + 0.5) / size;
  vec2 stepUV = 1.0 / size;
  vec2 f = fract(pixel);
  return mix(mix(encodedRippleTexel(low), encodedRippleTexel(low + vec2(stepUV.x, 0.0)), f.x),
    mix(encodedRippleTexel(low + vec2(0.0, stepUV.y)), encodedRippleTexel(low + stepUV), f.x), f.y);
}

vec4 rippleTap(vec2 uv, vec2 resolution, vec2 delta, int count) {
  vec2 lo = uVideoClipEnabled > 0.5 ? vec2(uVideoClipMinX, uVideoClipMinY) / resolution : vec2(0.0);
  vec2 hi = uVideoClipEnabled > 0.5 ? vec2(uVideoClipMaxX, uVideoClipMaxY) / resolution : vec2(1.0);
  lo += 0.5 / resolution;
  hi -= 0.5 / resolution;
  return filteredRippleTexel(clamp(uv, lo, hi), resolution);
}
`;

export const rippleSampling = `
vec4 rippleSampleAt(vec4 original, vec2 pixel, vec2 uv, vec2 resolution, vec2 outputPixel, vec2 delta, int count) {
  vec4 offsets = rippleOffsets(pixel, resolution);
  if (all(equal(offsets, vec4(0.0)))) return original;
  vec2 texels = uCircleTexelsPerPixel * resolution;
  vec2 center = uv - offsets.xy / texels;
  vec2 separation = offsets.zw;
  if (any(notEqual(offsets.xy, vec2(0.0)))) {
    separation = rippleOffsets(pixel - offsets.xy / uCircleTexelsPerPixel, resolution).zw;
  }
  float split = length(separation);
  if (split < 0.01) {
    vec4 sampleColor = rippleTap(center, resolution, delta, count);
    vec3 straight = sampleColor.rgb / max(sampleColor.a, 0.00001);
    return rippleResult(straight, sampleColor.a);
  }
  int reads = int(clamp(ceil(2.0 * split), 3.0, uRippleReads));
  float stepSize = 2.0 / float(reads);
  float jitter = fract(52.9829189 * fract(0.06711056 * outputPixel.x + 0.00583715 * outputPixel.y));
  vec4 sum = vec4(0.0);
  vec3 weights = vec3(0.0);
  const vec4 centers = vec4(0.85, -0.95, 0.05, -0.75);
  const vec4 widths = vec4(0.7, 0.35, 0.65, 0.65);
  for (int i = 0; i < 32; i++) {
    if (i >= reads) break;
    float high = 1.0 - float(i) * stepSize;
    vec4 band = widths * (rippleSpectrumIntegral((high - centers) / widths)
      - rippleSpectrumIntegral((high - stepSize - centers) / widths));
    vec3 weight = vec3(band.x + 0.3 * band.y, band.zw);
    float position = high - stepSize * fract(jitter + float(i) * 0.618033989);
    vec4 color = rippleTap(center + position * separation / texels, resolution, delta, count);
    sum += vec4(color.rgb * color.rgb / max(color.a, 0.00001) * weight, color.a);
    weights += weight;
  }
  float alpha = sum.a / float(reads);
  if (alpha <= 0.0) return vec4(0.0);
  vec3 encoded = sqrt(max(sum.rgb / (weights * alpha), vec3(0.0)));
  return rippleResult(encoded, alpha);
}
`;

const screenSampling = `
vec4 rippleResult(vec3 encoded,float alpha) {
  return vec4(sRGBTransferEOTF(vec4(encoded,1.0)).rgb * alpha,alpha);
}
` + rippleSampling + `
vec4 sampleRipple(vec4 original, vec2 pixel, vec2 uv) {
  vec2 resolution=vec2(uResolutionX,uResolutionY);
  return rippleSampleAt(original,pixel,uv,resolution,floor(vec2(uv.x,1.0-uv.y)*resolution),vec2(0.0),0);
}
`;
export const rippleShader = rippleField + sceneSampler + screenSampling;

// The source map contains cropped, masked footage in encoded RGB. Read it
// before the mesh applies the footage silhouette and composites the stage.
export const footageRippleShader = `
uniform bool footageRipple;
uniform float uResolutionX, uResolutionY, uCircleVideoWidth, uRippleReads;
uniform int uCircleCount;
uniform vec3 uCircles[3];
uniform vec2 uCircleTexelsPerPixel, rippleMapStep;
` + rippleField + `
vec4 rippleTap(vec2 uv, vec2 resolution, vec2 delta, int count) {
  vec2 sourceUv = vMapUv + (uv * resolution - gl_FragCoord.xy) * rippleMapStep;
  vec2 size = vec2(textureSize(map, 0));
  float footprint = max(1.0, max(rippleMapStep.x * size.x, rippleMapStep.y * size.y));
  vec4 color = textureLod(map, sourceUv, log2(footprint));
  vec2 inset = min(sourceUv, 1.0 - sourceUv) * size;
  color.a *= smoothstep(-1.5 * footprint, 0.0, min(inset.x, inset.y));
  return vec4(color.rgb * color.a, color.a);
}
` + screenSampling;
