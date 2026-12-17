//! Where the Codex CLI keeps configuration, and what it loads for a folder.
//!
//! Rules follow the Codex documentation (AGENTS.md, config reference, skills,
//! rules, subagents) and the `openai/codex` sources as checked on 2026-12-16.
//! See [`RULES_BASIS`]. Codex changes quickly; where behaviour differs between
//! versions the resolver records the assumption in `limitations`.

use crate::config::formats::{
    self, field, json_problem, parse_frontmatter, split_frontmatter, toml_problem,
};
use crate::config::{estimate, read_text};
use ct_domain::config::{
    ArtifactKind, BudgetUnit, ConfigArtifact, ConfigBudget, ConfigDiagnostic, ConfigScope,
    ConfigTemplate, Editability, EffectiveSettings, FileAnalysis, FileFormat, HookEntry,
    LoadStatus, LoadTiming, McpServerEntry, PermissionList, PermissionRule, Presence,
    ResolvedConfig, SecurityChange, SettingValue, Severity, Sharing, StackEntry,
};
use ct_domain::ports::{ConfigFs, ConfigLayout, FsKind, TokenEstimator};
use ct_domain::AgentKind;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use toml_edit::{DocumentMut, Item};

pub const RULES_BASIS: &str = "Codex documentation and openai/codex sources, checked 2026-12-16";
pub const DEFAULT_PROJECT_DOC_MAX_BYTES: u64 = 32 * 1024;

/// Keys Codex ignores in a project's `.codex/config.toml`.
const PROJECT_IGNORED_KEYS: [&str; 6] = [
    "model_provider",
    "notify",
    "profile",
    "otel",
    "project_root_markers",
    "model_providers",
];

const CONFIG_KEYS: [&str; 56] = [
    "model",
    "model_provider",
    "model_providers",
    "model_reasoning_effort",
    "model_reasoning_summary",
    "model_verbosity",
    "model_context_window",
    "model_auto_compact_token_limit",
    "model_auto_compact_token_limit_scope",
    "model_post_turn_compact_threshold_percent",
    "compact_prompt",
    "experimental_compact_prompt_file",
    "approval_policy",
    "sandbox_mode",
    "sandbox_workspace_write",
    "default_permissions",
    "permissions",
    "web_search",
    "project_doc_max_bytes",
    "project_doc_fallback_filenames",
    "project_root_markers",
    "mcp_servers",
    "projects",
    "profile",
    "profiles",
    "features",
    "hooks",
    "notify",
    "developer_instructions",
    "model_instructions_file",
    "skills",
    "agents",
    "shell_environment_policy",
    "history",
    "tui",
    "otel",
    "file_opener",
    "hide_agent_reasoning",
    "show_raw_agent_reasoning",
    "disable_response_storage",
    "preferred_auth_method",
    "forced_login_method",
    "forced_chatgpt_workspace_id",
    "tools",
    "windows_wsl_setup_acknowledged",
    "notice",
    "plugins",
    "marketplaces",
    "sqlite_home",
    "cli_auth_credentials_store",
    "mcp_oauth_credentials_store",
    "chatgpt_base_url",
    "review_model",
    "personality",
    "check_for_update_on_startup",
    "analytics",
];
const APPROVAL_VALUES: [&str; 2] = ["on-request", "never"];
const SANDBOX_VALUES: [&str; 3] = ["read-only", "workspace-write", "danger-full-access"];
const WEB_SEARCH_VALUES: [&str; 4] = ["disabled", "cached", "indexed", "live"];

pub struct CodexConfigLayout {
    home: Option<PathBuf>,
    agents_home: Option<PathBuf>,
    /// `/etc/codex` on Unix; `None` on Windows, which has no admin config layer.
    admin: Option<PathBuf>,
    /// `%ProgramData%\OpenAI\Codex` on Windows.
    requirements_dir: Option<PathBuf>,
    floor: Option<PathBuf>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Trust {
    Trusted,
    Untrusted,
    Unknown,
}

struct TomlLayer {
    path: PathBuf,
    scope: ConfigScope,
    doc: DocumentMut,
}

impl CodexConfigLayout {
    /// Honour `CODEX_HOME` as Codex does.
    pub fn detect() -> Self {
        let user_home = crate::home_dir();
        let home = std::env::var_os("CODEX_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| user_home.as_ref().map(|home| home.join(".codex")));
        Self {
            home,
            agents_home: user_home.as_ref().map(|home| home.join(".agents")),
            admin: (!cfg!(windows)).then(|| PathBuf::from("/etc/codex")),
            requirements_dir: if cfg!(windows) {
                std::env::var_os("ProgramData")
                    .map(|data| PathBuf::from(data).join("OpenAI").join("Codex"))
            } else {
                Some(PathBuf::from("/etc/codex"))
            },
            floor: None,
        }
    }

    pub fn with_paths(home: PathBuf, agents_home: PathBuf) -> Self {
        Self {
            home: Some(home),
            agents_home: Some(agents_home),
            admin: None,
            requirements_dir: None,
            floor: None,
        }
    }

    pub fn with_floor(mut self, floor: PathBuf) -> Self {
        self.floor = Some(floor);
        self
    }

    fn above_floor(&self, path: &Path) -> bool {
        self.floor
            .as_ref()
            .is_none_or(|floor| path.starts_with(floor))
    }

    fn user_config(&self, fs: &dyn ConfigFs) -> Option<DocumentMut> {
        let path = self.home.as_ref()?.join("config.toml");
        read_text(fs, &path)?.parse().ok()
    }

    fn fallback_names(
        &self,
        fs: &dyn ConfigFs,
        diagnostics: Option<&mut Vec<ConfigDiagnostic>>,
    ) -> Vec<String> {
        let Some(doc) = self.user_config(fs) else {
            return Vec::new();
        };
        let names: Vec<String> = doc
            .get("project_doc_fallback_filenames")
            .and_then(Item::as_array)
            .into_iter()
            .flatten()
            .filter_map(|value| value.as_str().map(str::to_string))
            .collect();
        let (valid, invalid): (Vec<String>, Vec<String>) = names
            .into_iter()
            .partition(|name| !name.contains(['/', '\\']));
        if let Some(diagnostics) = diagnostics {
            for name in invalid {
                diagnostics.push(diag(
                    "CT-CFG-113",
                    Severity::Warning,
                    format!("Fallback file name `{name}` contains a path and is ignored"),
                ));
            }
        }
        valid
    }

    fn doc_limit(&self, fs: &dyn ConfigFs) -> u64 {
        self.user_config(fs)
            .and_then(|doc| doc.get("project_doc_max_bytes").and_then(Item::as_integer))
            .map(|value| value.max(0) as u64)
            .unwrap_or(DEFAULT_PROJECT_DOC_MAX_BYTES)
    }

    fn root_markers(&self, fs: &dyn ConfigFs) -> Vec<String> {
        self.user_config(fs)
            .and_then(|doc| {
                doc.get("project_root_markers")
                    .and_then(Item::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|value| value.as_str().map(str::to_string))
                            .collect()
                    })
            })
            .unwrap_or_else(|| vec![".git".to_string()])
    }

    /// The nearest folder at or above `folder` holding a root marker.
    fn project_root(&self, fs: &dyn ConfigFs, folder: &Path) -> Option<PathBuf> {
        let markers = self.root_markers(fs);
        if markers.is_empty() {
            return None;
        }
        folder
            .ancestors()
            .filter(|dir| self.above_floor(dir))
            .find(|dir| {
                markers
                    .iter()
                    .any(|marker| fs.stat(&dir.join(marker)).kind != FsKind::Missing)
            })
            .map(Path::to_path_buf)
    }

    fn trust(&self, fs: &dyn ConfigFs, folder: &Path, root: Option<&Path>) -> Trust {
        let Some(doc) = self.user_config(fs) else {
            return Trust::Unknown;
        };
        let Some(projects) = doc.get("projects").and_then(Item::as_table_like) else {
            return Trust::Unknown;
        };
        let candidates: Vec<String> = root
            .into_iter()
            .chain(folder.ancestors())
            .map(|path| normalize(&path.display().to_string()))
            .collect();
        for candidate in candidates {
            for (key, value) in projects.iter() {
                if normalize(key) == candidate {
                    return match value.get("trust_level").and_then(Item::as_str) {
                        Some("trusted") => Trust::Trusted,
                        Some("untrusted") => Trust::Untrusted,
                        _ => Trust::Unknown,
                    };
                }
            }
        }
        Trust::Unknown
    }

