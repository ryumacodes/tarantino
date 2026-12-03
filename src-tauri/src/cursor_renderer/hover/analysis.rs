mod disk;
pub(crate) use disk::set_cache_directory;

use super::{Detector, reader::Reader};
use crate::cursor_renderer::planner::{input::RecordingInput, press::Kind};
use anyhow::{Context, Result, ensure};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use std::{
    collections::VecDeque,
    hash::{DefaultHasher, Hash, Hasher},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

#[derive(Clone, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
struct VideoIdentity {
    path: PathBuf,
    size: u64,
    modified: SystemTime,
    inode: u64,
    changed: (i64, i64),
}

impl VideoIdentity {
    fn read(path: &Path) -> Result<Self> {
        let path = path
            .canonicalize()
            .context("Cannot locate hover analysis video")?;
        let metadata = path.metadata()?;
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            inode: metadata.ino(),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
            path,
            size: metadata.len(),
            modified: metadata.modified()?,
        })
    }
}

#[derive(Clone, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
struct Key {
    video: VideoIdentity,
    input_hash: u64,
    source_size: (u32, u32),
}

struct Analysis {
    through_ms: f64,
    times: Arc<Vec<f64>>,
}
type Entry = Arc<Mutex<Option<Analysis>>>;
#[derive(Default)]
struct Cache(VecDeque<(Key, Entry)>);

impl Cache {
    fn entry(&mut self, key: Key) -> Entry {
        let entry = self
            .0
            .iter()
            .position(|(existing, _)| *existing == key)
            .and_then(|index| self.0.remove(index))
            .map(|(_, entry)| entry)
            .unwrap_or_else(|| Arc::new(Mutex::new(None)));
        while self.0.len() >= 8 {
            let Some(index) = self
                .0
                .iter()
                .position(|(_, entry)| Arc::strong_count(entry) == 1)
            else {
                break;
            };
            self.0.remove(index);
        }
        self.0.push_back((key, entry.clone()));
        entry
    }
}

static CACHE: Lazy<Mutex<Cache>> = Lazy::new(|| Mutex::new(Cache::default()));

pub fn analyze(video: &Path, sidecar: &Path, source_size: (u32, u32)) -> Result<Arc<Vec<f64>>> {
    analyze_with_check(video, sidecar, source_size, &|| Ok(()))
}

pub fn analyze_with_check(video: &Path, sidecar: &Path, source_size: (u32, u32),
    check: &dyn Fn() -> Result<()>) -> Result<Arc<Vec<f64>>> {
    analyze_through(video, sidecar, source_size, None, check)
}

/// A longer cached result may satisfy a shorter motion window. Its caller
/// selects constraints within the window after assembling the pointer track.
pub fn analyze_through(video: &Path, sidecar: &Path, source_size: (u32, u32),
    end: Option<f64>, check: &dyn Fn() -> Result<()>) -> Result<Arc<Vec<f64>>> {
    // Nearby trim adjustments can reuse the same second of decoded pictures.
    let through_ms = end.map_or(f64::INFINITY, |t| (t / 1000.0).ceil() * 1000.0);
    check()?;
    let bytes = std::fs::read(sidecar).context("Cannot read hover cursor input")?;
    let mut hash = DefaultHasher::new();
    bytes.hash(&mut hash);
    let key = Key {
        video: VideoIdentity::read(video)?,
        input_hash: hash.finish(),
        source_size,
    };
    let entry = CACHE.lock().entry(key.clone());
    let mut cached = loop {
        check()?;
        if let Some(cached) = entry.try_lock_for(std::time::Duration::from_millis(25)) {
            break cached;
        }
    };
    check()?;
    if let Some(result) = cached.as_ref().filter(|r| r.through_ms >= through_ms) {
        return Ok(result.times.clone());
    }
    if let Some(saved) = disk::load(&key, through_ms) {
        check()?;
        let times = saved.times.clone();
        *cached = Some(saved);
        return Ok(times);
    }
    // Grow coverage geometrically when an edit repeatedly extends the same recording.
    let through_ms = cached.as_ref().map_or(through_ms, |old| through_ms.max(old.through_ms * 2.0));
    let result = analyze_uncached(video, &bytes, source_size, through_ms, check)?;
    check()?;
    ensure!(
        VideoIdentity::read(video)? == key.video,
        "Video changed during hover analysis"
    );
    disk::save(&key, &result);
    let times = result.times.clone();
    *cached = Some(result);
    Ok(times)
}

