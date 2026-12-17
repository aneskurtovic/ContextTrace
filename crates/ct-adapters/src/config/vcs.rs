//! Whether configuration files are shared through git.
//!
//! Asks the installed `git` with fixed arguments and no shell. A repository's
//! own `.git/config` can name programs git runs (`core.fsmonitor`), so that
//! setting is overridden; the commands used here run no hooks. Without git,
//! sharing is reported as unknown rather than guessed.

use ct_domain::config::Sharing;
use ct_domain::ports::VcsProbe;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(5);

pub struct GitProbe;

fn git(dir: &Path, args: &[&str], input: Option<Vec<u8>>) -> Option<Vec<u8>> {
    let mut command = Command::new("git");
    command
        .args(["-c", "core.fsmonitor=false", "-C"])
        .arg(dir)
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().ok()?;
    if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
    }
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        bytes
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < TIMEOUT => {
                std::thread::sleep(Duration::from_millis(15))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    reader.join().ok()
}

fn git_literal(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut all = vec!["--literal-pathspecs"];
    all.extend_from_slice(args);
    git(dir, &all, None)
}

fn normalize(path: &str) -> String {
    let path = path.replace('\\', "/");
    if cfg!(windows) {
        path.to_ascii_lowercase()
    } else {
        path
    }
}

fn relative(repo: &Path, path: &Path) -> Option<String> {
    let repo = normalize(&repo.to_string_lossy());
    let repo = repo.trim_end_matches('/');
    let full = path.to_string_lossy().replace('\\', "/");
    let folded = normalize(&full);
    folded
        .strip_prefix(repo)
        .filter(|rest| rest.starts_with('/'))
        .map(|_| full[repo.len() + 1..].to_string())
}

fn nul_list(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|byte| *byte == 0)
        .filter(|item| !item.is_empty())
        .map(|item| normalize(&String::from_utf8_lossy(item)))
        .collect()
}

impl VcsProbe for GitProbe {
    fn repository_root(&self, folder: &Path) -> Option<PathBuf> {
        let output = git(folder, &["rev-parse", "--show-toplevel"], None)?;
        let text = String::from_utf8(output).ok()?;
        let text = text.trim();
        (!text.is_empty()).then(|| PathBuf::from(text))
    }

    fn sharing(&self, repo: &Path, paths: &[PathBuf]) -> Vec<Sharing> {
        let relatives: Vec<Option<String>> =
            paths.iter().map(|path| relative(repo, path)).collect();
        let inside: Vec<&String> = relatives.iter().flatten().collect();
        if inside.is_empty() {
            return vec![Sharing::NoRepository; paths.len()];
        }
        // Literal pathspecs, so a file name is never read as a glob. Batched to
        // stay well inside the Windows command-line limit.
        let mut tracked_bytes = Vec::new();
        for batch in inside.chunks(100) {
            let mut args = vec!["ls-files", "-z", "--cached", "--"];
            args.extend(batch.iter().map(|path| path.as_str()));
            match git_literal(repo, &args) {
                Some(out) => {
                    tracked_bytes.extend(out);
                    tracked_bytes.push(0);
                }
                None => {
                    return relatives
                        .iter()
                        .map(|rel| {
                            if rel.is_some() {
                                Sharing::Unknown
                            } else {
                                Sharing::NoRepository
                            }
                        })
                        .collect()
                }
            }
        }
        let tracked = tracked_bytes;
        let tracked = nul_list(&tracked);
        let untracked: Vec<&String> = inside
            .iter()
            .copied()
            .filter(|path| !tracked.contains(&normalize(path)))
            .collect();
        let ignored = if untracked.is_empty() {
            Some(Vec::new())
        } else {
            let input: Vec<u8> = untracked
                .iter()
                .flat_map(|path| path.as_bytes().iter().copied().chain([0]))
                .collect();
            git(repo, &["check-ignore", "-z", "--stdin"], Some(input)).map(|out| nul_list(&out))
        };
        relatives
            .iter()
            .map(|rel| match rel {
                None => Sharing::NoRepository,
                Some(rel) if tracked.contains(&normalize(rel)) => Sharing::Tracked,
                Some(rel) => match &ignored {
                    Some(ignored) if ignored.contains(&normalize(rel)) => Sharing::Ignored,
                    Some(_) => Sharing::Untracked,
                    None => Sharing::Unknown,
                },
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::test_support::Temp;

    #[test]
    fn classifies_tracked_ignored_and_untracked_files_when_git_is_present() {
        let temp = Temp::new();
        let Some(_) = git(&temp.0, &["init", "-q"], None) else {
            return; // git is not installed on this machine
        };
        std::fs::write(temp.0.join(".gitignore"), "CLAUDE.local.md\n").unwrap();
        std::fs::write(temp.0.join("CLAUDE.md"), "shared").unwrap();
        std::fs::write(temp.0.join("CLAUDE.local.md"), "mine").unwrap();
        std::fs::write(temp.0.join("AGENTS.md"), "new").unwrap();
        git(&temp.0, &["add", "CLAUDE.md"], None).unwrap();
        let probe = GitProbe;
        let Some(root) = probe.repository_root(&temp.0) else {
            return;
        };
        let sharing = probe.sharing(
            &root,
            &[
                root.join("CLAUDE.md"),
                root.join("CLAUDE.local.md"),
                root.join("AGENTS.md"),
                std::env::temp_dir().join("elsewhere.md"),
            ],
        );
        assert_eq!(
            sharing,
            vec![
                Sharing::Tracked,
                Sharing::Ignored,
                Sharing::Untracked,
                Sharing::NoRepository
            ]
        );
    }
}
