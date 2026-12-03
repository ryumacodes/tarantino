use super::{Analysis, Key};
use std::{
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::Write,
    path::{Path, PathBuf},
    sync::OnceLock,
};

static DIRECTORY: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn set_cache_directory(directory: PathBuf) {
    // Change the version when the detector or its input interpretation changes.
    let _ = DIRECTORY.set(directory.join("cursor-hover-v1"));
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Saved {
    key: Key,
    end_bits: u64,
    times_bits: Vec<u64>,
}

fn slot(directory: &Path, key: &Key, complete: bool) -> PathBuf {
    let mut hash = DefaultHasher::new();
    key.hash(&mut hash);
    let kind = if complete { "full" } else { "prefix" };
    directory.join(format!("{:02x}-{kind}", hash.finish() % 128))
}

fn read(path: &Path, key: &Key, required: f64) -> Option<Analysis> {
    let saved: Saved = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let through_ms = f64::from_bits(saved.end_bits);
    if saved.key != *key || through_ms.is_nan() || through_ms < required {
        return None;
    }
    let times: Vec<_> = saved.times_bits.into_iter().map(f64::from_bits).collect();
    if times
        .iter()
        .any(|t| !t.is_finite() || *t < 0.0 || *t > through_ms)
        || times.windows(2).any(|pair| pair[0] >= pair[1])
    {
        return None;
    }
    Some(Analysis {
        through_ms,
        times: times.into(),
    })
}

pub(super) fn load(key: &Key, required: f64) -> Option<Analysis> {
    let directory = DIRECTORY.get()?;
    read(&slot(directory, key, true), key, required).or_else(|| {
        if required.is_finite() {
            read(&slot(directory, key, false), key, required)
        } else {
            None
        }
    })
}

fn write(directory: &Path, key: &Key, result: &Analysis) -> anyhow::Result<()> {
    fs::create_dir_all(directory)?;
    let path = slot(directory, key, result.through_ms.is_infinite());
    let saved = Saved {
        key: key.clone(),
        end_bits: result.through_ms.to_bits(),
        times_bits: result.times.iter().map(|t| t.to_bits()).collect(),
    };
    let mut temp = tempfile::NamedTempFile::new_in(directory)?;
    temp.write_all(&serde_json::to_vec(&saved)?)?;
    temp.persist(path)?;
    Ok(())
}

pub(super) fn save(key: &Key, result: &Analysis) {
    if let Some(directory) = DIRECTORY.get() {
        let _ = write(directory, key, result);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restores_exact_events_only_for_matching_media_and_coverage() {
        let dir = tempfile::tempdir().unwrap();
        let key = super::super::tests::key(1);
        let times = vec![17.123456789, 47.0];
        let prefix = Analysis {
            through_ms: 1000.0,
            times: times.clone().into(),
        };
        write(dir.path(), &key, &prefix).unwrap();
        let path = slot(dir.path(), &key, false);
        assert_eq!(*read(&path, &key, 500.0).unwrap().times, times);
        assert!(read(&path, &key, 1001.0).is_none());
        assert!(read(&path, &super::super::tests::key(2), 500.0).is_none());
        let full = Analysis {
            through_ms: f64::INFINITY,
            times: times.clone().into(),
        };
        write(dir.path(), &key, &full).unwrap();
        write(dir.path(), &key, &prefix).unwrap();
        assert_eq!(
            *read(&slot(dir.path(), &key, true), &key, f64::INFINITY)
                .unwrap()
                .times,
            times
        );
        fs::write(&path, "{").unwrap();
        assert!(read(&path, &key, 0.0).is_none());
    }
}
