//! Bounded-input decode graphs for timeline segments. Each source range is sought
//! independently so a reorder does not buffer the entire original recording.
use super::timeline::{EditSegment, EditTimeline};
use std::path::Path;

fn text(args: &[&str]) -> Vec<String> {
    args.iter().map(|s| s.to_string()).collect()
}
fn seconds(ms: f64) -> String {
    format!("{:.9}", ms / 1000.0)
}

/// Seek at a whole second, then apply the remaining offset and speed on a fine
/// time base. Seeking at the fractional start would round it to an input tick
/// before the fps filter could choose the frame on screen at that instant.
pub(super) fn video_sample_filter(args: &mut Vec<String>, start_ms: f64, rate: f64, fps: u32, edit: Option<&super::presentation::MoviePresentation>) -> String {
    let tail = edit.filter(|e| e.duration_ms > e.video_end_ms);
    let opening = edit.filter(|e| e.start_ms > 0.0).map(|e| e.start_ms);
    sample_filter(args, start_ms, rate, fps, opening, tail.map(|e| e.video_end_ms))
}

// An absolute clock keeps original packet PTS after a bounded keyframe seek.
// A positive opening time additionally masks the leading empty movie edit.
fn sample_filter(args: &mut Vec<String>, start_ms: f64, rate: f64, fps: u32, opening: Option<f64>, video_end: Option<f64>) -> String {
    // A request deep into the audio tail needs only the final decoded picture.
    let start_ms = video_end.map_or(start_ms, |end| start_ms.min(end));
    let seek_ms = video_end.map_or(start_ms, |end| start_ms.min((end - 1.0).max(0.0)));
    let second = (seek_ms / 1000.0).floor();
    if opening.is_some() && !args.iter().any(|arg| arg == "-copyts") {
        args.push("-copyts".into());
    }
    if second > 0.0 {
        if opening.is_some() {
            args.extend(text(&["-seek_timestamp", "1"]));
        }
        args.extend(["-noaccurate_seek".into(), "-ss".into(), second.to_string()]);
    }
    // A linked camera can end before the screen movie. Preserve its last preroll
    // picture even when the whole requested span follows EOF. Each caller trims
    // the output grid, so later cuts still begin at their authored frame.
    let mut grid = format!(r"setpts=max(PTS\,0),tpad=stop_mode=clone:stop=-1,fps={fps}:start_time=0:round=up");
    let remainder_ms = if let Some(first_ms) = opening {
        // fps pads the empty interval with the first frame. Hide it until the
        // movie edit actually presents video, on the requested output grid.
        let blank_frames = ((first_ms - start_ms) * fps as f64 / (1000.0 * rate) - 1e-7).ceil();
        if blank_frames > 0.0 {
            grid.push_str(&format!(",drawbox=color=black:t=fill:enable='lt(n,{blank_frames})'"));
        }
        start_ms
    } else {
        start_ms - second * 1000.0
    };
    if remainder_ms == 0.0 && rate == 1.0 {
        return grid;
    }
    // Integral ticks for common video time bases (including 90 kHz and 15360 Hz).
    const TICKS_PER_SECOND: u32 = 720_000_000;
    let offset = (remainder_ms * (TICKS_PER_SECOND / 1000) as f64).round() as i64;
    format!("settb=1/{TICKS_PER_SECOND},setpts=round((PTS-{offset})/{rate}),{grid}")
}

pub fn video_decode_args(
    plan: &EditTimeline,
    default_source: &Path,
    width: u32,
    height: u32,
    fps: u32,
) -> Vec<String> {
    video_decode_args_with_crop(plan, default_source, width, height, fps, None)
}

