#[tauri::command]
pub async fn extract_paused_video_frame(video_path: String, source_time_ms: f64, width: u32) -> Result<tauri::ipc::Response, String> {
    if !source_time_ms.is_finite() || source_time_ms < 0.0 || width == 0 || width > 8192 {
        return Err("Invalid preview frame request".into());
    }
    #[cfg(target_os = "macos")]
    {
        static DECODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        let permit = DECODERS.acquire().await.map_err(|error| error.to_string())?;
        let image = tokio::task::spawn_blocking(move ||
            super::native_frame::extract(&video_path, source_time_ms, width, true))
            .await.map_err(|error| error.to_string())??;
        drop(permit);
        Ok(tauri::ipc::Response::new(image))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = video_path;
        Err("Native paused frame recovery is unavailable on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn rejects_invalid_preview_requests() {
        for (time, width) in [(f64::NAN, 96), (-1.0, 96), (0.0, 0), (0.0, 8193)] {
            assert!(extract_paused_video_frame("/missing.mp4".into(), time, width).await.is_err());
        }
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires FFmpeg and host decoder access"]
    async fn empty_opening_stays_black_until_first_presented_sample() {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        use tauri::ipc::{IpcResponse, InvokeResponseBody};
        let path = std::env::temp_dir().join(format!("opening-{}.mp4", uuid::Uuid::new_v4()));
        let status = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args([
            "-v", "error", "-f", "lavfi", "-i", "color=white:s=160x104:r=20:d=0.2",
            "-c:v", "libx264", "-bf", "0", "-output_ts_offset", "0.25",
        ]).arg(&path).status().unwrap();
        assert!(status.success());
        let source = path.to_str().unwrap();
        let times = [0.0, 249.999, 250.0, 250.001];
        let samples = super::super::thumbnail_samples::extract_timeline_thumbnail_samples(
            source.into(), times.to_vec(), 96,
        ).await.unwrap();
        for (time, sample) in times.into_iter().zip(samples) {
            let paused = extract_paused_video_frame(source.into(), time, 96).await.unwrap();
            let InvokeResponseBody::Raw(png) = paused.body().unwrap() else { panic!("Expected PNG"); };
            let jpeg = STANDARD.decode(sample.image.strip_prefix("data:image/jpeg;base64,").unwrap()).unwrap();
            for bytes in [png, jpeg] {
                let rgb = image::load_from_memory(&bytes).unwrap().to_rgb8();
                assert_eq!(rgb.dimensions(), (96, 62));
                assert!(rgb.as_raw().iter().all(|v| if time < 250.0 { *v == 0 } else { *v > 245 }));
            }
        }
        let processor = crate::video_processing::VideoProcessor::new().unwrap();
        let strip = processor.extract_thumbnails(&path, 5, 96, None).await.unwrap();
        assert_eq!(strip.len(), 5);
        for (i, file) in strip.into_iter().enumerate() {
            let image = image::open(&file).unwrap().to_rgb8();
            std::fs::remove_file(file).unwrap();
            assert_eq!(image.dimensions(), (96, 62));
            assert!(image.as_raw().iter().all(|v| if i < 3 { *v == 0 } else { *v > 245 }),
                "Unexpected pixels in thumbnail {i}");
        }
        std::fs::remove_file(path).unwrap();
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires FFmpeg and macOS video decoding"]
    async fn selects_the_presented_frame_on_a_90khz_clock() {
        let path = std::env::temp_dir().join(format!("frame-boundary-{}.mp4", uuid::Uuid::new_v4()));
        let status = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args([
            "-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=90000/1502",
            "-vf", "drawbox=color=white:t=fill:enable='gte(n,1)'",
            "-frames:v", "3", "-c:v", "libx264", "-video_track_timescale", "90000",
        ]).arg(&path).status().unwrap();
        assert!(status.success());
        let boundary_ms = 1502.0 / 90.0;
        let times = [boundary_ms - 0.001, boundary_ms, boundary_ms + 0.001];
        let samples = times.map(|time| {
            super::super::native_frame::extract(path.to_str().unwrap(), time, 64, true)
                .map(|bytes| image::load_from_memory(&bytes).unwrap().to_rgb8().get_pixel(32, 32)[0])
        });
        let thumbnails = super::super::thumbnail_samples::extract_timeline_thumbnail_samples(
            path.to_string_lossy().into_owned(), times.to_vec(), 64,
        ).await;
        std::fs::remove_file(path).unwrap();
        let [before, at, after] = samples.map(Result::unwrap);
        assert!(before < 10 && at > 245 && after > 245, "{before}, {at}, {after}");
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        let thumbnails = thumbnails.unwrap();
        assert_eq!(thumbnails.len(), times.len());
        for (sample, time) in thumbnails.into_iter().zip(times) {
            assert_eq!(sample.source_time_ms, time);
            let jpeg = STANDARD.decode(sample.image.strip_prefix("data:image/jpeg;base64,").unwrap()).unwrap();
            let pixel = image::load_from_memory(&jpeg).unwrap().to_rgb8().get_pixel(32,32)[0];
            assert!(if time < boundary_ms { pixel < 10 } else { pixel > 245 });
        }
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires an existing recording and host decoder access"]
    async fn recovers_lossless_held_frames() {
        let path = std::env::var("TARANTINO_HELD_FRAME_INPUT").unwrap();
        let times: Vec<f64> = std::env::var("TARANTINO_HELD_FRAME_TIMES").unwrap()
            .split(',').map(|time| time.parse().unwrap()).collect();
        let mut previous = None;
        for time in times {
            let data = extract_paused_video_frame(path.clone(), time, 96).await.unwrap();
            use tauri::ipc::{IpcResponse, InvokeResponseBody};
            let InvokeResponseBody::Raw(bytes) = data.body().unwrap() else { panic!("Expected binary frame"); };
            let image = image::load_from_memory(&bytes).unwrap().to_rgba8();
            assert_eq!(image.width(), 96);
            if let Some(previous) = previous { assert_eq!(image, previous); }
            previous = Some(image);
        }
    }
}
