use super::*;
use crate::video_processing::{types, visual_effects};
use base64::Engine;

pub fn build_gpu_config(
    settings: &types::ExportSettings,
    source_width: Option<u32>,
    source_height: Option<u32>,
) -> GpuCompositorConfig {
    let (out_w, out_h) = visual_effects::get_output_dimensions(settings);

    let visual = settings.visual_settings.as_ref();

    let padding_x = visual_effects::content_inset(out_w,out_h,visual.and_then(|v|v.padding).unwrap_or(0.0));
    let padding_y = padding_x;
    let content_w = f64::from(out_w) - 2.0 * padding_x;
    let content_h = f64::from(out_h) - 2.0 * padding_y;

    let bg_hex = visual
        .and_then(resolve_background_color)
        .unwrap_or("#282a36");
    let background_color = parse_hex_color(bg_hex);
    let background_gradient = build_gradient_config(visual);
    let background_image = visual.and_then(decode_custom_background_image);
    let window_mask = settings
        .window_mask_path
        .as_deref()
        .filter(|_| settings.capture_mode.as_deref() == Some("window"))
        .and_then(|path| match image::open(path) {
            Ok(image) => {
                println!("[Window Mask] loaded native silhouette: {}", path);
                Some(image.to_rgba8())
            }
            Err(error) => {
                println!(
                    "[Window Mask] native silhouette unavailable (using compatibility radius): {}",
                    error
                );
                None
            }
        });

    let corner_radius_pct = visual.and_then(|v| v.corner_radius).unwrap_or(0.0);
    let min_dim = content_w.min(content_h) as f32;
    let corner_radius = if corner_radius_pct > 0.0 {
        (min_dim * corner_radius_pct as f32 / 100.0 * 0.5).max(1.0)
    } else {
        0.0
    };

    let shadow_enabled = visual.and_then(|v| v.shadow_enabled).unwrap_or(false);
    let shadow_blur = visual.and_then(|v| v.shadow_blur).unwrap_or(20.0) as f32;
    let shadow_intensity = (visual.and_then(|v| v.shadow_intensity).unwrap_or(50.0) / 100.0).clamp(0.0, 1.0) as f32;
    let shadow_offset_x = visual.and_then(|v| v.shadow_offset_x).unwrap_or(0.0) as f32;
    let shadow_offset_y = visual.and_then(|v| v.shadow_offset_y).unwrap_or(10.0) as f32;

    let motion_blur_enabled = visual.and_then(|v| v.motion_blur_enabled).unwrap_or(false);
    let motion_blur_pan_intensity = visual
        .and_then(|v| v.motion_blur_pan_intensity)
        .unwrap_or(0.2) as f32;
    let motion_blur_zoom_intensity = visual
        .and_then(|v| v.motion_blur_zoom_intensity)
        .unwrap_or(0.0) as f32;
    let motion_blur_cursor_intensity = visual
        .and_then(|v| v.motion_blur_cursor_intensity)
        .unwrap_or(0.0) as f32;

    // Webcam config
    let webcam = settings.visual_settings.as_ref().and_then(|_| {
        // Webcam info is passed separately — this is just the config shape.
        // Actual webcam data is set via set_webcam_texture + upload_webcam_frame.
        None::<WebcamConfig>
    });

    // Device frame config
    let device_frame = visual
        .and_then(|v| v.device_frame.as_deref())
        .and_then(|df| {
            if df == "none" {
                return None;
            }
            let frame_color = visual
                .and_then(|v| v.device_frame_color.as_deref())
                .unwrap_or("black");
            let color = match frame_color {
                "silver" => parse_hex_color("#c4c4c4"),
                "gold" => parse_hex_color("#d4af37"),
                "blue" => parse_hex_color("#2563eb"),
                _ => parse_hex_color("#1a1a1a"),
            };
            let (bezel, corner_radius) = match df {
                "iphone-15-pro" | "iphone-15" => (20, 55),
                "ipad-pro" => (30, 25),
                "macbook-pro" => (15, 10),
                "browser" => (40, 10),
                _ => (20, 20),
            };
            Some(DeviceFrameConfig {
                bezel,
                corner_radius,
                color,
            })
        });

    let (input_w, input_h, input_off_x, input_off_y) = input_layout(
        settings, source_width.map(f64::from), source_height.map(f64::from), content_w, content_h);

    println!(
        "[GPU Config] output={}x{}, content={}x{}, input={}x{} offset=({},{})",
        out_w, out_h, content_w, content_h, input_w, input_h, input_off_x, input_off_y
    );

    GpuCompositorConfig {
        output_width: out_w,
        output_height: out_h,
        content_width: content_w,
        content_height: content_h,
        content_offset_x: padding_x,
        content_offset_y: padding_y,
        input_width: input_w,
        input_height: input_h,
        source_size: [input_w.round().max(1.0) as u32, input_h.round().max(1.0) as u32],
        source_texture_size: None, source_origin: [0,0],
        source_crop_width: 1.0,
        source_uv: [0.0, 0.0, 1.0, 1.0],
        input_offset_x: input_off_x,
        input_offset_y: input_off_y,
        background_color,
        background_gradient,
        background_image,
        window_mask_uv: if window_mask.is_some() {
            settings.source_crop.map_or([0.0,0.0,1.0,1.0],|rect|
                [rect.x as f32,rect.y as f32,rect.width as f32,rect.height as f32])
        } else { [0.0,0.0,1.0,1.0] },
        window_mask,
        corner_radius,
        shadow_enabled,
        shadow_blur,
        shadow_intensity,
        shadow_offset_x,
        shadow_offset_y,
        webcam: webcam,
        webcam_mirrored: settings.webcam_mirrored.unwrap_or(false),
        device_frame,
        motion_blur_enabled,
        frame_rate: settings.frame_rate.unwrap_or(60) as f64,
        motion_blur_pan_intensity,
        motion_blur_zoom_intensity,
        motion_blur_cursor_intensity,
        window_mode: settings.capture_mode.as_deref() == Some("window"),
        clip_cursor_to_video: false,
    }
}