pub fn video_decode_args_with_crop(
    plan: &EditTimeline, default_source: &Path, width: u32, height: u32, fps: u32,
    crop: Option<super::source_crop::PixelCrop>,
) -> Vec<String> {
    let edit = super::presentation::movie_presentation(default_source);
    let spans = plan.segments.iter().map(|s| VideoSpan { start: s.output_start_ms, end: s.output_end_ms,
        source: s.source_start_ms, rate: s.rate, file: s.source_file_path.as_deref().map(Path::new).unwrap_or(default_source) });
    decode_spans(spans, width, height, fps, crop, edit.as_ref(), false)
}

struct VideoSpan<'a> {
    start: f64,
    end: f64,
    source: Option<f64>,
    // A zero rate holds one media picture through the rest of the movie.
    rate: f64,
    file: &'a Path,
}

/// Expand source movie edits for picture decoding only. Pointer and audio sidecars
/// stay on the recording clock, including when authoring adds a second speed edit.
pub(super) fn rate_edited_decode_args(plan: Option<&EditTimeline>, path: &Path, trim_start: f64,
    duration: f64, size: (u32, u32), fps: u32, crop: Option<super::source_crop::PixelCrop>) -> Option<Vec<String>> {
    let edits = super::presentation::rate_edits(path);
    if edits.is_empty() { return None; }
    let mut spans = Vec::new();
    let mut project = |start: f64, end: f64, source: Option<f64>, rate: f64| {
        let mut cursor = start;
        if let Some(source) = source {
            for edit in &edits {
                let lo = start.max(start + (edit.start - source) / rate);
                let hi = end.min(start + (edit.end - source) / rate);
                if hi <= lo { continue; }
                if lo > cursor {
                    spans.push(VideoSpan { start: cursor, end: lo, source: None, rate: 1.0, file: path });
                }
                let raw = edit.source.map(|raw| raw + (source + (lo - start) * rate - edit.start) * edit.rate);
                spans.push(VideoSpan { start: lo, end: hi, source: raw, rate: rate * edit.rate, file: path });
                cursor = hi;
            }
            if let Some(last) = edits.last() {
                if let Some(raw_start) = last.source {
                    let tail = cursor.max(start + (last.end - source) / rate);
                    if tail < end {
                        // Media after the last edit can contain unused pictures. Sample
                        // just inside the edit and keep only that picture in the tail.
                        let raw_end = raw_start + (last.end - last.start) * last.rate;
                        spans.push(VideoSpan { start: tail, end, source: Some(raw_end - 1.0 / 720_000.0),
                            rate: 0.0, file: path });
                        cursor = end;
                    }
                }
            }
        }
        if cursor < end {
            spans.push(VideoSpan { start: cursor, end, source: None, rate: 1.0, file: path });
        }
    };
    if let Some(plan) = plan {
        for s in &plan.segments { project(s.output_start_ms, s.output_end_ms, s.source_start_ms, s.rate); }
    } else {
        project(0.0, duration, Some(trim_start), 1.0);
    }
    Some(decode_spans(spans.into_iter(), size.0, size.1, fps, crop, None, true))
}

