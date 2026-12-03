import { rippleShader } from './ripple.glsl';
import {temporalCoverageShader} from './temporalCoverage.glsl';
import {cursorSegmentsShader} from './cursorSegments.glsl';
import {mipBlurShader} from './mipBlur.glsl';
import {cursorBodyShader} from './cursorBody.glsl';
// SDF-based cursor rendering fragment shader for postprocessing
// A cached premultiplied tile supplies spatial blur during cursor fades.
// Matches Canvas 2D cursor overlay and export WGSL cursor rendering exactly.

export const cursorFragmentShader = `
uniform float uCursorTemporalEnabled;
uniform float uCursorFetchBudget,uCursorFetchSpan,uCursorStageHeightRatio;
uniform vec4 uCursorShutterStart,uCursorShutterNow;
uniform vec4 uCursorClipBefore,uCursorClipNow;
uniform float uCursorX;          // screen UV (0-1)
uniform float uCursorY;          // screen UV (0-1)
uniform float uCursorPressAmount;
uniform float uCursorScale;      // visual scale multiplier
uniform sampler2D uCursorTile;
uniform vec4 uCursorImageRect;
uniform vec3 uCursorImageSize;
uniform sampler2D uCursorNoise;
uniform float uCursorFadeBlur;
uniform float uCursorOpacity;    // idle fade (0-1)
uniform float uCursorRotation;   // degrees
uniform float uCursorStyle;      // 0=pointer,1=circle,2=filled,3=outline,4=dotted
uniform float uIsClicking;       // 0 or 1
uniform float uClickEffect;     // 0=none,1=circle,2=ripple

// Colors (RGB, 0-1)
uniform float uCursorColorR;
uniform float uCursorColorG;
uniform float uCursorColorB;
uniform float uHighlightColorR;
uniform float uHighlightColorG;
uniform float uHighlightColorB;

// Shadow
uniform float uShadowIntensity; // 0-100


// Circle highlight
uniform float uCircleVideoWidth;
uniform vec2 uCircleTexelsPerPixel;
uniform int uCircleCount;
uniform vec3 uCircles[3]; // progress, screen U, screen V

// Trail
uniform float uTrailEnabled;
uniform float uTrailCount;       // 0-30
uniform float uTrailOpacity;     // 0-1
uniform vec4 uTrailBounds;       // min/max trail centers in screen UV
uniform vec2 uTrailPoints[30];   // xy in screen UV

// Resolution for pixel-space math
uniform float uResolutionX;
uniform float uResolutionY;

// Video plane bounds clipping (window mode only)
uniform float uVideoClipEnabled;
uniform float uVideoClipMinX;  // pixel coords
uniform float uVideoClipMinY;
uniform float uVideoClipMaxX;
uniform float uVideoClipMaxY;

${cursorBodyShader}
${mipBlurShader}
${temporalCoverageShader}
${cursorSegmentsShader}
vec4 sampledCursorBody(vec2 pixel,vec4 pose,float footprintSize,float fadeSize) {
  if(uCursorOpacity<=0.01 || pose.z<=0.0)return vec4(0.0);
  vec2 local=rotate2D(pixel-pose.xy,-pose.w*0.01745329252)/pose.z;
  vec4 rect=uCursorImageRect.z>0.0?uCursorImageRect:vec4(-24.0,-24.0,64.0,64.0);
  vec3 imageSize=uCursorImageRect.z>0.0?uCursorImageSize:vec3(256.0,256.0,9.0);
  vec2 edge=(abs(local-rect.xy-rect.zw*0.5)-rect.zw*0.5)*pose.z;
  float distance=length(max(edge,vec2(0.0)))+min(max(edge.x,edge.y),0.0);
  float coverage=1.0-smoothstep(-1.5,1.5,distance);
  if(coverage<=0.0)return vec4(0.0);
  vec2 uv=(local-rect.xy)/rect.zw;
  vec2 texelsPerPixel=imageSize.xy/(rect.zw*footprintSize);
  float samplingLod=max(0.0,log2(max(texelsPerPixel.x,texelsPerPixel.y)));
  vec4 sampled=vec4(0.0);
  if(uCursorFadeBlur<=0.04) {
    sampled=blurMipRead(uCursorTile,uv,samplingLod);
  } else {
    vec2 noise=vec2(texture2D(uCursorNoise,(mod(floor(pixel),32.0)+0.5)/32.0).r,
      texture2D(uCursorNoise,(mod(floor(pixel+vec2(37.0)),32.0)+0.5)/32.0).r);
    float texelScale=imageSize.y/(rect.w*fadeSize);
    sampled=blurPyramid(uCursorTile,imageSize.xy,imageSize.z,uv,uCursorFadeBlur*texelScale,samplingLod,noise,true);
  }
  return sampled.a>0.0 ? vec4(sampled.rgb/sampled.a,sampled.a*uCursorOpacity*coverage) : vec4(0.0);
}
float cursorBodyRadius() {
  if(uCursorImageRect.z<=0.0)return length(vec2(40.0));
  return length(max(abs(uCursorImageRect.xy),abs(uCursorImageRect.xy+uCursorImageRect.zw)));
}
bool cursorTemporalActive() {
  if(uCursorTemporalEnabled<=0.5 || uCursorOpacity<=0.01)return false;
  vec4 before=uCursorShutterStart,now=uCursorShutterNow;
  vec4 rect=uCursorImageRect.z>0.0?uCursorImageRect:vec4(-24.0,-24.0,64.0,64.0);
  vec4 oldBox=vec4(before.xy+rect.xy*before.z,rect.zw*before.z);
  vec4 newBox=vec4(now.xy+rect.xy*now.z,rect.zw*now.z);
  float tolerance=uResolutionY*uCursorStageHeightRatio/1080.0;
  float rotationTravel=abs(now.w-before.w)*0.01745329252*cursorBodyRadius()*max(before.z,now.z);
  return any(greaterThanEqual(abs(newBox-oldBox),vec4(tolerance)))
    || any(greaterThanEqual(abs(now.xy-before.xy),vec2(tolerance))) || rotationTravel>=tolerance;
}
vec4 temporalCursorBody(vec2 pixel) {
  vec4 before=uCursorShutterStart,now=uCursorShutterNow;
  float extent=cursorBodyRadius();
  float radius=extent*max(before.z,now.z);
  float travel=length(now.xy-before.xy)+abs(now.w-before.w)*0.01745329252*radius+extent*abs(now.z-before.z);
  int count=int(clamp(ceil(travel),2.0,64.0));
  if(uVideoClipEnabled<0.5) {
    vec2 startLocal=rotate2D(pixel-before.xy,-before.w*0.01745329252)/before.z;
    vec2 endLocal=rotate2D(pixel-now.xy,-now.w*0.01745329252)/now.z;
    if(length((endLocal-startLocal)*before.z)<1.0)
      return sampledCursorBody(pixel,mix(before,now,0.5),before.z,now.z);
    return cursorSegments(pixel,before,now);
  }
  vec4 accumulated=vec4(0.0);
  for(int i=0;i<64;i++) {
    if(i>=count)break;
    float t=(float(i)+0.5)/float(count);
    if(uVideoClipEnabled>0.5) {
      vec4 rect=mix(uCursorClipBefore,uCursorClipNow,t);
      if(any(greaterThanEqual(abs(pixel-rect.xy),rect.zw*0.5)))continue;
    }
    vec4 pose=mix(before,now,t);
    vec4 sampleColor=sampledCursorBody(pixel,pose,pose.z,pose.z);
    accumulated+=vec4(sampleColor.rgb*sampleColor.rgb*sampleColor.a,sampleColor.a)/float(count);
  }
  if(accumulated.a<=0.0)return vec4(0.0);
  return vec4(sqrt(max(accumulated.rgb/accumulated.a,vec3(0.0))),accumulated.a);
}

uniform float uRippleReads;
uniform vec4 uRippleBounds;
uniform bool uFootageRipple;
uniform sampler2D uRippleMask;
uniform int uRippleMaskChannel;
${rippleShader}

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  // Convert UV to pixel coordinates
  // Match native integer top-left sample locations in the Y-up scene.
  vec2 pixel = floor(uv * vec2(uResolutionX, uResolutionY)) + vec2(0.0, 1.0);

  bool temporalActive=cursorTemporalActive();
  // Native bounds include the top/left pixel and exclude bottom/right.
  // Y is inverted here, so the lower Y bound is the exclusive edge.
  bool insideClip=uVideoClipEnabled<0.5 || (pixel.x>=uVideoClipMinX && pixel.x<uVideoClipMaxX
    && pixel.y>uVideoClipMinY && pixel.y<=uVideoClipMaxY);
  if(!insideClip && !temporalActive){outputColor=inputColor;return;}
  vec2 imagePosition=vec2(pixel.x,uResolutionY-pixel.y);
  float sweptRadius=cursorBodyRadius()*max(uCursorShutterStart.z,uCursorShutterNow.z)+1.5+3.0*uCursorFadeBlur;
  bool needsTemporal=temporalActive
    && all(greaterThanEqual(imagePosition,min(uCursorShutterStart.xy,uCursorShutterNow.xy)-vec2(sweptRadius)))
    && all(lessThanEqual(imagePosition,max(uCursorShutterStart.xy,uCursorShutterNow.xy)+vec2(sweptRadius)));

  vec2 cursorPixel = vec2(uCursorX, uCursorY) * vec2(uResolutionX, uResolutionY);

  float s = uCursorScale * (1.0 - uCursorPressAmount);

  // Early exit: bounding box check — skip all cursor math if pixel is far from cursor
  float maxRadius = max(60.0,cursorBodyRadius()) * s + 1.5 + 3.0*uCursorFadeBlur;

  float distToCursor = length(pixel - cursorPixel);
  float circleAA = 1.5 * max(1.0, max(uCircleTexelsPerPixel.x, uCircleTexelsPerPixel.y));

  vec2 trailResolution = vec2(uResolutionX, uResolutionY);
  float trailReach = 6.0 * uCursorScale + 0.5;
  bool needsTrail = insideClip && uTrailEnabled > 0.5 && uTrailCount > 1.0
    && all(greaterThanEqual(pixel, uTrailBounds.xy * trailResolution - trailReach))
    && all(lessThanEqual(pixel, uTrailBounds.zw * trailResolution + trailReach));

  bool needsCursor = insideClip && (uCursorOpacity > 0.01) && (distToCursor < maxRadius);
  bool needsRipple = !uFootageRipple && insideClip && uClickEffect > 1.5 && uCircleCount > 0
    && all(greaterThanEqual(uv, uRippleBounds.xy)) && all(lessThan(uv, uRippleBounds.zw));
  bool needsCircleHl = insideClip && uClickEffect < 1.5 && uCircleCount > 0;

  if (!needsCursor && !needsTemporal && !needsRipple && !needsCircleHl && !needsTrail) {
    outputColor = inputColor;
    return;
  }

  vec4 result = inputColor;
  if (needsRipple) {
    float coverage = 1.0;
    if (uRippleMaskChannel != 0) {
      vec2 maskUv = (uv - uRippleBounds.xy) / (uRippleBounds.zw - uRippleBounds.xy);
      vec4 mask = texture2D(uRippleMask, maskUv);
      coverage = uRippleMaskChannel == 1 ? mask.g : mask.a;
    }
    if (coverage > 0.0 && (uRippleMaskChannel != 1 || coverage >= 0.01)) {
      result = mix(inputColor, sampleRipple(inputColor, uv * vec2(uResolutionX, uResolutionY), uv), coverage);
    }
  }

  // Determine active cursor color (highlight when clicking)
  vec3 cursorColor = vec3(uCursorColorR, uCursorColorG, uCursorColorB);
  vec3 highlightColor = vec3(uHighlightColorR, uHighlightColorG, uHighlightColorB);

  // --- 1. Trail ---
  if (needsTrail) {
    float trailCoverage = 0.0;
    int trailCount = int(uTrailCount);
    for (int i = 0; i < 30; i++) {
      if (i >= trailCount - 1) break; // skip last point (cursor itself)
      vec2 tp = uTrailPoints[i];
      vec2 trailPos = tp.xy * vec2(uResolutionX, uResolutionY);
      float progress = float(i) / float(trailCount);
      float trailRadius = (2.0 + progress * 4.0) * uCursorScale;
      float trailAlpha = progress * uTrailOpacity * uCursorOpacity;
      float dist = length(pixel - trailPos);
      float mask = 1.0 - smoothstep(trailRadius - 0.5, trailRadius + 0.5, dist);
      float coverage = mask * trailAlpha;
      if (coverage > 0.001) trailCoverage += (1.0 - trailCoverage) * coverage;
    }
    if (trailCoverage > 0.0) {
      // The export blends overlay colors in encoded RGB. The scene buffer is linear.
      vec3 background = result.rgb;
      #ifdef CURSOR_PREMULTIPLIED_INPUT
      background /= max(result.a, 0.00001);
      #endif
      vec3 encoded = sRGBTransferOETF(vec4(background, 1.0)).rgb;
      float retainedAlpha = result.a * (1.0 - trailCoverage);
      float alpha = retainedAlpha + trailCoverage;
      encoded = (encoded * retainedAlpha + cursorColor * trailCoverage) / alpha;
      result = vec4(sRGBTransferEOTF(vec4(encoded, 1.0)).rgb, alpha);
      #ifdef CURSOR_PREMULTIPLIED_INPUT
      result.rgb *= alpha;
      #endif
    }
  }

  // --- 3. Circle highlight ---
  if (needsCircleHl) {
    for (int i = 0; i < 3; i++) {
      if (i >= uCircleCount) break;
      vec3 click = uCircles[i];
      float p = click.x;
      vec2 center = click.yz * vec2(uResolutionX, uResolutionY);
      float dist = length((pixel - center) * uCircleTexelsPerPixel);
      float radius = uCircleVideoWidth * mix(0.002, 0.03, 1.0 - pow(1.0 - p, 3.0));
      float alpha = smoothstep(0.0, 0.15, p) * (1.0 - smoothstep(0.15, 0.9, p));

      if (dist <= radius + circleAA) {
        float fill = 1.0 - smoothstep(radius - circleAA, radius + circleAA, dist);
        float halfWidth = 0.0007 * uCircleVideoWidth;
        float rim = 0.5 * (1.0 - smoothstep(halfWidth, halfWidth + circleAA, abs(dist - radius)));
        float visibleFill = fill * (1.0 - rim);
        float coverage = rim + visibleFill;
        if (coverage > 0.0) {
          vec3 color = highlightColor * (visibleFill / coverage);
          result = alphaBlend(result, vec4(color, coverage * 0.6 * alpha));
        }
      }
    }
  }

  vec2 imagePixel=vec2(pixel.x,uResolutionY-pixel.y);
  if(needsTemporal) {
    result=alphaBlend(result,temporalCursorBody(imagePixel));
  } else if(needsCursor && !temporalActive) {
    result=alphaBlend(result,sampledCursorBody(imagePixel,vec4(cursorPixel.x,uResolutionY-cursorPixel.y,s,uCursorRotation),uCursorTemporalEnabled>0.5?uCursorShutterStart.z:s,s));
  }

  outputColor = result;
}
`;
