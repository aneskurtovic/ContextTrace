//! Agent configuration as declared on disk.
//!
//! Session logs say what an agent *was observed* loading. This module models
//! the other half: which configuration and instruction files exist, where an
//! agent would look for them, and what it would load for one working folder.
//! Nothing here performs I/O or knows a concrete file format; agent-specific
//! layouts implement [`crate::ports::ConfigLayout`].
//!
//! Every byte and token figure here is a prediction from files on disk. It is
//! never an observation, and the types keep those two apart: estimated token
//! counts are always labelled as estimates, and evidence from sessions is
//! carried separately in [`ConfigEvidence`].

pub mod policy;
pub mod ports;

use crate::AgentKind;
use serde::{Deserialize, Serialize};

/// What a configuration file is for. Agents share kinds where the concept is
/// the same (both have instruction files and skills).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactKind {
    /// `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, fallbacks.
    Instructions,
    /// Claude `.claude/rules/**/*.md`.
    Rule,
    /// Claude auto memory: `MEMORY.md` and topic files.
    AutoMemory,
    /// Claude subagent persistent memory.
    AgentMemory,
    /// A `SKILL.md`.
    Skill,
    /// A text file shipped beside a `SKILL.md`.
    SkillResource,
    /// Claude `agents/*.md` or Codex `agents/*.toml`.
    Subagent,
    /// Claude `commands/*.md` or Codex `prompts/*.md`.
    Command,
    /// Claude `output-styles/*.md`.
    OutputStyle,
    /// Claude `settings.json` / `settings.local.json`.
    Settings,
    /// Claude `.mcp.json`.
    McpConfig,
    /// Codex `config.toml`.
    AgentConfig,
    /// Codex exec-policy `*.rules`.
    ExecRules,
    /// Codex `hooks.json`.
    Hooks,
    /// Files an agent rewrites itself (`~/.claude.json`). Read-only here.
    AppState,
    /// Managed, remote or admin policy. Always read-only.
    ManagedPolicy,
}

impl ArtifactKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Instructions => "Instructions",
            Self::Rule => "Rule",
            Self::AutoMemory => "Auto memory",
            Self::AgentMemory => "Subagent memory",
            Self::Skill => "Skill",
            Self::SkillResource => "Skill file",
            Self::Subagent => "Subagent",
            Self::Command => "Command",
            Self::OutputStyle => "Output style",
            Self::Settings => "Settings",
            Self::McpConfig => "MCP servers",
            Self::AgentConfig => "Config",
            Self::ExecRules => "Exec rules",
            Self::Hooks => "Hooks",
            Self::AppState => "App state",
            Self::ManagedPolicy => "Managed policy",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileFormat {
    Markdown,
    Json,
    Toml,
    Starlark,
    Text,
}

/// Where a file sits in an agent's precedence. Ordered from broadest to most
/// specific, which is also the order instruction text is concatenated in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfigScope {
    /// Organisation policy installed on this machine or delivered remotely.
    Managed,
    /// Bundled or admin-installed (Codex `/etc/codex`, system skills).
    System,
    /// Plugin-provided.
    Plugin,
    /// The user's own home configuration.
    User,
    /// A folder above the project root that the agent still reads.
    Ancestor,
    /// Shared project configuration, usually committed.
    Project,
    /// Personal project configuration, usually gitignored.
    ProjectLocal,
    /// Below the working folder; loaded only when the agent works there.
    Subdirectory,
}

impl ConfigScope {
    pub fn label(self) -> &'static str {
        match self {
            Self::Managed => "Managed",
            Self::System => "System",
            Self::Plugin => "Plugin",
            Self::User => "User",
            Self::Ancestor => "Parent folder",
            Self::Project => "Project",
            Self::ProjectLocal => "Project (local)",
            Self::Subdirectory => "Subfolder",
        }
    }
}

/// Whether a file is shared with a repository's other users.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sharing {
    /// Tracked by git: changes are shared on commit.
    Tracked,
    /// Ignored by git.
    Ignored,
    /// Inside a repository, neither tracked nor ignored.
    Untracked,
    /// Under the user's home configuration; never part of a repository.
    Personal,
    /// Not inside a git work tree.
    NoRepository,
    /// Git was unavailable or did not answer.
    Unknown,
}

impl Sharing {
    /// Files whose content may reach other people through version control.
    /// Unknown counts as possibly shared: a guardrail should not relax because
    /// git could not be asked.
    pub fn possibly_shared(self) -> bool {
        matches!(self, Self::Tracked | Self::Untracked | Self::Unknown)
    }
}

