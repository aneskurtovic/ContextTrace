//! Session descriptors remembered between discoveries.
//!
//! The desktop looks for changed sessions every few seconds, and a descriptor
//! costs opening the file and reading its header. Most logs have not changed
//! since the last look, so each is described again only when its size or
//! modification time differs.

use ct_domain::ports::{PortError, PortResult};
use ct_domain::SessionDescriptor;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::SystemTime;

struct Described {
    size: u64,
    modified: SystemTime,
    /// `None` for a file whose content says it is not a session.
    descriptor: Option<SessionDescriptor>,
}

#[derive(Default)]
pub(crate) struct DescriptorCache {
    known: Mutex<Arc<HashMap<PathBuf, Arc<Described>>>>,
}

impl DescriptorCache {
    /// Describe `paths`, calling `describe` only for new and changed files.
    ///
    /// One unreadable file must not hide every other session, so failures are
    /// left out. Only a verdict about a file's content is remembered: a read
    /// error may be a momentary lock. Files absent from `paths` are forgotten.
    pub(crate) fn describe_all(
        &self,
        paths: Vec<PathBuf>,
        describe: impl Fn(&Path) -> PortResult<SessionDescriptor>,
    ) -> Vec<SessionDescriptor> {
        // No lock is held while reading files, so discoveries on two threads
        // can at worst describe the same file twice.
        let known = Arc::clone(&self.known.lock().unwrap_or_else(PoisonError::into_inner));
        let mut next = HashMap::with_capacity(paths.len());
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            // Asked of the file rather than taken from the directory listing,
            // which Windows updates late for a file still open for writing.
            // Read before the header: a file that grows in between is then
            // remembered under its old size and described again next time.
            let Ok(metadata) = std::fs::metadata(&path) else {
                continue;
            };
            let modified = metadata.modified().ok();
            let unchanged = known
                .get(&path)
                .filter(|entry| entry.size == metadata.len() && Some(entry.modified) == modified);
            if let Some(entry) = unchanged {
                out.extend(entry.descriptor.clone());
                next.insert(path, Arc::clone(entry));
                continue;
            }
            let descriptor = match describe(&path) {
                Ok(descriptor) => Some(descriptor),
                Err(PortError::Malformed { .. }) => None,
                Err(_) => continue,
            };
            out.extend(descriptor.clone());
            if let Some(modified) = modified {
                next.insert(
                    path,
                    Arc::new(Described {
                        size: metadata.len(),
                        modified,
                        descriptor,
                    }),
                );
            }
        }
        *self.known.lock().unwrap_or_else(PoisonError::into_inner) = Arc::new(next);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ClaudeCodeAdapter, CodexAdapter};
    use ct_domain::ports::AgentAdapter;
    use ct_domain::{AgentKind, SessionId, ThreadRole};
    use std::cell::RefCell;
    use std::io::Write;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ct-described-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn descriptor(path: &Path) -> SessionDescriptor {
        SessionDescriptor {
            id: SessionId::new(path.file_stem().unwrap().to_str().unwrap()).unwrap(),
            agent: AgentKind::Codex,
            path: path.display().to_string(),
            size_bytes: std::fs::metadata(path).unwrap().len(),
            project: None,
            title: None,
            git_branch: None,
            started_at: None,
            last_activity: None,
            thread_role: ThreadRole::Root,
        }
    }

    #[test]
    fn only_new_and_changed_files_are_described_again() {
        let dir = scratch("cache");
        let [quiet, live, journal, locked] =
            ["quiet", "live", "journal", "locked"].map(|name| dir.join(name));
        for path in [&quiet, &live, &journal, &locked] {
            std::fs::write(path, "one\n").unwrap();
        }
        let cache = DescriptorCache::default();
        let read = RefCell::new(Vec::new());
        let discover = |paths: &[&PathBuf]| {
            let found =
                cache.describe_all(paths.iter().map(|p| p.to_path_buf()).collect(), |path| {
                    read.borrow_mut().push(path.to_path_buf());
                    if path == journal {
                        Err(PortError::Malformed {
                            path: String::new(),
                            detail: String::new(),
                        })
                    } else if path == locked {
                        Err(PortError::Io("in use".into()))
                    } else {
                        Ok(descriptor(path))
                    }
                });
            (found, read.take())
        };

        let (found, described) = discover(&[&quiet, &live, &journal, &locked]);
        assert_eq!((found.len(), described.len()), (2, 4));

        // The rejected journal stays rejected unread; the locked file is retried.
        let (found, described) = discover(&[&quiet, &live, &journal, &locked]);
        assert_eq!((found.len(), described), (2, vec![locked.clone()]));

        std::fs::OpenOptions::new()
            .append(true)
            .open(&live)
            .unwrap()
            .write_all(b"two\n")
            .unwrap();
        let (found, described) = discover(&[&quiet, &live]);
        assert_eq!(described, vec![live.clone()]);
        assert_eq!(found[1].size_bytes, 8);

        // A file that left and came back is not answered from memory.
        discover(&[&live]);
        assert_eq!(discover(&[&quiet, &live]).1, vec![quiet.clone()]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn adapters_notice_growth_new_files_and_deletion() {
        let home = scratch("adapters");
        let claude = home.join("projects/demo");
        let codex = home.join("sessions/2026");
        std::fs::create_dir_all(&claude).unwrap();
        std::fs::create_dir_all(&codex).unwrap();
        let line = "{\"type\":\"user\",\"uuid\":\"u\",\"cwd\":\"C:/demo\",\"message\":{\"role\":\"user\",\"content\":\"Hi\"}}\n";
        let title = "{\"type\":\"ai-title\",\"aiTitle\":\"Named later\"}\n";
        let meta = "{\"type\":\"session_meta\",\"payload\":{\"id\":\"one\",\"cwd\":\"C:/demo\"}}\n";
        let first = claude.join("first.jsonl");
        std::fs::write(&first, line).unwrap();
        std::fs::write(codex.join("rollout-one.jsonl"), meta).unwrap();
        let claude_adapter = ClaudeCodeAdapter::with_home(&home);
        let codex_adapter = CodexAdapter::with_home(&home);
        assert_eq!(claude_adapter.discover().unwrap().len(), 1);
        assert_eq!(
            codex_adapter.discover().unwrap(),
            codex_adapter.discover().unwrap()
        );

        std::fs::write(&first, format!("{line}{title}")).unwrap();
        std::fs::write(claude.join("second.jsonl"), line).unwrap();
        let found = claude_adapter.discover().unwrap();
        assert_eq!(found.len(), 2);
        // Exactly what an adapter with nothing remembered reports.
        let mut fresh = ClaudeCodeAdapter::with_home(&home).discover().unwrap();
        let mut found_sorted = found.clone();
        for list in [&mut fresh, &mut found_sorted] {
            list.sort_by(|a, b| a.path.cmp(&b.path));
        }
        assert_eq!(found_sorted, fresh);
        assert!(found
            .iter()
            .any(|d| d.title.as_ref().is_some_and(|t| t.text == "Named later")));

        std::fs::remove_file(&first).unwrap();
        assert_eq!(claude_adapter.discover().unwrap().len(), 1);
        std::fs::remove_dir_all(home).unwrap();
    }
}
