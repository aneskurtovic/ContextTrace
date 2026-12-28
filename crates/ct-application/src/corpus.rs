//! Aggregate discovered sessions using usage records and event metadata.
//!
//! The sweep does not reconstruct context or perform content analysis. Unpriced
//! turns remain visible as a count so cost totals do not imply full coverage.

use crate::cost;
use ct_domain::model::event::EventKind;
use ct_domain::ports::AgentAdapter;
use ct_domain::{AgentKind, AgentSession, SessionDescriptor, SessionFingerprint};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

/// How many entries each ranking keeps. A ranking is read to find the
/// offenders, not to enumerate the corpus.
const TOP_N: usize = 12;

/// Utilization bands a session's peak prompt falls into.
///
/// Bands rather than an average: an average utilization across a corpus is a
/// number no session ever had, while "nine sessions ran past 90% of their
/// window" is a fact about nine specific sessions.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressureBands {
    /// Sessions whose peak prompt stayed under half the window.
    pub comfortable: usize,
    /// Half to three quarters.
    pub warming: usize,
    /// Three quarters to ninety percent.
    pub tight: usize,
    /// Ninety percent and above.
    pub critical: usize,
    /// Sessions where either the peak or the window was never recorded, so no
    /// band applies. Counted rather than dropped: the share of the corpus this
    /// question cannot be asked of is part of the answer.
    pub unmeasured: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTotals {
    pub agent: String,
    pub sessions: usize,
    pub turns: usize,
    pub events: usize,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTotals {
    pub project: String,
    pub sessions: usize,
    pub turns: usize,
    pub output_tokens: u64,
    /// Micro-dollars, summed from each session's own priced turns.
    pub cost_micros: u64,
}

/// A record type this build does not know, and how often it appeared.
///
/// Named so a reader can tell new bookkeeping from a real format change.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnrecognisedType {
    pub agent: String,
    pub raw_type: String,
    pub events: u32,
}

/// A tool's whole footprint across the corpus.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolTotals {
    pub tool: String,
    pub calls: usize,
    pub errors: usize,
    /// Characters returned by this tool's results. Characters, not tokens: no
    /// estimator ran here, and calling this a token count would be inventing
    /// precision the sweep did not buy.
    pub result_chars: u64,
}

/// Sessions and turns on one calendar day, from turn timestamps.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayTotals {
    /// `YYYY-MM-DD`, UTC.
    pub day: String,
    pub sessions: usize,
    pub turns: usize,
    pub output_tokens: u64,
}

/// A session worth looking at, and the figure that earned it the place.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRank {
    pub id: String,
    pub agent: String,
    pub title: Option<String>,
    pub project: Option<String>,
    pub last_activity: Option<chrono::DateTime<chrono::Utc>>,
    pub turns: usize,
    pub peak_prompt_tokens: Option<u32>,
    pub output_tokens: u64,
    pub cost_micros: u64,
}

/// Everything the sweep found.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorpusReport {
    pub sessions: usize,
    pub turns: usize,
    pub events: usize,
    pub output_tokens: u64,
    /// Sessions that could not be parsed at all. One bad file must not be able
    /// to hide the other eight hundred, and it must not vanish either.
    pub unreadable: usize,
    /// Events this build did not recognise, corpus-wide -- the same early
    /// warning `ct doctor --dir` reports, in the view people will actually
    /// have open.
    pub unrecognised_events: u32,
    /// Those events by type, most frequent first. Defaulted so a report
    /// remembered by an older build can still paint the dashboard.
    #[serde(default)]
    pub unrecognised_types: Vec<UnrecognisedType>,
    pub compactions: usize,
    pub sessions_with_compaction: usize,
    /// Compactions that recorded both a before and an after size.
    ///
    /// The denominator for [`CorpusReport::reclaimed_tokens`]. Codex records
    /// replacement history rather than both token counts, so the reclaimed total
    /// can be zero because nothing measured it,
    /// which reads identically to "compaction freed nothing" unless this
    /// number is beside it.
    pub compactions_measured: usize,
    /// Tokens compaction reclaimed, summed over the compactions that recorded
    /// both a before and an after.
    pub reclaimed_tokens: u64,
    pub tool_calls: usize,
    pub tool_errors: usize,
    pub cost_micros: u64,
    /// Turns no local rate could price. The denominator for every cost figure
    /// above, and the reason they are a floor rather than a total.
    pub unpriced_turns: usize,
    pub pressure: PressureBands,
    pub by_agent: Vec<AgentTotals>,
    pub by_project: Vec<ProjectTotals>,
    pub by_day: Vec<DayTotals>,
    pub by_tool: Vec<ToolTotals>,
    pub models: Vec<(String, usize)>,
    /// Sessions ranked by their largest recorded prompt size. This is not a
    /// context-window utilization ranking because we do not store a window
    /// denominator on each session.
    pub largest_sessions: Vec<SessionRank>,
    /// Sessions ranked by cost.
    pub costliest_sessions: Vec<SessionRank>,
}

