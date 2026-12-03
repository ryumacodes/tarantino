use std::path::Path;

pub(super) struct MoviePresentation {
    pub start_ms: f64,
    pub duration_ms: f64,
    pub video_end_ms: f64,
    pub axis_reflection: bool,
}

#[cfg(target_os = "macos")]
pub(super) fn movie_presentation(path: &Path) -> Option<MoviePresentation> {
    use std::{ffi::{CString, c_char}, os::unix::ffi::OsStrExt};

    unsafe extern "C" {
        fn tarantino_movie_presentation(path: *const c_char, start_ms: *mut f64, duration_ms: *mut f64, video_end_ms: *mut f64, axis_reflection: *mut bool) -> bool;
    }
    let extension = path.extension()?.to_str()?;
    if !["mov", "mp4", "m4v"].iter().any(|ext| extension.eq_ignore_ascii_case(ext)) {
        return None;
    }
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut edit = MoviePresentation { start_ms: 0.0, duration_ms: 0.0, video_end_ms: 0.0, axis_reflection: false };
    // The native call reads the local asset synchronously and retains no pointers.
    unsafe { tarantino_movie_presentation(path.as_ptr(), &mut edit.start_ms, &mut edit.duration_ms, &mut edit.video_end_ms, &mut edit.axis_reflection) }
        .then_some(edit)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn movie_presentation(_: &Path) -> Option<MoviePresentation> {
    None
}

pub(super) fn leading_edit(path: &Path) -> Option<MoviePresentation> {
    movie_presentation(path).filter(|edit| edit.start_ms > 0.0)
}

#[tauri::command]
pub async fn get_video_preview_presentation(window: tauri::WebviewWindow, file_path: String) -> Result<(f64, bool, Option<(u32, String)>), String> {
    #[cfg(target_os = "macos")]
    use tauri::Manager;
    #[cfg(target_os = "macos")]
    let lease = std::sync::Arc::new(super::preview_movie::PreviewLease::default());
    #[cfg(target_os = "macos")]
    let id = window.resources_table().add_arc(lease.clone());
    #[cfg(target_os = "macos")]
    let scope = window.asset_protocol_scope();
    #[cfg(not(target_os = "macos"))]
    let _ = window;
    let result = tokio::task::spawn_blocking(move || {
        let path = Path::new(&file_path);
        let (start,reflection) = movie_presentation(path)
            .map_or((0.0,false), |edit| (edit.start_ms.max(0.0),edit.axis_reflection));
        #[cfg(target_os = "macos")]
        let preview = path.canonicalize().ok()
            .filter(|source| scope.is_allowed(source))
            .and_then(|source| super::preview_movie::prepare(&source))
            .and_then(|movie| lease.attach(movie))
            .map(|name| (id,name));
        #[cfg(not(target_os = "macos"))]
        let preview = None;
        (start,reflection,preview)
    }).await.map_err(|error| error.to_string());
    #[cfg(target_os = "macos")]
    if !matches!(&result, Ok((_,_,Some(_)))) {
        let _ = window.resources_table().close(id);
    }
    result
}

#[tauri::command]
pub async fn get_video_picture_boundaries(file_path: String, from_ms: f64) -> Result<Vec<f64>, String> {
    if !from_ms.is_finite() || from_ms < 0.0 { return Err("Invalid picture time".into()); }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{CString, c_char, c_void};
        unsafe extern "C" {
            fn tarantino_picture_boundaries(path: *const c_char, from_ms: f64, to_ms: f64,
                context: *mut c_void, append: extern "C" fn(*mut c_void, f64));
        }
        extern "C" fn append(context: *mut c_void, time: f64) {
            // The synchronous native walk retains no pointers.
            let boundaries = unsafe { &mut *context.cast::<Vec<f64>>() };
            if boundaries.last().is_none_or(|last| time > *last) { boundaries.push(time); }
        }
        let path = CString::new(file_path).map_err(|error| error.to_string())?;
        tokio::task::spawn_blocking(move || {
            let mut boundaries = Vec::new();
            unsafe { tarantino_picture_boundaries(path.as_ptr(), from_ms, from_ms + 60_000.0,
                (&mut boundaries as *mut Vec<f64>).cast(), append); }
            boundaries
        }).await.map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = file_path; Ok(Vec::new()) }
}

pub(super) struct MovieEdit {
    pub start: f64,
    pub end: f64,
    pub source: Option<f64>,
    pub rate: f64,
}

#[cfg(target_os = "macos")]
pub(super) fn rate_edits(path: &Path) -> Vec<MovieEdit> {
    use std::{ffi::{CString, c_char, c_void}, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn tarantino_video_rate_edits(path: *const c_char, context: *mut c_void,
            append: extern "C" fn(*mut c_void, f64, f64, f64, f64));
    }
    extern "C" fn append(context: *mut c_void, start: f64, end: f64, source: f64, rate: f64) {
        // The synchronous call below owns the vector throughout this callback.
        unsafe { &mut *context.cast::<Vec<MovieEdit>>() }.push(MovieEdit {
            start, end, source: (source >= 0.0).then_some(source), rate,
        });
    }
    let mut edits = Vec::new();
    if path.extension().and_then(|s| s.to_str()).is_some_and(|ext|
        ["mov", "mp4", "m4v"].iter().any(|s| ext.eq_ignore_ascii_case(s))) {
        if let Ok(path) = CString::new(path.as_os_str().as_bytes()) {
            unsafe { tarantino_video_rate_edits(path.as_ptr(), (&mut edits as *mut Vec<MovieEdit>).cast(), append); }
        }
    }
    edits
}

#[cfg(not(target_os = "macos"))]
pub(super) fn rate_edits(_: &Path) -> Vec<MovieEdit> { Vec::new() }

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    fn sparse_movie_with_longer_audio() -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("picture-times-{}.mp4", uuid::Uuid::new_v4()));
        let status = std::process::Command::new(crate::ffmpeg::binary("ffmpeg")).args([
            "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=1:d=93",
            "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=98",
            "-vf", "select='eq(n,0)+eq(n,2)+eq(n,30)+eq(n,35)+eq(n,90)+eq(n,92)'",
            "-fps_mode", "passthrough", "-c:v", "libx264", "-bf", "0",
        ]).arg(&path).status().unwrap();
        assert!(status.success());
        path
    }

    #[tokio::test]
    async fn picture_index_preserves_sparse_samples_and_page_boundaries() {
        let path = sparse_movie_with_longer_audio();
        let name = path.to_str().unwrap();
        let first = get_video_picture_boundaries(name.into(), 0.0).await;
        let next = get_video_picture_boundaries(name.into(), 30_000.0).await;
        let last = get_video_picture_boundaries(name.into(), 90_000.0).await;
        std::fs::remove_file(path).unwrap();
        assert_eq!(first.unwrap(), [0.0, 2000.0, 30_000.0, 35_000.0, 90_000.0]);
        assert_eq!(next.unwrap(), [30_000.0, 35_000.0, 90_000.0, 92_000.0]);
        assert_eq!(last.unwrap(), [90_000.0, 92_000.0, 98_000.0]);
    }

    #[test]
    #[ignore = "requires host video decoder access"]
    fn parked_picture_matches_final_frame_during_audio_tail() {
        let path = sparse_movie_with_longer_audio();
        let name = path.to_str().unwrap();
        let last = super::super::native_frame::extract(name, 92_500.0, 64, true);
        let tail = super::super::native_frame::extract(name, 97_999.0, 64, true);
        std::fs::remove_file(path).unwrap();
        assert_eq!(last.unwrap(), tail.unwrap());
    }
}