fn decode_spans<'a>(spans: impl Iterator<Item = VideoSpan<'a>>, width: u32, height: u32, fps: u32,
    crop: Option<super::source_crop::PixelCrop>, presentation: Option<&super::presentation::MoviePresentation>, raw_movie: bool) -> Vec<String> {
    let mut args = text(&["-v", "error"]);
    let mut graph = Vec::new();
    let sampled: Vec<_> = spans
        .filter_map(|segment| {
            let first = (segment.start * fps as f64 / 1000.0 - 1e-7)
                .ceil()
                .max(0.0) as u64;
            let last = (segment.end * fps as f64 / 1000.0 - 1e-7)
                .ceil()
                .max(0.0) as u64;
            (last > first).then_some((segment, first, last - first))
        })
        .collect();
    for (index, (segment, first, count)) in sampled.iter().enumerate() {
        let duration = *count as f64 * 1000.0 / fps as f64;
        let offset = *first as f64 * 1000.0 / fps as f64 - segment.start;
        let sampling = if let Some(start) = segment.source {
            let source = start + offset * segment.rate;
            let sampling = if raw_movie {
                args.extend(text(&["-ignore_editlist", "1"]));
                if segment.rate == 0.0 {
                    let first = sample_filter(&mut args, source, 1.0, fps, Some(0.0), None);
                    format!("tpad=stop_mode=clone:stop=-1,{first},trim=end_frame=1")
                } else {
                    sample_filter(&mut args, source, segment.rate, fps, Some(0.0), None)
                }
            } else {
                video_sample_filter(&mut args, source, segment.rate, fps, presentation)
            };
            args.extend(["-i".into(), segment.file.to_string_lossy().into_owned()]);
            sampling
        } else {
            args.extend([
                "-f".into(),
                "lavfi".into(),
                "-i".into(),
                format!(
                    "color=c=black:s={width}x{height}:r={fps}:d={}",
                    seconds(duration)
                ),
            ]);
            String::from("null")
        };
        let crop_filter = crop.filter(|_| segment.source.is_some()).map_or(String::new(), |rect|
            rect.decode_filter());
        graph.push(format!("[{index}:v]{sampling},{crop_filter}scale={width}:{height},setsar=1,tpad=stop_mode=clone:stop_duration={},trim=end_frame={count},setpts=PTS-STARTPTS[v{index}]", seconds(duration)));
    }
    graph.push(format!(
        "{}concat=n={}:v=1:a=0[out]",
        (0..sampled.len())
            .map(|i| format!("[v{i}]"))
            .collect::<String>(),
        sampled.len()
    ));

    args.extend([
        "-filter_complex".into(),
        graph.join(";"),
        "-map".into(),
        "[out]".into(),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgba".into(),
        "-".into(),
    ]);
    args
}

/// Decode one linked source audio track. Muted clips and timeline gaps become silence.
pub fn audio_decode_args(plan: &EditTimeline, source: &Path) -> Vec<String> {
    audio_decode_args_for_channel(plan, source, false)
}

pub fn audio_decode_args_for_channel(plan: &EditTimeline, source: &Path, microphone: bool) -> Vec<String> {
    let mut args = audio_filter_args(plan, microphone, |_| Some(source.to_owned()), None);
    args.extend(text(&["-f", "f32le", "-ac", "1", "-ar", "48000", "-"]));
    args
}

