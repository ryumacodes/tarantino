use super::*;

#[test]
#[ignore = "native GPU; instant camera blur suppression preserves cursor motion"]
fn instant_camera_keeps_independent_cursor_blur() {
    let settings=serde_json::from_value(serde_json::json!({
        "resolution":{"width":128,"height":128},
        "visual_settings":{"padding":0,"corner_radius":0,"shadow_enabled":false}
    })).unwrap();
    let source:Vec<u8>=(0..128*128).flat_map(|i| {
        let value=if (i%128)/4%2==0 {30} else {180};
        [value,value,value,255]
    }).collect();
    let shape=RgbaImage::from_pixel(1,1,image::Rgba([255;4]));
    let before=ZoomFrameState{rect:None,scale:1.4,center_x:0.4,center_y:0.5};
    let now=ZoomFrameState{rect:None,scale:2.0,center_x:0.6,center_y:0.5};
    let mut old_cursor=crate::cursor_renderer::CursorFrameState::default();
    old_cursor.x=0.35;old_cursor.y=0.5;old_cursor.opacity=1.0;
    let mut cursor=old_cursor.clone();cursor.x=0.65;
    for window in [false,true] {
        let mut config=build_gpu_config_with_webcam(&settings,&None,Some(128),Some(128));
        config.window_mode=window;config.frame_rate=60.0;
        config.motion_blur_pan_intensity=1.0;config.motion_blur_zoom_intensity=1.0;
        let mut compositor=GpuCompositor::new(config,Some(&shape),1.0,[1.0;3],None).unwrap();
        let mut frames=Vec::new();
        for (enabled,suppressed,cursor_strength) in [(true,true,1.0),(true,false,1.0),
            (true,true,0.0),(false,false,1.0)] {
            compositor.set_motion_blur_enabled(enabled);
            compositor.set_camera_blur_suppressed(suppressed);
            compositor.config.motion_blur_cursor_intensity=cursor_strength;
            compositor.reset_motion_history();
            compositor.composite_frame(&source,&before,Some(&old_cursor)).unwrap();
            let (start,end)=compositor.camera_shutter(&now);
            assert_eq!(start==end,suppressed||!enabled);
            frames.push(compositor.composite_frame(&source,&now,Some(&cursor)).unwrap());
        }
        assert_ne!(frames[0],frames[1],"instant camera must remove screen blur");
        assert_ne!(frames[0],frames[2],"cursor motion must remain visible");
        assert_eq!(frames[2],frames[3],"both blur controls off must match global disable");
    }
}

#[test]
#[ignore = "native GPU; instant camera motion bypasses temporal blur and restores it"]
fn instant_motion_blur_toggle_matches_unblurred_frame() {
    let settings=serde_json::from_value(serde_json::json!({
        "resolution":{"width":128,"height":128},
        "visual_settings":{"padding":0,"corner_radius":0,"shadow_enabled":false}
    })).unwrap();
    for window in [false,true] {
        let mut config=build_gpu_config_with_webcam(&settings,&None,Some(128),Some(128));
        config.window_mode=window;
        config.motion_blur_enabled=true;
        config.motion_blur_pan_intensity=1.0;
        config.motion_blur_zoom_intensity=1.0;
        let source:Vec<u8>=(0..128*128).flat_map(|i|
            [if (i%128)/4%2==0 {20} else {230};4]).collect();
        let mut source=source;
        for pixel in source.chunks_exact_mut(4) {pixel[3]=255;}
        let before=ZoomFrameState{rect:None,scale:1.4,center_x:0.3,center_y:0.5};
        let now=ZoomFrameState{rect:None,scale:2.0,center_x:0.6,center_y:0.5};
        let mut compositor=GpuCompositor::new(config,None,1.0,[1.0;3],None).unwrap();
        let mut frames=Vec::new();
        for enabled in [true,false,true] {
            compositor.set_motion_blur_enabled(enabled);
            compositor.reset_motion_history();
            compositor.composite_frame(&source,&before,None).unwrap();
            frames.push(compositor.composite_frame(&source,&now,None).unwrap());
        }
        compositor.set_motion_blur_enabled(false);
        compositor.reset_motion_history();
        let still=compositor.composite_frame(&source,&now,None).unwrap();
        assert_eq!(frames[1],still);
        assert_ne!(frames[0],still,"fixture must visibly exercise temporal blur");
        assert_eq!(frames[0],frames[2],"blur must return after the instant window");
    }
}

