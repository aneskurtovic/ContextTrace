//! Adapter tests against committed synthetic session files.
//!
//! Fixture provenance is declared in tests/fixtures/compatibility.json. Most
//! contracts are hand-authored; reviewed captures retain only redacted shapes.
//! Private session logs stay out of the repository.
//!
//! Each fixture is built to encode a specific way the real formats can mislead a
//! reader, so a regression shows up as a named failing test rather than as a
//! number that quietly drifts:
//!
//! - a rewound branch that must never appear in a reconstruction;
//! - a compaction boundary the walk must stop at rather than reach through;
//! - one response spanning several lines under a shared `requestId`;
//! - a turn whose cache figures are the *sum* of several API calls;
//! - a thinking block with its text stripped and only a signature left;
//! - a tool result whose full output was persisted to disk and not sent;
//! - an event type from the future, which must be counted and not crash.

use ct_adapters::tokenizers::HeuristicEstimator;
use ct_adapters::{ClaudeCodeAdapter, CodexAdapter};
use ct_domain::model::event::EventKind;
use ct_domain::ports::AgentAdapter;
use ct_domain::{
    AgentKind, AgentSession, ContextCategory, SessionDescriptor, SessionId, ThreadRole, TurnNumber,
};
use std::path::PathBuf;

fn fixture(agent: &str, name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures")
        .join(agent)
        .join(name)
}

fn descriptor(path: PathBuf, agent: AgentKind, id: &str) -> SessionDescriptor {
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    SessionDescriptor {
        id: SessionId::new(id).unwrap(),
        agent,
        path: path.to_string_lossy().into_owned(),
        size_bytes: size,
        project: None,
        title: None,
        git_branch: None,
        started_at: None,
        last_activity: None,
        thread_role: ThreadRole::Root,
    }
}

fn claude() -> (ClaudeCodeAdapter, AgentSession) {
    let adapter = ClaudeCodeAdapter::new();
    let d = descriptor(
        fixture("claude_code", "session.jsonl"),
        AgentKind::ClaudeCode,
        "fixture-cc",
    );
    let session = adapter.load(&d).expect("the fixture must parse");
    (adapter, session)
}

fn codex() -> (CodexAdapter, AgentSession) {
    let adapter = CodexAdapter::new();
    let d = descriptor(
        fixture("codex", "rollout.jsonl"),
        AgentKind::Codex,
        "fixture-codex",
    );
    let session = adapter.load(&d).expect("the fixture must parse");
    (adapter, session)
}

#[test]
fn codex_161_upstream_contract_keeps_context_and_control_records_distinct() {
    let adapter = CodexAdapter::new();
    let session = adapter
        .load(&descriptor(
            fixture("codex", "upstream-0.161.0.jsonl"),
            AgentKind::Codex,
            "synthetic-codex-161",
        ))
        .unwrap();
    assert_eq!(session.unrecognised_total(), 0);
    assert!(session.events().iter().any(|event| matches!(&event.kind,
        EventKind::ContextInjection { mechanism, char_len, .. }
        if mechanism == "additional_tools" && *char_len > 0)));
    assert!(session.events().iter().any(|event| matches!(&event.kind,
        EventKind::ToolCall { tool, char_len, .. } if tool == "tool_search" && *char_len > 0)));
    assert!(session.events().iter().any(|event| matches!(&event.kind,
        EventKind::Compacted(facts) if !facts.replacement_recorded)));
    assert!(session.events().iter().any(|event| matches!(&event.kind,
        EventKind::ToolResult { tool: Some(tool), .. } if tool == "image_generation")));
    assert!(session.events().iter().any(|event| matches!(&event.kind,
        EventKind::ContextInjection { mechanism, .. } if mechanism == "context_compaction")));
}