pub(crate) fn audio_filter_args(
    plan: &EditTimeline,
    microphone: bool,
    source_for: impl Fn(&EditSegment) -> Option<std::path::PathBuf>,
    page: Option<std::ops::Range<u64>>,
) -> Vec<String> {
    let mut args = text(&["-v", "error"]);
    let mut graph = Vec::new();
    let sample_at = |ms: f64| (ms * 48.0).round() as u64;
    let mut first_sample = None;
    let gain = |segment: &EditSegment| if microphone { segment.mic_volume } else { segment.system_volume };
    // Keep the time-stretch filter running across edits that affect only visuals or the other channel.
    let runs = plan.segments.chunk_by(|left, right| {
        left.output_end_ms == right.output_start_ms
            && left.source_end_ms.zip(right.source_start_ms)
                .is_some_and(|(end, start)| (end - start).abs() < 1e-7)
            && left.source_file_path == right.source_file_path
            && left.rate == right.rate && left.muted == right.muted && gain(left) == gain(right)
    });
    for run in runs {
        let segment = &run[0];
        let end_ms = run[run.len() - 1].output_end_ms;
        let duration = end_ms - segment.output_start_ms;
        // Round shared boundaries once so adjacent cuts partition the 48 kHz sample clock.
        let start_sample = sample_at(segment.output_start_ms);
        let end_sample = sample_at(end_ms);
        if page.as_ref().is_some_and(|page| start_sample >= page.end || end_sample <= page.start) {
            continue;
        }
        // Unity-rate WAV input needs only resampler history. Skipping whole
        // seconds preserves the relative input/output sample phase at any
        // integral sample rate. Keep one second of preroll for the filter.
        let skip_seconds = if segment.rate == 1.0 {
            page.as_ref().map_or(0, |p| (p.start.saturating_sub(start_sample) / 48_000).saturating_sub(1))
        } else {
            0
        };
        let decode_start = start_sample + skip_seconds * 48_000;
        first_sample.get_or_insert(decode_start);
        let index = graph.len();
        let samples = end_sample - decode_start;
        let input = segment.source_start_ms.filter(|_| !segment.muted)
            .and_then(|start| source_for(segment).map(|source| (start, source)));
        let has_input = input.is_some();
        if let Some((start, source)) = input {
            args.extend([
                "-ss".into(),
                seconds(start + skip_seconds as f64 * 1000.0),
                "-t".into(),
                seconds(if segment.rate == 1.0 { samples as f64 / 48.0 } else { duration * segment.rate }),
                "-i".into(),
                source.to_string_lossy().into_owned(),
            ]);
        } else {
            args.extend([
                "-f".into(),
                "lavfi".into(),
                "-t".into(),
                seconds(duration - skip_seconds as f64 * 1000.0),
                "-i".into(),
                "anullsrc=r=48000:cl=stereo".into(),
            ]);
        }
        let mut remaining = if has_input { segment.rate } else { 1.0 };
        let mut tempo = Vec::new();
        // A shorter sidecar contributes silence through the rest of the source
        // interval. Tempo filters need those samples for their final overlap.
        if segment.rate != 1.0 && has_input {
            let source_samples = (duration * segment.rate * 48.0).round() as u64;
            tempo.push(format!("apad=whole_len={source_samples}"));
        }
        while remaining > 2.0 {
            tempo.push("atempo=2".to_string());
            remaining /= 2.0;
        }
        while remaining < 0.5 {
            tempo.push("atempo=0.5".to_string());
            remaining /= 0.5;
        }
        // Even at unity, atempo overlaps audio windows and can advance transients.
        if remaining != 1.0 {
            tempo.push(format!("atempo={remaining}"));
        }
        tempo.push(format!("volume={}", gain(segment)));
        graph.push(format!("[{index}:a]asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,{},apad,atrim=end_sample={samples},asetpts=PTS-STARTPTS[a{index}]", tempo.join(",")));
    }
    let inputs = graph.len();
    let labels = (0..inputs).map(|i| format!("[a{i}]")).collect::<String>();
    let mut concat = format!("{labels}concat=n={inputs}:v=0:a=1");
    if let Some(page) = page {
        // Trim after resampling and stretching so a page starts with the same
        // overlap history and sample phase as the uninterrupted export.
        let origin = first_sample.expect("page intersects edited audio");
        concat.push_str(&format!(",atrim=start_sample={}:end_sample={}", page.start - origin, page.end - origin));
    }
    graph.push(format!("{concat}[out]"));
    args.extend(["-filter_complex".into(), graph.join(";"), "-map".into(), "[out]".into()]);
    args
}