/// Which band a session's closest approach to its window falls in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Pressure {
    Comfortable,
    Warming,
    Tight,
    Critical,
    Unmeasured,
}

/// Everything one parsed session adds to the corpus.
///
/// Kept apart from the parse so a sweep can store it and reuse it while the
/// session's log is unchanged: parsing is most of a sweep's cost, and on a
/// machine running agents most logs have not changed since the last one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionContribution {
    turns: usize,
    events: usize,
    output_tokens: u64,
    unrecognised_events: u32,
    #[serde(default)]
    unrecognised_types: Vec<(String, u32)>,
    cost_micros: u64,
    unpriced_turns: usize,
    settled: bool,
    tool_calls: usize,
    tool_errors: usize,
    compactions: usize,
    compactions_measured: usize,
    reclaimed_tokens: u64,
    compacted: bool,
    pressure: Pressure,
    last_activity: Option<chrono::DateTime<chrono::Utc>>,
    peak_prompt_tokens: Option<u32>,
    /// Per day; `sessions` is 1 only on the day of the first timed turn.
    days: Vec<DayTotals>,
    models: Vec<(String, usize)>,
    tools: Vec<ToolTotals>,
}

impl SessionContribution {
    /// Measure one parsed session, pricing its turns with `pricing`.
    pub fn measure(
        session: &AgentSession,
        pricing: &dyn ct_domain::pricing::PricingProvider,
    ) -> Self {
        let cost =
            cost::project_scenario_with_provider(session, &cost::CostScenario::default(), pricing);
        let mut contribution = Self {
            turns: session.turn_count(),
            events: session.events().len(),
            output_tokens: u64::from(session.total_output_tokens()),
            unrecognised_events: session.unrecognised_total(),
            unrecognised_types: session.unrecognised().to_vec(),
            cost_micros: cost.total.0,
            unpriced_turns: cost.unpriced.len(),
            settled: cost.settled,
            tool_calls: 0,
            tool_errors: 0,
            compactions: 0,
            compactions_measured: 0,
            reclaimed_tokens: 0,
            compacted: false,
            pressure: pressure(session),
            last_activity: session.metadata().last_activity,
            peak_prompt_tokens: session.peak_prompt_tokens(),
            days: Vec::new(),
            models: Vec::new(),
            tools: Vec::new(),
        };
        contribution.measure_activity(session);
        contribution.measure_events(session);
        contribution
    }

    /// Whether this contribution stays correct for as long as its log is
    /// unchanged: every price and pricing refusal in it is final.
    pub fn settled(&self) -> bool {
        self.settled
    }

    /// Turns per day, from the timestamps the turns themselves carry.
    ///
    /// A session is counted on the day its first *timestamped* turn ran, not
    /// on its file's modification time: a session left open overnight would
    /// otherwise land on the day it was closed.
    fn measure_activity(&mut self, session: &AgentSession) {
        let mut days: BTreeMap<String, DayTotals> = BTreeMap::new();
        let mut first_day: Option<String> = None;
        for turn in session.turns() {
            let Some(timestamp) = turn.timestamp else {
                continue;
            };
            let day = timestamp.format("%Y-%m-%d").to_string();
            let totals = days.entry(day.clone()).or_insert_with(|| DayTotals {
                day: day.clone(),
                ..DayTotals::default()
            });
            totals.turns += 1;
            totals.output_tokens += u64::from(turn.usage.output.unwrap_or(0));
            first_day.get_or_insert(day);
        }
        if let Some(totals) = first_day.and_then(|day| days.get_mut(&day)) {
            totals.sessions += 1;
        }
        self.days = days.into_values().collect();

        let mut models: BTreeMap<String, usize> = BTreeMap::new();
        for turn in session.turns() {
            if let Some(model) = &turn.model {
                *models.entry(model.clone()).or_default() += 1;
            }
        }
        self.models = models.into_iter().collect();
    }

