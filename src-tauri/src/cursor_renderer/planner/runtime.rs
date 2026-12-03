//! Prepare one planned position channel shared by renderer entry points.
use super::{input::RecordingInput, playback, Point, SourcePath, SpringConfig};
use crate::video_processing::{source_crop::SourceCrop, timeline::EditTimeline, CursorSettings};
use anyhow::Result;
use std::path::Path;

pub struct Prepared {
    motion: super::motion_chunks::PlannedMotion,
    source_press: super::press::PressTrack,
    width: f64,
    height: f64,
}
impl Prepared {
    pub fn rotation_keys(&self) -> Option<&[crate::cursor_renderer::rotation::RotationKey]> {
        self.motion.rotation.as_deref()
    }
    /// Sample source time, so a speed change does not stretch the lookahead
    /// window. A caller applies its clip's source-time mapping first.
    pub fn pressed_at_source(&self, time: f64, smooth: bool) -> bool {
        self.source_press.pressed(time, smooth)
    }
    pub fn target_time_of(&self, time: f64) -> f64 {
        self.motion.target_time_of(time)
    }

    pub fn at(&self, time: f64) -> [f64; 2] {
        let position = time * 60.0 / 1000.0;
        let position = if (position - position.round()).abs() < 1e-7 {
            position.round()
        } else {
            position
        };
        let frame = position.floor();
        let lower = self.motion.at(frame * 1000.0 / 60.0);
        let fraction = position - frame;
        let point = if fraction == 0.0 {
            lower
        } else {
            let upper = self.motion.at((frame + 1.0) * 1000.0 / 60.0);
            std::array::from_fn(|i| lower[i] + (upper[i] - lower[i]) * fraction)
        };
        [point[0] / self.width, point[1] / self.height]
    }
}

pub fn prepare(
    sidecar: &Path,
    size: (u32, u32),
    crop: Option<SourceCrop>,
    timeline: Option<&EditTimeline>,
    recording: &Path,
    duration: f64,
    settings: &CursorSettings,
    spring: SpringConfig,
    check: Option<&dyn Fn() -> Result<()>>,
) -> Result<Option<Prepared>> {
    let check = || check.map_or(Ok(()), |check| check());
    check()?;
    if !sidecar.exists() {
        return Ok(None);
    }
    let input = RecordingInput::load(
        sidecar,
        size,
        settings.shake_threshold.unwrap_or(0.0),
        crop,
        !settings.always_use_pointer.unwrap_or(false),
        settings.optimize_cursor_types.unwrap_or(true),
    )?;
    prepare_input(input, sidecar, size, timeline, recording, duration, settings, spring, Some(&check), None)
}

pub fn prepare_from_value(
    value: &serde_json::Value,
    sidecar: &Path,
    size: (u32, u32),
    crop: Option<SourceCrop>,
    timeline: Option<&EditTimeline>,
    recording: &Path,
    duration: f64,
    settings: &CursorSettings,
    spring: SpringConfig,
    until: Option<f64>,
    check: Option<&dyn Fn() -> Result<()>>,
) -> Result<Option<Prepared>> {
    if let Some(check) = check { check()?; }
    let input = RecordingInput::from_value(value, size, settings.shake_threshold.unwrap_or(0.0),
        crop, !settings.always_use_pointer.unwrap_or(false), settings.optimize_cursor_types.unwrap_or(true))?;
    prepare_input(input, sidecar, size, timeline, recording, duration, settings, spring, check, until)
}