#[cfg(test)]
mod volume_tests {
    use super::*;
    use super::super::timeline::EditClip;
    #[test]
    #[ignore = "requires local FFmpeg; checks pitch-preserved audio at sidecar EOF"]
    fn short_audio_matches_source_silence_through_a_speed_edit() {
        let root = tempfile::tempdir().unwrap();
        let ffmpeg = crate::ffmpeg::binary("ffmpeg");
        let clip: EditClip = serde_json::from_value(serde_json::json!({
            "id":"slow","startTime":0,"duration":800,"sourceIn":0,"sourceOut":400,
            "playbackRate":0.5,"trackOrder":0,"muted":false
        })).unwrap();
        let plan = EditTimeline::build(&[clip], 0.0, 800.0).unwrap();
        let render = |name: &str, source: &str| {
            let path = root.path().join(name);
            let generated = std::process::Command::new(&ffmpeg)
                .args(["-v", "error", "-f", "lavfi", "-i", source])
                .arg(&path).output().unwrap();
            assert!(generated.status.success(), "{}", String::from_utf8_lossy(&generated.stderr));
            let output = std::process::Command::new(&ffmpeg)
                .args(audio_decode_args(&plan, &path)).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            output.stdout
        };
        let tone = "sine=frequency=440:sample_rate=48000:duration=0.21";
        let short = render("short.wav", tone);
        let padded = render("padded.wav", &format!("{tone},apad=whole_len=19200"));
        assert_eq!(short.len(), 38400 * 4);
        assert!(short.iter().any(|&byte| byte != 0));
        assert!(short == padded, "a shorter source changed the stretched audio");
    }
    #[test]
    #[ignore = "requires local FFmpeg; verifies fractional edit boundaries on the audio clock"]
    fn fractional_edits_keep_audio_on_the_output_sample_grid() {
        let source = std::env::temp_dir().join(format!("grid-{}.wav", uuid::Uuid::new_v4()));
        let ffmpeg = crate::ffmpeg::binary("ffmpeg");
        let generated = std::process::Command::new(&ffmpeg)
            .args(["-v", "error", "-f", "lavfi", "-i", "aevalsrc=0.5:s=48000:d=0.1"])
            .arg(&source).output().unwrap();
        assert!(generated.status.success());
        // Fractional source cuts each last 492 and three-eighths output samples.
        let duration = 10.2578125;
        let clips: Vec<EditClip> = (0..32).map(|i| serde_json::from_value(serde_json::json!({
            "id":i.to_string(), "startTime":50.0 + i as f64 * duration, "duration":duration,
            "sourceIn":0,"sourceOut":duration,"playbackRate":1,"trackOrder":0,
            "muted":i % 2 == 1
        })).unwrap()).collect();
        let plan = EditTimeline::build(&clips, 50.0, 50.0 + 32.0 * duration).unwrap();
        let decoded = std::process::Command::new(ffmpeg).args(audio_decode_args(&plan, &source)).output();
        std::fs::remove_file(source).unwrap();
        let decoded = decoded.unwrap();
        assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
        let samples: Vec<_> = decoded.stdout.chunks_exact(4)
            .map(|s| f32::from_le_bytes(s.try_into().unwrap())).collect();
        let boundary = |i: usize| (i as f64 * duration * 48.0).round() as usize;
        assert_eq!(samples.len(), boundary(32));
        for i in 0..32 {
            for sample in &samples[boundary(i)..boundary(i + 1)] {
                assert_eq!(sample.abs() > 0.1, i % 2 == 0, "clip {i}");
            }
        }
    }