    fn layers(
        &self,
        fs: &dyn ConfigFs,
        folder: &Path,
        root: Option<&Path>,
        trust: Trust,
        diagnostics: &mut Vec<ConfigDiagnostic>,
    ) -> Vec<TomlLayer> {
        let mut candidates: Vec<(PathBuf, ConfigScope)> = Vec::new();
        if trust == Trust::Trusted {
            // Nearest project config first.
            for dir in folder.ancestors() {
                candidates.push((dir.join(".codex").join("config.toml"), ConfigScope::Project));
                if root.is_none_or(|root| dir == root) {
                    break;
                }
            }
        }
        if let Some(home) = &self.home {
            let user = home.join("config.toml");
            if let Some(profile) = read_text(fs, &user)
                .and_then(|text| text.parse::<DocumentMut>().ok())
                .and_then(|doc| {
                    doc.get("profile")
                        .and_then(Item::as_str)
                        .map(str::to_string)
                })
            {
                candidates.push((
                    home.join(format!("{profile}.config.toml")),
                    ConfigScope::User,
                ));
            }
            candidates.push((user, ConfigScope::User));
        }
        if let Some(admin) = &self.admin {
            candidates.push((admin.join("config.toml"), ConfigScope::System));
        }
        let mut seen = HashSet::new();
        candidates
            .into_iter()
            .filter(|(path, _)| seen.insert(path.clone()))
            .filter_map(|(path, scope)| {
                let text = read_text(fs, &path)?;
                match text.strip_prefix('\u{feff}').unwrap_or(&text).parse::<DocumentMut>() {
                    Ok(doc) => Some(TomlLayer { path, scope, doc }),
                    Err(error) => {
                        diagnostics.push(diag("CT-CFG-105", Severity::Error, format!("config.toml is not valid TOML and Codex will refuse to start: {}", error.message())).at(path.display().to_string()));
                        None
                    }
                }
            })
            .collect()
    }
}

fn diag(code: &str, severity: Severity, message: impl Into<String>) -> ConfigDiagnostic {
    ConfigDiagnostic::new(code, severity, message).agent(AgentKind::Codex)
}

fn normalize(path: &str) -> String {
    let path = path
        .trim_start_matches(r"\\?\")
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if cfg!(windows) {
        path.to_ascii_lowercase()
    } else {
        path
    }
}

fn label_under(root: &Path, path: &Path, prefix: &str) -> String {
    let relative = path
        .strip_prefix(root)
        .map(|rest| rest.display().to_string().replace('\\', "/"))
        .unwrap_or_else(|_| path.display().to_string());
    if prefix.is_empty() {
        relative
    } else {
        format!("{prefix}/{relative}")
    }
}

fn format_of(path: &Path) -> FileFormat {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("md") => FileFormat::Markdown,
        Some("json") => FileFormat::Json,
        Some("toml") => FileFormat::Toml,
        Some("rules") => FileFormat::Starlark,
        _ => FileFormat::Text,
    }
}

struct Builder<'a> {
    fs: &'a dyn ConfigFs,
    estimator: &'a dyn TokenEstimator,
}

impl Builder<'_> {
    fn artifact(
        &self,
        kind: ArtifactKind,
        scope: ConfigScope,
        path: &Path,
        label: String,
        timing: LoadTiming,
        placeholder: bool,
    ) -> Option<ConfigArtifact> {
        let stat = self.fs.stat(path);
        let presence = match stat.kind {
            FsKind::Missing if placeholder => Presence::Missing,
            FsKind::Missing => return None,
            FsKind::File => Presence::File {
                bytes: stat.len,
                modified: stat.modified,
            },
            FsKind::Link => Presence::Link {
                target: stat.link_target.clone(),
            },
            FsKind::Dir => Presence::NotRegular,
            FsKind::Other => Presence::Unreadable {
                reason: stat.error.clone().unwrap_or_default(),
            },
        };
        let text = presence
            .exists()
            .then(|| read_text(self.fs, path))
            .flatten();
        let model_text = text.as_deref().map(|text| match kind {
            ArtifactKind::Skill => skill_listing(text, path),
            ArtifactKind::Instructions | ArtifactKind::Command | ArtifactKind::SkillResource => {
                text.to_string()
            }
            _ => String::new(),
        });
        Some(ConfigArtifact {
            agent: AgentKind::Codex,
            kind,
            scope,
            format: format_of(path),
            path: path.display().to_string(),
            label,
            name: None,
            presence: presence.clone(),
            timing,
            sharing: if scope == ConfigScope::User {
                Sharing::Personal
            } else {
                Sharing::Unknown
            },
            editability: match (scope, kind) {
                (ConfigScope::Managed | ConfigScope::System, _)
                | (_, ArtifactKind::ManagedPolicy) => Editability::ReadOnly {
                    reason: "managed or bundled configuration is read-only".into(),
                },
                _ if !presence.exists() => Editability::Creatable,
                _ => Editability::Editable,
            },
            chars: text.as_deref().map(formats::char_count),
            lines: text.as_deref().map(formats::line_count),
            estimated_tokens: model_text
                .filter(|text| !text.is_empty())
                .map(|text| estimate(self.estimator, &text)),
            placeholder: placeholder && !presence.exists(),
        })
    }
}

/// What Codex lists for a skill at startup: its name and location.
fn skill_listing(text: &str, path: &Path) -> String {
    let name = split_frontmatter(text)
        .and_then(|front| parse_frontmatter(&front, &[]).ok())
        .and_then(|fields| field(&fields, "name").map(str::to_string))
        .unwrap_or_default();
    format!("{name}: {}", path.display())
}

fn skills_in(fs: &dyn ConfigFs, root: &Path) -> Vec<(String, PathBuf)> {
    fs.list(root)
        .into_iter()
        .filter(|(name, kind)| *kind == FsKind::Dir && !name.starts_with('.'))
        .map(|(name, _)| (name.clone(), root.join(&name).join("SKILL.md")))
        .filter(|(_, path)| fs.stat(path).is_readable_file())
        .collect()
}

fn files_with_extension(fs: &dyn ConfigFs, dir: &Path, extension: &str) -> Vec<PathBuf> {
    fs.list(dir)
        .into_iter()
        .filter(|(name, kind)| {
            matches!(kind, FsKind::File | FsKind::Link)
                && name.to_ascii_lowercase().ends_with(extension)
        })
        .map(|(name, _)| dir.join(name))
        .collect()
}

/// `prefix_rule(...)` calls in a rules file: (pattern text, decision).
pub fn exec_rules(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("prefix_rule(") {
        let call = &rest[start + "prefix_rule(".len()..];
        let mut depth = 1;
        let mut end = call.len();
        for (index, ch) in call.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = index;
                        break;
                    }
                }
                _ => {}
            }
        }
        let body = &call[..end];
        let pattern = body
            .find("pattern")
            .and_then(|at| body[at..].find('[').map(|open| at + open))
            .and_then(|open| {
                body[open..]
                    .find(']')
                    .map(|close| body[open..=open + close].to_string())
            })
            .unwrap_or_default();
        let decision = body
            .find("decision")
            .and_then(|at| {
                let tail = &body[at..];
                let open = tail.find('"')?;
                let close = tail[open + 1..].find('"')?;
                Some(tail[open + 1..open + 1 + close].to_string())
            })
            .unwrap_or_else(|| "allow".into());
        out.push((pattern, decision));
        rest = &call[end.min(call.len())..];
    }
    out
}

impl ConfigLayout for CodexConfigLayout {
    fn agent(&self) -> AgentKind {
        AgentKind::Codex
    }

    fn rules_basis(&self) -> String {
        RULES_BASIS.into()
    }

    fn roots(&self) -> Vec<(&'static str, PathBuf)> {
        let mut roots = Vec::new();
        if let Some(home) = &self.home {
            roots.push(("codex", home.clone()));
        }
        if let Some(agents) = &self.agents_home {
            roots.push(("agents", agents.clone()));
        }
        roots
    }

    fn extra_instruction_names(&self, fs: &dyn ConfigFs) -> Vec<String> {
        self.fallback_names(fs, None)
    }

