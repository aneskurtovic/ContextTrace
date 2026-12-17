//! The Config inspector and editor.
//!
//! The webview never names a file to read or write. Discovery (inventory,
//! resolution, a new file from a template) registers every file it reports
//! under an opaque target id, and every later command takes that id. A folder
//! path is accepted only as the starting point of discovery, and only when it
//! is an existing absolute local directory. Writes then pass the workbench's
//! own policy, check, snapshot and digest-guarded atomic replacement.
use super::local_files::local_absolute;
use super::AppState;
use ct_application::config::{
    ConfigDocument, ConfigError, ConfigInventory, ConfigRoot, ConfigWorkbench, SaveCheck,
    SaveOutcome,
};
use ct_domain::config::policy::{classify_target, PolicyRoots, WriteRefusal};
use ct_domain::config::{ArtifactKind, ConfigArtifact, ConfigEvidence, ConfigTemplate};
use ct_domain::ports::ConfigSnapshot;
use ct_domain::AgentKind;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Upper bound on registered targets. Discovery re-registers what it shows,
/// so clearing a full registry costs at most a refresh of an open view.
const MAX_TARGETS: usize = 20_000;
/// The editor holds the whole file; agent config files are small.
const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
const MAX_PROBE_IDS: usize = 64;
const MAX_EVIDENCE_IDS: usize = 500;
const EVIDENCE_SESSIONS: usize = 20;
const VERSION_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Clone, Debug, PartialEq, Eq)]
struct Target {
    path: PathBuf,
    agent: AgentKind,
    kind: ArtifactKind,
}

/// A command failure the view can act on: `conflict` offers the newer
/// version, `blocked` explains what to fix, everything else is shown as is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigFailure {
    pub kind: &'static str,
    pub message: String,
    pub current_digest: Option<String>,
}

impl ConfigFailure {
    fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            current_digest: None,
        }
    }
}

impl From<ConfigError> for ConfigFailure {
    fn from(error: ConfigError) -> Self {
        let message = error.to_string();
        match error {
            ConfigError::Conflict { current } => Self {
                kind: "conflict",
                message,
                current_digest: current,
            },
            ConfigError::Blocked(_) => Self::new("blocked", message),
            ConfigError::Refused(_) => Self::new("refused", message),
            ConfigError::NotFound(_) => Self::new("notFound", message),
            ConfigError::Io(_) => Self::new("io", message),
        }
    }
}

