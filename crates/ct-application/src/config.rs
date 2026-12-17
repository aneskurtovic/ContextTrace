//! Agent configuration use cases: inventory, effective resolution, checks,
//! guarded saves with history, and evidence from recorded sessions.
//!
//! Session logs are never written here. Every write goes through the
//! [`classify_target`] policy, a pre-save check, a snapshot of the previous
//! bytes, and an atomic replacement that refuses if the file changed since it
//! was read.

use crate::secrets::find_secrets;
use crate::ContextTrace;
use ct_domain::config::policy::{classify_target, PolicyRoots, WriteRefusal};
use ct_domain::config::{
    ArtifactKind, ConfigArtifact, ConfigDiagnostic, ConfigEvidence, ConfigScope, ConfigTemplate,
    Editability, FileAnalysis, Presence, ResolvedConfig, SecurityChange, Severity, Sharing,
};
use ct_domain::ports::{
    ConfigFs, ConfigHistoryStore, ConfigLayout, ConfigSnapshot, ConfigWriteError, ConfigWriter,
    ContentHasher, ExpectedContent, InstructionFileReader, TokenEstimator, VcsProbe,
};
use ct_domain::{AgentKind, EventKind};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// One agent's layout and the estimator used for its token figures.
pub struct LayoutBinding {
    pub layout: Box<dyn ConfigLayout>,
    pub estimator: Box<dyn TokenEstimator>,
}

pub struct ConfigWorkbench {
    layouts: Vec<LayoutBinding>,
    fs: Box<dyn ConfigFs>,
    writer: Box<dyn ConfigWriter>,
    history: Box<dyn ConfigHistoryStore>,
    vcs: Box<dyn VcsProbe>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigRoot {
    pub agent: AgentKind,
    pub key: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigInventory {
    /// `None` for the global (user) scope.
    pub project: Option<String>,
    pub repository_root: Option<String>,
    pub artifacts: Vec<ConfigArtifact>,
    pub roots: Vec<ConfigRoot>,
    pub rules_basis: Vec<String>,
    pub history_root: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LineEnding {
    Lf,
    Crlf,
}

/// A file opened for viewing or editing.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigDocument {
    pub path: String,
    pub agent: AgentKind,
    pub kind: ArtifactKind,
    pub exists: bool,
    /// Text with any byte-order mark removed and line endings as `\n`.
    pub text: String,
    /// Digest of the bytes on disk; the base for conflict detection.
    pub digest: Option<String>,
    pub line_ending: LineEnding,
    pub bom: bool,
    pub editability: Editability,
    pub sharing: Sharing,
    pub analysis: FileAnalysis,
    pub snapshots: usize,
}

/// A credential-shaped value in text about to be saved. Carries the kind and
/// line only, never the value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretWarning {
    pub kind: String,
    pub line: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveCheck {
    pub analysis: FileAnalysis,
    /// Why saving is refused, if it is. Only syntax errors in structured
    /// formats and policy refusals block a save; everything else warns.
    pub blocked: Option<String>,
    pub secrets: Vec<SecretWarning>,
    pub sharing: Sharing,
    /// Credential-shaped values in a file that may reach version control.
    pub shared_secret_risk: bool,
    pub security: Vec<SecurityChange>,
    /// The file on disk differs from the digest the editor started from.
    pub conflict: bool,
    pub current_digest: Option<String>,
    pub unchanged: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOutcome {
    pub digest: String,
    pub snapshot: ConfigSnapshot,
}

#[derive(Debug)]
pub enum ConfigError {
    Refused(String),
    Blocked(String),
    Conflict { current: Option<String> },
    NotFound(String),
    Io(String),
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(reason) => write!(f, "Not saved: {reason}"),
            Self::Blocked(reason) => write!(f, "Not saved: {reason}"),
            Self::Conflict { .. } => f.write_str("Not saved: the file changed on disk since it was opened. Review the newer version first."),
            Self::NotFound(what) => write!(f, "Not found: {what}"),
            Self::Io(error) => write!(f, "Not saved: {error}"),
        }
    }
}

impl std::error::Error for ConfigError {}

impl From<ConfigWriteError> for ConfigError {
    fn from(error: ConfigWriteError) -> Self {
        match error {
            ConfigWriteError::Conflict { current } => Self::Conflict { current },
            ConfigWriteError::Refused(reason) => Self::Refused(reason),
            ConfigWriteError::Io(error) => Self::Io(error.to_string()),
        }
    }
}

/// Split a file's bytes into editor text and the encoding facts needed to
/// write it back the same way.
fn decode(bytes: &[u8]) -> (String, LineEnding, bool) {
    let bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
    let body = if bom { &bytes[3..] } else { bytes };
    let text = String::from_utf8_lossy(body).into_owned();
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count();
    let ending = if crlf > 0 && crlf * 2 >= lf {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    };
    (text.replace("\r\n", "\n"), ending, bom)
}

fn encode(text: &str, ending: LineEnding, bom: bool) -> Vec<u8> {
    let normalized = text.replace("\r\n", "\n");
    let body = match ending {
        LineEnding::Lf => normalized,
        LineEnding::Crlf => normalized.replace('\n', "\r\n"),
    };
    let mut out = Vec::with_capacity(body.len() + 3);
    if bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out.extend_from_slice(body.as_bytes());
    out
}

/// Lines present in `after` more often than in `before`, with 1-based numbers.
fn added_lines<'a>(before: &str, after: &'a str) -> Vec<(u32, &'a str)> {
    let mut budget: HashMap<&str, usize> = HashMap::new();
    for line in before.lines() {
        *budget.entry(line).or_default() += 1;
    }
    let mut out = Vec::new();
    for (index, line) in after.lines().enumerate() {
        match budget.get_mut(line) {
            Some(count) if *count > 0 => *count -= 1,
            _ => out.push((index as u32 + 1, line)),
        }
    }
    out
}