fn prepare_input(
    mut input: RecordingInput,
    sidecar: &Path,
    size: (u32, u32),
    timeline: Option<&EditTimeline>,
    recording: &Path,
    duration: f64,
    settings: &CursorSettings,
    spring: SpringConfig,
    check: Option<&dyn Fn() -> Result<()>>,
    until: Option<f64>,
) -> Result<Option<Prepared>> {
    let check = || check.map_or(Ok(()), |check| check());
    check()?;
    let mut source_press = super::press::PressTrack::new(std::mem::take(&mut input.press_events));
    let looped = settings.loop_to_start.unwrap_or(false);
    let playback_duration = timeline.map_or(duration, |t| t.duration_ms);
    let cutoff = if looped {
        (playback_duration - settings.loop_duration_ms.unwrap_or(500) as f64).max(0.0)
    } else {
        playback_duration
    };
    let bounds = timeline.map_or(Some((0.0, cutoff)), |t| {
        Some((
            super::press_window::boundary(t, 0.0, recording)?,
            super::press_window::boundary(t, cutoff, recording)?,
        ))
    });
    if let Some((start, end)) = bounds {
        source_press = source_press.window(start, end, looped);
    }
    let rotating = settings.rotate_while_moving.unwrap_or(false);
    let rotation_source = rotating.then(|| input.points.clone());
    let window = bounds.filter(|&(start, end)| {
        looped
            || timeline.is_none_or(|timeline| {
                timeline.segments.iter().all(|segment| {
                    segment.source_start_ms.is_none_or(|source| {
                        source >= start && segment.source_end_ms.unwrap() <= end
                    })
                })
            })
    });
    #[cfg(target_os = "macos")]
    if spring.mass > 0.0 && settings.follow_hover.unwrap_or(false) {
        let times = crate::cursor_renderer::hover::analysis::analyze_through(
            recording, sidecar, size, window.map(|(_, end)| end), &check,
        )?;
        input
            .sync
            .extend(times.iter().map(|&time_ms| super::activity::SyncPoint {
                time_ms,
                tolerance: 4.0,
            }));
        input.sync.sort_by(|a, b| a.time_ms.total_cmp(&b.time_ms));
    }
    if let Some((start, end)) = window {
        let first_time = input
            .points
            .get(input.points.partition_point(|p| p.time_ms < start))
            .filter(|p| p.time_ms <= end)
            .map(|p| p.time_ms);
        input.points = super::source_window::select(
            &input.points,
            start,
            end,
            looped,
            |p| p.time_ms,
            |p, time_ms| Point { time_ms, ..p },
        );
        input
            .sync
            .retain(|p| p.time_ms >= start && p.time_ms <= end);
        // Pointer constraints follow retimed samples; hover/image times stay in source time.
        for point in &mut input.sync {
            if Some(point.time_ms) == first_time && point.tolerance == 2.0 {
                point.time_ms = start;
            }
        }
        if looped
            && input
                .sync
                .iter()
                .any(|p| p.time_ms == start && p.tolerance == 2.0)
        {
            if let Some(point) = input.points.last() {
                input.sync.push(super::activity::SyncPoint {
                    time_ms: point.time_ms,
                    tolerance: 2.0,
                });
            }
        }
        input.sync.sort_by(|a, b| a.time_ms.total_cmp(&b.time_ms));
    }
    let mut mapped = if let Some(timeline) = timeline {
        playback::map(&input, timeline, recording)
    } else {
        playback::PlaybackInput {
            points: input.points,
            rotation_events: None,
            sync: input.sync,
            cuts: Vec::new(),
            instant: Vec::new(),
            duration,
            width: input.width,
            height: input.height,
        }
    };
    if mapped.points.is_empty() {
        return Ok(None);
    }
    if settings.stop_at_end.unwrap_or(false) && settings.stop_duration_ms.unwrap_or(0) > 0 {
        let cutoff = (mapped.duration - settings.stop_duration_ms.unwrap_or(0) as f64).max(0.0);
        let position = SourcePath::new(mapped.points.clone())?.at(cutoff);
        mapped.points.retain(|p| p.time_ms <= cutoff);
        mapped.sync.retain(|p| p.time_ms <= cutoff);
        let stopped = Point {
            time_ms: cutoff,
            x: position[0],
            y: position[1],
        };
        mapped.points.push(stopped);
        if let Some(events) = mapped.rotation_events.as_mut() {
            events.retain(|p| p.time_ms <= cutoff);
            events.push(stopped);
        }
    }
    if spring.mass == 0.0 {
        mapped.instant = vec![(f64::NEG_INFINITY, f64::INFINITY)];
    }
    let motion = super::motion_chunks::build_until(
        &mapped,
        rotation_source.as_deref(),
        spring,
        (settings.rotation_mode.as_deref() != Some("directional"))
            .then(|| settings.rotation_intensity.unwrap_or(30.0) / 100.0),
        |time| {
            timeline.map_or(Some(time), |timeline| {
                super::press_window::boundary(timeline, time, recording)
            })
        },
        &check,
        until.map(|time| time + 1000.0 / 60.0),
    )?;
    Ok(Some(Prepared {
        motion,
        source_press,
        width: mapped.width,
        height: mapped.height,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn borrowed_input_planning_stops_at_the_next_chunk_checkpoint() {
        let value = serde_json::json!({"mouse_events":[
            {"timestamp":0,"x":20,"y":30,"event_type":"Move"},
            {"timestamp":30000,"x":80,"y":70,"event_type":"Move"}
        ]});
        let calls = std::cell::Cell::new(0);
        let check = || {
            calls.set(calls.get()+1);
            anyhow::ensure!(calls.get()<4,"obsolete request");
            Ok(())
        };
        let settings = serde_json::from_value(serde_json::json!({"follow_hover":false})).unwrap();
        let result = prepare_from_value(&value,Path::new("unused.json"),(100,100),None,None,
            Path::new("unused.mp4"),30000.0,&settings,
            SpringConfig{tension:470.0,friction:70.0,mass:3.0},None,Some(&check));
        assert_eq!(result.err().unwrap().to_string(),"obsolete request");
        assert_eq!(calls.get(),4);
    }

    #[test]
    #[ignore = "opt-in cursor planning startup profile"]
    fn cursor_planning_startup_profile() {
        let path = std::env::var("TARANTINO_CURSOR_PROFILE_INPUT").unwrap();
        let duration: f64 = std::env::var("TARANTINO_CURSOR_PROFILE_DURATION").unwrap().parse().unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let size = (value["display_width"].as_u64().unwrap() as u32,
            value["display_height"].as_u64().unwrap() as u32);
        let settings: CursorSettings = serde_json::from_value(serde_json::json!({
            "rotate_while_moving":true,"rotation_mode":"horizontal",
            "rotation_intensity":30,"follow_hover":false,"optimize_cursor_types":false
        })).unwrap();
        let spring = SpringConfig { tension:470.0, friction:70.0, mass:3.0 };
        for run in 0..3 {
            let start = std::time::Instant::now();
            let input = RecordingInput::from_value(&value,size,0.0,None,true,false).unwrap();
            let parsed_ms = start.elapsed().as_secs_f64()*1000.0;
            let checkpoints = std::cell::RefCell::new(Vec::new());
            let check = || { checkpoints.borrow_mut().push(start.elapsed()); Ok(()) };
            let planned = prepare_input(input,Path::new(&path),size,None,Path::new(&path),duration,
                &settings,spring,Some(&check),None).unwrap().unwrap();
            let total_ms = start.elapsed().as_secs_f64()*1000.0;
            let checkpoints = checkpoints.into_inner();
            let chunks = (duration/10_000.0).floor() as usize+1;
            assert_eq!(checkpoints.len(),chunks+1);
            let first_ready_ms = checkpoints.get(2).map_or(total_ms,|time|time.as_secs_f64()*1000.0);
            assert!(planned.at(0.0).iter().chain(planned.at(duration).iter()).all(|value|value.is_finite()));
            println!("CURSOR_STARTUP run={run} input_bytes={} parse_ms={parsed_ms:.3} first_chunk_ready_ms={first_ready_ms:.3} full_plan_ms={total_ms:.3} chunks={}",
                bytes.len(),chunks);
        }
    }

    #[test]
    fn fractional_trim_keeps_the_opening_source_window() {
        let value = serde_json::json!({"display_width":100,"display_height":100,
            "mouse_events":[
                {"timestamp":0,"x":10,"y":50,"event_type":"Move"},
                {"timestamp":20,"x":80,"y":50,"event_type":"Move"},
                {"timestamp":250,"x":30,"y":50,"event_type":"Move"}
            ]});
        let clips = serde_json::from_value::<Vec<crate::video_processing::timeline::EditClip>>(serde_json::json!([
            {"id":"a","startTime":0,"duration":300,"sourceIn":0,"sourceOut":90,"playbackRate":0.3,"trackOrder":0,"muted":false},
            {"id":"b","startTime":300,"duration":300,"sourceIn":100,"sourceOut":250,"playbackRate":0.5,"trackOrder":0,"muted":false}
        ])).unwrap();
        let settings = serde_json::from_value(serde_json::json!({"follow_hover":false})).unwrap();
        for trim in [25.2,25.3] {
            let timeline = EditTimeline::build(&clips,trim,600.0).unwrap();
            let prepared = prepare_from_value(&value,Path::new("unused.json"),(100,100),None,
                Some(&timeline),Path::new("unused.mp4"),600.0,&settings,
                SpringConfig {tension:470.0,friction:70.0,mass:0.0},None,None).unwrap().unwrap();
            assert_eq!(prepared.at(0.0)[0],0.8,"trim={trim}");
        }
    }

    #[test]
    fn trimmed_opening_uses_in_range_sample_without_discarding_reordered_clips() {
        use crate::video_processing::timeline::EditTimeline;
        let sidecar =
            std::env::temp_dir().join(format!("trimmed-cursor-{}.json", uuid::Uuid::new_v4()));
        let events = (0..4)
            .map(|i| {
                serde_json::json!({
                    "timestamp":i*20,"x":(i+1)*10,"y":50,"event_type":"Move",
                })
            })
            .collect::<Vec<_>>();
        std::fs::write(
            &sidecar,
            serde_json::to_vec(&serde_json::json!({
                "display_width":100,"display_height":100,"mouse_events":events,
            }))
            .unwrap(),
        )
        .unwrap();
        let settings = serde_json::from_value(serde_json::json!({"follow_hover":false})).unwrap();
        for (ranges, expected) in [
            (vec![(5.5, 50.0)], 0.2),
            (vec![(40.0, 20.0), (0.0, 20.0)], 0.3),
        ] {
            let mut start = 0.0;
            let clips=ranges.into_iter().enumerate().map(|(index,(source,duration))| {
                let clip=serde_json::from_value(serde_json::json!({"id":index.to_string(),
                    "startTime":start,"duration":duration,"sourceIn":source,"sourceOut":source+duration,
                    "playbackRate":1,"trackOrder":0,"muted":false})).unwrap();
                start+=duration;clip
            }).collect::<Vec<_>>();
            let timeline = EditTimeline::build(&clips, 0.0, start).unwrap();
            let prepared = prepare(
                &sidecar,
                (100, 100),
                None,
                Some(&timeline),
                &sidecar,
                start,
                &settings,
                SpringConfig {
                    tension: 470.0,
                    friction: 70.0,
                    mass: 0.0,
                },
                None,
            )
            .unwrap()
            .unwrap();
            assert_eq!(prepared.at(0.0)[0], expected);
            assert_ne!(prepared.at(0.0), prepared.at(start));
        }
        std::fs::remove_file(sidecar).unwrap();
    }

    #[test]
    #[ignore = "opt-in recorded cursor planning profile"]
    fn recorded_cursor_planning_profile() {
        let sidecar = std::path::PathBuf::from(
            std::env::var("TARANTINO_CURSOR_PROFILE_INPUT").unwrap(),
        );
        let duration: f64 = std::env::var("TARANTINO_CURSOR_PROFILE_DURATION")
            .unwrap().parse().unwrap();
        let data: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&sidecar).unwrap()).unwrap();
        let size = (data["display_width"].as_u64().unwrap() as u32,
            data["display_height"].as_u64().unwrap() as u32);
        for mode in ["off", "horizontal", "directional"] {
            let settings = serde_json::from_value(serde_json::json!({
                "follow_hover":false,"rotate_while_moving":mode != "off",
                "rotation_mode":mode,
            })).unwrap();
            let start = std::time::Instant::now();
            let planned = prepare(&sidecar,size,None,None,&sidecar,duration,&settings,
                SpringConfig { tension:470.0,friction:70.0,mass:3.0 },None)
                .unwrap().unwrap();
            let preparation_ms = start.elapsed().as_secs_f64() * 1000.0;
            let start = std::time::Instant::now();
            let mut checksum = 0.0;
            let frames = (duration * 60.0 / 1000.0).ceil() as usize;
            for frame in 0..frames {
                let point = planned.at(frame as f64 * 1000.0 / 60.0);
                assert!(point.iter().all(|value| value.is_finite()));
                checksum += point[0] + point[1];
            }
            println!("CURSOR_PROFILE mode={mode} duration_ms={duration} frames={frames} prepare_ms={preparation_ms:.3} sample_ms={:.3} checksum={checksum}",
                start.elapsed().as_secs_f64() * 1000.0);
        }
    }

    #[test]
    #[ignore = "requires external cursor position timeline fixtures"]
    fn prepared_positions_match_external_style_timeline() {
        let path = std::env::var("TARANTINO_CURSOR_POSITION_TIMELINE").unwrap();
        let cases: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let cases = cases.as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let sidecar =
                std::env::temp_dir().join(format!("cursor-position-{}.json", uuid::Uuid::new_v4()));
            let events = case["points"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| {
                    serde_json::json!({
                        "timestamp":p["timeMs"],"x":p["x"],"y":p["y"],"event_type":"Move",
                    })
                })
                .collect::<Vec<_>>();
            std::fs::write(
                &sidecar,
                serde_json::to_vec(&serde_json::json!({
                    "display_width":1000,"display_height":500,"mouse_events":events,
                }))
                .unwrap(),
            )
            .unwrap();
            let spring = SpringConfig {
                tension: case["spring"]["stiffness"].as_f64().unwrap(),
                friction: case["spring"]["damping"].as_f64().unwrap(),
                mass: case["spring"]["mass"].as_f64().unwrap(),
            };
            let settings =
                serde_json::from_value(serde_json::json!({"follow_hover":false})).unwrap();
            let planned = prepare(
                &sidecar,
                (1000, 500),
                None,
                None,
                &sidecar,
                1200.0,
                &settings,
                spring,
                None,
            )
            .unwrap()
            .unwrap();
            for sample in case["samples"].as_array().unwrap() {
                let time = sample["time"].as_f64().unwrap();
                let actual = planned.at(time);
                for (axis, key, extent) in [(0, "x", 1000.0), (1, "y", 500.0)] {
                    let expected = sample["expected"][key].as_f64().unwrap();
                    assert!(
                        (actual[axis] * extent - expected).abs() < 1e-5,
                        "{time}ms {key}: {} != {expected}",
                        actual[axis] * extent
                    );
                }
            }
            std::fs::remove_file(sidecar).unwrap();
        }
    }

    #[test]
    fn planned_positions_reach_clicks_in_logical_pixels_and_feed_render_state() {
        let sidecar =
            std::env::temp_dir().join(format!("cursor-planning-{}.json", uuid::Uuid::new_v4()));
        let events=(0..=100).map(|i|serde_json::json!({"timestamp":i*10,"x":i*2,"y":100,
            "event_type":if i==50 {serde_json::json!({"ButtonPress":{"button":"Left"}})}
                else if i==51 {serde_json::json!({"ButtonRelease":{"button":"Left"}})} else {serde_json::json!("Move")}
        })).collect::<Vec<_>>();
        std::fs::write(
            &sidecar,
            serde_json::to_vec(
                &serde_json::json!({"display_width":1000,"display_height":500,
            "scale_factor":2,"mouse_events":events}),
            )
            .unwrap(),
        )
        .unwrap();
        let settings: CursorSettings =
            serde_json::from_value(serde_json::json!({"enabled":true,"click_effect":"none"}))
                .unwrap();
        let spring = SpringConfig {
            tension: 470.0,
            friction: 70.0,
            mass: 3.0,
        };
        let planned = prepare(
            &sidecar,
            (2000, 1000),
            None,
            None,
            &sidecar,
            1000.0,
            &settings,
            spring,
            None,
        )
        .unwrap()
        .unwrap();
        assert!((planned.at(500.0)[0] * 1000.0 - 100.0).abs() < 1.5);
        assert!(planned.pressed_at_source(500.0, false));
        assert!(!planned.pressed_at_source(510.0, false));
        assert!(planned.pressed_at_source(0.0, true));
        assert!(!planned.pressed_at_source(500.001, true));
        let raw =
            crate::video_processing::export::load_filtered_cursor_events(&sidecar, 2000, 1000, 0.0);
        for fps in [24.0, 30.0, 60.0, 120.0] {
            let position = |t| planned.at(t);
            let frames = crate::cursor_renderer::simulate_cursor_frames_from(
                &raw,
                &spring,
                fps,
                1000,
                &None,
                &settings,
                0,
                120.0,
                None,
                None,
                Some(&position),
                Some((&|t| planned.pressed_at_source(t, true), 120.0)),
                Clone::clone,
            );
            for (index, frame) in frames.iter().enumerate() {
                let time = (index as f64 * 120.0 / fps + 1e-7).floor() * 1000.0 / 120.0;
                assert!((frame.x as f64 - planned.at(time)[0]).abs() < 1e-7);
                assert!(frame.opacity > 0.99);
                assert!(frame.press_amount.is_finite());
            }
        }
        let mut loop_settings = settings.clone();
        loop_settings.loop_to_start = Some(true);
        loop_settings.loop_duration_ms = Some(600);
        let looped = prepare(
            &sidecar,
            (2000, 1000),
            None,
            None,
            &sidecar,
            1000.0,
            &loop_settings,
            spring,
            None,
        )
        .unwrap()
        .unwrap();
        assert!(!looped.pressed_at_source(0.0, true));
        assert!(!looped.pressed_at_source(500.0, false));
        let clip = serde_json::from_value(serde_json::json!({"id":"trimmed","startTime":0,
            "duration":200,"sourceIn":0,"sourceOut":400,"playbackRate":2,
            "trackOrder":0,"muted":false}))
        .unwrap();
        let timeline = EditTimeline::build(&[clip], 0.0, 200.0).unwrap();
        let trimmed = prepare(
            &sidecar,
            (2000, 1000),
            None,
            Some(&timeline),
            &sidecar,
            1000.0,
            &settings,
            spring,
            None,
        )
        .unwrap()
        .unwrap();
        assert!(!trimmed.pressed_at_source(0.0, true));
        assert!(!trimmed.pressed_at_source(399.0, true));
        std::fs::remove_file(sidecar).unwrap();
    }
}

