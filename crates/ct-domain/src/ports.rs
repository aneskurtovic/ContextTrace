//! Ports: the domain's requirements of the outside world.
//!
//! These traits are declared here, in the centre of the hexagon, and
//! implemented out at the edges in `ct-adapters`. The domain therefore never
//! learns that JSONL, tiktoken or the filesystem exist, and adding an agent
//! means implementing [`AgentAdapter`] rather than editing anything inward.
//!
//! Note what is *not* a port: calibration. Turning raw estimates into a
//! balanced [`ContextSnapshot`] is a domain rule
//! ([`TokenCalibrator`](crate::services::TokenCalibrator)), deliberately kept
//! out of adapter hands so a future agent integration cannot accidentally
//! publish numbers that do not add up.

use crate::model::analysis::ContentMeasurement;
use crate::model::archive::{ArchiveEntry, ArchiveIntegrity, RedactionMode};
use crate::model::compaction_diff::CompactionDiff;
use crate::model::context::{CompactionEvent, ContextItem};
use crate::model::event::EventKind;
use crate::model::identity::{SessionId, TurnNumber};
use crate::model::notification::{
    NotificationCandidate, NotificationRecord, NotificationSettings, OsDeliveryStatus,
    SessionNotificationCheckpoint,
};
use crate::model::provenance::SourceRef;
use crate::model::session::{AgentKind, AgentSession, SessionDescriptor};
use crate::model::tokens::TokenCount;
use std::fmt;

pub use crate::config::ports::{
    ConfigFs, ConfigHistoryStore, ConfigLayout, ConfigSnapshot, ConfigWriteError, ConfigWriter,
    ExpectedContent, FsKind, FsStat, NoVcs, VcsProbe,
};

/// One display block within a recorded conversation item. These classifications
/// describe the reader's view only; they never change parsed events or accounting.
pub struct TranscriptBlock {
    pub kind: EventKind,
    pub text: String,
    /// Readable character count, absent when the original content is opaque.
    pub chars: Option<u32>,
}

/// Failure at a port boundary.
#[derive(Debug)]
pub enum PortError {
    /// The underlying store could not be reached or read.
    Io(String),
    /// A session file exists but could not be understood well enough to use.
    ///
    /// Deliberately rare: unknown *event types* are not errors, they become
    /// [`EventKind::Unrecognised`](crate::model::event::EventKind::Unrecognised).
    /// This is for a file that is not a session at all.
    Malformed {
        path: String,
        detail: String,
    },
    NotFound(String),
    /// The request was valid but this adapter cannot serve it.
    Unsupported(String),
}

impl fmt::Display for PortError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PortError::Io(m) => write!(f, "i/o error: {m}"),
            PortError::Malformed { path, detail } => {
                write!(f, "malformed session file {path}: {detail}")
            }
            PortError::NotFound(what) => write!(f, "not found: {what}"),
            PortError::Unsupported(what) => write!(f, "unsupported: {what}"),
        }
    }
}

impl std::error::Error for PortError {}

pub type PortResult<T> = Result<T, PortError>;

/// Durable notification state. Implementations own id allocation and enforce
/// idempotency on [`NotificationCandidate::dedupe_key`].
pub trait NotificationStore: Send + Sync {
    fn root(&self) -> String;
    fn settings(&self) -> PortResult<NotificationSettings>;
    fn save_settings(&self, settings: &NotificationSettings) -> PortResult<()>;
    fn checkpoint(
        &self,
        agent: AgentKind,
        session_id: &SessionId,
    ) -> PortResult<Option<SessionNotificationCheckpoint>>;
    fn save_checkpoint(&self, checkpoint: &SessionNotificationCheckpoint) -> PortResult<()>;
    fn insert(
        &self,
        candidate: &NotificationCandidate,
        detected_at_ms: u64,
        catch_up: bool,
    ) -> PortResult<Option<NotificationRecord>>;
    fn records(&self, before_id: Option<u64>, limit: usize) -> PortResult<Vec<NotificationRecord>>;
    fn mark_read(&self, ids: Option<&[u64]>, read_at_ms: u64) -> PortResult<()>;
    fn dismiss(&self, id: u64, dismissed_at_ms: u64) -> PortResult<()>;
    /// Remove feed records while retaining settings, checkpoints and dedupe state.
    fn clear(&self) -> PortResult<()>;
    fn set_os_delivery(&self, id: u64, status: OsDeliveryStatus) -> PortResult<()>;
}

