//! Video processing types and data structures

use serde::{Deserialize, Serialize};

use crate::recording::artifacts::RecordingArtifacts;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoInfo {
    pub duration_ms: u64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub bitrate: u64,
    pub format: String,
    pub size_bytes: u64,
    pub frame_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Resolution {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradientStop {
    pub color: String,
    pub position: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualSettings {
    pub background_type: Option<String>,
    pub background_color: Option<String>,
    pub gradient_direction: Option<String>,
    pub gradient_stops: Option<Vec<GradientStop>>,
    pub wallpaper_id: Option<String>,
    pub custom_background_image: Option<String>,
    pub window_layout_mode: Option<String>,
    pub padding: Option<f64>,
    pub corner_radius: Option<f64>,
    pub shadow_enabled: Option<bool>,
    pub shadow_intensity: Option<f64>,
    pub shadow_blur: Option<f64>,
    pub shadow_offset_x: Option<f64>,
    pub shadow_offset_y: Option<f64>,
    pub aspect_ratio: Option<String>,
    // Motion blur settings
    pub motion_blur_enabled: Option<bool>,
    pub motion_blur_pan_intensity: Option<f64>, // 0.0-1.0, blur during camera pans
    pub motion_blur_zoom_intensity: Option<f64>, // 0.0-1.0, blur during zoom in/out
    pub motion_blur_cursor_intensity: Option<f64>, // 0.0-1.0, blur on cursor movement
    // Device frame settings
    pub device_frame: Option<String>, // none, iphone-15-pro, iphone-15, ipad-pro, macbook-pro, browser
    pub device_frame_color: Option<String>, // black, silver, gold, blue
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CursorSettings {
    pub shake_threshold: Option<f64>,
    pub enabled: Option<bool>,
    pub size: Option<f64>,
    pub highlight_clicks: Option<bool>,
    pub smoothing: Option<f64>,
    // Visual style settings
    pub style: Option<String>, // "pointer" | "circle" | "filled" | "outline" | "dotted"
    pub optimize_cursor_types: Option<bool>,
    pub follow_hover: Option<bool>,
    pub always_use_pointer: Option<bool>, // Fix pointer shape while retaining the selected appearance
    pub color: Option<String>, // hex color e.g. "#ffffff"
    pub highlight_color: Option<String>, // hex color for click highlight
    pub ripple_size: Option<f32>,
    pub ripple_color: Option<String>, // hex color for ripple effect
    pub shadow_intensity: Option<f64>, // 0-100
    // Trail settings
    pub trail_enabled: Option<bool>,
    pub trail_length: Option<u32>,  // 5-30 positions
    pub trail_opacity: Option<f64>, // 0-1
    // Click effect
    pub click_effect: Option<String>, // "none" | "circle" | "ripple"
    // Spring physics — actual values from frontend SPRING_PRESETS (source of truth)
    pub speed_preset: Option<String>, // "slow" | "mellow" | "quick" | "rapid"
    pub spring_tension: Option<f64>,
    pub spring_friction: Option<f64>,
    pub spring_mass: Option<f64>,
    // Rotation
    pub rotation: Option<f64>, // 0-360 degrees
    pub rotate_while_moving: Option<bool>,
    pub rotation_mode: Option<String>,
    pub rotation_intensity: Option<f64>, // 0-100
    // Idle behavior
    pub hide_when_idle: Option<bool>,
    pub idle_timeout: Option<u64>, // ms
    // Timeline behavior
    pub stop_at_end: Option<bool>,
    pub stop_duration_ms: Option<u64>,
    pub loop_to_start: Option<bool>,
    pub loop_duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioSettingsExport {
    pub mic_muted: Option<bool>,
    pub system_muted: Option<bool>,
    pub mic_gain: Option<f64>,
    pub system_gain: Option<f64>,
    pub noise_gate: Option<bool>,
    pub dual_track: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZoomCenter {
    pub x: f64,
    pub y: f64,
    #[serde(deserialize_with = "source_time")]
    pub time: f64,
}

fn source_time<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    let time = f64::deserialize(deserializer)?;
    if !time.is_finite() || time < 0.0 {
        return Err(serde::de::Error::custom("Source time must be finite and nonnegative"));
    }
    Ok(time)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZoomBlock {
    #[serde(default)]
    pub is_manual: bool,
    #[serde(deserialize_with = "source_time")]
    pub start_time_ms: f64,
    #[serde(deserialize_with = "source_time")]
    pub end_time_ms: f64,
    pub zoom_level: f64,
    pub center_x: f64,
    pub center_y: f64,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub zoom_in_speed: Option<String>,
    #[serde(default)]
    pub zoom_out_speed: Option<String>,
    #[serde(default)]
    pub timing_adjusted: bool,
    #[serde(default)]
    pub instant_animation: bool,
    #[serde(default)]
    pub is_disabled: bool,
    #[serde(default)]
    pub loupe: Option<crate::video_processing::loupe::LoupeStyle>,
    #[serde(default)]
    pub animation_lead_in_ms: u64,
    #[serde(default)]
    pub centers: Vec<ZoomCenter>,
}

impl ZoomBlock {
    pub(crate) fn follows_pointer(&self) -> bool {
        !self.is_disabled && !self.is_manual && self.kind.as_deref() != Some("typing")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackgroundAudioExport {
    pub path: String,
    pub volume: Option<f64>,
    pub muted: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportSettings {
    pub detail_models: Option<[std::path::PathBuf; 2]>,
    pub mask_overlay: Option<super::mask_export::MaskExport>,
    pub caption_overlay: Option<super::caption_overlay::CaptionOverlay>,
    pub shortcut_overlay: Option<super::shortcut_overlay::ShortcutOverlay>,
    pub background_audio: Option<BackgroundAudioExport>,
    #[serde(skip)]
    pub cancellation: Option<std::sync::Arc<super::export_control::ExportControl>>,
    // Output path (optional - will generate default if null)
    pub output_path: Option<String>,
    // Project title (used for output filename if output_path is null)
    pub project_title: Option<String>,
    // Resolution settings
    pub resolution: Option<Resolution>,
    // Frame rate (24, 30, 60)
    pub frame_rate: Option<u32>,
    // Quality preset (low, medium, high)
    pub quality: Option<String>,
    // Output format (mp4, mov, webm, gif)
    pub format: Option<String>,
    // Codec (h264, prores, vp9)
    pub codec: Option<String>,
    // Edited primary-recording clips; absent preserves legacy contiguous exports.
    pub timeline_clips: Option<Vec<super::timeline::EditClip>>,
    // Exact edited selection inside the integer trim envelope.
    pub timeline_start_ms: Option<f64>,
    pub timeline_end_ms: Option<f64>,
    // Trim settings
    pub trim_start: Option<u64>,
    pub trim_end: Option<u64>,
    // Visual settings for effects
    pub visual_settings: Option<VisualSettings>,
    // Cursor settings
    pub cursor_settings: Option<CursorSettings>,
    // Audio settings
    pub audio_settings: Option<AudioSettingsExport>,
    // Zoom blocks for effects
    pub zoom_blocks: Option<Vec<ZoomBlock>>,
    // Source video dimensions for aspect-correct scaling
    pub source_crop: Option<super::source_crop::SourceCrop>,
    pub source_width: Option<u32>,
    pub source_height: Option<u32>,
    // Animation speed preset + actual spring values from frontend (source of truth)
    pub animation_speed: Option<String>,
    pub screen_motion_style: Option<String>,
    pub zoom_spring_tension: Option<f64>,
    pub zoom_spring_friction: Option<f64>,
    pub zoom_spring_mass: Option<f64>,
    pub webcam_layout: Option<String>,
    pub webcam_enabled: Option<bool>,
    pub webcam_mirrored: Option<bool>,
    pub webcam_silence_ranges: Option<Vec<super::webcam_timeline::SilenceRange>>,
    pub webcam_keyframes: Option<Vec<super::webcam_timeline::WebcamKeyframe>>,
    // Webcam overlay settings
    pub webcam_corner: Option<String>, // "top-left", "top-right", "bottom-left", "bottom-right"
    pub webcam_x: Option<f64>,         // normalized center X (0.0-1.0)
    pub webcam_y: Option<f64>,         // normalized center Y (0.0-1.0)
    pub webcam_size: Option<f64>,      // fraction of output width (0.08-0.25)
    pub webcam_shape: Option<String>,  // "circle" or "roundrect"
    // Capture mode: "display" or "window" (affects how zoom is applied in export)
    pub capture_mode: Option<String>,
    // For window mode: host display dimensions (for proportional window sizing on the canvas)
    pub screen_width: Option<u32>,
    pub screen_height: Option<u32>,
    // Selected window dimensions in logical display points. Together with the
    // host display dimensions, these preserve its real desktop proportion.
    pub window_width: Option<u32>,
    pub window_height: Option<u32>,
    // Native per-recording window silhouette captured alongside area video.
    pub window_mask_path: Option<String>,
    // Legacy fields for compatibility
    #[serde(default)]
    pub zoom_keyframes: Option<serde_json::Value>,
    #[serde(default)]
    pub zoom_analysis: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessingProgress {
    pub current_frame: u64,
    pub total_frames: u64,
    pub percentage: f64,
    pub estimated_remaining_ms: Option<u64>,
}

/// Validate zoom blocks: sort by time, clamp to duration, zero-gap truncation for overlaps
pub fn validate_export_zoom_blocks(blocks: &mut Vec<ZoomBlock>, duration_ms: u64) {
    if blocks.is_empty() {
        return;
    }

    blocks.sort_by(|a,b| a.start_time_ms.total_cmp(&b.start_time_ms));

    for block in blocks.iter_mut() {
        block.end_time_ms = block.end_time_ms.min(duration_ms as f64);
    }

    // Zero-gap: truncate A.end to B.start (no merge, no gap)
    for i in 1..blocks.len() {
        if blocks[i - 1].end_time_ms > blocks[i].start_time_ms {
            blocks[i - 1].end_time_ms = blocks[i].start_time_ms;
        }
    }

    // Preserve intentional short ranges; analysis owns automatic duration policy.
    blocks.retain(|b| b.end_time_ms > b.start_time_ms);

    println!(
        "Validated {} zoom blocks (duration: {}ms)",
        blocks.len(),
        duration_ms
    );
}

/// Load zoom blocks from sidecar file
pub fn load_zoom_blocks_from_sidecar(video_path: &std::path::Path) -> Option<Vec<ZoomBlock>> {
    use crate::auto_zoom;

    let zoom_path = RecordingArtifacts::new(video_path).auto_zoom();

    if !zoom_path.exists() {
        return None;
    }

    match auto_zoom::load_analysis(&zoom_path) {
        Ok(analysis) => {
            let mut blocks: Vec<ZoomBlock> = analysis
                .zoom_blocks
                .into_iter()
                .map(|b| ZoomBlock {
                    is_manual: b.is_manual,
                    start_time_ms: b.start_time,
                    end_time_ms: b.end_time,
                    zoom_level: b.zoom_factor as f64,
                    center_x: b.center_x,
                    center_y: b.center_y,
                    kind: Some(b.kind),
                    zoom_in_speed: b.zoom_in_speed,
                    zoom_out_speed: b.zoom_out_speed,
                    timing_adjusted: b.timing_adjusted,
                    instant_animation: b.instant_animation,
                    is_disabled: b.is_disabled,
                    loupe: b.loupe,
                    animation_lead_in_ms: 0,
                    centers: b
                        .centers
                        .into_iter()
                        .map(|center| ZoomCenter {
                            x: center.x,
                            y: center.y,
                            time: center.time,
                        })
                        .collect(),
                })
                .collect();
            // Saved ranges are playback data, not candidates for automatic analysis.
            validate_export_zoom_blocks(&mut blocks, analysis.session_duration);
            Some(blocks)
        }
        Err(_) => None,
    }
}

#[cfg(test)]
mod export_zoom_validation_tests {
    use super::*;
    #[test]
    fn saved_short_zoom_ranges_use_the_same_validation_as_explicit_ranges() {
        let directory = std::env::temp_dir().join(format!("tarantino-zoom-load-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let video = directory.join("recording.mp4");
        let ranges = [(800, 1200), (200, 700), (0, 100), (750, 750), (1200, 1300)];
        let analysis: crate::auto_zoom::ZoomAnalysis = crate::auto_zoom::ZoomAnalysis {
            zoom_blocks: ranges.iter().enumerate().map(|(index, &(start, end))| {
                serde_json::from_value(serde_json::json!({
                    "id":index.to_string(), "click_x":0.3,"click_y":0.4,
                    "center_x":0.3,"center_y":0.4,"start_time":start,"end_time":end,
                    "zoom_factor":2,"is_manual":index == 1,"kind":"typing",
                    "centers":[{"x":0.3,"y":0.4,"time":start}],"instant_animation":true
                })).unwrap()
            }).collect(),
            total_clicks: 0,
            session_duration: 1000,
            config: crate::auto_zoom::ZoomConfig::default(),
        };
        std::fs::write(RecordingArtifacts::new(&video).auto_zoom(), serde_json::to_vec(&analysis).unwrap()).unwrap();
        let blocks = load_zoom_blocks_from_sidecar(&video).unwrap();
        std::fs::remove_dir_all(directory).unwrap();
        assert_eq!(blocks.iter().map(|b| (b.start_time_ms,b.end_time_ms)).collect::<Vec<_>>(),
            [(0.0,100.0),(200.0,700.0),(800.0,1000.0)]);
        assert!(blocks[1].is_manual);
        assert!(blocks.iter().all(|b| b.kind.as_deref() == Some("typing") && b.instant_animation
            && b.centers.len() == 1 && b.center_x == 0.3 && b.center_y == 0.4));
    }
    #[test]
    fn short_and_exact_half_second_zoom_ranges_survive_export() {
        let mut blocks:Vec<ZoomBlock>=serde_json::from_value(serde_json::json!([
            {"start_time_ms":0,"end_time_ms":100,"zoom_level":2,"center_x":0.5,"center_y":0.5},
            {"start_time_ms":200,"end_time_ms":700,"zoom_level":2,"center_x":0.5,"center_y":0.5,"is_manual":true},
            {"start_time_ms":800,"end_time_ms":800,"zoom_level":2,"center_x":0.5,"center_y":0.5},
            {"start_time_ms":1200,"end_time_ms":1300,"zoom_level":2,"center_x":0.5,"center_y":0.5}
        ])).unwrap();
        validate_export_zoom_blocks(&mut blocks,1000);
        assert_eq!(blocks.iter().map(|b|(b.start_time_ms,b.end_time_ms)).collect::<Vec<_>>(),[(0.0,100.0),(200.0,700.0)]);
    }
}
