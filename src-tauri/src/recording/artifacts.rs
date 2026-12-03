use std::path::{Path, PathBuf};

/// Resolve an existing pointer track for reading. Capture and save operations
/// always use their literal paths, even when a processed movie shares input.
pub fn resolve_mouse_sidecar(direct: &Path) -> PathBuf {
    if let Some(original) = direct.file_name().and_then(|s| s.to_str())
        .filter(|s| s.ends_with(".mouse.json")).and_then(|s| s.strip_prefix("processed_")) {
        let fallback = direct.with_file_name(original);
        if !direct.exists() && fallback.is_file() { return fallback; }
    }
    direct.to_owned()
}

#[derive(Clone, Debug)]
pub struct RecordingArtifacts {
    video: PathBuf,
}

impl RecordingArtifacts {
    pub fn new(video: impl AsRef<Path>) -> Self {
        Self {
            video: video.as_ref().to_path_buf(),
        }
    }

    pub fn auto_zoom(&self) -> PathBuf {
        self.video.with_extension("auto_zoom.json")
    }

    pub fn mouse(&self) -> PathBuf {
        self.video.with_extension("mouse.json")
    }

    pub fn webcam_mp4(&self) -> PathBuf {
        self.video.with_extension("webcam.mp4")
    }

    pub fn webcam_webm(&self) -> PathBuf {
        self.video.with_extension("webcam.webm")
    }

    pub fn legacy_webcam_dir(&self) -> PathBuf {
        self.video.with_extension("sidecar")
    }

    // Processed movies can share the original recording's camera. Keep raw
    // capture/finalization paths literal so they only modify their own files.
    pub fn project_camera(&self) -> Self {
        if let Some(original) = self.video.file_name().and_then(|s| s.to_str())
            .and_then(|s| s.strip_prefix("processed_")).filter(|s| !s.is_empty()) {
            let files = Self::new(self.video.with_file_name(original));
            if files.webcam_mp4().is_file() || files.webcam_webm().is_file()
                || files.legacy_webcam_dir().join("webcam.webm").is_file() {
                return files;
            }
        }
        self.clone()
    }

    pub fn microphone(&self) -> PathBuf {
        self.video.with_extension("mic.wav")
    }

    pub fn system_audio(&self) -> PathBuf {
        self.video.with_extension("system.wav")
    }

    pub fn window_mask(&self) -> PathBuf {
        self.video.with_extension("window-mask.png")
    }

    pub fn all_paths(&self) -> [PathBuf; 8] {
        [
            self.video.clone(),
            self.auto_zoom(),
            self.mouse(),
            self.webcam_mp4(),
            self.webcam_webm(),
            self.microphone(),
            self.system_audio(),
            self.window_mask(),
        ]
    }

    pub fn sidecar_pairs(&self, destination: &Self) -> [(PathBuf, PathBuf); 7] {
        self.sidecar_pairs_with_camera(destination, self)
    }

    pub fn sidecar_pairs_with_camera(&self, destination: &Self, camera: &Self) -> [(PathBuf, PathBuf); 7] {
        [
            (self.window_mask(), destination.window_mask()),
            (self.mouse(), destination.mouse()),
            (self.auto_zoom(), destination.auto_zoom()),
            (camera.webcam_mp4(), destination.webcam_mp4()),
            (camera.webcam_webm(), destination.webcam_webm()),
            (self.microphone(), destination.microphone()),
            (self.system_audio(), destination.system_audio()),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::RecordingArtifacts;

    #[test]
    fn derives_every_sidecar_from_the_video_stem() {
        let artifacts = RecordingArtifacts::new("/tmp/demo.take.mp4");
        assert_eq!(
            artifacts.mouse().to_string_lossy(),
            "/tmp/demo.take.mouse.json"
        );
        assert_eq!(
            artifacts.auto_zoom().to_string_lossy(),
            "/tmp/demo.take.auto_zoom.json"
        );
        assert_eq!(
            artifacts.window_mask().to_string_lossy(),
            "/tmp/demo.take.window-mask.png"
        );
    }
}
