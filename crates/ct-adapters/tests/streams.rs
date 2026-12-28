use ct_adapters::streams::{StreamAdapter, StreamSurface};
use ct_adapters::HeuristicEstimator;
use ct_domain::ports::AgentAdapter;
use ct_domain::{EventKind, TurnNumber};
use std::path::PathBuf;
fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/streams")
        .join(name)
}
#[test]
fn each_surface_imports_only_its_own_contract_and_preserves_usage_scope() {
    for (surface, name, version, scope) in [
        (
            StreamSurface::CodexExec,
            "codex-exec-0.161.0.jsonl",
            "0.161.0",
            "turn-aggregate",
        ),
        (
            StreamSurface::CodexAppServer,
            "codex-app-server-0.161.0.jsonl",
            "0.161.0",
            "last-request-snapshot",
        ),
        (
            StreamSurface::ClaudeStream,
            "claude-stream-2.1.293.jsonl",
            "2.1.293",
            "request",
        ),
    ] {
        let adapter = StreamAdapter::new(fixture(name).parent().unwrap(), surface, version);
        let report = adapter.import(&fixture(name)).unwrap();
        assert_eq!(report.session.unrecognised_total(), 0);
        assert!(report.usage.iter().any(|u| u.scope == scope));
        assert_eq!(
            report.session.turn_count(),
            0,
            "presentation usage must not invent prompt snapshots"
        );
        assert_eq!(
            report
                .session
                .events()
                .iter()
                .filter(|e| matches!(e.kind, EventKind::Message { .. }))
                .count(),
            1
        );
        assert!(adapter
            .reconstruct(
                &report.session,
                TurnNumber::new(1).unwrap(),
                &HeuristicEstimator::for_code()
            )
            .is_err());
    }
    let wrong = StreamAdapter::new(
        fixture(".").parent().unwrap(),
        StreamSurface::CodexExec,
        "0.161.0",
    );
    assert!(wrong
        .import(&fixture("claude-stream-2.1.293.jsonl"))
        .is_err());
}

#[test]
fn recent_stream_contracts_keep_presentation_events_and_report_future_types() {
    let exec_path = fixture("codex-exec-0.172.0.jsonl");
    let exec = StreamAdapter::new(
        exec_path.parent().unwrap(),
        StreamSurface::CodexExec,
        "0.172.0",
    )
    .import(&exec_path)
    .unwrap();
    assert_eq!(exec.session.unrecognised_total(), 0);
    assert_eq!(exec.usage[0].reported["cache_write_input_tokens"], 20);
    assert_eq!(exec.usage[0].scope, "turn-aggregate");
    assert!(exec
        .session
        .events()
        .iter()
        .any(|event| matches!(&event.kind,
        EventKind::ToolResult { tool: Some(tool), char_len: 7, is_error: false, .. }
        if tool == "lookup")));

    let app_path = fixture("codex-app-server-0.171.0.jsonl");
    let app = StreamAdapter::new(
        app_path.parent().unwrap(),
        StreamSurface::CodexAppServer,
        "0.171.0",
    )
    .import(&app_path)
    .unwrap();
    assert_eq!(app.session.unrecognised_total(), 1);
    assert!(app
        .session
        .events()
        .iter()
        .any(|event| matches!(&event.kind,
        EventKind::Message { preview, char_len: 6, .. } if preview.contains("[audio]"))));
    assert_eq!(app.session.turn_count(), 0);

    let claude_path = fixture("claude-stream-2.1.332.jsonl");
    let claude = StreamAdapter::new(
        claude_path.parent().unwrap(),
        StreamSurface::ClaudeStream,
        "2.1.332",
    )
    .import(&claude_path)
    .unwrap();
    assert_eq!(claude.session.unrecognised_total(), 1);
    assert!(
        claude.usage.is_empty(),
        "local command output is not a model response"
    );
    assert!(claude
        .session
        .events()
        .iter()
        .any(|event| matches!(&event.kind,
        EventKind::SessionEvent { subtype } if subtype == "conversation_reset")));
    assert_eq!(claude.session.turn_count(), 0);
}

