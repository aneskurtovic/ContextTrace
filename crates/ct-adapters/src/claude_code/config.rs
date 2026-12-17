//! Where Claude Code keeps configuration, and what it loads for a folder.
//!
//! Rules follow the Claude Code documentation (memory, settings, skills,
//! sub-agents, hooks and MCP pages) as checked on 2026-12-16. Where the
//! documentation is silent the resolver says so in `limitations` instead of
//! guessing; see [`RULES_BASIS`].

use crate::config::formats::{
    self, body, claude_imports, field, json_problem, looks_like_path, parse_frontmatter,
    split_frontmatter, strip_html_comments,
};
use crate::config::{
    claude_project_key, estimate, glob_matches_any, read_text, walk_files, walk_folders,
};
use ct_domain::config::{
    ArtifactKind, BudgetUnit, ConfigArtifact, ConfigBudget, ConfigDiagnostic, ConfigScope,
    ConfigTemplate, Editability, EffectiveSettings, FileAnalysis, FileFormat, HookEntry,
    ImportEdge, ImportStatus, LoadStatus, LoadTiming, McpServerEntry, PermissionList,
    PermissionRule, Presence, ResolvedConfig, SecurityChange, SettingValue, Severity, Sharing,
    StackEntry,
};
use ct_domain::ports::{ConfigFs, ConfigLayout, FsKind, TokenEstimator};
use ct_domain::AgentKind;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

pub const RULES_BASIS: &str = "Claude Code documentation, checked 2026-12-16";

/// Claude loads at most this much of an auto-memory `MEMORY.md` at start.
pub const MEMORY_LINE_LIMIT: usize = 200;
pub const MEMORY_BYTE_LIMIT: usize = 25 * 1024;
/// Imports may nest this many hops below the file that starts the chain.
pub const IMPORT_DEPTH_LIMIT: u32 = 4;
/// A startup instruction total above this earns a warning (estimated tokens).
pub const LARGE_STARTUP_TOKENS: u64 = 10_000;

const SKILL_FIELDS: [&str; 19] = [
    "name",
    "description",
    "when_to_use",
    "argument-hint",
    "arguments",
    "disable-model-invocation",
    "user-invocable",
    "allowed-tools",
    "disallowed-tools",
    "model",
    "effort",
    "context",
    "agent",
    "background",
    "hooks",
    "paths",
    "shell",
    "metadata",
    "license",
];
const AGENT_FIELDS: [&str; 20] = [
    "name",
    "description",
    "tools",
    "disallowedTools",
    "model",
    "permissionMode",
    "maxTurns",
    "autoCompactWindow",
    "skills",
    "mcpServers",
    "hooks",
    "memory",
    "background",
    "omitClaudeMd",
    "effort",
    "isolation",
    "color",
    "initialPrompt",
    "experimental",
    "compatibility",
];
const COMMAND_FIELDS: [&str; 8] = [
    "description",
    "argument-hint",
    "allowed-tools",
    "model",
    "disable-model-invocation",
    "arguments",
    "effort",
    "context",
];
const STYLE_FIELDS: [&str; 4] = [
    "name",
    "description",
    "keep-coding-instructions",
    "force-for-plugin",
];
const SETTINGS_KEYS: [&str; 44] = [
    "$schema",
    "apiKeyHelper",
    "cleanupPeriodDays",
    "env",
    "includeCoAuthoredBy",
    "attribution",
    "permissions",
    "hooks",
    "disableAllHooks",
    "allowManagedHooksOnly",
    "model",
    "fallbackModel",
    "availableModels",
    "modelSettings",
    "modelPicker",
    "effortLevel",
    "statusLine",
    "outputStyle",
    "forceLoginMethod",
    "forceLoginOrgUUID",
    "enableAllProjectMcpServers",
    "enabledMcpjsonServers",
    "disabledMcpjsonServers",
    "allowedMcpServers",
    "deniedMcpServers",
    "awsAuthRefresh",
    "awsCredentialExport",
    "sandbox",
    "enabledPlugins",
    "extraKnownMarketplaces",
    "autoMemoryEnabled",
    "autoMemoryDirectory",
    "alwaysThinkingEnabled",
    "spinnerTipsEnabled",
    "theme",
    "language",
    "claudeMd",
    "companyAnnouncements",
    "otelHeadersHelper",
    "skipWebFetchPreflight",
    "autoUpdates",
    "respectGitignore",
    "plansDirectory",
    "verbose",
];

pub struct ClaudeConfigLayout {
    home: Option<PathBuf>,
    user_home: Option<PathBuf>,
    /// `~/.claude.json`, or inside `CLAUDE_CONFIG_DIR` when that is set.
    app_state: Option<PathBuf>,
    managed: Option<PathBuf>,
    /// Parent folders above this are not walked. Tests set it so fixtures
    /// under a real home folder do not pick up the developer's own files.
    floor: Option<PathBuf>,
}

fn default_managed_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        Some(PathBuf::from(r"C:\Program Files\ClaudeCode"))
    } else if cfg!(target_os = "macos") {
        Some(PathBuf::from("/Library/Application Support/ClaudeCode"))
    } else {
        Some(PathBuf::from("/etc/claude-code"))
    }
}

impl ClaudeConfigLayout {
    /// Honour `CLAUDE_CONFIG_DIR` as Claude Code does.
    pub fn detect() -> Self {
        let user_home = crate::home_dir();
        let configured = std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let home = configured
            .clone()
            .or_else(|| user_home.as_ref().map(|home| home.join(".claude")));
        let app_state = match &configured {
            Some(dir) => Some(dir.join(".claude.json")),
            None => user_home.as_ref().map(|home| home.join(".claude.json")),
        };
        Self {
            home,
            user_home,
            app_state,
            managed: default_managed_dir(),
            floor: None,
        }
    }

    /// Explicit locations, for tests and fixtures.
    pub fn with_paths(home: PathBuf, user_home: PathBuf, managed: Option<PathBuf>) -> Self {
        Self {
            app_state: Some(user_home.join(".claude.json")),
            home: Some(home),
            user_home: Some(user_home),
            managed,
            floor: None,
        }
    }

    /// Stop parent-folder walks at `floor` (inclusive).
    pub fn with_floor(mut self, floor: PathBuf) -> Self {
        self.floor = Some(floor);
        self
    }

    fn above_floor(&self, path: &Path) -> bool {
        self.floor
            .as_ref()
            .is_none_or(|floor| path.starts_with(floor))
    }

    pub fn home(&self) -> Option<&Path> {
        self.home.as_deref()
    }
}

/// Shared context while building artifacts.
struct Builder<'a> {
    fs: &'a dyn ConfigFs,
    estimator: &'a dyn TokenEstimator,
}

impl Builder<'_> {
    #[allow(clippy::too_many_arguments)]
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
                reason: stat
                    .error
                    .clone()
                    .unwrap_or_else(|| "not a regular file".into()),
            },
        };
        let format = format_of(path);
        let text = presence
            .exists()
            .then(|| read_text(self.fs, path))
            .flatten();
        let loaded = text.as_deref().map(|text| loaded_text(kind, text));
        let editability = match (scope, kind) {
            (ConfigScope::Managed | ConfigScope::System | ConfigScope::Plugin, _)
            | (_, ArtifactKind::ManagedPolicy) => Editability::ReadOnly {
                reason: "managed or installed configuration is read-only".into(),
            },
            (_, ArtifactKind::AppState) => Editability::ReadOnly {
                reason: "Claude Code rewrites this file itself; use `claude mcp` to change it"
                    .into(),
            },
            _ if !presence.exists() => Editability::Creatable,
            _ => Editability::Editable,
        };
        Some(ConfigArtifact {
            agent: AgentKind::ClaudeCode,
            kind,
            scope,
            format,
            path: path.display().to_string(),
            label,
            name: None,
            sharing: if matches!(scope, ConfigScope::User) {
                Sharing::Personal
            } else {
                Sharing::Unknown
            },
            presence,
            timing,
            editability,
            chars: text.as_deref().map(formats::char_count),
            lines: text.as_deref().map(formats::line_count),
            estimated_tokens: loaded.as_deref().map(|text| estimate(self.estimator, text)),
            placeholder: placeholder && !self.fs.stat(path).is_readable_file(),
        })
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

/// The model-visible part of a file, as Claude would load it.
fn loaded_text(kind: ArtifactKind, text: &str) -> String {
    match kind {
        ArtifactKind::Instructions | ArtifactKind::Rule => strip_html_comments(body(text)),
        ArtifactKind::AutoMemory | ArtifactKind::AgentMemory => truncate_memory(text).0,
        ArtifactKind::Skill
        | ArtifactKind::Subagent
        | ArtifactKind::Command
        | ArtifactKind::OutputStyle => body(text).to_string(),
        _ => text.to_string(),
    }
}

/// The part of a `MEMORY.md` Claude loads: 200 lines or 25 KB, whichever
/// comes first. Returns the kept text and whether anything was cut.
pub fn truncate_memory(text: &str) -> (String, bool) {
    let mut kept = String::new();
    for (index, line) in text.split_inclusive('\n').enumerate() {
        if index >= MEMORY_LINE_LIMIT || kept.len() + line.len() > MEMORY_BYTE_LIMIT {
            return (kept, true);
        }
        kept.push_str(line);
    }
    (kept, false)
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

/// Markdown files below `dir`, recursively, sorted.
fn markdown_under(fs: &dyn ConfigFs, dir: &Path, depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for (name, kind) in fs.list(dir) {
        let path = dir.join(&name);
        match kind {
            FsKind::Dir if depth < 6 && !name.starts_with('.') => {
                out.extend(markdown_under(fs, &path, depth + 1))
            }
            FsKind::File | FsKind::Link if name.to_ascii_lowercase().ends_with(".md") => {
                out.push(path)
            }
            _ => {}
        }
    }
    out
}

/// `(skill folder name, SKILL.md path, other markdown files)` under a skills root.
fn skills_under(fs: &dyn ConfigFs, root: &Path) -> Vec<(String, PathBuf, Vec<PathBuf>)> {
    fs.list(root)
        .into_iter()
        .filter(|(name, kind)| *kind == FsKind::Dir && !name.starts_with('.'))
        .filter_map(|(name, _)| {
            let dir = root.join(&name);
            let skill = dir.join("SKILL.md");
            if !fs.stat(&skill).is_readable_file() {
                return None;
            }
            let resources = markdown_under(fs, &dir, 1)
                .into_iter()
                .filter(|path| path != &skill)
                .collect();
            Some((name, skill, resources))
        })
        .collect()
}

fn known_fields(kind: ArtifactKind) -> &'static [&'static str] {
    match kind {
        ArtifactKind::Skill => &SKILL_FIELDS,
        ArtifactKind::Subagent => &AGENT_FIELDS,
        ArtifactKind::Command => &COMMAND_FIELDS,
        ArtifactKind::OutputStyle => &STYLE_FIELDS,
        ArtifactKind::Rule => &["paths"],
        _ => &[],
    }
}