#[test]
#[ignore = "native GPU; verifies cropped enhancement placement against source pixels"]
fn projected_detail_matches_source_under_crop_and_anisotropic_zoom() {
    let settings=serde_json::from_value(serde_json::json!({
        "resolution":{"width":128,"height":128},
        "visual_settings":{"padding":0,"corner_radius":0,"shadow_enabled":false}
    })).unwrap();
    let source:Vec<u8>=(0..128).flat_map(|y|(0..128).flat_map(move |x|
        [(x*2) as u8,(y*2) as u8,0,255])).collect();
    for window in [false,true] {for motion_case in 0..3 {
        let moving=motion_case!=0;
        let mut config=build_gpu_config_with_webcam(&settings,&None,Some(128),Some(128));
        config.motion_blur_enabled=moving;
        config.motion_blur_pan_intensity=1.0;
        config.motion_blur_zoom_intensity=1.0;
        config.frame_rate=60.0;
        config.window_mode=window;
        config.source_uv=[0.2,0.1,0.6,0.8];
        let camera=ZoomFrameState { scale:2.0,center_x:0.45,center_y:0.55,
            rect:window.then_some([-0.35,-0.2,1.8,1.5]) };
        let previous=if motion_case==2 {
            ZoomFrameState { scale:2.2,center_x:0.35,center_y:0.65,
                rect:window.then_some([-0.55,-0.1,2.0,1.6]) }
        } else {
            ZoomFrameState { scale:2.0,center_x:0.40,center_y:0.55,
                rect:window.then_some([-0.45,-0.2,1.8,1.5]) }
        };
        let (start,end)=motion::shutter_rect(&camera,Some(&previous),&config);
        let rectangles=[start,end].map(|rect| {
            let rect=rect.map(f64::from);
            [rect[0]-rect[2]/2.0,rect[1]-rect[3]/2.0,rect[2],rect[3]]
        });
        let tile=crate::video_processing::detail_region::projected_shutter([128,128],
            config.source_uv.map(f64::from),rectangles,
            [16.0,16.0,96.0,96.0]).unwrap();
        let mut compositor=GpuCompositor::new(config,None,1.0,[1.0;3],None).unwrap();
        compositor.composite_frame(&source,&previous,None).unwrap();
        let baseline=compositor.composite_frame(&source,&camera,None).unwrap();
        let [w,h]=tile.output_size;
        let pixels:Vec<u8>=(0..h).flat_map(|y|(0..w).flat_map(move |x| {
            let channel=|axis:usize,p:u32| ((tile.region[axis] as f64+
                (p as f64+0.5)/tile.scale as f64-0.5)*2.0).round().clamp(0.0,255.0) as u8;
            [channel(0,x),channel(1,y),32,255]
        })).collect();
        let texture=compositor.device.create_texture(&wgpu::TextureDescriptor {
            label:None,size:wgpu::Extent3d{width:w,height:h,depth_or_array_layers:1},
            mip_level_count:1,sample_count:1,dimension:wgpu::TextureDimension::D2,
            format:wgpu::TextureFormat::Rgba8Unorm,
            usage:wgpu::TextureUsages::TEXTURE_BINDING|wgpu::TextureUsages::COPY_DST,view_formats:&[] });
        compositor.queue.write_texture(texture.as_image_copy(),&pixels,
            wgpu::TexelCopyBufferLayout{offset:0,bytes_per_row:Some(w*4),rows_per_image:Some(h)},texture.size());
        compositor.set_detail_texture(Some(&texture),tile.output_window.map(|v|v as f32),1.0).unwrap();
        compositor.reset_motion_history();
        compositor.composite_frame(&source,&previous,None).unwrap();
        let enhanced=compositor.composite_frame(&source,&camera,None).unwrap();
        let mut active=0;
        for y in 20..108 {for x in 20..108 {
            let blue=enhanced[(y*128+x)*4+2];
            if blue>0 {active+=1;}
            for channel in 0..4 {
            let i=(y*128+x)*4+channel;
            // This diagonal resize crosses the source-LOD gate and uses the base image.
            let expected=if channel==2 && motion_case!=2 {32} else {baseline[i]};
            assert!(expected.abs_diff(enhanced[i])<=1,
                "window={window}, motion={motion_case}, pixel=({x},{y}), channel={channel}: {expected} != {}",enhanced[i]);
        }}}
        assert_eq!(active,if motion_case==2 {0} else {88*88});
        println!("window={window}, motion={motion_case}: {active} enhanced pixels");
    }}
}

#[test]
#[ignore = "native GPU; verifies enhanced source binding, blend and reset"]
fn detail_texture_reaches_composite_pixels_and_resets() {
    let settings=serde_json::from_value(serde_json::json!({
        "resolution":{"width":128,"height":128},"capture_mode":"window",
        "visual_settings":{"padding":0,"corner_radius":0,"shadow_enabled":false}
    })).unwrap();
    let mut config=build_gpu_config_with_webcam(&settings,&None,Some(128),Some(128));
    config.motion_blur_enabled=false;
    let source=[0,0,255,255].repeat((config.source_size[0]*config.source_size[1])as usize);
    let mut compositor=GpuCompositor::new(config,None,1.0,[1.0;3],None).unwrap();
    let texture=compositor.device.create_texture(&wgpu::TextureDescriptor {
        label:None,size:wgpu::Extent3d{width:256,height:256,depth_or_array_layers:1},
        mip_level_count:1,sample_count:1,dimension:wgpu::TextureDimension::D2,
        format:wgpu::TextureFormat::Rgba8Unorm,
        usage:wgpu::TextureUsages::TEXTURE_BINDING|wgpu::TextureUsages::COPY_DST,view_formats:&[] });
    compositor.queue.write_texture(texture.as_image_copy(),&[255,0,0,255].repeat(256*256),
        wgpu::TexelCopyBufferLayout{offset:0,bytes_per_row:Some(1024),rows_per_image:Some(256)},texture.size());
    let mut camera=ZoomFrameState{rect:None,scale:2.0,center_x:0.5,center_y:0.5};
    for window in [true,false] {
    compositor.config.window_mode=window;
    compositor.config.motion_blur_enabled=true;
    compositor.reset_motion_history();
    camera.center_x=0.5;
    for (enabled,strength,expected) in [(false,0.0,[0u8,0,255]),(true,0.5,[128,0,128]),
        (true,0.1875,[0,0,255]),(true,1.0,[255,0,0]),(false,0.0,[0,0,255])] {
        compositor.set_detail_texture(enabled.then_some(&texture),[0.0,0.0,1.0,1.0],strength).unwrap();
        camera.center_x+=0.01;
        let pixels=compositor.composite_frame(&source,&camera,None).unwrap();
        for (actual,expected) in pixels[(64*128+64)*4..][..3].iter().zip(expected) {
            assert!(actual.abs_diff(expected)<=1,"enabled={enabled}, strength={strength}, actual={actual}, expected={expected}");
        }
    }
    }
}
