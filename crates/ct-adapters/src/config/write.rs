//! Atomic replacement of approved configuration files.
//!
//! A write goes to a new file in the same folder, is flushed to disk, and
//! then renamed over the original. The current bytes are compared with what
//! the editor last read immediately before the rename, so a change made in
//! the meantime by an agent CLI or another editor is reported as a conflict
//! rather than overwritten.

use crate::instruction_files::{is_link, local_drive, read_bounded, MAX_INSTRUCTION_BYTES};
use ct_domain::config::policy::EditableTarget;
use ct_domain::local_paths::local_absolute;
use ct_domain::ports::{ConfigWriteError, ConfigWriter, ExpectedContent, InstructionReadError};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

pub struct AtomicConfigWriter;

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Refuse paths whose existing components include a link, or that are not
/// local. Missing trailing components are allowed: a new rules folder may
/// need creating.
fn check_location(path: &Path) -> Result<(), ConfigWriteError> {
    if !local_absolute(&path.to_string_lossy()) || !local_drive(path) {
        return Err(ConfigWriteError::Refused(
            "only ordinary local paths can be written".into(),
        ));
    }
    let mut prefix = PathBuf::new();
    for component in path.components() {
        prefix.push(component);
        if !prefix.has_root() {
            continue;
        }
        match std::fs::symlink_metadata(&prefix) {
            Ok(metadata) if is_link(&metadata) => {
                return Err(ConfigWriteError::Refused(
                    "this file or one of its folders is a link; edit the link's target instead"
                        .into(),
                ))
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// The digest of what is at `path` now, `None` when nothing is there.
fn current_digest(path: &Path) -> Result<Option<String>, ConfigWriteError> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
        Ok(metadata) if !metadata.is_file() || is_link(&metadata) => {
            return Err(ConfigWriteError::Refused(
                "the target is not a regular file".into(),
            ))
        }
        Ok(_) => {}
    }
    let file = std::fs::File::open(path)?;
    let metadata = file.metadata()?;
    let bytes =
        read_bounded(file, &metadata, MAX_INSTRUCTION_BYTES).map_err(|error| match error {
            InstructionReadError::Io(error) => ConfigWriteError::Io(error),
            other => ConfigWriteError::Refused(other.to_string()),
        })?;
    Ok(Some(sha256_hex(&bytes)))
}

fn verify(path: &Path, expected: &ExpectedContent) -> Result<(), ConfigWriteError> {
    let current = current_digest(path)?;
    let matches = match (expected, &current) {
        (ExpectedContent::Absent, None) => true,
        (ExpectedContent::Digest(want), Some(have)) => want.eq_ignore_ascii_case(have),
        _ => false,
    };
    if matches {
        Ok(())
    } else {
        Err(ConfigWriteError::Conflict { current })
    }
}

/// Windows refuses a rename while another process holds the file without
/// delete sharing (editors, indexers, antivirus). Those holds are brief.
fn with_retries<T>(mut action: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    let mut attempt = 0;
    loop {
        match action() {
            Err(error) if attempt < 5 && error.kind() == std::io::ErrorKind::PermissionDenied => {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(80 * attempt));
            }
            other => return other,
        }
    }
}

struct TempFile(Option<PathBuf>);

impl Drop for TempFile {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl ConfigWriter for AtomicConfigWriter {
    fn digest(&self, bytes: &[u8]) -> String {
        sha256_hex(bytes)
    }

    fn write(
        &self,
        target: &EditableTarget,
        bytes: &[u8],
        expected: &ExpectedContent,
    ) -> Result<String, ConfigWriteError> {
        let path = target.path();
        check_location(path)?;
        verify(path, expected)?;
        let parent = path
            .parent()
            .ok_or_else(|| ConfigWriteError::Refused("the file has no parent folder".into()))?;
        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
            // A folder created concurrently could be a link; check again.
            check_location(path)?;
        }
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("config");
        let temp_path = parent.join(format!(
            ".{name}.ct-{}-{}.tmp",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        let mut temp = TempFile(Some(temp_path.clone()));
        {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp_path)?;
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        if let Ok(original) = std::fs::metadata(path) {
            // Keep Unix modes (and the Windows read-only bit, which would
            // make the replacement fail visibly rather than silently drop it).
            let _ = std::fs::set_permissions(&temp_path, original.permissions());
        }
        // The last moment a concurrent edit can be detected before the swap.
        verify(path, expected)?;
        with_retries(|| std::fs::rename(&temp_path, path))?;
        temp.0 = None;
        Ok(sha256_hex(bytes))
    }

    fn remove(
        &self,
        target: &EditableTarget,
        expected: &ExpectedContent,
    ) -> Result<(), ConfigWriteError> {
        let path = target.path();
        check_location(path)?;
        verify(path, expected)?;
        match with_retries(|| std::fs::remove_file(path)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other.map_err(Into::into),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::test_support::Temp;
    use ct_domain::config::policy::{classify_target, PolicyRoots};

    fn target(path: &Path) -> EditableTarget {
        classify_target(path, &PolicyRoots::default()).unwrap()
    }

    #[test]
    fn writes_replace_atomically_and_detect_concurrent_change() {
        let temp = Temp::new();
        let path = temp.0.join("CLAUDE.md");
        let writer = AtomicConfigWriter;
        let first = writer
            .write(&target(&path), b"one", &ExpectedContent::Absent)
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"one");
        // Creating again must not clobber the file.
        assert!(matches!(
            writer.write(&target(&path), b"x", &ExpectedContent::Absent),
            Err(ConfigWriteError::Conflict { current: Some(_) })
        ));
        // An outside edit after reading is a conflict, not an overwrite.
        std::fs::write(&path, b"edited elsewhere").unwrap();
        assert!(matches!(
            writer.write(&target(&path), b"two", &ExpectedContent::Digest(first)),
            Err(ConfigWriteError::Conflict { current: Some(_) })
        ));
        assert_eq!(std::fs::read(&path).unwrap(), b"edited elsewhere");
        let current = sha256_hex(b"edited elsewhere");
        writer
            .write(&target(&path), b"two", &ExpectedContent::Digest(current))
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"two");
        let leftovers: Vec<_> = std::fs::read_dir(&temp.0)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temporary files are cleaned up");
    }

    #[test]
    fn creation_makes_missing_folders_and_removal_respects_expectation() {
        let temp = Temp::new();
        let path = temp.0.join(".claude").join("rules").join("api.md");
        let writer = AtomicConfigWriter;
        let digest = writer
            .write(&target(&path), b"rule", &ExpectedContent::Absent)
            .unwrap();
        assert!(writer
            .remove(&target(&path), &ExpectedContent::Digest("00".into()))
            .is_err());
        writer
            .remove(&target(&path), &ExpectedContent::Digest(digest))
            .unwrap();
        assert!(!path.exists());
    }

    #[cfg(windows)]
    #[test]
    fn writes_through_a_junctioned_folder_are_refused() {
        use std::os::windows::process::CommandExt;
        let temp = Temp::new();
        let real = temp.0.join("real");
        std::fs::create_dir(&real).unwrap();
        std::fs::write(real.join("CLAUDE.md"), b"real").unwrap();
        let junction = temp.0.join("linked");
        assert!(std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&real)
            .creation_flags(0x0800_0000)
            .output()
            .unwrap()
            .status
            .success());
        let result = AtomicConfigWriter.write(
            &target(&junction.join("CLAUDE.md")),
            b"changed",
            &ExpectedContent::Digest(sha256_hex(b"real")),
        );
        std::fs::remove_dir(&junction).unwrap();
        assert!(matches!(result, Err(ConfigWriteError::Refused(_))));
        assert_eq!(std::fs::read(real.join("CLAUDE.md")).unwrap(), b"real");
    }
}