/// What an adapter reconstructed for one turn, before the domain balances it.
///
/// Items carry whatever counts the adapter could honestly produce. By default
/// that is `Estimated` for both agents: adapters size items from the character
/// count recorded at parse time, via [`TokenEstimator::estimate_from_chars`],
/// because counting exactly would mean re-reading and re-parsing the lines
/// behind them in a session that can reach 55 MB.
///
/// Codex can do better on request, because `tiktoken` applies to GPT-family
/// models: [`AgentAdapter::recount_exact`] re-reads each item and measures it
/// with [`TokenEstimator::count_text`]. That is opt-in, not the default, and it
/// covers only items whose payload is entirely model-visible text. Claude Code
/// refuses it outright, which is the honest answer rather than a missing
/// feature -- Anthropic ships no local tokenizer, so re-reading would buy a
/// slower estimate and nothing else.
///
/// The adapter does *not* decide the headline total or the residual.
#[derive(Debug, Clone)]
pub struct ReconstructedContext {
    pub items: Vec<ContextItem>,
    /// The agent's own report of this turn's prompt size, if it made one.
    /// When present this becomes the snapshot's authoritative total.
    pub observed_total: Option<TokenCount>,
    pub context_window: Option<u32>,
    pub model: Option<String>,
    pub preceding_compaction: Option<CompactionEvent>,
}

/// How much logged content one turn's context held, before any token estimate.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ContextSize {
    pub chars: u64,
    pub items: usize,
}

/// A driven port: one agent's anti-corruption layer.
///
/// Each implementation owns the whole of its agent's foreign model -- where its
/// files live, how its JSONL is shaped, and what "the context at turn N" means
/// for it. Those semantics genuinely differ: Codex logs the literal API item
/// list, so reconstruction is a replay; Claude Code logs a DAG, so
/// reconstruction is a walk back up the parent chain. Both translate into the
/// same domain vocabulary, and neither leaks its foreign concepts inward.
pub trait AgentAdapter: Send + Sync {
    fn agent(&self) -> AgentKind;

    /// Directories this adapter reads.
    ///
    /// Exposed because the brief requires ContextTrace to state plainly which
    /// local paths it touches. Users handing a tool their raw agent logs are
    /// owed that.
    fn roots(&self) -> Vec<String>;

    /// Enumerate sessions without parsing their bodies.
    fn discover(&self) -> PortResult<Vec<SessionDescriptor>>;

    /// Parse one session into the aggregate.
    fn load(&self, descriptor: &SessionDescriptor) -> PortResult<AgentSession>;

    /// Parse a session while retaining fixed-size measurements of visible
    /// content for duplicate and low-entropy detection.
    ///
    /// Most use cases need event semantics but never compare payloads. Keeping
    /// this opt-in prevents a corpus-wide format-drift sweep from analysing
    /// every byte it parses for a result it will discard.
    fn load_with_content_analysis(
        &self,
        descriptor: &SessionDescriptor,
    ) -> PortResult<AgentSession> {
        self.load(descriptor)
    }

    /// Reconstruct the context present at `turn`.
    fn reconstruct(
        &self,
        session: &AgentSession,
        turn: TurnNumber,
        estimator: &dyn TokenEstimator,
    ) -> PortResult<ReconstructedContext>;

    /// The size of the context [`reconstruct`](Self::reconstruct) would report
    /// at each turn, in turn order, `None` where it would refuse.
    ///
    /// For adapters that can answer every turn at once. `None` overall means
    /// the caller has to reconstruct each turn instead.
    fn context_sizes(&self, _session: &AgentSession) -> Option<Vec<Option<ContextSize>>> {
        None
    }

    /// Re-count items by re-reading and re-tokenizing their source lines.
    ///
    /// The opt-in half of the trade-off described on [`ReconstructedContext`]:
    /// the default path sizes items from character counts recorded at parse
    /// time, and this buys accuracy back at the cost of a seek, a parse and a
    /// tokenizer pass per item.
    ///
    /// Refusing is the default, and it is the *correct* answer for an agent
    /// whose models ship no public tokenizer -- re-reading the text would only
    /// produce a more expensive estimate. Encoding that as
    /// [`PortError::Unsupported`] rather than a note in the docs means a caller
    /// asking for exactness is told it is unavailable instead of being handed
    /// estimates that look like measurements.
    fn recount_exact(
        &self,
        _session: &AgentSession,
        _items: &mut [ContextItem],
        _raw: &dyn RawEventSource,
        _estimator: &dyn TokenEstimator,
    ) -> PortResult<ExactRecount> {
        Err(PortError::Unsupported(format!(
            "exact token counting for {}: its models ship no public tokenizer, \
             so re-reading the text would yield a slower estimate, not a measurement",
            self.agent()
        )))
    }

