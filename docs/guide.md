# User guide

This guide describes common workflows. All IDs, paths and sample values below
are fictional. See [methodology](methodology.md) for measurement limits and
[format compatibility](FORMAT-COMPATIBILITY.md) for supported input.

## Finding and resuming sessions

The desktop groups sessions by their recorded working folder. Expand
**Temporary workspaces** to pick a specific folder, or use **Manage project
visibility** to hide an entry or keep it visible. These preferences affect the
dropdown. Sessions remain searchable, and missing folders have a separate label.

Select **Resume**, or **Resume parent** for a subagent, and review the folder
and command. ContextTrace uses the installed agent CLI to continue the saved
conversation with its original logs. For archive-only sessions, use
Conversation to inspect the copy. If the working folder is missing or
unrecorded, select an existing absolute local folder. Claude session lookup
across projects depends on the installed CLI version.

```text
codex resume <session-id> --cd <working-folder>
claude --resume <session-id>
```

On Windows the command changes to the working folder first and then passes
`--cd .`, so a folder name is never parsed as part of the command.

**Open terminal** uses PowerShell on Windows or gnome-terminal, Konsole or
xterm on Linux. On macOS, use **Copy command**. A successful launch means the
terminal started. The agent handles session restoration and uses its own
permissions. ContextTrace sends no prompt and generates no summary.

## Reading the conversation

Session metadata and conversation load independently of context metrics. Logs
without prompt usage can still be read, archived and accessed through the
Save & export controls. The Context tab explains why analysis is unavailable;
it does not replace missing usage with zero. Follow live also refreshes session
details when context analysis is unavailable.

The desktop Conversation tab shows recorded content blocks in log order.
Instructions injected through the user role are labelled Injected when their
recorded prefix identifies them. Claude slash-command records appear as
**Command**. Display-only output stays out of prompt usage. Mixed records keep separate user text,
reasoning, tool calls and results, including each tool result's error flag.
Blocks from the same record share its log line and turn link; page counts refer
to records, so one loaded record can produce several displayed blocks.

Click a collapsed message or its preview to open it. Click the message header
to collapse it again. With the header focused, use Enter or Space to toggle it.
Truncated messages load the rest of their text when opened.

The desktop displays recognized JSON, JSON Lines and XML as nested lists.
Open a branch to inspect its children and reveal more entries in large lists.
**Show raw text** displays the original message, including any surrounding text.
Ordinary messages preserve their line breaks and Markdown syntax.

Readable reasoning summaries and base instructions are shown when recorded.
Images, encrypted content and unfamiliar blocks have explicit placeholders.
Search checks loaded previews and tool names. Use **Reload conversation** to
read changes to a session that is already open. If the source cannot be read,
Conversation shows the saved preview and marks the original text unavailable.

## Archiving and exporting sessions

Use the desktop **Save & export** controls or the equivalent CLI commands.

```powershell
ct archive <session-id>
ct export <session-id> --redact-secrets > session.ndjson
```

`ct roots` shows the agent input roots and ContextTrace archive location. The
Windows default is `%LOCALAPPDATA%\ContextTrace-archive`. The desktop writes
NDJSON to `exports` there and stores notification state and the last format
sweep separately within the same root. A session is archived only on request.
The archive survives log deletion and app uninstall. Files mentioned by a
session are outside the archive.

Archives and desktop exports redact credential-shaped values by default.
`ct archive --raw` opts out. CLI export writes raw NDJSON to standard output
unless you pass `--redact-secrets`. The export header records the schema,
estimator and redaction mode. Turn and item records include confidence and
provenance. Review exports before sharing.

## Opening files from context

Expand a category in **Context** to see file actions for recorded local
targets. Supported data files open with the system's associated application.
**Show in folder** and **Copy path** are also available. Active
and unknown file types are reveal-only. The app rechecks the file before
opening it and shows its current contents.

Tool results can inherit a target from the matching call. Relative paths
require a recorded working directory. Commands, URLs and message text stay
plain text. For an unavailable file, the recorded path can still be copied.

## Inspecting and editing agent configuration

Select **Config** in the sidebar to see the Claude Code and Codex configuration
files on this machine. **Global** lists your own files (`~/.claude`,
`~/.codex`, `~/.agents`), plus managed policy and app state, which are shown
read-only. **Project** lists one folder's files and the parent folders the
agents also read. Choose a project you have sessions for, or **Browse…** to any
local folder. When a project has instruction files in subfolders, a folder
selector shows what an agent loads when started in one of them. You can also
open Config from **Session details** (**Config for this folder**), from an
instruction-file item in **Context** (**Open in Config**), or from the command
palette.

- The file list groups files by when they load (at startup, by name and
  description only, when matching files are touched, in a subfolder, or on
  demand) or by scope. A location an agent would read that has no file yet
  offers **Create**. **New file…** starts a skill, rule or instruction file from
  a template.
