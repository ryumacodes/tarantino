use super::ZoomBlock;

pub(crate) struct InstantWindows(Vec<[f64; 2]>);

impl InstantWindows {
    pub fn new(blocks: &[ZoomBlock]) -> Self {
        let mut ranges: Vec<_> = blocks.iter()
            .filter(|block| block.instant_animation && !block.is_disabled)
            .map(|block| [block.start_time_ms, block.end_time_ms + 50.0]).collect();
        ranges.sort_by(|a, b| a[0].total_cmp(&b[0]));
        let mut merged: Vec<[f64; 2]> = Vec::new();
        for range in ranges {
            if let Some(last) = merged.last_mut().filter(|last| range[0] <= last[1]) {
                last[1] = last[1].max(range[1]);
            } else {
                merged.push(range);
            }
        }
        Self(merged)
    }

    pub fn contains(&self, time_ms: f64) -> bool {
        let index = self.0.partition_point(|range| range[0] <= time_ms);
        index > 0 && time_ms <= self.0[index - 1][1]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_preserve_inclusive_tail_and_random_access() {
        let blocks: Vec<ZoomBlock> = serde_json::from_value(serde_json::json!([
            {"id":"later","start_time_ms":500,"end_time_ms":600,"zoom_level":2,"center_x":0.5,"center_y":0.5,"instant_animation":true},
            {"id":"first","start_time_ms":100,"end_time_ms":200,"zoom_level":2,"center_x":0.5,"center_y":0.5,"instant_animation":true},
            {"id":"overlap","start_time_ms":200,"end_time_ms":300,"zoom_level":2,"center_x":0.5,"center_y":0.5,"instant_animation":true},
            {"id":"disabled","start_time_ms":400,"end_time_ms":1000,"zoom_level":2,"center_x":0.5,"center_y":0.5,"instant_animation":true,"is_disabled":true},
            {"id":"smooth","start_time_ms":0,"end_time_ms":1000,"zoom_level":2,"center_x":0.5,"center_y":0.5}
        ])).unwrap();
        let windows = InstantWindows::new(&blocks);
        for time in [650.001,100.0,350.0,99.999,500.0,350.001,650.0,0.0,250.0] {
            let expected = blocks.iter().any(|block| block.instant_animation && !block.is_disabled
                && time >= block.start_time_ms && time <= block.end_time_ms + 50.0);
            assert_eq!(windows.contains(time), expected, "time={time}");
        }
        assert!(!InstantWindows::new(&[]).contains(0.0));
    }
}