fn fold(path: &str) -> String {
    let text = path
        .trim_start_matches(r"\\?\")
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

fn is_under(path: &str, root: &str) -> bool {
    let (path, root) = (fold(path), fold(root));
    path == root || path.starts_with(&format!("{root}/"))
}

/// A template's `{name}` must be a plain file or folder name.
pub fn valid_template_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with(['.', '-'])
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl ConfigWorkbench {
    pub fn new(
        layouts: Vec<LayoutBinding>,
        fs: Box<dyn ConfigFs>,
        writer: Box<dyn ConfigWriter>,
        history: Box<dyn ConfigHistoryStore>,
        vcs: Box<dyn VcsProbe>,
    ) -> Self {
        Self {
            layouts,
            fs,
            writer,
            history,
            vcs,
        }
    }

    pub fn history_root(&self) -> String {
        self.history.root()
    }

    pub fn roots(&self) -> Vec<ConfigRoot> {
        self.layouts
            .iter()
            .flat_map(|binding| {
                let agent = binding.layout.agent();
                binding
                    .layout
                    .roots()
                    .into_iter()
                    .map(move |(key, path)| ConfigRoot {
                        agent,
                        key: key.to_string(),
                        path: path.display().to_string(),
                    })
            })
            .collect()
    }

    fn policy_roots(&self) -> PolicyRoots {
        let mut roots = PolicyRoots::default();
        for binding in &self.layouts {
            for (key, path) in binding.layout.roots() {
                match key {
                    "claude" => roots.claude_home = Some(path),
                    "codex" => roots.codex_home = Some(path),
                    "agents" => roots.agents_home = Some(path),
                    _ => {}
                }
            }
            roots
                .extra_instruction_names
                .extend(binding.layout.extra_instruction_names(self.fs.as_ref()));
        }
        roots
    }

    fn layout(&self, agent: AgentKind) -> Option<&LayoutBinding> {
        self.layouts
            .iter()
            .find(|binding| binding.layout.agent() == agent)
    }

    /// Whether ContextTrace may write `path`, and why not.
    pub fn editability(&self, path: &Path, presence: &Presence) -> Editability {
        if matches!(presence, Presence::Link { .. }) {
            return Editability::ReadOnly {
                reason: "this file is a link; edit the file it points to".into(),
            };
        }
        match classify_target(path, &self.policy_roots()) {
            Ok(_) if presence.exists() => Editability::Editable,
            Ok(_) => Editability::Creatable,
            Err(refusal) => Editability::ReadOnly {
                reason: refusal.message().into(),
            },
        }
    }

    fn under_home(&self, path: &str) -> bool {
        self.roots().iter().any(|root| is_under(path, &root.path))
    }

    /// Sharing for many paths at once, asking git once per repository.
    fn sharing_for(&self, paths: &[String]) -> Vec<Sharing> {
        let mut out = vec![Sharing::Unknown; paths.len()];
        let mut by_repo: HashMap<PathBuf, Vec<usize>> = HashMap::new();
        let mut repo_cache: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
        for (index, path) in paths.iter().enumerate() {
            if self.under_home(path) {
                out[index] = Sharing::Personal;
                continue;
            }
            let Some(parent) = Path::new(path).parent().map(Path::to_path_buf) else {
                continue;
            };
            // The nearest existing folder answers for files not created yet.
            let probe_dir = parent
                .ancestors()
                .find(|dir| self.fs.stat(dir).is_dir())
                .map(Path::to_path_buf)
                .unwrap_or(parent);
            let repo = repo_cache
                .entry(probe_dir.clone())
                .or_insert_with(|| self.vcs.repository_root(&probe_dir))
                .clone();
            match repo {
                Some(repo) => by_repo.entry(repo).or_default().push(index),
                None => out[index] = Sharing::NoRepository,
            }
        }
        for (repo, indices) in by_repo {
            let batch: Vec<PathBuf> = indices
                .iter()
                .map(|&index| PathBuf::from(&paths[index]))
                .collect();
            for (index, sharing) in indices.into_iter().zip(self.vcs.sharing(&repo, &batch)) {
                out[index] = sharing;
            }
        }
        out
    }

    /// User-level files when `project` is `None`, otherwise the project's.
    pub fn inventory(&self, project: Option<&Path>) -> ConfigInventory {
        let mut artifacts: Vec<ConfigArtifact> = self
            .layouts
            .iter()
            .flat_map(|binding| {
                binding
                    .layout
                    .discover(self.fs.as_ref(), project, binding.estimator.as_ref())
            })
            .collect();
        // Both agents can name the same file (AGENTS.md); keep one row each.
        let paths: Vec<String> = artifacts
            .iter()
            .map(|artifact| artifact.path.clone())
            .collect();
        let sharing = self.sharing_for(&paths);
        for (artifact, sharing) in artifacts.iter_mut().zip(sharing) {
            artifact.sharing = sharing;
            if !matches!(artifact.editability, Editability::ReadOnly { .. }) {
                artifact.editability =
                    self.editability(Path::new(&artifact.path), &artifact.presence);
            }
        }
        artifacts.sort_by(|a, b| {
            (a.agent, a.scope, a.kind, &a.label).cmp(&(b.agent, b.scope, b.kind, &b.label))
        });
        ConfigInventory {
            project: project.map(|path| path.display().to_string()),
            repository_root: project
                .and_then(|path| self.vcs.repository_root(path))
                .map(|root| root.display().to_string()),
            artifacts,
            roots: self.roots(),
            rules_basis: self
                .layouts
                .iter()
                .map(|binding| binding.layout.rules_basis())
                .collect(),
            history_root: self.history.root(),
        }
    }

    pub fn resolve(&self, agent: AgentKind, folder: &Path) -> Option<ResolvedConfig> {
        let binding = self.layout(agent)?;
        Some(
            binding
                .layout
                .resolve(self.fs.as_ref(), folder, binding.estimator.as_ref()),
        )
    }

    pub fn resolve_all(&self, folder: &Path) -> Vec<ResolvedConfig> {
        self.layouts
            .iter()
            .map(|binding| {
                binding
                    .layout
                    .resolve(self.fs.as_ref(), folder, binding.estimator.as_ref())
            })
            .collect()
    }

    /// Everything wrong with a folder's configuration, for `ct config lint`:
    /// resolution findings plus per-file analysis of every present file.
    pub fn lint(&self, folder: &Path) -> Vec<ConfigDiagnostic> {
        let mut out: Vec<ConfigDiagnostic> = self
            .resolve_all(folder)
            .into_iter()
            .flat_map(|resolved| resolved.diagnostics)
            .collect();
        for scope in [None, Some(folder)] {
            for artifact in self
                .inventory(scope)
                .artifacts
                .iter()
                .filter(|artifact| artifact.presence.exists())
            {
                if let Ok(document) =
                    self.read(Path::new(&artifact.path), artifact.agent, artifact.kind)
                {
                    out.extend(document.analysis.diagnostics);
                }
            }
        }
        let mut seen = std::collections::HashSet::new();
        out.retain(|diagnostic| {
            seen.insert((
                diagnostic.code.clone(),
                diagnostic.path.clone(),
                diagnostic.line,
                diagnostic.message.clone(),
            ))
        });
        out.sort_by(|a, b| {
            b.severity
                .cmp(&a.severity)
                .then_with(|| a.path.cmp(&b.path))
                .then_with(|| a.line.cmp(&b.line))
        });
        out
    }

    pub fn read(
        &self,
        path: &Path,
        agent: AgentKind,
        kind: ArtifactKind,
    ) -> Result<ConfigDocument, ConfigError> {
        let binding = self
            .layout(agent)
            .ok_or_else(|| ConfigError::NotFound(format!("agent {agent}")))?;
        let stat = self.fs.stat(path);
        let presence = if stat.is_readable_file() {
            if stat.kind == ct_domain::ports::FsKind::Link {
                Presence::Link {
                    target: stat.link_target.clone(),
                }
            } else {
                Presence::File {
                    bytes: stat.len,
                    modified: stat.modified,
                }
            }
        } else {
            Presence::Missing
        };
        let (bytes, exists) = match self.fs.read(path, true) {
            Ok(bytes) => (bytes, true),
            Err(ct_domain::ports::InstructionReadError::Io(error))
                if error.kind() == std::io::ErrorKind::NotFound =>
            {
                (Vec::new(), false)
            }
            Err(error) => return Err(ConfigError::Refused(error.to_string())),
        };
        let (text, line_ending, bom) = decode(&bytes);
        let analysis = binding.layout.analyze(kind, path, &text);
        let sharing = self.sharing_for(&[path.display().to_string()]).remove(0);
        let editability = if matches!(kind, ArtifactKind::AppState | ArtifactKind::ManagedPolicy) {
            Editability::ReadOnly {
                reason: "this file is managed elsewhere and is shown read-only".into(),
            }
        } else {
            self.editability(path, &presence)
        };
        Ok(ConfigDocument {
            path: path.display().to_string(),
            agent,
            kind,
            exists,
            digest: exists.then(|| self.writer.digest(&bytes)),
            text,
            line_ending,
            bom,
            editability,
            sharing,
            analysis,
            snapshots: self.history.list(path).map(|list| list.len()).unwrap_or(0),
        })
    }

    /// The digest of a file's bytes now, comparable with
    /// [`ConfigDocument::digest`]; `None` when it does not exist. Cheap enough
    /// to poll: no parsing, no git.
    pub fn current_digest(&self, path: &Path) -> Result<Option<String>, ConfigError> {
        match self.fs.read(path, true) {
            Ok(bytes) => Ok(Some(self.writer.digest(&bytes))),
            Err(ct_domain::ports::InstructionReadError::Io(error))
                if error.kind() == std::io::ErrorKind::NotFound =>
            {
                Ok(None)
            }
            Err(error) => Err(ConfigError::Refused(error.to_string())),
        }
    }

    /// Everything a save would warn about, without writing.
    pub fn check(
        &self,
        path: &Path,
        agent: AgentKind,
        kind: ArtifactKind,
        text: &str,
        base: Option<&str>,
    ) -> Result<SaveCheck, ConfigError> {
        let binding = self
            .layout(agent)
            .ok_or_else(|| ConfigError::NotFound(format!("agent {agent}")))?;
        let analysis = binding.layout.analyze(kind, path, text);
        let current_bytes = match self.fs.read(path, false) {
            Ok(bytes) => Some(bytes),
            Err(ct_domain::ports::InstructionReadError::Io(error))
                if error.kind() == std::io::ErrorKind::NotFound =>
            {
                None
            }
            Err(error) => return Err(ConfigError::Refused(error.to_string())),
        };
        let current_digest = current_bytes
            .as_deref()
            .map(|bytes| self.writer.digest(bytes));
        let before = current_bytes
            .as_deref()
            .map(|bytes| decode(bytes).0)
            .unwrap_or_default();
        let conflict = current_digest.as_deref() != base;
        let blocked = match classify_target(path, &self.policy_roots()) {
            Err(refusal) => Some(refusal.message().to_string()),
            Ok(_) if matches!(kind, ArtifactKind::AppState | ArtifactKind::ManagedPolicy) => {
                Some("this file is read-only here".into())
            }
            Ok(target)
                if !analysis.syntax_ok
                    && target.format() != ct_domain::config::FileFormat::Markdown =>
            {
                Some(
                    "the file does not parse; saving it could stop the agent CLI from starting"
                        .into(),
                )
            }
            Ok(_) => None,
        };
        let secrets: Vec<SecretWarning> = added_lines(&before, text)
            .into_iter()
            .flat_map(|(line, content)| {
                find_secrets(content)
                    .into_iter()
                    .map(move |found| SecretWarning {
                        kind: found.kind.label().into(),
                        line,
                    })
            })
            .collect();
        let sharing = self.sharing_for(&[path.display().to_string()]).remove(0);
        Ok(SaveCheck {
            security: binding.layout.security_changes(kind, &before, text),
            shared_secret_risk: !secrets.is_empty() && sharing.possibly_shared(),
            unchanged: current_bytes.is_some() && before == text.replace("\r\n", "\n"),
            analysis,
            blocked,
            secrets,
            sharing,
            conflict,
            current_digest,
        })
    }

    /// Save `text` to `path`. `base` is the digest the editor started from;
    /// `None` creates a new file and refuses if one appeared meanwhile.
    pub fn save(
        &self,
        path: &Path,
        agent: AgentKind,
        kind: ArtifactKind,
        text: &str,
        base: Option<&str>,
    ) -> Result<SaveOutcome, ConfigError> {
        let target = classify_target(path, &self.policy_roots())
            .map_err(|refusal: WriteRefusal| ConfigError::Refused(refusal.message().into()))?;
        let check = self.check(path, agent, kind, text, base)?;
        if let Some(reason) = check.blocked {
            return Err(ConfigError::Blocked(reason));
        }
        if check.conflict {
            return Err(ConfigError::Conflict {
                current: check.current_digest,
            });
        }
        let prior = match self.fs.read(path, false) {
            Ok(bytes) => Some(bytes),
            Err(ct_domain::ports::InstructionReadError::Io(error))
                if error.kind() == std::io::ErrorKind::NotFound =>
            {
                None
            }
            Err(error) => return Err(ConfigError::Refused(error.to_string())),
        };
        let (ending, bom) = prior
            .as_deref()
            .map(|bytes| {
                let (_, ending, bom) = decode(bytes);
                (ending, bom)
            })
            .unwrap_or((LineEnding::Lf, false));
        let bytes = encode(text, ending, bom);
        let snapshot = self
            .history
            .record(
                path,
                prior.as_deref(),
                if prior.is_some() { "edit" } else { "create" },
            )
            .map_err(|error| {
                ConfigError::Io(format!(
                    "could not save a snapshot first, so nothing was written: {error}"
                ))
            })?;
        let expected = match base {
            Some(digest) => ExpectedContent::Digest(digest.to_string()),
            None => ExpectedContent::Absent,
        };
        let digest = self.writer.write(&target, &bytes, &expected)?;
        Ok(SaveOutcome { digest, snapshot })
    }

    pub fn history(&self, path: &Path) -> Result<Vec<ConfigSnapshot>, ConfigError> {
        self.history
            .list(path)
            .map_err(|error| ConfigError::Io(error.to_string()))
    }

    /// Text of one snapshot, or `None` when it records that the file did not exist.
    pub fn snapshot_text(&self, path: &Path, id: &str) -> Result<Option<String>, ConfigError> {
        self.history
            .content(path, id)
            .map(|bytes| bytes.map(|bytes| decode(&bytes).0))
            .map_err(|error| ConfigError::Io(error.to_string()))
    }

    /// Put a snapshot back. Restoring a "did not exist" snapshot deletes the
    /// file. The current bytes are snapshotted first, so a restore is itself
    /// undoable.
    pub fn restore(
        &self,
        path: &Path,
        id: &str,
        base: Option<&str>,
    ) -> Result<Option<String>, ConfigError> {
        let target = classify_target(path, &self.policy_roots())
            .map_err(|refusal| ConfigError::Refused(refusal.message().into()))?;
        let content = self
            .history
            .content(path, id)
            .map_err(|error| ConfigError::Io(error.to_string()))?;
        let prior = match self.fs.read(path, false) {
            Ok(bytes) => Some(bytes),
            Err(ct_domain::ports::InstructionReadError::Io(error))
                if error.kind() == std::io::ErrorKind::NotFound =>
            {
                None
            }
            Err(error) => return Err(ConfigError::Refused(error.to_string())),
        };
        let current = prior.as_deref().map(|bytes| self.writer.digest(bytes));
        if current.as_deref() != base {
            return Err(ConfigError::Conflict { current });
        }
        let expected = match base {
            Some(digest) => ExpectedContent::Digest(digest.to_string()),
            None => ExpectedContent::Absent,
        };
        self.history
            .record(path, prior.as_deref(), "restore")
            .map_err(|error| {
                ConfigError::Io(format!(
                    "could not save a snapshot first, so nothing was restored: {error}"
                ))
            })?;
        match content {
            Some(bytes) => Ok(Some(self.writer.write(&target, &bytes, &expected)?)),
            None => {
                self.writer.remove(&target, &expected)?;
                Ok(None)
            }
        }
    }

    pub fn purge_history(&self, path: Option<&Path>) -> Result<usize, ConfigError> {
        self.history
            .purge(path)
            .map_err(|error| ConfigError::Io(error.to_string()))
    }

    pub fn templates(&self) -> Vec<ConfigTemplate> {
        self.layouts
            .iter()
            .flat_map(|binding| binding.layout.templates())
            .collect()
    }

    /// The path and starting text for a template. Nothing is written until
    /// the user saves.
    pub fn instantiate(
        &self,
        template_id: &str,
        project: Option<&Path>,
        name: Option<&str>,
    ) -> Result<(PathBuf, ConfigTemplate), ConfigError> {
        let template = self
            .templates()
            .into_iter()
            .find(|template| template.id == template_id)
            .ok_or_else(|| ConfigError::NotFound(format!("template {template_id}")))?;
        let name = if template.needs_name {
            let name = name.unwrap_or("").trim();
            if !valid_template_name(name) {
                return Err(ConfigError::Refused(
                    "use letters, digits, - and _ only (up to 64 characters)".into(),
                ));
            }
            Some(name.to_string())
        } else {
            None
        };
        let mut relative = template.relative_path.clone();
        let root = if let Some(rest) = relative.strip_prefix("{project}/") {
            let project = project
                .ok_or_else(|| ConfigError::Refused("choose a project folder first".into()))?;
            relative = rest.to_string();
            project.to_path_buf()
        } else {
            let (key, rest) = relative
                .strip_prefix('{')
                .and_then(|text| text.split_once("}/"))
                .map(|(key, rest)| (key.to_string(), rest.to_string()))
                .ok_or_else(|| ConfigError::NotFound("template root".into()))?;
            relative = rest;
            self.roots()
                .into_iter()
                .find(|root| root.key == key)
                .map(|root| PathBuf::from(root.path))
                .ok_or_else(|| ConfigError::NotFound(format!("{key} home folder")))?
        };
        if let Some(name) = &name {
            relative = relative.replace("{name}", name);
        }
        let path = relative.split('/').fold(root, |path, part| path.join(part));
        if let Err(refusal) = classify_target(&path, &self.policy_roots()) {
            return Err(ConfigError::Refused(refusal.message().into()));
        }
        let mut template = template;
        if let Some(name) = &name {
            template.body = template.body.replace("{name}", name);
        }
        Ok((path, template))
    }
}

/// How sessions recorded configuration files for one folder.
///
/// Claude Code records instruction files it loads lazily (`nested_memory`)
/// and skills it uses, with their paths. Files in its startup system prompt
/// and Codex's per-file loading are not recorded, so those files simply have
/// no evidence; that is reported, never inferred.
pub fn config_evidence(
    app: &ContextTrace,
    folder: &Path,
    paths: &[String],
    max_sessions: usize,
    hasher: &dyn ContentHasher,
    reader: &dyn InstructionFileReader,
) -> Vec<ConfigEvidence> {
    let folder_text = folder.display().to_string();
    let sessions: Vec<_> = app
        .list_sessions(&crate::SessionFilter::default())
        .into_iter()
        .filter(|descriptor| {
            descriptor
                .project
                .as_deref()
                .is_some_and(|project| is_under(project, &folder_text))
        })
        .take(max_sessions)
        .collect();
    let mut evidence: Vec<ConfigEvidence> = paths
        .iter()
        .map(|path| ConfigEvidence {
            path: path.clone(),
            sessions_seen: 0,
            sessions_examined: sessions.len() as u32,
            last_session: None,
            last_agent: None,
            last_turn: None,
            last_seen: None,
            recorded_chars: None,
            fingerprint_matches: None,
            invocations: 0,
        })
        .collect();
    let folded: Vec<String> = paths.iter().map(|path| fold(path)).collect();
    for (rank, descriptor) in sessions.iter().enumerate() {
        // Only the newest session is parsed with content analysis: it is the
        // one whose recorded bodies are worth comparing with the disk now.
        let loaded = if rank == 0 {
            app.load_with_content_analysis_in_agent(descriptor.agent, descriptor.id.as_str())
        } else {
            app.load_in_agent(descriptor.agent, descriptor.id.as_str())
        };
        let Ok((session, _)) = loaded else { continue };
        let root = session
            .metadata()
            .working_directory
            .clone()
            .or_else(|| session.metadata().project.clone());
        let mut seen_here = vec![false; paths.len()];
        for event in session.events() {
            let EventKind::ContextInjection {
                mechanism,
                label,
                char_len,
            } = &event.kind
            else {
                continue;
            };
            let is_skill = mechanism.contains("skill");
            if mechanism != "nested_memory" && !is_skill {
                continue;
            }
            let Some(resolved) = ct_domain::local_paths::resolve_local(label, root.as_deref())
            else {
                continue;
            };
            let resolved = fold(&resolved.display().to_string());
            for (index, path) in folded.iter().enumerate() {
                let matches = *path == resolved
                    || (is_skill
                        && Path::new(path)
                            .parent()
                            .is_some_and(|dir| fold(&dir.display().to_string()) == resolved));
                if !matches {
                    continue;
                }
                let entry = &mut evidence[index];
                if is_skill {
                    entry.invocations += 1;
                }
                if !seen_here[index] {
                    seen_here[index] = true;
                    entry.sessions_seen += 1;
                }
                if entry.last_session.is_none()
                    || entry.last_session.as_deref() == Some(descriptor.id.as_str())
                {
                    entry.last_session = Some(descriptor.id.to_string());
                    entry.last_agent = Some(descriptor.agent);
                    entry.last_turn = event.turn.map(|turn| turn.get());
                    entry.last_seen = descriptor.last_activity.map(|time| time.to_rfc3339());
                    entry.recorded_chars = Some(*char_len);
                    if !is_skill {
                        entry.fingerprint_matches =
                            event.content_measurement.and_then(|recorded| {
                                reader.read(Path::new(&paths[index])).ok().map(|bytes| {
                                    hasher.measure(&bytes).fingerprint == recorded.fingerprint
                                })
                            });
                    }
                }
            }
        }
    }
    evidence
}

/// Shown in every write-capable surface: where writes go and what is never written.
pub fn write_disclosure(history_root: &str) -> Vec<String> {
    vec![
        "Session logs, history and credential files are never modified.".into(),
        "Config files are written only when you save, after a check and a diff.".into(),
        format!("The previous version of every saved file is kept in {history_root} (50 per file, 90 days)."),
    ]
}

/// Severity counts for summaries.
pub fn severity_counts(diagnostics: &[ConfigDiagnostic]) -> (usize, usize, usize) {
    let count = |severity| {
        diagnostics
            .iter()
            .filter(|d| d.severity == severity)
            .count()
    };
    (
        count(Severity::Error),
        count(Severity::Warning),
        count(Severity::Info),
    )
}

/// The scope labels used by every interface.
pub fn scope_label(scope: ConfigScope) -> &'static str {
    scope.label()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_endings_and_bom_round_trip() {
        let original = b"\xEF\xBB\xBFa\r\nb\r\n";
        let (text, ending, bom) = decode(original);
        assert_eq!(text, "a\nb\n");
        assert_eq!(ending, LineEnding::Crlf);
        assert!(bom);
        assert_eq!(encode(&text, ending, bom), original);
        let (text, ending, bom) = decode(b"x\ny\n");
        assert_eq!(encode(&text, ending, bom), b"x\ny\n");
    }

    #[test]
    fn only_added_lines_are_scanned() {
        let added = added_lines("a\nb\nb\n", "a\nb\nc\nb\nb\n");
        assert_eq!(added, vec![(3, "c"), (5, "b")]);
    }

    #[test]
    fn template_names_are_plain() {
        assert!(valid_template_name("review-code_2"));
        for bad in ["", "../x", "a/b", ".hidden", "-x", "a b", &"x".repeat(65)] {
            assert!(!valid_template_name(bad), "{bad}");
        }
    }
}
