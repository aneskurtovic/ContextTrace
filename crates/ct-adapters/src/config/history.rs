//! Prior versions of edited configuration files.
//!
//! Every save records the bytes it is about to replace, so any change made
//! here can be undone. Snapshots live under the ContextTrace archive root,
//! one folder per file, and can contain whatever the file contained,
//! including credentials. They are pruned to the newest 50 per file and to
//! 90 days, always keeping the newest, and can be purged on request.

use super::write::sha256_hex;
use chrono::{DateTime, Utc};
use ct_domain::ports::{ConfigHistoryStore, ConfigSnapshot, PortError, PortResult};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

pub const KEEP_PER_FILE: usize = 50;
pub const KEEP_FOR: Duration = Duration::from_secs(90 * 24 * 60 * 60);

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

pub struct FileConfigHistory {
    root: PathBuf,
    lock: Mutex<()>,
}

fn io(error: std::io::Error) -> PortError {
    PortError::Io(error.to_string())
}

/// Windows paths are case-insensitive, so one file has one history folder.
fn key(path: &Path) -> String {
    let mut text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text = text.to_ascii_lowercase();
    }
    sha256_hex(text.as_bytes())[..24].to_string()
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() < 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

impl FileConfigHistory {
    pub fn at(root: PathBuf) -> Self {
        Self {
            root,
            lock: Mutex::new(()),
        }
    }

    fn folder(&self, path: &Path) -> PathBuf {
        self.root.join(key(path))
    }

    fn read_manifest(&self, folder: &Path) -> PortResult<Vec<ConfigSnapshot>> {
        let text = match std::fs::read_to_string(folder.join("manifest.ndjson")) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(io(error)),
        };
        // A torn final line from an interrupted append is skipped, not fatal.
        Ok(text
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect())
    }

    fn write_manifest(&self, folder: &Path, entries: &[ConfigSnapshot]) -> PortResult<()> {
        let temp = folder.join(format!("manifest.{}.tmp", std::process::id()));
        {
            let mut file = std::fs::File::create(&temp).map_err(io)?;
            for entry in entries {
                let line = serde_json::to_string(entry)
                    .map_err(|error| PortError::Io(error.to_string()))?;
                writeln!(file, "{line}").map_err(io)?;
            }
            file.sync_all().map_err(io)?;
        }
        std::fs::rename(&temp, folder.join("manifest.ndjson")).map_err(io)
    }

    fn prune(&self, folder: &Path, mut entries: Vec<ConfigSnapshot>) -> PortResult<()> {
        // Entries are appended oldest first.
        let now = SystemTime::now();
        let cutoff = DateTime::<Utc>::from(now - KEEP_FOR);
        let total = entries.len();
        let mut keep = Vec::with_capacity(total);
        for (index, entry) in entries.drain(..).enumerate() {
            let newest = index + 1 == total;
            let recent_enough = DateTime::parse_from_rfc3339(&entry.created_at)
                .map(|time| time.with_timezone(&Utc) >= cutoff)
                .unwrap_or(true);
            let within_count = total - index <= KEEP_PER_FILE;
            if newest || (recent_enough && within_count) {
                keep.push(entry);
            } else {
                let _ = std::fs::remove_file(folder.join(format!("{}.bak", entry.id)));
            }
        }
        if keep.len() != total {
            self.write_manifest(folder, &keep)?;
        }
        Ok(())
    }
}

impl ConfigHistoryStore for FileConfigHistory {
    fn root(&self) -> String {
        self.root.display().to_string()
    }