#[cfg(test)]
mod press_render_tests {
    use crate::cursor_renderer::{simulate_cursor_frames_from, CursorEvent, SpringConfig};
    use crate::video_processing::CursorSettings;

    #[test]
    fn configured_press_clock_is_independent_of_transport_cadence() {
        let settings: CursorSettings =
            serde_json::from_value(serde_json::json!({"enabled":true})).unwrap();
        let events = [CursorEvent {
            is_release: false,
            timestamp_ms: 0,
            x: 0.5,
            y: 0.5,
            is_click: false,
        }];
        let pressed = |t| (100.0..600.0).contains(&t);
        let smooth = SpringConfig {
            tension: 470.0,
            friction: 70.0,
            mass: 3.0,
        };
        let run = |fps, spring: &SpringConfig| {
            simulate_cursor_frames_from(
                &events,
                spring,
                fps,
                2000,
                &None,
                &settings,
                0,
                120.0,
                None,
                None,
                None,
                Some((&pressed, 120.0)),
                |f| f.press_amount,
            )
        };
        let opening = simulate_cursor_frames_from(
            &events,
            &smooth,
            120.0,
            100,
            &None,
            &settings,
            0,
            120.0,
            None,
            None,
            None,
            Some((&|_| true, 120.0)),
            |f| f.press_amount,
        );
        assert!(
            opening.iter().all(|amount| *amount == 0.1),
            "opening target must start at rest"
        );
        let reference = run(120.0, &smooth);
        assert!(reference[60] > 0.09);
        assert!(reference[72] > 0.09); // Release begins a spring return, not a jump.
        assert!(reference[230].abs() < 0.001);
        for fps in [24.0, 30.0, 60.0] {
            for (i, amount) in run(fps, &smooth).iter().enumerate() {
                let index = (i as f64 * 120.0 / fps + 1e-7).floor() as usize;
                assert_eq!(*amount, reference[index]);
            }
        }
        let raw = run(
            120.0,
            &SpringConfig {
                mass: 0.0,
                ..smooth
            },
        );
        assert_eq!(raw[11], 0.0);
        assert_eq!(raw[12], 0.1);
        assert_eq!(raw[71], 0.1);
        assert_eq!(raw[72], 0.0);
    }
}
