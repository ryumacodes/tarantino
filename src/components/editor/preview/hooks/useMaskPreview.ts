import type {RecordingMask} from '../../../../utils/masks/document';
import {useEffect,useMemo,useRef,type MutableRefObject} from 'react';
import {useFrame} from '@react-three/fiber';
import {DataTexture,Matrix3,Uniform,Vector2,Vector3,type MeshBasicMaterial,type Texture} from 'three';
import type {CursorEffectImpl} from '../CursorEffect';
import {footageRippleShader} from '../shaders/ripple.glsl';
import {useEditorStore} from '../../../../stores/editor';
import {previewSample} from '../../../../utils/timeline/previewTimeline';
import {resolveSourceCrop,type SourceCrop} from '../../../../utils/sourceCrop';
import {maskPixelBounds} from '../../../../utils/masks/geometry';
import {MaskSource} from '../MaskSource';
import {MaskStage} from '../MaskStage';
import {SourceTextureFilter,sourceFrameTime} from '../SourceTextureFilter';
import {sourceTextureTransform} from '../../../../utils/motion/sourceTextureTransform';

import type { PreparedPictureRef } from '../playback/usePreparedPicture';

const halfTurn = new Matrix3().set(-1,0,1, 0,-1,1, 0,0,1);

export function useMaskPreview(fallback:Texture|null,viewRef?:MutableRefObject<SourceCrop>,
  mipLimit?:(width:number,height:number)=>number|undefined,cursorEffectRef?:MutableRefObject<CursorEffectImpl|null>,
  presentationRef?:MutableRefObject<{sample?:ReturnType<typeof previewSample>}|null>, correctVideoUpload=false, prepared?:PreparedPictureRef, gap?:MutableRefObject<boolean>){
 const material=useRef<MeshBasicMaterial>(null);
 const encodedMask=useRef({value:false});
 const ripple=useMemo(()=>({
  footageRipple:new Uniform(false),rippleMapStep:new Uniform(new Vector2()),
  uResolutionX:new Uniform(1),uResolutionY:new Uniform(1),uRippleSize:new Uniform(0.04),
  uRippleReads:new Uniform(4),uCircleCount:new Uniform(0),uCircleVideoWidth:new Uniform(1),
  uCircles:new Uniform(Array.from({length:3},()=>new Vector3())),uCircleTexelsPerPixel:new Uniform(new Vector2(1,1)),
 }),[]);
 // Publish the click state between cursor sampling and shutter rendering.
 useFrame(()=>{
  const effect=cursorEffectRef?.current;
  const map=material.current?.map;
  ripple.footageRipple.value=!!(effect?.hasRipple && map?.isRenderTargetTexture && encodedMask.current.value);
  if(!effect || !map || !ripple.footageRipple.value)return;
  const uniforms=effect.uniforms;
  const bounds=uniforms.get('uRippleBounds')!.value;
  for(const key of ['uResolutionX','uResolutionY','uRippleSize','uRippleReads','uCircleCount',
    'uCircleVideoWidth','uCircles','uCircleTexelsPerPixel'] as const) {
   ripple[key].value=uniforms.get(key)!.value;
  }
  ripple.rippleMapStep.value.set(map.repeat.x/((bounds.z-bounds.x)*ripple.uResolutionX.value),
    map.repeat.y/((bounds.w-bounds.y)*ripple.uResolutionY.value));
  effect.markFootageRipple();
 },-.6);
 const black=useMemo(()=>{
  const texture=new DataTexture(new Uint8Array([0,0,0,255]),1,1);
  texture.needsUpdate=true;
  return texture;
 },[]);
 useEffect(()=>()=>black.dispose(),[black]);
 const filter=useRef(new SourceTextureFilter());
 const maskRevision=useRef(0);
 const resources=useRef<{key:string;source:MaskSource;stage:MaskStage;last?:{texture:Texture;version:number;time:number;mask:RecordingMask}}|null>(null);
 useEffect(()=>()=>{resources.current?.source.dispose();resources.current?.stage.dispose();resources.current=null;filter.current.dispose();},[]);
 // Publish the filtered frame after the source crop and before shutter sampling.
 useFrame(({gl})=>{
  const blackGap=gap?.current;
  const texture=prepared?.current?.texture ?? fallback;
  const rotateUpload=correctVideoUpload && texture===fallback;
  if(!material.current||!texture){
   if(material.current?.map){material.current.map=null;material.current.needsUpdate=true;}
   return;
  }
  if(!material.current.userData.maskDecode){
   material.current.userData.maskDecode=true;
   material.current.onBeforeCompile=shader=>{
    shader.uniforms.maskEncoded=encodedMask.current;
    Object.assign(shader.uniforms,ripple);
    shader.fragmentShader=shader.fragmentShader.replace('#include <map_pars_fragment>',
     `#include <map_pars_fragment>
      #ifdef USE_MAP
      ${footageRippleShader}
      #endif`);
    shader.fragmentShader='uniform bool maskEncoded;\n'+shader.fragmentShader;
    shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',`#include <map_fragment>
     if(maskEncoded)diffuseColor.rgb=mix(pow((diffuseColor.rgb+0.055)/1.055,vec3(2.4)),
       diffuseColor.rgb/12.92,lessThanEqual(diffuseColor.rgb,vec3(0.04045)));
     #ifdef USE_MAP
     if(footageRipple){
       vec4 linear=sampleRipple(vec4(diffuseColor.rgb*diffuseColor.a,diffuseColor.a),gl_FragCoord.xy,
         gl_FragCoord.xy/vec2(uResolutionX,uResolutionY));
       diffuseColor=vec4(linear.rgb/max(linear.a,0.00001),linear.a);
     }
     #endif`);
   };
   material.current.needsUpdate=true;
  }
  encodedMask.current.value=false;
  const state=useEditorStore.getState(),sample=presentationRef?.current?.sample??previewSample(state,state.currentTime);
  let output:Texture|null=sample.sourceTime===null?null:texture;
  const path=sample.sourceFilePath??state.videoFilePath;
  const mask=blackGap||sample.sourceTime===null?undefined:state.masks.find(item=>!item.disabled&&item.sourceFilePath===path
   &&item.sourceStartMs<=sample.sourceTime!&&item.sourceEndMs>sample.sourceTime!);
  const image=texture.image as {videoWidth?:number;videoHeight?:number;displayWidth?:number;displayHeight?:number;width?:number;height?:number;currentTime?:number};
  const width=image?.videoWidth??image?.displayWidth??image?.width,height=image?.videoHeight??image?.displayHeight??image?.height;
  const frameTime=sourceFrameTime(texture);
  if(mask&&width&&height){
   const sourceWidth=path===state.videoFilePath?(state.videoWidth??width):(mask.coordinateSpace?.sourceWidth??width);
   const sourceHeight=path===state.videoFilePath?(state.videoHeight??height):(mask.coordinateSpace?.sourceHeight??height);
   // Native export resolves an explicit crop against the primary recording.
   const crop=state.visualSettings.sourceCrop&&state.videoWidth&&state.videoHeight
    ?resolveSourceCrop(state.visualSettings.sourceCrop,state.videoWidth,state.videoHeight)
    :resolveSourceCrop({x:0,y:0,width:1,height:1},sourceWidth,sourceHeight);
   const decodedWidth=Math.max(1,Math.round(crop.width*width/sourceWidth)),decodedHeight=Math.max(1,Math.round(crop.height*height/sourceHeight));
   const scaleX=decodedWidth/crop.width,scaleY=decodedHeight/crop.height;
   const key=[crop.x,crop.y,crop.width,crop.height,sourceWidth,sourceHeight,decodedWidth,decodedHeight].join(':');
   if(resources.current?.key!==key){
    resources.current?.source.dispose();resources.current?.stage.dispose();
    resources.current={key,source:new MaskSource({...crop,sourceWidth,sourceHeight},decodedWidth,decodedHeight),stage:new MaskStage(decodedWidth,decodedHeight)};
   }
   const {source,stage}=resources.current!,rect=maskPixelBounds(mask,crop);
   const last=resources.current!.last,time=frameTime;
   if(!last||last.texture!==texture||last.version!==texture.version||last.time!==time||last.mask!==mask){
    stage.update(gl,source.update(gl,texture,rotateUpload),{rect:[rect.x*scaleX,rect.y*scaleY,rect.width*scaleX,rect.height*scaleY],
     radius:16*scaleX,opacity:1,highlightOpacity:mask.highlightOpacity,sensitive:mask.type==='sensitive-data'});
    resources.current!.last={texture,version:texture.version,time,mask};
    maskRevision.current++;
   }
   output=stage.target.texture;
   encodedMask.current.value=true;
   const view=viewRef?.current??{x:0,y:0,width:1,height:1};
   output.repeat.set(view.width,view.height);output.offset.set(view.x,1-view.y-view.height);output.updateMatrix();
  }
  if(output&&width&&height){
   const view=viewRef?.current??{x:0,y:0,width:1,height:1};
   const transform=sourceTextureTransform(output.matrix,view);
   const dimensions=output.isRenderTargetTexture?output.image as {width:number;height:number}:{width,height};
   const filteredWidth=Math.max(1,Math.round(dimensions.width*transform.elements[0]));
   const filteredHeight=Math.max(1,Math.round(dimensions.height*transform.elements[4]));
   if(rotateUpload && output===texture)transform.premultiply(halfTurn);
   // Prepare the full-size filter during a leading edit using opaque black pixels.
   output=filter.current.update(gl,blackGap?black:output,filteredWidth,filteredHeight,transform,
    `${texture.version}:${frameTime}:${maskRevision.current}`,mipLimit?.(filteredWidth,filteredHeight));
   output.repeat.set(view.width,view.height);output.offset.set(view.x,1-view.y-view.height);output.updateMatrix();
   encodedMask.current.value=true;
  }
  if(blackGap && !encodedMask.current.value)output=black;
  if(material.current.map!==output){material.current.map=output;material.current.needsUpdate=true;}
 },-.75);
 return material;
}
