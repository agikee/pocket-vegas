use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;
use uuid::Uuid;

use crate::error::{ConnError, Result};

pub fn home_dir() -> Result<PathBuf> {
    if let Ok(h) = std::env::var("HOME")
        && !h.is_empty()
    {
        return Ok(PathBuf::from(h));
    }
    Err(ConnError::new("HOME environment variable is not set"))
}

pub fn ensure_private_dir(dir: &Path) -> Result<()> {
    if !dir.is_dir() {
        ensure_record_dir(dir, sync_directory)?;
    }
    Ok(())
}

fn sync_directory(dir: &Path) -> std::io::Result<()> {
    File::open(dir)?.sync_all()
}

// Sync each new directory entry before making children in it. A retry may see
// the last mkdir from an interrupted writer, so sync its parent again as well.
fn ensure_record_dir(dir: &Path, sync: impl Fn(&Path) -> std::io::Result<()>) -> Result<()> {
    if dir.as_os_str().is_empty() {
        return Ok(());
    }
    let mut missing = Vec::new();
    let mut existing = dir;
    while !existing.is_dir() {
        if existing == Path::new(".") || existing.parent().is_none() {
            return Err(ConnError::new(
                "Missing parent directory for private records",
            ));
        }
        missing.push(existing);
        existing = existing
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
    }
    if let Some(parent) = existing.parent().filter(|p| !p.as_os_str().is_empty()) {
        sync(parent)?;
    } else if existing != Path::new(".") && !existing.is_absolute() {
        sync(Path::new("."))?;
    }
    for child in missing.into_iter().rev() {
        match fs::DirBuilder::new().mode(0o700).create(child) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && child.is_dir() => (),
            Err(e) => return Err(e.into()),
        }
        sync(existing)?;
        existing = child;
    }
    Ok(())
}

pub fn check_private_mode(path: &Path, err_msg: &str) -> Result<()> {
    let meta = fs::metadata(path)?;
    if meta.mode() & 0o077 != 0 {
        return Err(ConnError::new(err_msg));
    }
    Ok(())
}

pub fn get_private<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::metadata(path) {
        Ok(meta) => {
            if meta.mode() & 0o077 != 0 {
                return Err(ConnError::new(
                    "Owner-host records must be private (chmod 600).",
                ));
            }
            let raw = fs::read_to_string(path)?;
            let parsed = serde_json::from_str(&raw)?;
            Ok(Some(parsed))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn get_private_value(path: &Path) -> Result<Option<serde_json::Value>> {
    get_private(path)
}

/// Publish a complete private JSON file atomically (`0o600` in `0o700` dir).
/// When `replace` is false, uses hard-link so parallel workers see the same winner.
pub fn save_private<T: Serialize + DeserializeOwned>(
    dir: &Path,
    name: &str,
    value: &T,
    replace: bool,
) -> Result<T> {
    save_private_syncing(dir, name, value, replace, sync_directory)
}

fn save_private_syncing<T: Serialize + DeserializeOwned>(
    dir: &Path,
    name: &str,
    value: &T,
    replace: bool,
    sync_dir: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<T> {
    ensure_record_dir(dir, sync_directory)?;
    let target = dir.join(name);
    if !replace && let Some(existing) = get_private(&target)? {
        // A prior publisher might have stopped between the hard link and directory sync.
        sync_dir(dir)?;
        return Ok(existing);
    }
    let tmp = dir.join(format!("{}.tmp", Uuid::new_v4()));
    let payload = format!("{}\n", serde_json::to_string(value)?);

    let write_res = (|| -> Result<()> {
        let mut handle = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        handle.write_all(payload.as_bytes())?;
        handle.sync_all()?;
        drop(handle);

        if replace {
            fs::rename(&tmp, &target)?;
        } else {
            match fs::hard_link(&tmp, &target) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.into()),
            }
        }
        sync_dir(dir)?;
        Ok(())
    })();

    let _ = fs::remove_file(&tmp);
    write_res?;

    get_private(&target)?.ok_or_else(|| ConnError::new("Failed to read saved private record"))
}

pub fn remove_private(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub fn append_extension_path(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_syncs_the_parent_of_an_interrupted_directory_creation() {
        let anchor = std::env::temp_dir().join(format!("pv-parents-{}", Uuid::new_v4()));
        fs::create_dir(&anchor).unwrap();
        let leaf = anchor.join("chat").join("receipts");
        let interrupted = ensure_record_dir(&leaf, |path| {
            if path == anchor {
                return Err(std::io::Error::other("interrupted"));
            }
            sync_directory(path)
        });
        assert!(interrupted.is_err());
        assert!(anchor.join("chat").exists());
        assert!(!leaf.exists());
        let synced = std::cell::RefCell::new(Vec::new());
        ensure_record_dir(&leaf, |path| {
            synced.borrow_mut().push(path.to_owned());
            sync_directory(path)
        })
        .unwrap();
        assert_eq!(
            synced.into_inner(),
            vec![anchor.clone(), anchor.join("chat")]
        );
        fs::remove_dir_all(anchor).unwrap();
    }

    #[test]
    fn published_record_requires_a_successful_directory_sync_even_on_retry() {
        let dir = std::env::temp_dir().join(format!("pv-sync-{}", Uuid::new_v4()));
        let record = serde_json::json!({"outcome": "agreed"});
        for _ in 0..2 {
            let result = save_private_syncing(&dir, "receipt", &record, false, |_| {
                Err(std::io::Error::other("directory sync failed"))
            });
            assert_eq!(result.unwrap_err().message, "directory sync failed");
            assert_eq!(
                get_private_value(&dir.join("receipt")).unwrap(),
                Some(record.clone())
            );
        }
        assert_eq!(
            save_private(&dir, "receipt", &record, false).unwrap(),
            record
        );
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