    fn measure_events(&mut self, session: &AgentSession) {
        // Result sizes are attributed to the tool that was *called*, which
        // means resolving a result back to its call: both agents put the tool
        // name on the call and only sometimes on the result.
        let mut called: BTreeMap<&str, &str> = BTreeMap::new();
        for kind in session
            .events()
            .iter()
            .flat_map(|event| event.tool_operations())
        {
            if let EventKind::ToolCall {
                tool,
                call_id: Some(id),
                ..
            } = kind
            {
                called.insert(id.as_str(), tool.as_str());
            }
        }

        let mut tools: BTreeMap<String, ToolTotals> = BTreeMap::new();
        for kind in session.events().iter().flat_map(|event| {
            event.tool_operations().chain(
                std::iter::once(&event.kind).filter(|kind| matches!(kind, EventKind::Compacted(_))),
            )
        }) {
            match kind {
                EventKind::ToolCall { tool, .. } => {
                    self.tool_calls += 1;
                    tools
                        .entry(tool.clone())
                        .or_insert_with(|| ToolTotals {
                            tool: tool.clone(),
                            ..ToolTotals::default()
                        })
                        .calls += 1;
                }
                EventKind::ToolResult {
                    tool,
                    call_id,
                    char_len,
                    is_error,
                } => {
                    let name = tool
                        .as_deref()
                        .or_else(|| call_id.as_deref().and_then(|id| called.get(id).copied()))
                        .unwrap_or("unattributed");
                    let totals = tools.entry(name.to_string()).or_insert_with(|| ToolTotals {
                        tool: name.to_string(),
                        ..ToolTotals::default()
                    });
                    totals.result_chars += u64::from(*char_len);
                    if *is_error {
                        totals.errors += 1;
                        self.tool_errors += 1;
                    }
                }
                EventKind::Compacted(facts) => {
                    self.compactions += 1;
                    if let (Some(before), Some(after)) = (facts.tokens_before, facts.tokens_after) {
                        self.compactions_measured += 1;
                        self.reclaimed_tokens += u64::from(before.saturating_sub(after));
                    }
                }
                _ => {}
            }
        }
        self.tools = tools.into_values().collect();
        self.compacted = session
            .events()
            .iter()
            .any(|event| matches!(event.kind, EventKind::Compacted(_)));
    }
}

/// Which band this session's closest approach to its ceiling falls in.
fn pressure(session: &AgentSession) -> Pressure {
    let Some(window) = session
        .metadata()
        .context_window
        .filter(|window| *window > 0)
    else {
        return Pressure::Unmeasured;
    };
    let Some(peak) = session.peak_prompt_tokens() else {
        return Pressure::Unmeasured;
    };
    let share = f64::from(peak) / f64::from(window);
    if share >= 0.9 {
        Pressure::Critical
    } else if share >= 0.75 {
        Pressure::Tight
    } else if share >= 0.5 {
        Pressure::Warming
    } else {
        Pressure::Comfortable
    }
}

/// Accumulates one session at a time so the caller can report progress.
///
/// Separate from [`CorpusReport`] because the two have different shapes: this
/// is keyed maps built for insertion, that one is sorted, truncated vectors
/// built for reading. [`Corpus::finish`] is the one place the conversion
/// happens.
#[derive(Debug, Default)]
pub struct Corpus {
    report: CorpusReport,
    agents: BTreeMap<AgentKind, AgentTotals>,
    projects: BTreeMap<String, ProjectTotals>,
    days: BTreeMap<String, DayTotals>,
    tools: BTreeMap<String, ToolTotals>,
    models: BTreeMap<String, usize>,
    ranked: Vec<SessionRank>,
}

impl Corpus {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a session that could not be parsed.
    pub fn add_unreadable(&mut self) {
        self.report.unreadable += 1;
    }

    /// Fold one parsed session into the totals.
    pub fn add(&mut self, descriptor: &SessionDescriptor, session: &AgentSession) {
        self.add_with_pricing(descriptor, session, &ct_domain::pricing::UnavailablePricing);
    }

    pub fn add_with_pricing(
        &mut self,
        descriptor: &SessionDescriptor,
        session: &AgentSession,
        pricing: &dyn ct_domain::pricing::PricingProvider,
    ) {
        self.add_contribution(descriptor, &SessionContribution::measure(session, pricing));
    }