/// Geometry only: shared by compositing and camera activity grouping.
fn input_layout(settings: &types::ExportSettings, source_width: Option<f64>, source_height: Option<f64>,
    content_w: f64, content_h: f64) -> (f64, f64, f64, f64) {
    let content = (content_w, content_h);
    let (width, height) = source_width.zip(source_height)
        .map_or(content, |source| visual_effects::footage_size(settings, source, content));
    (width, height, (content_w - width) / 2.0, (content_h - height) / 2.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn padded_window_retains_fractional_footage_bounds() {
        for (w, h, left, top) in [(1118,720,159.5547850208044,102.85714285714283),
            (1678,1080,239.8321775312067,154.28571428571428)] {
            let settings = serde_json::from_value(serde_json::json!({
                "resolution":{"width":w,"height":h},"capture_mode":"window","visual_settings":{"padding":20}
            })).unwrap();
            let config = build_gpu_config(&settings, Some(1280), Some(824));
            assert!((config.content_offset_x + config.input_offset_x - left).abs() < 1e-9);
            assert!((config.content_offset_y + config.input_offset_y - top).abs() < 1e-9);
        }
    }

    #[test]
    fn padded_portrait_and_desktop_window_keep_their_source_proportions() {
        let settings = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(input_layout(&settings, Some(1920.0), Some(1080.0), 608.0, 1080.0),
            (608.0,342.0,0.0,369.0));
        let desktop = serde_json::from_value(serde_json::json!({
            "capture_mode":"window","visual_settings":{"window_layout_mode":"desktop"},
            "screen_width":1470,"screen_height":956,"window_width":874,"window_height":709
        })).unwrap();
        let (w,h,x,y) = input_layout(&desktop, Some(1748.0), Some(1418.0), 1920.0,1080.0);
        assert!((w - 874.0*1080.0/956.0).abs() < 1e-9);
        assert!((h - 709.0*1080.0/956.0).abs() < 1e-9);
        assert_eq!((x,y),((1920.0-w)/2.0,(1080.0-h)/2.0));
    }
}

fn decode_custom_background_image(visual: &types::VisualSettings) -> Option<RgbaImage> {
    if visual.background_type.as_deref() != Some("wallpaper") {
        println!(
            "[Wallpaper Image] export skipped: background_type={:?}",
            visual.background_type
        );
        return None;
    }
    if visual.wallpaper_id.is_some() {
        println!(
            "[Wallpaper Image] export skipped: preset wallpaper_id={:?}",
            visual.wallpaper_id
        );
        return None;
    }

    let image_src = match visual.custom_background_image.as_deref() {
        Some(src) => src,
        None => {
            println!("[Wallpaper Image] export skipped: no custom_background_image");
            return None;
        }
    };
    println!(
        "[Wallpaper Image] export received custom image data url: length={}, prefix={}",
        image_src.len(),
        &image_src[..image_src.len().min(48)]
    );

    let (_, encoded) = match image_src.split_once("base64,") {
        Some(parts) => parts,
        None => {
            println!("[Wallpaper Image] export decode failed: data URL missing base64 marker");
            return None;
        }
    };
    let bytes = match base64::engine::general_purpose::STANDARD.decode(encoded) {
        Ok(bytes) => {
            println!(
                "[Wallpaper Image] export base64 decoded: {} bytes",
                bytes.len()
            );
            bytes
        }
        Err(error) => {
            println!("[Wallpaper Image] export base64 decode failed: {}", error);
            return None;
        }
    };
    match image::load_from_memory(&bytes) {
        Ok(image) => {
            println!(
                "[Wallpaper Image] export image decoded: {}x{}",
                image.width(),
                image.height()
            );
            Some(image.to_rgba8())
        }
        Err(error) => {
            println!("[Wallpaper Image] export image decode failed: {}", error);
            None
        }
    }
}

fn build_gradient_config(visual: Option<&types::VisualSettings>) -> Option<GradientConfig> {
    let visual = visual?;
    let (colors_src, direction) = if visual.background_type.as_deref() == Some("wallpaper") {
        wallpaper_gradient(visual.wallpaper_id.as_deref()?)?
    } else if visual.background_type.as_deref() == Some("gradient") {
        let stops = visual.gradient_stops.as_ref()?;
        if stops.is_empty() {
            return None;
        }
        let direction = match visual.gradient_direction.as_deref() {
            Some("radial") => 3,
            Some("to-right") => 1,
            Some("to-bottom") => 2,
            _ => 0,
        };
        let owned: Vec<(String, f32)> = stops
            .iter()
            .map(|stop| {
                (
                    stop.color.clone(),
                    (stop.position as f32 / 100.0).clamp(0.0, 1.0),
                )
            })
            .collect();
        return gradient_from_stops(&owned, direction);
    } else {
        return None;
    };

    let owned: Vec<(String, f32)> = colors_src
        .iter()
        .enumerate()
        .map(|(i, color)| {
            let position = if colors_src.len() <= 1 {
                0.0
            } else {
                i as f32 / (colors_src.len() - 1) as f32
            };
            ((*color).to_string(), position)
        })
        .collect();
    gradient_from_stops(&owned, direction)
}

fn wallpaper_gradient(id: &str) -> Option<(&'static [&'static str], u32)> {
    match id {
        "gradient-purple" => Some((&["#667eea", "#764ba2"], 0)),
        "gradient-blue" => Some((&["#2193b0", "#6dd5ed"], 0)),
        "gradient-sunset" => Some((&["#ff6b6b", "#feca57", "#ff9ff3"], 0)),
        "gradient-ocean" => Some((&["#0f0c29", "#302b63", "#24243e"], 0)),
        "gradient-mint" => Some((&["#11998e", "#38ef7d"], 0)),
        "gradient-peach" => Some((&["#ee9ca7", "#ffdde1"], 0)),
        _ => None,
    }
}

