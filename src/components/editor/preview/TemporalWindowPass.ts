import {
  Camera, GLSL3, Matrix3, Mesh, NoBlending, PlaneGeometry, RawShaderMaterial,
  Scene, Texture, Vector2, Vector3, Vector4, WebGLRenderer, WebGLRenderTarget,
} from 'three';
import { shutterMipLevel } from '../../../utils/motion/shutterMipLevel';
import { LoupePyramid } from './LoupePyramid';
import { temporalWindowShader } from './shaders/temporalWindow.glsl';

export interface ShutterRipple {
  clicks: Vector3[];
  count: number;
  sourceSize: Vector2;
  videoWidth: number;
  size: number;
}

export interface TemporalWindowInputs {
  source: Texture;
  fixedDisplay?: boolean;
  playing?: boolean;
  mask: Texture;
  shadow: Texture;
  /** All rectangles/positions are in top-left output pixels; rectangles are center + size. */
  before: readonly [number,number,number,number];
  now: readonly [number,number,number,number];
  inputSize: readonly [number,number];
  baseCenter: readonly [number,number];
  sourceSize: readonly [number,number];
  cornerRadius: number;
  hasNativeMask: boolean;
  shadowEnabled: boolean;
  ripple?: ShutterRipple;
  sourceTransform?: Matrix3;
  maskTransform?: Matrix3;
}

/** Renders a premultiplied moving window/shadow layer. Input textures are borrowed. */
export class TemporalWindowPass {
  readonly target: WebGLRenderTarget;
  private sourcePyramid: LoupePyramid | null = null;
  private readonly scene = new Scene();
  private readonly camera = new Camera();
  private readonly geometry = new PlaneGeometry(2,2);
  private readonly material = new RawShaderMaterial({
    glslVersion: GLSL3, blending: NoBlending, depthTest: false, depthWrite: false,
    vertexShader: 'precision highp float; in vec3 position; void main(){gl_Position=vec4(position,1.0);}',
    fragmentShader: temporalWindowShader,
    uniforms: {
      uCircles:{value:Array.from({length:3},()=>new Vector3())},uCircleCount:{value:0},
      rippleSourceSize:{value:new Vector2(1,1)},uCircleVideoWidth:{value:1},uRippleReads:{value:4},uRippleSize:{value:.04},
      sourceTexture:{value:null},maskTexture:{value:null},shadowTexture:{value:null},
      sourceTransform:{value:new Matrix3()},maskTransform:{value:new Matrix3()},
      outputSize:{value:new Vector2()},inputSize:{value:new Vector2()},baseCenter:{value:new Vector2()},sourceSize:{value:new Vector2()},
      shutterStart:{value:new Vector4()},shutterNow:{value:new Vector4()},
      fetchBudget:{value:16},fetchSpan:{value:4},fixedDisplay:{value:0},cornerRadius:{value:0},hasNativeMask:{value:0},shadowEnabled:{value:0},
    },
  });

  private readonly rippleMaterial=this.material.clone();
  private readonly mesh=new Mesh(this.geometry,this.material);

  constructor(width: number,height: number) {
    this.target=new WebGLRenderTarget(width,height,{depthBuffer:false});
    this.target.texture.name='Temporal window foreground';
    this.rippleMaterial.uniforms=this.material.uniforms;
    this.rippleMaterial.defines={SHUTTER_RIPPLE:1};
    this.scene.add(this.mesh);
  }

  prepare(renderer: WebGLRenderer) {
    // Warm both programs before playback so a press does not compile a shader.
    this.mesh.material=this.rippleMaterial;
    try { renderer.compile(this.scene, this.camera); }
    finally { this.mesh.material=this.material; }
    renderer.compile(this.scene, this.camera);
  }

  render(renderer: WebGLRenderer,width: number,height: number,input: TemporalWindowInputs) {
    this.mesh.material=input.ripple ? this.rippleMaterial : this.material;
    const output=this.target;
    output.setSize(width,height);
    const u=this.material.uniforms;
    u.uCircleCount.value=input.ripple?.count??0;
    if(input.ripple) {
      u.uCircles.value=input.ripple.clicks;
      u.rippleSourceSize.value.copy(input.ripple.sourceSize);
      u.uCircleVideoWidth.value=input.ripple.videoWidth;
      u.uRippleSize.value=input.ripple.size;
      u.uRippleReads.value=input.playing?4:32;
    }
    u.sourceTexture.value=input.source;u.maskTexture.value=input.mask;u.shadowTexture.value=input.shadow;
    u.outputSize.value.set(width,height);u.inputSize.value.set(...input.inputSize);
    u.baseCenter.value.set(...input.baseCenter);u.sourceSize.value.set(...input.sourceSize);
    u.shutterStart.value.set(...input.before);u.shutterNow.value.set(...input.now);
    u.fixedDisplay.value=Number(input.fixedDisplay??false);
    u.fetchBudget.value=input.playing?6:16;u.fetchSpan.value=input.playing?16:4;
    u.cornerRadius.value=input.cornerRadius;u.hasNativeMask.value=Number(input.hasNativeMask);u.shadowEnabled.value=Number(input.shadowEnabled);
    u.sourceTransform.value.identity();u.maskTransform.value.identity();
    if(input.sourceTransform) u.sourceTransform.value.copy(input.sourceTransform);
    if(input.maskTransform) u.maskTransform.value.copy(input.maskTransform);
    const [sourceWidth,sourceHeight]=input.sourceSize.map(Math.round);
    const canonical=u.sourceTransform.value.elements.every((value:number,index:number)=>
      Math.abs(value-Number(index%4===0))<1e-10);
    const moving=input.before.some((value,index)=>Math.abs(value-input.now[index])>0.01);
    const filtered=input.source.mipmaps.length>1&&canonical;
    if(!filtered&&(moving||sourceWidth>input.inputSize[0]||sourceHeight>input.inputSize[1])) {
      if(this.sourcePyramid?.width!==sourceWidth||this.sourcePyramid.height!==sourceHeight) {
        this.sourcePyramid?.dispose();this.sourcePyramid=new LoupePyramid(sourceWidth,sourceHeight);
      }
      const lastLevel=shutterMipLevel(input.sourceSize,input.before,input.now,[width,height],
        u.fetchBudget.value,u.fetchSpan.value);
      this.sourcePyramid.target.texture.anisotropy=Math.min(4,renderer.capabilities.getMaxAnisotropy());
      this.sourcePyramid.update(renderer,input.source,u.sourceTransform.value,lastLevel);
      u.sourceTexture.value=this.sourcePyramid.target.texture;u.sourceTransform.value.identity();
    }
    const target=renderer.getRenderTarget(),face=renderer.getActiveCubeFace(),mip=renderer.getActiveMipmapLevel();
    const viewport=renderer.getViewport(new Vector4()),scissor=renderer.getScissor(new Vector4());
    const scissorTest=renderer.getScissorTest(),autoClear=renderer.autoClear;
    try {
      renderer.autoClear=false;renderer.setScissorTest(false);renderer.setRenderTarget(output);
      renderer.setViewport(0,0,width,height);renderer.render(this.scene,this.camera);
    } finally {
      renderer.autoClear=autoClear;renderer.setRenderTarget(target,face,mip);
      renderer.setViewport(viewport);renderer.setScissor(scissor);renderer.setScissorTest(scissorTest);
    }
    return output.texture;
  }

  dispose() {this.sourcePyramid?.dispose();this.geometry.dispose();this.material.dispose();this.rippleMaterial.dispose();this.target.dispose();}
}