    #[test]
    #[ignore = "requires local FFmpeg; compares exported PCM across a visual split"]
    fn visual_split_preserves_sped_up_audio() {
        let source = std::env::temp_dir().join(format!("split-{}.wav", uuid::Uuid::new_v4()));
        let ffmpeg = crate::ffmpeg::binary("ffmpeg");
        let generated = std::process::Command::new(&ffmpeg)
            .args(["-v", "error", "-f", "lavfi", "-i",
                "sine=frequency=317:sample_rate=48000:duration=1"])
            .arg(&source).output().unwrap();
        assert!(generated.status.success());
        let decode = |plan: &EditTimeline, microphone| {
            let output = std::process::Command::new(&ffmpeg)
                .args(audio_decode_args_for_channel(plan, &source, microphone)).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            output.stdout
        };
        let clip: EditClip = serde_json::from_value(serde_json::json!({
            "id":"original","startTime":0,"duration":475,"sourceIn":25,"sourceOut":975,
            "playbackRate":2,"trackOrder":0,"muted":false
        })).unwrap();
        let original = EditTimeline::build(std::slice::from_ref(&clip), 0.0, 475.0).unwrap();
        let mut first = clip.clone();
        first.duration = 148.75;
        first.source_out = 322.5;
        let mut second = clip;
        second.id = "second".into();
        second.start_time = first.duration;
        second.duration -= first.duration;
        second.source_in = first.source_out;
        second.hide_cursor = true;
        second.mic_volume = 0.25;
        let split = EditTimeline::build(&[first, second], 0.0, 475.0).unwrap();
        let baseline = decode(&original, false);
        let with_split = decode(&split, false);
        let microphone = decode(&split, true);
        std::fs::remove_file(source).unwrap();
        let differences = baseline.chunks_exact(4).zip(with_split.chunks_exact(4))
            .filter(|(a, b)| a != b).count();
        assert_eq!(baseline.len(), with_split.len());
        assert_eq!(differences, 0, "splitting changed system audio samples");
        assert!(baseline != microphone);
    }
    #[test]
    #[ignore = "requires local FFmpeg; checks unity-rate transient timing"]
    fn unity_rate_clip_preserves_transient_time() {
        let clip: EditClip = serde_json::from_value(serde_json::json!({
            "id":"original","startTime":0,"duration":1000,"sourceIn":0,"sourceOut":1000,
            "playbackRate":1,"trackOrder":0,"muted":false,"micVolume":1,"systemVolume":1
        })).unwrap();
        let plan = EditTimeline::build(&[clip], 0.0, 1000.0).unwrap();
        let ffmpeg = crate::ffmpeg::binary("ffmpeg");
        let source = std::env::temp_dir().join(format!("pulse-{}.wav", uuid::Uuid::new_v4()));
        let generated = std::process::Command::new(&ffmpeg)
            .args(["-v", "error", "-f", "lavfi", "-i",
                "aevalsrc=if(between(t\\,0.50\\,0.52)\\,sin(2*PI*700*t)\\,0):s=48000:d=1"])
            .arg(&source).output().unwrap();
        assert!(generated.status.success(), "{}", String::from_utf8_lossy(&generated.stderr));
        let decoded = std::process::Command::new(ffmpeg)
            .args(audio_decode_args(&plan, &source)).output();
        std::fs::remove_file(source).unwrap();
        let decoded = decoded.unwrap();
        assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
        let (mut energy, mut moment) = (0.0, 0.0);
        for (index, sample) in decoded.stdout.chunks_exact(4).enumerate() {
            let power = (f32::from_le_bytes(sample.try_into().unwrap()) as f64).powi(2);
            energy += power;
            moment += power * index as f64;
        }
        let center_ms = moment / energy / 48.0;
        assert!((center_ms - 510.0).abs() < 0.05, "pulse centered at {center_ms} ms");
    }
    #[test]
    #[ignore = "requires local FFmpeg; measures decoded clip audio"]
    fn decoded_clip_audio_preserves_independent_levels_through_speed_trim_and_gaps() {
        let dir = std::env::temp_dir().join(format!("clip-audio-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let result = std::panic::catch_unwind(|| {
            let source = dir.join("tone.wav");
            let output = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args(["-v", "error", "-f", "lavfi", "-i",
                "sine=frequency=440:sample_rate=48000:duration=3", "-c:a", "pcm_f32le"]).arg(&source).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            let clips:Vec<EditClip> = serde_json::from_value(serde_json::json!([
                {"id":"fast","startTime":0,"duration":1000,"sourceIn":0,"sourceOut":2000,"playbackRate":2,"trackOrder":0,"muted":false,"micVolume":0.25,"systemVolume":0.7},
                {"id":"slow","startTime":1500,"duration":1000,"sourceIn":0,"sourceOut":500,"playbackRate":0.5,"trackOrder":0,"muted":false,"micVolume":0,"systemVolume":0.5},
                {"id":"muted","startTime":2500,"duration":500,"sourceIn":0,"sourceOut":500,"playbackRate":1,"trackOrder":0,"muted":true,"micVolume":1,"systemVolume":1}
            ])).unwrap();
            let plan = EditTimeline::build(&clips, 250.0, 3000.0).unwrap();
            for microphone in [true, false] {
                let output = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args(audio_decode_args_for_channel(&plan,&source,microphone)).output().unwrap();
                assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
                let samples:Vec<f64> = output.stdout.chunks_exact(4).map(|s|f32::from_le_bytes(s.try_into().unwrap()) as f64).collect();
                assert!((samples.len() as i64 - 132000).abs() < 100);
                for (start,end,gain) in [(100,600,if microphone {0.25} else {0.7}),
                    (850,1150,0.0),(1400,2000,if microphone {0.0} else {0.5}),(2350,2650,0.0)] {
                    let section=&samples[start*48..end*48];
                    let rms=(section.iter().map(|s|s*s).sum::<f64>()/section.len() as f64).sqrt();
                    let expected=0.125/2_f64.sqrt()*gain;
                    assert!((rms-expected).abs() < 0.001, "mic={microphone} at {start}: {rms} expected {expected}");
                }
            }
        });
        std::fs::remove_dir_all(dir).unwrap();
        if let Err(error)=result {std::panic::resume_unwind(error);}
    }
}

