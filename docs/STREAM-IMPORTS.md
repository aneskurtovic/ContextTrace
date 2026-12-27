# Saved stdout and app-server captures

Use the explicit CLI importer for saved presentation streams:

```powershell
ct import capture.jsonl --surface codex-exec --producer-version 0.180.0
ct import notifications.jsonl --surface codex-app-server --producer-version 0.180.0
ct import capture.jsonl --surface claude-stream --producer-version 2.1.332
```

The command prints a JSON report and leaves the input untouched. It returns 1
when unsupported or unreadable records need review, and rejects a mismatched
surface, mixed session identities, or a Claude init version that disagrees with
the supplied version. Record `codex --version` or `claude --version` when
capturing a stream; Codex stdout does not include its binary version.

These are separate adapters from persisted sessions. `StreamAdapter` discovery
reads only an explicitly supplied capture directory. The normal desktop and
`ct sessions` discovery roots remain persisted-session roots; imports are not
silently installed into those roots or added to the desktop catalog.

Finalized Codex messages, reasoning, shell output, MCP and dynamic tool
results, and web searches are normalized into timeline events. Started or
updated items, deltas and known notifications retain their presentation
scope. Repeated completed item IDs produce one content event. Claude messages
preserve individual text, tool, thinking and media blocks. Subagent messages
stay outside the parent's content and usage. Command output, task notices,
compaction notices and conversation resets remain timeline events. Unknown
records and nested block types remain visible diagnostics.

Usage is retained with its original scope and source byte range:

| Surface | Usage scope |
|---|---|
| Codex `exec --json` | Turn aggregate |
| Codex app-server | Last-request snapshot from `thread/tokenUsage/updated` |
| Claude `stream-json` assistant | Request usage, once per request identity |
| Claude result | Session aggregate |

The importer never adds these scopes together or labels an aggregate as one
request's prompt size. A repeated app-server last-request snapshot remains a
snapshot, not another billed request. Incomplete captures can still expose a
timeline; missing completion records or usage are not inferred.

Presentation streams omit request history, instructions, tool definitions and
other model-visible context. Context reconstruction, compaction membership
diffs, and exact recount are therefore unavailable. The report has no invented
context turns and states these limits explicitly.

The fixture catalog records reviewed local Codex 0.161.0 and Claude 2.1.293
stdout captures separately from persisted captures. Codex exec 0.172.0,
app-server 0.171.0 and Claude stream 2.1.332 fixtures are synthetic protocol
contracts. The Codex exec and app-server 0.180.0 fixtures are also synthetic;
they cover MCP task progress and do not claim real capture coverage. See the
[compatibility review](FORMAT-COMPATIBILITY.md#compatibility-review-on-2026-12-27)
for source evidence and remaining acceptance.
