#[cfg(target_os = "macos")]
mod build_speech;

fn main() {
    #[cfg(target_os = "macos")]
    build_speech::build();
    // Standard Tauri build
    tauri_build::build();

    // Platform-specific native capture backend compilation
    #[cfg(target_os = "macos")]
    build_macos_backend();

    #[cfg(target_os = "windows")]
    build_windows_backend();

    #[cfg(target_os = "linux")]
    {
        println!("cargo:rerun-if-changed=src/recording/linux_cursor.c");
        let pipewire = pkg_config::Config::new()
            .cargo_metadata(false)
            .probe("libpipewire-0.3")
            .expect("Linux cursor capture requires PipeWire development headers");
        let mut build = cc::Build::new();
        for path in pipewire.include_paths {
            build.include(path);
        }
        build
            .file("src/recording/linux_cursor.c")
            .compile("linux_cursor");
        // With GNU ld --as-needed, dependencies must follow the static archive
        // that references them. Emit PipeWire's link flags after linux_cursor.
        pkg_config::probe_library("libpipewire-0.3")
            .expect("Linux cursor capture requires PipeWire development headers");
    }
}

#[cfg(target_os = "macos")]
fn build_macos_backend() {
    println!("cargo:rerun-if-changed=src/capture/backends/macos/sck_wrapper.mm");
    println!("cargo:rerun-if-changed=src/capture/backends/macos/sck_capture_session.inc.mm");
    println!("cargo:rerun-if-changed=src/capture/backends/macos/audio_pcm.h");
    println!("cargo:rerun-if-changed=src/encoder/macos/vt_encoder.mm");
    println!("cargo:rerun-if-changed=src/encoder/macos/vt_encoder_session.inc.mm");
    println!("cargo:rerun-if-changed=src/capture/backends/macos/avcapture_wrapper.mm");
    println!("cargo:rerun-if-env-changed=TARANTINO_RAW_DEV");

    if std::env::var("TARANTINO_RAW_DEV").ok().as_deref() == Some("1") {
        println!("cargo:warning=Tarantino raw dev: using terminal-attributed privacy permissions.");
    }

    // Compile ScreenCaptureKit wrapper
    cc::Build::new()
        .file("src/capture/backends/macos/sck_wrapper.mm")
        .flag("-std=c++17")
        .flag("-ObjC++")
        .flag("-fobjc-arc") // Enable ARC
        .flag("-fobjc-weak") // Allow weak refs where SDK needs it
        .flag("-mmacosx-version-min=12.3") // Match ScreenCaptureKit minimum
        .cpp(true)
        .compile("sck_wrapper");

    // Compile VideoToolbox encoder wrapper
    cc::Build::new()
        .file("src/encoder/macos/vt_encoder.mm")
        .flag("-std=c++17")
        .flag("-ObjC++")
        .flag("-fobjc-arc") // Enable ARC
        .flag("-mmacosx-version-min=10.15") // VideoToolbox is available earlier
        .cpp(true)
        .compile("vt_encoder");

    // Compile AVFoundation webcam capture wrapper
    cc::Build::new()
        .file("src/capture/backends/macos/avcapture_wrapper.mm")
        .flag("-std=c++17")
        .flag("-ObjC++")
        .flag("-fobjc-arc")
        .flag("-mmacosx-version-min=10.15")
        .cpp(true)
        .compile("avcapture_wrapper");

    println!("cargo:rerun-if-changed=src/cursor_renderer/hover/reader.mm");
    cc::Build::new()
        .file("src/cursor_renderer/hover/reader.mm")
        .flag("-std=c++17")
        .flag("-ObjC++")
        .flag("-fobjc-arc")
        .flag("-mmacosx-version-min=12.3")
        .cpp(true)
        .compile("hover_reader");

    // Link macOS frameworks
    println!("cargo:rerun-if-changed=src/commands/video/native_frame.mm");
    println!("cargo:rerun-if-changed=src/commands/video/packet_window.mm");
    cc::Build::new()
        .file("src/commands/video/native_frame.mm")
        .file("src/commands/video/packet_window.mm")
        .flag("-std=c++17")
        .flag("-ObjC++")
        .flag("-fobjc-arc")
        .flag("-mmacosx-version-min=12.3")
        .cpp(true)
        .compile("video_frame");

    println!("cargo:rustc-link-lib=framework=AVFoundation");
    println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
    println!("cargo:rustc-link-lib=framework=VideoToolbox");
    println!("cargo:rustc-link-lib=framework=CoreMedia");
    println!("cargo:rustc-link-lib=framework=CoreMediaIO");
    println!("cargo:rustc-link-lib=framework=CoreVideo");
    println!("cargo:rustc-link-lib=framework=CoreGraphics");
    println!("cargo:rustc-link-lib=framework=ImageIO");
    println!("cargo:rustc-link-lib=framework=CoreFoundation");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=AppKit");

    // Set minimum deployment target for ScreenCaptureKit
    println!("cargo:rustc-env=MACOSX_DEPLOYMENT_TARGET=12.3");
}

#[cfg(target_os = "windows")]
fn build_windows_backend() {
    // Windows DXGI backend - native Rust implementation
    // No C++ compilation needed, just ensure Windows SDK is available
    println!("cargo:rustc-link-lib=d3d11");
    println!("cargo:rustc-link-lib=dxgi");
    println!("cargo:rustc-link-lib=mfplat");
    println!("cargo:rustc-link-lib=mfreadwrite");
}
