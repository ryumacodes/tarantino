//! Visual effects configuration helpers.
//!
//! Provides output dimension calculation, cursor config defaults,
//! output path determination, and webcam info loading.
//! All per-frame visual effects are now GPU-accelerated via gpu_compositor.rs.

use anyhow::Result;
use std::path::{Path, PathBuf};

use super::types::{CursorSettings, ExportSettings};

pub(crate) fn content_inset(width:u32,height:u32,padding:f64)->f64 {
    let ratio=if padding.is_finite() {padding.max(0.0)/100.0} else {0.0};
    let shorter=width.min(height) as f64;
    (shorter-shorter/(1.0+2.0*ratio))/2.0
}

/// Size of the visible footage in the padded stage, in continuous output coordinates.
pub(crate) fn footage_size(settings: &ExportSettings, source: (f64, f64), content: (f64, f64)) -> (f64, f64) {
    let desktop = settings.capture_mode.as_deref() == Some("window")
        && settings.visual_settings.as_ref().and_then(|v| v.window_layout_mode.as_deref()) == Some("desktop");
    let (host, footage) = match (desktop, settings.screen_width, settings.screen_height,
        settings.window_width, settings.window_height) {
        (true, Some(w), Some(h), Some(ww), Some(wh)) if w > 0 && h > 0 && ww > 0 && wh > 0 =>
            ((f64::from(w), f64::from(h)), (f64::from(ww), f64::from(wh))),
        _ => (source, source),
    };
    if host.0 <= 0.0 || host.1 <= 0.0 {
        return content;
    }
    let scale = (content.0 / host.0).min(content.1 / host.1);
    ((footage.0 * scale).min(content.0), (footage.1 * scale).min(content.1))
}

/// Get output dimensions based on settings
pub fn get_output_dimensions(settings: &ExportSettings) -> (u32, u32) {
    let aspect_ratio = settings
        .visual_settings
        .as_ref()
        .and_then(|v| v.aspect_ratio.as_deref())
        .unwrap_or("auto");

    if let Some(res) = settings.resolution.as_ref() {
        (res.width, res.height)
    } else {
        match aspect_ratio {
            "16:9" => (1920, 1080),
            "9:16" => (1080, 1920),
            "4:3" => (1440, 1080),
            "1:1" => (1080, 1080),
            "21:9" => (2560, 1080),
            _ => (1920, 1080),
        }
    }
}

/// Get cursor configuration with defaults
pub fn get_cursor_config(settings: &ExportSettings) -> CursorSettings {
    settings
        .cursor_settings
        .clone()
        .unwrap_or_else(|| CursorSettings {
            shake_threshold: None,
            enabled: Some(true),
            size: Some(1.0),
            highlight_clicks: Some(true),
            smoothing: Some(0.15),
            style: Some("pointer".to_string()),
            optimize_cursor_types: None,
            follow_hover: None,
            always_use_pointer: Some(false),
            color: Some("#ffffff".to_string()),
            highlight_color: Some("#ff6b6b".to_string()),
            ripple_size: None,
            ripple_color: Some("#64b4ff".to_string()),
            shadow_intensity: Some(30.0),
            trail_enabled: Some(false),
            trail_length: Some(10),
            trail_opacity: Some(0.5),
            click_effect: Some("ripple".to_string()),
            speed_preset: Some("mellow".to_string()),
            spring_tension: Some(170.0),
            spring_friction: Some(30.0),
            spring_mass: Some(1.0),
            rotation: Some(0.0),
            rotate_while_moving: Some(false),
            rotation_mode: None,
            rotation_intensity: Some(50.0),
            hide_when_idle: Some(true),
            idle_timeout: Some(3000),
            stop_at_end: Some(false),
            stop_duration_ms: Some(0),
            loop_to_start: Some(false),
            loop_duration_ms: Some(500),
        })
}

/// Default folder shared by export and the capture settings display.
pub fn default_video_output_directory() -> PathBuf {
    let home_dir = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(format!("{}/Movies/Tarantino", home_dir))
}

/// Determine output path for export
pub fn determine_output_path(settings: &ExportSettings, input_path: &Path) -> Result<PathBuf> {
    if let Some(ref path) = settings.output_path {
        Ok(PathBuf::from(path))
    } else {
        let movies_dir = default_video_output_directory();
        std::fs::create_dir_all(&movies_dir)?;

        let format = settings.format.as_deref().unwrap_or("mp4");
        let base_name = settings
            .project_title
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                input_path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("export")
            });
        let sanitized_name: String = base_name
            .chars()
            .map(|c| {
                if c == '/'
                    || c == '\\'
                    || c == ':'
                    || c == '*'
                    || c == '?'
                    || c == '"'
                    || c == '<'
                    || c == '>'
                    || c == '|'
                {
                    '_'
                } else {
                    c
                }
            })
            .collect();

        let mut output_path = movies_dir.join(format!("{}.{}", sanitized_name, format));

        let same_file = input_path.canonicalize().ok() == output_path.canonicalize().ok()
            || input_path == output_path;
        if same_file {
            output_path = movies_dir.join(format!("processed_{}.{}", sanitized_name, format));
        }

        Ok(output_path)
    }
}

/// Get webcam info — looks for {recording}.webcam.mp4 alongside the video.
/// Falls back to old sidecar/webcam.webm format for compatibility.
pub fn get_webcam_info(input_path: &Path) -> Option<(PathBuf, f64, f64, f64, String)> {
    let camera = crate::recording::artifacts::RecordingArtifacts::new(input_path).project_camera();
    let webcam_mp4 = camera.webcam_mp4();
    if webcam_mp4.exists() {
        // Use default position/size — editor settings are applied via GPU config
        println!("Found webcam overlay: {}", webcam_mp4.display());
        return Some((webcam_mp4, 0.85, 0.85, 0.15, "circle".to_string()));
    }

    let webcam_webm = camera.webcam_webm();
    if webcam_webm.exists() {
        println!("Found webcam overlay: {}", webcam_webm.display());
        return Some((webcam_webm, 0.85, 0.85, 0.15, "circle".to_string()));
    }

    // Legacy: sidecar folder format
    let sidecar_folder = camera.legacy_webcam_dir();
    let webcam_webm = sidecar_folder.join("webcam.webm");
    if webcam_webm.exists() {
        let webcam_metadata_path = sidecar_folder.join("webcam.json");
        if let Ok(metadata_str) = std::fs::read_to_string(&webcam_metadata_path) {
            if let Ok(meta) = serde_json::from_str::<serde_json::Value>(&metadata_str) {
                let pos_x = meta["position"]["x"].as_f64().unwrap_or(0.86);
                let pos_y = meta["position"]["y"].as_f64().unwrap_or(0.14);
                let size = meta["size"].as_f64().unwrap_or(0.12);
                let shape = meta["shape"].as_str().unwrap_or("circle").to_string();
                return Some((webcam_webm, pos_x, pos_y, size, shape));
            }
        }
        return Some((webcam_webm, 0.86, 0.14, 0.12, "circle".to_string()));
    }

    None
}
