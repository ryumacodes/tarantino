//! Edited stereo sidecar samples, interleaved as little-endian f32 at 48 kHz.
use crate::video_processing::{
    timeline::{EditClip, EditTimeline},
    timeline_decode::audio_filter_args,
};
use std::{path::Path, time::Duration};
use tokio::{process::Command, sync::Semaphore};

#[tauri::command]
pub async fn get_edited_audio_page(
    video_path: String,
    clips: Vec<EditClip>,
    duration_ms: f64,
    microphone: bool,
    start_sample: u64,
    frame_count: u32,
) -> Result<tauri::ipc::Response, String> {
    if !(1..=48_000).contains(&frame_count) || !duration_ms.is_finite() || duration_ms <= 0.0 {
        return Err("Invalid audio page interval".into());
    }
    let total = (duration_ms * 48.0).round() as u64;
    if start_sample >= total {
        return Err("Audio page starts outside the timeline".into());
    }
    let end = start_sample
        .saturating_add(u64::from(frame_count))
        .min(total);
    static READERS: Semaphore = Semaphore::const_new(2);
    let _permit = READERS.acquire().await.map_err(|e| e.to_string())?;
    let args = tokio::task::spawn_blocking(move || {
        let plan = EditTimeline::build(&clips, 0.0, duration_ms).map_err(|e| e.to_string())?;
        Ok::<_, String>(audio_filter_args(
            &plan,
            microphone,
            |segment| {
                let recording =
                    Path::new(segment.source_file_path.as_deref().unwrap_or(&video_path));
                let sidecar =
                    recording.with_extension(if microphone { "mic.wav" } else { "system.wav" });
                sidecar.is_file().then_some(sidecar)
            },
            Some(start_sample..end),
        ))
    })
    .await
    .map_err(|e| e.to_string())??;
    let output = tokio::time::timeout(
        Duration::from_secs(15),
        Command::new(crate::ffmpeg::binary("ffmpeg"))
            .arg("-nostdin")
            .args(args)
            .args(["-f", "f32le", "-ac", "2", "-ar", "48000", "pipe:1"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Audio page decoding timed out")?
    .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "Could not decode edited audio: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    if output.stdout.len() as u64 != (end - start_sample) * 8 {
        return Err("Incomplete edited audio page".into());
    }
    Ok(tauri::ipc::Response::new(output.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::{InvokeResponseBody, IpcResponse};

    #[tokio::test]
    #[ignore = "requires local FFmpeg"]
    async fn pages_preserve_stereo_across_cuts_rates_and_missing_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("capture.mp4");
        let second = dir.path().join("insert.mp4");
        let absent = dir.path().join("silent.mp4");
        let long = dir.path().join("long.mp4");
        let wav = video.with_extension("system.wav");
        let ffmpeg = crate::ffmpeg::binary("ffmpeg");
        for (path, signal) in [
            (
                wav.clone(),
                "aevalsrc=sin(1400*t)*0.2|cos(2400*t)*0.3:s=44100:d=0.39",
            ),
            (
                second.with_extension("system.wav"),
                "aevalsrc=0.125|-0.25:s=32000:d=0.2",
            ),
            (
                long.with_extension("system.wav"),
                "anoisesrc=seed=195:s=44100:d=4.3",
            ),
        ] {
            assert!(
                Command::new(&ffmpeg)
                    .args(["-v", "error", "-f", "lavfi", "-i", signal])
                    .arg(path)
                    .status()
                    .await
                    .unwrap()
                    .success()
            );
        }
        let clip = |id, start, duration, source, rate, path: &Path| EditClip {
            id: format!("{id}"),
            start_time: start,
            duration,
            source_in: source,
            source_out: source + duration * rate,
            playback_rate: rate,
            source_file_path: Some(path.to_string_lossy().into_owned()),
            track_order: 0,
            muted: false,
            mic_volume: 1.0,
            system_volume: 1.0,
            hide_cursor: false,
            disable_cursor_smoothing: false,
        };
        let clips = vec![
            clip(1, 0.0, 120.125, 50.0, 1.0, &video),
            clip(2, 120.125, 250.0, 170.125, 0.5, &video),
            clip(3, 370.125, 250.0, 295.125, 0.5, &video),
            clip(4, 650.0, 100.0, 0.0, 1.0, &absent),
            clip(5, 750.0, 90.25, 0.0, 2.0, &second),
            clip(6, 840.25, 5000.0, 13.025, 1.0, &long),
        ];
        let duration = 5840.25;
        let plan = EditTimeline::build(&clips, 0.0, duration).unwrap();
        let args = audio_filter_args(
            &plan,
            false,
            |s| {
                let path = Path::new(s.source_file_path.as_ref()?).with_extension("system.wav");
                path.is_file().then_some(path)
            },
            None,
        );
        let whole = Command::new(ffmpeg)
            .args(args)
            .args(["-f", "f32le", "-ac", "2", "pipe:1"])
            .output()
            .await
            .unwrap();
        assert!(whole.status.success());
        assert_eq!(whole.stdout.len(), 280_332 * 8);
        assert!(whole.stdout[31_200 * 8..36_000 * 8].iter().all(|&b| b == 0));
        let final_sample = &whole.stdout[38_000 * 8..38_000 * 8 + 8];
        assert!((f32::from_le_bytes(final_sample[..4].try_into().unwrap()) - 0.125).abs() < 0.0001);
        assert!((f32::from_le_bytes(final_sample[4..].try_into().unwrap()) + 0.25).abs() < 0.0001);
        for start in [
            0, 5_755, 17_000, 27_455, 31_000, 35_999, 40_331, 200_331, 246_329, 280_331,
        ] {
            let page = get_edited_audio_page(
                video.to_string_lossy().into_owned(),
                clips.clone(),
                duration,
                false,
                start,
                12_000,
            )
            .await
            .unwrap();
            let InvokeResponseBody::Raw(bytes) = page.body().unwrap() else {
                panic!("Expected stereo PCM")
            };
            let first = start as usize * 8;
            let end = (first + 12_000 * 8).min(whole.stdout.len());
            assert!(
                bytes == whole.stdout[first..end],
                "different page at sample {start}"
            );
        }
    }
}
