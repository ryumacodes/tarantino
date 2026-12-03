#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_menu;
#[cfg(target_os = "macos")]
mod capture_hotkeys;
mod audio;
mod auto_zoom;
mod camera;
mod capture;
mod commands;
mod cursor_renderer;
mod encoder;
mod event_capture;
mod ffmpeg;
mod ffmpeg_manager;
mod input;
#[cfg(target_os = "linux")]
mod linux_runtime;
mod muxer;
mod permissions;
mod post_processing;
mod recording;
mod recording_commands;
mod sidecar;
mod state;
mod video_processing;
mod transcription;
mod zoom_preview;

use anyhow::Result;
use state::UnifiedAppState;
use std::sync::Arc;
use tauri::{Manager, tray::TrayIconBuilder};

// Re-export CaptureMode from commands::capture for external use
pub use commands::capture::CaptureMode;

#[cfg(target_os = "linux")]
fn configure_linux_desktop_runtime() {
    if !commands::video::linux_native_preview_required() {
        return;
    }

    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
}

//=============================================================================
// System Tray Setup
//=============================================================================

fn setup_tray(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let menu = commands::create_idle_tray_menu(app)?;
    let app_handle = app.clone();

    println!("Setting up system tray with event handlers...");
    let _tray = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Tarantino - Ready to Record")
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| {
            println!("Tray menu event: {:?}", event.id);
            match event.id.as_ref() {
                "new_recording" | "record_display" | "record_window" | "capture_settings" | "capture_shortcuts" => {
                    if let Err(error) = commands::tray::dispatch_capture_action(app, event.id.as_ref()) {
                        eprintln!("Capture menu action failed: {error}");
                    }
                }
                "open_projects" => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = commands::projects::open_project_library(app).await {
                            eprintln!("Could not open projects: {error}");
                        }
                    });
                }
                "stop_recording" => {
                    println!("=== STOP RECORDING CLICKED ===");
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = app_clone.state::<Arc<UnifiedAppState>>();
                        match commands::record_stop_instant(app_clone.clone(), state).await {
                            Ok(temp_path) => println!("Instant stop signaled: {}", temp_path),
                            Err(e) => {
                                println!("Instant stop failed: {}", e);
                                let _ = commands::reset_tray_to_idle(app_clone).await;
                            }
                        }
                    });
                }
                "restart_recording" => {
                    println!("=== RESTART RECORDING CLICKED ===");
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = app_clone.state::<Arc<UnifiedAppState>>();
                        if let Err(e) =
                            recording_commands::record_restart_new(app_clone.clone(), state).await
                        {
                            println!("Restart recording failed: {}", e);
                        }
                    });
                }
                "quit" => {
                    println!("Quit clicked from tray");
                    let handle = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        // Yield so the menu event handler finishes before tearing down the app
                        tokio::task::yield_now().await;
                        let state = handle.state::<Arc<UnifiedAppState>>();
                        commands::lifecycle::release_recording_surfaces(
                            &handle,
                            Some(state.inner()),
                            "tray quit",
                        );
                        let _ = state.shutdown().await;
                        handle.exit(0);
                    });
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|_tray, event| {
            println!("Tray icon event: {:?}", event);
        })
        .build(app)?;

    println!("System tray setup completed successfully");
    Ok(())
}

//=============================================================================
// Main Entry Point
//=============================================================================

#[cfg(target_os = "linux")]
fn main() {
    linux_runtime::configure();
    if std::env::args().any(|arg| arg == "--linux-runtime-check") {
        if let Err(error) = linux_runtime::check() {
            eprintln!("Linux packaged runtime check failed: {error:#}");
            std::process::exit(1);
        }
        return;
    }
    configure_linux_desktop_runtime();

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to create async runtime")
        .block_on(run());
}

#[cfg(not(target_os = "linux"))]
#[tokio::main]
async fn main() {
    run().await;
}