#[cfg(test)]
mod fast_tests {
    use super::*;
    use super::super::timeline::EditClip;
    #[test]
    #[ignore = "requires local FFmpeg; checks high-speed video and audio timing"]
    fn fast_decode_preserves_frames_duration_and_audio_pitch() {
        let dir = std::env::temp_dir().join(format!("fast-decode-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let result = std::panic::catch_unwind(|| {
            let source = dir.join("source.mkv");
            let output = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args(["-v","error","-f","lavfi","-i",
                "color=red:s=16x16:r=30:d=12","-f","lavfi","-i","color=blue:s=16x16:r=30:d=12",
                "-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=24",
                "-filter_complex","[0:v][1:v]concat=n=2:v=1:a=0[v]","-map","[v]","-map","2:a",
                "-c:v","ffv1","-c:a","pcm_f32le"]).arg(&source).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            for rate in [8.0,16.0,24.0] {
                let duration = 24000.0/rate;
                let clip:EditClip = serde_json::from_value(serde_json::json!({
                    "id":"fast","startTime":0,"duration":duration,"sourceIn":0,"sourceOut":24000,
                    "playbackRate":rate,"trackOrder":0,"muted":false
                })).unwrap();
                let plan = EditTimeline::build(&[clip],0.0,duration).unwrap();
                let frames = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args(video_decode_args(&plan,&source,16,16,30)).output().unwrap();
                assert!(frames.status.success(), "{}", String::from_utf8_lossy(&frames.stderr));
                let count=(duration*30.0/1000.0).round() as usize;
                assert_eq!(frames.stdout.len(),count*16*16*4,"rate={rate}");
                for (frame,red) in [(count/4,true),(count*3/4,false)] {
                    let pixel=&frames.stdout[frame*16*16*4..][..4];
                    assert!(if red {pixel[0]>200 && pixel[2]<20} else {pixel[2]>200 && pixel[0]<20});
                }
                let audio = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args(audio_decode_args(&plan,&source)).output().unwrap();
                assert!(audio.status.success(),"{}",String::from_utf8_lossy(&audio.stderr));
                let samples:Vec<f32> = audio.stdout.chunks_exact(4).map(|s|f32::from_le_bytes(s.try_into().unwrap())).collect();
                assert_eq!(samples.len(),(duration*48.0).round() as usize);
                let middle=&samples[12000..36000];
                let crossings=middle.windows(2).filter(|w| w[0]<=0.0 && w[1]>0.0).count();
                assert!((crossings as i32-220).abs()<=3,"rate={rate}, crossings={crossings}");
                let rms=(middle.iter().map(|s|(*s as f64).powi(2)).sum::<f64>()/middle.len() as f64).sqrt();
                assert!(rms>0.07 && rms<0.1,"rate={rate}, rms={rms}");
            }
        });
        std::fs::remove_dir_all(dir).unwrap();
        if let Err(error)=result {std::panic::resume_unwind(error);}
    }
}