/// What is on disk at an artifact's path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Presence {
    File {
        bytes: u64,
        /// Seconds since the Unix epoch, when the platform reports it.
        modified: Option<i64>,
    },
    /// A location the agent would read, with nothing there yet.
    Missing,
    /// A symbolic link or Windows reparse point. Read through, never written.
    Link {
        target: Option<String>,
    },
    /// A directory or device where a file was expected.
    NotRegular,
    Unreadable {
        reason: String,
    },
}

impl Presence {
    pub fn exists(&self) -> bool {
        matches!(self, Self::File { .. } | Self::Link { .. })
    }
}

/// When an agent puts a file's content in front of the model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoadTiming {
    /// Injected at session start, every session.
    Startup,
    /// Only a name and description at start; the body on use (skills).
    StartupMetadata,
    /// When the agent touches a file matching the rule's `paths:`.
    PathScoped,
    /// When the agent first works in that subfolder.
    Lazy,
    /// Read on demand by the agent (memory topic files, skill resources).
    OnDemand,
    /// Applied by the agent's runtime; not model-visible text.
    Settings,
    /// Not loaded for this folder; see the entry's status.
    NotLoaded,
}

impl LoadTiming {
    pub fn label(self) -> &'static str {
        match self {
            Self::Startup => "At startup",
            Self::StartupMetadata => "Name and description at startup",
            Self::PathScoped => "When matching files are touched",
            Self::Lazy => "When the agent works in this folder",
            Self::OnDemand => "On demand",
            Self::Settings => "Applied by the CLI",
            Self::NotLoaded => "Not loaded",
        }
    }
}

/// Why a file is or is not editable here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Editability {
    Editable,
    /// Can be created at this location.
    Creatable,
    ReadOnly {
        reason: String,
    },
}

/// One file an agent reads, or would read if it existed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigArtifact {
    pub agent: AgentKind,
    pub kind: ArtifactKind,
    pub scope: ConfigScope,
    pub format: FileFormat,
    /// Absolute local path.
    pub path: String,
    /// Short name relative to its root, for display.
    pub label: String,
    /// Skill, subagent or command name where one exists.
    pub name: Option<String>,
    pub presence: Presence,
    pub timing: LoadTiming,
    pub sharing: Sharing,
    pub editability: Editability,
    /// Character and line counts of the current content, when read.
    pub chars: Option<u64>,
    pub lines: Option<u64>,
    /// Estimated model tokens of the text the agent would load.
    pub estimated_tokens: Option<u64>,
    /// Missing files listed so they can be created are not otherwise noise.
    pub placeholder: bool,
}

/// How a file fared when resolving what an agent loads for one folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum LoadStatus {
    Loaded,
    /// Loaded, but cut at `kept_bytes`.
    Truncated {
        kept_bytes: u64,
    },
    /// Would load, but a budget was already spent.
    Dropped {
        reason: String,
    },
    /// Another file at the same position wins.
    Shadowed {
        by: String,
    },
    /// Present but ignored by this agent configuration.
    Ignored {
        reason: String,
    },
}