/// Anything the view shows that it may later act on, with its target id.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Registered<T> {
    #[serde(flatten)]
    pub item: T,
    pub target_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryView {
    pub project: Option<String>,
    pub repository_root: Option<String>,
    pub artifacts: Vec<Registered<ConfigArtifact>>,
    pub roots: Vec<ConfigRoot>,
    pub rules_basis: Vec<String>,
    pub history_root: String,
    pub disclosure: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewTarget {
    pub target_id: String,
    pub path: String,
    /// A file is already there; open it rather than starting from the template.
    pub exists: bool,
    pub template: ConfigTemplate,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub target_id: String,
    /// `None` when the file does not exist.
    pub digest: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotText {
    /// `false` when the snapshot records that the file did not exist.
    pub exists: bool,
    pub text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliVersion {
    pub agent: AgentKind,
    pub program: &'static str,
    pub path: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
}

pub struct ConfigState {
    workbench: ConfigWorkbench,
    targets: Mutex<HashMap<String, Target>>,
    versions: Mutex<Option<Vec<CliVersion>>>,
}

impl ConfigState {
    pub fn new() -> Self {
        Self::with_workbench(ct_runtime::config_workbench())
    }

    fn with_workbench(workbench: ConfigWorkbench) -> Self {
        Self {
            workbench,
            targets: Mutex::new(HashMap::new()),
            versions: Mutex::new(None),
        }
    }

    fn targets(&self) -> MutexGuard<'_, HashMap<String, Target>> {
        self.targets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn register(&self, path: &str, agent: AgentKind, kind: ArtifactKind) -> String {
        let id = target_id(path, agent, kind);
        let mut targets = self.targets();
        if targets.len() >= MAX_TARGETS && !targets.contains_key(&id) {
            targets.clear();
        }
        targets.insert(
            id.clone(),
            Target {
                path: PathBuf::from(path),
                agent,
                kind,
            },
        );
        id
    }

    fn target(&self, id: &str) -> Result<Target, ConfigFailure> {
        self.targets().get(id).cloned().ok_or_else(|| {
            ConfigFailure::new(
                "notFound",
                "This file is no longer listed. Refresh the Config view and open it again.",
            )
        })
    }

    pub fn inventory(&self, folder: Option<&str>) -> Result<InventoryView, ConfigFailure> {
        let folder = folder.map(discovery_folder).transpose()?;
        let ConfigInventory {
            project,
            repository_root,
            artifacts,
            roots,
            rules_basis,
            history_root,
        } = self.workbench.inventory(folder.as_deref());
        let artifacts = artifacts
            .into_iter()
            .map(|artifact| Registered {
                target_id: self.register(&artifact.path, artifact.agent, artifact.kind),
                item: artifact,
            })
            .collect();
        Ok(InventoryView {
            project,
            repository_root,
            artifacts,
            roots,
            rules_basis,
            disclosure: ct_application::config::write_disclosure(&history_root),
            history_root,
        })
    }

    /// Each agent's resolved stack, with a target id on every stack entry.
    pub fn resolve(&self, folder: &str) -> Result<Vec<Value>, ConfigFailure> {
        let folder = discovery_folder(folder)?;
        self.workbench
            .resolve_all(&folder)
            .into_iter()
            .map(|resolved| {
                let mut value = serde_json::to_value(&resolved)
                    .map_err(|error| ConfigFailure::new("io", error.to_string()))?;
                if let Some(stack) = value.get_mut("stack").and_then(Value::as_array_mut) {
                    for (entry, original) in stack.iter_mut().zip(&resolved.stack) {
                        let id = self.register(&original.path, resolved.agent, original.kind);
                        entry["targetId"] = Value::String(id);
                    }
                }
                Ok(value)
            })
            .collect()
    }

    pub fn read(&self, id: &str) -> Result<Registered<ConfigDocument>, ConfigFailure> {
        let target = self.target(id)?;
        // A credential file can sit in a stack through an import. It is not
        // configuration, and its contents never reach the webview.
        if classify_target(&target.path, &PolicyRoots::default()) == Err(WriteRefusal::Credentials)
        {
            return Err(ConfigFailure::new(
                "refused",
                WriteRefusal::Credentials.message(),
            ));
        }
        let document = self
            .workbench
            .read(&target.path, target.agent, target.kind)?;
        Ok(Registered {
            item: document,
            target_id: id.to_string(),
        })
    }

    pub fn check(
        &self,
        id: &str,
        text: &str,
        base: Option<&str>,
    ) -> Result<SaveCheck, ConfigFailure> {
        let target = self.target(id)?;
        bounded(text)?;
        Ok(self
            .workbench
            .check(&target.path, target.agent, target.kind, text, base)?)
    }

    pub fn save(
        &self,
        id: &str,
        text: &str,
        base: Option<&str>,
    ) -> Result<SaveOutcome, ConfigFailure> {
        let target = self.target(id)?;
        bounded(text)?;
        Ok(self
            .workbench
            .save(&target.path, target.agent, target.kind, text, base)?)
    }

    pub fn history(&self, id: &str) -> Result<Vec<ConfigSnapshot>, ConfigFailure> {
        Ok(self.workbench.history(&self.target(id)?.path)?)
    }

    pub fn snapshot(&self, id: &str, snapshot: &str) -> Result<SnapshotText, ConfigFailure> {
        let text = self
            .workbench
            .snapshot_text(&self.target(id)?.path, snapshot)?;
        Ok(SnapshotText {
            exists: text.is_some(),
            text,
        })
    }

    pub fn restore(
        &self,
        id: &str,
        snapshot: &str,
        base: Option<&str>,
    ) -> Result<Option<String>, ConfigFailure> {
        Ok(self
            .workbench
            .restore(&self.target(id)?.path, snapshot, base)?)
    }

    pub fn purge(&self, id: Option<&str>) -> Result<usize, ConfigFailure> {
        let path = id
            .map(|id| self.target(id))
            .transpose()?
            .map(|target| target.path);
        Ok(self.workbench.purge_history(path.as_deref())?)
    }

    pub fn templates(&self) -> Vec<ConfigTemplate> {
        self.workbench.templates()
    }

    /// Register where a template would be saved. Nothing is written.
    pub fn instantiate(
        &self,
        template: &str,
        folder: Option<&str>,
        name: Option<&str>,
    ) -> Result<NewTarget, ConfigFailure> {
        let folder = folder.map(discovery_folder).transpose()?;
        let (path, template) = self
            .workbench
            .instantiate(template, folder.as_deref(), name)?;
        let text = path.display().to_string();
        Ok(NewTarget {
            target_id: self.register(&text, template.agent, template.kind),
            exists: path.exists(),
            path: text,
            template,
        })
    }

    pub fn probe(&self, ids: &[String]) -> Result<Vec<ProbeResult>, ConfigFailure> {
        if ids.len() > MAX_PROBE_IDS {
            return Err(ConfigFailure::new(
                "refused",
                "too many files to watch at once",
            ));
        }
        ids.iter()
            .map(|id| {
                let target = self.target(id)?;
                Ok(match self.workbench.current_digest(&target.path) {
                    Ok(digest) => ProbeResult {
                        target_id: id.clone(),
                        digest,
                        error: None,
                    },
                    Err(error) => ProbeResult {
                        target_id: id.clone(),
                        digest: None,
                        error: Some(error.to_string()),
                    },
                })
            })
            .collect()
    }

    pub fn evidence(
        &self,
        app: &ct_application::ContextTrace,
        folder: &str,
        ids: &[String],
    ) -> Result<Vec<Registered<ConfigEvidence>>, ConfigFailure> {
        if ids.len() > MAX_EVIDENCE_IDS {
            return Err(ConfigFailure::new("refused", "too many files at once"));
        }
        let folder = discovery_folder(folder)?;
        let targets = ids
            .iter()
            .map(|id| self.target(id))
            .collect::<Result<Vec<_>, _>>()?;
        let paths: Vec<String> = targets
            .iter()
            .map(|target| target.path.display().to_string())
            .collect();
        let evidence = ct_application::config::config_evidence(
            app,
            &folder,
            &paths,
            EVIDENCE_SESSIONS,
            &ct_runtime::content_hasher(),
            &ct_runtime::instruction_file_reader(),
        );
        Ok(evidence
            .into_iter()
            .zip(ids)
            .map(|(item, id)| Registered {
                item,
                target_id: id.clone(),
            })
            .collect())
    }

    fn reveal_path(&self, id: &str) -> Result<PathBuf, ConfigFailure> {
        let target = self.target(id)?;
        if target.path.exists() {
            return Ok(target.path);
        }
        // A file not created yet: show the nearest folder that exists.
        target
            .path
            .ancestors()
            .skip(1)
            .find(|dir| dir.is_dir())
            .map(Path::to_path_buf)
            .ok_or_else(|| ConfigFailure::new("notFound", "No folder on this path exists yet."))
    }

    fn cli_versions(&self, refresh: bool) -> Vec<CliVersion> {
        let mut cached = self
            .versions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if refresh || cached.is_none() {
            *cached = Some(
                [AgentKind::ClaudeCode, AgentKind::Codex]
                    .into_iter()
                    .map(detect_version)
                    .collect(),
            );
        }
        cached.clone().unwrap_or_default()
    }
}

/// An existing absolute local directory, the only path the webview may send.
fn discovery_folder(text: &str) -> Result<PathBuf, ConfigFailure> {
    if !local_absolute(text) {
        return Err(ConfigFailure::new(
            "refused",
            "Choose an absolute folder on a local drive.",
        ));
    }
    let path = PathBuf::from(text);
    if !path.is_dir() {
        return Err(ConfigFailure::new(
            "notFound",
            "That folder does not exist or cannot be opened.",
        ));
    }
    Ok(path)
}

fn bounded(text: &str) -> Result<(), ConfigFailure> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(ConfigFailure::new(
            "blocked",
            "Not saved: the text is larger than 4 MiB.",
        ));
    }
    Ok(())
}

/// A stable id for one (agent, kind, path). Two independent 64-bit FNV-1a
/// passes make an accidental collision between registered files negligible.
fn target_id(path: &str, agent: AgentKind, kind: ArtifactKind) -> String {
    let folded = path.replace('\\', "/");
    let folded = if cfg!(windows) {
        folded.to_lowercase()
    } else {
        folded
    };
    let key = format!("{agent}\u{0}{kind:?}\u{0}{folded}");
    let fnv = |offset: u64| {
        key.bytes().fold(offset, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01B3)
        })
    };
    format!(
        "cfg-{:016x}{:016x}",
        fnv(0xcbf2_9ce4_8422_2325),
        fnv(0x6c62_272e_07bb_0142)
    )
}

