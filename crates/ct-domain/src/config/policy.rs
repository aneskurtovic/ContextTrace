//! Which files ContextTrace may write.
//!
//! Session logs are read-only forever, and so are credentials and the state
//! files the agents rewrite themselves. Rather than listing everything that
//! must not be written, this policy names the few configuration shapes that
//! may be, and refuses the rest. [`EditableTarget`] can only be obtained from
//! [`classify_target`], so a writer that accepts one cannot be handed a path
//! the policy never approved.
//!
//! The policy is pure and works on path shape alone. The writer separately
//! refuses links, non-regular files and non-local drives at write time.

use super::FileFormat;
use crate::local_paths::local_absolute;
use std::path::{Path, PathBuf};

/// The home directories that change how a path is judged.
#[derive(Debug, Clone, Default)]
pub struct PolicyRoots {
    pub claude_home: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
    pub agents_home: Option<PathBuf>,
    /// Codex `project_doc_fallback_filenames`, which are instruction files too.
    pub extra_instruction_names: Vec<String>,
}

/// A path the policy approved for writing. Constructed only by
/// [`classify_target`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditableTarget {
    path: PathBuf,
    format: FileFormat,
}

impl EditableTarget {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn format(&self) -> FileFormat {
        self.format
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteRefusal {
    /// Not an ordinary absolute local path.
    UnsafePath,
    /// Session transcripts and history. Never written.
    SessionData,
    Credentials,
    /// A file the agent maintains itself.
    AgentState,
    /// Installed or delivered by an administrator.
    Managed,
    /// Not a configuration file this tool edits.
    NotConfiguration,
}

impl WriteRefusal {
    pub fn message(self) -> &'static str {
        match self {
            Self::UnsafePath => "only ordinary local paths can be edited",
            Self::SessionData => "session logs and history are never modified",
            Self::Credentials => "credential files are never read or modified",
            Self::AgentState => "the agent maintains this file itself",
            Self::Managed => "managed policy is read-only",
            Self::NotConfiguration => "this is not a configuration file ContextTrace edits",
        }
    }
}

impl std::fmt::Display for WriteRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

const CREDENTIAL_NAMES: [&str; 3] = [".credentials.json", "auth.json", ".env"];
const STATE_NAMES: [&str; 6] = [
    ".claude.json",
    "remote-settings.json",
    "policy-limits.json",
    "models_cache.json",
    "cloud-config-bundle-cache.json",
    "history.jsonl",
];
const MANAGED_NAMES: [&str; 3] = [
    "managed-settings.json",
    "requirements.toml",
    "managed_config.toml",
];
const INSTRUCTION_NAMES: [&str; 4] = [
    "CLAUDE.md",
    "CLAUDE.local.md",
    "AGENTS.md",
    "AGENTS.override.md",
];

/// Decide whether `path` may be written.
pub fn classify_target(path: &Path, roots: &PolicyRoots) -> Result<EditableTarget, WriteRefusal> {
    let text = path.to_string_lossy();
    if !local_absolute(&text) {
        return Err(WriteRefusal::UnsafePath);
    }
    let parts = components(&text);
    if parts.iter().any(|part| part == "." || part == "..") {
        return Err(WriteRefusal::UnsafePath);
    }
    let Some(name) = parts.last().cloned() else {
        return Err(WriteRefusal::UnsafePath);
    };

    // Content-type refusals apply wherever the file sits.
    if has_extension(
        &name,
        &["jsonl", "sqlite", "sqlite-shm", "sqlite-wal", "db"],
    ) {
        return Err(WriteRefusal::SessionData);
    }
    if CREDENTIAL_NAMES.iter().any(|item| eq(&name, item)) {
        return Err(WriteRefusal::Credentials);
    }
    if STATE_NAMES.iter().any(|item| eq(&name, item)) || fold(&name).contains(".signature") {
        return Err(WriteRefusal::AgentState);
    }
    if MANAGED_NAMES.iter().any(|item| eq(&name, item)) || under_managed_location(&parts) {
        return Err(WriteRefusal::Managed);
    }
    if parts.iter().any(|part| eq(part, ".git")) {
        return Err(WriteRefusal::NotConfiguration);
    }

    let ok = |format| {
        Ok(EditableTarget {
            path: path.to_path_buf(),
            format,
        })
    };

    if let Some(rest) = relative_to(&parts, roots.claude_home.as_deref()) {
        return match claude_home_format(&rest) {
            Some(format) => ok(format),
            None if eq_first(&rest, &["projects", "sessions", "file-history"]) => {
                Err(WriteRefusal::SessionData)
            }
            None => Err(WriteRefusal::AgentState),
        };
    }
    if let Some(rest) = relative_to(&parts, roots.codex_home.as_deref()) {
        return match codex_home_format(&rest, &roots.extra_instruction_names) {
            Some(format) => ok(format),
            None if eq_first(&rest, &["sessions", "archived_sessions", "log"]) => {
                Err(WriteRefusal::SessionData)
            }
            None => Err(WriteRefusal::AgentState),
        };
    }
    if let Some(rest) = relative_to(&parts, roots.agents_home.as_deref()) {
        return if skill_markdown(&rest, "skills") {
            ok(FileFormat::Markdown)
        } else {
            Err(WriteRefusal::NotConfiguration)
        };
    }
    match project_format(&parts, &roots.extra_instruction_names) {
        Some(format) => ok(format),
        None => Err(WriteRefusal::NotConfiguration),
    }
}

fn claude_home_format(rest: &[String]) -> Option<FileFormat> {
    match rest {
        [name] if eq(name, "CLAUDE.md") => Some(FileFormat::Markdown),
        [name] if eq(name, "settings.json") || eq(name, "settings.local.json") => {
            Some(FileFormat::Json)
        }
        [dir, .., name]
            if is_md(name)
                && (eq(dir, "rules")
                    || eq(dir, "agents")
                    || eq(dir, "commands")
                    || eq(dir, "output-styles"))
                && rest.len() >= 2 =>
        {
            Some(FileFormat::Markdown)
        }
        [dir, _agent, .., name] if eq(dir, "agent-memory") && is_md(name) => {
            Some(FileFormat::Markdown)
        }
        // Auto memory is the only editable content under `projects/`, which
        // otherwise holds session transcripts.
        [dir, _project, memory, .., name]
            if eq(dir, "projects") && eq(memory, "memory") && is_md(name) =>
        {
            Some(FileFormat::Markdown)
        }
        _ if skill_markdown(rest, "skills") => Some(FileFormat::Markdown),
        _ => None,
    }
}

fn codex_home_format(rest: &[String], extra: &[String]) -> Option<FileFormat> {
    match rest {
        [name] if eq(name, "AGENTS.md") || eq(name, "AGENTS.override.md") => {
            Some(FileFormat::Markdown)
        }
        [name] if extra.iter().any(|item| eq(name, item)) && is_md(name) => {
            Some(FileFormat::Markdown)
        }
        [name] if eq(name, "config.toml") => Some(FileFormat::Toml),
        [name] if eq(name, "hooks.json") => Some(FileFormat::Json),
        [dir, name] if eq(dir, "rules") && has_extension(name, &["rules"]) => {
            Some(FileFormat::Starlark)
        }
        [dir, name] if eq(dir, "agents") && has_extension(name, &["toml"]) => {
            Some(FileFormat::Toml)
        }
        [dir, name] if eq(dir, "prompts") && is_md(name) => Some(FileFormat::Markdown),
        _ if skill_markdown(rest, "skills") => Some(FileFormat::Markdown),
        _ => None,
    }
}

fn project_format(parts: &[String], extra: &[String]) -> Option<FileFormat> {
    let name = parts.last()?;
    let parent = parts
        .len()
        .checked_sub(2)
        .map(|index| parts[index].as_str());
    if INSTRUCTION_NAMES.iter().any(|item| eq(name, item))
        || (extra.iter().any(|item| eq(name, item)) && is_md(name))
    {
        return Some(FileFormat::Markdown);
    }
    if eq(name, ".mcp.json") {
        return Some(FileFormat::Json);
    }
    if parent.is_some_and(|dir| eq(dir, ".claude"))
        && (eq(name, "settings.json") || eq(name, "settings.local.json"))
    {
        return Some(FileFormat::Json);
    }
    if parent.is_some_and(|dir| eq(dir, ".codex")) && eq(name, "config.toml") {
        return Some(FileFormat::Toml);
    }
    if parent.is_some_and(|dir| eq(dir, ".codex")) && eq(name, "hooks.json") {
        return Some(FileFormat::Json);
    }
    // Look for the innermost `.claude`, `.codex` or `.agents` folder.
    let anchor = parts
        .iter()
        .rposition(|part| eq(part, ".claude") || eq(part, ".codex") || eq(part, ".agents"))?;
    let base = &parts[anchor];
    let rest = &parts[anchor + 1..];
    if eq(base, ".claude") {
        return match rest {
            [dir, .., file]
                if is_md(file)
                    && (eq(dir, "rules")
                        || eq(dir, "agents")
                        || eq(dir, "commands")
                        || eq(dir, "output-styles")) =>
            {
                Some(FileFormat::Markdown)
            }
            [dir, _agent, .., file]
                if is_md(file) && (eq(dir, "agent-memory") || eq(dir, "agent-memory-local")) =>
            {
                Some(FileFormat::Markdown)
            }
            _ if skill_markdown(rest, "skills") => Some(FileFormat::Markdown),
            _ => None,
        };
    }
    if eq(base, ".codex") {
        return match rest {
            [dir, file] if eq(dir, "rules") && has_extension(file, &["rules"]) => {
                Some(FileFormat::Starlark)
            }
            [dir, file] if eq(dir, "agents") && has_extension(file, &["toml"]) => {
                Some(FileFormat::Toml)
            }
            _ if skill_markdown(rest, "skills") => Some(FileFormat::Markdown),
            _ => None,
        };
    }
    skill_markdown(rest, "skills").then_some(FileFormat::Markdown)
}

/// `skills/<name>/…/*.md`, excluding bundled system skill caches.
fn skill_markdown(rest: &[String], dir: &str) -> bool {
    matches!(rest, [root, skill, .., file]
        if eq(root, dir) && !skill.starts_with('.') && is_md(file) && rest.len() >= 3)
}

fn under_managed_location(parts: &[String]) -> bool {
    let joined = parts.join("/");
    let joined = fold(&joined);
    [
        "c:/program files/claudecode",
        "c:/programdata/openai",
        "/etc/claude-code",
        "/etc/codex",
        "/library/application support/claudecode",
    ]
    .iter()
    .any(|prefix| joined == *prefix || joined.starts_with(&format!("{prefix}/")))
        || parts.iter().any(|part| eq(part, "managed-settings.d"))
}

fn components(text: &str) -> Vec<String> {
    let normalized = text.replace('\\', "/");
    let mut parts: Vec<String> = Vec::new();
    for (index, part) in normalized.split('/').enumerate() {
        if part.is_empty() {
            if index == 0 {
                // A Unix root keeps a leading empty marker so prefixes compare.
                parts.push(String::new());
            }
            continue;
        }
        parts.push(part.to_string());
    }
    parts
}

fn relative_to(parts: &[String], root: Option<&Path>) -> Option<Vec<String>> {
    let root = components(&root?.to_string_lossy());
    if root.len() >= parts.len() {
        return None;
    }
    root.iter()
        .zip(parts)
        .all(|(left, right)| eq(left, right))
        .then(|| parts[root.len()..].to_vec())
}

fn eq_first(rest: &[String], names: &[&str]) -> bool {
    rest.first()
        .is_some_and(|first| names.iter().any(|name| eq(first, name)))
}

fn is_md(name: &str) -> bool {
    has_extension(name, &["md"])
}

fn has_extension(name: &str, extensions: &[&str]) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty() && extensions.iter().any(|item| ext.eq_ignore_ascii_case(item))
    })
}

