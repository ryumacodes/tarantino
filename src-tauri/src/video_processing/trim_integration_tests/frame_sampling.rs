use super::{run, strings};
use crate::video_processing::{
    timeline::{EditClip, EditTimeline},
    timeline_decode::video_decode_args,
};

#[test]
#[ignore = "requires local FFmpeg; compares each output pixel to the source frame at its timestamp"]
fn fractional_rate_change_uses_the_presented_source_frame() {
    let root = std::env::temp_dir().join(format!("frame-sampling-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let result = std::panic::catch_unwind(|| {
        let raw = root.join("numbered.rgb");
        let source = root.join("numbered.nut");
        let pixels: Vec<_> = (0..120u8).flat_map(|frame| [frame; 4 * 4 * 3]).collect();
        std::fs::write(&raw, pixels).unwrap();
        let mut args = strings(&["-v", "error", "-f", "rawvideo", "-pixel_format", "rgb24",
            "-video_size", "4x4", "-framerate", "60", "-i"]);
        args.push(raw.to_str().unwrap().into());
        args.extend(strings(&["-c:v", "rawvideo", source.to_str().unwrap()]));
        run(&args);

        let clips: Vec<EditClip> = serde_json::from_value(serde_json::json!([
            {"id":"first","startTime":0,"sourceIn":25,"sourceOut":278.5,"duration":253.5,
             "playbackRate":1,"trackOrder":0,"muted":false},
            {"id":"fast","startTime":253.5,"sourceIn":278.5,"sourceOut":978.5,"duration":350,
             "playbackRate":2,"trackOrder":0,"muted":false}
        ])).unwrap();
        let plan = EditTimeline::build(&clips, 0.0, 603.5).unwrap();
        for fps in [24, 30, 60, 120] {
            let output = run(&video_decode_args(&plan, &source, 4, 4, fps));
            assert_eq!(output.len(), (603.5 * fps as f64 / 1000.0).ceil() as usize * 64);
            for (i, frame) in output.chunks_exact(64).enumerate() {
                let time = i as f64 * 1000.0 / fps as f64;
                let source_ms = if time < 253.5 { 25.0 + time } else { 278.5 + 2.0 * (time - 253.5) };
                let wanted = (source_ms * 60.0 / 1000.0 + 1e-9).floor() as u8;
                assert_eq!(frame[0], wanted, "frame {i} at {fps} fps");
            }
        }

        // Matroska stores these 60 fps frames on a millisecond clock. Frame 1
        // starts at 17 ms, so a seek to 16.9 ms must still show frame 0.
        let coarse = root.join("numbered.mkv");
        run(&strings(&["-v", "error", "-i", source.to_str().unwrap(), "-c:v", "ffv1",
            coarse.to_str().unwrap()]));
        let clips: Vec<EditClip> = serde_json::from_value(serde_json::json!([
            {"id":"first","startTime":0,"sourceIn":16.9,"sourceOut":156.9,"duration":112,
             "playbackRate":1.25,"trackOrder":0,"muted":false},
            {"id":"cut","startTime":112,"sourceIn":1016.9,"sourceOut":1916.9,"duration":300,
             "playbackRate":3,"trackOrder":0,"muted":false}
        ])).unwrap();
        let plan = EditTimeline::build(&clips, 0.0, 412.0).unwrap();
        for fps in [24, 30, 60, 120] {
            let output = run(&video_decode_args(&plan, &coarse, 4, 4, fps));
            assert_eq!(output.len(), (412.0 * fps as f64 / 1000.0).ceil() as usize * 64);
            for (i, frame) in output.chunks_exact(64).enumerate() {
                let time = i as f64 * 1000.0 / fps as f64;
                let source_ms = if time < 112.0 { 16.9 + time * 1.25 } else { 1016.9 + (time - 112.0) * 3.0 };
                let wanted = (0..120).rev().find(|n| ((n * 1000 + 30) / 60) as f64 <= source_ms).unwrap();
                assert_eq!(frame[0], wanted as u8, "coarse frame {i} at {fps} fps");
            }
        }
        // A linked camera can finish before the main movie. Its tail must
        // occupy the full edited interval before a cut returns to the footage.
        let clips: Vec<EditClip> = serde_json::from_value(serde_json::json!([
            {"id":"tail","startTime":0,"sourceIn":2600,"sourceOut":3000,"duration":400,
             "playbackRate":1,"trackOrder":0,"muted":false},
            {"id":"back","startTime":400,"sourceIn":0,"sourceOut":100,"duration":100,
             "playbackRate":1,"trackOrder":0,"muted":false}
        ])).unwrap();
        let plan = EditTimeline::build(&clips, 0.0, 500.0).unwrap();
        let frames = run(&video_decode_args(&plan, &coarse, 4, 4, 60));
        assert_eq!(frames.len(), 30 * 64);
        for (i, frame) in frames.chunks_exact(64).enumerate() {
            let expected = if i < 24 { 119 } else {
                (0..120).rev().find(|n| ((n * 1000 + 30) / 60) * 60 <= (i-24)*1000).unwrap()
            };
            assert_eq!(frame[0], expected as u8, "camera frame {i}");
        }
    });
    std::fs::remove_dir_all(root).unwrap();
    if let Err(error) = result { std::panic::resume_unwind(error); }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires local FFmpeg and AVFoundation"]
fn opening_movie_edit_keeps_black_frames_and_absolute_seek_time() {
    let source = std::env::temp_dir().join(format!("delayed-{}.mp4", uuid::Uuid::new_v4()));
    run(&strings(&["-v", "error", "-f", "lavfi", "-i", "color=white:s=16x16:r=20:d=0.85",
        "-f", "lavfi", "-i", "color=red:s=16x16:r=20:d=0.9", "-filter_complex",
        "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "libx264", "-bf", "0",
        "-output_ts_offset", "0.25", source.to_str().unwrap()]));
    let edit = crate::video_processing::presentation::leading_edit(&source).unwrap();
    assert_eq!(edit.start_ms, 250.0);
    assert_eq!(edit.duration_ms, 2000.0);

    // Reorder a late seek and a 2x segment that begins inside the empty edit.
    let clips: Vec<EditClip> = serde_json::from_value(serde_json::json!([
        {"id":"late","startTime":0,"sourceIn":1000,"sourceOut":1150,"duration":150,
         "playbackRate":1,"trackOrder":0,"muted":false},
        {"id":"early","startTime":150,"sourceIn":50,"sourceOut":450,"duration":200,
         "playbackRate":2,"trackOrder":0,"muted":false}
    ])).unwrap();
    let plan = EditTimeline::build(&clips, 0.0, 350.0).unwrap();
    let output = run(&video_decode_args(&plan, &source, 16, 16, 20));
    let pixels: Vec<_> = output.chunks_exact(16 * 16 * 4)
        .map(|frame| [frame[0] > 200, frame[1] > 200, frame[2] > 200]).collect();
    let red = [true, false, false];
    let black = [false; 3];
    let white = [true; 3];
    std::fs::remove_file(source).unwrap();
    assert_eq!(pixels, [white, white, red, black, black, white, white]);
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires local FFmpeg and AVFoundation"]
fn movie_rate_edit_composes_with_the_authored_clip_rate() {
    use crate::video_processing::timeline_decode::rate_edited_decode_args;
    let source = std::env::temp_dir().join(format!("movie-rate-{}.mov", uuid::Uuid::new_v4()));
    run(&strings(&["-v", "error", "-f", "lavfi", "-i", "color=red:s=16x16:r=20:d=0.5",
        "-f", "lavfi", "-i", "color=white:s=16x16:r=20:d=0.5", "-filter_complex",
        "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "libx264", "-bf", "0", "-use_editlist", "1",
        "-movie_timescale", "1000", source.to_str().unwrap()]));
    let mut movie = std::fs::read(&source).unwrap();
    // Turn the fixture's one 1000 ms entry into a 500 ms presentation at 2x.
    // Movie/track header durations are on the movie clock; media stays at 1 s.
    for (tag, offset) in [(b"mvhd", 20), (b"tkhd", 24), (b"elst", 12)] {
        let i = movie.windows(4).position(|word| word == tag).unwrap();
        assert_eq!(movie[i + 4], 0);
        assert_eq!(movie[i + offset..i + offset + 4], 1000u32.to_be_bytes());
        movie[i + offset..i + offset + 4].copy_from_slice(&500u32.to_be_bytes());
        if tag == b"elst" {
            movie[i + 20..i + 24].copy_from_slice(&(2u32 << 16).to_be_bytes());
        }
    }
    std::fs::write(&source, movie).unwrap();
    let clips: Vec<EditClip> = serde_json::from_value(serde_json::json!([
        {"id":"slow","startTime":0,"sourceIn":125,"sourceOut":375,"duration":500,
         "playbackRate":0.5,"trackOrder":0,"muted":false}
    ])).unwrap();
    let timeline = EditTimeline::build(&clips, 0.0, 500.0).unwrap();
    for plan in [None, Some(&timeline)] {
        let args = rate_edited_decode_args(plan, &source, 0.0, 500.0, (16,16), 20, None).unwrap();
        let output = run(&args);
        assert_eq!(output.len(), 10 * 16 * 16 * 4);
        for (i, frame) in output.chunks_exact(16 * 16 * 4).enumerate() {
            assert_eq!(frame[1] > 200, i >= 5, "frame {i}");
        }
    }
    std::fs::remove_file(source).unwrap();
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires local FFmpeg and AVFoundation"]
fn cuts_from_trailing_audio_back_to_moving_video() {
    let source = std::env::temp_dir().join(format!("video-tail-{}.mp4", uuid::Uuid::new_v4()));
    run(&strings(&["-v", "error", "-f", "lavfi", "-i", "color=red:s=16x16:r=20:d=1",
        "-f", "lavfi", "-i", "color=white:s=16x16:r=20:d=1",
        "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=6",
        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-map", "2:a",
        "-c:v", "libx264", source.to_str().unwrap()]));
    let clips: Vec<EditClip> = serde_json::from_value(serde_json::json!([
        {"id":"tail","startTime":0,"sourceIn":4010,"sourceOut":4710,"duration":350,
         "playbackRate":2,"trackOrder":0,"muted":false},
        {"id":"moving","startTime":350,"sourceIn":900,"sourceOut":1100,"duration":400,
         "playbackRate":0.5,"trackOrder":0,"muted":false}
    ])).unwrap();
    let plan = EditTimeline::build(&clips, 0.0, 750.0).unwrap();
    for fps in [24, 30, 60, 120] {
        let rgba = run(&video_decode_args(&plan, &source, 16, 16, fps));
        let frames = rgba.chunks_exact(16 * 16 * 4);
        assert_eq!(frames.len(), (0.75 * fps as f64).ceil() as usize);
        for (i, frame) in frames.enumerate() {
            let time = i as f64 * 1000.0 / fps as f64;
            let white = !(350.0..550.0).contains(&time);
            assert!(frame[0] > 200);
            assert_eq!(frame[1] > 200, white, "frame {i} at {fps} fps");
        }
    }
    std::fs::remove_file(source).unwrap();
}