impl LoadStatus {
    pub fn loads(&self) -> bool {
        matches!(self, Self::Loaded | Self::Truncated { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportEdge {
    /// The `@path` exactly as written.
    pub written: String,
    pub resolved: Option<String>,
    pub line: u32,
    pub status: ImportStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportStatus {
    Loaded,
    Missing,
    TooDeep,
    Cycle,
    /// Outside the working folder; Claude asks before loading it.
    NeedsApproval,
    Refused,
}

/// One position in the ordered stack an agent loads for a folder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackEntry {
    pub path: String,
    pub label: String,
    pub kind: ArtifactKind,
    pub scope: ConfigScope,
    pub timing: LoadTiming,
    pub status: LoadStatus,
    /// Bytes counted against the agent's own budget, if it has one.
    pub counted_bytes: u64,
    pub estimated_tokens: u64,
    /// Nesting below the entry that imported it; 0 for top-level files.
    pub depth: u32,
    pub imports: Vec<ImportEdge>,
}

/// A size limit the agent enforces, and how much of it a folder uses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigBudget {
    pub label: String,
    pub used: u64,
    pub limit: Option<u64>,
    pub unit: BudgetUnit,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BudgetUnit {
    Bytes,
    Lines,
    Tokens,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    Info,
    Warning,
    Error,
}

/// A finding about configuration. Never carries a matched secret value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigDiagnostic {
    /// Stable code, e.g. `CT-CFG-012`, for scripts and CI.
    pub code: String,
    pub severity: Severity,
    pub agent: Option<AgentKind>,
    pub path: Option<String>,
    pub line: Option<u32>,
    pub message: String,
}

impl ConfigDiagnostic {
    pub fn new(code: &str, severity: Severity, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            severity,
            agent: None,
            path: None,
            line: None,
            message: message.into(),
        }
    }

    pub fn agent(mut self, agent: AgentKind) -> Self {
        self.agent = Some(agent);
        self
    }

    pub fn at(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    pub fn line(mut self, line: u32) -> Self {
        self.line = Some(line);
        self
    }
}

/// A settings value and the file it came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingValue {
    pub key: String,
    /// JSON-rendered value.
    pub value: String,
    pub source: String,
    pub scope: ConfigScope,
    /// Set by managed policy; cannot be overridden by the user.
    pub locked: bool,
    /// Shadowed by a higher-precedence scope.
    pub overridden: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionList {
    Allow,
    Ask,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    pub list: PermissionList,
    pub rule: String,
    pub source: String,
    pub scope: ConfigScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEntry {
    pub event: String,
    pub matcher: Option<String>,
    pub handler: String,
    /// The command, URL or prompt the hook runs. Shown, never executed.
    pub target: String,
    pub source: String,
    pub scope: ConfigScope,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    pub agent: AgentKind,
    pub name: String,
    /// `stdio`, `http`, `sse` or what the file says.
    pub transport: String,
    /// The command or URL. Environment values are never included.
    pub target: String,
    pub enabled: bool,
    pub source: String,
    pub scope: ConfigScope,
    /// Names of environment variables passed to the server, never values.
    pub env_keys: Vec<String>,
    pub overridden: bool,
}

/// Structured read-only view of the settings an agent applies in one folder.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSettings {
    pub values: Vec<SettingValue>,
    pub permissions: Vec<PermissionRule>,
    pub hooks: Vec<HookEntry>,
    pub mcp_servers: Vec<McpServerEntry>,
}

/// What one agent would load when started in one folder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedConfig {
    pub agent: AgentKind,
    pub folder: String,
    pub project_root: Option<String>,
    pub stack: Vec<StackEntry>,
    pub budgets: Vec<ConfigBudget>,
    pub settings: EffectiveSettings,
    pub diagnostics: Vec<ConfigDiagnostic>,
    /// Which documentation the loading rules were written against.
    pub rules_basis: String,
    /// Facts the resolver could not establish and did not guess.
    pub limitations: Vec<String>,
}

/// One field of a Markdown file's YAML frontmatter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontmatterField {
    pub key: String,
    /// The value as written, or a short JSON rendering of structured values.
    pub value: String,
    pub known: bool,
}

/// What parsing one file's current text established.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAnalysis {
    /// Whether the file parses in its format. Saving is refused otherwise
    /// for structured formats, because a broken file can break the CLI.
    pub syntax_ok: bool,
    pub frontmatter: Option<Vec<FrontmatterField>>,
    pub diagnostics: Vec<ConfigDiagnostic>,
    pub imports: Vec<ImportEdge>,
    /// Characters the agent would actually load (e.g. without HTML comments).
    pub loaded_chars: u64,
}

/// A change to settings that can run code or widen what an agent may do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityChange {
    pub area: String,
    pub description: String,
}

/// A starting point for a new file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigTemplate {
    pub id: String,
    pub agent: AgentKind,
    pub kind: ArtifactKind,
    pub scope: ConfigScope,
    pub label: String,
    /// Path starting with a root placeholder (`{project}`, `{claude}`,
    /// `{codex}` or `{agents}`), with `{name}` for a user-chosen name.
    pub relative_path: String,
    pub needs_name: bool,
    pub body: String,
}

/// Where each agent's home configuration lives on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigHomes {
    pub user_home: Option<String>,
    pub claude_home: Option<String>,
    pub codex_home: Option<String>,
    /// `~/.agents`, shared by Codex user skills.
    pub agents_home: Option<String>,
}

/// Session evidence about one configuration file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigEvidence {
    pub path: String,
    /// Sessions, among those examined, that recorded loading this file.
    pub sessions_seen: u32,
    pub sessions_examined: u32,
    pub last_session: Option<String>,
    pub last_agent: Option<AgentKind>,
    pub last_turn: Option<u32>,
    pub last_seen: Option<String>,
    /// Character count the latest session recorded for this file.
    pub recorded_chars: Option<u32>,
    /// Whether the latest recorded body fingerprint equals the file now.
    /// `None` when the session did not retain a fingerprint.
    pub fingerprint_matches: Option<bool>,
    /// Times a skill was invoked in the sessions examined.
    pub invocations: u32,
}
