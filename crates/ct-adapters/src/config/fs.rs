//! Bounded, local-only reads of configuration trees.
//!
//! Agents follow links when they load instructions (`CLAUDE.md` linked to
//! `AGENTS.md` is common), so reads may follow one. Every link target is
//! checked to be an ordinary local path *before* it is traversed: a link to
//! a network share must not make this process authenticate to that share.

use crate::instruction_files::{is_link, local_drive, LocalInstructionFileReader};
use ct_domain::local_paths::{canonical_local_path, local_absolute};
use ct_domain::ports::{ConfigFs, FsKind, FsStat, InstructionFileReader, InstructionReadError};
use std::path::{Component, Path, PathBuf};

/// Directory listings stop here; configuration folders are small.
const MAX_LISTING: usize = 2_000;
const MAX_LINK_HOPS: usize = 16;

pub struct LocalConfigFs;

fn is_local(path: &Path) -> bool {
    local_absolute(&path.to_string_lossy()) && local_drive(path)
}

/// The same path with every link component replaced by its local target, or
/// `None` if any link leads somewhere non-local or the chain is too long.
pub(crate) fn local_target(path: &Path) -> Option<PathBuf> {
    let mut current = path.to_path_buf();
    for _ in 0..MAX_LINK_HOPS {
        if !is_local(&current) {
            return None;
        }
        let mut prefix = PathBuf::new();
        let components: Vec<Component> = current.components().collect();
        let mut replaced = None;
        for (index, component) in components.iter().enumerate() {
            prefix.push(component);
            if !prefix.has_root() {
                continue;
            }
            let Ok(metadata) = std::fs::symlink_metadata(&prefix) else {
                break;
            };
            if !is_link(&metadata) {
                continue;
            }
            let target = std::fs::read_link(&prefix).ok()?;
            let target = if target.is_relative() {
                prefix.parent()?.join(target)
            } else {
                canonical_local_path(&target)
            };
            if !is_local(&target) {
                return None;
            }
            let mut next = target;
            for rest in &components[index + 1..] {
                next.push(rest);
            }
            replaced = Some(next);
            break;
        }
        match replaced {
            Some(next) => current = next,
            None => return Some(current),
        }
    }
    None
}

fn modified(metadata: &std::fs::Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs() as i64)
}

fn kind_of(metadata: &std::fs::Metadata) -> FsKind {
    if is_link(metadata) {
        FsKind::Link
    } else if metadata.is_file() {
        FsKind::File
    } else if metadata.is_dir() {
        FsKind::Dir
    } else {
        FsKind::Other
    }
}