    /// Fold one session's measured contribution into the totals.
    ///
    /// Identity, title and project come from `descriptor` rather than the
    /// contribution, because they can change without the log changing.
    pub fn add_contribution(
        &mut self,
        descriptor: &SessionDescriptor,
        session: &SessionContribution,
    ) {
        let agent = descriptor.agent;
        let report = &mut self.report;
        report.sessions += 1;
        report.turns += session.turns;
        report.events += session.events;
        report.output_tokens += session.output_tokens;
        report.unrecognised_events = report
            .unrecognised_events
            .saturating_add(session.unrecognised_events);
        for (raw_type, events) in &session.unrecognised_types {
            let known = report
                .unrecognised_types
                .iter_mut()
                .find(|known| known.agent == agent.to_string() && known.raw_type == *raw_type);
            match known {
                Some(known) => known.events = known.events.saturating_add(*events),
                None => report.unrecognised_types.push(UnrecognisedType {
                    agent: agent.to_string(),
                    raw_type: raw_type.clone(),
                    events: *events,
                }),
            }
        }
        report.cost_micros += session.cost_micros;
        report.unpriced_turns += session.unpriced_turns;
        report.tool_calls += session.tool_calls;
        report.tool_errors += session.tool_errors;
        report.compactions += session.compactions;
        report.compactions_measured += session.compactions_measured;
        report.reclaimed_tokens += session.reclaimed_tokens;
        if session.compacted {
            report.sessions_with_compaction += 1;
        }
        let bands = &mut report.pressure;
        match session.pressure {
            Pressure::Comfortable => bands.comfortable += 1,
            Pressure::Warming => bands.warming += 1,
            Pressure::Tight => bands.tight += 1,
            Pressure::Critical => bands.critical += 1,
            Pressure::Unmeasured => bands.unmeasured += 1,
        }

        let agent_totals = self.agents.entry(agent).or_insert_with(|| AgentTotals {
            agent: agent.to_string(),
            ..AgentTotals::default()
        });
        agent_totals.sessions += 1;
        agent_totals.turns += session.turns;
        agent_totals.events += session.events;
        agent_totals.output_tokens += session.output_tokens;

        let project = descriptor
            .project
            .clone()
            .unwrap_or_else(|| "unknown project".into());
        let project_totals =
            self.projects
                .entry(project.clone())
                .or_insert_with(|| ProjectTotals {
                    project,
                    ..ProjectTotals::default()
                });
        project_totals.sessions += 1;
        project_totals.turns += session.turns;
        project_totals.output_tokens += session.output_tokens;
        project_totals.cost_micros += session.cost_micros;

        for day in &session.days {
            let totals = self
                .days
                .entry(day.day.clone())
                .or_insert_with(|| DayTotals {
                    day: day.day.clone(),
                    ..DayTotals::default()
                });
            totals.sessions += day.sessions;
            totals.turns += day.turns;
            totals.output_tokens += day.output_tokens;
        }
        for (model, turns) in &session.models {
            *self.models.entry(model.clone()).or_default() += turns;
        }
        for tool in &session.tools {
            let totals = self
                .tools
                .entry(tool.tool.clone())
                .or_insert_with(|| ToolTotals {
                    tool: tool.tool.clone(),
                    ..ToolTotals::default()
                });
            totals.calls += tool.calls;
            totals.errors += tool.errors;
            totals.result_chars += tool.result_chars;
        }

        self.ranked.push(SessionRank {
            id: descriptor.id.to_string(),
            agent: agent.to_string(),
            title: descriptor.title.as_ref().map(|title| title.text.clone()),
            project: descriptor.project.clone(),
            last_activity: session.last_activity,
            turns: session.turns,
            peak_prompt_tokens: session.peak_prompt_tokens,
            output_tokens: session.output_tokens,
            cost_micros: session.cost_micros,
        });
    }

    /// Sort, truncate and hand back the finished report.
    pub fn finish(mut self) -> CorpusReport {
        self.report.by_agent = self.agents.into_values().collect();
        self.report.unrecognised_types.sort_by(|left, right| {
            right
                .events
                .cmp(&left.events)
                .then_with(|| left.raw_type.cmp(&right.raw_type))
        });

        let mut projects: Vec<_> = self.projects.into_values().collect();
        projects.sort_by(|left, right| {
            right
                .turns
                .cmp(&left.turns)
                .then_with(|| left.project.cmp(&right.project))
        });
        projects.truncate(TOP_N);
        self.report.by_project = projects;

        // Chronological, not ranked: this one is read as a series.
        self.report.by_day = self.days.into_values().collect();

        let mut tools: Vec<_> = self.tools.into_values().collect();
        tools.sort_by(|left, right| {
            right
                .result_chars
                .cmp(&left.result_chars)
                .then_with(|| left.tool.cmp(&right.tool))
        });
        tools.truncate(TOP_N);
        self.report.by_tool = tools;

        let mut models: Vec<_> = self.models.into_iter().collect();
        models.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
        self.report.models = models;

        let mut largest = self.ranked.clone();
        // Sessions with no measured peak sort last rather than as zero: an
        // unmeasured session is not a small one.
        largest.sort_by(|left, right| right.peak_prompt_tokens.cmp(&left.peak_prompt_tokens));
        largest.retain(|rank| rank.peak_prompt_tokens.is_some());
        largest.truncate(TOP_N);
        self.report.largest_sessions = largest;

        let mut costliest = self.ranked;
        costliest.sort_by(|left, right| right.cost_micros.cmp(&left.cost_micros));
        costliest.retain(|rank| rank.cost_micros > 0);
        costliest.truncate(TOP_N);
        self.report.costliest_sessions = costliest;

        self.report
    }
}

