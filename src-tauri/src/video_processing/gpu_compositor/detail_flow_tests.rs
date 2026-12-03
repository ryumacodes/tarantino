use super::*;
use crate::video_processing::{detail_kernel::{DetailKernel, Model}, detail_policy::{DetailPolicy, Quality},
    detail_region, loupe::mip_pyramid::MipPyramid};

fn policy() -> DetailPolicy {
    DetailPolicy { quality: Quality::Export, motion_pixels: 0.0, blur_strength: 0.0,
        projected_scale: 4.0, input_resolution: 1.0, magnifier_presence: 0.0, magnifier: false }
}

#[test]
#[ignore = "native GPU and externally supplied detail models"]
fn detail_flow_uses_current_source_and_clears_unrequested_frames() {
    let paths = ["TARANTINO_DETAIL_MODEL_2", "TARANTINO_DETAIL_MODEL_4"];
    let models: [Model; 2] = paths.map(|key| serde_json::from_slice(
        &std::fs::read(std::env::var(key).unwrap()).unwrap()).unwrap());
    let settings=serde_json::from_value(serde_json::json!({
        "resolution":{"width":64,"height":64}, "capture_mode":"window",
        "visual_settings":{"padding":0,"corner_radius":0,"shadow_enabled":false}
    })).unwrap();
    for scale in [1.0,2.0] {
        let mut config=build_gpu_config_with_webcam(&settings,&None,Some(32),Some(32));
        config.source_size=[32,32];
        config.motion_blur_enabled=true;
        let camera=ZoomFrameState {rect:None,scale,center_x:0.5,center_y:0.5};
        let rect=motion::window_rect(&camera,&config).map(f64::from);
        let plan=detail_region::projected([32,32],[0.0,0.0,1.0,1.0],
            [rect[0]-rect[2]/2.0,rect[1]-rect[3]/2.0,rect[2],rect[3]], [0.0,0.0,64.0,64.0]).unwrap();
        let mut actual=GpuCompositor::new(config.clone(),None,1.0,[1.0;3],None).unwrap();
        let mut reference=GpuCompositor::new(config,None,1.0,[1.0;3],None).unwrap();
        actual.configure_detail([&models[0],&models[1]],8*1024*1024).unwrap();
        let kernel=DetailKernel::new(&reference.device,&models[usize::from(plan.scale==4)]).unwrap();
        let mut original=None;
        for (revision,invert,masked) in [(1,false,false),(1,false,false),(2,true,false),
            (3,false,false),(4,false,true),(5,false,false)] {
            let mask=|| masked.then_some(crate::video_processing::mask_composite::MaskPlacement {
                rect:[8.0,8.0,16.0,16.0],radius:0.0,opacity:1.0,highlight_opacity:0.5,sensitive:true });
            actual.set_source_mask(mask()).unwrap();
            reference.set_source_mask(mask()).unwrap();
            let source:Vec<u8>=(0..32*32).flat_map(|i| {
                let value=if ((i%32)/3+(i/32)/3)%2==0 {40} else {210};
                let value=if invert {255-value} else {value};
                [value,value,value,255]
            }).collect();
            reference.set_detail_texture(None,[0.0;4],0.0).unwrap();
            let baseline=reference.composite_frame(&source,&camera,None).unwrap();
            let mut encoder=reference.device.create_command_encoder(&Default::default());
            let enhanced=kernel.encode(&reference.device,&mut encoder,reference.sampled_source(),&plan).unwrap();
            let pyramid=MipPyramid::new(&reference.device,&enhanced).unwrap();
            pyramid.encode(&mut encoder);
            reference.queue.submit([encoder.finish()]);
            reference.set_detail_texture(Some(pyramid.texture()),plan.output_window.map(|v|v as f32),1.0).unwrap();
            let expected=reference.composite_frame(&source,&camera,None).unwrap();
            assert_ne!(expected,baseline,"fixture must visibly exercise enhancement");
            actual.set_detail_frame(revision,policy()).unwrap();
            let result=actual.composite_frame(&source,&camera,None).unwrap();
            assert_eq!(result,expected,"scale={scale}, revision={revision}");
            if invert || masked {assert_ne!(original.as_ref().unwrap(),&result);} else {
                if let Some(original)=&original {assert_eq!(original,&result);} else {original=Some(result);}
            }
            let unrequested=actual.composite_frame(&source,&camera,None).unwrap();
            assert_eq!(unrequested,baseline,"enhancement leaked into an unrequested frame");
            let mut disabled=policy();
            disabled.quality=Quality::Playback;
            actual.set_detail_frame(revision,disabled).unwrap();
            assert_eq!(actual.composite_frame(&source,&camera,None).unwrap(),baseline);
        }
    }
}
