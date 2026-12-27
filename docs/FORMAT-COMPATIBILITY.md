# JSONL format compatibility

ContextTrace supports the persisted, on-disk session formats written by:

- **Codex CLI** under `sessions` and `archived_sessions`;
- **Claude Code** under its `projects` directory.

These adapters reconstruct context from persisted sessions. The
[explicit stream importer](STREAM-IMPORTS.md) reads saved Codex `exec --json`,
app-server notifications and Claude Code `--output-format stream-json` as timelines.

## Persisted record formats

Codex uses a `type` and `payload` envelope. Persisted `response_item` rows
describe request items. Session metadata and turn context provide additional
state. A `compacted` record with usable `replacement_history` supports an
exact structural comparison. Encrypted, structured and image-bearing items
remain estimated or opaque. Known `retained_context` families describe host
state outside model context.

Claude links events through `parentUuid`. Rewinds and edits can create
branches. One API response can span records with the same `requestId`.
Attachments can describe injected context, and assistant usage can include
fresh input, cache creation and cache reads. Combined API iterations,
redacted reasoning and tool results persisted outside the transcript limit
what can be measured. See [methodology](methodology.md).

Malformed and skipped oversized Claude records and unsupported Codex
`event_msg` or Claude `system` subtypes produce fidelity warnings. Parsing
continues where the remaining records are readable.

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

Run the validator from the repository root when changing fixtures and before
tagging a release:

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

Use the manifest to look up historical versions and capabilities. Reviewed
persisted and stdout captures include Codex **0.161.0** and Claude **2.1.293**.
Rare Codex shapes still lack feature-matched real captures, and Claude
**2.1.294** has no version-matched capture. Version-specific persisted support
claims require a reviewed capture or equivalent reviewed local corpus.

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

The adapters identify commands by the recorded envelope, including names from
skills, plugins and MCP when the producer writes that envelope. Claude
model-visible commands contribute context and preserve the identity of the
driving human prompt. Display-only rows remain visible in Conversation.
[Codex command reference](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
[Claude command reference](https://code.claude.com/docs/en/commands)

Cloud-only sessions, feature-gated transcript shapes and real-agent
restoration still need acceptance evidence. Model names and reported usage
are read dynamically. This audit did not certify GPT-6.2 tokenizers or prices.

The baseline `ct doctor --dir --json` scan reported 685 unrecognised records
across 73 sessions. All warnings came from six Claude record types. The scan
with the updated development CLI covered 74 sessions and 43,280 records,
with zero unrecognised records and zero unreadable files. The active local
corpus grew by one Codex session between runs. This is local development
evidence.

### Claude record types added on 2026-12-22

This is a targeted addition, not a full review. A local corpus of 226 Codex
and Claude session files contained three unrecognised Claude record types,
which are now recognized as metadata outside model context:

- `api-request-route`, seen from 2.1.345 through 2.1.354, names the provider
  and credential kind used for a request.
- `call-started`, seen from 2.1.350 through 2.1.354, marks the start of a tool
  call. It repeats the input held by the matching `tool_use` block, so counting
  it would count that input twice.
- `system/scheduled_task_fire`, seen once in 2.1.332, reports that a scheduled
  task ran. The prompt it names follows as its own user record.

The `upstream-2.1.332.jsonl` and `upstream-2.1.352.jsonl` fixtures are
synthetic.

## Compatibility review on 2026-12-27

Stable releases reviewed since the 2026-11-27 review: Codex CLI **0.173.0–0.180.0**
and Claude Code **2.1.333–2.1.358**. The Codex 0.180.0 release adds progress
updates for long-running MCP tool calls to `codex exec --json` and the
app-server. The pinned 0.180.0 exec event processor emits these as
`item.updated` with an MCP item `progress` string; app-server sends
`item/mcpToolCall/progress` with a `message`. Both are presentation-stream
evidence. MCP progress is transient and is not evidence that persisted
rollouts contain the same updates. ContextTrace now retains the progress text
in the corresponding timeline event label on both stream surfaces. The
synthetic fixtures establish a parser contract only; no 0.180.0 real capture
was used.

Claude Code 2.1.354 added connector file transfer and `connector-downloads`
storage. The persisted adapter already recognizes `system/files_persisted` as
a metadata notice, but this review did not find a version-matched transcript
or authoritative event-schema change for connector transfers. Versions
2.1.355–2.1.358 publish reliability notes; 2.1.358's specific Windows `rm`
change affects command safety behavior, not a documented transcript shape.
No new Claude stream envelope or usage scope was documented in these release
notes. This is release-note evidence, not real-session acceptance.

Codex 0.178.0 expanded `codex exec --json` tool and subagent activity. Existing
item normalization recognizes the documented item families and preserves
unknown future item types as fidelity warnings. This review did not establish
real 0.180.0 exec or app-server capture coverage. Persisted Codex evidence
remains feature-matched only through the existing synthetic 0.172.0 protocol
contract and reviewed local 0.161.0 capture.

Sources: [Codex 0.180.0 release](https://github.com/openai/codex/releases/tag/rust-v0.180.0),
[Codex CLI changelog](https://developers.openai.com/codex/changelog/),
[tagged Codex exec JSONL event processor](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/event_processor_with_jsonl_output.rs),
[Claude Code releases](https://github.com/anthropics/claude-code/releases), and
[Claude Code changelog](https://code.claude.com/docs/en/changelog).

The latest reviewed release checkpoints are Codex **0.180.0** for exec and
app-server streams and Claude **2.1.358** for release notes. Persisted Claude
format evidence still has no 2.1.358-matched capture, and rare Codex persisted
shapes still lack feature-matched captures. Keep these gaps open; synthetic
fixtures do not resolve them.

## Configuration loading rules

The Config view and `ct config` read configuration files, not session logs,
so the fixture catalog does not cover them. Their loading rules (where each
agent looks, precedence, `@` imports, size limits, which files load lazily)
are written against documentation. They are not inferred from logs:

| Agent | Rules basis |
|---|---|
| Claude Code | Claude Code documentation, checked 2026-12-16 |
| Codex | Codex documentation and `openai/codex` sources, checked 2026-12-16 |

The same text appears in `ct config resolve` and in the Config view. The view
also shows the installed CLI versions. Unit tests over hand-built folder trees
cover each rule. They show the rule is implemented as documented, not that a
given CLI release behaves that way.

Session logs can corroborate only part of this. Claude Code's `nested_memory`
attachments name instruction files it loaded lazily, and its skill records
name skills it used. Both are matched against configuration paths as
evidence. Claude Code's startup files and Codex's per-file instruction loading
are not recorded per file, so for them the rules are documentation-only. When
a release changes loading behaviour, update the layout, its tests and the
rules-basis date together.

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
