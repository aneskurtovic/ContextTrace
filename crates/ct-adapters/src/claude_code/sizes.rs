//! How much logged content was in context at every turn, in one pass.
//!
//! [`reconstruct`](super::reconstruct::reconstruct) answers this for one turn
//! by walking its whole ancestry and building an item for each event. Doing
//! that for every turn makes measuring a session quadratic in its length.
//! Turns share almost all of their ancestry, so running totals along the parent
//! chain answer each of them by lookup instead.
//!
//! The answers must equal what reconstruction reports for the same turn. The
//! test below compares the two over generated graphs.

use super::reconstruct::{classify, index_by_uuid, MAX_CHAIN};
use crate::tool_target::CallIndex;
use ct_domain::model::event::EventKind;
use ct_domain::ports::ContextSize;
use ct_domain::{AgentSession, Event, Turn, TurnNumber};
use std::collections::HashMap;

/// Totals over the chain from an event back to where its walk would stop.
#[derive(Debug, Clone, Copy, Default)]
struct ChainTotals {
    /// Events on the walk, including the compaction that ends it.
    depth: usize,
    main: ContextSize,
    sidechain: ContextSize,
}

impl ChainTotals {
    fn side(&mut self, is_sidechain: bool) -> &mut ContextSize {
        if is_sidechain {
            &mut self.sidechain
        } else {
            &mut self.main
        }
    }
}

struct Chains<'a> {
    events: &'a [Event],
    parents: Vec<Option<usize>>,
    /// `None` where the walk would fail: a cycle, or past [`MAX_CHAIN`].
    totals: Vec<Option<ChainTotals>>,
}

pub fn context_sizes(session: &AgentSession) -> Vec<Option<ContextSize>> {
    let chains = Chains::new(session);
    // As `AgentSession::turn` does, the first turn of a number answers for it.
    let mut by_number: HashMap<TurnNumber, &Turn> = HashMap::new();
    for turn in session.turns() {
        by_number.entry(turn.number).or_insert(turn);
    }
    let response_depths = chains.response_depths(&by_number);
    session
        .turns()
        .iter()
        .map(|turn| {
            let turn = by_number[&turn.number];
            chains.size_at(turn, response_depths.get(&turn.number).copied())
        })
        .collect()
}

impl<'a> Chains<'a> {
    fn new(session: &'a AgentSession) -> Self {
        let events = session.events();
        let by_uuid = index_by_uuid(session);
        let parents: Vec<Option<usize>> = events
            .iter()
            .map(|event| {
                // Whatever preceded a compaction was summarised away.
                if matches!(event.kind, EventKind::Compacted(_)) {
                    return None;
                }
                let parent = event.links.parent_uuid.as_deref()?;
                by_uuid.get(parent).copied()
            })
            .collect();

        let mut totals = vec![None; events.len()];
        let mut visited = vec![false; events.len()];
        let mut path = Vec::new();
        for start in 0..events.len() {
            let mut cursor = Some(start);
            while let Some(index) = cursor.filter(|&index| !visited[index]) {
                visited[index] = true;
                path.push(index);
                cursor = parents[index];
            }
            // Stopped at a root, at an event already totalled, or at one still
            // on this path. The last is a cycle, whose total is still `None`.
            let mut above = match cursor {
                Some(index) => totals[index],
                None => Some(ChainTotals::default()),
            };
            for index in path.drain(..).rev() {
                above = above
                    .filter(|totals| totals.depth < MAX_CHAIN)
                    .map(|mut totals| {
                        let event = &events[index];
                        totals.depth += 1;
                        if let Some(chars) = context_chars(event) {
                            let side = totals.side(event.links.is_sidechain);
                            side.chars += u64::from(chars);
                            side.items += 1;
                        }
                        totals
                    });
                totals[index] = above;
            }
        }
        Self {
            events,
            parents,
            totals,
        }
    }

    /// Is this an event the request at `turn` produced, not one it was sent?
    fn is_response(event: &Event, index: usize, turn: &Turn) -> bool {
        turn.response_start_index
            .is_some_and(|start| index >= start)
            && event.raw_type == "assistant"
            && event.turn == Some(turn.number)
    }

    /// The least depth of any response event of each turn, on any branch.
    ///
    /// Depth falls by one per step towards the root, so this bounds how far
    /// up a turn's chain its own response can begin.
    fn response_depths(&self, turns: &HashMap<TurnNumber, &Turn>) -> HashMap<TurnNumber, usize> {
        let mut depths = HashMap::new();
        for (index, event) in self.events.iter().enumerate() {
            let Some(turn) = event.turn.and_then(|number| turns.get(&number)) else {
                continue;
            };
            let Some(totals) = self.totals[index] else {
                continue;
            };
            if Self::is_response(event, index, turn) {
                depths
                    .entry(turn.number)
                    .and_modify(|depth: &mut usize| *depth = totals.depth.min(*depth))
                    .or_insert(totals.depth);
            }
        }
        depths
    }

    fn size_at(&self, turn: &Turn, response_depth: Option<usize>) -> Option<ContextSize> {
        let anchor = turn.anchor_index?;
        let Some(anchor_event) = self.events.get(anchor) else {
            return Some(ContextSize::default());
        };
        let sidechain = anchor_event.links.is_sidechain;
        let mut included = self.totals[anchor]?;

        if let Some(least) = response_depth {
            let mut cursor = Some(anchor);
            while let Some(index) = cursor {
                let Some(totals) = self.totals[index].filter(|totals| totals.depth >= least) else {
                    break;
                };
                let event = &self.events[index];
                cursor = self.parents[index];
                if event.links.is_sidechain == sidechain
                    && !matches!(event.kind, EventKind::Compacted(_))
                    && Self::is_response(event, index, turn)
                {
                    included = totals;
                    if let Some(chars) = context_chars(event) {
                        let side = included.side(sidechain);
                        side.chars -= u64::from(chars);
                        side.items -= 1;
                    }
                }
            }
        }
        Some(*included.side(sidechain))
    }
}

