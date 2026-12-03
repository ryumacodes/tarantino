use super::*;

fn full(size: [u32; 2], scale: f64) -> Option<Plan> {
    plan(size, size.map(f64::from), [0.0, 0.0, 1.0, 1.0], scale, [0.0; 2], None)
}

#[test]
fn projected_crop_maps_back_to_texture_pixels_with_independent_axes() {
    // Texture crop [50,20,100,40] is stretched to a 400x240 stage rectangle.
    let result = projected([200, 100], [0.25, 0.2, 0.5, 0.4],
        [30.0, 40.0, 400.0, 240.0], [110.0, 100.0, 160.0, 120.0]).unwrap();
    assert_eq!(result.region, [70, 30, 40, 20]);
    assert_eq!(result.output_window, [0.35, 0.3, 0.2, 0.2]);
    assert_eq!(result.scale, 4);
    assert_eq!(result.output_size, [160, 80]);
}

#[test]
fn projected_tiles_cover_inverse_samples_for_fractional_views() {
    let size = [257, 131];
    for view in [[0.0, 0.0, 1.0, 1.0], [0.123, 0.072, 0.713, 0.831]] {
        for rectangle in [[-100.3, -80.7, 700.5, 400.25], [31.0, 22.0, 300.0, 100.0]] {
            let visible = [50.25, 30.75, 180.5, 60.25];
            let tile = projected(size, view, rectangle, visible).unwrap();
            for axis in 0..2 {
                // Independent inverse of the compositor's source-UV transform.
                let pixel = |position: f64| (view[axis] +
                    (position - rectangle[axis]) / rectangle[axis + 2] * view[axis + 2])
                    * size[axis] as f64;
                let start = (pixel(visible[axis]) + 0.0001).floor().max(0.0);
                let end = (pixel(visible[axis] + visible[axis + 2]) - 0.0001)
                    .ceil().min(size[axis] as f64);
                assert_eq!(tile.region[axis], start as u32);
                assert_eq!(tile.region[axis + 2], (end - start) as u32);
            }
        }
    }
}

#[test]
fn shutter_tile_covers_pan_resize_and_offscreen_crossing() {
    let size = [257, 131];
    let view = [0.123, 0.072, 0.713, 0.831];
    let visible = [50.25, 30.75, 180.5, 60.25];
    for rectangles in [
        [[-100.3, -80.7, 700.5, 400.25], [31.0, 22.0, 300.0, 100.0]],
        [[-800.0, -400.0, 500.0, 250.0], [800.0, 400.0, 500.0, 250.0]],
    ] {
        let tile = projected_shutter(size, view, rectangles, visible).unwrap();
        for step in 0..=100 {
            let t = step as f64 / 100.0;
            for axis in 0..2 {
                for edge in [visible[axis], visible[axis] + visible[axis + 2]] {
                    let uv = |r: [f64; 4]| view[axis] +
                        (edge - r[axis]) / r[axis + 2] * view[axis + 2];
                    // Temporal sampling interpolates endpoint UVs, not inverse rectangles.
                    let position = (uv(rectangles[0]) * (1.0 - t) + uv(rectangles[1]) * t)
                        .clamp(0.0, 1.0) * size[axis] as f64;
                    assert!(position + 0.0001 >= tile.region[axis] as f64);
                    assert!(position - 0.0001 <= (tile.region[axis] + tile.region[axis + 2]) as f64);
                }
            }
        }
    }
}

#[test]
fn shutter_union_obeys_output_limits_after_combining_endpoints() {
    let size = [8000, 1];
    let view = [0.0, 0.0, 1.0, 1.0];
    let visible = [0.0, 0.0, 100.0, 2.0];
    let rectangles = [[0.0, 0.0, 16000.0, 2.0], [-15900.0, 0.0, 16000.0, 2.0]];
    for rectangle in rectangles { assert!(projected(size, view, rectangle, visible).is_some()); }
    assert!(projected_shutter(size, view, rectangles, visible).is_none());
}

#[test]
fn magnification_and_memory_limits_select_scale_or_bypass() {
    assert_eq!(full([100, 80], 2.4999).unwrap().scale, 2);
    assert_eq!(full([100, 80], 2.5).unwrap().scale, 4);
    assert_eq!(full([2048, 100], 4.0).unwrap().scale, 4);
    assert_eq!(full([2049, 100], 4.0).unwrap().scale, 2);
    assert_eq!(full([4096, 100], 4.0).unwrap().scale, 2);
    assert!(full([4097, 100], 4.0).is_none());
    assert_eq!(full([1500, 1000], 4.0).unwrap().scale, 4);
    assert_eq!(full([1501, 1000], 4.0).unwrap().scale, 2);
    assert!(full([3001, 2000], 4.0).is_none());
    assert!(full([u32::MAX; 2], 4.0).is_none());
}

#[test]
fn visible_crop_preserves_source_coordinates_and_pixel_boundary_tolerance() {
    let cropped = plan([100, 80], [200.0, 160.0], [0.25, 0.25, 0.5, 0.5],
        2.0, [0.0; 2], Some([120.00001, 100.0, 40.0, 40.0])).unwrap();
    assert_eq!(cropped.region, [10, 10, 20, 20]);
    assert_eq!(cropped.output_window, [0.3, 0.3125, 0.1, 0.125]);
    assert_eq!(cropped.output_size, [40, 40]);
    assert!(plan([100, 80], [100.0, 80.0], [0.0, 0.0, 1.0, 1.0],
        2.0, [0.0; 2], Some([200.0, 0.0, 40.0, 40.0])).is_none());
}

#[test]
#[ignore = "requires external enhancement region fixtures"]
fn matches_external_region_fixtures() {
    #[derive(serde::Deserialize)]
    struct Fixture {
        decoded: [u32; 2], logical: [f64; 2], window: [f64; 4],
        scale: f64, origin: [f64; 2], visible: Option<[f64; 4]>,
        region: Option<[u32; 4]>, output_size: Option<[u32; 2]>,
        output_window: Option<[f64; 4]>, output_scale: Option<u32>,
    }
    let path = std::env::var("TARANTINO_DETAIL_REGION_FIXTURES").unwrap();
    let cases: Vec<Fixture> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert!(!cases.is_empty());
    for (index, case) in cases.into_iter().enumerate() {
        let result = plan(case.decoded, case.logical, case.window, case.scale, case.origin, case.visible);
        assert_eq!(result.map(|v| v.region), case.region, "case {index}");
        assert_eq!(result.map(|v| v.scale), case.output_scale, "case {index}");
        assert_eq!(result.map(|v| v.output_size), case.output_size, "case {index}");
        if let Some(result) = result {
            for (a, b) in result.output_window.into_iter().zip(case.output_window.unwrap()) {
                assert!((a - b).abs() < 1e-12, "case {index}: {a} != {b}");
            }
        }
    }
}
