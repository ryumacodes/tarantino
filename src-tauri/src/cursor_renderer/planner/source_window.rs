//! Inclusive source activity bounds shared by motion and button-state planning.
//! Input must be sorted. Keep fractional boundaries and loop seed ordering.
pub(crate) fn select<T: Copy>(
    events: &[T], start: f64, end: f64, looped: bool,
    time: impl Fn(&T) -> f64, with_time: impl Fn(T, f64) -> T,
) -> Vec<T> {
    timed(events, start, end, looped, time)
        .map(|(t, event)| with_time(*event, t)).collect()
}

/// Keep full activity ordering for the opening and loop seed, even when a
/// consumer only needs a subset such as button presses.
pub(crate) fn timed<'a, T>(events: &'a [T], start: f64, end: f64, looped: bool,
    time: impl Fn(&T) -> f64 + 'a,
) -> impl Iterator<Item = (f64, &'a T)> {
    let first = events.partition_point(|event| time(event) < start);
    let last = events.partition_point(|event| time(event) <= end);
    let selected = if !start.is_finite() || !end.is_finite() { &events[..0] }
        else if first < last { &events[first..last] }
        else {
            let index = if events.get(first).is_some_and(|event| time(event) == start) {
                first
            } else { first.saturating_sub(1) };
            events.get(index..=index).unwrap_or_default()
        };
    let closing = selected.first().zip(selected.last()).filter(|_| looped)
        .map(|(opening, last)| (time(last) + 1.0, opening));
    selected.iter().enumerate().map(move |(i, event)| {
        (if i == 0 { start } else { time(event) }, event)
    }).chain(closing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
    struct Sample {
        #[serde(rename = "recordingTimeMs")]
        time: f64,
        x: f64,
        y: f64,
        #[serde(rename = "type")]
        kind: super::super::press::Kind,
    }

    #[test]
    fn fractional_window_keeps_positions_and_original_loop_seed_time() {
        let events = [Sample { time:100.0,x:0.2,y:0.3,kind:super::super::press::Kind::Down }];
        let result = select(&events,650.25,650.75,true,|e|e.time,|e,time|Sample{time,..e});
        assert_eq!(result,vec![Sample{time:650.25,..events[0]},Sample{time:101.0,..events[0]}]);
    }

    #[test]
    #[ignore = "requires external source activity window fixtures"]
    fn activity_windows_match_external_positions_and_times() {
        #[derive(serde::Deserialize)]
        struct Case { events:Vec<Sample>,start:f64,end:f64,looped:bool,expected:Vec<Sample> }
        let path=std::env::var("TARANTINO_ACTIVITY_WINDOW_FIXTURES").unwrap();
        let cases:Vec<Case>=serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        for case in cases {
            let actual=select(&case.events,case.start,case.end,case.looped,|e|e.time,|e,time|Sample{time,..e});
            assert_eq!(actual,case.expected,"window {}..{}, loop={}",case.start,case.end,case.looped);
        }
    }
}