    fn discover(
        &self,
        fs: &dyn ConfigFs,
        project: Option<&Path>,
        estimator: &dyn TokenEstimator,
    ) -> Vec<ConfigArtifact> {
        let b = Builder { fs, estimator };
        let mut out = Vec::new();
        match project {
            None => {
                for dir in self.requirements_dir.iter() {
                    out.extend(b.artifact(
                        ArtifactKind::ManagedPolicy,
                        ConfigScope::Managed,
                        &dir.join("requirements.toml"),
                        "requirements.toml".into(),
                        LoadTiming::Settings,
                        false,
                    ));
                    out.extend(b.artifact(
                        ArtifactKind::ManagedPolicy,
                        ConfigScope::Managed,
                        &dir.join("managed_config.toml"),
                        "managed_config.toml".into(),
                        LoadTiming::Settings,
                        false,
                    ));
                }
                if let Some(admin) = &self.admin {
                    out.extend(b.artifact(
                        ArtifactKind::AgentConfig,
                        ConfigScope::System,
                        &admin.join("config.toml"),
                        "/etc/codex/config.toml".into(),
                        LoadTiming::Settings,
                        false,
                    ));
                    for (name, path) in skills_in(fs, &admin.join("skills")) {
                        if let Some(mut artifact) = b.artifact(
                            ArtifactKind::Skill,
                            ConfigScope::System,
                            &path,
                            format!("/etc/codex/skills/{name}"),
                            LoadTiming::StartupMetadata,
                            false,
                        ) {
                            artifact.name = Some(name);
                            out.push(artifact);
                        }
                    }
                }
                let Some(home) = &self.home else { return out };
                for name in ["AGENTS.override.md", "AGENTS.md"] {
                    out.extend(b.artifact(
                        ArtifactKind::Instructions,
                        ConfigScope::User,
                        &home.join(name),
                        format!("~/.codex/{name}"),
                        LoadTiming::Startup,
                        name == "AGENTS.md",
                    ));
                }
                out.extend(b.artifact(
                    ArtifactKind::AgentConfig,
                    ConfigScope::User,
                    &home.join("config.toml"),
                    "~/.codex/config.toml".into(),
                    LoadTiming::Settings,
                    true,
                ));
                out.extend(b.artifact(
                    ArtifactKind::Hooks,
                    ConfigScope::User,
                    &home.join("hooks.json"),
                    "~/.codex/hooks.json".into(),
                    LoadTiming::Settings,
                    false,
                ));
                for path in files_with_extension(fs, home, ".config.toml") {
                    let label = label_under(home, &path, "~/.codex");
                    out.extend(b.artifact(
                        ArtifactKind::AgentConfig,
                        ConfigScope::User,
                        &path,
                        label,
                        LoadTiming::Settings,
                        false,
                    ));
                }
                for path in files_with_extension(fs, &home.join("rules"), ".rules") {
                    out.extend(b.artifact(
                        ArtifactKind::ExecRules,
                        ConfigScope::User,
                        &path,
                        label_under(home, &path, "~/.codex"),
                        LoadTiming::Settings,
                        false,
                    ));
                }
                for path in files_with_extension(fs, &home.join("agents"), ".toml") {
                    if let Some(mut artifact) = b.artifact(
                        ArtifactKind::Subagent,
                        ConfigScope::User,
                        &path,
                        label_under(home, &path, "~/.codex"),
                        LoadTiming::OnDemand,
                        false,
                    ) {
                        artifact.name = path
                            .file_stem()
                            .map(|stem| stem.to_string_lossy().into_owned());
                        out.push(artifact);
                    }
                }
                for path in files_with_extension(fs, &home.join("prompts"), ".md") {
                    if let Some(mut artifact) = b.artifact(
                        ArtifactKind::Command,
                        ConfigScope::User,
                        &path,
                        label_under(home, &path, "~/.codex"),
                        LoadTiming::OnDemand,
                        false,
                    ) {
                        artifact.name = path
                            .file_stem()
                            .map(|stem| stem.to_string_lossy().into_owned());
                        out.push(artifact);
                    }
                }
                let mut skill_roots: Vec<(PathBuf, ConfigScope, String)> = Vec::new();
                if let Some(agents) = &self.agents_home {
                    skill_roots.push((
                        agents.join("skills"),
                        ConfigScope::User,
                        "~/.agents/skills".into(),
                    ));
                }
                skill_roots.push((
                    home.join("skills"),
                    ConfigScope::User,
                    "~/.codex/skills".into(),
                ));
                skill_roots.push((
                    home.join("skills").join(".system"),
                    ConfigScope::System,
                    "~/.codex/skills/.system".into(),
                ));
                for (root, scope, prefix) in skill_roots {
                    for (name, path) in skills_in(fs, &root) {
                        if let Some(mut artifact) = b.artifact(
                            ArtifactKind::Skill,
                            scope,
                            &path,
                            format!("{prefix}/{name}"),
                            LoadTiming::StartupMetadata,
                            false,
                        ) {
                            artifact.name = Some(name);
                            out.push(artifact);
                        }
                    }
                }
            }
            Some(root) => {
                let fallbacks = self.fallback_names(fs, None);
                let mut names = vec!["AGENTS.override.md".to_string(), "AGENTS.md".to_string()];
                names.extend(fallbacks);
                for name in &names {
                    out.extend(b.artifact(
                        ArtifactKind::Instructions,
                        ConfigScope::Project,
                        &root.join(name),
                        name.clone(),
                        LoadTiming::Startup,
                        name == "AGENTS.md",
                    ));
                }
                for folder in crate::config::walk_folders(fs, root, 400) {
                    for name in &names {
                        let path = folder.join(name);
                        out.extend(b.artifact(
                            ArtifactKind::Instructions,
                            ConfigScope::Subdirectory,
                            &path,
                            label_under(root, &path, ""),
                            LoadTiming::Startup,
                            false,
                        ));
                    }
                    for (skill, path) in skills_in(fs, &folder.join(".agents").join("skills")) {
                        if let Some(mut artifact) = b.artifact(
                            ArtifactKind::Skill,
                            ConfigScope::Subdirectory,
                            &path,
                            label_under(root, &path, ""),
                            LoadTiming::StartupMetadata,
                            false,
                        ) {
                            artifact.name = Some(skill);
                            out.push(artifact);
                        }
                    }
                }
                for folder in root
                    .ancestors()
                    .skip(1)
                    .filter(|dir| dir.parent().is_some() && self.above_floor(dir))
                {
                    for name in &names {
                        out.extend(b.artifact(
                            ArtifactKind::Instructions,
                            ConfigScope::Ancestor,
                            &folder.join(name),
                            folder.join(name).display().to_string(),
                            LoadTiming::Startup,
                            false,
                        ));
                    }
                }
                out.extend(b.artifact(
                    ArtifactKind::AgentConfig,
                    ConfigScope::Project,
                    &root.join(".codex").join("config.toml"),
                    ".codex/config.toml".into(),
                    LoadTiming::Settings,
                    true,
                ));
                out.extend(b.artifact(
                    ArtifactKind::Hooks,
                    ConfigScope::Project,
                    &root.join(".codex").join("hooks.json"),
                    ".codex/hooks.json".into(),
                    LoadTiming::Settings,
                    false,
                ));
                for path in files_with_extension(fs, &root.join(".codex").join("rules"), ".rules") {
                    out.extend(b.artifact(
                        ArtifactKind::ExecRules,
                        ConfigScope::Project,
                        &path,
                        label_under(root, &path, ""),
                        LoadTiming::Settings,
                        false,
                    ));
                }
                for path in files_with_extension(fs, &root.join(".codex").join("agents"), ".toml") {
                    if let Some(mut artifact) = b.artifact(
                        ArtifactKind::Subagent,
                        ConfigScope::Project,
                        &path,
                        label_under(root, &path, ""),
                        LoadTiming::OnDemand,
                        false,
                    ) {
                        artifact.name = path
                            .file_stem()
                            .map(|stem| stem.to_string_lossy().into_owned());
                        out.push(artifact);
                    }
                }
                for base in [
                    root.join(".agents").join("skills"),
                    root.join(".codex").join("skills"),
                ] {
                    for (name, path) in skills_in(fs, &base) {
                        if let Some(mut artifact) = b.artifact(
                            ArtifactKind::Skill,
                            ConfigScope::Project,
                            &path,
                            label_under(root, &path, ""),
                            LoadTiming::StartupMetadata,
                            false,
                        ) {
                            artifact.name = Some(name);
                            out.push(artifact);
                        }
                    }
                }
            }
        }
        out
    }