fn detect_version(agent: AgentKind) -> CliVersion {
    let program = super::resume::program(agent);
    let mut result = CliVersion {
        agent,
        program,
        path: None,
        version: None,
        error: None,
    };
    let Some(path) = super::resume::executable(agent) else {
        result.error = Some(format!("{program} was not found on PATH"));
        return result;
    };
    result.path = Some(path.display().to_string());
    match run_version(&path) {
        Ok(version) => result.version = Some(version),
        Err(error) => result.error = Some(error),
    }
    result
}

/// `<cli> --version`, hidden, bounded in time and output.
fn run_version(path: &Path) -> Result<String, String> {
    use std::process::{Command, Stdio};
    if path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ps1"))
    {
        return Err("installed as a PowerShell script; the version was not checked".into());
    }
    let mut command = Command::new(path);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: a version probe must never flash a console.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not run it: {error}"))?;
    let deadline = Instant::now() + VERSION_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("did not answer --version in time".into());
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    let output = child
        .wait_with_output()
        .map_err(|error| error.to_string())?;
    version_line(&String::from_utf8_lossy(&output.stdout))
        .ok_or_else(|| "printed no version".to_string())
}

fn version_line(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(120).collect())
}

#[tauri::command(async)]
pub fn config_inventory(
    folder: Option<String>,
    state: tauri::State<'_, ConfigState>,
) -> Result<InventoryView, ConfigFailure> {
    state.inventory(folder.as_deref())
}

