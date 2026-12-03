use super::*;
use crate::video_processing::{detail_kernel::{DetailCache, DetailKernel, Model},
    detail_policy::{DetailPolicy, Quality, slowest_motion}, detail_region};

pub(super) struct DetailPipeline {
    caches: [DetailCache; 2],
    frame: Option<(u64, DetailPolicy)>,
}

impl GpuCompositor {
    pub(crate) fn configure_export_detail(&mut self, paths: Option<&[std::path::PathBuf; 2]>) -> Result<()> {
        let Some(paths) = paths else { return Ok(()); };
        let load = |path: &std::path::Path| -> Result<Model> {
            Ok(serde_json::from_slice(&std::fs::read(path)?)?)
        };
        let models = [load(&paths[0])?, load(&paths[1])?];
        self.configure_detail([&models[0], &models[1]], 128 * 1024 * 1024)
    }

    pub(crate) fn set_export_detail_frame(&mut self, revision: u64,
        camera: &ZoomFrameState, magnifier_presence: f64) -> Result<()> {
        if self.detail_pipeline.is_none() { return Ok(()); }
        let mut policy = export_policy(&self.config, camera, self.prev_zoom_state.as_ref(),
            self.source_texture.width(), magnifier_presence);
        if self.camera_blur_suppressed { policy.blur_strength = 0.0; }
        self.set_detail_frame(revision, policy)
    }

    pub(crate) fn configure_detail(&mut self, models: [&Model; 2], budget: u64) -> Result<()> {
        if models[0].scale != 2 || models[1].scale != 4 {
            return Err(anyhow!("Expected detail models at scales 2 and 4"));
        }
        let caches = [
            DetailCache::new(DetailKernel::new(&self.device, models[0])?, budget / 2),
            DetailCache::new(DetailKernel::new(&self.device, models[1])?, budget - budget / 2),
        ];
        self.set_detail_texture(None, [0.0; 4], 0.0)?;
        self.detail_pipeline = Some(DetailPipeline { caches, frame: None });
        Ok(())
    }

    /// Supply once before compositing; revision must change when source pixels or masks change.
    pub(crate) fn set_detail_frame(&mut self, revision: u64, policy: DetailPolicy) -> Result<()> {
        let pipeline = self.detail_pipeline.as_mut()
            .ok_or_else(|| anyhow!("Detail models have not been configured"))?;
        pipeline.frame = Some((revision, policy));
        Ok(())
    }

    pub(super) fn prepare_detail(&mut self, encoder: wgpu::CommandEncoder,
        before: [f32; 4], now: [f32; 4]) -> Result<wgpu::CommandEncoder> {
        let Some(pipeline) = self.detail_pipeline.as_mut() else { return Ok(encoder); };
        let request = pipeline.frame.take();
        let Some((revision, policy)) = request else {
            self.set_detail_texture(None, [0.0; 4], 0.0)?;
            return Ok(encoder);
        };
        let strength = policy.strength();
        if strength < 0.2 {
            self.set_detail_texture(None, [0.0; 4], 0.0)?;
            return Ok(encoder);
        }
        let source = self.sampled_source().clone();
        let rectangles = [before, now].map(|rect| {
            let rect = rect.map(f64::from);
            [rect[0] - rect[2] / 2.0, rect[1] - rect[3] / 2.0, rect[2], rect[3]]
        });
        let Some(plan) = detail_region::projected_shutter([source.width(), source.height()],
            self.config.source_uv.map(f64::from), rectangles,
            [0.0, 0.0, self.config.output_width as f64, self.config.output_height as f64])
        else {
            self.set_detail_texture(None, [0.0; 4], 0.0)?;
            return Ok(encoder);
        };
        // Inference must see this frame's mask and filtered source, not the previous frame.
        self.queue.submit([encoder.finish()]);
        let cache = &mut self.detail_pipeline.as_mut().unwrap().caches[usize::from(plan.scale == 4)];
        let enhanced = cache.resolve(&self.device, &self.queue, &source, revision, &plan)?;
        self.set_detail_texture(Some(&enhanced.texture), plan.output_window.map(|v| v as f32), strength as f32)?;
        Ok(self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("Enhanced Composite Encoder"),
        }))
    }

    /// Window coordinates use the sampled source texture's normalized UV space.
    pub(crate) fn set_detail_texture(&mut self, texture: Option<&wgpu::Texture>,
        window: [f32; 4], strength: f32) -> Result<()> {
        let mut values = [0.0f32; 8];
        if let Some(texture) = texture {
            if !window.iter().all(|v| v.is_finite()) || window[2] <= 0.0 || window[3] <= 0.0
                || !strength.is_finite() || !(0.0..=1.0).contains(&strength) {
                return Err(anyhow!("Invalid detail sampling window or strength"));
            }
            values[..4].copy_from_slice(&window);
            values[4] = texture.width() as f32;
            values[5] = texture.height() as f32;
            values[6] = strength;
        }
        if self.detail_texture.as_ref() != texture {
            self.detail_texture = texture.cloned();
            self.bind_group_dirty = true;
        }
        self.queue.write_buffer(&self.detail_uniforms, 0,
            &values.into_iter().flat_map(f32::to_le_bytes).collect::<Vec<_>>());
        Ok(())
    }
}

