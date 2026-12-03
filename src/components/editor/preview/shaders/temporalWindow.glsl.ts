import { temporalCoverageShader } from './temporalCoverage.glsl';

import {rippleField,rippleSampling} from './ripple.glsl';

export const temporalWindowShader = `
precision highp float;
precision highp int;
uniform sampler2D sourceTexture, maskTexture, shadowTexture;
uniform mat3 sourceTransform, maskTransform;
uniform vec2 outputSize, inputSize, baseCenter, sourceSize;
uniform vec4 shutterStart, shutterNow;
uniform float fetchBudget, fetchSpan;
uniform float cornerRadius, hasNativeMask, shadowEnabled, fixedDisplay;
layout(location=0) out vec4 outputColor;
uniform int uCircleCount;
uniform vec3 uCircles[3];
uniform vec2 rippleSourceSize;
uniform float uCircleVideoWidth, uRippleReads;
const vec2 uCircleTexelsPerPixel=vec2(1.0);
${temporalCoverageShader}
float shutterSamplePhase(vec2 pixel) {
  ivec2 cell=ivec2(pixel);int rank=0;
  for(int bit=0;bit<3;bit++) {
    rank=rank*4+2*((cell.x^cell.y)&1)+(cell.y&1);
    cell=cell>>1;
  }
  return float(rank)/64.0;
}
vec4 sourceColor(vec2 uv) {
  vec2 inset=0.5/sourceSize;
  uv=clamp(uv,inset,vec2(1.0)-inset);
  vec2 footprint=sourceSize/shutterStart.zw;
  float lod=max(0.0,log2(max(footprint.x,footprint.y)));
  return textureLod(sourceTexture,(sourceTransform*vec3(uv.x,1.0-uv.y,1.0)).xy,lod);
}
vec4 sourceSegment(vec2 uv,vec2 delta,int count) {
  uv=clamp(uv,vec2(0.0),vec2(1.0));
  vec2 footprint=sourceSize/shutterStart.zw;
  float lod=max(0.0,log2(max(footprint.x,footprint.y)));
  vec2 texels=delta*sourceSize;
  vec2 along=delta/float(count);
  vec2 across=vec2(-texels.y,texels.x)/max(length(texels),0.000001)*exp2(lod)/sourceSize;
  return textureGrad(sourceTexture,(sourceTransform*vec3(uv.x,1.0-uv.y,1.0)).xy,
    (sourceTransform*vec3(along*vec2(1.0,-1.0),0.0)).xy,
    (sourceTransform*vec3(across*vec2(1.0,-1.0),0.0)).xy);
}
vec4 shutterFootage(vec2 uv,vec2 delta,int count) {
  return count==0 ? sourceColor(uv) : sourceSegment(uv,delta,count);
}
#ifdef SHUTTER_RIPPLE
${rippleField}
vec4 rippleTap(vec2 uv,vec2 resolution,vec2 delta,int count) {
  vec4 color=shutterFootage(uv,delta,count);
  vec2 inset=min(uv,1.0-uv)*sourceSize;
  vec2 footprint=sourceSize/shutterStart.zw;
  color.a*=smoothstep(-1.5*max(1.0,max(footprint.x,footprint.y)),0.0,min(inset.x,inset.y));
  return vec4(color.rgb*color.a,color.a);
}
vec4 rippleResult(vec3 encoded,float alpha){return vec4(encoded,alpha);}
${rippleSampling}
vec4 sampleShutterFootage(vec2 uv,vec2 delta,int count,vec2 pixel) {
  vec4 color=shutterFootage(uv,delta,count);
  return rippleSampleAt(color,uv*rippleSourceSize,uv,rippleSourceSize,floor(pixel),delta,count);
}
#else
vec4 sampleShutterFootage(vec2 uv,vec2 delta,int count,vec2 pixel) {
  return shutterFootage(uv,delta,count);
}
#endif
int shutterFetchCount(vec2 delta) {
  vec2 texelsPerPixel=sourceSize/shutterStart.zw;
  float pixelsPerTexel=inversesqrt(max(max(texelsPerPixel.x*texelsPerPixel.x,texelsPerPixel.y*texelsPerPixel.y),1e-8));
  return int(clamp(ceil(length(delta*sourceSize)*pixelsPerTexel/fetchSpan),1.0,fetchBudget));
}
float windowDistance(vec2 pixel,vec4 rect) {
  float fallback=hasNativeMask>0.5?0.0:min(inputSize.x,inputSize.y)*0.022;
  float radius=min(max(cornerRadius,fallback)*rect.z/inputSize.x,min(rect.z,rect.w)*0.5);
  vec2 q=abs(pixel-rect.xy)-rect.zw*0.5+vec2(radius);
  return length(max(q,vec2(0.0)))+min(max(q.x,q.y),0.0)-radius;
}
vec4 windowShadow(vec2 pixel,vec4 rect) {
  vec2 local=(pixel-rect.xy)/rect.zw*inputSize+baseCenter;
  vec2 uv=local/outputSize;
  if(any(lessThan(uv,vec2(0.0)))||any(greaterThan(uv,vec2(1.0)))) return vec4(0.0);
  vec4 shadow=texture(shadowTexture,vec2(uv.x,1.0-uv.y));
  return vec4(shadow.rgb*shadow.rgb*shadow.a,shadow.a);
}
float maskCoverage(vec2 bottomUv) {
  if(hasNativeMask<0.5) return 1.0;
  return texture(maskTexture,(maskTransform*vec3(bottomUv,1.0)).xy).r;
}
vec4 displayContent(vec2 pixel) {
  vec2 local=pixel-baseCenter+inputSize*0.5;
  vec4 content=vec4(0.0);
  if(all(greaterThanEqual(local,vec2(0.0)))&&all(lessThan(local,inputSize))) {
    vec2 a=(pixel-shutterStart.xy)/shutterStart.zw+vec2(0.5);
    vec2 b=(pixel-shutterNow.xy)/shutterNow.zw+vec2(0.5);
    bool slow=length((b-a)*shutterStart.zw)<1.0;
    int count=slow?1:shutterFetchCount(b-a);
    for(int tap=0;tap<16;tap++) {
      if(tap>=count) break;
      vec2 uv=clamp(mix(a,b,(float(tap)+(slow?0.5:shutterSamplePhase(pixel)))/float(count)),vec2(0.0),vec2(1.0));
      vec4 value=sampleShutterFootage(uv,b-a,slow?0:count,pixel);
      content+=vec4(value.rgb*value.rgb*value.a,value.a)/float(count);
    }
    float radius=min(cornerRadius,min(inputSize.x,inputSize.y)*0.5);
    vec2 q=abs(pixel-baseCenter)-inputSize*0.5+vec2(radius);
    float distance=length(max(q,vec2(0.0)))-radius;
    float alpha=radius>0.0?1.0-smoothstep(-0.5,0.5,distance):1.0;
    vec2 maskUv=local/inputSize;
    alpha*=maskCoverage(vec2(maskUv.x,1.0-maskUv.y));
    content*=alpha;
  }
  if(content.a>0.0)content.rgb=sqrt(max(content.rgb/content.a,vec3(0.0)))*content.a;
  if(shadowEnabled>0.5 && content.a!=1.0) {
    vec2 uv=pixel/outputSize;
    vec4 shadow=texture(shadowTexture,vec2(uv.x,1.0-uv.y));
    content+=vec4(shadow.rgb*shadow.a,shadow.a)*(1.0-content.a);
  }
  return content;
}
void main() {
  vec2 pixel=vec2(gl_FragCoord.x,outputSize.y-gl_FragCoord.y);
  if(fixedDisplay>0.5){outputColor=displayContent(pixel);return;}
  vec4 before=shutterStart,now=shutterNow;
  vec2 low=min(before.xy-before.zw*0.5,now.xy-now.zw*0.5)-vec2(1.0);
  vec2 high=max(before.xy+before.zw*0.5,now.xy+now.zw*0.5)+vec2(1.0);
  if(shadowEnabled>0.5) {
    vec2 startUv=-baseCenter/inputSize,endUv=(outputSize-baseCenter)/inputSize;
    low=min(low,min(before.xy+startUv*before.zw,now.xy+startUv*now.zw));
    high=max(high,max(before.xy+endUv*before.zw,now.xy+endUv*now.zw));
  }
  outputColor=vec4(0.0);
  if(any(lessThan(pixel,low))||any(greaterThan(pixel,high))) return;
  vec2 uvStart=(pixel-before.xy)/before.zw+vec2(0.5),uvEnd=(pixel-now.xy)/now.zw+vec2(0.5);
  if(length((uvEnd-uvStart)*before.zw)<1.0) {
    vec4 rect=(before+now)*0.5;
    vec2 uv=clamp((uvStart+uvEnd)*0.5,vec2(0.0),vec2(1.0));
    vec4 color=sampleShutterFootage(uv,vec2(0.0),0,pixel);
    float mask=maskCoverage(vec2(uv.x,1.0-uv.y));
    float alpha=color.a*mask*(1.0-smoothstep(-0.5,0.5,windowDistance(pixel,rect)));
    vec4 content=vec4(color.rgb*color.rgb*alpha,alpha);
    if(shadowEnabled>0.5)content+=windowShadow(pixel,rect)*(1.0-content.a);
    outputColor=vec4(sqrt(max(content.rgb*content.a,vec3(0.0))),content.a);
    return;
  }
  vec3 distance=motionFitDistance(windowDistance(pixel,before),windowDistance(pixel,(before+now)*0.5),windowDistance(pixel,now));
  vec3 coverage=motionCoverageRamp(distance,0.0,0.5);
  vec2 roots=motionLevelRoots(distance,0.0,0.0,1.0);
  float edges[4]=float[4](0.0,min(roots.x,roots.y),max(roots.x,roots.y),1.0);
  vec4 accumulated=vec4(0.0);float totalWeight=0.0;
  for(int segment=0;segment<3;segment++) {
    float start=edges[segment],end=edges[segment+1],span=end-start;
    if(span<0.0001) continue;
    float alpha=motionIntegrateCoverage(coverage,start,end)/span;
    vec4 content=vec4(0.0);
    if(alpha>0.001) {
      vec2 a=mix(uvStart,uvEnd,start),b=mix(uvStart,uvEnd,end);
      int count=shutterFetchCount(b-a);
      for(int tap=0;tap<16;tap++) {
        if(tap>=count) break;
        vec2 uv=clamp(mix(a,b,(float(tap)+shutterSamplePhase(pixel))/float(count)),vec2(0.0),vec2(1.0));
        vec4 color=sampleShutterFootage(uv,b-a,count,pixel);
        float mask=maskCoverage(vec2(uv.x,1.0-uv.y));
        float opacity=color.a*mask;
        content+=vec4(color.rgb*color.rgb*opacity,opacity)/float(count);
      }
      content*=alpha;
    }
    if(shadowEnabled>0.5 && content.a<0.999) content+=windowShadow(pixel,mix(before,now,(start+end)*0.5))*(1.0-content.a);
    float weight=span*(1.0+2.0*smoothstep(0.0,1.0,1.0-content.a));
    accumulated+=content*weight;totalWeight+=weight;
  }
  if(totalWeight<=0.0 || accumulated.a<=0.0) return;
  float alpha=accumulated.a/totalWeight;
  outputColor=vec4(sqrt(max(accumulated.rgb/accumulated.a,vec3(0.0)))*alpha,alpha);
}
`;