fn gradient_from_stops(stops: &[(String, f32)], direction: u32) -> Option<GradientConfig> {
    let mut colors = [[0.0, 0.0, 0.0, 1.0]; 4];
    let mut positions = [0.0; 4];
    for (i, stop) in stops.iter().take(4).enumerate() {
        colors[i] = parse_hex_color(&stop.0);
        positions[i] = stop.1;
    }

    Some(GradientConfig {
        direction,
        colors,
        positions,
        count: stops.len().min(4) as u32,
    })
}

/// Build a GpuCompositorConfig with webcam info populated.
pub fn build_gpu_config_with_webcam(
    settings: &types::ExportSettings,
    webcam_info: &Option<(std::path::PathBuf, f64, f64, f64, String)>,
    source_width: Option<u32>,
    source_height: Option<u32>,
) -> GpuCompositorConfig {
    let mut config = build_gpu_config(settings, source_width, source_height);
    if webcam_info.is_some() {
        // Map corner name to normalized center position
        let size = settings.webcam_size.unwrap_or(0.15) as f32;
        let margin = 0.03_f32;
        let half = size / 2.0;
        let shape = settings
            .webcam_shape
            .clone()
            .unwrap_or_else(|| "circle".to_string());
        let corner = settings.webcam_corner.as_deref().unwrap_or("bottom-right");
        let (corner_x, corner_y) = match corner {
            "top-left" => (margin + half, margin + half),
            "top-right" => (1.0 - margin - half, margin + half),
            "bottom-left" => (margin + half, 1.0 - margin - half),
            _ => (1.0 - margin - half, 1.0 - margin - half), // bottom-right default
        };
        let min_center = half;
        let max_center = 1.0 - half;
        let pos_x = settings
            .webcam_x
            .map(|x| x as f32)
            .unwrap_or(corner_x)
            .clamp(min_center, max_center);
        let pos_y = settings
            .webcam_y
            .map(|y| y as f32)
            .unwrap_or(corner_y)
            .clamp(min_center, max_center);
        config.webcam = Some(WebcamConfig {
            pos_x,
            pos_y,
            size,
            shape,
        });
    }
    config
}