/// Parsed JSON settings layer, with where it came from.
struct Layer {
    path: PathBuf,
    scope: ConfigScope,
    value: Value,
}

fn read_json(fs: &dyn ConfigFs, path: &Path) -> Option<Result<Value, String>> {
    let text = read_text(fs, path)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
    Some(serde_json::from_str(&text).map_err(|error| error.to_string()))
}

impl ClaudeConfigLayout {
    fn managed_files(&self, fs: &dyn ConfigFs) -> Vec<(PathBuf, ArtifactKind)> {
        let mut out = Vec::new();
        if let Some(managed) = &self.managed {
            out.push((managed.join("CLAUDE.md"), ArtifactKind::Instructions));
            out.push((
                managed.join("managed-settings.json"),
                ArtifactKind::ManagedPolicy,
            ));
            for (name, kind) in fs.list(&managed.join("managed-settings.d")) {
                if kind == FsKind::File && name.to_ascii_lowercase().ends_with(".json") {
                    out.push((
                        managed.join("managed-settings.d").join(name),
                        ArtifactKind::ManagedPolicy,
                    ));
                }
            }
        }
        if let Some(home) = &self.home {
            out.push((
                home.join("remote-settings.json"),
                ArtifactKind::ManagedPolicy,
            ));
            out.push((home.join("policy-limits.json"), ArtifactKind::ManagedPolicy));
        }
        out
    }

    /// Settings layers, highest precedence first.
    fn settings_layers(
        &self,
        fs: &dyn ConfigFs,
        project: &Path,
        diagnostics: &mut Vec<ConfigDiagnostic>,
    ) -> Vec<Layer> {
        let mut candidates: Vec<(PathBuf, ConfigScope)> = Vec::new();
        for (path, kind) in self.managed_files(fs) {
            if kind == ArtifactKind::ManagedPolicy
                && !path
                    .file_name()
                    .is_some_and(|name| name == "policy-limits.json")
            {
                candidates.push((path, ConfigScope::Managed));
            }
        }
        candidates.push((
            project.join(".claude").join("settings.local.json"),
            ConfigScope::ProjectLocal,
        ));
        candidates.push((
            project.join(".claude").join("settings.json"),
            ConfigScope::Project,
        ));
        if let Some(home) = &self.home {
            candidates.push((home.join("settings.json"), ConfigScope::User));
            candidates.push((home.join("settings.local.json"), ConfigScope::User));
        }
        let mut seen = HashSet::new();
        candidates
            .into_iter()
            .filter(|(path, _)| seen.insert(path.clone()))
            .filter_map(|(path, scope)| match read_json(fs, &path)? {
                Ok(value) => Some(Layer { path, scope, value }),
                Err(error) => {
                    diagnostics.push(
                        ConfigDiagnostic::new(
                            "CT-CFG-001",
                            Severity::Error,
                            format!("Settings are not valid JSON and are ignored: {error}"),
                        )
                        .agent(AgentKind::ClaudeCode)
                        .at(path.display().to_string()),
                    );
                    None
                }
            })
            .collect()
    }

    fn effective_settings(
        &self,
        fs: &dyn ConfigFs,
        folder: &Path,
        layers: &[Layer],
        diagnostics: &mut Vec<ConfigDiagnostic>,
    ) -> EffectiveSettings {
        let mut settings = EffectiveSettings::default();
        let mut winners: BTreeMap<String, usize> = BTreeMap::new();
        for layer in layers {
            let Some(object) = layer.value.as_object() else {
                continue;
            };
            for (key, value) in object {
                if matches!(key.as_str(), "permissions" | "hooks" | "$schema") {
                    continue;
                }
                if key == "env" {
                    if let Some(env) = value.as_object() {
                        for name in env.keys() {
                            push_value(
                                &mut settings,
                                &mut winners,
                                &format!("env.{name}"),
                                "(value hidden)".into(),
                                layer,
                            );
                        }
                    }
                    continue;
                }
                push_value(
                    &mut settings,
                    &mut winners,
                    key,
                    formats::render_json(value),
                    layer,
                );
            }
            if let Some(permissions) = object.get("permissions").and_then(Value::as_object) {
                for (list_key, list) in [
                    ("allow", PermissionList::Allow),
                    ("ask", PermissionList::Ask),
                    ("deny", PermissionList::Deny),
                ] {
                    for rule in permissions
                        .get(list_key)
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                    {
                        if let Some(rule) = rule.as_str() {
                            settings.permissions.push(PermissionRule {
                                list,
                                rule: rule.to_string(),
                                source: layer.path.display().to_string(),
                                scope: layer.scope,
                            });
                        }
                    }
                }
                for (key, value) in permissions {
                    if !matches!(key.as_str(), "allow" | "ask" | "deny") {
                        push_value(
                            &mut settings,
                            &mut winners,
                            &format!("permissions.{key}"),
                            formats::render_json(value),
                            layer,
                        );
                    }
                }
            }
            if let Some(hooks) = object.get("hooks").and_then(Value::as_object) {
                for (event, groups) in hooks {
                    for group in groups.as_array().into_iter().flatten() {
                        let matcher = group
                            .get("matcher")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        for handler in group
                            .get("hooks")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                        {
                            let kind = handler
                                .get("type")
                                .and_then(Value::as_str)
                                .unwrap_or("command");
                            let target = ["command", "url", "prompt", "tool", "agent"]
                                .iter()
                                .find_map(|key| handler.get(*key).and_then(Value::as_str))
                                .unwrap_or("")
                                .to_string();
                            settings.hooks.push(HookEntry {
                                event: event.clone(),
                                matcher: matcher.clone(),
                                handler: kind.to_string(),
                                target,
                                source: layer.path.display().to_string(),
                                scope: layer.scope,
                            });
                        }
                    }
                }
            }
        }
        // A rule both allowed and denied is denied; the allow is dead weight.
        let denied: HashSet<&str> = settings
            .permissions
            .iter()
            .filter(|rule| rule.list == PermissionList::Deny)
            .map(|rule| rule.rule.as_str())
            .collect();
        for rule in settings.permissions.iter().filter(|rule| {
            rule.list == PermissionList::Allow && denied.contains(rule.rule.as_str())
        }) {
            diagnostics.push(
                ConfigDiagnostic::new(
                    "CT-CFG-019",
                    Severity::Warning,
                    format!(
                        "`{}` is both allowed and denied; deny wins, so the allow has no effect",
                        rule.rule
                    ),
                )
                .agent(AgentKind::ClaudeCode)
                .at(rule.source.clone()),
            );
        }
        settings.mcp_servers = self.mcp_servers(fs, folder, &settings, diagnostics);
        settings
    }