/// The characters an event contributes, or `None` if it is never an item.
fn context_chars(event: &Event) -> Option<u32> {
    if !event.occupies_context() {
        return None;
    }
    // Whether an event is an item does not depend on which calls are known.
    classify(event, &CallIndex::new())?;
    Some(event.char_len().unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude_code::reconstruct::reconstruct;
    use ct_domain::model::event::{CompactionFacts, EventLinks};
    use ct_domain::ports::TokenEstimator;
    use ct_domain::{
        AgentKind, EventId, FileId, MessageRole, SessionId, SessionMetadata, SourceRef, TokenCount,
        TokenUsage,
    };

    struct Characters;

    impl TokenEstimator for Characters {
        fn count_text(&self, text: &str) -> TokenCount {
            TokenCount::estimated(text.len() as u32)
        }
        fn estimate_from_chars(&self, chars: u32) -> TokenCount {
            TokenCount::estimated(chars)
        }
        fn name(&self) -> &str {
            "characters"
        }
    }

    struct Random(u64);

    impl Random {
        fn below(&mut self, bound: usize) -> usize {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            ((self.0 >> 33) as usize) % bound
        }
        fn one_in(&mut self, bound: usize) -> bool {
            self.below(bound) == 0
        }
    }

    fn event(random: &mut Random, index: usize, count: usize, turns: usize) -> Event {
        let chars = random.below(5_000) as u32;
        let message = |role| EventKind::Message {
            role,
            preview: String::new(),
            char_len: chars,
        };
        let kind = match random.below(24) {
            0 => EventKind::Compacted(CompactionFacts::default()),
            1..=2 => EventKind::Unrecognised,
            3 => EventKind::OversizedToolResult {
                call_id: None,
                non_image_chars: chars,
                image_count: 0,
                image_payload_chars: 0,
            },
            4..=9 => EventKind::ToolResult {
                tool: None,
                call_id: Some("c".into()),
                char_len: chars,
                is_error: false,
            },
            10..=14 => message(MessageRole::User),
            _ => message(MessageRole::Assistant),
        };
        // Mostly a chain, with rewinds, missing parents and forward links that
        // close cycles.
        let parent = match random.below(40) {
            0 => None,
            1 => Some("missing".to_string()),
            2 => Some(random.below(count).to_string()),
            3..=5 => Some(random.below(index + 1).to_string()),
            _ => index.checked_sub(1).map(|parent| parent.to_string()),
        };
        let uuid = if random.one_in(60) {
            random.below(count)
        } else {
            index
        };
        Event {
            id: EventId::Ordinal(index as u32),
            sequence: index as u32,
            timestamp: None,
            kind,
            source: SourceRef::new(FileId(0), index as u64, 1, index as u32 + 1),
            raw_type: ["assistant", "assistant", "user"][random.below(3)].into(),
            turn: (!random.one_in(10)).then(|| turn_number(index * turns / count)),
            links: EventLinks {
                uuid: Some(uuid.to_string()),
                parent_uuid: parent,
                logical_parent_uuid: None,
                is_sidechain: random.one_in(6),
            },
            tool_operations: Vec::new(),
            content_measurement: None,
        }
    }

    fn turn_number(index: usize) -> TurnNumber {
        TurnNumber::new(index as u32 + 1).unwrap()
    }

    fn session(seed: u64) -> AgentSession {
        let mut random = Random(seed);
        let count = 1 + random.below(120);
        let turns = 1 + random.below(12);
        let events = (0..count)
            .map(|index| event(&mut random, index, count, turns))
            .collect();
        let turns = (0..turns)
            .map(|index| {
                let number = if random.one_in(15) { 0 } else { index };
                Turn {
                    number: turn_number(number),
                    timestamp: None,
                    model: None,
                    usage: TokenUsage::default(),
                    event_indices: Vec::new(),
                    anchor_index: (!random.one_in(15)).then(|| random.below(count + 1)),
                    response_start_index: (!random.one_in(4)).then(|| random.below(count + 1)),
                }
            })
            .collect();
        AgentSession::new(
            SessionId::new("generated").unwrap(),
            AgentKind::ClaudeCode,
            SessionMetadata::default(),
            events,
            turns,
            Vec::new(),
        )
    }

    #[test]
    fn every_turn_measures_what_reconstructing_it_reports() {
        let (mut measured, mut refused, mut trimmed) = (0, 0, 0);
        for seed in 0..4_000 {
            let session = session(seed);
            let sizes = context_sizes(&session);
            assert_eq!(sizes.len(), session.turns().len());
            for (turn, size) in session.turns().iter().zip(sizes) {
                let expected =
                    reconstruct(&session, turn.number, &Characters)
                        .ok()
                        .map(|context| ContextSize {
                            chars: context
                                .items
                                .iter()
                                .map(|i| u64::from(i.tokens.tokens()))
                                .sum(),
                            items: context.items.len(),
                        });
                assert_eq!(size, expected, "seed {seed}, turn {}", turn.number);
                match size {
                    Some(size) if size.items > 0 => measured += 1,
                    Some(_) => {}
                    None => refused += 1,
                }
                trimmed += usize::from(turn.response_start_index.is_some());
            }
        }
        // The generator has to reach the interesting cases to prove anything.
        assert!(measured > 5_000 && refused > 1_000 && trimmed > 5_000);
    }
}