impl ConfigFs for LocalConfigFs {
    fn stat(&self, path: &Path) -> FsStat {
        if !is_local(path) {
            return FsStat {
                kind: FsKind::Other,
                error: Some("not an ordinary local path".into()),
                ..FsStat::missing()
            };
        }
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return FsStat::missing(),
            Err(error) => {
                return FsStat {
                    kind: FsKind::Other,
                    error: Some(error.to_string()),
                    ..FsStat::missing()
                }
            }
        };
        let kind = kind_of(&metadata);
        if kind != FsKind::Link {
            // An ancestor may still be a link; report the resolved target's
            // facts but keep the kind the path itself has.
            return FsStat {
                kind,
                len: if kind == FsKind::File {
                    metadata.len()
                } else {
                    0
                },
                modified: modified(&metadata),
                link_target: None,
                target_kind: None,
                error: None,
            };
        }
        let link_target = std::fs::read_link(path)
            .ok()
            .map(|target| canonical_local_path(&target).display().to_string());
        let resolved = local_target(path).and_then(|target| std::fs::metadata(target).ok());
        FsStat {
            kind,
            len: resolved
                .as_ref()
                .filter(|m| m.is_file())
                .map_or(0, |m| m.len()),
            modified: resolved.as_ref().and_then(modified),
            link_target,
            target_kind: resolved.as_ref().map(kind_of),
            error: resolved
                .is_none()
                .then(|| "link target is missing or not an ordinary local path".into()),
        }
    }

    fn list(&self, dir: &Path) -> Vec<(String, FsKind)> {
        let Some(dir) = local_target(dir) else {
            return Vec::new();
        };
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut names: Vec<(String, FsKind)> = entries
            .filter_map(Result::ok)
            .take(MAX_LISTING)
            .filter_map(|entry| {
                let name = entry.file_name().to_str()?.to_string();
                let metadata = std::fs::symlink_metadata(entry.path()).ok()?;
                let mut kind = kind_of(&metadata);
                if kind == FsKind::Link {
                    // Classify by target so a linked skill folder is a folder.
                    if let Some(target) = local_target(&entry.path())
                        .and_then(|target| std::fs::metadata(target).ok())
                    {
                        kind = match kind_of(&target) {
                            FsKind::Dir => FsKind::Dir,
                            FsKind::File => FsKind::Link,
                            other => other,
                        };
                    }
                }
                Some((name, kind))
            })
            .collect();
        names.sort_by(|left, right| left.0.cmp(&right.0));
        names
    }

    fn read(&self, path: &Path, follow_links: bool) -> Result<Vec<u8>, InstructionReadError> {
        if !follow_links {
            return LocalInstructionFileReader.read(path);
        }
        let target = local_target(path).ok_or(InstructionReadError::UnsafePath)?;
        LocalInstructionFileReader.read(&target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::test_support::Temp;

    #[test]
    fn stats_lists_and_reads_ordinary_trees() {
        let temp = Temp::new();
        std::fs::create_dir_all(temp.0.join(".claude/rules")).unwrap();
        std::fs::write(temp.0.join("CLAUDE.md"), b"hello").unwrap();
        std::fs::write(temp.0.join(".claude/rules/a.md"), b"rule").unwrap();
        let fs = LocalConfigFs;
        let stat = fs.stat(&temp.0.join("CLAUDE.md"));
        assert_eq!(stat.kind, FsKind::File);
        assert_eq!(stat.len, 5);
        assert_eq!(fs.stat(&temp.0.join("missing.md")).kind, FsKind::Missing);
        assert_eq!(
            fs.list(&temp.0),
            vec![
                (".claude".to_string(), FsKind::Dir),
                ("CLAUDE.md".to_string(), FsKind::File)
            ]
        );
        assert_eq!(fs.read(&temp.0.join("CLAUDE.md"), false).unwrap(), b"hello");
        assert!(fs.list(&temp.0.join("nope")).is_empty());
    }

    #[test]
    fn network_paths_are_not_touched() {
        let fs = LocalConfigFs;
        assert_eq!(
            fs.stat(Path::new(r"\\server\share\CLAUDE.md")).kind,
            FsKind::Other
        );
        assert!(fs.list(Path::new(r"\\server\share")).is_empty());
        assert!(matches!(
            fs.read(Path::new(r"\\server\share\CLAUDE.md"), true),
            Err(InstructionReadError::UnsafePath)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn junctioned_folders_are_followed_for_reads_only_when_asked() {
        use std::os::windows::process::CommandExt;
        let temp = Temp::new();
        let target = temp.0.join("dotfiles");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("CLAUDE.md"), b"linked").unwrap();
        let junction = temp.0.join("home");
        let status = std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&target)
            .creation_flags(0x0800_0000)
            .output()
            .unwrap();
        assert!(status.status.success());
        let fs = LocalConfigFs;
        let path = junction.join("CLAUDE.md");
        assert_eq!(fs.read(&path, true).unwrap(), b"linked");
        assert!(matches!(
            fs.read(&path, false),
            Err(InstructionReadError::UnsafePath)
        ));
        assert_eq!(fs.stat(&junction).kind, FsKind::Link);
        assert_eq!(fs.stat(&junction).target_kind, Some(FsKind::Dir));
        std::fs::remove_dir(&junction).unwrap();
    }
}