fn parse_hex_color(hex: &str) -> [f32; 4] {
    let hex = hex.trim_start_matches('#');
    if hex.len() >= 6 {
        let r = u8::from_str_radix(&hex[0..2], 16).unwrap_or(0) as f32 / 255.0;
        let g = u8::from_str_radix(&hex[2..4], 16).unwrap_or(0) as f32 / 255.0;
        let b = u8::from_str_radix(&hex[4..6], 16).unwrap_or(0) as f32 / 255.0;
        [r, g, b, 1.0]
    } else {
        [0.157, 0.165, 0.212, 1.0] // default #282a36
    }
}

fn resolve_background_color(visual: &types::VisualSettings) -> Option<&str> {
    if visual.background_type.as_deref() == Some("wallpaper") {
        match visual.wallpaper_id.as_deref()? {
            "solid-dark" => return Some("#1a1a2e"),
            "solid-light" => return Some("#f5f5f5"),
            "solid-blue" => return Some("#0a192f"),
            _ => {}
        }
    }
    visual.background_color.as_deref()
}

#[cfg(test)]
mod shadow_intensity_tests {
    use super::*;
    #[test]
    fn visual_shadow_percentage_is_normalized_once() {
        for (percentage,expected) in [(0.0,0.0),(40.0,0.4),(100.0,1.0),(150.0,1.0),(-5.0,0.0)] {
            let settings:crate::video_processing::ExportSettings=serde_json::from_value(serde_json::json!({
                "resolution":{"width":96,"height":64},
                "visual_settings":{"shadow_enabled":true,"shadow_intensity":percentage}
            })).unwrap();
            let config=build_gpu_config_with_webcam(&settings,&None,Some(96),Some(64));
            assert!((config.shadow_intensity-expected).abs()<0.00001);
        }
    }
}

impl GpuCompositorConfig {
    pub(crate) fn apply_source_geometry(&mut self, settings:&types::ExportSettings, source:(f64,f64)) {
        let (w,h,x,y) = input_layout(settings,Some(source.0),Some(source.1),self.content_width,self.content_height);
        self.input_width=w;self.input_height=h;self.input_offset_x=x;self.input_offset_y=y;
    }
}