/// Windows paths compare case-insensitively; Unix paths do not.
fn eq(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn fold(text: &str) -> String {
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(rel: &str) -> PathBuf {
        PathBuf::from(if cfg!(windows) {
            format!("C:/u/{rel}")
        } else {
            format!("/u/{rel}")
        })
    }

    fn roots() -> PolicyRoots {
        PolicyRoots {
            claude_home: Some(root(".claude")),
            codex_home: Some(root(".codex")),
            agents_home: Some(root(".agents")),
            extra_instruction_names: vec!["TEAM.md".into()],
        }
    }

    fn check(rel: &str) -> Result<FileFormat, WriteRefusal> {
        classify_target(&root(rel), &roots()).map(|target| target.format())
    }

    #[test]
    fn session_logs_credentials_and_agent_state_are_never_writable() {
        for (path, refusal) in [
            (".claude/projects/p/abc.jsonl", WriteRefusal::SessionData),
            (".claude/projects/p/sub/agent.md", WriteRefusal::SessionData),
            (".claude/history.jsonl", WriteRefusal::SessionData),
            (
                ".codex/sessions/2026/01/01/rollout.jsonl",
                WriteRefusal::SessionData,
            ),
            (
                ".codex/archived_sessions/notes.md",
                WriteRefusal::SessionData,
            ),
            ("repo/notes.jsonl", WriteRefusal::SessionData),
            (".codex/state.sqlite", WriteRefusal::SessionData),
            (".claude/.credentials.json", WriteRefusal::Credentials),
            (".codex/auth.json", WriteRefusal::Credentials),
            ("repo/.env", WriteRefusal::Credentials),
            (".claude.json", WriteRefusal::AgentState),
            (".claude/remote-settings.json", WriteRefusal::AgentState),
            (".claude/policy-limits.json", WriteRefusal::AgentState),
            (".claude/x.signature.json", WriteRefusal::AgentState),
            (".claude/statusline.js", WriteRefusal::AgentState),
            (
                ".claude/plugins/cache/p/skills/a/SKILL.md",
                WriteRefusal::AgentState,
            ),
            (
                ".codex/skills/.system/plan/SKILL.md",
                WriteRefusal::AgentState,
            ),
            (".codex/memories/notes.md", WriteRefusal::AgentState),
            ("repo/managed-settings.json", WriteRefusal::Managed),
            ("repo/.git/CLAUDE.md", WriteRefusal::NotConfiguration),
            ("repo/settings.json", WriteRefusal::NotConfiguration),
            ("repo/README.md", WriteRefusal::NotConfiguration),
            ("repo/src/main.rs", WriteRefusal::NotConfiguration),
        ] {
            assert_eq!(check(path), Err(refusal), "{path}");
        }
    }

    #[test]
    fn configuration_shapes_are_writable_with_their_format() {
        use FileFormat::*;
        for (path, format) in [
            (".claude/CLAUDE.md", Markdown),
            (".claude/settings.json", Json),
            (".claude/settings.local.json", Json),
            (".claude/rules/style/rust.md", Markdown),
            (".claude/agents/reviewer.md", Markdown),
            (".claude/commands/ship.md", Markdown),
            (".claude/output-styles/terse.md", Markdown),
            (".claude/skills/grill/SKILL.md", Markdown),
            (".claude/skills/grill/refs/guide.md", Markdown),
            (".claude/agent-memory/reviewer/MEMORY.md", Markdown),
            (".claude/projects/C--repo/memory/MEMORY.md", Markdown),
            (".claude/projects/C--repo/memory/topic.md", Markdown),
            (".codex/AGENTS.md", Markdown),
            (".codex/AGENTS.override.md", Markdown),
            (".codex/TEAM.md", Markdown),
            (".codex/config.toml", Toml),
            (".codex/hooks.json", Json),
            (".codex/rules/default.rules", Starlark),
            (".codex/agents/reviewer.toml", Toml),
            (".codex/prompts/fix.md", Markdown),
            (".codex/skills/legacy/SKILL.md", Markdown),
            (".agents/skills/review/SKILL.md", Markdown),
            ("repo/CLAUDE.md", Markdown),
            ("repo/sub/CLAUDE.local.md", Markdown),
            ("repo/AGENTS.override.md", Markdown),
            ("repo/TEAM.md", Markdown),
            ("repo/.mcp.json", Json),
            ("repo/.claude/CLAUDE.md", Markdown),
            ("repo/.claude/settings.local.json", Json),
            ("repo/.claude/rules/api.md", Markdown),
            ("repo/.claude/agent-memory-local/a/MEMORY.md", Markdown),
            ("repo/.claude/skills/s/SKILL.md", Markdown),
            ("repo/.agents/skills/s/SKILL.md", Markdown),
            ("repo/.codex/config.toml", Toml),
            ("repo/.codex/rules/team.rules", Starlark),
            ("repo/.codex/agents/explorer.toml", Toml),
            ("repo/.codex/skills/s/SKILL.md", Markdown),
        ] {
            assert_eq!(check(path), Ok(format), "{path}");
        }
    }

    #[test]
    fn foreign_and_traversing_paths_are_refused_before_shape() {
        for path in [
            r"\\server\share\CLAUDE.md",
            "relative/CLAUDE.md",
            "C:CLAUDE.md",
        ] {
            assert_eq!(
                classify_target(Path::new(path), &roots()),
                Err(WriteRefusal::UnsafePath),
                "{path}"
            );
        }
        assert_eq!(
            check("repo/../.claude/.credentials.json"),
            Err(WriteRefusal::UnsafePath)
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_compare_without_case_and_managed_locations_are_locked() {
        assert_eq!(check(".CLAUDE/Settings.JSON"), Ok(FileFormat::Json));
        assert_eq!(
            check(".claude/PROJECTS/p/Session.JSONL"),
            Err(WriteRefusal::SessionData)
        );
        assert_eq!(
            classify_target(Path::new("C:/Program Files/ClaudeCode/CLAUDE.md"), &roots()),
            Err(WriteRefusal::Managed)
        );
    }
}