    fn mcp_servers(
        &self,
        fs: &dyn ConfigFs,
        folder: &Path,
        settings: &EffectiveSettings,
        diagnostics: &mut Vec<ConfigDiagnostic>,
    ) -> Vec<McpServerEntry> {
        let setting = |key: &str| {
            settings
                .values
                .iter()
                .find(|value| value.key == key && !value.overridden)
                .map(|value| value.value.clone())
        };
        let enable_all = setting("enableAllProjectMcpServers").as_deref() == Some("true");
        let list = |key: &str| -> Vec<String> {
            setting(key)
                .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok())
                .unwrap_or_default()
        };
        let enabled = list("enabledMcpjsonServers");
        let disabled = list("disabledMcpjsonServers");
        let mut servers = Vec::new();
        // Local scope (per-project entries in ~/.claude.json) wins over
        // project `.mcp.json`, which wins over user scope.
        if let Some(state) = self.app_state.as_ref().and_then(|path| {
            read_json(fs, path)
                .and_then(Result::ok)
                .map(|value| (path, value))
        }) {
            let (path, value) = state;
            let folder_key = folder.display().to_string();
            let project_entry =
                value
                    .get("projects")
                    .and_then(Value::as_object)
                    .and_then(|projects| {
                        projects
                            .iter()
                            .find(|(key, _)| same_path(key, &folder_key))
                            .map(|(_, entry)| entry.clone())
                    });
            if let Some(entry) = project_entry {
                collect_mcp(
                    &mut servers,
                    entry.get("mcpServers"),
                    path,
                    ConfigScope::ProjectLocal,
                    |_| true,
                );
            }
            collect_mcp(
                &mut servers,
                value.get("mcpServers"),
                path,
                ConfigScope::User,
                |_| true,
            );
        }
        let mcp_json = folder.join(".mcp.json");
        match read_json(fs, &mcp_json) {
            Some(Ok(value)) => collect_mcp(
                &mut servers,
                value.get("mcpServers"),
                &mcp_json,
                ConfigScope::Project,
                |name| {
                    !disabled.iter().any(|item| item == name)
                        && (enable_all || enabled.iter().any(|item| item == name))
                },
            ),
            Some(Err(error)) => diagnostics.push(
                ConfigDiagnostic::new(
                    "CT-CFG-001",
                    Severity::Error,
                    format!(".mcp.json is not valid JSON: {error}"),
                )
                .agent(AgentKind::ClaudeCode)
                .at(mcp_json.display().to_string()),
            ),
            None => {}
        }
        // Order by precedence and mark later duplicates as overridden.
        servers.sort_by_key(|server| match server.scope {
            ConfigScope::ProjectLocal => 0,
            ConfigScope::Project => 1,
            _ => 2,
        });
        let mut seen = HashSet::new();
        for server in &mut servers {
            if !seen.insert(server.name.clone()) {
                server.overridden = true;
            }
        }
        servers
    }

    fn rule_entry(
        &self,
        b: &Builder<'_>,
        path: &Path,
        label: String,
        scope: ConfigScope,
        files: Option<&[String]>,
        diagnostics: &mut Vec<ConfigDiagnostic>,
    ) -> StackEntry {
        let text = read_text(b.fs, path).unwrap_or_default();
        let mut timing = LoadTiming::Startup;
        if let Some(front) = split_frontmatter(&text) {
            match parse_frontmatter(&front, &["paths"]) {
                Ok(_) => {
                    if let Some(patterns) =
                        formats::list_values(&front, "paths").filter(|items| !items.is_empty())
                    {
                        timing = LoadTiming::PathScoped;
                        if let Some(files) = files {
                            for pattern in patterns
                                .iter()
                                .filter(|pattern| !glob_matches_any(pattern, files))
                            {
                                diagnostics.push(
                                    ConfigDiagnostic::new("CT-CFG-015", Severity::Warning, format!("Rule pattern `{pattern}` matches no file in this project, so this rule never loads"))
                                        .agent(AgentKind::ClaudeCode)
                                        .at(path.display().to_string()),
                                );
                            }
                        }
                    }
                }
                Err(problem) => {
                    let mut diagnostic = ConfigDiagnostic::new(
                        "CT-CFG-002",
                        Severity::Warning,
                        format!("Rule frontmatter is invalid YAML ({}), so Claude loads this rule in every session as if it had no `paths:`", problem.message),
                    )
                    .agent(AgentKind::ClaudeCode)
                    .at(path.display().to_string());
                    if let Some(line) = problem.line {
                        diagnostic = diagnostic.line(line);
                    }
                    diagnostics.push(diagnostic);
                }
            }
        }
        let loaded = strip_html_comments(body(&text));
        StackEntry {
            path: path.display().to_string(),
            label,
            kind: ArtifactKind::Rule,
            scope,
            timing,
            status: LoadStatus::Loaded,
            counted_bytes: loaded.len() as u64,
            estimated_tokens: estimate(b.estimator, &loaded),
            depth: 0,
            imports: Vec::new(),
        }
    }

    /// Push a memory file and, depth-first, the files it imports.
    #[allow(clippy::too_many_arguments)]
    fn push_memory(
        &self,
        b: &Builder<'_>,
        stack: &mut Vec<StackEntry>,
        loaded_paths: &mut HashSet<String>,
        path: &Path,
        label: String,
        kind: ArtifactKind,
        scope: ConfigScope,
        timing: LoadTiming,
        folder: &Path,
        depth: u32,
        chain: &mut Vec<String>,
        diagnostics: &mut Vec<ConfigDiagnostic>,
    ) {
        let key = fold_path(path);
        let text = match b.fs.read(path, true) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(error) => {
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label,
                    kind,
                    scope,
                    timing,
                    status: LoadStatus::Dropped {
                        reason: format!("could not be read: {error}"),
                    },
                    counted_bytes: 0,
                    estimated_tokens: 0,
                    depth,
                    imports: Vec::new(),
                });
                return;
            }
        };
        loaded_paths.insert(key.clone());
        chain.push(key);
        let (loaded, status) = if kind == ArtifactKind::AutoMemory {
            let (kept, cut) = truncate_memory(&text);
            if cut {
                diagnostics.push(
                    ConfigDiagnostic::new(
                        "CT-CFG-010",
                        Severity::Warning,
                        format!(
                            "MEMORY.md has {} lines and {} bytes; Claude loads only the first {MEMORY_LINE_LIMIT} lines or {} KB, so the rest is never seen at startup",
                            formats::line_count(&text),
                            text.len(),
                            MEMORY_BYTE_LIMIT / 1024
                        ),
                    )
                    .agent(AgentKind::ClaudeCode)
                    .at(path.display().to_string()),
                );
                let kept_bytes = kept.len() as u64;
                (kept, LoadStatus::Truncated { kept_bytes })
            } else {
                (kept, LoadStatus::Loaded)
            }
        } else {
            (strip_html_comments(&text), LoadStatus::Loaded)
        };
        let index = stack.len();
        stack.push(StackEntry {
            path: path.display().to_string(),
            label,
            kind,
            scope,
            timing,
            status,
            counted_bytes: loaded.len() as u64,
            estimated_tokens: estimate(b.estimator, &loaded),
            depth,
            imports: Vec::new(),
        });
        let mut edges = Vec::new();
        for (written, line) in claude_imports(&text) {
            let resolved = self.resolve_import(&written, path);
            let Some(target) = resolved.clone() else {
                edges.push(ImportEdge {
                    written,
                    resolved: None,
                    line,
                    status: ImportStatus::Refused,
                });
                continue;
            };
            let target_key = fold_path(&target);
            let status = if chain.contains(&target_key) {
                ImportStatus::Cycle
            } else if depth + 1 > IMPORT_DEPTH_LIMIT {
                ImportStatus::TooDeep
            } else if !b.fs.stat(&target).is_readable_file() {
                ImportStatus::Missing
            } else if !self.within_approved(&target, folder) {
                ImportStatus::NeedsApproval
            } else {
                ImportStatus::Loaded
            };
            let code_and_message = match status {
                ImportStatus::Cycle => Some(("CT-CFG-005", Severity::Warning, format!("`@{written}` imports a file already in this chain"))),
                ImportStatus::TooDeep => Some(("CT-CFG-004", Severity::Warning, format!("`@{written}` is more than {IMPORT_DEPTH_LIMIT} imports deep and is not loaded"))),
                ImportStatus::Missing if looks_like_path(&written) => Some(("CT-CFG-003", Severity::Warning, format!("`@{written}` does not resolve to a file"))),
                ImportStatus::NeedsApproval => Some(("CT-CFG-006", Severity::Info, format!("`@{written}` is outside the working folder; Claude asks before loading it"))),
                _ => None,
            };
            if let Some((code, severity, message)) = code_and_message {
                diagnostics.push(
                    ConfigDiagnostic::new(code, severity, message)
                        .agent(AgentKind::ClaudeCode)
                        .at(path.display().to_string())
                        .line(line),
                );
            }
            let load = matches!(status, ImportStatus::Loaded | ImportStatus::NeedsApproval)
                && !loaded_paths.contains(&target_key);
            edges.push(ImportEdge {
                written,
                resolved: Some(target.display().to_string()),
                line,
                status,
            });
            if load {
                let label = target
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                self.push_memory(
                    b,
                    stack,
                    loaded_paths,
                    &target,
                    label,
                    ArtifactKind::Instructions,
                    scope,
                    timing,
                    folder,
                    depth + 1,
                    chain,
                    diagnostics,
                );
            }
        }
        stack[index].imports = edges;
        chain.pop();
    }

    fn resolve_import(&self, written: &str, from: &Path) -> Option<PathBuf> {
        let written = written.replace('\\', "/");
        let path = if let Some(rest) = written.strip_prefix("~/") {
            self.user_home.as_ref()?.join(rest)
        } else if ct_domain::local_paths::local_absolute(&written) {
            PathBuf::from(&written)
        } else {
            from.parent()?.join(&written)
        };
        let path = lexical(&path);
        let text = path.to_string_lossy().to_string();
        ct_domain::local_paths::local_absolute(&text).then_some(path)
    }

    /// User-scope files never need import approval; files under the working
    /// folder do not either.
    fn within_approved(&self, target: &Path, folder: &Path) -> bool {
        let target = fold_path(target);
        let under = |root: &Path| {
            let root = fold_path(root);
            target == root || target.starts_with(&format!("{}/", root.trim_end_matches('/')))
        };
        under(folder) || self.home.as_deref().is_some_and(under)
    }
}

/// Remove `.` and `..` components without touching the filesystem.
fn lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component);
                }
            }
            other => out.push(other),
        }
    }
    out
}

fn same_path(left: &str, right: &str) -> bool {
    let normalize = |text: &str| {
        let text = text.replace('\\', "/").trim_end_matches('/').to_string();
        if cfg!(windows) {
            text.to_ascii_lowercase()
        } else {
            text
        }
    };
    normalize(left) == normalize(right)
}

fn fold_path(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

fn push_value(
    settings: &mut EffectiveSettings,
    winners: &mut BTreeMap<String, usize>,
    key: &str,
    value: String,
    layer: &Layer,
) {
    let overridden = winners.contains_key(key);
    if !overridden {
        winners.insert(key.to_string(), settings.values.len());
    }
    settings.values.push(SettingValue {
        key: key.to_string(),
        value,
        source: layer.path.display().to_string(),
        scope: layer.scope,
        locked: layer.scope == ConfigScope::Managed,
        overridden,
    });
}

fn collect_mcp(
    servers: &mut Vec<McpServerEntry>,
    value: Option<&Value>,
    source: &Path,
    scope: ConfigScope,
    approved: impl Fn(&str) -> bool,
) {
    let Some(map) = value.and_then(Value::as_object) else {
        return;
    };
    for (name, server) in map {
        let transport = server
            .get("type")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                if server.get("url").is_some() {
                    "http".into()
                } else {
                    "stdio".into()
                }
            });
        let target = match server.get("url").and_then(Value::as_str) {
            Some(url) => url.to_string(),
            None => {
                let command = server.get("command").and_then(Value::as_str).unwrap_or("");
                let args: Vec<&str> = server
                    .get("args")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                if args.is_empty() {
                    command.to_string()
                } else {
                    format!("{command} {}", args.join(" "))
                }
            }
        };
        let env_keys = server
            .get("env")
            .and_then(Value::as_object)
            .map(|env| env.keys().cloned().collect())
            .unwrap_or_default();
        servers.push(McpServerEntry {
            agent: AgentKind::ClaudeCode,
            name: name.clone(),
            transport,
            target,
            enabled: approved(name)
                && server.get("disabled").and_then(Value::as_bool) != Some(true),
            source: source.display().to_string(),
            scope,
            env_keys,
            overridden: false,
        });
    }
}

