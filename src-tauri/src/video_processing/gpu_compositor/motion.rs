use super::ZoomFrameState;

impl super::GpuCompositor {
    pub(crate) fn set_motion_blur_enabled(&mut self, enabled: bool) {
        self.config.motion_blur_enabled = enabled;
    }

    pub(crate) fn set_camera_blur_suppressed(&mut self, suppressed: bool) {
        self.camera_blur_suppressed = suppressed;
    }

    pub(super) fn camera_shutter(&self, camera: &ZoomFrameState) -> ([f32; 4], [f32; 4]) {
        let (before, now) = shutter_rect(camera, self.prev_zoom_state.as_ref(), &self.config);
        (if self.camera_blur_suppressed { now } else { before }, now)
    }
}

// Normalized camera geometry, matching the shader's window anchors/display clamps.
fn pose(camera: &ZoomFrameState, window: bool) -> (f64, f64, f64) {
    let scale = camera.scale;
    if window {
        if let Some([x,y,width,height]) = camera.rect {
            return (width,x+width/2.0-0.5,0.5-y-height/2.0);
        }
        let t = (scale - 1.0).clamp(0.0, 1.0);
        let strength = t*t*(3.0-2.0*t);
        let offset = |center: f64| {
            let anchor = center + (center.clamp(0.22,0.78)-center)*strength;
            (anchor-0.5)-(center-0.5)*scale
        };
        return (scale, offset(camera.center_x), -offset(camera.center_y));
    }
    if scale <= 1.001 { return (1.0,0.0,0.0); }
    let width = 1.0/scale;
    let offset = |center: f64| {
        let start = (center-width/2.0).clamp(0.0,1.0-width);
        (0.5-start-width/2.0)/width
    };
    (scale,offset(camera.center_x),-offset(camera.center_y))
}

#[cfg(test)]
fn velocity(now: &ZoomFrameState, previous: Option<&ZoomFrameState>,
    window: bool, fps: f64) -> (f32,f32,f32) {
    let Some(previous) = previous else { return (0.0,0.0,0.0); };
    let (scale,x,y) = pose(now,window);
    let (old_scale,old_x,old_y) = pose(previous,window);
    let vx = -(x-old_x)*fps;
    let vy = (y-old_y)*fps;
    let zoom = (scale-old_scale)/scale.max(0.1)*fps;
    if vx.hypot(vy) <= 0.15 { return (0.0,0.0,zoom as f32); }
    ((vx*10.0) as f32,(vy*10.0) as f32,zoom as f32)
}