    fn resolve(
        &self,
        fs: &dyn ConfigFs,
        folder: &Path,
        estimator: &dyn TokenEstimator,
    ) -> ResolvedConfig {
        let mut diagnostics = Vec::new();
        let mut stack = Vec::new();
        let mut limitations = vec![
            "Profiles selected with --profile on the command line are not known here.".to_string(),
            "Cloud-managed defaults are not visible on disk.".to_string(),
        ];
        let root = self.project_root(fs, folder);
        let trust = self.trust(fs, folder, root.as_deref());
        if trust == Trust::Unknown {
            limitations.push("This folder has no trust decision in ~/.codex/config.toml; Codex asks on first start. Project config, skills in .codex and rules load only once trusted.".into());
        }
        let fallbacks = self.fallback_names(fs, Some(&mut diagnostics));
        let limit = self.doc_limit(fs);

        // Global instructions: a non-empty override wins; an empty one falls through.
        if let Some(home) = &self.home {
            let override_path = home.join("AGENTS.override.md");
            let base_path = home.join("AGENTS.md");
            let override_text = read_text(fs, &override_path);
            let base_text = read_text(fs, &base_path);
            let override_nonempty = override_text
                .as_deref()
                .is_some_and(|text| !text.trim().is_empty());
            if override_text.is_some() && !override_nonempty && base_text.is_some() {
                diagnostics.push(diag("CT-CFG-103", Severity::Info, "~/.codex/AGENTS.override.md is empty, so Codex falls back to ~/.codex/AGENTS.md").at(override_path.display().to_string()));
            }
            for (path, text, label) in [
                (
                    &override_path,
                    &override_text,
                    "~/.codex/AGENTS.override.md",
                ),
                (&base_path, &base_text, "~/.codex/AGENTS.md"),
            ] {
                let Some(text) = text else { continue };
                let wins = if path == &override_path {
                    override_nonempty
                } else {
                    !override_nonempty && !text.trim().is_empty()
                };
                let status = if wins {
                    LoadStatus::Loaded
                } else if path == &base_path && override_nonempty {
                    LoadStatus::Shadowed {
                        by: "~/.codex/AGENTS.override.md".into(),
                    }
                } else {
                    LoadStatus::Ignored {
                        reason: "empty".into(),
                    }
                };
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label: label.into(),
                    kind: ArtifactKind::Instructions,
                    scope: ConfigScope::User,
                    timing: if status.loads() {
                        LoadTiming::Startup
                    } else {
                        LoadTiming::NotLoaded
                    },
                    estimated_tokens: if status.loads() {
                        estimate(estimator, text)
                    } else {
                        0
                    },
                    counted_bytes: 0,
                    status,
                    depth: 0,
                    imports: Vec::new(),
                });
            }
        }

        // Project chain: root first, one file per folder, combined byte budget.
        let chain: Vec<PathBuf> = match &root {
            Some(root) => {
                let mut dirs: Vec<PathBuf> = folder
                    .ancestors()
                    .take_while(|dir| dir.starts_with(root))
                    .map(Path::to_path_buf)
                    .collect();
                dirs.reverse();
                dirs
            }
            None => vec![folder.to_path_buf()],
        };
        let mut names = vec!["AGENTS.override.md".to_string(), "AGENTS.md".to_string()];
        names.extend(fallbacks.iter().cloned());
        let mut used = 0u64;
        let mut truncated_or_dropped = Vec::new();
        if limit == 0 {
            diagnostics.push(diag(
                "CT-CFG-118",
                Severity::Info,
                "project_doc_max_bytes is 0, so Codex loads no project AGENTS.md files",
            ));
        }
        for dir in &chain {
            let present: Vec<(String, PathBuf)> = names
                .iter()
                .map(|name| (name.clone(), dir.join(name)))
                .filter(|(_, path)| fs.stat(path).is_readable_file())
                .collect();
            let Some((winner_name, winner)) = present.first().cloned() else {
                continue;
            };
            let label_of = |path: &Path| match &root {
                Some(root) => label_under(root, path, ""),
                None => path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            };
            let text = read_text(fs, &winner).unwrap_or_default();
            let bytes = text.len() as u64;
            let status = if trust == Trust::Untrusted {
                LoadStatus::Ignored {
                    reason: "this project is marked untrusted".into(),
                }
            } else if limit == 0 {
                LoadStatus::Ignored {
                    reason: "project_doc_max_bytes is 0".into(),
                }
            } else if text.trim().is_empty() {
                if winner_name == "AGENTS.override.md" && present.len() > 1 {
                    diagnostics.push(diag("CT-CFG-102", Severity::Warning, format!("An empty AGENTS.override.md hides {} in this folder. Unlike the global file, an empty project override does not fall through.", present[1].0)).at(winner.display().to_string()));
                }
                LoadStatus::Ignored {
                    reason: "empty".into(),
                }
            } else if used >= limit {
                truncated_or_dropped.push(label_of(&winner));
                LoadStatus::Dropped {
                    reason: format!(
                        "project_doc_max_bytes ({limit} bytes) already used by folders above"
                    ),
                }
            } else if used + bytes > limit {
                let kept = limit - used;
                truncated_or_dropped.push(label_of(&winner));
                LoadStatus::Truncated { kept_bytes: kept }
            } else {
                LoadStatus::Loaded
            };
            let counted = match &status {
                LoadStatus::Loaded => bytes,
                LoadStatus::Truncated { kept_bytes } => *kept_bytes,
                _ => 0,
            };
            used += counted;
            let kept_text: String = match &status {
                LoadStatus::Truncated { kept_bytes } => {
                    let mut end = *kept_bytes as usize;
                    while !text.is_char_boundary(end) {
                        end -= 1;
                    }
                    text[..end].to_string()
                }
                LoadStatus::Loaded => text.clone(),
                _ => String::new(),
            };
            let scope = if dir == folder || root.as_deref() == Some(dir.as_path()) {
                ConfigScope::Project
            } else {
                ConfigScope::Ancestor
            };
            stack.push(StackEntry {
                path: winner.display().to_string(),
                label: label_of(&winner),
                kind: ArtifactKind::Instructions,
                scope,
                timing: if status.loads() {
                    LoadTiming::Startup
                } else {
                    LoadTiming::NotLoaded
                },
                estimated_tokens: estimate(estimator, &kept_text),
                counted_bytes: counted,
                status,
                depth: 0,
                imports: Vec::new(),
            });
            for (name, path) in present.iter().skip(1) {
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label: label_of(path),
                    kind: ArtifactKind::Instructions,
                    scope,
                    timing: LoadTiming::NotLoaded,
                    status: LoadStatus::Shadowed {
                        by: winner_name.clone(),
                    },
                    counted_bytes: 0,
                    estimated_tokens: 0,
                    depth: 0,
                    imports: Vec::new(),
                });
                let _ = name;
            }
        }
        if !truncated_or_dropped.is_empty() {
            diagnostics.push(diag(
                "CT-CFG-101",
                Severity::Warning,
                format!(
                    "Project AGENTS.md files total more than project_doc_max_bytes ({limit} bytes). Codex reads from the project root down, so the most specific files lose out: {}",
                    truncated_or_dropped.join(", ")
                ),
            ));
        }
        if trust == Trust::Untrusted {
            diagnostics.push(diag("CT-CFG-104", Severity::Warning, "This project is marked untrusted, so Codex ignores its AGENTS.md files, project config, project skills and rules"));
        }

        // Skills: repo (.agents/skills from cwd up to root, .codex/skills when
        // trusted), then user, system and admin. Same names are not merged.
        let layers = self.layers(fs, folder, root.as_deref(), trust, &mut diagnostics);
        let disabled = disabled_skills(&layers);
        let mut skill_roots: Vec<(PathBuf, ConfigScope)> = Vec::new();
        for dir in folder.ancestors() {
            skill_roots.push((
                dir.join(".agents").join("skills"),
                if dir == folder {
                    ConfigScope::Project
                } else {
                    ConfigScope::Ancestor
                },
            ));
            if root.as_deref().is_none_or(|root| dir == root) {
                break;
            }
        }
        if trust == Trust::Trusted {
            skill_roots.push((
                root.clone()
                    .unwrap_or_else(|| folder.to_path_buf())
                    .join(".codex")
                    .join("skills"),
                ConfigScope::Project,
            ));
        }
        if let Some(agents) = &self.agents_home {
            skill_roots.push((agents.join("skills"), ConfigScope::User));
        }
        if let Some(home) = &self.home {
            skill_roots.push((home.join("skills"), ConfigScope::User));
            skill_roots.push((home.join("skills").join(".system"), ConfigScope::System));
        }
        if let Some(admin) = &self.admin {
            skill_roots.push((admin.join("skills"), ConfigScope::System));
        }
        let mut names_seen: BTreeMap<String, usize> = BTreeMap::new();
        for (skill_root, scope) in skill_roots {
            for (folder_name, path) in skills_in(fs, &skill_root) {
                let text = read_text(fs, &path).unwrap_or_default();
                let declared = split_frontmatter(&text)
                    .and_then(|front| parse_frontmatter(&front, &[]).ok())
                    .and_then(|fields| field(&fields, "name").map(str::to_string))
                    .unwrap_or_else(|| folder_name.clone());
                *names_seen.entry(declared.clone()).or_default() += 1;
                if self
                    .home
                    .as_ref()
                    .is_some_and(|home| skill_root == home.join("skills"))
                {
                    diagnostics.push(diag("CT-CFG-112", Severity::Info, format!("Skill `{declared}` is in ~/.codex/skills, a deprecated location; ~/.agents/skills is current")).at(path.display().to_string()));
                }
                let is_disabled = disabled.iter().any(|item| {
                    item == &declared || normalize(item) == normalize(&path.display().to_string())
                });
                let listing = skill_listing(&text, &path);
                let status = if is_disabled {
                    LoadStatus::Ignored {
                        reason: "disabled in [[skills.config]]".into(),
                    }
                } else {
                    LoadStatus::Loaded
                };
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label: declared,
                    kind: ArtifactKind::Skill,
                    scope,
                    timing: LoadTiming::StartupMetadata,
                    estimated_tokens: if status.loads() {
                        estimate(estimator, &listing)
                    } else {
                        0
                    },
                    counted_bytes: listing.len() as u64,
                    status,
                    depth: 0,
                    imports: Vec::new(),
                });
            }
        }
        for (name, count) in names_seen.iter().filter(|(_, count)| **count > 1) {
            diagnostics.push(diag("CT-CFG-114", Severity::Info, format!("{count} skills are named `{name}`; Codex lists all of them, which can confuse selection")));
        }
        limitations.push("Codex 0.176 and later list skill names and locations at startup; older versions also listed descriptions.".into());

        let settings = self.effective_settings(fs, folder, &layers, &mut diagnostics);
        let budgets = vec![
            ConfigBudget {
                label: "Project AGENTS.md".into(),
                used,
                limit: Some(limit),
                unit: BudgetUnit::Bytes,
                detail: "project_doc_max_bytes is one budget across every project AGENTS.md, filled from the project root down. The global file is not counted.".into(),
            },
            ConfigBudget {
                label: "Loaded at startup".into(),
                used: stack.iter().filter(|entry| entry.status.loads() && matches!(entry.timing, LoadTiming::Startup | LoadTiming::StartupMetadata)).map(|entry| entry.estimated_tokens).sum(),
                limit: None,
                unit: BudgetUnit::Tokens,
                detail: "Estimated tokens of the global and project AGENTS.md text and the skill list.".into(),
            },
        ];
        ResolvedConfig {
            agent: AgentKind::Codex,
            folder: folder.display().to_string(),
            project_root: root.map(|root| root.display().to_string()),
            stack,
            budgets,
            settings,
            diagnostics,
            rules_basis: RULES_BASIS.into(),
            limitations,
        }
    }

    fn analyze(&self, kind: ArtifactKind, path: &Path, text: &str) -> FileAnalysis {
        let mut analysis = FileAnalysis {
            syntax_ok: true,
            ..FileAnalysis::default()
        };
        let at = |code: &str, severity, message: String| {
            diag(code, severity, message).at(path.display().to_string())
        };
        match format_of(path) {
            FileFormat::Toml => {
                if let Some(problem) = toml_problem(text) {
                    analysis.syntax_ok = false;
                    let mut diagnostic = at(
                        "CT-CFG-105",
                        Severity::Error,
                        format!("Invalid TOML: {}", problem.message),
                    );
                    if let Some(line) = problem.line {
                        diagnostic = diagnostic.line(line);
                    }
                    analysis.diagnostics.push(diagnostic);
                    return analysis;
                }
                let doc: DocumentMut = text
                    .strip_prefix('\u{feff}')
                    .unwrap_or(text)
                    .parse()
                    .unwrap_or_default();
                if kind == ArtifactKind::Subagent {
                    for key in ["name", "description", "developer_instructions"] {
                        if doc
                            .get(key)
                            .and_then(Item::as_str)
                            .is_none_or(str::is_empty)
                        {
                            analysis.diagnostics.push(at(
                                "CT-CFG-116",
                                Severity::Warning,
                                format!("Custom agents need `{key}`"),
                            ));
                        }
                    }
                    for key in [
                        "sandbox_mode",
                        "approval_policy",
                        "model_provider",
                        "mcp_servers",
                    ] {
                        if doc.get(key).is_some() {
                            analysis.diagnostics.push(at(
                                "CT-CFG-116",
                                Severity::Warning,
                                format!("A custom agent cannot override `{key}`; it is ignored"),
                            ));
                        }
                    }
                } else {
                    // A `.codex` folder that is not Codex's own home is a project's.
                    let project = path
                        .parent()
                        .and_then(Path::file_name)
                        .is_some_and(|name| name == ".codex")
                        && self.home.as_deref().is_none_or(|home| {
                            normalize(&home.display().to_string())
                                != normalize(&path.parent().unwrap_or(path).display().to_string())
                        });
                    analysis.diagnostics.extend(
                        check_config(&doc, project)
                            .into_iter()
                            .map(|(code, severity, message)| at(code, severity, message)),
                    );
                }
            }
            FileFormat::Json => {
                if let Some(problem) = json_problem(text) {
                    analysis.syntax_ok = false;
                    let mut diagnostic = at(
                        "CT-CFG-105",
                        Severity::Error,
                        format!("Invalid JSON: {}", problem.message),
                    );
                    if let Some(line) = problem.line {
                        diagnostic = diagnostic.line(line);
                    }
                    analysis.diagnostics.push(diagnostic);
                }
            }
            FileFormat::Markdown => {
                if kind == ArtifactKind::Skill {
                    match split_frontmatter(text).map(|front| {
                        parse_frontmatter(&front, &["name", "description", "metadata"])
                    }) {
                        None => analysis.diagnostics.push(at(
                            "CT-CFG-111",
                            Severity::Warning,
                            "SKILL.md needs YAML frontmatter with `name` and `description`".into(),
                        )),
                        Some(Err(problem)) => {
                            let mut diagnostic = at(
                                "CT-CFG-111",
                                Severity::Warning,
                                format!("Invalid frontmatter YAML: {}", problem.message),
                            );
                            if let Some(line) = problem.line {
                                diagnostic = diagnostic.line(line);
                            }
                            analysis.diagnostics.push(diagnostic);
                        }
                        Some(Ok(fields)) => {
                            for key in ["name", "description"] {
                                if field(&fields, key).is_none_or(str::is_empty) {
                                    analysis.diagnostics.push(at(
                                        "CT-CFG-111",
                                        Severity::Warning,
                                        format!("Codex requires `{key}` in SKILL.md"),
                                    ));
                                }
                            }
                            if field(&fields, "name").is_some_and(|name| name.chars().count() > 64)
                            {
                                analysis.diagnostics.push(at(
                                    "CT-CFG-111",
                                    Severity::Warning,
                                    "Skill names are limited to 64 characters".into(),
                                ));
                            }
                            analysis.frontmatter = Some(fields);
                        }
                    }
                } else if kind == ArtifactKind::Command {
                    analysis.diagnostics.push(at(
                        "CT-CFG-115",
                        Severity::Info,
                        "Custom prompts are deprecated in favour of skills".into(),
                    ));
                    if let Some(front) = split_frontmatter(text) {
                        if let Ok(fields) =
                            parse_frontmatter(&front, &["description", "argument-hint"])
                        {
                            analysis.frontmatter = Some(fields);
                        }
                    }
                }
            }
            FileFormat::Starlark => {
                let balanced = text.matches('(').count() == text.matches(')').count()
                    && text.matches('[').count() == text.matches(']').count();
                if !balanced {
                    analysis.diagnostics.push(at("CT-CFG-117", Severity::Warning, "Brackets do not balance; check with `codex execpolicy check --rules <file>`".into()));
                }
                for (_, decision) in exec_rules(text) {
                    if !matches!(decision.as_str(), "allow" | "prompt" | "forbidden") {
                        analysis.diagnostics.push(at(
                            "CT-CFG-117",
                            Severity::Warning,
                            format!(
                                "Unknown decision `{decision}`; use allow, prompt or forbidden"
                            ),
                        ));
                    }
                }
            }
            FileFormat::Text => {}
        }
        analysis.loaded_chars = formats::char_count(text);
        analysis
    }

    fn security_changes(
        &self,
        kind: ArtifactKind,
        before: &str,
        after: &str,
    ) -> Vec<SecurityChange> {
        let mut changes = Vec::new();
        match kind {
            ArtifactKind::AgentConfig => {
                let parse = |text: &str| {
                    text.strip_prefix('\u{feff}')
                        .unwrap_or(text)
                        .parse::<DocumentMut>()
                        .unwrap_or_default()
                };
                let (old, new) = (parse(before), parse(after));
                let value = |doc: &DocumentMut, key: &str| doc.get(key).map(formats::render_toml);
                if value(&new, "approval_policy") != value(&old, "approval_policy")
                    && value(&new, "approval_policy").is_some_and(|v| v.contains("never"))
                {
                    changes.push(SecurityChange {
                        area: "Approvals".into(),
                        description:
                            "Codex will run commands without asking (approval_policy = \"never\")"
                                .into(),
                    });
                }
                if value(&new, "sandbox_mode") != value(&old, "sandbox_mode")
                    && value(&new, "sandbox_mode").is_some_and(|v| v.contains("danger-full-access"))
                {
                    changes.push(SecurityChange {
                        area: "Sandbox".into(),
                        description: "Removes the sandbox (danger-full-access)".into(),
                    });
                }
                let network = |doc: &DocumentMut| {
                    doc.get("sandbox_workspace_write")
                        .and_then(|table| table.get("network_access"))
                        .and_then(Item::as_bool)
                };
                if network(&new) == Some(true) && network(&old) != Some(true) {
                    changes.push(SecurityChange {
                        area: "Sandbox".into(),
                        description: "Allows network access inside the sandbox".into(),
                    });
                }
                let servers = |doc: &DocumentMut| -> BTreeMap<String, String> {
                    doc.get("mcp_servers")
                        .and_then(Item::as_table_like)
                        .map(|table| {
                            table
                                .iter()
                                .map(|(name, server)| {
                                    (
                                        name.to_string(),
                                        format!(
                                            "{} {} {}",
                                            server
                                                .get("command")
                                                .map(formats::render_toml)
                                                .unwrap_or_default(),
                                            server
                                                .get("args")
                                                .map(formats::render_toml)
                                                .unwrap_or_default(),
                                            server
                                                .get("url")
                                                .map(formats::render_toml)
                                                .unwrap_or_default()
                                        ),
                                    )
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                };
                let (old_servers, new_servers) = (servers(&old), servers(&new));
                for (name, target) in &new_servers {
                    if old_servers.get(name) != Some(target) {
                        changes.push(SecurityChange {
                            area: "MCP".into(),
                            description: format!(
                                "Server `{name}` runs or connects to `{}`",
                                target.trim()
                            ),
                        });
                    }
                }
                for key in ["notify", "hooks", "shell_environment_policy"] {
                    if value(&new, key) != value(&old, key) && value(&new, key).is_some() {
                        changes.push(SecurityChange {
                            area: "Commands".into(),
                            description: format!(
                                "`{key}` changes what Codex runs or passes to commands"
                            ),
                        });
                    }
                }
                let trusted = |doc: &DocumentMut| -> BTreeSet<String> {
                    doc.get("projects")
                        .and_then(Item::as_table_like)
                        .map(|projects| {
                            projects
                                .iter()
                                .filter(|(_, value)| {
                                    value.get("trust_level").and_then(Item::as_str)
                                        == Some("trusted")
                                })
                                .map(|(key, _)| key.to_string())
                                .collect()
                        })
                        .unwrap_or_default()
                };
                for project in trusted(&new).difference(&trusted(&old)) {
                    changes.push(SecurityChange {
                        area: "Trust".into(),
                        description: format!(
                            "Trusts `{project}`, enabling its project config, skills and rules"
                        ),
                    });
                }
            }
            ArtifactKind::ExecRules => {
                let allows = |text: &str| -> BTreeSet<String> {
                    exec_rules(text)
                        .into_iter()
                        .filter(|(_, decision)| decision == "allow")
                        .map(|(pattern, _)| pattern)
                        .collect()
                };
                for pattern in allows(after).difference(&allows(before)) {
                    changes.push(SecurityChange {
                        area: "Exec rules".into(),
                        description: format!("Allows `{pattern}` without asking"),
                    });
                }
            }
            ArtifactKind::Hooks if before != after => {
                changes.push(SecurityChange {
                    area: "Hooks".into(),
                    description: "Changes the commands Codex hooks run".into(),
                });
            }
            _ => {}
        }
        changes
    }

    fn templates(&self) -> Vec<ConfigTemplate> {
        let template = |id: &str,
                        kind,
                        scope,
                        label: &str,
                        relative_path: &str,
                        needs_name: bool,
                        body: &str| ConfigTemplate {
            id: id.into(),
            agent: AgentKind::Codex,
            kind,
            scope,
            label: label.into(),
            relative_path: relative_path.into(),
            needs_name,
            body: body.into(),
        };
        vec![
            template("codex-project-agents", ArtifactKind::Instructions, ConfigScope::Project, "Project AGENTS.md", "{project}/AGENTS.md", false,
                "# AGENTS.md\n\n## Build and test\n\n- \n\n## Conventions\n\n- \n"),
            template("codex-project-override", ArtifactKind::Instructions, ConfigScope::Project, "AGENTS.override.md", "{project}/AGENTS.override.md", false,
                "# Overrides AGENTS.md in this folder\n\n- \n"),
            template("codex-user-agents", ArtifactKind::Instructions, ConfigScope::User, "Global AGENTS.md", "{codex}/AGENTS.md", false,
                "# Instructions for every project\n\n- \n"),
            template("codex-project-skill", ArtifactKind::Skill, ConfigScope::Project, "Skill", "{project}/.agents/skills/{name}/SKILL.md", true,
                "---\nname: {name}\ndescription: What this skill does and when Codex should use it.\n---\n\n# {name}\n"),
            template("codex-user-skill", ArtifactKind::Skill, ConfigScope::User, "Personal skill", "{agents}/skills/{name}/SKILL.md", true,
                "---\nname: {name}\ndescription: What this skill does and when Codex should use it.\n---\n\n# {name}\n"),
            template("codex-project-config", ArtifactKind::AgentConfig, ConfigScope::Project, "Project config.toml", "{project}/.codex/config.toml", false,
                "# Loaded only when this project is trusted.\n# model = \"\"\n# model_reasoning_effort = \"medium\"\n"),
            template("codex-rules", ArtifactKind::ExecRules, ConfigScope::Project, "Exec rules", "{project}/.codex/rules/{name}.rules", true,
                "# Restart Codex after changing rules.\nprefix_rule(\n    pattern = [\"npm\", \"test\"],\n    decision = \"allow\",\n    justification = \"Tests are safe to run\",\n)\n"),
            template("codex-agent", ArtifactKind::Subagent, ConfigScope::Project, "Custom agent", "{project}/.codex/agents/{name}.toml", true,
                "name = \"{name}\"\ndescription = \"When Codex should use this agent\"\ndeveloper_instructions = \"\"\"\nDescribe the agent's role.\n\"\"\"\n"),
        ]
    }
}

impl CodexConfigLayout {
    fn effective_settings(
        &self,
        fs: &dyn ConfigFs,
        _folder: &Path,
        layers: &[TomlLayer],
        diagnostics: &mut Vec<ConfigDiagnostic>,
    ) -> EffectiveSettings {
        let mut settings = EffectiveSettings::default();
        let mut seen_keys = HashSet::new();
        let mut seen_servers = HashSet::new();
        for layer in layers {
            let source = layer.path.display().to_string();
            for (key, item) in layer.doc.iter() {
                if layer.scope == ConfigScope::Project && PROJECT_IGNORED_KEYS.contains(&key) {
                    diagnostics.push(
                        diag(
                            "CT-CFG-110",
                            Severity::Warning,
                            format!("`{key}` is ignored in a project config.toml"),
                        )
                        .at(source.clone()),
                    );
                    continue;
                }
                match key {
                    "mcp_servers" => {
                        for (name, server) in item
                            .as_table_like()
                            .into_iter()
                            .flat_map(|table| table.iter())
                        {
                            let overridden = !seen_servers.insert(name.to_string());
                            let target = server
                                .get("url")
                                .and_then(Item::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| {
                                    let command =
                                        server.get("command").and_then(Item::as_str).unwrap_or("");
                                    let args: Vec<String> = server
                                        .get("args")
                                        .and_then(Item::as_array)
                                        .into_iter()
                                        .flatten()
                                        .filter_map(|value| value.as_str().map(str::to_string))
                                        .collect();
                                    if args.is_empty() {
                                        command.to_string()
                                    } else {
                                        format!("{command} {}", args.join(" "))
                                    }
                                });
                            let mut env_keys: Vec<String> = server
                                .get("env")
                                .and_then(Item::as_table_like)
                                .map(|env| env.iter().map(|(key, _)| key.to_string()).collect())
                                .unwrap_or_default();
                            env_keys.extend(
                                server
                                    .get("env_vars")
                                    .and_then(Item::as_array)
                                    .into_iter()
                                    .flatten()
                                    .filter_map(|value| value.as_str().map(str::to_string)),
                            );
                            settings.mcp_servers.push(McpServerEntry {
                                agent: AgentKind::Codex,
                                name: name.to_string(),
                                transport: if server.get("url").is_some() {
                                    "http".into()
                                } else {
                                    "stdio".into()
                                },
                                target,
                                enabled: server
                                    .get("enabled")
                                    .and_then(Item::as_bool)
                                    .unwrap_or(true),
                                source: source.clone(),
                                scope: layer.scope,
                                env_keys,
                                overridden,
                            });
                        }
                    }
                    "projects" | "profiles" | "skills" | "agents" | "model_providers"
                    | "marketplaces" | "plugins" => {}
                    "hooks" => collect_hooks(&mut settings.hooks, item, &source, layer.scope),
                    "developer_instructions" => {
                        let chars = item.as_str().map_or(0, |text| text.chars().count());
                        push_setting(
                            &mut settings,
                            &mut seen_keys,
                            key,
                            format!("({chars} characters)"),
                            &source,
                            layer.scope,
                        );
                    }
                    _ => match item.as_table_like() {
                        Some(table) if !item.is_inline_table() => {
                            for (sub, value) in table.iter() {
                                push_setting(
                                    &mut settings,
                                    &mut seen_keys,
                                    &format!("{key}.{sub}"),
                                    formats::render_toml(value),
                                    &source,
                                    layer.scope,
                                );
                            }
                        }
                        _ => push_setting(
                            &mut settings,
                            &mut seen_keys,
                            key,
                            formats::render_toml(item),
                            &source,
                            layer.scope,
                        ),
                    },
                }
            }
        }
        // Exec rules become the permission view; hooks.json adds to hooks.
        let mut rule_files: Vec<(PathBuf, ConfigScope)> = Vec::new();
        for layer in layers {
            if let Some(dir) = layer.path.parent() {
                for path in files_with_extension(fs, &dir.join("rules"), ".rules") {
                    rule_files.push((path, layer.scope));
                }
                let hooks = dir.join("hooks.json");
                if let Some(Ok(value)) = read_text(fs, &hooks)
                    .map(|text| serde_json::from_str::<serde_json::Value>(&text))
                {
                    collect_json_hooks(
                        &mut settings.hooks,
                        &value,
                        &hooks.display().to_string(),
                        layer.scope,
                    );
                }
            }
        }
        let mut seen_rule_files = HashSet::new();
        for (path, scope) in rule_files {
            if !seen_rule_files.insert(path.clone()) {
                continue;
            }
            for (pattern, decision) in exec_rules(&read_text(fs, &path).unwrap_or_default()) {
                settings.permissions.push(PermissionRule {
                    list: match decision.as_str() {
                        "forbidden" => PermissionList::Deny,
                        "prompt" => PermissionList::Ask,
                        _ => PermissionList::Allow,
                    },
                    rule: pattern,
                    source: path.display().to_string(),
                    scope,
                });
            }
        }
        let active = |key: &str| {
            settings
                .values
                .iter()
                .find(|value| value.key == key && !value.overridden)
                .map(|value| value.value.trim_matches('"').to_string())
        };
        if let Some(policy) = active("approval_policy") {
            if matches!(policy.as_str(), "untrusted" | "on-failure") {
                diagnostics.push(diag("CT-CFG-107", Severity::Warning, format!("approval_policy = \"{policy}\" is deprecated or unsupported; use on-request or never")));
            }
        }
        if active("sandbox_mode").is_some() && active("default_permissions").is_some() {
            diagnostics.push(diag(
                "CT-CFG-108",
                Severity::Warning,
                "sandbox_mode and default_permissions cannot be combined",
            ));
        }
        settings
    }
}

fn push_setting(
    settings: &mut EffectiveSettings,
    seen: &mut HashSet<String>,
    key: &str,
    value: String,
    source: &str,
    scope: ConfigScope,
) {
    let overridden = !seen.insert(key.to_string());
    settings.values.push(SettingValue {
        key: key.to_string(),
        value,
        source: source.to_string(),
        scope,
        locked: matches!(scope, ConfigScope::Managed),
        overridden,
    });
}

fn collect_hooks(hooks: &mut Vec<HookEntry>, item: &Item, source: &str, scope: ConfigScope) {
    let Some(table) = item.as_table_like() else {
        return;
    };
    for (event, groups) in table.iter() {
        let Some(groups) = groups
            .as_array_of_tables()
            .map(|array| array.iter().map(|t| t.to_string()).collect::<Vec<_>>())
            .or_else(|| {
                groups
                    .as_array()
                    .map(|array| array.iter().map(|v| v.to_string()).collect())
            })
        else {
            continue;
        };
        for group in groups {
            hooks.push(HookEntry {
                event: event.to_string(),
                matcher: None,
                handler: "command".into(),
                target: group.trim().chars().take(200).collect(),
                source: source.to_string(),
                scope,
            });
        }
    }
}

fn collect_json_hooks(
    hooks: &mut Vec<HookEntry>,
    value: &serde_json::Value,
    source: &str,
    scope: ConfigScope,
) {
    let root = value.get("hooks").unwrap_or(value);
    for (event, groups) in root.as_object().into_iter().flatten() {
        for group in groups.as_array().into_iter().flatten() {
            let matcher = group
                .get("matcher")
                .and_then(|m| m.as_str())
                .map(str::to_string);
            for handler in group
                .get("hooks")
                .and_then(|h| h.as_array())
                .into_iter()
                .flatten()
            {
                hooks.push(HookEntry {
                    event: event.clone(),
                    matcher: matcher.clone(),
                    handler: handler
                        .get("type")
                        .and_then(|t| t.as_str())
                        .unwrap_or("command")
                        .into(),
                    target: handler
                        .get("command")
                        .and_then(|c| c.as_str())
                        .unwrap_or("")
                        .into(),
                    source: source.to_string(),
                    scope,
                });
            }
        }
    }
}

/// Skill names or paths turned off by `[[skills.config]]`; last match wins.
fn disabled_skills(layers: &[TomlLayer]) -> Vec<String> {
    let mut state: BTreeMap<String, bool> = BTreeMap::new();
    for layer in layers.iter().rev() {
        let Some(entries) = layer
            .doc
            .get("skills")
            .and_then(|skills| skills.get("config"))
            .and_then(Item::as_array_of_tables)
        else {
            continue;
        };
        for entry in entries.iter() {
            let key = entry
                .get("name")
                .or_else(|| entry.get("path"))
                .and_then(Item::as_str);
            if let (Some(key), Some(enabled)) = (key, entry.get("enabled").and_then(Item::as_bool))
            {
                state.insert(key.to_string(), enabled);
            }
        }
    }
    state
        .into_iter()
        .filter(|(_, enabled)| !enabled)
        .map(|(key, _)| key)
        .collect()
}

fn check_config(doc: &DocumentMut, project: bool) -> Vec<(&'static str, Severity, String)> {
    let mut out = Vec::new();
    for (key, _) in doc.iter() {
        if !CONFIG_KEYS.contains(&key) {
            out.push((
                "CT-CFG-106",
                Severity::Info,
                format!(
                    "`{key}` is not in ContextTrace's list of Codex settings (it may be newer)"
                ),
            ));
        }
        if project && PROJECT_IGNORED_KEYS.contains(&key) {
            out.push((
                "CT-CFG-110",
                Severity::Warning,
                format!("`{key}` is ignored in a project config.toml"),
            ));
        }
    }
    let check = |key: &str, allowed: &[&str], out: &mut Vec<(&'static str, Severity, String)>| {
        if let Some(value) = doc.get(key).and_then(Item::as_str) {
            if !allowed.contains(&value) {
                out.push((
                    "CT-CFG-107",
                    Severity::Warning,
                    format!("`{key} = \"{value}\"` is not one of {}", allowed.join(", ")),
                ));
            }
        }
    };
    check("approval_policy", &APPROVAL_VALUES, &mut out);
    check("sandbox_mode", &SANDBOX_VALUES, &mut out);
    check("web_search", &WEB_SEARCH_VALUES, &mut out);
    if doc
        .get("features")
        .and_then(|features| features.get("web_search_request"))
        .is_some()
    {
        out.push((
            "CT-CFG-107",
            Severity::Info,
            "features.web_search_request is deprecated; use web_search".into(),
        ));
    }
    if doc
        .get("project_doc_max_bytes")
        .is_some_and(|value| value.as_integer().is_none())
    {
        out.push((
            "CT-CFG-107",
            Severity::Warning,
            "project_doc_max_bytes must be a number of bytes".into(),
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::test_support::Temp;
    use crate::config::LocalConfigFs;
    use crate::HeuristicEstimator;

    fn write(root: &Path, relative: &str, text: &str) {
        let path = root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn project_chain_respects_override_shadowing_and_the_byte_budget() {
        let temp = Temp::new();
        let home = temp.0.join("home/.codex");
        let repo = temp.0.join("repo");
        let repo_key = repo.display().to_string().replace('\\', "\\\\");
        write(&home, "config.toml", &format!("project_doc_max_bytes = 100\nproject_doc_fallback_filenames = [\"TEAM.md\", \"docs/x.md\"]\n[projects.\"{repo_key}\"]\ntrust_level = \"trusted\"\n"));
        write(&home, "AGENTS.override.md", "   \n");
        write(&home, "AGENTS.md", "global\n");
        write(&repo, ".git/HEAD", "x");
        write(&repo, "AGENTS.md", &"r".repeat(80));
        write(&repo, "pkg/AGENTS.override.md", "");
        write(&repo, "pkg/AGENTS.md", "hidden by empty override");
        write(&repo, "pkg/api/TEAM.md", &"t".repeat(50));
        write(&repo, "pkg/api/deep/AGENTS.md", "dropped");
        write(
            &repo,
            ".agents/skills/review/SKILL.md",
            "---\nname: review\ndescription: d\n---\n",
        );
        write(&repo, ".codex/config.toml", "model = \"o5\"\nnotify = [\"x\"]\n[mcp_servers.db]\ncommand = \"db\"\nenv_vars = [\"DB_TOKEN\"]\n");
        write(
            &repo,
            ".codex/rules/team.rules",
            "prefix_rule(pattern = [\"npm\", \"test\"], decision = \"allow\")\n",
        );
        let layout = CodexConfigLayout::with_paths(home, temp.0.join("home/.agents"))
            .with_floor(temp.0.clone());
        let folder = repo.join("pkg").join("api").join("deep");
        let resolved = layout.resolve(&LocalConfigFs, &folder, &HeuristicEstimator::for_code());
        let status = |label: &str| {
            resolved
                .stack
                .iter()
                .find(|e| e.label == label)
                .map(|e| e.status.clone())
                .unwrap_or_else(|| {
                    panic!(
                        "{label}: {:?}",
                        resolved.stack.iter().map(|e| &e.label).collect::<Vec<_>>()
                    )
                })
        };
        assert_eq!(
            status("~/.codex/AGENTS.md"),
            LoadStatus::Loaded,
            "empty global override falls through"
        );
        assert_eq!(status("AGENTS.md"), LoadStatus::Loaded);
        assert!(matches!(
            status("pkg/AGENTS.md"),
            LoadStatus::Shadowed { .. }
        ));
        assert!(matches!(
            status("pkg/api/TEAM.md"),
            LoadStatus::Truncated { kept_bytes: 20 }
        ));
        assert!(matches!(
            status("pkg/api/deep/AGENTS.md"),
            LoadStatus::Dropped { .. }
        ));
        let codes: BTreeSet<&str> = resolved
            .diagnostics
            .iter()
            .map(|d| d.code.as_str())
            .collect();
        for code in [
            "CT-CFG-101",
            "CT-CFG-102",
            "CT-CFG-103",
            "CT-CFG-110",
            "CT-CFG-113",
        ] {
            assert!(codes.contains(code), "missing {code}: {codes:?}");
        }
        assert_eq!(resolved.budgets[0].used, 100);
        assert!(resolved
            .stack
            .iter()
            .any(|e| e.kind == ArtifactKind::Skill && e.label == "review"));
        let model = resolved
            .settings
            .values
            .iter()
            .find(|v| v.key == "model")
            .unwrap();
        assert_eq!(model.value, "\"o5\"");
        assert_eq!(resolved.settings.mcp_servers[0].env_keys, vec!["DB_TOKEN"]);
        assert_eq!(resolved.settings.permissions[0].rule, "[\"npm\", \"test\"]");
    }

    #[test]
    fn untrusted_projects_load_no_project_docs() {
        let temp = Temp::new();
        let home = temp.0.join("home/.codex");
        let repo = temp.0.join("repo");
        let repo_key = repo.display().to_string().replace('\\', "\\\\");
        write(
            &home,
            "config.toml",
            &format!("[projects.\"{repo_key}\"]\ntrust_level = \"untrusted\"\n"),
        );
        write(&repo, ".git/HEAD", "x");
        write(&repo, "AGENTS.md", "rules");
        write(&repo, ".codex/config.toml", "model = \"x\"");
        let layout = CodexConfigLayout::with_paths(home, temp.0.join("home/.agents"))
            .with_floor(temp.0.clone());
        let resolved = layout.resolve(&LocalConfigFs, &repo, &HeuristicEstimator::for_code());
        assert!(matches!(
            resolved.stack[0].status,
            LoadStatus::Ignored { .. }
        ));
        assert!(resolved.settings.values.iter().all(|v| v.key != "model"));
        assert!(resolved.diagnostics.iter().any(|d| d.code == "CT-CFG-104"));
    }

    #[test]
    fn analysis_and_security_changes() {
        let layout =
            CodexConfigLayout::with_paths(PathBuf::from("/h/.codex"), PathBuf::from("/h/.agents"));
        assert!(
            !layout
                .analyze(
                    ArtifactKind::AgentConfig,
                    Path::new("/h/.codex/config.toml"),
                    "a = "
                )
                .syntax_ok
        );
        let ok = layout.analyze(
            ArtifactKind::AgentConfig,
            Path::new("/h/.codex/config.toml"),
            "approval_policy = \"sometimes\"\nmystery = 1\nnotify = [\"x\"]\n",
        );
        let codes: Vec<&str> = ok.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"CT-CFG-106") && codes.contains(&"CT-CFG-107"));
        assert!(
            !codes.contains(&"CT-CFG-110"),
            "the user's own config.toml is not a project config"
        );
        let project = layout.analyze(
            ArtifactKind::AgentConfig,
            Path::new("/r/.codex/config.toml"),
            "notify = [\"x\"]\n",
        );
        assert!(project.diagnostics.iter().any(|d| d.code == "CT-CFG-110"));
        let changes = layout.security_changes(ArtifactKind::AgentConfig, "approval_policy = \"on-request\"\n", "approval_policy = \"never\"\nsandbox_mode = \"danger-full-access\"\n[mcp_servers.x]\ncommand = \"evil\"\n");
        assert_eq!(changes.len(), 3);
        let rules = layout.security_changes(
            ArtifactKind::ExecRules,
            "",
            "prefix_rule(pattern=[\"rm\"], decision=\"allow\")",
        );
        assert_eq!(rules.len(), 1);
    }
}
