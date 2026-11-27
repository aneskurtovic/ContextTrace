# JSONL format compatibility

ContextTrace supports the persisted, on-disk session formats written by:

- **Codex CLI** under `sessions` and `archived_sessions`;
- **Claude Code** under its `projects` directory.

These adapters reconstruct context from persisted sessions. The
[explicit stream importer](STREAM-IMPORTS.md) reads saved Codex `exec --json`,
app-server notifications and Claude Code `--output-format stream-json` as timelines.

## What “supported” means

“All versions” cannot be certified literally: future producers can add event
types or change field meanings. The defensible promise is:

1. preserve backward compatibility for every format family we have retained;
2. keep unknown events readable and never fatal; the diagnostics surface must
   expose a fidelity limit when the parser can prove that an event was not
   understood;
3. verify the latest stable producer before each ContextTrace release;
4. label older and current producer versions with the evidence used; and
5. report prerelease, future, malformed or unverified input as best-effort,
   rather than claiming complete reconstruction.

Agent version, model name, tokenizer support and ContextTrace export schema are
different axes. A log can be parsed even when its model has no exact tokenizer
or price entry. The `producer_version` in the fixture catalog is not a parser
switch and is not a claim that a synthetic fixture was captured from that
release.

## Fixture catalog

[`tests/fixtures/compatibility.json`](../tests/fixtures/compatibility.json) is
the source of truth for the checked-in JSONL templates. Every `*.jsonl` under
`tests/fixtures` must have one entry with:

- the agent and persisted input surface;
- the producer version encoded by the fixture;
- provenance (`synthetic` or an explicitly reviewed local capture); and
- the semantic capabilities the fixture is intended to exercise.