    /// The readable text of one raw log line, for showing a session back as a
    /// conversation.
    ///
    /// Deliberately weaker than [`AgentAdapter::recount_exact`]'s notion of
    /// countable text, and never a substitute for it. That one refuses a
    /// payload it cannot count *in full*, because a partial measurement
    /// reported as a total is a wrong number. This one is for reading: a
    /// payload that is half text and half opaque bytes yields the text it has,
    /// with the rest described rather than dropped, and nothing derived from it
    /// is ever counted.
    ///
    /// `None` means this line carries nothing a reader would want -- telemetry,
    /// lifecycle markers -- or that the adapter does not implement this at all,
    /// in which case the caller falls back to the previews recorded at parse
    /// time.
    fn transcript_text(&self, _raw_line: &str) -> Option<String> {
        None
    }

    /// Preserve distinct speakers and tool blocks within one source record.
    /// An empty list uses the ordinary record-level transcript fallback.
    fn transcript_blocks(&self, _raw_line: &str) -> Vec<TranscriptBlock> {
        Vec::new()
    }

    /// Diff each compaction's literal replacement history against the history
    /// it replaced. Only agents that record that literal list can implement
    /// this; the default refuses rather than inferring an eviction.
    fn compaction_diffs(
        &self,
        _session: &AgentSession,
        _raw: &dyn RawEventSource,
        _estimator: &dyn TokenEstimator,
    ) -> PortResult<Vec<CompactionDiff>> {
        Err(PortError::Unsupported(format!(
            "compaction item diff for {}: this agent does not record a literal replacement history",
            self.agent()
        )))
    }
}

/// What an exact recount managed to measure.
///
/// Reported rather than summarised into a boolean because partial success is
/// the normal outcome: an item is only exactly countable when every part of its
/// payload is text the tokenizer applies to.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ExactRecount {
    /// Items now carrying a real tokenizer's count.
    pub counted: usize,
    /// Items left estimated because their payload is not all model-visible
    /// text -- opaque reasoning blobs, inline image data, structured tool
    /// output.
    pub opaque: usize,
    /// Items left estimated because their source line could not be re-read or
    /// re-parsed.
    pub unavailable: usize,
}

impl ExactRecount {
    pub fn total(&self) -> usize {
        self.counted + self.opaque + self.unavailable
    }
}

/// A driven port: counting tokens.
///
/// Two implementations exist because the supported agents differ in what is
/// knowable -- a real tokenizer for GPT-family models, and a heuristic for
/// Anthropic models, which ship no local tokenizer. The return type carries
/// that difference, so callers cannot lose track of which they were handed.
pub trait TokenEstimator: Send + Sync {
    /// Count the tokens in text we hold.
    fn count_text(&self, text: &str) -> TokenCount;

    /// Approximate the tokens in content we have measured but not loaded.
    ///
    /// The reason this exists: attributing a 40 MB session must not require
    /// reading 40 MB of tool output back off disk. Adapters record character
    /// counts at parse time and estimate from those.
    fn estimate_from_chars(&self, char_len: u32) -> TokenCount;

    /// Identifier for display, e.g. `o200k_base` or `heuristic:chars/3.6`.
    fn name(&self) -> &str;

    /// The ratio knob this instrument applies, where it has one.
    ///
    /// `Some(r)` is a statement about how the numbers are made: every size this
    /// estimator produces is a character count divided by `r`. Two such
    /// instruments differing only in `r` therefore produce figures related by a
    /// known factor, which is what lets a comparison between two differently
    /// fitted sessions bound its own error instead of pretending there is none.
    ///
    /// `None` -- the default, and what a real tokenizer returns -- means the
    /// sizes come from measurement rather than from a ratio, so no such factor
    /// exists and none may be invented.
    fn chars_per_token(&self) -> Option<f32> {
        None
    }
}

/// Refusals are distinct from missing/unreadable files and never treated as drift.
#[derive(Debug)]
pub enum InstructionReadError {
    UnsafePath,
    TooLarge,
    NotRegular,
    Io(std::io::Error),
}

