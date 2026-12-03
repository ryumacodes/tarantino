// All footage reads for a destination pixel share its spectral sampling phase.
var<private> ripple_output_pixel: vec2<f32>;

// Offsets are measured in uncropped video texels. Press positions for a
// display recording have already been projected through the current camera.
fn ripple_offsets(uv: vec2<f32>, size: vec2<f32>) -> vec4<f32> {
    let clicks = array<vec3<f32>, 3>(
        vec3<f32>(u.ripple_progress, u.ripple_x, u.ripple_y),
        vec3<f32>(u.previous_click_ms * 0.001, u.previous_click_x, u.previous_click_y),
        vec3<f32>(u.oldest_click_ms * 0.001, u.oldest_click_x, u.oldest_click_y));
    let width = size.x / u.source_crop_width;
    var offsets = vec4<f32>(0.0);
    for (var i = 0; i < 3; i++) {
        let phase = clicks[i].x;
        if (phase <= 0.0 || phase > 1.0) { continue; }
        var center = clicks[i].yz;
        if (u.window_mode < 0.5 && u.zoom_scale > 1.001) {
            let span = 1.0 / u.zoom_scale;
            let origin = clamp(vec2<f32>(u.zoom_center_x, u.zoom_center_y) - span * 0.5,
                vec2<f32>(0), vec2<f32>(1.0 - span));
            center = origin + center * span;
        }
        let delta = (uv - center) * size;
        let distance = length(delta);
        let start_radius = width * u.ripple_size;
        let radius = start_radius + width * 0.2 * phase;
        let band = (distance - radius) / (0.05 * width);
        if (abs(band) > 3.0 || distance == 0.0) { continue; }
        let envelope = exp(-4.0 * band * band);
        let amplitude = exp(-3.0 * phase) * sin(9.4 * phase);
        var center_fade = 1.0;
        if (start_radius > 0.5) { center_fade = smoothstep(0.35 * start_radius, start_radius, distance); }
        let direction = delta / distance * width * center_fade;
        offsets += vec4<f32>(direction * (0.015 * amplitude * envelope),
            direction * (0.016 * abs(amplitude) * envelope * (1.0 - envelope)));
    }
    return offsets;
}

fn spectrum_integral(position: vec4<f32>) -> vec4<f32> {
    let x = clamp(position, vec4<f32>(-1), vec4<f32>(1));
    let x2 = x * x;
    return x * (1.0 + x2 * (x2 * 0.2 - 2.0 / 3.0));
}

fn spectrum_weight(low: f32, high: f32) -> vec3<f32> {
    let centers = vec4<f32>(0.85, -0.95, 0.05, -0.75);
    let widths = vec4<f32>(0.7, 0.35, 0.65, 0.65);
    let weight = widths * (spectrum_integral((high - centers) / widths)
        - spectrum_integral((low - centers) / widths));
    return vec3<f32>(weight.x + 0.3 * weight.y, weight.zw);
}

fn read_footage(uv: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>, gradient: bool) -> vec4<f32> {
    let view = source_view();
    let pos = view.xy + uv * view.zw;
    var base: vec4<f32>;
    if (gradient) {
        base = textureSampleGrad(source_tex, cursor_motion_sampler, pos, dx * view.zw, dy * view.zw);
    } else {
        base = textureSampleLevel(source_tex, bilinear_sampler, pos, source_sampling_lod());
    }
    var color = apply_source_detail(base, uv, dx, dy);
    // A displaced read can cross the footage boundary even when its output
    // pixel is inside the crop. Fade that tap before accumulating the ripple.
    if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
        let size = vec2<f32>(textureDimensions(source_tex)) * view.zw;
        let inset = min(uv, vec2<f32>(1.0) - uv) * size;
        let extent = select(window_shutter_now().zw, window_shutter_start().zw, window_temporal_active());
        let minor = detail_minor_lod(dx, dy, extent);
        let lod = detail_source_lod(minor, view.zw, vec2<f32>(textureDimensions(source_tex)), extent, vec2<f32>(1.0));
        color.a *= smoothstep(-1.5 * exp2(lod), 0.0, min(inset.x, inset.y));
    }
    return color;
}

fn read_with_clicks(uv: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>, gradient: bool) -> vec4<f32> {
    if (u.cursor_enabled < 0.5 || u.click_effect < 1.5 ||
        max(u.ripple_progress, max(u.previous_click_ms, u.oldest_click_ms)) <= 0.0) {
        return read_footage(uv, dx, dy, gradient);
    }
    let size = vec2<f32>(textureDimensions(source_tex)) * source_view().zw;
    let offsets = ripple_offsets(uv, size);
    let center = uv - offsets.xy / size;
    var separation = offsets.zw;
    if (any(center != uv)) {
        separation = ripple_offsets(center, size).zw;
    }
    let split = length(separation);
    if (split < 0.01) { return read_footage(center, dx, dy, gradient); }
    let count = i32(clamp(ceil(2.0 * split), 3.0, 32.0));
    let step = 2.0 / f32(count);
    let jitter = fract(52.9829189 * fract(0.06711056 * ripple_output_pixel.x + 0.00583715 * ripple_output_pixel.y));
    var linear = vec3<f32>(0);
    var weights = vec3<f32>(0);
    var alpha = 0.0;
    for (var i = 0; i < count; i++) {
        let high = 1.0 - f32(i) * step;
        let weight = spectrum_weight(high - step, high);
        let position = high - step * fract(jitter + f32(i) * 0.618033989);
        let sample = read_footage(center + position * separation / size, dx, dy, gradient);
        // Footage samples carry straight encoded RGB and independent coverage.
        linear += weight * sample.rgb * sample.rgb * sample.a;
        weights += weight;
        alpha += sample.a;
    }
    let coverage = alpha / f32(count);
    if (coverage <= 0.0) { return vec4<f32>(0); }
    return vec4<f32>(sqrt(max(linear / (weights * coverage), vec3<f32>(0))), coverage);
}