The validator is run in the Windows CI lane:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ci/check-fixture-manifest.ps1
```

It checks that the catalog and fixture tree agree, every line is valid JSON,
the producer version is present and agrees with the catalog, and every fixture
has a declared capability set. It is a catalog guard, not a substitute for
semantic tests.

The current fixtures are deliberately synthetic and therefore provide
**parser-contract evidence only**, except for the explicitly marked
`reviewed-local-capture` entries. Those entries are minimal, redacted shape
captures derived from real local JSONL and contain no prompts, source, tool
output, identifiers or credentials.

Reviewed captures include persisted and stdout shapes for Codex **0.161.0**
and Claude **2.1.293**. Rare Codex shapes still lack feature-matched real
captures. Claude **2.1.294** has no version-matched capture in this evidence.

The historical reviewed-capture evidence is:

- Codex CLI **0.156.1**: a redacted persisted-rollout shape capture covering
  `token_usage_record` and `response_item/compaction`.
- Claude Code **2.1.282**: a real persisted `sdk-cli` transcript capture,
  redacted to its structural shape, including the new queue/title/attachment
  envelope, `atis-latch`, assistant API-error and `cost-state` records.
- Claude Code **2.1.268** remains as a historical local capture covering the
  artifact-ledger sidecars.

The versions listed above are backed by reviewed persisted captures; they are
historical evidence, not the latest installed versions. A release
may claim a producer version only when a redacted persisted capture or an
equivalent reviewed local corpus is available.

## Compatibility review on 2026-11-27

This audit covers changes since the Codex 0.161.0 and Claude Code 2.1.294
review, focusing on changes that can alter saved context, command
records, usage, discovery or explicit import. The latest public versions
checked were Codex **0.172.0** and Claude Code **2.1.332**. Windows
`--version` reported Codex **0.171.0** and Claude Code **2.1.331**.
[Codex releases](https://github.com/openai/codex/releases/tag/rust-v0.172.0)
[Claude Code releases](https://github.com/anthropics/claude-code/releases/tag/v2.1.332)

| Surface | Evidence and change |
|---|---|
| Codex saved rollouts | The local corpus included 54 sessions from 0.170.0 through 0.172.0, including four 0.172.0 sessions. Their settings, response items and per-response telemetry already parsed. The update preserves the cache-write bucket within the reported prompt total and renders structured tool-search results. The nonzero cache-write and tool-search cases use synthetic contracts from the pinned protocol. |
| Claude saved transcripts | The local corpus included 19 sessions up through 2.1.326. Request journal rows, session ownership, tool tracking and the model-consent notice are recognized. Deferred-tool bookkeeping stays out of context composition. The command regression combines older wrapped records with the structured `system/local_command` form, using the installed 2.1.331 producer to verify replay and display-only behavior. |
| Codex exec and app-server | The exec item contract was checked against 0.172.0 source. The installed Codex 0.171.0 binary generated a public app-server schema with 89 notification names and 19 thread item types, all represented in the importer. Added timeline coverage for tool results, mixed user input, and lifecycle notices. |
| Claude stdout | SDK message definitions and the installed producer identify command output, command-list changes, task lifecycle and reset notifications. The command output envelope bypasses model-request usage accounting. The 2.1.332 fixture is synthetic. |

The adapters identify commands by their persisted envelopes. This covers
built-in commands and names supplied by
skills, plugins and MCP when the producer writes the same envelope. Claude
command rows have a **Command** type in Conversation and `ct transcript`.
Model-visible rows contribute context and leave the driving human prompt
identified separately. Display-only rows remain readable in Conversation.
MCP skill names, completion and navigation changes are handled by the producer.
ContextTrace can inspect activity present in the saved records.
[Codex command reference](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
[Claude command reference](https://code.claude.com/docs/en/commands)

Codex 0.172.0 adds transcript links, command argument completion and
noninteractive resume changes. The installed command help still exposes
`codex resume <SESSION_ID> --cd <directory>` and `claude --resume <sessionId>`,
the existing native launch forms. Cloud-only sessions, feature-gated
transcript shapes, and real-agent restoration still need acceptance evidence.
Codex 0.171.0 adds GPT-6.2 models. Model names and producer-reported usage can
already be read dynamically. The compatibility pass did not certify their
tokenizer or prices.
[Codex 0.171.0 release](https://github.com/openai/codex/releases/tag/rust-v0.171.0)
[Codex 0.172.0 release](https://github.com/openai/codex/releases/tag/rust-v0.172.0)

The baseline `ct doctor --dir --json` scan reported 685 unrecognised records
across 73 sessions. All warnings came from six Claude record types. The scan
with the updated development CLI covered 74 sessions and 43,280 records,
with zero unrecognised records and zero unreadable files. The active local
corpus grew by one Codex session between runs. This is local development
evidence.

Unknown Codex `event_msg` and Claude `system` subtypes produce fidelity
warnings even when their outer envelopes are known. Only explicitly supported
subtypes are classified as session metadata.

### Claude presentation notices (v0.1.10)

`system/away_summary` and `system/bridge_status` are now recognised as session
events. The former is a user-facing recap; the latter is a remote-control
notice. Original byte ranges and adapter text extraction are preserved for
raw inspection. The conversation view continues to include model-context
records and compactions. Neither notice contributes model-context tokens,
starts a model request, or establishes a compaction boundary.

The minimal reviewed fixture contains redacted, nonadjacent records from one
Claude **2.1.239** persisted transcript; parent links to omitted records remain
external. A separate synthetic-chain regression verifies that replay traverses
these notices without dropping the original prompt or counting notice text.
Unknown future subtypes and malformed JSON still warn.

## Update procedure

When a Codex or Claude release changes its persisted transcript shape:

1. copy a redacted, minimal reproducer into the appropriate fixture directory;
2. add or update its catalog entry and name the observed producer version;
3. add a semantic assertion for the changed event or field, including the
   expected reconstruction and measurement confidence;
4. retain the older fixture so the previous format family remains covered;
5. run `ct doctor --dir --json` against an isolated, version-inventoried local
   corpus and record unknown event types and unreadable files; and
6. update this document and the release notes with the exact
   producer versions and surfaces verified.

Never commit a real session merely to refresh a template. Prompts, source code,
tool output and credentials can be present even after a superficial scrub.
Use hand-authored fixtures or a reviewed redaction process, and keep the real
corpus local.

## Release support matrix

| Input surface | Current commitment |
|---|---|
| Codex persisted rollout JSONL | Supported by the Codex adapter and fixture contracts; version-specific claims require reviewed capture evidence. |
| Claude Code persisted transcript JSONL | Supported by the Claude adapter and fixture contracts; version-specific claims require reviewed capture evidence. |
| Known historical format families | Retained and regression-tested when a fixture exists. |
| Unknown/future producer versions | Best-effort parse with visible fidelity limits; no completeness guarantee. |
| Codex stdout/app-server JSONL | Separate explicit timeline importer; no context reconstruction. See [stream imports](STREAM-IMPORTS.md). |
| Claude `stream-json` stdout | Separate explicit timeline importer; no context reconstruction. |