#[tauri::command(async)]
pub fn config_resolve(
    folder: String,
    state: tauri::State<'_, ConfigState>,
) -> Result<Vec<Value>, ConfigFailure> {
    state.resolve(&folder)
}

#[tauri::command(async)]
pub fn config_read(
    target_id: String,
    state: tauri::State<'_, ConfigState>,
) -> Result<Registered<ConfigDocument>, ConfigFailure> {
    state.read(&target_id)
}

#[tauri::command(async)]
pub fn config_check(
    target_id: String,
    text: String,
    base: Option<String>,
    state: tauri::State<'_, ConfigState>,
) -> Result<SaveCheck, ConfigFailure> {
    state.check(&target_id, &text, base.as_deref())
}

#[tauri::command(async)]
pub fn config_save(
    target_id: String,
    text: String,
    base: Option<String>,
    state: tauri::State<'_, ConfigState>,
) -> Result<SaveOutcome, ConfigFailure> {
    state.save(&target_id, &text, base.as_deref())
}

#[tauri::command(async)]
pub fn config_history(
    target_id: String,
    state: tauri::State<'_, ConfigState>,
) -> Result<Vec<ConfigSnapshot>, ConfigFailure> {
    state.history(&target_id)
}

#[tauri::command(async)]
pub fn config_snapshot(
    target_id: String,
    snapshot_id: String,
    state: tauri::State<'_, ConfigState>,
) -> Result<SnapshotText, ConfigFailure> {
    state.snapshot(&target_id, &snapshot_id)
}

