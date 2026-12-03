import { invalidate } from '@react-three/fiber';
import { observeDecodedFrame } from './previewRedrawEvents';
import { VideoTexture, LinearFilter } from 'three';
import { useEditorStore } from '../../../stores/editor';
import { previewSample } from '../../../utils/timeline/previewTimeline';
import { sampleWebcam } from '../../../utils/camera/webcamTimeline';
import { containWebcam } from '../../../utils/camera/containWebcam';
import type { SilenceRange } from '../../../utils/camera/silence';
import type { CameraLayerFrame } from './CameraLayerPass';
import type { CameraOpacityFrame } from './hooks/useCameraTrajectory';

/** One decoded video and texture shared by the stage and lens foreground. */
export class CameraPreviewSource {
  private video:HTMLVideoElement|null=null;
  private texture:VideoTexture|null=null;
  private stopObserving:(()=>void)|null=null;
  ready=false;
  opacity:readonly CameraOpacityFrame[]=[];
  silence:readonly SilenceRange[]=[];
  setVideo=(video:HTMLVideoElement|null)=>{
    if(video===this.video)return;
    this.stopObserving?.();this.stopObserving=null;
    this.texture?.dispose();this.texture=null;this.video=video;
    if(video){this.texture=new VideoTexture(video);this.texture.minFilter=this.texture.magFilter=LinearFilter;this.texture.needsUpdate=true;
      const texture=this.texture;
      this.stopObserving=observeDecodedFrame(video,()=>{texture.needsUpdate=true;invalidate();});
    }
    invalidate();
  };
  frame(width:number,height:number,lens=false):CameraLayerFrame|null {
    if(!this.ready || !this.video || !this.texture || this.video.readyState<2)return null;
    const state=useEditorStore.getState(),sample=previewSample(state,state.currentTime);
    if(sample.sourceTime===null || !state.hasWebcam)return null;
    const trajectory = this.opacity[Math.floor(sample.sourceTime * 120 / 1000 + 1e-7)];
    const opacity = trajectory ? trajectory.stage * (lens ? trajectory.lens_content : 1) : 1;
    if (opacity <= 0) return null;

    const camera = sampleWebcam(state.visualSettings, state.webcamKeyframes, sample.sourceTime, this.silence);
    if (!camera.visible && !trajectory?.rect) return null;

    let rect: CameraLayerFrame['rect'];
    if (trajectory?.rect) {
      const [x, y, w, h] = trajectory.rect;
      rect = [x * width, y * height, w * width, h * height];
    } else if (camera.layout === 'fullscreen') {
      rect = [0, 0, width, height];
    } else {
      const bounds = containWebcam(camera.x, camera.y, camera.size, width, height);
      const side = bounds.size * width;
      rect = [bounds.x * width - side / 2, bounds.y * height - side / 2, side, side];
    }
    return {texture:this.texture,sourceWidth:this.video.videoWidth,sourceHeight:this.video.videoHeight,
      rect,
      shape:camera.layout==='fullscreen'?'fullscreen':camera.shape,
      mirrored:state.visualSettings.webcamMirrored ?? false,
      opacity};
  }
  dispose(){this.setVideo(null);}
}