- **What loads** shows each agent's stack for the folder, in order: imported
  files nested under the file that imports them, and files that are cut,
  dropped or shadowed. Findings and applied settings (permissions, hooks and
  MCP servers) follow. Where recent sessions recorded loading a file, that
  evidence is shown too; see [what evidence can show](methodology.md#configuration-estimates-and-evidence).
- The budget strip shows estimated startup tokens for each agent and the size
  limits the agent enforces, such as Codex's `project_doc_max_bytes`.
- The header names the documentation the loading rules follow and the installed
  CLI versions. A newer CLI may load files differently.

Markdown files open in a split editor and preview. The preview hides HTML
comments for Claude Code, which strips them before loading, and never shows
raw HTML or fetches images. YAML frontmatter is listed separately. Fields the
agent does not read are marked.

**Review and save…** runs a check and shows the change as a diff before
anything is written:

- JSON and TOML that do not parse cannot be saved.
- Changes that can run code or widen permissions are listed and must be
  confirmed.
- Credential-shaped values on added lines produce a warning by type and line.
  The warning does not block the save. It is stronger when the file is tracked
  by git or could be committed.
- If the file changed on disk after you opened it, you compare the two
  versions and choose one. A file you have not edited reloads automatically.

Every save keeps the previous version. **History** lists snapshots, compares
one with the current file, and restores it. A restore is also kept, so it can
be undone. Snapshots live in `config-history` under the archive root, keeping
50 per file for 90 days, and may contain whatever the file contained. **Delete
this file's history** and **Delete all config history** remove them.

The CLI reads the same information without writing:

```powershell
ct config ls                         # your files; --project <folder> for a project's
ct config resolve --cwd <folder>     # what each agent loads there, in order
ct config lint --cwd <folder>        # problems with stable CT-CFG codes; --strict fails on warnings
```

The MCP tools `config_inventory`, `config_resolve` and `config_lint` return
paths, sizes and findings only, never file contents or setting values.

## Comparing recorded instruction files

The desktop, CLI and MCP can compare recorded instruction bodies against
current files. In the CLI, use `ct instructions <session-id>` for recorded
signatures and `ct instruction-files <session-id>` for current-file comparison.
Relative labels require a recorded absolute project directory.

The reader accepts regular local files up to 4 MiB and refuses symlinks,
Windows reparse points and unsupported path types, including UNC, device and
mapped network drive paths. Missing, unreadable, unsafe and oversized files
have distinct outcomes and establish no file change. The reader cannot detect
Unix mount locality or guarantee protection against concurrent ancestor
replacement.

## Finding credentials without disclosing them again

`ct secrets <session-id>` reports credential-shaped matches by type and
location, not by value. It does not prove that a match is a live credential,
and it cannot recognize every provider-specific format. Review the original
session locally; do not paste raw logs into an issue.

The desktop Context Doctor follows the same approach. Export and archive
redaction can cover ambiguous assignments that the scanner skips.

## Catching an agent that changed its format

Run `ct doctor --dir` to sweep all discovered roots. To narrow the sweep,
pass a path from `ct roots`.

```powershell
ct doctor --dir "C:\Users\you\.codex\sessions" --json
```

The command reports event shapes it does not recognize. Its result describes
the selected files and this build only; it does not promise compatibility with
every producer version. When a new shape appears, contribute a redacted
fixture and semantic regression test. The
[compatibility policy](FORMAT-COMPATIBILITY.md) describes the process.

## Filtering without lying about the whole

Filter the largest contributors to a turn by source, category, confidence or
minimum size:

```powershell
ct largest <session-id> --category tool-outputs --min-tokens 2000
ct context <session-id> --turn 12 --source tool:Bash
```

Percentages remain relative to the full observed prompt total, not the filtered
subset. The unattributed remainder has no provenance and therefore does not
match a source filter; request its category explicitly if needed.

## Exact Codex compaction diffs, without printing prompt content

For Codex sessions whose persisted records include a usable
`replacement_history`, `ct compactions <session-id>` compares the items before
and after a compaction. It reports structural metadata, not prompt or tool
output text. Missing, malformed or oversized records may make a boundary
unavailable. Claude Code does not persist the same literal replacement list,
so ContextTrace does not claim an exact Claude compaction diff.

## One item's lifecycle, and the difference between gone and evicted

Use an item identifier from `ct largest` or a distinctive label:

```powershell
ct trace <session-id> --item <item-id>
```

The trace reports observed presence across reconstructed turns. A missing
record or failed reconstruction is not evidence of eviction. On Claude Code,
a branch change can explain disappearance without a compaction; for Codex, a
departure without a recorded compaction is reported conservatively.

## Comparing two turns without comparing two rulers

Compare turns in one session or compare each session's largest measured turn:

```powershell
ct diff <session-id>@12 <session-id>@18
ct diff <left-session>..<right-session>
```

Claude Code item counts are estimates calibrated to reported prompt totals.
When comparing sessions, the command carries a bound for differences the
calibration instruments alone could explain. Codex/Claude token deltas are
withheld when the underlying measurements are not comparable.

## The whole session at once, using only what the agent reported

```powershell
ct growth <session-id>
```

The chart uses the agent's recorded prompt totals. It marks compactions and
missing usage as gaps rather than inventing values. Each column summarizes a
range of turns, so a change within a column may not be visible at that chart
resolution.
