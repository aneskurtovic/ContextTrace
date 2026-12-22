# Architecture

```text
ct-cli ──┐
         ├── ct-runtime ──┬── ct-application ──┐
ct-ui ───┘                └── ct-adapters ─────┴── ct-domain
```

| Crate | Responsibility |
|---|---|
| `ct-domain` | Session and snapshot models, token confidence, calibration and port traits. The `config` module models configuration files, load stacks and findings, and holds the pure write policy (`classify_target`). |
| `ct-application` | Use cases such as reconstruction, comparison, exports and notifications. `ConfigWorkbench` inventories, resolves, checks, saves and restores configuration files; `config_evidence` matches them against recorded sessions. |
| `ct-adapters` | Agent parsers, filesystem access, tokenizers and price catalog access. For configuration: the Claude Code and Codex layouts (where each agent looks and how it loads), bounded local reads, the atomic writer, snapshot history and the git probe. |
| `ct-runtime` | Shared adapter and tokenizer configuration, including the configuration workbench and its history folder. |
| `ct-cli` | Terminal commands, machine-readable output and the local stdio MCP server. `ct config` and the MCP configuration tools read only. |
| `ct-ui` | Tauri commands and the React desktop interface, including the Config view, the only place configuration is written. |

The domain layer has no I/O or agent-specific formats. New agent support
starts with the domain port, runtime registration and fixtures. See the
[fixture update procedure](FORMAT-COMPATIBILITY.md#update-procedure).

## Context invariants

[`TokenCount`](../crates/ct-domain/src/model/tokens.rs) retains the confidence
of a measurement. Combining observed and estimated values yields an estimate.
The snapshot constructor checks that item counts plus the residual equal the
declared total. See [methodology](methodology.md) for how calibration and
incomplete evidence affect those values.

Content analysis uses fingerprints of model-visible payloads for duplicate
groups. Opaque content is skipped. Compressibility ranks likely low-information
items and cannot determine whether a block was needed. Use
`ct context --no-content-analysis` to skip this pass.

## Archive storage and recovery

`manifest.ndjson` records the latest acknowledged revision for each agent and
session ID. New copies use `sessions/<agent>/<id>.<sha256>.jsonl`. Entries without
`versioned_copy` still resolve to `sessions/<agent>/<id>.jsonl`. Older app
versions cannot read the new revision layout.

Writers coordinate through an OS-held `writer.lock` and use unique scratch
files. The lock file can remain after the handle is released. Copied bytes
are synced before their manifest entry. An interrupted manifest tail is
retained and isolated from subsequent entries, and failed metadata commits
preserve previous acknowledged copies.

Keep the entire archive directory when recovering metadata. Unreferenced
revisions are retained and a retry can reuse an intact digest-named copy.
General orphan reconciliation is unavailable. Local file-sync tests cover the
write protocol. Power-loss durability depends on the filesystem.

## Config write protocol

Session logs are never written. Configuration files are written only by the
desktop Config view, and only through this sequence:

1. **Discovery names the file.** The inventory, the resolved stack and the
   template picker register each file under an opaque target id. The webview
   sends ids, never paths, to read, check or save. A folder path is accepted
   only for discovery and must be an existing absolute local directory.
2. **Policy approves the path.** `classify_target` is the only constructor of
   an `EditableTarget`. It refuses session data, credentials (`.env`,
   `auth.json`, `.credentials.json`), files an agent maintains itself
   (`~/.claude.json`, remote and policy caches), managed policy, anything under
   `.git`, and paths that are not configuration files of a known shape.
   Credential files are not read either.
3. **A check runs before the diff.** `ConfigWorkbench::check` parses the new
   text in its format and blocks saving a JSON or TOML file that does not
   parse. It lists changes that can run code or widen permissions (hooks,
   allow rules, MCP servers, sandbox and approval settings), which the user
   accepts with a separate **Allow and save** button. It also warns about credential-shaped values on added
   lines, reporting the kind and line but never the value. Secret findings
   warn and never block.
4. **A snapshot is kept before any write.** The bytes about to be replaced, or
   the fact that the file did not exist, are recorded under
   `<archive root>/config-history`, keeping the newest 50 per file and 90 days.
   If the snapshot fails, nothing is written.
5. **The replacement is atomic and guarded.** The writer creates a new file
   beside the target, syncs it, compares the target's SHA-256 with the digest
   the editor started from immediately before renaming, and renames it over
   the original. A different digest is a conflict: the view shows both
   versions instead of overwriting. Links and paths through junctions are
   refused. On Windows, a rename blocked by another process is retried
   briefly. Line endings and a byte-order mark are preserved.

A restore follows the same steps, so restoring is itself undoable. The open
file's digest is polled every few seconds, so an edit made by an agent CLI or
another editor while the file is open is noticed before a save.