/// Sweep every session one adapter discovered, folding each into `corpus`.
///
/// `progress` is called after each session with the number completed, so a
/// caller can report a sweep that takes seconds rather than appearing to hang.
/// One unreadable session never stops it: finding out that four hundred
/// sessions are fine and one is not is the point of running it.
pub fn sweep_adapter(adapter: &dyn AgentAdapter, corpus: &mut Corpus, progress: impl FnMut(usize)) {
    sweep_adapter_with_pricing(
        adapter,
        corpus,
        &ct_domain::pricing::UnavailablePricing,
        progress,
    );
}

pub fn sweep_adapter_with_pricing(
    adapter: &dyn AgentAdapter,
    corpus: &mut Corpus,
    pricing: &dyn ct_domain::pricing::PricingProvider,
    progress: impl FnMut(usize),
) {
    sweep_adapter_reusing(
        adapter,
        corpus,
        pricing,
        &HashMap::new(),
        &mut Vec::new(),
        progress,
    );
}

/// A session's contribution beside the state of the log it was measured from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasuredSession {
    pub fingerprint: SessionFingerprint,
    /// `None` when the log could not be parsed.
    pub contribution: Option<SessionContribution>,
}

impl MeasuredSession {
    /// The stored contribution, if it still describes this log exactly.
    ///
    /// Unparsed logs are always tried again: a read can fail because an agent
    /// was writing the file at that moment.
    fn reusable_for(&self, fingerprint: &SessionFingerprint) -> Option<&SessionContribution> {
        self.contribution
            .as_ref()
            .filter(|contribution| contribution.settled && self.fingerprint == *fingerprint)
    }
}