pub(super) fn detail_motion(now: &ZoomFrameState, previous: Option<&ZoomFrameState>,
    config: &super::GpuCompositorConfig) -> f64 {
    let Some(previous) = previous else { return 0.0; };
    let bounds = |camera: &ZoomFrameState| {
        let (w, h) = (config.input_width as f64, config.input_height as f64);
        if config.window_mode {
            if let Some([x, y, width, height]) = camera.rect {
                return [x * w, y * h, width * w, height * h];
            }
        }
        let (scale, x, y) = pose(camera, config.window_mode);
        [(0.5 + x - scale / 2.0) * w, (0.5 - y - scale / 2.0) * h,
            scale * w, scale * h]
    };
    super::super::detail_policy::slowest_motion(bounds(now), bounds(previous))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn camera(scale:f64,x:f64,y:f64)->ZoomFrameState {ZoomFrameState { rect: None,scale,center_x:x,center_y:y}}
    #[test]
    fn export_velocity_is_frame_rate_independent_and_resets() {
        let now=camera(2.0,0.5,0.5);
        for fps in [24.0,30.0,60.0,120.0] {
            let previous=camera(2.0-2.0/fps,0.5,0.5);
            assert_eq!(velocity(&now,Some(&previous),true,fps),(0.0,0.0,1.0));
            assert_eq!(velocity(&now,None,true,fps),(0.0,0.0,0.0));
        }
    }
    #[test]
    fn clamped_display_has_no_false_pan() {
        assert_eq!(velocity(&camera(2.0,0.1,0.5),Some(&camera(2.0,0.05,0.5)),false,60.0),(0.0,0.0,0.0));
    }
    #[test]
    fn window_anchor_motion_matches_preview_geometry() {
        let value=velocity(&camera(1.51,0.1,0.8),Some(&camera(1.5,0.1,0.8)),true,120.0);
        assert!((value.0-(-6.959712)).abs()<0.0001);
        assert!((value.1-3.959952).abs()<0.0001);
        assert!((value.2-(0.01/1.51*120.0)).abs()<0.0001);
    }

    #[test]
    fn detail_motion_uses_rendered_bounds_and_resets_at_cuts() {
        let settings = serde_json::from_value(serde_json::json!({
            "resolution":{"width":1000,"height":800},
            "visual_settings":{"padding":0}
        })).unwrap();
        let mut config = super::super::build_gpu_config_with_webcam(&settings, &None, Some(1000), Some(800));
        config.input_width = 1000.0;
        config.input_height = 800.0;
        config.window_mode = false;
        let old = camera(2.0, 0.5, 0.5);
        let mut now = camera(2.0, 0.51, 0.5);
        assert!((detail_motion(&now, Some(&old), &config) - 20.0).abs() < 1e-9);
        now.rect = Some([0.0, 0.0, 20.0, 20.0]);
        assert!((detail_motion(&now, Some(&old), &config) - 20.0).abs() < 1e-9);
        assert_eq!(detail_motion(&now, None, &config), 0.0);
        assert_eq!(detail_motion(&camera(2.0, 0.1, 0.5), Some(&camera(2.0, 0.05, 0.5)), &config), 0.0);
        config.window_mode = true;
        let old = ZoomFrameState { rect: Some([0.0, 0.0, 1.0, 1.0]), ..old };
        now.rect = Some([0.003, 0.005, 1.0, 1.0]);
        assert!((detail_motion(&now, Some(&old), &config) - 5.0).abs() < 1e-9);
    }

    #[test]
    fn display_shutter_ignores_window_rectangles_and_keeps_edge_clamps() {
        let settings = serde_json::from_value(serde_json::json!({
            "resolution":{"width":1000,"height":800},"visual_settings":{"padding":0}
        })).unwrap();
        let mut config = super::super::build_gpu_config_with_webcam(&settings,&None,Some(1000),Some(800));
        config.window_mode=false;
        config.motion_blur_enabled=true;
        config.motion_blur_pan_intensity=1.0;
        config.motion_blur_zoom_intensity=1.0;
        for center in [0.05,0.5,0.95] {
            let now=camera(2.0,center,0.5);
            let before=camera(1.8,center-0.01,0.5);
            let with_rect=ZoomFrameState{rect:Some([-0.7,-0.4,2.4,1.7]),..now.clone()};
            let old_rect=ZoomFrameState{rect:Some([-0.5,-0.3,2.2,1.6]),..before.clone()};
            assert_eq!(window_rect(&now,&config),window_rect(&with_rect,&config));
            assert_eq!(shutter_rect(&now,Some(&before),&config),shutter_rect(&with_rect,Some(&old_rect),&config));
        }
        config.window_mode=true;
        let rect=ZoomFrameState{rect:Some([-0.7,-0.4,2.4,1.7]),..camera(2.0,0.05,0.5)};
        assert_eq!(window_rect(&rect,&config),[500.0,360.0,2400.0,1360.0]);
    }

    #[test]
    #[ignore = "native GPU; display zoom metadata must not alter shutter projection"]
    fn display_pixels_match_with_unified_rectangle_metadata() {
        use super::super::{GpuCompositor,build_gpu_config_with_webcam};
        let settings=serde_json::from_value(serde_json::json!({
            "resolution":{"width":128,"height":128},
            "visual_settings":{"padding":0,"corner_radius":0,"shadow_enabled":false}
        })).unwrap();
        let source:Vec<u8>=(0..128*128).flat_map(|i| {
            [(i%128*2) as u8,(i/128*2) as u8,if i%8<4 {20} else {230},255]
        }).collect();
        for moving in [false,true] {
            let mut config=build_gpu_config_with_webcam(&settings,&None,Some(128),Some(128));
            config.window_mode=false;config.motion_blur_enabled=moving;
            config.motion_blur_pan_intensity=1.0;config.motion_blur_zoom_intensity=1.0;
            let mut compositor=GpuCompositor::new(config,None,1.0,[1.0;3],None).unwrap();
            for center in [0.05,0.5,0.95] {for (scale,old_scale) in [(2.0,1.8),(1.0005,1.002)] {
                let before=camera(old_scale,center-0.01,0.5);
                let now=camera(scale,center,0.5);
                let with_rect=|mut value:ZoomFrameState| {
                    value.rect=Some([0.5-value.center_x*value.scale,
                        0.5-value.center_y*value.scale,value.scale,value.scale]);
                    value
                };
                compositor.reset_motion_history();
                compositor.composite_frame(&source,&before,None).unwrap();
                let expected=compositor.composite_frame(&source,&now,None).unwrap();
                compositor.reset_motion_history();
                compositor.composite_frame(&source,&with_rect(before),None).unwrap();
                let actual=compositor.composite_frame(&source,&with_rect(now),None).unwrap();
                let differences=actual.iter().zip(&expected).filter(|(a,b)|a!=b).count();
                assert_eq!(differences,0,"moving={moving}, center={center}, scale={scale}");
            }}
        }
    }
}

pub(super) fn window_rect(camera:&ZoomFrameState, config:&super::GpuCompositorConfig)->[f32;4] {
    if let Some([x,y,width,height]) = camera.rect.filter(|_| config.window_mode) {
        return [
            (config.content_offset_x+config.input_offset_x) as f32
                + ((x+width/2.0)*config.input_width as f64) as f32,
            (config.content_offset_y+config.input_offset_y) as f32
                + ((y+height/2.0)*config.input_height as f64) as f32,
            (width*config.input_width as f64) as f32,
            (height*config.input_height as f64) as f32,
        ];
    }
    let (scale,x,y)=pose(camera,config.window_mode);
    let w=config.input_width as f64;let h=config.input_height as f64;
    [(config.content_offset_x+config.input_offset_x) as f32+((0.5+x)*w) as f32,
     (config.content_offset_y+config.input_offset_y) as f32+((0.5-y)*h) as f32,
     (scale*w) as f32,(scale*h) as f32]
}

pub(super) fn shutter_rect(now:&ZoomFrameState,previous:Option<&ZoomFrameState>,
    config:&super::GpuCompositorConfig)->([f32;4],[f32;4]) {
    let current=window_rect(now,config);
    let Some(previous)=previous.filter(|_|config.motion_blur_enabled) else {
        return (current,current);
    };
    let old=window_rect(previous,config);
    let mut start=current;
    for i in 0..4 {
        let strength=if i<2 {config.motion_blur_pan_intensity} else {config.motion_blur_zoom_intensity};
        start[i]+=(old[i]-current[i])*strength*(config.frame_rate as f32/60.0);
    }
    start[2]=start[2].max(0.001);start[3]=start[3].max(0.001);
    (start,current)
}