    fn record(
        &self,
        path: &Path,
        prior: Option<&[u8]>,
        reason: &str,
    ) -> PortResult<ConfigSnapshot> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let folder = self.folder(path);
        std::fs::create_dir_all(&folder).map_err(io)?;
        std::fs::write(folder.join("path.txt"), path.display().to_string()).map_err(io)?;
        let now = SystemTime::now();
        let millis = now
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or_default();
        let id = format!("{millis}-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
        if let Some(bytes) = prior {
            let temp = folder.join(format!("{id}.tmp"));
            {
                let mut file = std::fs::File::create(&temp).map_err(io)?;
                file.write_all(bytes).map_err(io)?;
                file.sync_all().map_err(io)?;
            }
            std::fs::rename(&temp, folder.join(format!("{id}.bak"))).map_err(io)?;
        }
        let snapshot = ConfigSnapshot {
            id,
            path: path.display().to_string(),
            created_at: DateTime::<Utc>::from(now).to_rfc3339(),
            digest: prior.map(sha256_hex),
            bytes: prior.map(|bytes| bytes.len() as u64),
            reason: reason.to_string(),
        };
        let line =
            serde_json::to_string(&snapshot).map_err(|error| PortError::Io(error.to_string()))?;
        {
            let mut manifest = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(folder.join("manifest.ndjson"))
                .map_err(io)?;
            writeln!(manifest, "{line}").map_err(io)?;
            manifest.sync_all().map_err(io)?;
        }
        let entries = self.read_manifest(&folder)?;
        self.prune(&folder, entries)?;
        Ok(snapshot)
    }

    fn list(&self, path: &Path) -> PortResult<Vec<ConfigSnapshot>> {
        let mut entries = self.read_manifest(&self.folder(path))?;
        entries.reverse();
        Ok(entries)
    }

    fn content(&self, path: &Path, id: &str) -> PortResult<Option<Vec<u8>>> {
        if !valid_id(id) {
            return Err(PortError::NotFound(format!("snapshot {id}")));
        }
        let folder = self.folder(path);
        let entry = self
            .read_manifest(&folder)?
            .into_iter()
            .find(|entry| entry.id == id)
            .ok_or_else(|| PortError::NotFound(format!("snapshot {id}")))?;
        if entry.digest.is_none() {
            return Ok(None);
        }
        let bytes = std::fs::read(folder.join(format!("{id}.bak"))).map_err(io)?;
        if entry.digest.as_deref() != Some(sha256_hex(&bytes).as_str()) {
            return Err(PortError::Io(
                "snapshot content does not match its recorded digest".into(),
            ));
        }
        Ok(Some(bytes))
    }

    fn purge(&self, path: Option<&Path>) -> PortResult<usize> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let folders: Vec<PathBuf> = match path {
            Some(path) => vec![self.folder(path)],
            None => match std::fs::read_dir(&self.root) {
                Ok(entries) => entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.path())
                    .filter(|path| path.is_dir())
                    .collect(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(error) => return Err(io(error)),
            },
        };
        let mut removed = 0;
        for folder in folders {
            removed += self.read_manifest(&folder)?.len();
            match std::fs::remove_dir_all(&folder) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(io(error)),
            }
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::test_support::Temp;

    #[test]
    fn records_lists_restores_and_purges() {
        let temp = Temp::new();
        let store = FileConfigHistory::at(temp.0.join("history"));
        let file = temp.0.join("CLAUDE.md");
        let created = store.record(&file, None, "create").unwrap();
        let edited = store.record(&file, Some(b"old body"), "edit").unwrap();
        let listed = store.list(&file).unwrap();
        assert_eq!(listed[0].id, edited.id, "newest first");
        assert_eq!(store.content(&file, &created.id).unwrap(), None);
        assert_eq!(
            store.content(&file, &edited.id).unwrap().as_deref(),
            Some(&b"old body"[..])
        );
        assert!(store.content(&file, "../escape").is_err());
        assert_eq!(store.purge(Some(&file)).unwrap(), 2);
        assert!(store.list(&file).unwrap().is_empty());
    }

    #[test]
    fn keeps_at_most_fifty_versions_per_file() {
        let temp = Temp::new();
        let store = FileConfigHistory::at(temp.0.join("history"));
        let file = temp.0.join("AGENTS.md");
        for index in 0..KEEP_PER_FILE + 5 {
            store
                .record(&file, Some(format!("v{index}").as_bytes()), "edit")
                .unwrap();
        }
        let listed = store.list(&file).unwrap();
        assert_eq!(listed.len(), KEEP_PER_FILE);
        assert_eq!(
            store.content(&file, &listed[0].id).unwrap().unwrap(),
            format!("v{}", KEEP_PER_FILE + 4).as_bytes()
        );
        let blobs = std::fs::read_dir(store.folder(&file))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".bak"))
            .count();
        assert_eq!(blobs, KEEP_PER_FILE);
    }
}