fn analyze_uncached(video: &Path, bytes: &[u8], source_size: (u32, u32), through_ms: f64,
    check: &dyn Fn() -> Result<()>) -> Result<Analysis> {
    ensure!(
        source_size.0 > 0 && source_size.1 > 0,
        "Invalid hover source size"
    );
    let value = serde_json::from_slice(bytes).context("Invalid hover cursor input")?;
    let (input, samples) = RecordingInput::parse_for_hover(&value, source_size)?;
    if !samples.iter().any(|sample| sample.free) {
        return Ok(Analysis { through_ms: f64::INFINITY, times: Arc::default() });
    }
    let downscale = (input.width / source_size.0 as f64).min(1.0);
    let width = (source_size.0 as f64 * downscale).round().max(1.0) as u32;
    let height = (source_size.1 as f64 * downscale).round().max(1.0) as u32;
    let clicks = input
        .press_events
        .iter()
        .filter(|event| matches!(event.kind, Kind::Down | Kind::Up))
        .map(|event| event.time)
        .collect();
    let spans = super::spans::decode_spans(&samples);
    let mut detector = Detector::new(samples, clicks, width as f64 / input.width)?;
    let mut times = Vec::new();
    let complete = spans.last().is_none_or(|span| span[1] <= through_ms);
    for [start, end] in spans {
        if start > through_ms { break; }
        check()?;
        let mut reader = Reader::open_range(video, width, height, start, end.min(through_ms))?;
        loop {
            check()?;
            let Some(frame) = reader.next_reusing(detector.take_recycled())? else { break };
            check()?;
            if let Some(time) = detector.push(frame)? {
                times.push(time);
            }
        }
    }
    Ok(Analysis { through_ms: if complete { f64::INFINITY } else { through_ms }, times: Arc::new(times) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_interrupts_waiting_for_shared_analysis() {
        let root = std::env::temp_dir().join(format!("hover-wait-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let video = root.join("video.mp4");
        let sidecar = root.join("input.json");
        std::fs::write(&video, []).unwrap();
        let bytes = b"[]".to_vec();
        std::fs::write(&sidecar, &bytes).unwrap();
        let mut hash = DefaultHasher::new();
        bytes.hash(&mut hash);
        let entry = CACHE.lock().entry(Key {
            video: VideoIdentity::read(&video).unwrap(),
            input_hash: hash.finish(),
            source_size: (1, 1),
        });
        let held = entry.lock();
        let control = crate::video_processing::export_control::ExportControl::default();
        let calls = std::cell::Cell::new(0);
        let result = analyze_with_check(&video, &sidecar, (1, 1), &|| {
            calls.set(calls.get() + 1);
            if calls.get() == 4 { control.cancel(); }
            control.check()
        });
        assert_eq!(result.unwrap_err().to_string(), crate::video_processing::export_control::CANCELLED);
        assert_eq!(calls.get(), 4);
        assert!(held.is_none());
        drop(held);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires a local recording with pointer input and hardware decoding"]
    fn bounded_decode_matches_full_recorded_hover_times() {
        let video = PathBuf::from(std::env::var("TARANTINO_HOVER_RECORDING").unwrap());
        let size = (
            std::env::var("TARANTINO_HOVER_WIDTH").unwrap().parse().unwrap(),
            std::env::var("TARANTINO_HOVER_HEIGHT").unwrap().parse().unwrap(),
        );
        let bytes = std::fs::read(video.with_extension("mouse.json")).unwrap();
        let end: f64 = std::env::var("TARANTINO_HOVER_END_MS").unwrap().parse().unwrap();
        let mut expected = None;
        for limit in [end, f64::INFINITY, f64::INFINITY, end] {
            let start = std::time::Instant::now();
            let result = analyze_uncached(&video, &bytes, size, limit, &|| Ok(())).unwrap();
            let prefix: Vec<_> = result.times.iter().copied().filter(|&t| t <= end).collect();
            println!("limit={limit} elapsed_ms={:.2} detected={} prefix={prefix:?}",
                start.elapsed().as_secs_f64()*1000.0, result.times.len());
            if let Some(previous) = &expected { assert_eq!(previous, &prefix); }
            expected = Some(prefix);
        }
    }

    pub(super) fn key(input_hash: u64) -> Key {
        Key {
            video: VideoIdentity {
                path: PathBuf::from("recording.mp4"),
                size: 100,
                inode: 1,
                changed: (0, 0),
                modified: SystemTime::UNIX_EPOCH,
            },
            input_hash,
            source_size: (160, 160),
        }
    }
    #[test]
    fn cache_reuses_matching_work_and_invalidates_inputs_geometry_and_video() {
        let mut cache = Cache::default();
        let original = cache.entry(key(1));
        assert!(Arc::ptr_eq(&original, &cache.entry(key(1))));
        assert!(!Arc::ptr_eq(&original, &cache.entry(key(2))));
        let mut resized = key(1);
        resized.source_size = (320, 320);
        assert!(!Arc::ptr_eq(&original, &cache.entry(resized)));
        let mut replaced = key(1);
        replaced.video.modified += std::time::Duration::from_secs(1);
        assert!(!Arc::ptr_eq(&original, &cache.entry(replaced)));
        for n in 3..20 {
            cache.entry(key(n));
        }
        assert!(Arc::ptr_eq(&original, &cache.entry(key(1))));
        assert!(cache.0.len() <= 8);
    }
}
