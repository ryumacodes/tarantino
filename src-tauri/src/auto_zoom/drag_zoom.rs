//! Keep automatic zoom active until a pointer selection or drag finishes.
use super::{CLICK_RANGE_MERGE_GAP_MS, ZoomBlock, ZoomConfig, point_in_capture};
use crate::{event_capture::CaptureSession, input::{MouseButton, MouseEventType}};

pub(super) fn extend_drag_zooms(blocks: &mut Vec<ZoomBlock>, session: &CaptureSession, config: &ZoomConfig) {
    let duration = session.end_time.unwrap_or(session.start_time).saturating_sub(session.start_time);
    // Validated click blocks are ordered by start time. A late-delivered input
    // event can still contribute an earlier center to a later block.
    let can_limit_search = blocks.iter().all(|block| block.centers.iter()
        .all(|center| center.time.max(1) >= block.start_time));
    let mut release_join_until = vec![0; blocks.len()];
    let mut press = None;
    let mut moved = false;
    for event in &session.mouse_events {
        let event = &event.base;
        match event.event_type {
            MouseEventType::ButtonPress { button: MouseButton::Left } => {
                press = point_in_capture(event.x,event.y,&session.metadata)
                    .then_some((event.timestamp,event.x,event.y));
                moved = false;
            }
            MouseEventType::Move | MouseEventType::ButtonRelease { button: MouseButton::Left } => {
                if let Some((start,x,y)) = press {
                    moved |= (event.x-x).hypot(event.y-y) >= 4.0;
                    if matches!(event.event_type,MouseEventType::ButtonRelease {..}) {
                        if moved {
                            // An out-of-frame release ends the drag without becoming a camera target.
                            let release_hold = if point_in_capture(event.x, event.y, &session.metadata) {
                                None
                            } else {
                                config.click_range_end(event.timestamp, duration as f64)
                            };
                            let end = event.timestamp.min(duration).max(release_hold.unwrap_or(0));
                            if let Some(index) = extend(blocks, start, end, can_limit_search) {
                                if let Some(hold) = release_hold {
                                    release_join_until[index] = release_join_until[index]
                                        .max(hold.saturating_add(CLICK_RANGE_MERGE_GAP_MS));
                                }
                            }
                        }
                        press = None;
                    }
                }
            }
            _ => {}
        }
    }
    // Stopping while the button is held must not zoom out during the drag.
    if let Some((start,_,_)) = press { if moved { extend(blocks, start, duration, can_limit_search); } }
    // A long drag can bridge previously separate press and release ranges.
    let mut merged: Vec<ZoomBlock> = Vec::with_capacity(blocks.len());
    let mut join_until = 0;
    for (block, release_until) in blocks.drain(..).zip(release_join_until) {
        if let Some(previous) = merged.last_mut() {
            if block.start_time <= previous.end_time.max(join_until) {
                join_until = join_until.max(release_until);
                previous.end_time = previous.end_time.max(block.end_time);
                previous.centers.extend(block.centers);
                continue;
            }
        }
        join_until = release_until;
        merged.push(block);
    }
    *blocks = merged;
}
fn extend(blocks: &mut [ZoomBlock], start: u64, end: u64, can_limit_search: bool) -> Option<usize> {
    // A press at time zero can seed a block whose start was clamped to 1 ms.
    let limit = if can_limit_search {
        blocks.partition_point(|block| block.start_time <= start.max(1))
    } else {
        blocks.len()
    };
    // A suppressed press (for example a double-click selection) belongs to
    // the active block if one of its centers has already been reached.
    let index = blocks[..limit].iter().rposition(|block| {
        let active = block.start_time <= start && start <= block.end_time;
        block.centers.iter().any(|center| center.time == start || (active && center.time <= start))
    })?;
    blocks[index].end_time = blocks[index].end_time.max(end);
    Some(index)
}
