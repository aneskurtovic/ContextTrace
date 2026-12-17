//! Ports the configuration use cases need from the outside world.
//!
//! Re-exported from [`crate::ports`]; kept beside the configuration model so
//! the whole feature reads in one place.

use super::policy::EditableTarget;
use super::{
    ArtifactKind, ConfigArtifact, ConfigTemplate, FileAnalysis, ResolvedConfig, SecurityChange,
    Sharing,
};
use crate::ports::{InstructionReadError, PortResult, TokenEstimator};
use crate::AgentKind;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsKind {
    File,
    Dir,
    /// Symbolic link or Windows reparse point (including junctions).
    Link,
    Other,
    Missing,
}

/// What is at a path, without following a final link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsStat {
    pub kind: FsKind,
    pub len: u64,
    pub modified: Option<i64>,
    /// Where a link points, when it can be read.
    pub link_target: Option<String>,
    /// Kind of a link's target, when it resolves.
    pub target_kind: Option<FsKind>,
    pub error: Option<String>,
}

impl FsStat {
    pub fn missing() -> Self {
        Self {
            kind: FsKind::Missing,
            len: 0,
            modified: None,
            link_target: None,
            target_kind: None,
            error: None,
        }
    }

    /// A regular file, or a link that resolves to one.
    pub fn is_readable_file(&self) -> bool {
        self.kind == FsKind::File
            || (self.kind == FsKind::Link && self.target_kind == Some(FsKind::File))
    }

    pub fn is_dir(&self) -> bool {
        self.kind == FsKind::Dir
            || (self.kind == FsKind::Link && self.target_kind == Some(FsKind::Dir))
    }
}

/// Read-only access to configuration trees.
///
/// Implementations must refuse non-local paths before I/O and bound every
/// read and listing. Agents follow links when they load instructions, so
/// `read` may follow one when asked; the writer never does.
pub trait ConfigFs: Send + Sync {
    fn stat(&self, path: &Path) -> FsStat;
    /// Entry names and kinds of a directory, sorted by name. Empty when the
    /// directory is missing, unreadable or not local.
    fn list(&self, dir: &Path) -> Vec<(String, FsKind)>;
    fn read(&self, path: &Path, follow_links: bool) -> Result<Vec<u8>, InstructionReadError>;
}

/// Where a folder sits relative to version control.
pub trait VcsProbe: Send + Sync {
    fn repository_root(&self, folder: &Path) -> Option<PathBuf>;
    /// Sharing for each path, in input order. Paths outside `repo` are
    /// reported as [`Sharing::NoRepository`].
    fn sharing(&self, repo: &Path, paths: &[PathBuf]) -> Vec<Sharing>;
}

/// A probe that knows nothing; used when git must not be consulted.
pub struct NoVcs;

impl VcsProbe for NoVcs {
    fn repository_root(&self, _folder: &Path) -> Option<PathBuf> {
        None
    }

    fn sharing(&self, _repo: &Path, paths: &[PathBuf]) -> Vec<Sharing> {
        vec![Sharing::Unknown; paths.len()]
    }
}

/// One agent's knowledge of where its configuration lives and how it loads.
pub trait ConfigLayout: Send + Sync {
    fn agent(&self) -> AgentKind;

    /// The documentation these rules were written against, e.g.
    /// "Claude Code docs, checked 2026-12-16".
    fn rules_basis(&self) -> String;

    /// Named home folders this agent reads, e.g. `("claude", ~/.claude)`.
    /// Template paths refer to them as `{claude}`, `{codex}`, `{agents}`.
    fn roots(&self) -> Vec<(&'static str, PathBuf)> {
        Vec::new()
    }

    /// Instruction file names beyond the agent's defaults (Codex fallbacks).
    fn extra_instruction_names(&self, fs: &dyn ConfigFs) -> Vec<String> {
        let _ = fs;
        Vec::new()
    }

    /// User, managed and system files when `project` is `None`; otherwise the
    /// files inside that project and the parent folders the agent reads.
    fn discover(
        &self,
        fs: &dyn ConfigFs,
        project: Option<&Path>,
        estimator: &dyn TokenEstimator,
    ) -> Vec<ConfigArtifact>;

    /// What the agent would load when started in `folder`.
    fn resolve(
        &self,
        fs: &dyn ConfigFs,
        folder: &Path,
        estimator: &dyn TokenEstimator,
    ) -> ResolvedConfig;

    /// Parse one file's text as this agent reads it.
    fn analyze(&self, kind: ArtifactKind, path: &Path, text: &str) -> FileAnalysis;

    /// Changes between two versions that can run code or widen permissions.
    fn security_changes(
        &self,
        kind: ArtifactKind,
        before: &str,
        after: &str,
    ) -> Vec<SecurityChange>;

    fn templates(&self) -> Vec<ConfigTemplate>;
}

/// What the file must contain right now for a write to proceed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExpectedContent {
    /// The file must not exist.
    Absent,
    /// SHA-256 hex of the current bytes.
    Digest(String),
}

#[derive(Debug)]
pub enum ConfigWriteError {
    /// The file changed since it was read. Carries the digest found, or
    /// `None` when it no longer exists.
    Conflict {
        current: Option<String>,
    },
    /// The file is not something the writer will replace (a link, a
    /// directory, a non-local drive).
    Refused(String),
    Io(std::io::Error),
}

impl std::fmt::Display for ConfigWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Conflict { current: Some(_) } => {
                f.write_str("the file changed on disk since it was opened")
            }
            Self::Conflict { current: None } => {
                f.write_str("the file was removed or created on disk since it was opened")
            }
            Self::Refused(reason) => f.write_str(reason),
            Self::Io(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for ConfigWriteError {}

impl From<std::io::Error> for ConfigWriteError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

/// Atomic replacement of approved configuration files.
pub trait ConfigWriter: Send + Sync {
    /// The digest this writer compares against [`ExpectedContent::Digest`].
    fn digest(&self, bytes: &[u8]) -> String;

    /// Replace or create the file, returning the SHA-256 hex of what was
    /// written. Refuses unless the file matches `expected` immediately before
    /// the replacement.
    fn write(
        &self,
        target: &EditableTarget,
        bytes: &[u8],
        expected: &ExpectedContent,
    ) -> Result<String, ConfigWriteError>;

    /// Delete the file (undoing a creation). Same expectation rules.
    fn remove(
        &self,
        target: &EditableTarget,
        expected: &ExpectedContent,
    ) -> Result<(), ConfigWriteError>;
}

/// One saved prior version of a configuration file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSnapshot {
    pub id: String,
    pub path: String,
    /// RFC 3339.
    pub created_at: String,
    /// `None` when the file did not exist before the change.
    pub digest: Option<String>,
    pub bytes: Option<u64>,
    /// `edit`, `create`, `restore` or `delete`.
    pub reason: String,
}

/// Prior versions kept before every write so any change can be undone.
pub trait ConfigHistoryStore: Send + Sync {
    fn root(&self) -> String;
    fn record(&self, path: &Path, prior: Option<&[u8]>, reason: &str)
        -> PortResult<ConfigSnapshot>;
    /// Newest first.
    fn list(&self, path: &Path) -> PortResult<Vec<ConfigSnapshot>>;
    /// The saved bytes; `Ok(None)` when the snapshot records an absent file.
    fn content(&self, path: &Path, id: &str) -> PortResult<Option<Vec<u8>>>;
    /// Delete snapshots for one file, or for every file. Returns the count.
    fn purge(&self, path: Option<&Path>) -> PortResult<usize>;
}
