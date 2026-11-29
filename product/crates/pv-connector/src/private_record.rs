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
    if !dir.exists() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(dir)?;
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
    ensure_private_dir(dir)?;
    let target = dir.join(name);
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
        if let Ok(d) = File::open(dir) {
            let _ = d.sync_all();
        }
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