fn export_policy(config: &GpuCompositorConfig, camera: &ZoomFrameState,
    previous: Option<&ZoomFrameState>, texture_width: u32, magnifier_presence: f64) -> DetailPolicy {
    let motion_pixels = motion::detail_motion(camera, previous, config);
    let (before, now) = motion::shutter_rect(camera, previous, config);
    let blur_strength = if !config.motion_blur_enabled { 0.0 }
        else if config.motion_blur_pan_intensity == config.motion_blur_zoom_intensity {
            config.motion_blur_pan_intensity as f64 * config.frame_rate / 60.0
        } else if motion_pixels > 0.0 {
            let bounds = |r: [f32; 4]| {
                let r = r.map(f64::from);
                [r[0] - r[2] / 2.0, r[1] - r[3] / 2.0, r[2], r[3]]
            };
            slowest_motion(bounds(now), bounds(before)) / motion_pixels
        } else { 0.0 };
    DetailPolicy { quality: Quality::Export, motion_pixels, blur_strength,
        projected_scale: now[2] as f64 / (texture_width as f64 * config.source_uv[2] as f64),
        input_resolution: 1.0, magnifier_presence, magnifier: false }
}

#[cfg(test)]
mod policy_tests {
    use super::*;
    #[test]
    fn export_policy_uses_frame_motion_and_rate_scaled_shutter() {
        let settings = serde_json::from_value(serde_json::json!({
            "resolution":{"width":1000,"height":800},"visual_settings":{"padding":0}
        })).unwrap();
        let mut config=build_gpu_config_with_webcam(&settings,&None,Some(1000),Some(800));
        config.motion_blur_enabled=true;
        config.motion_blur_pan_intensity=0.5;
        config.motion_blur_zoom_intensity=0.5;
        let camera=ZoomFrameState {rect:None,scale:2.0,center_x:0.5,center_y:0.5};
        for fps in [24.0,30.0,60.0,120.0] {
            config.frame_rate=fps;
            let old=ZoomFrameState {center_x:0.5-0.3/fps,..camera.clone()};
            let policy=export_policy(&config,&camera,Some(&old),1000,0.0);
            assert!((policy.motion_pixels-600.0/fps).abs()<1e-9);
            assert!((policy.motion_pixels*policy.blur_strength-5.0).abs()<1e-9);
            assert_eq!(policy.projected_scale,2.0);
            assert_eq!(export_policy(&config,&camera,Some(&old),1000,1.0).strength(),0.0);
            assert_eq!(export_policy(&config,&camera,None,1000,0.0).strength(),1.0);
        }
        config.motion_blur_enabled=false;
        assert_eq!(export_policy(&config,&camera,None,1000,0.0).blur_strength,0.0);
    }
}