#[test]
fn codex_0180_mcp_task_progress_is_visible_on_both_stream_surfaces() {
    for (surface, filename, version, expected) in [
        (
            StreamSurface::CodexExec,
            "codex-exec-0.180.0.jsonl",
            "0.180.0",
            "item.updated: Waiting for task approval",
        ),
        (
            StreamSurface::CodexAppServer,
            "codex-app-server-0.180.0.jsonl",
            "0.180.0",
            "item/mcpToolCall/progress: Waiting for task approval",
        ),
    ] {
        let path = fixture(filename);
        let report = StreamAdapter::new(path.parent().unwrap(), surface, version)
            .import(&path)
            .unwrap();
        assert_eq!(report.session.unrecognised_total(), 0);
        assert!(report.session.events().iter().any(|event| matches!(
            &event.kind,
            EventKind::SessionEvent { subtype } if subtype == expected
        )));
        assert_eq!(report.usage.len(), 1);
        assert_eq!(report.usage[0].reported["input_tokens"], 100);
    }
}
fn temporary(name: &str, text: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("ct-stream-{}-{name}.jsonl", std::process::id()));
    std::fs::write(&p, text).unwrap();
    p
}
#[test]
fn duplicate_completed_items_and_deltas_do_not_duplicate_messages() {
    let text = std::fs::read_to_string(fixture("codex-exec-0.161.0.jsonl")).unwrap();
    let item = text.lines().find(|s| s.contains("item.completed")).unwrap();
    let p = temporary(
        "duplicates",
        &format!("{text}{item}\nNOT JSON\n{{\"type\":\"future_event\"}}\n"),
    );
    let adapter = StreamAdapter::new(p.parent().unwrap(), StreamSurface::CodexExec, "0.161.0");
    let report = adapter.import(&p).unwrap();
    assert_eq!(
        report
            .session
            .events()
            .iter()
            .filter(|e| matches!(e.kind, EventKind::Message { .. }))
            .count(),
        1
    );
    assert_eq!(report.session.unrecognised_total(), 2);
    let _ = std::fs::remove_file(p);
}
#[test]
fn mismatched_versions_and_mixed_sessions_are_rejected() {
    let adapter = StreamAdapter::new(
        fixture(".").parent().unwrap(),
        StreamSurface::ClaudeStream,
        "2.0.0",
    );
    assert!(adapter
        .import(&fixture("claude-stream-2.1.293.jsonl"))
        .is_err());
    let p=temporary("mixed","{\"type\":\"thread.started\",\"thread_id\":\"a\"}\n{\"type\":\"thread.started\",\"thread_id\":\"b\"}\n");
    assert!(
        StreamAdapter::new(p.parent().unwrap(), StreamSurface::CodexExec, "0.161.0")
            .import(&p)
            .is_err()
    );
    let _ = std::fs::remove_file(p);
}

#[test]
fn mixed_claude_blocks_preserve_tools_and_do_not_count_request_usage_twice() {
    let init = serde_json::json!({"type":"system","subtype":"init","session_id":"session","claude_code_version":"2.1.293"});
    let message = serde_json::json!({"type":"assistant","session_id":"session","request_id":"request","message":{"id":"message","content":[{"type":"text","text":"hello"},{"type":"tool_use","id":"call","name":"Read","input":{"file_path":"example.rs"}},{"type":"thinking","thinking":"summary"},{"type":"future_block","text":"unknown"}],"usage":{"input_tokens":10}}});
    let p = temporary("claude-blocks", &format!("{init}\n{message}\n{message}\n"));
    let report = StreamAdapter::new(p.parent().unwrap(), StreamSurface::ClaudeStream, "2.1.293")
        .import(&p)
        .unwrap();
    assert_eq!(report.usage.len(), 1);
    assert_eq!(report.session.unrecognised_total(), 2);
    assert!(report
        .session
        .events()
        .iter()
        .any(|e| matches!(&e.kind,EventKind::ToolCall{tool,..} if tool=="Read")));
    assert!(report
        .session
        .events()
        .windows(2)
        .all(|w| w[0].sequence < w[1].sequence));
    let _ = std::fs::remove_file(p);
}
