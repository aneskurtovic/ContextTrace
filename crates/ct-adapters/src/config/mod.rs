//! Configuration files: local reads, atomic writes, history and git sharing.
//!
//! Agent-specific layouts live with each agent's adapter
//! ([`crate::claude_code::config`], [`crate::codex::config`]); this module
//! holds what they share.

pub mod formats;
pub mod fs;
pub mod history;
pub mod vcs;
pub mod write;

pub use fs::LocalConfigFs;
pub use history::FileConfigHistory;
pub use vcs::GitProbe;
pub use write::{sha256_hex, AtomicConfigWriter};

use ct_domain::ports::{ConfigFs, TokenEstimator};
use std::path::{Path, PathBuf};

/// Read a file as text the way an agent would, following links. Invalid
/// UTF-8 is replaced rather than refused: agents read such files too.
pub(crate) fn read_text(fs: &dyn ConfigFs, path: &Path) -> Option<String> {
    fs.read(path, true)
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) fn estimate(estimator: &dyn TokenEstimator, text: &str) -> u64 {
    u64::from(estimator.count_text(text).tokens())
}

/// Folders below `root` that hold instruction files, skipping build output,
/// dependencies and version-control internals. Bounded so a huge monorepo
/// cannot stall discovery.
pub(crate) fn walk_folders(fs: &dyn ConfigFs, root: &Path, max_folders: usize) -> Vec<PathBuf> {
    const SKIP: [&str; 12] = [
        ".git",
        "node_modules",
        "target",
        "dist",
        "build",
        "out",
        ".venv",
        "venv",
        "__pycache__",
        ".next",
        "vendor",
        "bin",
    ];
    let mut folders = Vec::new();
    let mut queue = std::collections::VecDeque::from([(root.to_path_buf(), 0usize)]);
    while let Some((folder, depth)) = queue.pop_front() {
        if folders.len() >= max_folders {
            break;
        }
        for (name, kind) in fs.list(&folder) {
            if kind != ct_domain::ports::FsKind::Dir
                || depth >= 8
                || SKIP.iter().any(|skip| name.eq_ignore_ascii_case(skip))
                || (name.starts_with('.')
                    && name != ".claude"
                    && name != ".codex"
                    && name != ".agents")
            {
                continue;
            }
            let child = folder.join(&name);
            if name == ".claude" || name == ".codex" || name == ".agents" {
                continue;
            }
            folders.push(child.clone());
            queue.push_back((child, depth + 1));
        }
    }
    folders
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    /// A temporary folder removed on drop. Canonicalised so tests compare
    /// the same spelling the filesystem reports.
    pub struct Temp(pub PathBuf);

    impl Temp {
        pub fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "ct-config-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).unwrap();
            let path = ct_domain::local_paths::canonical_local_path(
                &std::fs::canonicalize(&path).unwrap(),
            );
            Self(path)
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

/// Files below `root`, relative to it with `/` separators, for matching
/// path-scoped rules. Bounded; the flag reports whether the walk was cut off.
pub(crate) fn walk_files(fs: &dyn ConfigFs, root: &Path, max_files: usize) -> (Vec<String>, bool) {
    const SKIP: [&str; 6] = [
        ".git",
        "node_modules",
        "target",
        ".venv",
        "venv",
        "__pycache__",
    ];
    let mut files = Vec::new();
    let mut queue = std::collections::VecDeque::from([(root.to_path_buf(), String::new(), 0usize)]);
    while let Some((folder, prefix, depth)) = queue.pop_front() {
        for (name, kind) in fs.list(&folder) {
            if files.len() >= max_files {
                return (files, true);
            }
            let relative = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            match kind {
                ct_domain::ports::FsKind::Dir
                    if depth < 24 && !SKIP.iter().any(|skip| name.eq_ignore_ascii_case(skip)) =>
                {
                    queue.push_back((folder.join(&name), relative, depth + 1));
                }
                ct_domain::ports::FsKind::File | ct_domain::ports::FsKind::Link => {
                    files.push(relative)
                }
                _ => {}
            }
        }
    }
    (files, false)
}

/// Expand `{a,b}` alternatives, as Claude's `paths:` globs allow.
pub(crate) fn expand_braces(pattern: &str) -> Vec<String> {
    let Some(open) = pattern.find('{') else {
        return vec![pattern.to_string()];
    };
    let Some(close) = pattern[open..].find('}').map(|offset| open + offset) else {
        return vec![pattern.to_string()];
    };
    let (head, inner, tail) = (
        &pattern[..open],
        &pattern[open + 1..close],
        &pattern[close + 1..],
    );
    inner
        .split(',')
        .flat_map(|choice| expand_braces(&format!("{head}{choice}{tail}")))
        .take(1_000)
        .collect()
}

/// Whether any file matches a path-scoped rule's glob.
pub(crate) fn glob_matches_any(pattern: &str, files: &[String]) -> bool {
    let options = glob::MatchOptions {
        case_sensitive: !cfg!(windows),
        require_literal_separator: true,
        require_literal_leading_dot: false,
    };
    expand_braces(pattern.trim_start_matches("./"))
        .iter()
        .any(|expanded| {
            let expanded = expanded.trim_start_matches('/');
            let Ok(compiled) = glob::Pattern::new(expanded) else {
                return true; // An unparseable glob is not evidence it matches nothing.
            };
            files
                .iter()
                .any(|file| compiled.matches_with(file, options))
        })
}

/// Claude's auto-memory folder name for a project path: every character
/// other than an ASCII letter or digit becomes `-`.
pub fn claude_project_key(path: &str) -> String {
    path.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

#[cfg(test)]
mod helper_tests {
    use super::*;

    #[test]
    fn braces_and_globs_match_like_rule_paths() {
        assert_eq!(
            expand_braces("src/*.{ts,tsx}"),
            vec!["src/*.ts", "src/*.tsx"]
        );
        let files = vec![
            "src/a.ts".to_string(),
            "README.md".to_string(),
            "docs/x/y.md".to_string(),
        ];
        assert!(glob_matches_any("**/*.ts", &files));
        assert!(glob_matches_any("src/**/*", &files));
        assert!(glob_matches_any("/*.md", &files));
        assert!(!glob_matches_any("/*.rs", &files));
        assert!(!glob_matches_any("lib/**/*.{rs,go}", &files));
        assert_eq!(
            claude_project_key(r"C:\Users\dev\source\repos\ContextTrace"),
            "C--Users-dev-source-repos-ContextTrace"
        );
    }
}
