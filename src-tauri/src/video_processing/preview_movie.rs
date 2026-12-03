//! Supply the native decoder's default SDR matrix to WebKit without changing source samples.
use std::{
    ffi::CString,
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::unix::{ffi::OsStrExt, io::AsRawFd},
    path::{Path, PathBuf},
    process::Command,
};

pub struct PreviewMovie {
    _directory: tempfile::TempDir,
    pub path: PathBuf,
}
// Register the document's ownership before starting the background clone. Navigation
// may release it while ffprobe runs; the worker then drops its last reference on return.
#[derive(Default)]
pub(super) struct PreviewLease(std::sync::OnceLock<PreviewMovie>);
impl tauri::Resource for PreviewLease {}

impl PreviewLease {
    pub(super) fn attach(&self, movie: PreviewMovie) -> Option<String> {
        let path = movie.path.to_str()?.to_owned();
        self.0.set(movie).ok()?;
        Some(path)
    }
}

pub(crate) fn release_document_previews(table: &mut tauri::ResourceTable) {
    let leases: Vec<_> = table
        .names()
        .filter(|(_, name)| name == std::any::type_name::<PreviewLease>())
        .map(|(id, _)| id)
        .collect();
    for id in leases {
        let _ = table.close(id);
    }
}

const MATRIX_TAG: &[u8] = b"\0\0\0\x13colrnclx\0\x02\0\x02\0\x06\0";

fn untagged_avc(path: &Path) -> Option<()> {
    let output = Command::new(crate::ffmpeg::binary("ffprobe"))
        .args([
            "-v",
            "error",
            "-select_streams",
            "v",
            "-show_entries",
            "stream=codec_name,pix_fmt,color_space,color_transfer,color_primaries,color_range",
            "-of",
            "json",
        ])
        .arg(path)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let info: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let [stream] = info["streams"].as_array()?.as_slice() else {
        return None;
    };
    (stream["codec_name"] == "h264"
        && stream["pix_fmt"] == "yuv420p"
        && ["color_space", "color_transfer", "color_primaries"]
            .iter()
            .all(|key| stream[*key].is_null())
        && (stream["color_range"].is_null() || stream["color_range"] == "tv"))
        .then_some(())
}

fn atom(data: &[u8], pos: usize, end: usize) -> Option<(usize, &[u8])> {
    let size = u32::from_be_bytes(data.get(pos..pos + 4)?.try_into().ok()?) as usize;
    (size >= 8 && size <= end.checked_sub(pos)?).then_some((size, data.get(pos + 4..pos + 8)?))
}

fn extend_sample_entry(
    data: &mut Vec<u8>,
    start: usize,
    end: usize,
    path: &[&[u8; 4]],
) -> Option<bool> {
    let mut pos = start;
    while pos < end {
        let (size, kind) = atom(data, pos, end)?;
        let next = pos + size;
        if kind == path[0] {
            let header = match kind {
                b"stsd" => 16,
                b"avc1" => 86,
                _ => 8,
            };
            if size < header {
                return None;
            }
            if kind == b"stsd" && data.get(pos + 12..pos + 16)? != 1u32.to_be_bytes() {
                return None;
            }
            let modified = if path.len() == 1 {
                // Preserve explicit container metadata, including ICC profiles.
                let mut field = pos + header;
                while field < next {
                    let (width, kind) = atom(data, field, next)?;
                    if kind == b"colr" {
                        return None;
                    }
                    field += width;
                }
                data.splice(next..next, MATRIX_TAG.iter().copied());
                true
            } else {
                extend_sample_entry(data, pos + header, next, &path[1..])?
            };
            if modified {
                data[pos..pos + 4]
                    .copy_from_slice(&u32::try_from(size + MATRIX_TAG.len()).ok()?.to_be_bytes());
                return Some(true);
            }
        }
        pos = next;
    }
    Some(false)
}