#[tauri::command(async)]
pub fn config_restore(
    target_id: String,
    snapshot_id: String,
    base: Option<String>,
    state: tauri::State<'_, ConfigState>,
) -> Result<Option<String>, ConfigFailure> {
    state.restore(&target_id, &snapshot_id, base.as_deref())
}

/// Delete snapshots for one file, or for every file when no id is given.
#[tauri::command(async)]
pub fn config_purge(
    target_id: Option<String>,
    state: tauri::State<'_, ConfigState>,
) -> Result<usize, ConfigFailure> {
    state.purge(target_id.as_deref())
}

#[tauri::command]
pub fn config_templates(state: tauri::State<'_, ConfigState>) -> Vec<ConfigTemplate> {
    state.templates()
}

#[tauri::command(async)]
pub fn config_new(
    template_id: String,
    folder: Option<String>,
    name: Option<String>,
    state: tauri::State<'_, ConfigState>,
) -> Result<NewTarget, ConfigFailure> {
    state.instantiate(&template_id, folder.as_deref(), name.as_deref())
}

#[tauri::command]
pub fn config_reveal(
    app: tauri::AppHandle,
    target_id: String,
    state: tauri::State<'_, ConfigState>,
) -> Result<(), ConfigFailure> {
    use tauri_plugin_opener::OpenerExt;
    let path = state.reveal_path(&target_id)?;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|error| ConfigFailure::new("io", error.to_string()))
}

#[tauri::command(async)]
pub fn config_evidence(
    folder: String,
    target_ids: Vec<String>,
    app_state: tauri::State<'_, AppState>,
    state: tauri::State<'_, ConfigState>,
) -> Result<Vec<Registered<ConfigEvidence>>, ConfigFailure> {
    state.evidence(&app_state.app, &folder, &target_ids)
}

/// Current digests, so the view can notice a file changed outside the editor.
#[tauri::command(async)]
pub fn config_probe(
    target_ids: Vec<String>,
    state: tauri::State<'_, ConfigState>,
) -> Result<Vec<ProbeResult>, ConfigFailure> {
    state.probe(&target_ids)
}

#[tauri::command(async)]
pub fn config_cli_versions(
    refresh: Option<bool>,
    state: tauri::State<'_, ConfigState>,
) -> Vec<CliVersion> {
    state.cli_versions(refresh.unwrap_or(false))
}

