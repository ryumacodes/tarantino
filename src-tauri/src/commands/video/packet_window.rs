/// Binary IPC layout: little-endian u32 header length, UTF-8 JSON edit groups,
/// then compressed sample data. Packet offsets are relative to that data.
#[tauri::command]
pub async fn get_video_packet_window(
    file_path: String,
    from_ms: f64,
    to_ms: f64,
) -> Result<tauri::ipc::Response, String> {
    if !from_ms.is_finite() || !to_ms.is_finite() || from_ms < 0.0 || to_ms <= from_ms {
        return Err("Invalid video packet interval".into());
    }
    #[cfg(target_os = "macos")]
    {
        static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let permit = READERS.acquire().await.map_err(|e| e.to_string())?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            read(&file_path, from_ms, to_ms).map(tauri::ipc::Response::new)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = file_path;
        Err("Native video packets are unavailable on this platform".into())
    }
}

#[cfg(target_os = "macos")]
fn read(file_path: &str, from_ms: f64, to_ms: f64) -> Result<Vec<u8>, String> {
    use std::ffi::{c_char, c_void, CStr, CString};
    unsafe extern "C" {
        fn tarantino_video_packets(
            path: *const c_char,
            from_ms: f64,
            to_ms: f64,
            context: *mut c_void,
            receive: extern "C" fn(*mut c_void, *const u8, usize, *const u8, usize),
        ) -> *const c_char;
    }
    extern "C" fn receive(
        context: *mut c_void,
        header: *const u8,
        len: usize,
        data: *const u8,
        size: usize,
    ) {
        // The native reader owns both buffers until this synchronous callback returns.
        let result = unsafe { &mut *context.cast::<Vec<u8>>() };
        result.reserve(4 + len + size);
        result.extend_from_slice(&(len as u32).to_le_bytes());
        result.extend_from_slice(unsafe { std::slice::from_raw_parts(header, len) });
        if size != 0 {
            result.extend_from_slice(unsafe { std::slice::from_raw_parts(data, size) });
        }
    }
    let path = CString::new(file_path).map_err(|e| e.to_string())?;
    let mut data = Vec::new();
    let error = unsafe {
        tarantino_video_packets(
            path.as_ptr(),
            from_ms,
            to_ms,
            (&mut data as *mut Vec<u8>).cast(),
            receive,
        )
    };
    if error.is_null() {
        Ok(data)
    } else {
        // Errors are static C strings.
        Err(unsafe { CStr::from_ptr(error) }
            .to_string_lossy()
            .into_owned())
    }
}
