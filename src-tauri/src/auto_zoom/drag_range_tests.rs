use super::*;

#[test]
fn selection_release_obeys_zoom_duration_and_capture_end() {
    use crate::input::{MouseButton, MouseEventType};
    for (duration, release_time, expected) in [(2800, 1200, 3700), (1000, 8000, 8700), (1000, 11300, 11300)] {
        let config = ZoomConfig { zoom_duration: duration, ..ZoomConfig::default() };
        let processor = ZoomProcessor::new(config);
        let press = create_test_mouse_event(1000, 100.0, 100.0);
        let mut movement = create_test_mouse_event(1100, 500.0, 100.0);
        movement.base.event_type = MouseEventType::Move;
        let mut release = create_test_mouse_event(release_time, 600.0, 100.0);
        release.base.event_type = MouseEventType::ButtonRelease { button: MouseButton::Left };
        let session = create_test_session(vec![press, movement, release], 12000);
        let analysis = processor.analyze_session(&session, &[]).unwrap();
        assert_eq!(analysis.zoom_blocks.len(), 1);
        assert_eq!(analysis.zoom_blocks[0].end_time, expected);
    }
}

#[test]
fn drag_released_outside_retains_hold_without_adding_an_outside_center() {
    use crate::input::{MouseButton, MouseEventType};
    for (zoom_duration, timestamp, end) in [(2800, 3052, 5552), (1000, 3052, 3752), (2800, 9400, 9400)] {
        let press = create_test_mouse_event(1500, 200.0, 200.0);
        let mut release = create_test_mouse_event(timestamp, 150.0, -8.0);
        release.base.event_type = MouseEventType::ButtonRelease { button: MouseButton::Left };
        let session = create_test_session(vec![press, release], 10000);
        let config = ZoomConfig { zoom_duration, ..ZoomConfig::default() };
        let result = ZoomProcessor::new(config).analyze_session(&session, &[]).unwrap();
        assert_eq!(result.zoom_blocks.len(), 1);
        let block = &result.zoom_blocks[0];
        assert_eq!((block.start_time, block.end_time), (1200, end));
        assert_eq!(block.centers.len(), 1);
        assert_eq!(block.centers[0].time, 1500);
    }
}

#[test]
fn outside_drag_release_joins_next_click_at_the_normal_gap_limit() {
    use crate::input::{MouseButton, MouseEventType};
    for (next, expected) in [
        (8352, vec![(1200, 10852)]),
        (8353, vec![(1200, 5552), (8053, 10853)]),
    ] {
        let mut release = create_test_mouse_event(3052, 150.0, -8.0);
        release.base.event_type = MouseEventType::ButtonRelease { button: MouseButton::Left };
        let session = create_test_session(vec![
            create_test_mouse_event(1500, 200.0, 200.0),
            release,
            create_test_mouse_event(next, 350.0, 250.0),
        ], 14000);
        let result = ZoomProcessor::new(ZoomConfig::default()).analyze_session(&session, &[]).unwrap();
        let ranges: Vec<_> = result.zoom_blocks.iter().map(|b| (b.start_time, b.end_time)).collect();
        assert_eq!(ranges, expected);
        let centers: Vec<_> = result.zoom_blocks.iter().flat_map(|b| b.centers.iter().map(|c| c.time)).collect();
        assert_eq!(centers, [1500, next]);
    }
}