impl From<std::io::Error> for InstructionReadError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl std::fmt::Display for InstructionReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsafePath => write!(f, "path is not an ordinary local file"),
            Self::TooLarge => write!(f, "instruction file exceeds the configured byte limit"),
            Self::NotRegular => write!(f, "instruction file is not a regular file"),
            Self::Io(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for InstructionReadError {}

/// Read only bounded regular local instruction files. Implementations must
/// enforce locality before I/O, not trust evidence-derived path labels.
pub trait InstructionFileReader: Send + Sync {
    fn read(&self, path: &std::path::Path) -> Result<Vec<u8>, InstructionReadError>;
}

/// A fixed-size content measurement supplied by the edge that knows the
/// fingerprint algorithm. The application can compare a recorded payload
/// with a current file without retaining either body or learning a hash
/// implementation.
pub trait ContentHasher: Send + Sync {
    fn measure(&self, bytes: &[u8]) -> ContentMeasurement;
}

/// A driven port: fetching original bytes behind a [`SourceRef`].
///
/// Backs the raw inspector and any operation needing full content. Separate
/// from [`AgentAdapter`] because it is agent-independent -- a byte range in a
/// file is a byte range in a file -- and because it is the one place that
/// re-reads session data, which keeps the read-only guarantee auditable.
pub trait RawEventSource: Send + Sync {
    /// Return the exact bytes of the referenced line as UTF-8 text.
    fn fetch(&self, source: SourceRef) -> PortResult<String>;

    /// Fetch and truncate to `max_chars`, for previews.
    fn fetch_preview(&self, source: SourceRef, max_chars: usize) -> PortResult<String> {
        let full = self.fetch(source)?;
        Ok(truncate_chars(&full, max_chars))
    }
}

/// A driven port: keeping copies of sessions that outlive their logs.
///
/// Deliberately record-level rather than analysis-level. The store copies the
/// lines an agent wrote and never learns what they mean, so an archived session
/// is parsed back by the same [`AgentAdapter`] that parses a live one. That is
/// what makes a session read identically from either place -- it is the same
/// bytes through the same parser, not two code paths kept in agreement.
///
/// The store never *chooses* what to do with a record. It streams, applies the
/// [`RecordTransform`] it is handed, and reports what happened. Deciding that
/// credentials are replaced by default is a policy, and policy lives in the
/// application layer where it can be stated, tested and overridden explicitly.
pub trait ArchiveStore: Send + Sync {
    /// The directory this store writes to.
    ///
    /// Mirrors [`AgentAdapter::roots`] and exists for the same reason: a tool
    /// whose privacy claim rests on being auditable has to name every local
    /// path it touches. This one is the first path ContextTrace *writes*, which
    /// makes stating it more important, not less.
    fn root(&self) -> String;

    /// Copy one session's records in, transforming each on the way.
    ///
    /// Streams. A session can reach tens of megabytes, and an ingest that read
    /// one into memory to copy it would be the one operation in this tool that
    /// does what the rest of it is careful never to do.
    ///
    /// Replaces any existing copy of the same session, which is what makes an
    /// archive rebuildable: re-ingesting a session whose log is still present
    /// is always allowed and always produces the current state.
    fn ingest(
        &self,
        descriptor: &SessionDescriptor,
        transform: &dyn RecordTransform,
    ) -> PortResult<ArchiveEntry>;

    /// Every session held, in no guaranteed order.
    fn entries(&self) -> PortResult<Vec<ArchiveEntry>>;

    /// One session's entry, or `None` if this archive does not hold it.
    fn entry(&self, agent: AgentKind, id: &str) -> PortResult<Option<ArchiveEntry>>;

    /// The path of the stored record file, when the manifest entry and copy
    /// both exist.  The application layer uses this to hand an archived copy
    /// to the ordinary agent adapter; the store remains record-blind.
    fn path(&self, agent: AgentKind, id: &str) -> PortResult<Option<String>>;

    /// Re-digest a stored copy and its source, and report what that found.
    ///
    /// Returns [`PortError::NotFound`] only when the archive does not hold the
    /// session at all. A missing *source* is not an error -- it is
    /// [`ArchiveIntegrity::SourceGone`], the outcome this whole feature exists
    /// to serve, and reporting it as a failure would make the success case look
    /// like one.
    fn verify(&self, agent: AgentKind, id: &str) -> PortResult<ArchiveIntegrity>;
}

/// What ingestion does to each record on its way into an archive.
///
/// A port rather than a closure so the decision has a name, a mode it declares,
/// and somewhere for its reasoning to live. The identity transform is a legal
/// implementation and is what `raw` retention uses.
pub trait RecordTransform: Send + Sync {
    /// Transform one record. Returns the text to store and how many values were
    /// replaced in it.
    ///
    /// Borrowing on the unchanged path is not an optimisation detail: it is how
    /// the store can tell that nothing was replaced, and therefore that the copy
    /// it is writing is byte-identical to the log. Most sessions contain no
    /// credentials, so most archives are exact copies, and that is a property
    /// worth being able to observe rather than assume.
    fn apply<'a>(&self, record: &'a str) -> (std::borrow::Cow<'a, str>, u32);

    /// What this transform does to the archive it feeds, for the manifest.
    fn mode(&self) -> RedactionMode;
}

/// Truncate on a character boundary, appending an ellipsis when shortened.
pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out.push('\u{2026}');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncation_respects_char_boundaries() {
        assert_eq!(truncate_chars("hello", 10), "hello");
        assert_eq!(truncate_chars("hello world", 5), "hello\u{2026}");
        // Multi-byte input must not panic or split a character.
        assert_eq!(truncate_chars("héllo wörld", 5), "héllo\u{2026}");
    }
}
