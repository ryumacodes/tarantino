//! Dimensions of the frame FFmpeg supplies to filters after input autorotation.
use serde_json::Value;

pub(crate) const PROBE_ENTRIES: &str =
    "stream=width,height:stream_side_data=side_data_type,displaymatrix,rotation";

fn rotation_degrees(side_data: &Value) -> Option<f64> {
    // ffprobe truncates its rotation field to whole degrees. Read the matrix
    // so that a nearly upright or nearly quarter-turned frame rounds correctly.
    let matrix = side_data.get("displaymatrix")?.as_str()?;
    let mut rows = matrix.lines().filter_map(|line| line.split_once(':'));
    let mut row = || {
        let (_, values) = rows.next()?;
        let mut values = values.split_whitespace();
        Some((
            values.next()?.parse::<f64>().ok()?,
            values.next()?.parse::<f64>().ok()?,
        ))
    };
    let (a, b) = row()?;
    let (c, d) = row()?;
    let (sx, sy) = (a.hypot(c), b.hypot(d));
    if sx == 0.0 || sy == 0.0 {
        return None;
    }
    Some((b / sy).atan2(a / sx).to_degrees())
}

pub(crate) fn dimensions(stream: &Value, width: u32, height: u32) -> (u32, u32) {
    let rotation = stream["side_data_list"]
        .as_array()
        .and_then(|entries| {
            entries
                .iter()
                .find(|entry| entry["side_data_type"] == "Display Matrix")
        })
        .and_then(|entry| rotation_degrees(entry).or_else(|| entry["rotation"].as_f64()));
    if rotation.is_some_and(|angle| angle.round().abs() == 90.0) {
        (height, width)
    } else {
        (width, height)
    }
}

/// Read encoded and displayed sizes for consumers which also accept older project metadata.
pub(crate) fn probe(path: &std::path::Path) -> anyhow::Result<((u32, u32), (u32, u32))> {
    use anyhow::{Context, ensure};
    let output = std::process::Command::new(crate::ffmpeg::binary("ffprobe"))
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            PROBE_ENTRIES,
            "-of",
            "json",
        ])
        .arg(path)
        .output()?;
    ensure!(
        output.status.success(),
        "FFprobe failed to get video dimensions"
    );
    let data: Value = serde_json::from_slice(&output.stdout)?;
    let stream = &data["streams"][0];
    let w = stream["width"]
        .as_u64()
        .context("Invalid width")?
        .try_into()?;
    let h = stream["height"]
        .as_u64()
        .context("Invalid height")?
        .try_into()?;
    Ok(((w, h), dimensions(stream, w, h)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn uses_the_matrix_when_ffprobe_truncates_near_a_quarter_turn() {
        for (a, b, rotation, expected) in [
            (114, -65535, 89, (200, 320)),
            (-1029, -65527, 90, (320, 200)),
        ] {
            let matrix = format!(
                "00000000: {a} {b} 0\n00000001: {} {a} 0\n00000002: 0 0 1073741824",
                -b
            );
            let stream = json!({"side_data_list":[{"side_data_type":"Display Matrix","displaymatrix":matrix,"rotation":rotation}]});
            assert_eq!(dimensions(&stream, 320, 200), expected);
        }
    }
}
