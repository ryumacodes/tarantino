use super::{CursorFrameState, TrailPoint};
use crate::video_processing::{
    CursorSettings, timeline::EditTimeline, zoom_trajectory::CAMERA_SIMULATION_FPS,
};
use std::sync::Arc;

/// A continuous source run can contain several differently paced clip segments.
/// Trail samples restart at each cut and read positions on the edited simulation clock.
pub(super) struct TrailRun {
    start: f64,
    end: f64,
    positions: Vec<Option<[f32; 2]>>,
}

impl TrailRun {
    pub fn for_timeline(timeline: &EditTimeline, settings: &CursorSettings) -> Vec<Self> {
        if !settings.trail_enabled.unwrap_or(false) || settings.trail_length == Some(0) {
            return Vec::new();
        }
        timeline
            .segments
            .chunk_by(|a, b| b.continues_cursor_from(a))
            .filter(|span| {
                let start = &span[0];
                let tick = start.output_start_ms * CAMERA_SIMULATION_FPS / 1000.0;
                // A single aligned clip already samples its local history on this grid.
                start.source_start_ms.is_some() && !start.hide_cursor
                    && (span.len() > 1 || (tick - tick.round()).abs() > 1e-7)
            })
            .map(|span| Self {
                start: span[0].output_start_ms,
                end: span[span.len() - 1].output_end_ms,
                positions: Vec::new(),
            })
            .collect()
    }

    pub fn ends_before(&self, time: f64) -> bool {
        self.end <= time
    }
    pub fn contains(&self, time: f64) -> bool {
        time >= self.start && time < self.end
    }

    pub fn collect(&mut self, start: f64, end: f64, position: impl Fn(f64) -> Option<[f32; 2]>) {
        loop {
            let tick = self.start + self.positions.len() as f64 * 1000.0 / 60.0;
            let time = (tick * CAMERA_SIMULATION_FPS / 1000.0 - 1e-7).ceil() * 1000.0
                / CAMERA_SIMULATION_FPS;
            if time >= end {
                break;
            }
            self.positions
                .push(if time >= start { position(time) } else { None });
        }
    }

    pub fn apply(&self, output: &mut [CursorFrameState], fps: f64, settings: &CursorSettings) {
        let count = settings.trail_length.unwrap_or(15).min(30) as usize;
        let size = settings.size.unwrap_or(1.0) as f32;
        let opacity = settings.trail_opacity.unwrap_or(0.5) as f32;
        let first = (self.start * fps / 1000.0 - 1e-7).ceil() as usize;
        let end = ((self.end * fps / 1000.0 - 1e-7).ceil() as usize).min(output.len());
        let mut cached = None;
        for (index, frame) in output.iter_mut().enumerate().take(end).skip(first) {
            let elapsed = index as f64 * 1000.0 / fps - self.start;
            let last =
                ((elapsed * 60.0 / 1000.0 + 1e-7).floor() as usize + 1).min(self.positions.len());
            let alpha = opacity * frame.opacity.clamp(0.0, 1.0);
            if cached
                .as_ref()
                .is_none_or(|(tick, a, _)| *tick != last || *a != alpha)
            {
                let history = &self.positions[last.saturating_sub(count)..last];
                let len = history.iter().flatten().count();
                let points: Arc<[TrailPoint]> = history
                    .iter()
                    .flatten()
                    .enumerate()
                    .map(|(i, &[x, y])| {
                        let progress = i as f32 / len as f32;
                        TrailPoint {
                            x,
                            y,
                            alpha: progress * alpha,
                            size: (2.0 + progress * 4.0) * size,
                        }
                    })
                    .collect();
                cached = Some((last, alpha, points));
            }
            frame.set_trail(cached.as_ref().unwrap().2.clone());
        }
    }
}