fn patch_header(file: &mut File) -> Option<()> {
    let len = file.metadata().ok()?.len();
    let mut pos = 0;
    let mut movie = None;
    while pos < len {
        file.seek(SeekFrom::Start(pos)).ok()?;
        let mut atom = [0; 8];
        file.read_exact(&mut atom).ok()?;
        let size = u32::from_be_bytes(atom[..4].try_into().ok()?) as u64;
        if size < 8 || size > len - pos {
            return None;
        }
        match &atom[4..] {
            b"moof" => return None,
            b"moov" if movie.is_none() && size <= 64 * 1024 * 1024 => movie = Some((pos, size)),
            b"moov" => return None,
            _ => {}
        }
        pos += size;
    }
    let (offset, size) = movie?;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut data = vec![0; size as usize];
    file.read_exact(&mut data).ok()?;
    let modified = extend_sample_entry(
        &mut data,
        0,
        size as usize,
        &[
            b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stsd", b"avc1",
        ],
    )?;
    if !modified {
        return None;
    }
    if offset + size != len {
        // Append the new index so media chunk offsets still address the original bytes.
        file.seek(SeekFrom::Start(offset + 4)).ok()?;
        file.write_all(b"free").ok()?;
        file.seek(SeekFrom::End(0)).ok()?;
    } else {
        file.seek(SeekFrom::Start(offset)).ok()?;
    }
    file.write_all(&data).ok()
}

pub fn prepare(source: &Path) -> Option<PreviewMovie> {
    if !source.extension()?.eq_ignore_ascii_case("mp4") {
        return None;
    }
    let source = File::open(source).ok()?;
    if !source.metadata().ok()?.is_file() {
        return None;
    }
    let directory = tempfile::Builder::new()
        .prefix("tarantino-preview-")
        .tempdir()
        .ok()?;
    let path = directory.path().join("preview.mp4");
    let destination = CString::new(path.as_os_str().as_bytes()).ok()?;
    unsafe extern "C" {
        fn fclonefileat(src: i32, dir: i32, dst: *const std::ffi::c_char, flags: u32) -> i32;
    }
    // Absolute destination in a fresh private directory. Unsupported volumes use ordinary playback.
    if unsafe { fclonefileat(source.as_raw_fd(), -2, destination.as_ptr(), 0) } != 0 {
        return None;
    }
    untagged_avc(&path)?;
    let mut file = OpenOptions::new().read(true).write(true).open(&path).ok()?;
    patch_header(&mut file)?;
    Some(PreviewMovie {
        _directory: directory,
        path,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_releases_only_movie_leases_even_when_preparation_finishes_later() {
        use std::sync::Arc;
        struct OtherResource;
        impl tauri::Resource for OtherResource {}

        let mut table = tauri::ResourceTable::default();
        let other = table.add(OtherResource);
        let worker = Arc::new(PreviewLease::default());
        let id = table.add_arc(worker.clone());
        release_document_previews(&mut table);
        assert!(!table.has(id));
        assert!(table.has(other));

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().to_owned();
        worker
            .attach(PreviewMovie {
                path: path.join("preview.mp4"),
                _directory: directory,
            })
            .unwrap();
        drop(worker);
        assert!(!path.exists());
    }

    fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut bytes = ((8 + payload.len()) as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(payload);
        bytes
    }

    #[test]
    fn only_extends_an_untagged_single_description() {
        for (count, field, eligible) in [
            (1u32, boxed(b"avcC", &[1, 2, 3]), true),
            (2, boxed(b"avcC", &[1, 2, 3]), false),
            (1, boxed(b"colr", b"prof"), false),
            (1, vec![0, 0, 0, 64, b'p', b'a', b's', b'p'], false),
        ] {
            let mut entry = vec![0; 78];
            entry.extend(field);
            let mut entries = vec![0; 4];
            entries.extend(count.to_be_bytes());
            entries.extend(boxed(b"avc1", &entry));
            let mut data = boxed(b"stsd", &entries);
            let original = data.clone();
            let len = data.len();
            let result = extend_sample_entry(&mut data, 0, len, &[b"stsd", b"avc1"]);
            if eligible {
                assert_eq!(result, Some(true));
                assert_eq!(&data[len..], MATRIX_TAG);
                assert_eq!(
                    u32::from_be_bytes(data[..4].try_into().unwrap()) as usize,
                    data.len()
                );
            } else {
                assert_ne!(result, Some(true));
                assert_eq!(data, original);
            }
        }
    }
}