async fn run() {
    tracing_subscriber::fmt::init();

    let app_state = Arc::new(UnifiedAppState::new().expect("Failed to create app state"));
    if let Err(e) = app_state.initialize().await {
        eprintln!("Failed to initialize app state: {}", e);
        std::process::exit(1);
    }

    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.on_page_load(|webview, load| {
        if load.event() == tauri::webview::PageLoadEvent::Started && webview.label() == "editor" {
            video_processing::preview_movie::release_document_previews(&mut webview.resources_table());
        }
    });
    builder
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                commands::export_jobs::cancel_for_window(window.label());
                commands::cursor_preview_jobs::cancel_for_window(window.label());
            }
        })
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            // Capture configuration (from commands module)
            commands::capture::capture_set_mode,
            commands::capture::capture_prepare_window,
            commands::capture::capture_select_display,
            commands::capture::capture_select_window,
            commands::capture::capture_select_area,
            commands::capture::capture_select_device,
            // Input configuration (from commands module)
            commands::input::input_set_camera,
            commands::input::input_set_mic,
            commands::input::input_set_system_audio,
            commands::input::webcam_set_transform,
            commands::input::webcam_set_autododge,
            commands::input::save_webcam_recording,
            commands::input::webcam_log,
            // Recording control (from commands module)
            commands::recording_control::record_start,
            commands::recording_control::record_pause,
            commands::recording_control::record_resume,
            commands::recording_control::record_stop,
            commands::recording_control::record_stop_instant,
            commands::recording_control::hud_stop,
            // Legacy recording commands
            recording_commands::record_start_new,
            recording_commands::record_pause_new,
            recording_commands::record_resume_new,
            recording_commands::record_stop_instant_new,
            recording_commands::record_restart_new,
            recording_commands::get_recording_status,
            recording_commands::get_recording_capabilities,
            recording_commands::update_recording_duration,
            // Permission management
            permissions::check_permissions,
            permissions::request_accessibility_permission,
            permissions::open_accessibility_preferences,
            permissions::request_screen_recording_permission,
            permissions::open_screen_recording_preferences,
            permissions::open_camera_preferences,
            permissions::diagnose_screen_capture,
            permissions::validate_recording_permissions,
            permissions::request_all_recording_permissions,
            // Preview zoom indicators
            zoom_preview::get_preview_zoom_indicators,
            zoom_preview::has_mouse_data_for_preview,
            // Device enumeration (from commands module)
            commands::device::get_displays,
            commands::device::get_displays_with_thumbnails,
            commands::device::get_selected_display,
            commands::device::get_display_bounds,
            commands::device::get_windows,
            commands::device::refresh_windows,
            commands::device::get_devices,
            commands::device::get_screen_devices,
            commands::device::get_audio_devices,
            // Display preview
            commands::display_preview::show_display_preview,
            commands::display_preview::hide_display_preview,
            // HUD
            commands::hud::hide_recording_hud,
            commands::hud::hud_move,
            commands::hud::hud_query_capture_region,
            // Mouse tracking
            commands::mouse::start_mouse_tracking,
            commands::mouse::stop_mouse_tracking,
            commands::mouse::get_mouse_events,
            commands::mouse::get_mouse_tracking_stats,
            // Video processing
            commands::video::get_video_info,
            commands::video::get_video_output_directory,
            commands::video::get_video_metadata,
            video_processing::presentation::get_video_preview_presentation,
            video_processing::presentation::get_video_picture_boundaries,
            commands::video::packet_window::get_video_packet_window,
            commands::video::audio_page::get_edited_audio_page,
            commands::video::extract_video_thumbnails,
            commands::video::thumbnail_samples::extract_timeline_thumbnail_samples,
            commands::video::paused_frame::extract_paused_video_frame,
            commands::video::extract_video_preview_frames,
            commands::video::linux_native_preview_required,
            commands::video::export_video,
            commands::export_jobs::cancel_export,
            commands::video::extract_audio_waveform,
            commands::video::waveform::extract_audio_waveform_details,
            commands::video::silence::detect_audio_silence,
            commands::video::read_sidecar_file,
            commands::video::compute_cursor_trajectory,
            commands::cursor_preview_jobs::begin_cursor_preview,
            commands::cursor_preview_jobs::cancel_cursor_preview,
            commands::video::cursor_images::load_cursor_images,
            commands::motion::compute_zoom_trajectory,
            commands::motion::read_zoom_preview,
            commands::loupe::compute_loupe_trajectory,
            commands::camera_opacity::compute_camera_opacity,
            commands::projects::save_project,
            commands::projects::portable::export_project_package,
            commands::projects::picker::choose_project_package,
            commands::projects::copy_job::cancel_project_package,
            commands::projects::portable::import_project_package,
            commands::presets::load_style_presets,
            commands::presets::save_style_presets,
            commands::presets::export_style_preset,
            commands::audio_assets::import_background_audio,
            commands::transcription::speech_status,
            commands::transcription::speech_sources,
            commands::transcription::install_speech_model,
            commands::transcription::generate_transcript,
            commands::transcription::cancel_transcription,
            commands::audio_assets::import_background_audio_path,
            commands::projects::load_project,
            commands::projects::relink::relink_project_recording,
            commands::projects::list_saved_projects,
            commands::projects::recordings::list_unsaved_recordings,
            // Auto-zoom
            commands::zoom::load_auto_zoom_data,
            commands::zoom::save_auto_zoom_data,
            commands::zoom_rebuild::regenerate_auto_zoom_data,
            // Misc
            commands::misc::log_to_terminal,
            commands::misc::reset_tray_to_idle,
            commands::misc::show_capture_bar,
            commands::misc::exit,
        ])
        .setup(|app| {
            app_menu::install(app.handle())?;
            #[cfg(target_os = "macos")]
            if let Ok(directory) = app.path().app_cache_dir() {
                cursor_renderer::hover::analysis::set_cache_directory(directory);
            }
            #[cfg(target_os = "macos")]
            input::install_cursor_images(app.handle(), app.state::<Arc<UnifiedAppState>>().get_mouse_tracker());
            #[cfg(target_os = "macos")]
            capture_hotkeys::install(app.handle());
            #[cfg(target_os = "macos")]
            input::install_focus_observer(app.handle());
            if let Err(e) = setup_tray(app.handle()) {
                eprintln!("Failed to setup system tray: {}", e);
            }

            #[cfg(target_os = "linux")]
            if let Some(bar) = app.get_webview_window("capture-bar") {
                // WebKitGTK otherwise imposes a 200px minimum on the 60px bar.
                let _ = bar.with_webview(|webview| {
                    use gtk::prelude::WidgetExt;
                    webview.inner().set_size_request(1, 1);
                });
                let _ = bar.set_size(tauri::LogicalSize::new(710.0, 60.0));
            }

            if let Err(error) = commands::misc::bring_capture_bar_to_front(app.handle()) {
                eprintln!("Failed to show capture bar in front: {error}");
            }

            #[cfg(debug_assertions)]
            if std::env::var("TARANTINO_OPEN_DEVTOOLS").ok().as_deref() == Some("1") {
                if let Some(window) = app.get_webview_window("capture-bar") {
                    window.open_devtools();
                }
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
