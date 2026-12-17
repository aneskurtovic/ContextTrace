//! End-to-end configuration edits through the real adapters.

use ct_application::config::ConfigError;
use ct_domain::config::{ArtifactKind, Editability, Sharing};
use ct_domain::AgentKind;
use std::path::{Path, PathBuf};

struct Temp(PathBuf);

impl Temp {
    fn new(name: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("ct-runtime-config-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        let path = std::fs::canonicalize(&path).unwrap();
        let text = path.display().to_string();
        Self(PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text)))
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn workbench(temp: &Temp) -> ct_application::config::ConfigWorkbench {
    let home = temp.0.join("home");
    ct_runtime::config_workbench_at(
        home.join(".claude"),
        home.join(".codex"),
        home,
        temp.0.join("history"),
        temp.0.clone(),
    )
}

#[test]
fn save_conflict_secret_warning_and_restore() {
    let temp = Temp::new("save");
    let repo = temp.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("CLAUDE.md"), "line one\r\nline two\r\n").unwrap();
    let bench = workbench(&temp);
    let path = repo.join("CLAUDE.md");

    let document = bench
        .read(&path, AgentKind::ClaudeCode, ArtifactKind::Instructions)
        .unwrap();
    assert_eq!(document.text, "line one\nline two\n");
    assert_eq!(document.editability, Editability::Editable);
    let base = document.digest.clone().unwrap();

    let edited = "line one\nline two\nkey sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n";
    let check = bench
        .check(
            &path,
            AgentKind::ClaudeCode,
            ArtifactKind::Instructions,
            edited,
            Some(&base),
        )
        .unwrap();
    assert_eq!(check.secrets.len(), 1);
    assert_eq!(check.secrets[0].line, 3);
    assert!(check.blocked.is_none(), "secrets warn but never block");

    let saved = bench
        .save(
            &path,
            AgentKind::ClaudeCode,
            ArtifactKind::Instructions,
            edited,
            Some(&base),
        )
        .unwrap();
    let on_disk = std::fs::read(&path).unwrap();
    assert!(on_disk.ends_with(b"0123456789\r\n"), "CRLF files stay CRLF");
    assert_eq!(saved.snapshot.reason, "edit");

    // A stale base is a conflict and changes nothing.
    let stale = bench.save(
        &path,
        AgentKind::ClaudeCode,
        ArtifactKind::Instructions,
        "x",
        Some(&base),
    );
    assert!(matches!(stale, Err(ConfigError::Conflict { .. })));
    assert_eq!(std::fs::read(&path).unwrap(), on_disk);

    // Restoring the snapshot brings back the original bytes, and is undoable.
    let restored = bench
        .restore(&path, &saved.snapshot.id, Some(&saved.digest))
        .unwrap();
    assert!(restored.is_some());
    assert_eq!(std::fs::read(&path).unwrap(), b"line one\r\nline two\r\n");
    assert_eq!(bench.history(&path).unwrap().len(), 2);
    assert_eq!(bench.purge_history(Some(&path)).unwrap(), 2);
}

#[test]
fn invalid_structured_files_and_session_logs_are_refused() {
    let temp = Temp::new("refuse");
    let repo = temp.0.join("repo");
    std::fs::create_dir_all(repo.join(".claude")).unwrap();
    let bench = workbench(&temp);
    let settings = repo.join(".claude").join("settings.json");
    let broken = bench.save(
        &settings,
        AgentKind::ClaudeCode,
        ArtifactKind::Settings,
        "{ \"model\": ",
        None,
    );
    assert!(matches!(broken, Err(ConfigError::Blocked(_))));
    assert!(!settings.exists());
    let created = bench
        .save(
            &settings,
            AgentKind::ClaudeCode,
            ArtifactKind::Settings,
            "{\"permissions\":{\"allow\":[\"Bash(*)\"]}}",
            None,
        )
        .unwrap();
    assert_eq!(created.snapshot.reason, "create");
    let check = bench
        .check(
            &settings,
            AgentKind::ClaudeCode,
            ArtifactKind::Settings,
            "{\"permissions\":{\"allow\":[\"Bash(*)\",\"WebFetch\"]}}",
            Some(&created.digest),
        )
        .unwrap();
    assert_eq!(check.security.len(), 1);

    let log = temp
        .0
        .join("home")
        .join(".claude")
        .join("projects")
        .join("p")
        .join("s.jsonl");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    std::fs::write(&log, "{}").unwrap();
    let refused = bench.save(
        &log,
        AgentKind::ClaudeCode,
        ArtifactKind::Instructions,
        "changed",
        None,
    );
    assert!(matches!(refused, Err(ConfigError::Refused(_))));
    assert_eq!(std::fs::read(&log).unwrap(), b"{}");
}

#[test]
fn inventory_marks_personal_files_and_templates_land_in_the_right_place() {
    let temp = Temp::new("inventory");
    let repo = temp.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::create_dir_all(temp.0.join("home").join(".claude")).unwrap();
    std::fs::write(
        temp.0.join("home").join(".claude").join("CLAUDE.md"),
        "mine",
    )
    .unwrap();
    let bench = workbench(&temp);
    let global = bench.inventory(None);
    let user = global
        .artifacts
        .iter()
        .find(|a| a.label == "~/.claude/CLAUDE.md")
        .unwrap();
    assert_eq!(user.sharing, Sharing::Personal);
    let project = bench.inventory(Some(&repo));
    assert!(project
        .artifacts
        .iter()
        .any(|a| a.label == "AGENTS.md" && a.agent == AgentKind::Codex));
    let (path, template) = bench
        .instantiate("claude-rule", Some(&repo), Some("api"))
        .unwrap();
    assert_eq!(path, repo.join(".claude").join("rules").join("api.md"));
    assert!(template.body.contains("paths:"));
    let (skill, body) = bench
        .instantiate("codex-user-skill", None, Some("review"))
        .unwrap();
    assert!(skill.ends_with(
        Path::new(".agents")
            .join("skills")
            .join("review")
            .join("SKILL.md")
    ));
    assert!(body.body.contains("name: review"));
    assert!(bench
        .instantiate("claude-rule", Some(&repo), Some("../escape"))
        .is_err());
}