#[test]
fn real_current_captures_preserve_versions_usage_and_source_positions() {
    for (agent, name, version) in [
        (AgentKind::Codex, "current-0.161.0.jsonl", "0.161.0"),
        (AgentKind::ClaudeCode, "current-2.1.293.jsonl", "2.1.293"),
    ] {
        let adapter: Box<dyn AgentAdapter> = if agent == AgentKind::Codex {
            Box::new(CodexAdapter::new())
        } else {
            Box::new(ClaudeCodeAdapter::new())
        };
        let path = fixture(
            if agent == AgentKind::Codex {
                "codex"
            } else {
                "claude_code"
            },
            name,
        );
        let session = adapter
            .load(&descriptor(path.clone(), agent, "current-capture"))
            .unwrap();
        assert_eq!(session.metadata().agent_version.as_deref(), Some(version));
        assert_eq!(session.unrecognised_total(), 0);
        assert_eq!(session.turn_count(), 1);
        assert!(session.peak_prompt_tokens().unwrap() > 0);
        assert!(session
            .events()
            .iter()
            .any(|e| matches!(e.kind, EventKind::Message { .. })));
        let raw = std::fs::read(path).unwrap();
        for e in session.events() {
            let start = e.source.byte_offset as usize;
            assert!(serde_json::from_slice::<serde_json::Value>(
                &raw[start..start + e.source.byte_len as usize]
            )
            .is_ok());
        }
    }
}

#[test]
fn codex_preserves_cache_writes_and_renders_structured_tool_search_results() {
    let adapter = CodexAdapter::new();
    let path = fixture("codex", "upstream-0.172.0.jsonl");
    let session = adapter
        .load(&descriptor(path.clone(), AgentKind::Codex, "fixture-172"))
        .unwrap();
    assert_eq!(session.unrecognised_total(), 0);
    let turn = session.turn(TurnNumber::FIRST).unwrap();
    assert_eq!(turn.prompt_tokens(), Some(200));
    assert_eq!(turn.usage.input, Some(90));
    assert_eq!(turn.usage.cache_read, Some(80));
    assert_eq!(turn.usage.cache_creation, Some(30));

    let result = session
        .events()
        .iter()
        .find(|event| event.raw_type == "response_item/tool_search_output")
        .unwrap();
    assert!(
        matches!(&result.kind, EventKind::ToolResult { call_id: Some(id), char_len, .. }
        if id == "search" && *char_len > 0)
    );
    let raw = std::fs::read_to_string(path).unwrap();
    let line = raw.lines().nth(result.source.line_no as usize - 1).unwrap();
    assert!(adapter
        .transcript_text(line)
        .unwrap()
        .contains("fixture_reader"));
}

#[test]
fn claude_command_and_request_records_preserve_prompt_membership() {
    let adapter = ClaudeCodeAdapter::new();
    let session = adapter
        .load(&descriptor(
            fixture("claude_code", "upstream-2.1.331.jsonl"),
            AgentKind::ClaudeCode,
            "fixture-331",
        ))
        .unwrap();
    assert_eq!(session.unrecognised_total(), 0);
    assert_eq!(session.turn_count(), 1);
    let context = adapter
        .reconstruct(&session, TurnNumber::FIRST, &HeuristicEstimator::for_code())
        .unwrap();
    let lines: Vec<_> = context
        .items
        .iter()
        .filter_map(|item| item.provenance.source.map(|source| source.line_no))
        .collect();
    assert_eq!(lines, [2, 3, 4]);
    assert_eq!(context.items[0].category, ContextCategory::CurrentPrompt);
    assert_eq!(context.items[2].label, "/context");
    assert!(
        matches!(&session.events()[4].kind, EventKind::SessionEvent { subtype }
        if subtype == "local_command")
    );
}