/// Folders from the filesystem root's child down to `folder`, top first.
fn walk_up(folder: &Path) -> Vec<PathBuf> {
    let mut chain: Vec<PathBuf> = folder
        .ancestors()
        .filter(|path| path.parent().is_some())
        .map(Path::to_path_buf)
        .collect();
    chain.reverse();
    chain
}

/// The nearest folder at or above `folder` containing `.git`.
fn git_root(fs: &dyn ConfigFs, folder: &Path) -> Option<PathBuf> {
    folder
        .ancestors()
        .find(|path| fs.stat(&path.join(".git")).kind != FsKind::Missing)
        .map(Path::to_path_buf)
}

impl ConfigLayout for ClaudeConfigLayout {
    fn agent(&self) -> AgentKind {
        AgentKind::ClaudeCode
    }

    fn rules_basis(&self) -> String {
        RULES_BASIS.into()
    }

    fn roots(&self) -> Vec<(&'static str, PathBuf)> {
        self.home
            .iter()
            .map(|home| ("claude", home.clone()))
            .collect()
    }

    fn discover(
        &self,
        fs: &dyn ConfigFs,
        project: Option<&Path>,
        estimator: &dyn TokenEstimator,
    ) -> Vec<ConfigArtifact> {
        let b = Builder { fs, estimator };
        let mut out = Vec::new();
        let mut push = |artifact: Option<ConfigArtifact>| out.extend(artifact);
        match project {
            None => {
                for (path, kind) in self.managed_files(fs) {
                    let label = path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    push(b.artifact(
                        kind,
                        ConfigScope::Managed,
                        &path,
                        label,
                        if kind == ArtifactKind::Instructions {
                            LoadTiming::Startup
                        } else {
                            LoadTiming::Settings
                        },
                        false,
                    ));
                }
                let Some(home) = &self.home else { return out };
                push(b.artifact(
                    ArtifactKind::Instructions,
                    ConfigScope::User,
                    &home.join("CLAUDE.md"),
                    "~/.claude/CLAUDE.md".into(),
                    LoadTiming::Startup,
                    true,
                ));
                for path in markdown_under(fs, &home.join("rules"), 0) {
                    let timing = rule_timing(fs, &path);
                    push(b.artifact(
                        ArtifactKind::Rule,
                        ConfigScope::User,
                        &path,
                        label_under(home, &path, "~/.claude"),
                        timing,
                        false,
                    ));
                }
                push(b.artifact(
                    ArtifactKind::Settings,
                    ConfigScope::User,
                    &home.join("settings.json"),
                    "~/.claude/settings.json".into(),
                    LoadTiming::Settings,
                    true,
                ));
                push(b.artifact(
                    ArtifactKind::Settings,
                    ConfigScope::User,
                    &home.join("settings.local.json"),
                    "~/.claude/settings.local.json".into(),
                    LoadTiming::Settings,
                    false,
                ));
                self.discover_definitions(&b, home, "~/.claude", ConfigScope::User, &mut out);
                for (name, kind) in fs.list(&home.join("agent-memory")) {
                    if kind == FsKind::Dir {
                        for path in markdown_under(fs, &home.join("agent-memory").join(&name), 1) {
                            let timing = memory_timing(&path);
                            out.extend(b.artifact(
                                ArtifactKind::AgentMemory,
                                ConfigScope::User,
                                &path,
                                label_under(home, &path, "~/.claude"),
                                timing,
                                false,
                            ));
                        }
                    }
                }
                for (name, kind) in fs.list(&home.join("projects")) {
                    if kind != FsKind::Dir {
                        continue;
                    }
                    let memory = home.join("projects").join(&name).join("memory");
                    for path in markdown_under(fs, &memory, 1) {
                        let timing = memory_timing(&path);
                        out.extend(b.artifact(
                            ArtifactKind::AutoMemory,
                            ConfigScope::User,
                            &path,
                            label_under(home, &path, "~/.claude"),
                            timing,
                            false,
                        ));
                    }
                }
                if let Some(state) = &self.app_state {
                    out.extend(b.artifact(
                        ArtifactKind::AppState,
                        ConfigScope::User,
                        state,
                        "~/.claude.json".into(),
                        LoadTiming::Settings,
                        false,
                    ));
                }
            }
            Some(root) => {
                for (relative, kind, scope, timing) in [
                    (
                        "CLAUDE.md",
                        ArtifactKind::Instructions,
                        ConfigScope::Project,
                        LoadTiming::Startup,
                    ),
                    (
                        ".claude/CLAUDE.md",
                        ArtifactKind::Instructions,
                        ConfigScope::Project,
                        LoadTiming::Startup,
                    ),
                    (
                        "CLAUDE.local.md",
                        ArtifactKind::Instructions,
                        ConfigScope::ProjectLocal,
                        LoadTiming::Startup,
                    ),
                    (
                        ".claude/settings.json",
                        ArtifactKind::Settings,
                        ConfigScope::Project,
                        LoadTiming::Settings,
                    ),
                    (
                        ".claude/settings.local.json",
                        ArtifactKind::Settings,
                        ConfigScope::ProjectLocal,
                        LoadTiming::Settings,
                    ),
                    (
                        ".mcp.json",
                        ArtifactKind::McpConfig,
                        ConfigScope::Project,
                        LoadTiming::Settings,
                    ),
                ] {
                    let placeholder = relative != ".claude/CLAUDE.md";
                    push(b.artifact(
                        kind,
                        scope,
                        &root.join(relative),
                        relative.into(),
                        timing,
                        placeholder,
                    ));
                }
                for path in markdown_under(fs, &root.join(".claude").join("rules"), 0) {
                    let timing = rule_timing(fs, &path);
                    push(b.artifact(
                        ArtifactKind::Rule,
                        ConfigScope::Project,
                        &path,
                        label_under(root, &path, ""),
                        timing,
                        false,
                    ));
                }
                self.discover_definitions(
                    &b,
                    &root.join(".claude"),
                    ".claude",
                    ConfigScope::Project,
                    &mut out,
                );
                for (dir, scope) in [
                    ("agent-memory", ConfigScope::Project),
                    ("agent-memory-local", ConfigScope::ProjectLocal),
                ] {
                    let base = root.join(".claude").join(dir);
                    for (name, kind) in fs.list(&base) {
                        if kind == FsKind::Dir {
                            for path in markdown_under(fs, &base.join(&name), 1) {
                                let timing = memory_timing(&path);
                                out.extend(b.artifact(
                                    ArtifactKind::AgentMemory,
                                    scope,
                                    &path,
                                    label_under(root, &path, ""),
                                    timing,
                                    false,
                                ));
                            }
                        }
                    }
                }
                if let Some(home) = &self.home {
                    let key_source = git_root(fs, root).unwrap_or_else(|| root.to_path_buf());
                    let memory = home
                        .join("projects")
                        .join(claude_project_key(&key_source.display().to_string()))
                        .join("memory");
                    let index = memory.join("MEMORY.md");
                    out.extend(b.artifact(
                        ArtifactKind::AutoMemory,
                        ConfigScope::User,
                        &index,
                        label_under(home, &index, "~/.claude"),
                        LoadTiming::Startup,
                        false,
                    ));
                    for path in markdown_under(fs, &memory, 1)
                        .into_iter()
                        .filter(|path| path != &index)
                    {
                        out.extend(b.artifact(
                            ArtifactKind::AutoMemory,
                            ConfigScope::User,
                            &path,
                            label_under(home, &path, "~/.claude"),
                            LoadTiming::OnDemand,
                            false,
                        ));
                    }
                }
                for folder in walk_folders(fs, root, 400) {
                    for name in ["CLAUDE.md", "CLAUDE.local.md"] {
                        let path = folder.join(name);
                        let scope = if name == "CLAUDE.md" {
                            ConfigScope::Subdirectory
                        } else {
                            ConfigScope::ProjectLocal
                        };
                        out.extend(b.artifact(
                            ArtifactKind::Instructions,
                            scope,
                            &path,
                            label_under(root, &path, ""),
                            LoadTiming::Lazy,
                            false,
                        ));
                    }
                    let nested = folder.join(".claude").join("skills");
                    for (name, skill, _) in skills_under(fs, &nested) {
                        if let Some(mut artifact) = b.artifact(
                            ArtifactKind::Skill,
                            ConfigScope::Subdirectory,
                            &skill,
                            label_under(root, &skill, ""),
                            LoadTiming::Lazy,
                            false,
                        ) {
                            artifact.name = Some(name);
                            out.push(artifact);
                        }
                    }
                }
                for folder in root
                    .ancestors()
                    .skip(1)
                    .filter(|path| path.parent().is_some() && self.above_floor(path))
                {
                    for name in ["CLAUDE.md", "CLAUDE.local.md"] {
                        let path = folder.join(name);
                        out.extend(b.artifact(
                            ArtifactKind::Instructions,
                            ConfigScope::Ancestor,
                            &path,
                            path.display().to_string(),
                            LoadTiming::Startup,
                            false,
                        ));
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
        let b = Builder { fs, estimator };
        let mut diagnostics = Vec::new();
        let mut stack = Vec::new();
        let mut loaded = HashSet::new();
        let mut limitations = vec![
            "Assumes the default “Project instructions” mode (read AGENTS.md only when no CLAUDE.md exists).".to_string(),
            "Project settings are read from the selected folder itself.".to_string(),
            "Plugin-provided skills, agents and hooks are not resolved.".to_string(),
        ];
        let layers = self.settings_layers(fs, folder, &mut diagnostics);
        let settings = self.effective_settings(fs, folder, &layers, &mut diagnostics);
        let setting = |key: &str| {
            settings
                .values
                .iter()
                .find(|v| v.key == key && !v.overridden)
                .map(|v| v.value.clone())
        };
        let (files, truncated) = walk_files(fs, folder, 20_000);
        if truncated {
            limitations.push(
                "More than 20,000 files: rule patterns were checked against a partial file list."
                    .into(),
            );
        }

        // 1. Managed and user instructions.
        if let Some(managed) = &self.managed {
            let path = managed.join("CLAUDE.md");
            if fs.stat(&path).is_readable_file() {
                self.push_memory(
                    &b,
                    &mut stack,
                    &mut loaded,
                    &path,
                    "Managed CLAUDE.md".into(),
                    ArtifactKind::Instructions,
                    ConfigScope::Managed,
                    LoadTiming::Startup,
                    folder,
                    0,
                    &mut Vec::new(),
                    &mut diagnostics,
                );
            }
        }
        if let Some(home) = &self.home {
            let path = home.join("CLAUDE.md");
            if fs.stat(&path).is_readable_file() {
                self.push_memory(
                    &b,
                    &mut stack,
                    &mut loaded,
                    &path,
                    "~/.claude/CLAUDE.md".into(),
                    ArtifactKind::Instructions,
                    ConfigScope::User,
                    LoadTiming::Startup,
                    folder,
                    0,
                    &mut Vec::new(),
                    &mut diagnostics,
                );
            }
            for path in markdown_under(fs, &home.join("rules"), 0) {
                let entry = self.rule_entry(
                    &b,
                    &path,
                    label_under(home, &path, "~/.claude"),
                    ConfigScope::User,
                    Some(&files),
                    &mut diagnostics,
                );
                stack.push(entry);
            }
        }

        // 2. The folder chain, top first; AGENTS.md only without any CLAUDE file.
        let chain: Vec<PathBuf> = walk_up(folder)
            .into_iter()
            .filter(|dir| self.above_floor(dir))
            .collect();
        let user_file = self
            .home
            .as_ref()
            .map(|home| fold_path(&home.join("CLAUDE.md")));
        // The user's own ~/.claude/CLAUDE.md is user memory, not a project file.
        let has_claude_file = chain.iter().any(|dir| {
            ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"]
                .iter()
                .any(|name| {
                    let path = dir.join(name);
                    user_file.as_deref() != Some(fold_path(&path).as_str())
                        && fs.stat(&path).is_readable_file()
                })
        });
        for dir in &chain {
            let scope_for = |local: bool| {
                if local {
                    ConfigScope::ProjectLocal
                } else if dir == folder {
                    ConfigScope::Project
                } else {
                    ConfigScope::Ancestor
                }
            };
            for (name, local) in [
                ("CLAUDE.md", false),
                (".claude/CLAUDE.md", false),
                ("CLAUDE.local.md", true),
            ] {
                let path = dir.join(name);
                if !fs.stat(&path).is_readable_file() || loaded.contains(&fold_path(&path)) {
                    continue;
                }
                let label = label_for(folder, &path);
                self.push_memory(
                    &b,
                    &mut stack,
                    &mut loaded,
                    &path,
                    label,
                    ArtifactKind::Instructions,
                    scope_for(local),
                    LoadTiming::Startup,
                    folder,
                    0,
                    &mut Vec::new(),
                    &mut diagnostics,
                );
            }
        }
        for dir in &chain {
            let path = dir.join("AGENTS.md");
            if !fs.stat(&path).is_readable_file() || loaded.contains(&fold_path(&path)) {
                continue;
            }
            let label = label_for(folder, &path);
            let scope = if dir == folder {
                ConfigScope::Project
            } else {
                ConfigScope::Ancestor
            };
            if has_claude_file {
                diagnostics.push(
                    ConfigDiagnostic::new("CT-CFG-012", Severity::Info, "Claude ignores AGENTS.md because a CLAUDE.md exists. Add `@AGENTS.md` to CLAUDE.md to load both.")
                        .agent(AgentKind::ClaudeCode)
                        .at(path.display().to_string()),
                );
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label,
                    kind: ArtifactKind::Instructions,
                    scope,
                    timing: LoadTiming::NotLoaded,
                    status: LoadStatus::Ignored {
                        reason: "a CLAUDE.md exists and does not import it".into(),
                    },
                    counted_bytes: 0,
                    estimated_tokens: 0,
                    depth: 0,
                    imports: Vec::new(),
                });
            } else {
                self.push_memory(
                    &b,
                    &mut stack,
                    &mut loaded,
                    &path,
                    label,
                    ArtifactKind::Instructions,
                    scope,
                    LoadTiming::Startup,
                    folder,
                    0,
                    &mut Vec::new(),
                    &mut diagnostics,
                );
            }
        }

        // 3. Project rules.
        for path in markdown_under(fs, &folder.join(".claude").join("rules"), 0) {
            let entry = self.rule_entry(
                &b,
                &path,
                label_under(folder, &path, ""),
                ConfigScope::Project,
                Some(&files),
                &mut diagnostics,
            );
            stack.push(entry);
        }

        // 4. Auto memory.
        let memory_disabled = setting("autoMemoryEnabled").as_deref() == Some("false");
        if let Some(home) = &self.home {
            let key_source = git_root(fs, folder).unwrap_or_else(|| folder.to_path_buf());
            let memory_dir = match setting("autoMemoryDirectory")
                .and_then(|value| serde_json::from_str::<String>(&value).ok())
            {
                Some(custom) => {
                    limitations.push(
                        "autoMemoryDirectory is set; auto memory is read from that folder.".into(),
                    );
                    PathBuf::from(custom)
                }
                None => home
                    .join("projects")
                    .join(claude_project_key(&key_source.display().to_string()))
                    .join("memory"),
            };
            let index = memory_dir.join("MEMORY.md");
            if fs.stat(&index).is_readable_file() {
                if memory_disabled {
                    stack.push(StackEntry {
                        path: index.display().to_string(),
                        label: "Auto memory MEMORY.md".into(),
                        kind: ArtifactKind::AutoMemory,
                        scope: ConfigScope::User,
                        timing: LoadTiming::NotLoaded,
                        status: LoadStatus::Ignored {
                            reason: "autoMemoryEnabled is false".into(),
                        },
                        counted_bytes: 0,
                        estimated_tokens: 0,
                        depth: 0,
                        imports: Vec::new(),
                    });
                } else {
                    self.push_memory(
                        &b,
                        &mut stack,
                        &mut loaded,
                        &index,
                        "Auto memory MEMORY.md".into(),
                        ArtifactKind::AutoMemory,
                        ConfigScope::User,
                        LoadTiming::Startup,
                        folder,
                        0,
                        &mut Vec::new(),
                        &mut diagnostics,
                    );
                }
            }
        }

        // 5. Skills, commands and subagents: listings at startup.
        let mut skill_names: BTreeSet<String> = BTreeSet::new();
        let mut definition_roots: Vec<(PathBuf, ConfigScope, String)> = Vec::new();
        if let Some(home) = &self.home {
            definition_roots.push((home.clone(), ConfigScope::User, "~/.claude".into()));
        }
        definition_roots.push((
            folder.join(".claude"),
            ConfigScope::Project,
            ".claude".into(),
        ));
        // Personal skills win over project skills of the same name.
        for (root, scope, prefix) in &definition_roots {
            for (name, path, _) in skills_under(fs, &root.join("skills")) {
                let text = read_text(fs, &path).unwrap_or_default();
                let (listing, declared) = listing_text(&text);
                if let Some(declared) = &declared {
                    if declared != &name {
                        diagnostics.push(
                            ConfigDiagnostic::new(
                                "CT-CFG-013",
                                Severity::Warning,
                                format!("Skill folder `{name}` declares name `{declared}`"),
                            )
                            .agent(AgentKind::ClaudeCode)
                            .at(path.display().to_string()),
                        );
                    }
                }
                let shown = declared.unwrap_or_else(|| name.clone());
                let status = if skill_names.insert(shown.clone()) {
                    LoadStatus::Loaded
                } else {
                    diagnostics.push(
                        ConfigDiagnostic::new(
                            "CT-CFG-014",
                            Severity::Info,
                            format!(
                                "Skill `{shown}` is defined more than once; the personal copy wins"
                            ),
                        )
                        .agent(AgentKind::ClaudeCode)
                        .at(path.display().to_string()),
                    );
                    LoadStatus::Shadowed {
                        by: format!("another `{shown}` skill"),
                    }
                };
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label: format!("{prefix}/skills/{name}"),
                    kind: ArtifactKind::Skill,
                    scope: *scope,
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
        for (root, scope, prefix) in &definition_roots {
            for path in markdown_under(fs, &root.join("commands"), 0) {
                let name = path
                    .file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let text = read_text(fs, &path).unwrap_or_default();
                let (listing, _) = listing_text(&text);
                let status = if skill_names.contains(&name) {
                    LoadStatus::Shadowed {
                        by: format!("skill `{name}`"),
                    }
                } else {
                    LoadStatus::Loaded
                };
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label: label_under(root, &path, prefix),
                    kind: ArtifactKind::Command,
                    scope: *scope,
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
        // Project subagents win over user subagents of the same name.
        let mut agent_names = BTreeSet::new();
        for (root, scope, prefix) in definition_roots.iter().rev() {
            for path in markdown_under(fs, &root.join("agents"), 0) {
                let text = read_text(fs, &path).unwrap_or_default();
                let (listing, declared) = listing_text(&text);
                let name = declared.unwrap_or_else(|| {
                    path.file_stem()
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_default()
                });
                let status = if agent_names.insert(name.clone()) {
                    LoadStatus::Loaded
                } else {
                    LoadStatus::Shadowed {
                        by: format!("project subagent `{name}`"),
                    }
                };
                stack.push(StackEntry {
                    path: path.display().to_string(),
                    label: label_under(root, &path, prefix),
                    kind: ArtifactKind::Subagent,
                    scope: *scope,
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

        // 6. Subfolder CLAUDE.md files load when Claude works there.
        for sub in walk_folders(fs, folder, 400) {
            for name in ["CLAUDE.md", "CLAUDE.local.md"] {
                let path = sub.join(name);
                if let Some(text) = fs
                    .stat(&path)
                    .is_readable_file()
                    .then(|| read_text(fs, &path))
                    .flatten()
                {
                    let loaded_text = strip_html_comments(&text);
                    stack.push(StackEntry {
                        path: path.display().to_string(),
                        label: label_under(folder, &path, ""),
                        kind: ArtifactKind::Instructions,
                        scope: ConfigScope::Subdirectory,
                        timing: LoadTiming::Lazy,
                        status: LoadStatus::Loaded,
                        counted_bytes: loaded_text.len() as u64,
                        estimated_tokens: estimate(estimator, &loaded_text),
                        depth: 0,
                        imports: Vec::new(),
                    });
                }
            }
        }

        for entry in &stack {
            if fs.stat(Path::new(&entry.path)).kind == FsKind::Link {
                diagnostics.push(ConfigDiagnostic::new("CT-CFG-017", Severity::Info, "This file is a link. Claude reads its target; edit the target file to change it.").agent(AgentKind::ClaudeCode).at(entry.path.clone()));
            }
        }

        let startup: u64 = stack
            .iter()
            .filter(|entry| {
                matches!(
                    entry.timing,
                    LoadTiming::Startup | LoadTiming::StartupMetadata
                ) && entry.status.loads()
            })
            .map(|entry| entry.estimated_tokens)
            .sum();
        if startup > LARGE_STARTUP_TOKENS {
            diagnostics.push(ConfigDiagnostic::new("CT-CFG-011", Severity::Warning, format!("About {startup} tokens load in every session before you type. Move task-specific guidance into path-scoped rules or skills.")).agent(AgentKind::ClaudeCode));
        }
        let mut budgets = vec![ConfigBudget {
            label: "Loaded at startup".into(),
            used: startup,
            limit: None,
            unit: BudgetUnit::Tokens,
            detail: "Estimated tokens of instructions, rules without paths, auto memory, and skill, command and subagent listings.".into(),
        }];
        if let Some(memory) = stack
            .iter()
            .find(|entry| entry.kind == ArtifactKind::AutoMemory && entry.depth == 0)
        {
            if let Some(text) = read_text(fs, Path::new(&memory.path)) {
                budgets.push(ConfigBudget {
                    label: "MEMORY.md lines".into(),
                    used: formats::line_count(&text),
                    limit: Some(MEMORY_LINE_LIMIT as u64),
                    unit: BudgetUnit::Lines,
                    detail: "Claude loads the first 200 lines or 25 KB of MEMORY.md.".into(),
                });
                budgets.push(ConfigBudget {
                    label: "MEMORY.md size".into(),
                    used: text.len() as u64,
                    limit: Some(MEMORY_BYTE_LIMIT as u64),
                    unit: BudgetUnit::Bytes,
                    detail: "Claude loads the first 200 lines or 25 KB of MEMORY.md.".into(),
                });
            }
        }

        ResolvedConfig {
            agent: AgentKind::ClaudeCode,
            folder: folder.display().to_string(),
            project_root: git_root(fs, folder).map(|root| root.display().to_string()),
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
            ConfigDiagnostic::new(code, severity, message)
                .agent(AgentKind::ClaudeCode)
                .at(path.display().to_string())
        };
        match format_of(path) {
            FileFormat::Json => {
                if let Some(problem) = json_problem(text) {
                    analysis.syntax_ok = false;
                    let mut diagnostic = at(
                        "CT-CFG-001",
                        Severity::Error,
                        format!("Invalid JSON: {}", problem.message),
                    );
                    if let Some(line) = problem.line {
                        diagnostic = diagnostic.line(line);
                    }
                    analysis.diagnostics.push(diagnostic);
                    return analysis;
                }
                let value: Value =
                    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text))
                        .unwrap_or(Value::Null);
                analysis.diagnostics.extend(
                    check_settings_shape(kind, &value)
                        .into_iter()
                        .map(|(severity, message)| at("CT-CFG-020", severity, message)),
                );
                analysis.loaded_chars = 0;
            }
            FileFormat::Markdown => {
                if let Some(front) = split_frontmatter(text) {
                    match parse_frontmatter(&front, known_fields(kind)) {
                        Ok(fields) => {
                            let required: &[&str] = match kind {
                                ArtifactKind::Skill => &["description"],
                                ArtifactKind::Subagent => &["name", "description"],
                                _ => &[],
                            };
                            for key in required {
                                if field(&fields, key).is_none_or(str::is_empty) {
                                    analysis.diagnostics.push(at("CT-CFG-018", Severity::Warning, format!("Frontmatter has no `{key}`; Claude needs it to list this {}", kind.label().to_lowercase())));
                                }
                            }
                            if kind == ArtifactKind::Skill {
                                if let (Some(name), Some(folder)) = (
                                    field(&fields, "name"),
                                    path.parent().and_then(Path::file_name),
                                ) {
                                    if name != folder.to_string_lossy() {
                                        analysis.diagnostics.push(at(
                                            "CT-CFG-013",
                                            Severity::Warning,
                                            format!(
                                                "Skill name `{name}` differs from its folder `{}`",
                                                folder.to_string_lossy()
                                            ),
                                        ));
                                    }
                                }
                            }
                            if !known_fields(kind).is_empty() {
                                for unknown in fields.iter().filter(|field| !field.known) {
                                    analysis.diagnostics.push(at("CT-CFG-021", Severity::Info, format!("`{}` is not a documented field here and may be ignored", unknown.key)));
                                }
                            }
                            analysis.frontmatter = Some(fields);
                        }
                        Err(problem) => {
                            let message = if kind == ArtifactKind::Rule {
                                format!("Invalid frontmatter YAML ({}); Claude would load this rule in every session", problem.message)
                            } else {
                                format!("Invalid frontmatter YAML: {}", problem.message)
                            };
                            let mut diagnostic = at("CT-CFG-002", Severity::Warning, message);
                            if let Some(line) = problem.line {
                                diagnostic = diagnostic.line(line);
                            }
                            analysis.diagnostics.push(diagnostic);
                        }
                    }
                }
                if matches!(kind, ArtifactKind::Instructions | ArtifactKind::AutoMemory) {
                    for (written, line) in claude_imports(text) {
                        let resolved = self.resolve_import(&written, path);
                        analysis.imports.push(ImportEdge {
                            written,
                            resolved: resolved.map(|path| path.display().to_string()),
                            line,
                            status: ImportStatus::Loaded,
                        });
                    }
                }
                if kind == ArtifactKind::AutoMemory
                    && path.file_name().is_some_and(|name| name == "MEMORY.md")
                    && truncate_memory(text).1
                {
                    analysis.diagnostics.push(at(
                        "CT-CFG-010",
                        Severity::Warning,
                        format!(
                            "Only the first {MEMORY_LINE_LIMIT} lines or {} KB load at startup",
                            MEMORY_BYTE_LIMIT / 1024
                        ),
                    ));
                }
                analysis.loaded_chars = formats::char_count(&loaded_text(kind, text));
            }
            _ => analysis.loaded_chars = formats::char_count(text),
        }
        analysis
    }

    fn security_changes(
        &self,
        kind: ArtifactKind,
        before: &str,
        after: &str,
    ) -> Vec<SecurityChange> {
        let parse = |text: &str| {
            serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(text))
                .unwrap_or(Value::Null)
        };
        let (before, after) = (parse(before), parse(after));
        let mut changes = Vec::new();
        match kind {
            ArtifactKind::Settings => {
                let strings = |value: &Value, pointer: &str| -> BTreeSet<String> {
                    value
                        .pointer(pointer)
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                };
                for added in strings(&after, "/permissions/allow")
                    .difference(&strings(&before, "/permissions/allow"))
                {
                    changes.push(SecurityChange {
                        area: "Permissions".into(),
                        description: format!("Allows `{added}` without asking"),
                    });
                }
                for removed in strings(&before, "/permissions/deny")
                    .difference(&strings(&after, "/permissions/deny"))
                {
                    changes.push(SecurityChange {
                        area: "Permissions".into(),
                        description: format!("No longer denies `{removed}`"),
                    });
                }
                let mode = |value: &Value| {
                    value
                        .pointer("/permissions/defaultMode")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                };
                if mode(&after) != mode(&before) {
                    if let Some(mode) = mode(&after).filter(|mode| {
                        matches!(
                            mode.as_str(),
                            "bypassPermissions" | "acceptEdits" | "dontAsk" | "auto"
                        )
                    }) {
                        changes.push(SecurityChange {
                            area: "Permissions".into(),
                            description: format!("Default permission mode becomes `{mode}`"),
                        });
                    }
                }
                let hooks = |value: &Value| -> BTreeSet<String> {
                    let mut out = BTreeSet::new();
                    for (event, groups) in value
                        .get("hooks")
                        .and_then(Value::as_object)
                        .into_iter()
                        .flatten()
                    {
                        for group in groups.as_array().into_iter().flatten() {
                            for handler in group
                                .get("hooks")
                                .and_then(Value::as_array)
                                .into_iter()
                                .flatten()
                            {
                                let target = ["command", "url", "prompt"]
                                    .iter()
                                    .find_map(|key| handler.get(*key).and_then(Value::as_str))
                                    .unwrap_or("");
                                out.insert(format!("{event}: {target}"));
                            }
                        }
                    }
                    out
                };
                for added in hooks(&after).difference(&hooks(&before)) {
                    changes.push(SecurityChange {
                        area: "Hooks".into(),
                        description: format!("Runs `{added}`"),
                    });
                }
                for key in [
                    "apiKeyHelper",
                    "awsAuthRefresh",
                    "awsCredentialExport",
                    "otelHeadersHelper",
                    "statusLine",
                ] {
                    if after.get(key) != before.get(key) && after.get(key).is_some() {
                        changes.push(SecurityChange {
                            area: "Commands".into(),
                            description: format!("`{key}` runs a different command"),
                        });
                    }
                }
                if after.pointer("/sandbox/enabled") == Some(&Value::Bool(false))
                    && before.pointer("/sandbox/enabled") != Some(&Value::Bool(false))
                {
                    changes.push(SecurityChange {
                        area: "Sandbox".into(),
                        description: "Turns the sandbox off".into(),
                    });
                }
                let env = |value: &Value| value.get("env").cloned().unwrap_or(Value::Null);
                if env(&after) != env(&before) {
                    changes.push(SecurityChange {
                        area: "Environment".into(),
                        description: "Changes environment variables passed to tools".into(),
                    });
                }
                if after.get("enableAllProjectMcpServers") == Some(&Value::Bool(true))
                    && before.get("enableAllProjectMcpServers") != Some(&Value::Bool(true))
                {
                    changes.push(SecurityChange {
                        area: "MCP".into(),
                        description: "Approves every server in .mcp.json automatically".into(),
                    });
                }
            }
            ArtifactKind::McpConfig => {
                let servers = |value: &Value| -> BTreeMap<String, String> {
                    value
                        .get("mcpServers")
                        .and_then(Value::as_object)
                        .into_iter()
                        .flatten()
                        .map(|(name, server)| {
                            (
                                name.clone(),
                                format!(
                                    "{} {} {}",
                                    server.get("command").and_then(Value::as_str).unwrap_or(""),
                                    server.get("args").map(Value::to_string).unwrap_or_default(),
                                    server.get("url").and_then(Value::as_str).unwrap_or("")
                                ),
                            )
                        })
                        .collect()
                };
                let (old, new) = (servers(&before), servers(&after));
                for (name, target) in &new {
                    if old.get(name) != Some(target) {
                        changes.push(SecurityChange {
                            area: "MCP".into(),
                            description: format!(
                                "Server `{name}` runs or connects to `{}`",
                                target.trim()
                            ),
                        });
                    }
                }
            }
            _ => {}
        }
        changes
    }

    fn templates(&self) -> Vec<ConfigTemplate> {
        claude_templates()
    }
}

impl ClaudeConfigLayout {
    fn discover_definitions(
        &self,
        b: &Builder<'_>,
        base: &Path,
        prefix: &str,
        scope: ConfigScope,
        out: &mut Vec<ConfigArtifact>,
    ) {
        for (name, skill, resources) in skills_under(b.fs, &base.join("skills")) {
            if let Some(mut artifact) = b.artifact(
                ArtifactKind::Skill,
                scope,
                &skill,
                label_under(base, &skill, prefix),
                LoadTiming::StartupMetadata,
                false,
            ) {
                artifact.name = Some(name.clone());
                artifact.estimated_tokens = read_text(b.fs, &skill)
                    .map(|text| estimate(b.estimator, &listing_text(&text).0));
                out.push(artifact);
            }
            for path in resources {
                if let Some(mut artifact) = b.artifact(
                    ArtifactKind::SkillResource,
                    scope,
                    &path,
                    label_under(base, &path, prefix),
                    LoadTiming::OnDemand,
                    false,
                ) {
                    artifact.name = Some(name.clone());
                    out.push(artifact);
                }
            }
        }
        for (dir, kind, timing) in [
            (
                "agents",
                ArtifactKind::Subagent,
                LoadTiming::StartupMetadata,
            ),
            (
                "commands",
                ArtifactKind::Command,
                LoadTiming::StartupMetadata,
            ),
            (
                "output-styles",
                ArtifactKind::OutputStyle,
                LoadTiming::Settings,
            ),
        ] {
            for path in markdown_under(b.fs, &base.join(dir), 0) {
                if let Some(mut artifact) = b.artifact(
                    kind,
                    scope,
                    &path,
                    label_under(base, &path, prefix),
                    timing,
                    false,
                ) {
                    artifact.name = path
                        .file_stem()
                        .map(|stem| stem.to_string_lossy().into_owned());
                    if timing == LoadTiming::StartupMetadata {
                        artifact.estimated_tokens = read_text(b.fs, &path)
                            .map(|text| estimate(b.estimator, &listing_text(&text).0));
                    }
                    out.push(artifact);
                }
            }
        }
    }
}

fn label_for(folder: &Path, path: &Path) -> String {
    match path.strip_prefix(folder) {
        Ok(rest) => rest.display().to_string().replace('\\', "/"),
        Err(_) => path.display().to_string(),
    }
}

fn rule_timing(fs: &dyn ConfigFs, path: &Path) -> LoadTiming {
    let text = read_text(fs, path).unwrap_or_default();
    match split_frontmatter(&text) {
        Some(front) if parse_frontmatter(&front, &[]).is_ok() => {
            if formats::list_values(&front, "paths").is_some_and(|items| !items.is_empty()) {
                LoadTiming::PathScoped
            } else {
                LoadTiming::Startup
            }
        }
        _ => LoadTiming::Startup,
    }
}

fn memory_timing(path: &Path) -> LoadTiming {
    if path.file_name().is_some_and(|name| name == "MEMORY.md") {
        LoadTiming::Startup
    } else {
        LoadTiming::OnDemand
    }
}

/// The name-and-description text a listing shows, and the declared name.
fn listing_text(text: &str) -> (String, Option<String>) {
    let Some(front) = split_frontmatter(text) else {
        return (String::new(), None);
    };
    let Ok(fields) = parse_frontmatter(&front, &[]) else {
        return (String::new(), None);
    };
    let name = field(&fields, "name").map(str::to_string);
    let description = field(&fields, "description")
        .or_else(|| field(&fields, "when_to_use"))
        .unwrap_or("");
    (
        format!("{}: {description}", name.clone().unwrap_or_default()),
        name,
    )
}

/// Shape checks for structured JSON that the schema would also catch.
fn check_settings_shape(kind: ArtifactKind, value: &Value) -> Vec<(Severity, String)> {
    let mut out = Vec::new();
    let Some(object) = value.as_object() else {
        out.push((
            Severity::Error,
            "The top level must be a JSON object".into(),
        ));
        return out;
    };
    match kind {
        ArtifactKind::Settings => {
            for key in object
                .keys()
                .filter(|key| !SETTINGS_KEYS.contains(&key.as_str()))
            {
                out.push((Severity::Info, format!("`{key}` is not in ContextTrace's list of documented settings (it may be newer)")));
            }
            if let Some(permissions) = object.get("permissions") {
                for list in ["allow", "ask", "deny", "additionalDirectories"] {
                    if let Some(items) = permissions.get(list) {
                        if !items
                            .as_array()
                            .is_some_and(|items| items.iter().all(Value::is_string))
                        {
                            out.push((
                                Severity::Error,
                                format!("`permissions.{list}` must be a list of strings"),
                            ));
                        }
                    }
                }
            }
            if let Some(hooks) = object.get("hooks") {
                match hooks.as_object() {
                    None => out.push((
                        Severity::Error,
                        "`hooks` must be an object keyed by event name".into(),
                    )),
                    Some(map) => {
                        for (event, groups) in map {
                            if !groups.as_array().is_some_and(|groups| {
                                groups
                                    .iter()
                                    .all(|group| group.get("hooks").is_some_and(Value::is_array))
                            }) {
                                out.push((Severity::Error, format!("`hooks.{event}` must be a list of {{\"matcher\", \"hooks\": [...]}} groups")));
                            }
                        }
                    }
                }
            }
            if let Some(env) = object.get("env") {
                if !env
                    .as_object()
                    .is_some_and(|env| env.values().all(Value::is_string))
                {
                    out.push((Severity::Error, "`env` values must all be strings".into()));
                }
            }
        }
        ArtifactKind::McpConfig => match object.get("mcpServers").and_then(Value::as_object) {
            None => out.push((
                Severity::Warning,
                "Expected a top-level `mcpServers` object".into(),
            )),
            Some(servers) => {
                for (name, server) in servers {
                    if server.get("command").is_none() && server.get("url").is_none() {
                        out.push((
                            Severity::Error,
                            format!("Server `{name}` needs a `command` or a `url`"),
                        ));
                    }
                }
            }
        },
        _ => {}
    }
    out
}

fn claude_templates() -> Vec<ConfigTemplate> {
    let template =
        |id: &str, kind, scope, label: &str, relative_path: &str, needs_name: bool, body: &str| {
            ConfigTemplate {
                id: id.into(),
                agent: AgentKind::ClaudeCode,
                kind,
                scope,
                label: label.into(),
                relative_path: relative_path.into(),
                needs_name,
                body: body.into(),
            }
        };
    vec![
        template("claude-project-md", ArtifactKind::Instructions, ConfigScope::Project, "Project CLAUDE.md", "{project}/CLAUDE.md", false,
            "# Project instructions\n\n## Build and test\n\n- \n\n## Conventions\n\n- \n\n<!-- Comments like this are stripped before Claude reads the file. -->\n"),
        template("claude-local-md", ArtifactKind::Instructions, ConfigScope::ProjectLocal, "Personal CLAUDE.local.md", "{project}/CLAUDE.local.md", false,
            "# Personal notes for this project\n\nKeep this file out of version control.\n"),
        template("claude-user-md", ArtifactKind::Instructions, ConfigScope::User, "User CLAUDE.md", "{claude}/CLAUDE.md", false,
            "# Instructions for every project\n\n- \n"),
        template("claude-rule", ArtifactKind::Rule, ConfigScope::Project, "Path-scoped rule", "{project}/.claude/rules/{name}.md", true,
            "---\npaths:\n  - \"src/**/*.ts\"\n---\n\n# Rule\n\nLoaded only when Claude reads or edits a matching file.\n"),
        template("claude-skill", ArtifactKind::Skill, ConfigScope::Project, "Skill", "{project}/.claude/skills/{name}/SKILL.md", true,
            "---\nname: {name}\ndescription: What this skill does and when Claude should use it.\n---\n\n# {name}\n\nOnly the name and description load at startup; this body loads when the skill is used.\n"),
        template("claude-user-skill", ArtifactKind::Skill, ConfigScope::User, "Personal skill", "{claude}/skills/{name}/SKILL.md", true,
            "---\nname: {name}\ndescription: What this skill does and when Claude should use it.\n---\n\n# {name}\n"),
        template("claude-agent", ArtifactKind::Subagent, ConfigScope::Project, "Subagent", "{project}/.claude/agents/{name}.md", true,
            "---\nname: {name}\ndescription: When Claude should delegate to this subagent.\ntools: Read, Grep, Glob\n---\n\nYou are a focused subagent. Describe its role here.\n"),
        template("claude-command", ArtifactKind::Command, ConfigScope::Project, "Slash command", "{project}/.claude/commands/{name}.md", true,
            "---\ndescription: What /{name} does\nargument-hint: [argument]\n---\n\nDo the task with $ARGUMENTS.\n"),
        template("claude-output-style", ArtifactKind::OutputStyle, ConfigScope::User, "Output style", "{claude}/output-styles/{name}.md", true,
            "---\nname: {name}\ndescription: How responses should read\nkeep-coding-instructions: true\n---\n\nRespond concisely.\n"),
        template("claude-settings", ArtifactKind::Settings, ConfigScope::Project, "Project settings.json", "{project}/.claude/settings.json", false,
            "{\n  \"$schema\": \"https://json.schemastore.org/claude-code-settings.json\",\n  \"permissions\": {\n    \"allow\": [],\n    \"deny\": []\n  }\n}\n"),
        template("claude-settings-local", ArtifactKind::Settings, ConfigScope::ProjectLocal, "Personal settings.local.json", "{project}/.claude/settings.local.json", false,
            "{\n  \"$schema\": \"https://json.schemastore.org/claude-code-settings.json\",\n  \"permissions\": {\n    \"allow\": []\n  }\n}\n"),
        template("claude-mcp", ArtifactKind::McpConfig, ConfigScope::Project, "Project .mcp.json", "{project}/.mcp.json", false,
            "{\n  \"mcpServers\": {}\n}\n"),
    ]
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

    fn fixture() -> (Temp, ClaudeConfigLayout, PathBuf) {
        let temp = Temp::new();
        let home = temp.0.join("home");
        let claude = home.join(".claude");
        let repo = temp.0.join("repo");
        write(&claude, "CLAUDE.md", "user rules\n");
        write(
            &claude,
            "settings.json",
            r#"{"permissions":{"allow":["Bash(npm test)"]},"model":"opus"}"#,
        );
        write(&repo, ".git/HEAD", "ref");
        write(
            &repo,
            "CLAUDE.md",
            "# Repo\nSee @docs/extra.md and @missing/file.md\n<!-- hidden -->\n",
        );
        write(&repo, "docs/extra.md", "extra @../CLAUDE.md\n");
        write(&repo, "AGENTS.md", "codex rules\n");
        write(
            &repo,
            ".claude/settings.json",
            r#"{"permissions":{"deny":["Bash(npm test)"]},"model":"sonnet"}"#,
        );
        write(
            &repo,
            ".claude/rules/ts.md",
            "---\npaths:\n  - \"src/**/*.ts\"\n---\nTS rule\n",
        );
        write(
            &repo,
            ".claude/rules/broken.md",
            "---\npaths: [unclosed\n---\nBroken\n",
        );
        write(
            &repo,
            ".claude/skills/review/SKILL.md",
            "---\nname: review\ndescription: Review code\n---\nBody\n",
        );
        write(
            &repo,
            ".mcp.json",
            r#"{"mcpServers":{"db":{"command":"db-mcp","args":["--ro"],"env":{"TOKEN":"x"}}}}"#,
        );
        write(&repo, "src/app/CLAUDE.md", "nested\n");
        let key = claude_project_key(&repo.display().to_string());
        let memory: String = (0..250).map(|n| format!("line {n}\n")).collect();
        write(
            &claude,
            &format!("projects/{key}/memory/MEMORY.md"),
            &memory,
        );
        let layout = ClaudeConfigLayout::with_paths(claude, home, None).with_floor(temp.0.clone());
        (temp, layout, repo)
    }

    #[test]
    fn resolves_the_documented_stack_for_a_folder() {
        let (_temp, layout, repo) = fixture();
        let estimator = HeuristicEstimator::for_code();
        let resolved = layout.resolve(&LocalConfigFs, &repo, &estimator);
        let labels: Vec<(&str, &LoadStatus, u32)> = resolved
            .stack
            .iter()
            .map(|e| (e.label.as_str(), &e.status, e.depth))
            .collect();
        assert_eq!(labels[0].0, "~/.claude/CLAUDE.md");
        assert_eq!(labels[1].0, "CLAUDE.md");
        assert_eq!(
            (labels[2].0, labels[2].2),
            ("extra.md", 1),
            "imports follow their parent"
        );
        let agents = resolved
            .stack
            .iter()
            .find(|e| e.label == "AGENTS.md")
            .unwrap();
        assert!(
            matches!(agents.status, LoadStatus::Ignored { .. }),
            "CLAUDE.md shadows AGENTS.md by default"
        );
        let root = resolved
            .stack
            .iter()
            .find(|e| e.label == "CLAUDE.md")
            .unwrap();
        assert!(root
            .imports
            .iter()
            .any(|edge| edge.status == ImportStatus::Missing));
        let extra = resolved
            .stack
            .iter()
            .find(|e| e.label == "extra.md")
            .unwrap();
        assert_eq!(extra.imports[0].status, ImportStatus::Cycle);
        let memory = resolved
            .stack
            .iter()
            .find(|e| e.kind == ArtifactKind::AutoMemory)
            .unwrap();
        assert!(matches!(memory.status, LoadStatus::Truncated { .. }));
        let rule = resolved
            .stack
            .iter()
            .find(|e| e.label.ends_with("ts.md"))
            .unwrap();
        assert_eq!(rule.timing, LoadTiming::PathScoped);
        let broken = resolved
            .stack
            .iter()
            .find(|e| e.label.ends_with("broken.md"))
            .unwrap();
        assert_eq!(
            broken.timing,
            LoadTiming::Startup,
            "invalid YAML loads every session"
        );
        assert!(resolved
            .stack
            .iter()
            .any(|e| e.timing == LoadTiming::Lazy && e.label == "src/app/CLAUDE.md"));
        assert!(resolved
            .stack
            .iter()
            .any(|e| e.kind == ArtifactKind::Skill && e.timing == LoadTiming::StartupMetadata));
        let codes: BTreeSet<&str> = resolved
            .diagnostics
            .iter()
            .map(|d| d.code.as_str())
            .collect();
        for code in [
            "CT-CFG-002",
            "CT-CFG-003",
            "CT-CFG-005",
            "CT-CFG-010",
            "CT-CFG-012",
            "CT-CFG-015",
            "CT-CFG-019",
        ] {
            assert!(codes.contains(code), "missing {code}: {codes:?}");
        }
        let model = resolved
            .settings
            .values
            .iter()
            .find(|v| v.key == "model" && !v.overridden)
            .unwrap();
        assert_eq!(
            model.value, "\"sonnet\"",
            "project settings override user settings"
        );
        assert_eq!(
            resolved.settings.permissions.len(),
            2,
            "permission lists merge across scopes"
        );
        let db = &resolved.settings.mcp_servers[0];
        assert_eq!(db.target, "db-mcp --ro");
        assert_eq!(db.env_keys, vec!["TOKEN"]);
        assert!(!db.enabled, "project servers need approval");
    }

    #[test]
    fn agents_md_loads_when_no_claude_file_exists() {
        let temp = Temp::new();
        let repo = temp.0.join("repo");
        write(&repo, "AGENTS.md", "shared rules\n");
        let layout =
            ClaudeConfigLayout::with_paths(temp.0.join("home/.claude"), temp.0.join("home"), None)
                .with_floor(temp.0.clone());
        let resolved = layout.resolve(&LocalConfigFs, &repo, &HeuristicEstimator::for_code());
        let agents = resolved
            .stack
            .iter()
            .find(|e| e.label == "AGENTS.md")
            .unwrap();
        assert_eq!(agents.status, LoadStatus::Loaded);
    }

    #[test]
    fn discovery_lists_present_files_and_creatable_placeholders() {
        let (_temp, layout, repo) = fixture();
        let estimator = HeuristicEstimator::for_code();
        let project = layout.discover(&LocalConfigFs, Some(&repo), &estimator);
        let local = project
            .iter()
            .find(|a| a.label == "CLAUDE.local.md")
            .unwrap();
        assert!(local.placeholder);
        assert_eq!(local.editability, Editability::Creatable);
        assert!(project
            .iter()
            .any(|a| a.kind == ArtifactKind::Skill && a.name.as_deref() == Some("review")));
        assert!(project.iter().any(|a| a.kind == ArtifactKind::AutoMemory));
        assert!(project.iter().any(|a| a.scope == ConfigScope::Subdirectory));
        let user = layout.discover(&LocalConfigFs, None, &estimator);
        assert!(user
            .iter()
            .any(|a| a.label == "~/.claude/settings.json" && a.sharing == Sharing::Personal));
    }

    #[test]
    fn analysis_and_security_changes_flag_what_matters() {
        let layout =
            ClaudeConfigLayout::with_paths(PathBuf::from("/h/.claude"), PathBuf::from("/h"), None);
        let bad = layout.analyze(
            ArtifactKind::Settings,
            Path::new("/r/.claude/settings.json"),
            "{ \"a\": }",
        );
        assert!(!bad.syntax_ok);
        let skill = layout.analyze(
            ArtifactKind::Skill,
            Path::new("/r/.claude/skills/x/SKILL.md"),
            "---\nname: y\n---\nbody",
        );
        let codes: Vec<&str> = skill.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"CT-CFG-013") && codes.contains(&"CT-CFG-018"));
        let changes = layout.security_changes(
            ArtifactKind::Settings,
            r#"{"permissions":{"allow":[]}}"#,
            r#"{"permissions":{"allow":["Bash(*)"],"defaultMode":"bypassPermissions"},"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl x"}]}]}}"#,
        );
        assert_eq!(changes.len(), 3);
    }
}