/// The native folder picker, opened from Rust so the webview holds no
/// dialog capability. Returns only an existing local folder.
#[tauri::command(async)]
pub fn config_pick_folder(
    app: tauri::AppHandle,
    start: Option<String>,
) -> Result<Option<String>, ConfigFailure> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file().set_title("Choose a project folder");
    if let Some(start) = start.filter(|start| local_absolute(start) && Path::new(start).is_dir()) {
        dialog = dialog.set_directory(start);
    }
    let Some(picked) = dialog.blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|error| ConfigFailure::new("refused", error.to_string()))?;
    discovery_folder(&path.display().to_string()).map(|path| Some(path.display().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _dir: tempfile::TempDir,
        project: PathBuf,
        state: ConfigState,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let home = root.join("home");
        let claude = home.join(".claude");
        let codex = home.join(".codex");
        let project = root.join("work").join("app");
        for path in [&claude, &codex, &project] {
            std::fs::create_dir_all(path).unwrap();
        }
        std::fs::write(claude.join("CLAUDE.md"), "# Personal\n").unwrap();
        std::fs::write(project.join("CLAUDE.md"), "# Project\nUse tabs.\n").unwrap();
        std::fs::write(project.join(".env"), "TOKEN=x\n").unwrap();
        let workbench = ct_runtime::config_workbench_at(
            claude,
            codex,
            home,
            root.join("history"),
            root.to_path_buf(),
        );
        Fixture {
            project,
            state: ConfigState::with_workbench(workbench),
            _dir: dir,
        }
    }

    fn id_for(view: &InventoryView, path: &Path) -> String {
        let wanted = path.display().to_string();
        view.artifacts
            .iter()
            .find(|artifact| {
                artifact.item.path == wanted && artifact.item.agent == AgentKind::ClaudeCode
            })
            .map(|artifact| artifact.target_id.clone())
            .unwrap_or_else(|| panic!("{wanted} not in inventory"))
    }

    #[test]
    fn discovery_accepts_only_existing_local_folders() {
        let fixture = fixture();
        assert!(fixture.state.inventory(Some("relative/folder")).is_err());
        assert!(fixture.state.inventory(Some(r"\\server\share")).is_err());
        let missing = fixture.project.join("missing");
        assert_eq!(
            fixture
                .state
                .inventory(Some(&missing.display().to_string()))
                .unwrap_err()
                .kind,
            "notFound"
        );
        let file = fixture.project.join("CLAUDE.md");
        assert!(fixture.state.resolve(&file.display().to_string()).is_err());
    }

    #[test]
    fn only_registered_ids_reach_files_and_ids_are_stable() {
        let fixture = fixture();
        assert_eq!(
            fixture.state.read("cfg-unknown").unwrap_err().kind,
            "notFound"
        );
        let folder = fixture.project.display().to_string();
        let first = fixture.state.inventory(Some(&folder)).unwrap();
        let second = fixture.state.inventory(Some(&folder)).unwrap();
        let file = fixture.project.join("CLAUDE.md");
        assert_eq!(id_for(&first, &file), id_for(&second, &file));
        let document = fixture.state.read(&id_for(&first, &file)).unwrap();
        assert_eq!(document.item.text, "# Project\nUse tabs.\n");
        // The resolved stack hands out the same ids as the inventory.
        let resolved = fixture.state.resolve(&folder).unwrap();
        let ids: Vec<&str> = resolved
            .iter()
            .flat_map(|agent| agent["stack"].as_array().unwrap())
            .filter_map(|entry| entry["targetId"].as_str())
            .collect();
        assert!(ids.contains(&id_for(&first, &file).as_str()), "{ids:?}");
    }

    #[test]
    fn credential_files_are_never_read_even_when_registered() {
        let fixture = fixture();
        let env = fixture.project.join(".env").display().to_string();
        let id = fixture
            .state
            .register(&env, AgentKind::ClaudeCode, ArtifactKind::Instructions);
        let error = fixture.state.read(&id).unwrap_err();
        assert_eq!(error.kind, "refused");
        assert!(fixture.state.save(&id, "TOKEN=y\n", None).is_err());
        assert_eq!(std::fs::read_to_string(&env).unwrap(), "TOKEN=x\n");
    }

    #[test]
    fn save_round_trip_detects_conflicts_and_restores() {
        let fixture = fixture();
        let folder = fixture.project.display().to_string();
        let file = fixture.project.join("CLAUDE.md");
        let id = id_for(&fixture.state.inventory(Some(&folder)).unwrap(), &file);
        let document = fixture.state.read(&id).unwrap().item;
        let base = document.digest.clone();

        let check = fixture
            .state
            .check(&id, "# Project\nUse spaces.\n", base.as_deref())
            .unwrap();
        assert!(!check.conflict && check.blocked.is_none());
        let saved = fixture
            .state
            .save(&id, "# Project\nUse spaces.\n", base.as_deref())
            .unwrap();
        let probe = fixture.state.probe(std::slice::from_ref(&id)).unwrap();
        assert_eq!(probe[0].digest.as_deref(), Some(saved.digest.as_str()));

        // The stale base is refused with a conflict the view can act on.
        let stale = fixture
            .state
            .save(&id, "# Project\nOverwrite.\n", base.as_deref())
            .unwrap_err();
        assert_eq!(stale.kind, "conflict");
        assert_eq!(stale.current_digest.as_deref(), Some(saved.digest.as_str()));

        let history = fixture.state.history(&id).unwrap();
        assert_eq!(history.len(), 1);
        let snapshot = fixture.state.snapshot(&id, &history[0].id).unwrap();
        assert_eq!(snapshot.text.as_deref(), Some("# Project\nUse tabs.\n"));
        fixture
            .state
            .restore(&id, &history[0].id, Some(&saved.digest))
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "# Project\nUse tabs.\n"
        );
        assert!(fixture.state.purge(Some(&id)).unwrap() >= 1);
        assert!(fixture.state.history(&id).unwrap().is_empty());
    }

    #[test]
    fn new_files_are_registered_but_not_written() {
        let fixture = fixture();
        let folder = fixture.project.display().to_string();
        let template = fixture
            .state
            .templates()
            .into_iter()
            .find(|template| {
                template.needs_name && template.relative_path.starts_with("{project}/")
            })
            .expect("a named project template");
        assert!(fixture
            .state
            .instantiate(&template.id, Some(&folder), Some("../escape"))
            .is_err());
        let created = fixture
            .state
            .instantiate(&template.id, Some(&folder), Some("review"))
            .unwrap();
        assert!(!created.exists);
        assert!(!Path::new(&created.path).exists());
        let document = fixture.state.read(&created.target_id).unwrap().item;
        assert!(!document.exists);
        fixture
            .state
            .save(&created.target_id, &created.template.body, None)
            .unwrap();
        assert!(Path::new(&created.path).is_file());
    }

    #[test]
    fn target_ids_distinguish_agent_kind_and_path() {
        let a = target_id(
            "C:/x/AGENTS.md",
            AgentKind::Codex,
            ArtifactKind::Instructions,
        );
        assert_eq!(
            a,
            target_id(
                "C:/x/AGENTS.md",
                AgentKind::Codex,
                ArtifactKind::Instructions
            )
        );
        assert_ne!(
            a,
            target_id(
                "C:/x/AGENTS.md",
                AgentKind::ClaudeCode,
                ArtifactKind::Instructions
            )
        );
        assert_ne!(
            a,
            target_id("C:/x/AGENTS.md", AgentKind::Codex, ArtifactKind::Rule)
        );
        assert_ne!(
            a,
            target_id(
                "C:/y/AGENTS.md",
                AgentKind::Codex,
                ArtifactKind::Instructions
            )
        );
        assert!(a.starts_with("cfg-") && a.len() == 36);
    }

    #[test]
    fn version_output_keeps_the_first_line_only() {
        assert_eq!(
            version_line("\n  2.1.3 (Claude Code)\nextra\n").as_deref(),
            Some("2.1.3 (Claude Code)")
        );
        assert_eq!(version_line("   \n"), None);
        assert_eq!(version_line(&"x".repeat(500)).unwrap().len(), 120);
    }

    #[cfg(windows)]
    #[test]
    fn version_probe_runs_a_cmd_shim_hidden_and_reads_its_answer() {
        let dir = tempfile::tempdir().unwrap();
        let shim = dir.path().join("agent.cmd");
        std::fs::write(&shim, "@echo off\r\necho 9.9.9 (stub)\r\n").unwrap();
        assert_eq!(run_version(&shim).unwrap(), "9.9.9 (stub)");
        assert!(run_version(&dir.path().join("agent.ps1")).is_err());
    }
}