#[test]
fn claude_request_route_and_call_started_records_add_no_context() {
    let adapter = ClaudeCodeAdapter::new();
    let session = adapter
        .load(&descriptor(
            fixture("claude_code", "upstream-2.1.352.jsonl"),
            AgentKind::ClaudeCode,
            "fixture-352",
        ))
        .unwrap();
    assert_eq!(session.unrecognised_total(), 0);
    assert_eq!(session.turn_count(), 2);
    for raw_type in ["api-request-route", "call-started"] {
        assert!(session
            .events()
            .iter()
            .any(|event| event.raw_type == raw_type
                && matches!(&event.kind, EventKind::SessionEvent { subtype } if subtype == raw_type)));
    }

    // `call-started` copies the input of a tool call the transcript already
    // holds, so only the assistant record may contribute it.
    let context = adapter
        .reconstruct(
            &session,
            TurnNumber::new(2).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();
    let lines: Vec<_> = context
        .items
        .iter()
        .filter_map(|item| item.provenance.source.map(|source| source.line_no))
        .collect();
    assert_eq!(lines, [1, 3, 5]);
}

#[test]
fn claude_scheduled_task_fire_leaves_the_prompt_to_the_user_record() {
    let adapter = ClaudeCodeAdapter::new();
    let session = adapter
        .load(&descriptor(
            fixture("claude_code", "upstream-2.1.332.jsonl"),
            AgentKind::ClaudeCode,
            "fixture-332",
        ))
        .unwrap();
    assert_eq!(session.unrecognised_total(), 0);
    assert!(
        matches!(&session.events()[1].kind, EventKind::SessionEvent { subtype }
        if subtype == "scheduled_task_fire")
    );

    // The scheduled prompt follows as a user record, so the fire notice must
    // not contribute its own copy.
    let context = adapter
        .reconstruct(&session, TurnNumber::FIRST, &HeuristicEstimator::for_code())
        .unwrap();
    let lines: Vec<_> = context
        .items
        .iter()
        .filter_map(|item| item.provenance.source.map(|source| source.line_no))
        .collect();
    assert_eq!(lines, [1, 3]);
}

#[test]
fn opaque_context_compaction_keeps_history_until_a_recorded_replacement_boundary() {
    let path = std::env::temp_dir().join(format!(
        "ct-context-compaction-{}.jsonl",
        std::process::id()
    ));
    let records = [
        serde_json::json!({"type":"session_meta","payload":{"id":"opaque-compaction","cli_version":"0.161.0"}}),
        serde_json::json!({"type":"turn_context","payload":{"model":"synthetic-model"}}),
        serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"keep this message"}]}}),
        serde_json::json!({"type":"response_item","payload":{"type":"context_compaction","encrypted_content":"opaque"}}),
        serde_json::json!({"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"output_tokens":5}}}}),
        serde_json::json!({"type":"compacted","payload":{"replacement_history":[]}}),
        serde_json::json!({"type":"turn_context","payload":{"model":"synthetic-model"}}),
        serde_json::json!({"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":50,"output_tokens":5}}}}),
    ];
    std::fs::write(
        &path,
        records
            .iter()
            .map(serde_json::Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    let adapter = CodexAdapter::new();
    let session = adapter
        .load(&descriptor(
            path.clone(),
            AgentKind::Codex,
            "opaque-compaction",
        ))
        .unwrap();
    let before = adapter
        .reconstruct(
            &session,
            TurnNumber::new(1).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();
    assert!(before
        .items
        .iter()
        .any(|i| i.provenance.source == Some(session.events()[2].source)));
    assert!(before.preceding_compaction.is_none());
    let after = adapter
        .reconstruct(
            &session,
            TurnNumber::new(2).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();
    assert!(!after
        .items
        .iter()
        .any(|i| i.provenance.source == Some(session.events()[2].source)));
    assert!(after.preceding_compaction.is_some());
    let _ = std::fs::remove_file(path);
}

#[test]
fn codex_chat_preserves_mixed_roles_images_and_readable_reasoning() {
    let adapter = CodexAdapter::new();
    let path = fixture("codex", "chat-blocks.jsonl");
    let session = adapter
        .load(&descriptor(path.clone(), AgentKind::Codex, "chat-codex"))
        .unwrap();
    let lines: Vec<String> = std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(
        adapter.transcript_text(&lines[0]).unwrap(),
        "Synthetic base instructions."
    );
    let blocks = adapter.transcript_blocks(&lines[2]);
    assert_eq!(blocks.len(), 4);
    assert!(matches!(
        blocks[0].kind,
        EventKind::Message {
            role: ct_domain::MessageRole::Developer,
            ..
        }
    ));
    assert!(matches!(
        blocks[1].kind,
        EventKind::Message {
            role: ct_domain::MessageRole::User,
            ..
        }
    ));
    assert_eq!(blocks[1].text, "Please explain this diagram.");
    assert_eq!(blocks[2].text, "[inline image]");
    assert_eq!(blocks[3].text, "[encrypted content]");
    assert_eq!(blocks[2].chars, None);
    assert_eq!(
        adapter.transcript_text(&lines[3]).unwrap(),
        "A readable synthetic reasoning summary.\n[encrypted reasoning]"
    );
    assert_eq!(
        adapter.transcript_blocks(&lines[4])[2].text,
        "[unsupported content block: future_block]"
    );
    assert_eq!(
        session.events().len(),
        6,
        "display splitting does not change accounting events"
    );
}

#[test]
fn claude_chat_preserves_each_tool_identity_error_and_speaker() {
    let adapter = ClaudeCodeAdapter::new();
    let path = fixture("claude_code", "chat-blocks.jsonl");
    let session = adapter
        .load(&descriptor(
            path.clone(),
            AgentKind::ClaudeCode,
            "chat-claude",
        ))
        .unwrap();
    let lines: Vec<String> = std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    let blocks = adapter.transcript_blocks(&lines[1]);
    assert_eq!(blocks.len(), 5);
    assert!(matches!(
        blocks[0].kind,
        EventKind::Reasoning {
            redacted: false,
            ..
        }
    ));
    assert!(matches!(
        blocks[1].kind,
        EventKind::Message {
            role: ct_domain::MessageRole::Assistant,
            ..
        }
    ));
    for (block, id, target) in [
        (&blocks[2], "call-a", "a.rs"),
        (&blocks[3], "call-b", "b.rs"),
    ] {
        assert!(
            matches!(&block.kind, EventKind::ToolCall { call_id: Some(call), target: Some(file), .. } if call == id && file.contains(target))
        );
    }
    assert!(matches!(
        blocks[4].kind,
        EventKind::Reasoning { redacted: true, .. }
    ));
    assert_eq!(blocks[4].chars, None);
    let results = adapter.transcript_blocks(&lines[2]);
    assert_eq!(results.len(), 4);
    assert!(
        matches!(&results[0].kind, EventKind::ToolResult { call_id: Some(id), is_error: false, .. } if id == "call-a")
    );
    assert!(matches!(
        results[1].kind,
        EventKind::Message {
            role: ct_domain::MessageRole::User,
            ..
        }
    ));
    assert!(
        matches!(&results[2].kind, EventKind::ToolResult { call_id: Some(id), is_error: true, .. } if id == "call-b")
    );
    assert_eq!(results[2].text, "File unavailable.\n[inline image]");
    assert_eq!(results[3].text, "[unsupported content block: future_block]");
    assert_eq!(
        session
            .events()
            .iter()
            .filter(|event| event.occupies_context())
            .count(),
        3
    );
}

#[test]
fn codex_0_156_1_capture_classifies_usage_and_opaque_compaction() {
    let adapter = CodexAdapter::new();
    let d = descriptor(
        fixture("codex", "current-0.156.1.jsonl"),
        AgentKind::Codex,
        "fixture-codex-0-156-1",
    );
    let session = adapter
        .load(&d)
        .expect("the current Codex capture must parse");

    assert_eq!(session.metadata().agent_version.as_deref(), Some("0.156.1"));
    assert_eq!(session.unrecognised_total(), 0);
    assert!(session.events().iter().any(|event| {
        matches!(
            &event.kind,
            EventKind::SessionEvent { subtype } if subtype == "token_usage_record"
        )
    }));

    let compaction = session
        .events()
        .iter()
        .find_map(|event| match &event.kind {
            EventKind::Compacted(facts) => Some(facts),
            _ => None,
        })
        .expect("the encrypted response-item compaction is retained");
    assert!(
        !compaction.replacement_recorded,
        "encrypted_content is not verbatim replacement history"
    );
}

#[test]
fn content_measurements_are_opt_in_to_the_analyses_that_use_them() {
    let adapter = CodexAdapter::new();
    let d = descriptor(
        fixture("codex", "rollout.jsonl"),
        AgentKind::Codex,
        "fixture-codex-content-analysis",
    );

    let ordinary = adapter.load(&d).expect("the fixture must parse");
    assert!(
        ordinary
            .events()
            .iter()
            .all(|event| event.content_measurement.is_none()),
        "ordinary inspection and corpus sweeps must not pay to analyse content"
    );

    let analysed = adapter
        .load_with_content_analysis(&d)
        .expect("the fixture must parse with content analysis");
    assert!(
        analysed
            .events()
            .iter()
            .any(|event| event.content_measurement.is_some()),
        "the context analysis path must retain fixed-size content measurements"
    );
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

#[test]
fn claude_presentation_notices_preserve_text_and_source_without_context_weight() {
    let adapter = ClaudeCodeAdapter::new();
    let path = fixture("claude_code", "presentation-notices-2.1.239.jsonl");
    let session = adapter
        .load(&descriptor(
            path.clone(),
            AgentKind::ClaudeCode,
            "claude-notices",
        ))
        .unwrap();
    assert_eq!(session.metadata().agent_version.as_deref(), Some("2.1.239"));
    assert_eq!(session.unrecognised_total(), 0);
    assert_eq!(session.turn_count(), 0, "notices are not model requests");
    let raw = std::fs::read_to_string(path).unwrap();
    assert_eq!(session.events().len(), 2);
    for (event, subtype) in session
        .events()
        .iter()
        .zip(["away_summary", "bridge_status"])
    {
        assert!(
            matches!(&event.kind, EventKind::SessionEvent { subtype: actual } if actual == subtype)
        );
        assert!(!event.occupies_context());
        assert_eq!(event.char_len(), None);
        let start = event.source.byte_offset as usize;
        let line = &raw[start..start + event.source.byte_len as usize];
        let record: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(
            adapter.transcript_text(line).as_deref(),
            record["content"].as_str()
        );
        assert_eq!(event.links.uuid.as_deref(), record["uuid"].as_str());
        assert_eq!(
            event.links.parent_uuid.as_deref(),
            record["parentUuid"].as_str()
        );
    }

    // A synthetic chain through both captured shapes must retain the original
    // prompt, while neither notice becomes model context or a compaction.
    let path = std::env::temp_dir().join(format!("ct-claude-notices-{}.jsonl", std::process::id()));
    let mut records = vec![serde_json::json!({
        "type":"user", "uuid":"prompt", "parentUuid":null,
        "message":{"role":"user", "content":"Keep this original prompt."}
    })];
    let mut parent = "prompt".to_string();
    for line in raw.lines() {
        let mut record: serde_json::Value = serde_json::from_str(line).unwrap();
        record["parentUuid"] = parent.into();
        parent = record["uuid"].as_str().unwrap().to_string();
        records.push(record);
    }
    records.push(serde_json::json!({
        "type":"assistant", "uuid":"answer", "parentUuid":parent, "requestId":"request",
        "message":{"role":"assistant", "content":[{"type":"text", "text":"Done."}],
            "usage":{"input_tokens":20,"output_tokens":2}}
    }));
    std::fs::write(
        &path,
        records
            .iter()
            .map(serde_json::Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    let session = adapter
        .load(&descriptor(
            path.clone(),
            AgentKind::ClaudeCode,
            "notice-chain",
        ))
        .unwrap();
    let _ = std::fs::remove_file(path);
    let context = adapter
        .reconstruct(
            &session,
            TurnNumber::new(1).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();
    assert_eq!(session.unrecognised_total(), 0);
    assert_eq!(session.turn_count(), 1);
    assert!(context.preceding_compaction.is_none());
    assert!(context
        .items
        .iter()
        .any(|item| item.preview.as_deref() == Some("Keep this original prompt.")));
    assert!(context
        .items
        .iter()
        .all(|item| ![2, 3].contains(&item.provenance.source.unwrap().line_no)));
}

#[test]
fn claude_2_1_268_capture_classifies_current_sidecar_state() {
    let adapter = ClaudeCodeAdapter::new();
    let d = descriptor(
        fixture("claude_code", "current-2.1.268.jsonl"),
        AgentKind::ClaudeCode,
        "fixture-claude-2-1-268",
    );
    let session = adapter
        .load(&d)
        .expect("the current Claude capture must parse");

    assert_eq!(session.metadata().agent_version.as_deref(), Some("2.1.268"));
    assert_eq!(session.unrecognised_total(), 0);
    for subtype in [
        "atis-latch",
        "cost-state",
        "artifact-autoreact-ledger",
        "artifact-comment-monitor",
    ] {
        assert!(
            session.events().iter().any(|event| {
                matches!(
                    &event.kind,
                    EventKind::SessionEvent { subtype: actual } if actual == subtype
                )
            }),
            "sidecar type {subtype} must remain classified"
        );
    }
}

#[test]
fn claude_2_1_282_capture_keeps_sdk_injections_and_api_error_records() {
    let adapter = ClaudeCodeAdapter::new();
    let d = descriptor(
        fixture("claude_code", "current-2.1.282.jsonl"),
        AgentKind::ClaudeCode,
        "fixture-claude-2-1-282",
    );
    let session = adapter
        .load(&d)
        .expect("the current Claude capture must parse");

    assert_eq!(session.metadata().agent_version.as_deref(), Some("2.1.282"));
    assert_eq!(session.unrecognised_total(), 0);
    for mechanism in ["nested_memory", "deferred_tools_delta"] {
        assert!(
            session.events().iter().any(|event| {
                matches!(
                    &event.kind,
                    EventKind::ContextInjection { mechanism: actual, .. } if actual == mechanism
                )
            }),
            "injected context {mechanism} must remain visible"
        );
    }
    assert!(
        session.events().iter().any(|event| {
            event.raw_type == "assistant"
                && matches!(&event.kind, EventKind::Message { char_len: 0, .. })
        }),
        "an empty API-error assistant record must not become an unknown event"
    );
}

#[test]
fn an_unknown_event_type_is_counted_rather_than_fatal() {
    let (_, session) = claude();
    assert_eq!(session.unrecognised_total(), 1);
    assert!(
        session
            .unrecognised()
            .iter()
            .any(|(name, _)| name == "some-future-event-type"),
        "the agent's own type string must survive so the histogram is actionable"
    );
    assert!(
        session.fidelity() < 1.0 && session.fidelity() > 0.8,
        "one unknown event should dent fidelity, not destroy it: {}",
        session.fidelity()
    );
}

#[test]
fn lines_sharing_a_request_id_form_one_turn() {
    let (_, session) = claude();
    // Three requests: req_A (two lines), req_B, req_C.
    assert_eq!(
        session.turn_count(),
        3,
        "grouping by requestId is what stops one response counting as several turns"
    );
}

#[test]
fn a_turn_built_from_several_api_calls_reports_the_largest_call() {
    let (_, session) = claude();
    let turn = session.turn(TurnNumber::new(2).unwrap()).unwrap();
    assert_eq!(
        turn.prompt_tokens(),
        Some(76_603),
        "the top-level fields sum to 148,236, which is three prompts added together"
    );
    assert_eq!(turn.usage.api_calls, Some(3));
}

#[test]
fn a_rewound_branch_never_enters_a_reconstruction() {
    let (adapter, session) = claude();
    for turn in session.turns() {
        let context = adapter
            .reconstruct(&session, turn.number, &HeuristicEstimator::for_code())
            .expect("every turn reconstructs");
        assert!(
            !context.items.iter().any(|i| i.label.contains("REWOUND")),
            "turn {} pulled in an abandoned branch",
            turn.number
        );
    }
}

#[test]
fn the_walk_stops_at_a_compaction_instead_of_reaching_through_it() {
    let (adapter, session) = claude();
    // Turn 3 sits after the compact_boundary, whose logicalParentUuid points
    // back at the summarised history. Following that link would resurrect
    // content that was explicitly removed from the prompt.
    let context = adapter
        .reconstruct(
            &session,
            TurnNumber::new(3).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .expect("the post-compaction turn reconstructs");

    assert!(
        context
            .items
            .iter()
            .all(|i| !i.label.contains("health check endpoint")),
        "pre-compaction history was resurrected"
    );
    let compaction = context
        .preceding_compaction
        .expect("the compaction must be reported, not silently swallowed");
    assert_eq!(compaction.facts.tokens_before, Some(165_223));
    assert_eq!(compaction.reduction(), Some(147_681));
}

#[test]
fn injected_instructions_are_traced_to_the_file_they_came_from() {
    let (adapter, session) = claude();
    let context = adapter
        .reconstruct(
            &session,
            TurnNumber::new(1).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();

    let memory = context
        .items
        .iter()
        .find(|i| i.category == ContextCategory::RepositoryInstructions)
        .expect("the CLAUDE.md injection must be classified as repository instructions");
    assert_eq!(memory.label, "server\\CLAUDE.md");

    assert!(
        context
            .items
            .iter()
            .any(|i| i.category == ContextCategory::ToolDefinitions),
        "deferred_tools_delta is the tool schema surface and must be visible"
    );
}

#[test]
fn output_persisted_to_disk_is_not_counted_as_context() {
    let (_, session) = claude();
    let result = session
        .events()
        .iter()
        .find(|e| matches!(e.kind, EventKind::ToolResult { .. }))
        .expect("the fixture has a tool result");

    // The model saw message.content; toolUseResult.stdout was written to a file
    // and never sent. Counting it would inflate the largest category there is.
    let sent = "line one\nline two\nC:\\repos\\demo\\server\\app.py";
    assert_eq!(
        result.char_len(),
        Some(sent.chars().count() as u32),
        "only what was sent counts, and JSON escaping is not part of it"
    );
}

#[test]
fn redacted_thinking_is_flagged_and_still_carries_weight() {
    let (_, session) = claude();
    let reasoning = session
        .events()
        .iter()
        .find_map(|e| match &e.kind {
            EventKind::Reasoning { char_len, redacted } => Some((*char_len, *redacted)),
            _ => None,
        })
        .expect("the fixture has a thinking block");
    assert!(
        reasoning.1,
        "an empty thinking block with a signature is redacted"
    );
    assert!(
        reasoning.0 > 0,
        "a redacted block still occupied context and must not weigh zero"
    );
}

#[test]
fn a_tool_output_is_named_after_the_call_it_answers() {
    let (adapter, session) = claude();
    let context = adapter
        .reconstruct(
            &session,
            TurnNumber::new(2).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();
    // Both halves matter. The tool name comes from the matching call, because
    // the result records only a `tool_use_id`; the path comes from that call's
    // arguments, because a turn holding four `Read` results needs to say which
    // file each one was.
    assert!(
        context
            .items
            .iter()
            .any(|i| i.label == "Read server/app.py"),
        "an opaque toolu_ id defeats the whole 'find the giant tool result' workflow"
    );
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

#[test]
fn codex_survives_an_unknown_event_type() {
    let (_, session) = codex();
    assert_eq!(session.unrecognised_total(), 1);
}

#[test]
fn the_codex_system_prompt_is_accounted_for_rather_than_hidden() {
    let (adapter, session) = codex();
    let context = adapter
        .reconstruct(
            &session,
            TurnNumber::new(1).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();
    let prompt = context
        .items
        .iter()
        .find(|i| i.source == ct_domain::ContextSource::AgentSystemPrompt)
        .expect(
            "session_meta.base_instructions is the literal system prompt, observable for Codex",
        );
    assert_eq!(prompt.category, ContextCategory::SystemInstructions);
    assert!(
        prompt.tokens.tokens() > 0,
        "the system prompt is the context component other tools lose entirely"
    );
}

#[test]
fn codex_reads_the_per_request_usage_not_the_running_total() {
    let (_, session) = codex();
    let turn = session.turn(TurnNumber::new(1).unwrap()).unwrap();
    assert_eq!(
        turn.prompt_tokens(),
        Some(12_480),
        "total_token_usage accumulates across the session and is not a prompt size"
    );
}

/// A subagent's session_id names its parent; payload.id identifies the thread.
#[test]
fn a_subagent_thread_and_its_root_are_independently_reachable() {
    let unique = format!("ct-adapters-subagent-group-{}", std::process::id());
    let home = std::env::temp_dir().join(unique);
    let sessions_dir = home.join("sessions");
    std::fs::create_dir_all(&sessions_dir).expect("create synthetic CODEX_HOME/sessions");
    std::fs::copy(
        fixture("codex", "subagent-root.jsonl"),
        sessions_dir.join("rollout-root.jsonl"),
    )
    .expect("stage the root fixture");
    std::fs::copy(
        fixture("codex", "subagent-child.jsonl"),
        sessions_dir.join("rollout-child.jsonl"),
    )
    .expect("stage the child fixture");

    let adapter = CodexAdapter::with_home(&home);
    let discovered = adapter
        .discover()
        .expect("both fixture files parse")
        .into_iter()
        .map(|d| (d.id.to_string(), d))
        .collect::<std::collections::BTreeMap<_, _>>();

    assert_eq!(
        discovered.len(),
        2,
        "each file is independently listed under its own payload.id, not collapsed onto one"
    );

    let root = discovered
        .get("aaaaaaaa-1111-2222-3333-444444444444")
        .expect("the root's own payload.id resolves to it, not to the child");
    assert_eq!(root.thread_role, ThreadRole::Root);

    let child = discovered
        .get("bbbbbbbb-5555-6666-7777-888888888888")
        .expect("the child's own payload.id resolves to it, not to the parent's session_id");
    assert_eq!(
        child.thread_role,
        ThreadRole::Subagent {
            parent: SessionId::new("aaaaaaaa-1111-2222-3333-444444444444").unwrap()
        }
    );

    // Each opens independently and reports different content -- resolving
    // both to the same file would fail here even if the ids above happened
    // to look right.
    let root_session = adapter.load(root).expect("the root parses on its own");
    let child_session = adapter.load(child).expect("the child parses on its own");
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(root_session.turn_count(), 2);
    assert_eq!(child_session.turn_count(), 1);
    assert_ne!(
        root_session.events().len(),
        child_session.events().len(),
        "each thread's own content, not one file read twice"
    );
}

#[test]
fn a_codex_compaction_replaces_the_item_list() {
    let (adapter, session) = codex();
    let context = adapter
        .reconstruct(
            &session,
            TurnNumber::new(2).unwrap(),
            &HeuristicEstimator::for_code(),
        )
        .unwrap();
    assert!(
        context
            .items
            .iter()
            .any(|i| i.category == ContextCategory::Summaries),
        "replacement_history should appear as the summary that replaced the history"
    );
}

#[test]
fn claude_request_input_excludes_all_current_response_blocks_and_retains_previous_outputs() {
    let (adapter, session) = claude();
    for (number, expected_lines) in [
        (1, vec![1, 2, 3]),
        (2, vec![1, 2, 3, 4, 5, 6]),
        (3, vec![12]),
    ] {
        let context = adapter
            .reconstruct(
                &session,
                TurnNumber::new(number).unwrap(),
                &HeuristicEstimator::for_code(),
            )
            .unwrap();
        let lines: Vec<_> = context
            .items
            .iter()
            .map(|item| item.provenance.source.unwrap().line_no)
            .collect();
        assert_eq!(
            lines, expected_lines,
            "request {number} input includes only its retained ancestors"
        );
    }
}

#[test]
fn codex_request_input_excludes_current_reasoning_calls_and_their_later_results() {
    let (adapter, session) = codex();
    let context = adapter
        .reconstruct(&session, TurnNumber::FIRST, &HeuristicEstimator::for_code())
        .unwrap();
    let lines: Vec<_> = context
        .items
        .iter()
        .map(|item| item.provenance.source.unwrap().line_no)
        .collect();
    assert_eq!(lines, vec![1, 3]);
    assert!(context
        .items
        .iter()
        .all(|item| item.provenance.confidence == ct_domain::Confidence::Estimated));
}