/// Like [`sweep_adapter_with_pricing`], but reusing `previous` contributions
/// whose logs are unchanged and whose prices are final, and appending what
/// every session contributed to `measured`.
pub fn sweep_adapter_reusing(
    adapter: &dyn AgentAdapter,
    corpus: &mut Corpus,
    pricing: &dyn ct_domain::pricing::PricingProvider,
    previous: &HashMap<&str, &MeasuredSession>,
    measured: &mut Vec<MeasuredSession>,
    mut progress: impl FnMut(usize),
) {
    let Ok(descriptors) = adapter.discover() else {
        return;
    };
    for (done, descriptor) in descriptors.into_iter().enumerate() {
        let fingerprint = SessionFingerprint {
            path: descriptor.path.clone(),
            size_bytes: descriptor.size_bytes,
            last_activity: descriptor.last_activity,
        };
        let stored = previous
            .get(descriptor.path.as_str())
            .and_then(|session| session.reusable_for(&fingerprint))
            .cloned();
        let contribution = stored.or_else(|| {
            adapter
                .load(&descriptor)
                .ok()
                .map(|session| SessionContribution::measure(&session, pricing))
        });
        match &contribution {
            Some(contribution) => corpus.add_contribution(&descriptor, contribution),
            None => corpus.add_unreadable(),
        }
        measured.push(MeasuredSession {
            fingerprint,
            contribution,
        });
        progress(done + 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ct_domain::model::event::{CompactionFacts, Event, EventLinks};
    use ct_domain::{
        EventId, FileId, SessionId, SessionMetadata, SessionTitle, SourceRef, ThreadRole,
        TokenUsage, Turn, TurnNumber,
    };

    fn descriptor(id: &str, project: &str) -> SessionDescriptor {
        SessionDescriptor {
            id: SessionId::new(id).unwrap(),
            agent: AgentKind::Codex,
            path: format!("{id}.jsonl"),
            size_bytes: 10,
            project: Some(project.into()),
            title: Some(SessionTitle::agent_generated("Named")),
            git_branch: None,
            started_at: None,
            last_activity: None,
            thread_role: ThreadRole::Root,
        }
    }

    fn event(sequence: u32, kind: EventKind) -> Event {
        Event {
            id: EventId::Ordinal(sequence),
            sequence,
            timestamp: None,
            kind,
            source: SourceRef::new(FileId(0), 0, 0, sequence + 1),
            raw_type: "test".into(),
            turn: None,
            links: EventLinks::default(),
            tool_operations: Vec::new(),
            content_measurement: None,
        }
    }

    fn turn(number: u32, input: Option<u32>, output: Option<u32>) -> Turn {
        Turn {
            number: TurnNumber::new(number).unwrap(),
            timestamp: Some(
                chrono::DateTime::parse_from_rfc3339("2026-08-17T10:00:00Z")
                    .unwrap()
                    .into(),
            ),
            model: Some("gpt-5.4".into()),
            usage: TokenUsage {
                input,
                output,
                ..Default::default()
            },
            event_indices: Vec::new(),
            anchor_index: None,
            response_start_index: None,
        }
    }

    fn session(window: Option<u32>, turns: Vec<Turn>, events: Vec<Event>) -> AgentSession {
        AgentSession::new(
            SessionId::new("s").unwrap(),
            AgentKind::Codex,
            SessionMetadata {
                context_window: window,
                ..SessionMetadata::default()
            },
            events,
            turns,
            Vec::new(),
        )
    }

    #[test]
    fn legacy_serialized_tool_events_keep_accounting_without_block_facts() {
        let event = event(
            0,
            EventKind::ToolResult {
                tool: None,
                call_id: None,
                char_len: 20,
                is_error: true,
            },
        );
        let mut value = serde_json::to_value(&event).unwrap();
        value.as_object_mut().unwrap().remove("tool_operations");
        let restored: Event = serde_json::from_value(value).unwrap();
        assert_eq!(restored.tool_operations().count(), 1);
        assert_eq!(restored.char_len(), Some(20));
    }

    #[test]
    fn unrecognised_events_are_named_across_sessions_and_older_reports_still_load() {
        let with_types = |types: &[(&str, u32)]| {
            AgentSession::new(
                SessionId::new("s").unwrap(),
                AgentKind::Codex,
                SessionMetadata::default(),
                Vec::new(),
                Vec::new(),
                types
                    .iter()
                    .map(|(name, n)| (name.to_string(), *n))
                    .collect(),
            )
        };
        let mut corpus = Corpus::new();
        corpus.add(
            &descriptor("a", "p"),
            &with_types(&[("rare", 1), ("new", 2)]),
        );
        corpus.add(&descriptor("b", "p"), &with_types(&[("new", 3)]));
        let report = corpus.finish();
        assert_eq!(report.unrecognised_events, 6);
        let named: Vec<_> = report
            .unrecognised_types
            .iter()
            .map(|kind| (kind.agent.as_str(), kind.raw_type.as_str(), kind.events))
            .collect();
        assert_eq!(named, [("codex", "new", 5), ("codex", "rare", 1)]);

        let mut stored = serde_json::to_value(&report).unwrap();
        stored.as_object_mut().unwrap().remove("unrecognisedTypes");
        let restored: CorpusReport = serde_json::from_value(stored).unwrap();
        assert_eq!(restored.unrecognised_events, 6);
        assert!(restored.unrecognised_types.is_empty());
    }

    #[test]
    fn totals_and_rankings_come_from_turn_usage_and_event_metadata() {
        let mut corpus = Corpus::new();
        corpus.add(
            &descriptor("a", "C:\\work\\alpha"),
            &session(
                Some(100_000),
                vec![
                    turn(1, Some(10_000), Some(500)),
                    turn(2, Some(95_000), Some(700)),
                ],
                vec![
                    event(
                        0,
                        EventKind::ToolCall {
                            tool: "Read".into(),
                            call_id: Some("c1".into()),
                            char_len: 20,
                            target: None,
                            file_target: None,
                        },
                    ),
                    // No tool name on the result: it must still be attributed
                    // to Read, or the biggest consumer in a corpus reads as
                    // "unattributed".
                    event(
                        1,
                        EventKind::ToolResult {
                            tool: None,
                            call_id: Some("c1".into()),
                            char_len: 38_000,
                            is_error: true,
                        },
                    ),
                    event(
                        2,
                        EventKind::Compacted(CompactionFacts {
                            tokens_before: Some(90_000),
                            tokens_after: Some(20_000),
                            ..CompactionFacts::default()
                        }),
                    ),
                ],
            ),
        );
        corpus.add_unreadable();

        let report = corpus.finish();

        assert_eq!(report.sessions, 1);
        assert_eq!(report.turns, 2);
        assert_eq!(report.output_tokens, 1_200);
        assert_eq!(report.unreadable, 1);
        assert_eq!(report.compactions, 1);
        assert_eq!(report.sessions_with_compaction, 1);
        assert_eq!(report.compactions_measured, 1);
        assert_eq!(report.reclaimed_tokens, 70_000);
        assert_eq!(report.tool_calls, 1);
        assert_eq!(report.tool_errors, 1);
        assert_eq!(
            report.by_tool,
            vec![ToolTotals {
                tool: "Read".into(),
                calls: 1,
                errors: 1,
                result_chars: 38_000,
            }],
            "a result with no tool name is attributed through its call id"
        );
        assert_eq!(report.by_agent[0].sessions, 1);
        assert_eq!(report.by_project[0].project, "C:\\work\\alpha");
        assert_eq!(report.by_day[0].day, "2026-08-17");
        assert_eq!(report.by_day[0].sessions, 1);
        assert_eq!(report.by_day[0].turns, 2);
        assert_eq!(report.models, vec![("gpt-5.4".into(), 2)]);
        assert_eq!(
            report.largest_sessions[0].peak_prompt_tokens,
            Some(95_000),
            "the ranking is by the largest prompt the session ever sent"
        );
        assert_eq!(report.largest_sessions[0].title.as_deref(), Some("Named"));
    }

    #[test]
    fn a_compaction_that_recorded_no_sizes_is_counted_but_never_measured() {
        // Codex can record replacement history without before and after sizes.
        // Reporting `reclaimed 0` alone would read as "compaction freed
        // nothing" when the truth is that nothing measured it.
        let mut corpus = Corpus::new();
        corpus.add(
            &descriptor("a", "p"),
            &session(
                None,
                Vec::new(),
                vec![event(0, EventKind::Compacted(CompactionFacts::default()))],
            ),
        );

        let report = corpus.finish();

        assert_eq!(report.compactions, 1);
        assert_eq!(report.compactions_measured, 0);
        assert_eq!(report.reclaimed_tokens, 0);
    }

    #[test]
    fn pressure_bands_count_sessions_they_cannot_measure_rather_than_guessing() {
        let mut corpus = Corpus::new();
        // 95% of its window.
        corpus.add(
            &descriptor("tight", "p"),
            &session(
                Some(100_000),
                vec![turn(1, Some(95_000), Some(1))],
                Vec::new(),
            ),
        );
        // A window, but no turn ever reported a prompt size.
        corpus.add(
            &descriptor("unsized", "p"),
            &session(Some(100_000), vec![turn(1, None, Some(1))], Vec::new()),
        );
        // A measured prompt, but the agent never recorded its window.
        corpus.add(
            &descriptor("windowless", "p"),
            &session(None, vec![turn(1, Some(50_000), Some(1))], Vec::new()),
        );

        let bands = corpus.finish().pressure;

        assert_eq!(bands.critical, 1);
        assert_eq!(
            bands.unmeasured, 2,
            "a session missing either half of the ratio is unmeasured, not comfortable"
        );
        assert_eq!(bands.comfortable + bands.warming + bands.tight, 0);
    }

    #[test]
    fn an_unpriced_corpus_reports_the_turns_it_could_not_price() {
        // A model no bundled rate covers. The cost is zero and the sweep says
        // why, rather than presenting zero as a measurement.
        let mut unpriced = turn(1, Some(1_000), Some(100));
        unpriced.model = Some("a-model-nobody-prices".into());
        let mut corpus = Corpus::new();
        corpus.add(
            &descriptor("a", "p"),
            &session(None, vec![unpriced], Vec::new()),
        );

        let report = corpus.finish();

        assert_eq!(report.cost_micros, 0);
        assert_eq!(report.unpriced_turns, 1);
        assert!(
            report.costliest_sessions.is_empty(),
            "a session with no priced turn does not belong in a cost ranking"
        );
    }
    #[test]
    fn a_fingerprint_compares_equal_after_a_round_trip_through_json() {
        // The desktop decides whether a remembered sweep is still valid by
        // comparing a fingerprint it wrote to disk against one it just
        // computed. A timestamp that lost precision on the way out would make
        // that comparison fail forever, and the symptom would be a slow launch
        // rather than an error -- which nobody reads as a bug.
        let fingerprints = vec![ct_domain::SessionFingerprint {
            path: "/logs/a.jsonl".into(),
            size_bytes: 46_652,
            last_activity: Some(
                "2026-07-28T12:56:17.529662300Z"
                    .parse::<chrono::DateTime<chrono::Utc>>()
                    .expect("a fixed timestamp parses"),
            ),
        }];

        let json = serde_json::to_string(&fingerprints).expect("serialises");
        let read: Vec<ct_domain::SessionFingerprint> =
            serde_json::from_str(&json).expect("reads back");

        assert_eq!(read, fingerprints);
    }

    #[test]
    fn a_report_survives_a_round_trip_through_json() {
        // The desktop remembers a sweep on disk so a launch does not have to
        // repeat it. That only works while every part of the report can be
        // read back: a field added with `Serialize` alone would compile, ship,
        // and silently turn the cache into a permanent miss.
        let last_activity = "2026-08-18T10:00:00Z".parse().unwrap();
        let session = AgentSession::new(
            SessionId::new("a").unwrap(),
            AgentKind::Codex,
            SessionMetadata {
                last_activity: Some(last_activity),
                ..SessionMetadata::default()
            },
            Vec::new(),
            vec![turn(1, Some(1_000), Some(100))],
            Vec::new(),
        );
        let mut corpus = Corpus::new();
        corpus.add(&descriptor("a", "p"), &session);
        let report = corpus.finish();
        assert_eq!(
            report.largest_sessions[0].last_activity,
            Some(last_activity)
        );

        let json = serde_json::to_string(&report).expect("a report serialises");
        let read: CorpusReport = serde_json::from_str(&json).expect("and reads back");

        assert_eq!(read, report);
    }

    /// Serves sessions whose output is their file size, and counts parses.
    struct Logs {
        descriptors: std::sync::Mutex<Vec<SessionDescriptor>>,
        loads: std::sync::atomic::AtomicUsize,
    }

    impl AgentAdapter for Logs {
        fn agent(&self) -> AgentKind {
            AgentKind::Codex
        }
        fn roots(&self) -> Vec<String> {
            Vec::new()
        }
        fn discover(&self) -> ct_domain::ports::PortResult<Vec<SessionDescriptor>> {
            Ok(self.descriptors.lock().unwrap().clone())
        }
        fn load(
            &self,
            descriptor: &SessionDescriptor,
        ) -> ct_domain::ports::PortResult<AgentSession> {
            self.loads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let mut turn = turn(1, Some(1_000), Some(descriptor.size_bytes as u32));
            turn.model = Some(descriptor.id.to_string());
            turn.usage.cache_read = Some(0);
            Ok(session(Some(100_000), vec![turn], Vec::new()))
        }
        fn reconstruct(
            &self,
            _session: &AgentSession,
            _turn: TurnNumber,
            _estimator: &dyn ct_domain::ports::TokenEstimator,
        ) -> ct_domain::ports::PortResult<ct_domain::ports::ReconstructedContext> {
            Err(ct_domain::ports::PortError::Unsupported(
                "test adapter".into(),
            ))
        }
    }

    /// Final prices, except for the model named `live`.
    struct Prices;

    impl ct_domain::pricing::PricingProvider for Prices {
        fn quote(
            &self,
            model: &str,
            _at: Option<chrono::DateTime<chrono::Utc>>,
            _usage: TokenUsage,
        ) -> Result<ct_domain::pricing::PriceQuote, ct_domain::pricing::QuoteError> {
            Ok(ct_domain::pricing::PriceQuote {
                rate: ct_domain::pricing::ModelRate {
                    input_per_million: 1_000_000,
                    output_per_million: 1_000_000,
                    cache_read_per_million: 0,
                    cache_write_per_million: 0,
                    cache_write_1h_per_million: None,
                },
                version: "test".into(),
                source: "test".into(),
                warning: String::new(),
                settled: model != "live",
            })
        }
    }

    #[test]
    fn a_reusing_sweep_parses_only_changed_or_unsettled_logs_and_matches_a_full_one() {
        let logs = Logs {
            descriptors: std::sync::Mutex::new(vec![
                descriptor("a", "p"),
                descriptor("b", "q"),
                descriptor("live", "p"),
            ]),
            loads: Default::default(),
        };
        let sweep = |previous: &[MeasuredSession]| {
            let previous = previous
                .iter()
                .map(|session| (session.fingerprint.path.as_str(), session))
                .collect();
            let mut corpus = Corpus::new();
            let mut measured = Vec::new();
            sweep_adapter_reusing(
                &logs,
                &mut corpus,
                &Prices,
                &previous,
                &mut measured,
                |_| {},
            );
            (corpus.finish(), measured)
        };
        let loads = || logs.loads.swap(0, std::sync::atomic::Ordering::SeqCst);

        let (_, first) = sweep(&[]);
        assert_eq!(loads(), 3);

        // Stored on disk between launches.
        let first: Vec<MeasuredSession> =
            serde_json::from_str(&serde_json::to_string(&first).unwrap()).unwrap();
        logs.descriptors.lock().unwrap()[1].size_bytes = 20;
        let (reused, _) = sweep(&first);
        assert_eq!(loads(), 2, "b changed and live's price can still move");

        let (full, _) = sweep(&[]);
        assert_eq!(reused, full);
        assert_eq!(reused.output_tokens, 10 + 20 + 10);

        // A project moved without its log changing: identity is not stored.
        logs.descriptors.lock().unwrap()[0].project = Some("moved".into());
        let (_, second) = sweep(&[]);
        loads();
        let (moved, _) = sweep(&second);
        assert!(moved
            .by_project
            .iter()
            .any(|project| project.project == "moved"));
    }
}
