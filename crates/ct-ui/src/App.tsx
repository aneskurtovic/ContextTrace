import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
} from "react";
import * as api from "./api";
import ProjectPicker from './ProjectPicker';
import ConfigView, { type ConfigRequest } from './ConfigView';
import TranscriptContent from "./TranscriptContent";
import {
  errorMessage,
  formatActivity,
  formatBytes,
  formatContextUsage,
  formatPercent,
  formatTokens,
  projectName,
  shortId,
} from "./format";
import type {
  Agent,
  ArchiveEntrySummary,
  ArchiveHolding,
  ArchiveVerification,
  CategorySummary,
  Comparability,
  CompactionDiff,
  CompactionDiffItem,
  CompactionDiffUnavailableReason,
  CompactionItemDisposition,
  ContextDetail,
  ContextItemSummary,
  ContributorSummary,
  CorpusProgress,
  CorpusReport,
  CostReport,
  DoctorReport,
  ExportOutcome,
  GrowthPoint,
  InstructionFileReport,
  LifecycleReport,
  MemoryHit,
  ModelUsage,
  NotificationDelivery,
  NotificationPage,
  NotificationRecord,
  NotificationRuleId,
  NotificationSettings,
  NotificationStatus,
  ProjectFilter,
  ProjectOption,
  ResumePlan,
  ResidualPoint,
  ResidualReport,
  ResidualStep,
  SessionDetail,
  SessionSummary,
  StartupSummary,
  TestNotificationResult,
  TranscriptEntry,
  TranscriptKind,
  TranscriptPage,
  TurnDiff,
  TurnTarget,
  TemporalGhost,
} from "./types";

type AgentFilter = "all" | Agent;
type SearchMode = "sessions" | "content";
type WorkspaceView = "overview" | "turns" | "chat" | "diff" | "evidence";

const WORKSPACE_VIEWS: Array<{ id: WorkspaceView; label: string; shortcut: string }> = [
  { id: "overview", label: "Overview", shortcut: "1" },
  { id: "chat", label: "Conversation", shortcut: "2" },
  { id: "turns", label: "Context", shortcut: "3" },
  { id: "diff", label: "Compare", shortcut: "4" },
  { id: "evidence", label: "Save & export", shortcut: "5" },
];

/**
 * A session's id alone is not unique across agents, so selection, the
 * currently-loaded detail, and dedup all carry the agent alongside the id.
 */
type SessionKey = { agent: Agent; id: string };
type TranscriptVisit = { session: SessionSummary; modelUsage: ModelUsage[]; unattributedModelTurns: number };

function sameSession(a: SessionKey | null, b: SessionKey | null): boolean {
  return a != null && b != null && a.agent === b.agent && a.id === b.id;
}

/**
 * Whether two comparison targets name the same turn of the same session.
 *
 * The turn-comparison panel used to guard against comparing a turn with
 * itself by checking turn numbers alone, because both sides were always the
 * currently-open session. That guard would now misfire the moment the right
 * side is a *different* session: turn 5 of session A against turn 5 of
 * session B is a legitimate request, not a self-comparison. Identity has to
 * include the session, not just the turn.
 */
function sameTarget(a: TurnTarget | null, b: TurnTarget | null): boolean {
  return a != null && b != null && a.agent === b.agent && a.id === b.id && a.turn === b.turn;
}

function AgentMark({ agent }: { agent: Agent }) {
  const label = agent === "codex" ? "Codex" : "Claude Code";
  return (
    <span className={`agent-mark ${agent}`} aria-label={label}>
      {agent === "codex" ? "CX" : "CC"}
    </span>
  );
}

const MODAL_FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function modalFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR));
}

/** Keep keyboard focus inside a real modal and return it to the opener. */
function useModalFocusTrap(
  open: boolean,
  containerRef: MutableRefObject<HTMLElement | null>,
  onEscape: () => void,
) {
  const previousFocus = useRef<HTMLElement | null>(null);
  const escapeRef = useRef(onEscape);

  useEffect(() => {
    escapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = containerRef.current;
    if (!container) return;

    const focusInitial = () => {
      const initial = container.querySelector<HTMLElement>('[data-modal-initial-focus]');
      (initial ?? modalFocusable(container)[0] ?? container).focus({ preventScroll: true });
    };
    const focusTimer = window.setTimeout(focusInitial, 0);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        escapeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = modalFocusable(container);
      if (!focusable.length) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    container.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      container.removeEventListener("keydown", handleKeyDown);
      const previous = previousFocus.current;
      previousFocus.current = null;
      if (previous && document.contains(previous)) {
        // The owner removes `inert` in the same state transition that closes
        // the dialog. Defer restoration one task so focus is not sent to an
        // element that is still inert during effect cleanup.
        window.setTimeout(() => {
          if (document.contains(previous)) previous.focus();
        }, 0);
      }
    };
  }, [containerRef, open]);
}

function Spinner({ label }: { label: string }) {
  return (
    <div className="loading" role="status" aria-live="polite" aria-atomic="true">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

function Metric({
  label,
  value,
  note,
  accent,
}: {
  label: string;
  value: string;
  note: string;
  accent?: boolean;
}) {
  return (
    <div className={`metric ${accent ? "metric-accent" : ""}`}>
      <span className="metric-label">{label}</span>
      <strong>{value}</strong>
      <span className="metric-note">{note}</span>
    </div>
  );
}

function ModelsUsed({
  usage,
  unattributedTurns,
  compact = false,
}: {
  usage: ModelUsage[];
  unattributedTurns: number;
  compact?: boolean;
}) {
  return (
    <div className={compact ? "models-used compact" : "models-used"} aria-label="Models used">
      {usage.length ? (
        <ul className="models-used-list">
          {usage.map((entry) => (
            <li className="models-used-item" key={entry.model}>
              <code>{entry.model}</code>
              <span>{entry.turns ? `${entry.turns.toLocaleString()} turns` : "session metadata"}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="models-used-empty">Model not recorded</p>
      )}
      {unattributedTurns > 0 && (
        <p className="models-used-note">
          {unattributedTurns.toLocaleString()} {unattributedTurns === 1 ? "turn did" : "turns did"} not record a model.
        </p>
      )}
    </div>
  );
}

/**
 * What to call a session in the catalog.
 *
 * The project alone was the label, and it is not an identity: a week of work
 * in one repository produced a column of rows reading `contexttrace` that
 * differed only by an opaque id. The name the log offers leads when there is
 * one, and the project moves down to the line that says *where* — which is a
 * different question from *what*.
 */
function sessionName(session: SessionSummary): string {
  return session.title?.text ?? projectName(session.project);
}

function SessionListItem({
  session,
  selected,
  onSelect,
  onResume,
}: {
  session: SessionSummary;
  selected: boolean;
  onSelect: () => void;
  onResume: () => void;
}) {
  // Narrowed through the value itself rather than a boolean alias, so the
  // union tells the compiler `parent` is a string in this branch.
  const role = session.threadRole;
  const name = sessionName(session);
  const size = formatBytes(session.sizeBytes);
  return (
    <div className="session-list-entry">
    <button
      className={`session-row ${selected ? "selected" : ""}`}
      onClick={onSelect}
      aria-current={selected ? "true" : undefined}
      aria-label={`${agentLabel(session.agent)} session: ${name}, ${projectName(session.project)}, ${shortId(session.id)}${
        role.kind === "subagent" ? `, subagent of ${shortId(role.parent)}` : ""
      }, session log size ${size}`}
    >
      <AgentMark agent={session.agent} />
      <span className="session-copy">
        <span className="session-title" title={session.title?.text ?? undefined}>
          {name}
          {/* A first prompt describes a session only as well as an opening
              request does, and an agent's own title is a summary of the whole
              thing. The mark is what keeps the reader from reading the weaker
              one as the stronger. */}
          {session.title?.source === "firstPrompt" && (
            <i className="title-source" title="Named after this session's first prompt">
              ›
            </i>
          )}
        </span>
        <span
          className="session-meta"
          title={`${session.project ?? "Unrecorded project"}${session.gitBranch ? ` · branch ${session.gitBranch}` : ""} · ${shortId(session.id)} · ${size}${role.kind === "subagent" ? ` · subagent of ${shortId(role.parent)}` : ""}`}
        >
          {projectName(session.project)}
        </span>
      </span>
      <span className="session-activity">
        <span>{formatActivity(session.lastActivity)}</span>
        <span title="Session log size">{size}</span>
      </span>
    </button>
    <button type="button" className="session-resume" onClick={onResume} aria-haspopup="dialog"
      aria-label={`${role.kind === 'subagent' ? 'Resume parent of' : 'Resume'} ${agentLabel(session.agent)} conversation: ${name}`}
      title={role.kind === 'subagent' ? 'Resume the parent session in a terminal' : 'Resume this session in a terminal'}>
      {role.kind === 'subagent' ? 'Resume parent' : 'Resume'}
    </button>
    </div>
  );
}

function ResumeDialog({ session, onClose }: { session: SessionSummary; onClose: () => void }) {
  const ref = useRef<HTMLElement | null>(null);
  const [directory, setDirectory] = useState<string | undefined>(undefined);
  const [plan, setPlan] = useState<ResumePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useModalFocusTrap(true, ref, () => { if (!busy) onClose(); });
  useEffect(() => {
    let active = true;
    setPlan(null); setError(null); setStatus(null);
    const timer = window.setTimeout(() => {
      api.prepareResume(session.agent, session.id, directory)
        .then((value) => { if (active) setPlan(value); })
        .catch((cause) => { if (active) setError(errorMessage(cause)); });
    }, directory === undefined ? 0 : 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [session.agent, session.id, directory, retry]);

  async function launch() {
    if (!plan?.canLaunch || busy) return;
    setBusy(true); setError(null); setStatus(null);
    try {
      await api.resumeSession(session.agent, session.id, directory);
      setStatus('Terminal opened. Check the agent CLI for session restoration or errors.');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  return <div className="resume-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section ref={ref} className="resume-dialog" role="dialog" aria-modal="true" aria-labelledby="resume-title" tabIndex={-1}>
      <h2 id="resume-title">Resume {agentLabel(session.agent)} session</h2>
      <p className="resume-session-name">{sessionName(session)}</p>
      {plan?.isParent && <p>This is a subagent transcript. Resume will open its parent session: <code>{plan.id}</code>.</p>}
      <p>Continue the saved conversation, including any compaction state saved by the agent. To summarize its context, use <code>/compact</code> inside the resumed session.</p>
      <label>Working folder
        <input data-modal-initial-focus value={directory ?? plan?.directory ?? session.project ?? ''}
          disabled={busy} placeholder="Enter an existing absolute folder path"
          onChange={(event) => { setPlan(null); setDirectory(event.target.value); }} />
      </label>
      {plan?.project && <p className="resume-recorded-folder">Recorded folder: {plan.project}</p>}
      {plan ? <>
        <label>PowerShell command<textarea readOnly value={plan.command} rows={3} /></label>
        {plan.reason && <p role="status">{plan.reason}</p>}
        <p>The terminal runs with your agent's configured permissions and may connect to its service. No prompt is sent automatically.</p>
      </> : !error && <Spinner label="Preparing native resume…" />}
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      <div className="resume-actions">
        <button type="button" onClick={onClose} disabled={busy}>Close</button>
        <button type="button" disabled={busy} onClick={() => setRetry((value) => value + 1)}>Retry checks</button>
        <button type="button" disabled={!plan || busy} onClick={async () => {
          try { await navigator.clipboard.writeText(plan!.command); setStatus('Resume command copied.'); }
          catch (cause) { setError(`Could not copy the command: ${errorMessage(cause)}`); }
        }}>Copy command</button>
        <button type="button" disabled={!plan?.canLaunch || busy} onClick={() => void launch()}>{busy ? 'Opening…' : 'Open terminal'}</button>
      </div>
    </section>
  </div>;
}

function MemorySearchResults({
  hits,
  loading,
  error,
  onSelect,
}: {
  hits: MemoryHit[];
  loading: boolean;
  error: string | null;
  onSelect: (hit: MemoryHit) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  if (!loading && !hits.length && !error) return null;
  return (
    <div className="memory-results" aria-live="polite">
      <div className="memory-results-heading"><span>Content matches</span><span>{loading ? "…" : hits.length >= 50 ? "50 (cap)" : hits.length}</span></div>
      <p className="memory-results-note">Search spans projects and subagents. The agent filter applies; project and subagent filters affect the session list only.</p>
      {loading ? <Spinner label="Searching local session content…" /> : hits.slice(0, showAll ? 50 : 6).map((hit, index) => (
        <button type="button" className="memory-hit" key={`${hit.agent}:${hit.sessionId}:${hit.line}:${index}`} onClick={() => onSelect(hit)}>
          <strong>{hit.project ?? hit.sessionId.slice(0, 8)}</strong>
          <small>{hit.agent} · {hit.turn ? `turn ${hit.turn} · ` : ""}line {hit.line}</small>
          <code>{hit.preview}</code>
          </button>
        ))}
      {error && <p className="memory-results-error" role="alert">Search failed: {error}</p>}
      {!loading && hits.length >= 50 && <p className="memory-results-more">Search stops at 50 matches; this is a capped count, not the total number of matches.</p>}
      {!loading && hits.length > 6 && !showAll && <button type="button" className="memory-results-more-button" onClick={() => setShowAll(true)}>Show remaining {hits.length - 6} fetched hits</button>}
      {!loading && showAll && hits.length > 6 && <button type="button" className="memory-results-more-button" onClick={() => setShowAll(false)}>Show fewer</button>}
    </div>
  );
}

function signed(value: number): string {
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toLocaleString()}`;
}

/**
 * What the instruments alone permit, said before any delta is read.
 *
 * Each arm states a different thing, because `Comparability` does: an exact
 * subtraction, one bounded by a stated skew, or one that cannot be performed.
 * The third case deliberately does not fall back to showing token deltas
 * anyway — counts still mean something when scales do not, so those are what
 * it points the reader at.
 *
 * `identical` claims one *instrument*, never one session: two different
 * Codex sessions both report through the same named tokenizer with nothing
 * fitted per session, so a genuine cross-session pair can land here too. The
 * side labels beside each turn, not this note, are what say whether the two
 * turns came from the same session.
 */
function ComparabilityNote({ comparability }: { comparability: Comparability }) {
  if (comparability.kind === "identical") {
    return (
      <p className="diff-instrument">
        <strong>{comparability.estimator}</strong> sized both turns — one instrument, so
        every delta below is content.
      </p>
    );
  }
  if (comparability.kind === "skewed") {
    return (
      <p className="diff-instrument diff-instrument-warn">
        <strong>{comparability.left}</strong> vs <strong>{comparability.right}</strong> —{" "}
        {(comparability.skew * 100).toFixed(1)}% apart. The two sides are reported on
        differently graduated scales; each row states how much of its delta that alone
        could explain.
      </p>
    );
  }
  return (
    <p className="diff-instrument diff-instrument-refusal">
      <strong>{comparability.left}</strong> vs <strong>{comparability.right}</strong>. No
      token delta is reported: {comparability.reason}. The item and call counts are
      unaffected, and they are the comparison.
    </p>
  );
}

/** A turn side, labelled with which session it belongs to -- never just a
 *  turn number, now that the two sides may be different sessions. */
function sideLabel(side: { agent: Agent; id: string; turn: number }): string {
  return `${agentLabel(side.agent)} ${shortId(side.id)} turn ${side.turn}`;
}

/**
 * The right-hand session picker for the turn comparison.
 *
 * Encodes each option as `JSON.stringify({agent,id})` rather than a
 * delimited string: session ids are opaque and some observed on real
 * machines carry punctuation, so building a compound key by concatenation
 * risks two different sessions parsing back to the same pair.
 */
function CrossSessionPicker({
  sessions,
  leftTarget,
  crossSession,
  crossTurnInput,
  onSetCrossSession,
  onSetCrossTurnInput,
}: {
  sessions: SessionSummary[];
  leftTarget: TurnTarget;
  crossSession: { agent: Agent; id: string } | null;
  crossTurnInput: string;
  onSetCrossSession: (target: { agent: Agent; id: string } | null) => void;
  onSetCrossTurnInput: (value: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [catalog, setCatalog] = useState<SessionSummary[]>(sessions);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      api.searchSessions(undefined, search.trim(), 0, 100, false, { kind: "any" }, true)
        .then((page) => {
          if (!cancelled) setCatalog(page.sessions);
        })
        .catch((error: unknown) => {
          if (!cancelled) setSearchError(errorMessage(error));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [search]);
  const allOtherSessions = catalog.filter(
    (session) => !(session.agent === leftTarget.agent && session.id === leftTarget.id),
  );
  const selectedEndpointIsOutsideSearch = crossSession != null && !catalog.some(
    (session) => session.agent === crossSession.agent && session.id === crossSession.id,
  );
  return (
    <div className="diff-cross-session">
      <label className="compare-session-search">
        <span>Search all sessions</span>
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Project, title, or ID" />
      </label>
      {searchError && <p className="inline-error" role="status">Could not search all sessions: {searchError}</p>}
      <label>
        <span>Compare this turn with</span>
        <select
          value={crossSession ? JSON.stringify(crossSession) : ""}
          onChange={(event) => {
            if (!event.target.value) {
              onSetCrossSession(null);
              return;
            }
            onSetCrossSession(JSON.parse(event.target.value));
          }}
        >
          <option value="">Another turn in this session</option>
          {selectedEndpointIsOutsideSearch && crossSession && (
            <option value={JSON.stringify(crossSession)}>
              Current comparison · {agentLabel(crossSession.agent)} · {shortId(crossSession.id)}
            </option>
          )}
          {allOtherSessions.map((session) => (
            <option
              key={`${session.agent}:${session.id}`}
              value={JSON.stringify({ agent: session.agent, id: session.id })}
            >
              {agentLabel(session.agent)} · {sessionName(session)} · {shortId(session.id)}
            </option>
          ))}
          {!searching && !allOtherSessions.length && <option value="" disabled>No sessions match this search</option>}
        </select>
      </label>
      <small className="compare-session-scope">This picker searches all sessions independently of the sidebar filters.</small>
      {crossSession && (
        <label>
          <span>Turn to compare</span>
          <input
            type="number"
            min={1}
            value={crossTurnInput}
            onChange={(event) => onSetCrossTurnInput(event.target.value)}
            aria-label={`Turn to compare against in ${agentLabel(crossSession.agent)} ${shortId(crossSession.id)}`}
          />
        </label>
      )}
    </div>
  );
}

function TurnComparison({
  diff,
  loading,
  currentTurn,
  onPinTurn,
  leftTarget,
  rightTarget,
  sessions,
  crossSession,
  crossTurnInput,
  onSetCrossSession,
  onSetCrossTurnInput,
}: {
  diff: TurnDiff | null;
  loading: boolean;
  currentTurn: number | null;
  onPinTurn: (turn: number) => void;
  leftTarget: TurnTarget | null;
  rightTarget: TurnTarget | null;
  sessions: SessionSummary[];
  crossSession: { agent: Agent; id: string } | null;
  crossTurnInput: string;
  onSetCrossSession: (target: { agent: Agent; id: string } | null) => void;
  onSetCrossTurnInput: (value: string) => void;
}) {
  if (leftTarget == null) {
    return (
      <section className="panel diff-panel" aria-labelledby="diff-heading">
        <div className="panel-heading">
          <div><span className="eyebrow">Compare</span><h2 id="diff-heading">Choose a baseline</h2></div>
        </div>
        <p className="diff-empty">Compare starts with an explicit turn in this session. Then choose another turn here or search for a second session.</p>
        {currentTurn != null ? (
          <button type="button" className="primary-action" onClick={() => onPinTurn(currentTurn)}>
            Use selected turn {currentTurn} as baseline
          </button>
        ) : (
          <p className="empty-inline">No measured turn is available to compare yet.</p>
        )}
      </section>
    );
  }

  const picker = (
    <CrossSessionPicker
      sessions={sessions}
      leftTarget={leftTarget}
      crossSession={crossSession}
      crossTurnInput={crossTurnInput}
      onSetCrossSession={onSetCrossSession}
      onSetCrossTurnInput={onSetCrossTurnInput}
    />
  );

  const noComparisonPicked = rightTarget == null || sameTarget(leftTarget, rightTarget);
  if (noComparisonPicked) {
    return (
      <section className="panel diff-panel" aria-labelledby="diff-heading">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Turn comparison</span>
          <h2 id="diff-heading">Baseline pinned at {sideLabel(leftTarget)}</h2>
          </div>
        </div>
        {picker}
        <p className="diff-empty">
          {crossSession
            ? "Enter a turn number to compare against in the selected session."
            : "Pin a baseline, then choose another turn on the timeline or compare with a different session above."}
        </p>
      </section>
    );
  }
  if (loading && !diff) {
    return (
      <section className="panel diff-panel" aria-labelledby="diff-heading">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Turn comparison</span>
            <h2 id="diff-heading">Comparing turns…</h2>
          </div>
        </div>
        {picker}
        <Spinner label="Comparing turns…" />
      </section>
    );
  }
  if (!diff) return null;

  const tokensComparable = diff.comparability.kind !== "incomparable";
  return (
    <section className="panel diff-panel" aria-labelledby="diff-heading">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Turn comparison</span>
          <h2 id="diff-heading">
            {sideLabel(diff.left)} → {sideLabel(diff.right)}
          </h2>
        </div>
        {diff.totalsAreObserved && (
          <span className="panel-total">
            {signed(diff.promptDelta)} tokens reported
          </span>
        )}
      </div>

      {picker}

      <ComparabilityNote comparability={diff.comparability} />

      <div className="doctor-section">
        <div className="doctor-section-title">
          <strong>Categories</strong>
          <span>largest change first</span>
        </div>
        {diff.categories.length === 0 ? (
          <p className="diff-empty">No category appears on either side.</p>
        ) : (
          diff.categories.map((row) => (
            <div className="doctor-row" key={row.category}>
              <div className="doctor-row-copy">
                <span className="doctor-row-label">{row.category}</span>
                <small>
                  {row.left.toLocaleString()} → {row.right.toLocaleString()} ·{" "}
                  {signed(row.itemDelta)} items
                  {row.instrumentBound != null && row.instrumentBound > 0 && (
                    <> · ±{row.instrumentBound.toLocaleString()} from instruments alone</>
                  )}
                </small>
              </div>
              <span
                className={
                  tokensComparable && row.meaningful
                    ? "doctor-row-value"
                    : "doctor-row-value muted"
                }
                title={
                  tokensComparable
                    ? row.meaningful
                      ? "Larger than the instruments could explain"
                      : "Within what the instruments alone could produce"
                    : "No scale relates the two sides, so this delta is not reported"
                }
              >
                {tokensComparable ? signed(row.delta) : "—"}
              </span>
            </div>
          ))
        )}
      </div>

      {diff.tools.length > 0 && (
        <div className="doctor-section">
          <div className="doctor-section-title">
            <strong>Tools</strong>
            <span>calls are counts, so no instrument distorts them</span>
          </div>
          {diff.tools.map((row) => (
            <div className="doctor-row" key={row.tool}>
              <div className="doctor-row-copy">
                <span className="doctor-row-label">{row.tool}</span>
                <small>
                  {row.leftCalls} → {row.rightCalls} calls · {signed(row.callDelta)}
                </small>
              </div>
              <span
                className={
                  tokensComparable && row.meaningful
                    ? "doctor-row-value"
                    : "doctor-row-value muted"
                }
              >
                {tokensComparable ? signed(row.tokenDelta) : "—"}
              </span>
            </div>
          ))}
        </div>
      )}

      <p className="compaction-note">
        {diff.totalsAreObserved
          ? "The headline change is read from both turns' own usage records, so it carries no instrument caveat. Category and tool rows are reconstructed and do."
          : "At least one side's total was not reported by the agent, so the headline change is withheld; the rows below are reconstructed."}
      </p>
    </section>
  );
}

function agentLabel(agent: Agent) {
  return agent === "codex" ? "Codex" : "Claude Code";
}

function GrowthChart({
  points,
  selectedTurn,
  onTurn,
  selectedCompactionLineNo,
  onCompaction,
}: {
  points: GrowthPoint[];
  selectedTurn: number | null;
  onTurn: (turn: number) => void;
  selectedCompactionLineNo: number | null;
  onCompaction: (lineNo: number) => void;
}) {
  const measured = points.filter(
    (point): point is GrowthPoint & { promptTokens: number } =>
      point.promptTokens != null,
  );
  if (measured.length < 2) {
    return <p className="chart-empty">Not enough measured turns to chart.</p>;
  }

  const width = 900;
  const height = 180;
  const padX = 8;
  const padY = 14;
  const max = Math.max(...measured.map((point) => point.promptTokens));
  const minTurn = measured[0].turn;
  const maxTurn = measured[measured.length - 1].turn;
  const x = (turn: number) =>
    padX + ((turn - minTurn) / Math.max(1, maxTurn - minTurn)) * (width - padX * 2);
  const y = (tokens: number) =>
    height - padY - (tokens / Math.max(1, max)) * (height - padY * 2);
  const line = measured
    .map((point, index) => `${index ? "L" : "M"} ${x(point.turn)} ${y(point.promptTokens)}`)
    .join(" ");
  const area = `${line} L ${x(maxTurn)} ${height - padY} L ${x(minTurn)} ${height - padY} Z`;

  return (
    <div className="chart-wrap">
      <svg
        className="growth-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Prompt tokens across measured turns"
      >
        <defs>
          <linearGradient id="growth-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#4f8cff" stopOpacity=".34" />
            <stop offset="100%" stopColor="#4f8cff" stopOpacity=".015" />
          </linearGradient>
        </defs>
        <line className="grid-line" x1="0" y1={height * 0.33} x2={width} y2={height * 0.33} />
        <line className="grid-line" x1="0" y1={height * 0.66} x2={width} y2={height * 0.66} />
        <path d={area} fill="url(#growth-fill)" />
        <path d={line} className="growth-line" />
        {points
          .filter((point): point is GrowthPoint & { compaction: NonNullable<GrowthPoint["compaction"]> } =>
            point.compaction != null,
          )
          .map((point) => {
            const compaction = point.compaction;
            const isOpen = compaction.lineNo === selectedCompactionLineNo;
            const reclaimedLabel =
              compaction.reclaimed != null
                ? `, reclaiming ${compaction.reclaimed.toLocaleString()} tokens`
                : "";
            return (
              <g key={`compaction-${point.turn}-${compaction.lineNo}`}>
                <line
                  className={isOpen ? "compaction-line selected" : "compaction-line"}
                  x1={x(point.turn)}
                  x2={x(point.turn)}
                  y1={10}
                  y2={height - 10}
                />
                <line
                  className={isOpen ? "compaction-hit selected" : "compaction-hit"}
                  x1={x(point.turn)}
                  x2={x(point.turn)}
                  y1={10}
                  y2={height - 10}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isOpen}
                  aria-label={`Inspect compaction at turn ${point.turn}${reclaimedLabel}`}
                  onClick={() => onCompaction(compaction.lineNo)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onCompaction(compaction.lineNo);
                    }
                  }}
                />
              </g>
            );
          })}
        {measured.map((point) => (
          <circle
            key={point.turn}
            className={point.turn === selectedTurn ? "chart-point selected" : "chart-point"}
            cx={x(point.turn)}
            cy={y(point.promptTokens)}
            r={point.turn === selectedTurn ? 5 : 2.5}
            onClick={() => onTurn(point.turn)}
            role="button"
            tabIndex={0}
            aria-pressed={point.turn === selectedTurn}
            aria-label={`Inspect turn ${point.turn}: ${point.promptTokens.toLocaleString()} prompt tokens`}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onTurn(point.turn);
              }
            }}
          />
        ))}
      </svg>
      <div className="chart-axis">
        <span>Turn {minTurn}</span>
        <span>{formatTokens(max)} peak</span>
        <span>Turn {maxTurn}</span>
      </div>
    </div>
  );
}

/**
 * The unlogged remainder across a session's turns.
 *
 * Turns whose remainder is unknown break the line rather than dropping to the
 * axis. A zero there would read as "nothing hidden at this turn", which is the
 * opposite of what an over-count means, so the gap is drawn as a gap and
 * marked.
 */
function ResidualChart({
  points,
  steps,
}: {
  points: ResidualPoint[];
  steps: ResidualStep[];
}) {
  const known = points.filter(
    (point): point is ResidualPoint & { unlogged: number } => point.unlogged != null,
  );
  if (known.length < 2 || points.length < 2) {
    return (
      <p className="chart-empty">
        Fewer than two turns have a readable remainder — too few to chart.
      </p>
    );
  }

  const width = 900;
  const height = 180;
  const padX = 8;
  const padY = 14;
  const max = Math.max(...known.map((point) => point.unlogged));
  const minTurn = points[0].turn;
  const maxTurn = points[points.length - 1].turn;
  const x = (turn: number) =>
    padX + ((turn - minTurn) / Math.max(1, maxTurn - minTurn)) * (width - padX * 2);
  const y = (tokens: number) =>
    height - padY - (tokens / Math.max(1, max)) * (height - padY * 2);

  // One path per unbroken run of measured turns. Joining across a gap would
  // draw a line through a turn that reported no remainder at all.
  const segments: string[] = [];
  let run: string[] = [];
  for (const point of points) {
    if (point.unlogged == null) {
      if (run.length > 1) segments.push(run.join(" "));
      run = [];
      continue;
    }
    run.push(`${run.length ? "L" : "M"} ${x(point.turn)} ${y(point.unlogged)}`);
  }
  if (run.length > 1) segments.push(run.join(" "));

  return (
    <div className="chart-wrap">
      <svg
        className="growth-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Unlogged context per turn"
      >
        <line className="grid-line" x1="0" y1={height * 0.33} x2={width} y2={height * 0.33} />
        <line className="grid-line" x1="0" y1={height * 0.66} x2={width} y2={height * 0.66} />
        {steps.map((step) => (
          <line
            key={`step-${step.turn}`}
            className={step.nearCompaction ? "residual-step explained" : "residual-step"}
            x1={x(step.turn)}
            x2={x(step.turn)}
            y1={10}
            y2={height - 10}
          />
        ))}
        {points
          .filter((point) => point.unlogged == null)
          .map((point) => (
            <line
              key={`gap-${point.turn}`}
              className="residual-gap"
              x1={x(point.turn)}
              x2={x(point.turn)}
              y1={10}
              y2={height - 10}
            />
          ))}
        {segments.map((segment) => (
          <path key={segment.slice(0, 24)} d={segment} className="residual-line" />
        ))}
        {known.map((point) => (
          <circle
            key={point.turn}
            className="chart-point"
            cx={x(point.turn)}
            cy={y(point.unlogged)}
            r={2.5}
          >
            <title>
              {`Turn ${point.turn}: ${point.unlogged.toLocaleString()} unlogged of ${point.promptTokens.toLocaleString()} prompt tokens`}
            </title>
          </circle>
        ))}
      </svg>
      <div className="chart-axis">
        <span>Turn {minTurn}</span>
        <span>{formatTokens(max)} peak remainder</span>
        <span>Turn {maxTurn}</span>
      </div>
    </div>
  );
}

/**
 * What a step means, said only where the log does not already say it.
 *
 * A compaction rewrites the whole prompt, so a step beside one has a cause
 * already recorded. Narrating it as an unrecorded harness change would invent a
 * second explanation for an event the session accounts for — which is why this
 * mirrors the terminal view's gating rather than captioning every step.
 */
function ResidualSteps({ steps }: { steps: ResidualStep[] }) {
  if (steps.length === 0) {
    return (
      <p className="doctor-clean-state">
        No sustained change in the unlogged remainder. Nothing suggests the harness altered
        this session's hidden context while it ran.
      </p>
    );
  }
  const anyUnexplained = steps.some((step) => !step.nearCompaction);

  return (
    <div className="doctor-section">
      <div className="doctor-section-title">
        <strong>Sustained changes</strong>
        <span>Median of the five turns either side, so drift does not qualify</span>
      </div>
      {steps.map((step) => (
        <div className="doctor-row" key={`step-row-${step.turn}`}>
          <div className="doctor-row-copy">
            <strong>Turn {step.turn}</strong>
            <span>
              {formatTokens(step.from)} → {formatTokens(step.to)}
            </span>
            <small>
              {step.nearCompaction
                ? "A compaction occurred here, which explains it."
                : "Nothing in the log records a change here."}
            </small>
          </div>
          <div className="doctor-row-number">
            <strong className={step.growth > 0 ? "residual-rise" : "residual-fall"}>
              {signed(step.growth)}
            </strong>
            <span>tokens</span>
          </div>
        </div>
      ))}
      {anyUnexplained && (
        <p className="doctor-more">
          A rise means the prompt gained content the log does not record — a tool registered, an
          MCP server connected, a skill loaded. A fall means reconstruction began accounting for
          more of the prompt than before, which is either hidden content going away or
          over-counting. This view cannot tell those two apart. Read a step as evidence that
          something changed, not as its size.
        </p>
      )}
    </div>
  );
}

/**
 * The context an agent never wrote down, across a whole session.
 *
 * User-triggered like the doctor scan, and for the same reason: producing the
 * series reconstructs every turn, which is not a cost to pay on every click
 * through the session list.
 */
function UnloggedContext({
  report,
  loading,
  onRun,
}: {
  report: ResidualReport | null;
  loading: boolean;
  onRun: () => void;
}) {
  return (
    <section className="panel doctor-panel" aria-labelledby="residual-heading" aria-busy={loading}>
      <div className="panel-heading doctor-heading">
        <div>
          <span className="eyebrow">Unlogged context</span>
          <h2 id="residual-heading">What is missing from the log</h2>
        </div>
        <button className="doctor-run" onClick={onRun} disabled={loading}>
          {loading ? "Measuring locally…" : report ? "Measure again" : "Measure this session"}
        </button>
      </div>

      {!report && !loading && (
        <p className="doctor-intro">
          A prompt is larger than everything the log records. The difference is the system
          prompt and tool schemas the agent never wrote down, recovered by fitting this
          session's own characters-per-token ratio to its usage figures. Reconstructing every
          turn takes a moment, so it runs once when this tab opens and is
          repeated only when you ask.
        </p>
      )}
      {loading && <Spinner label="Reconstructing every turn to fit this session's ratio…" />}

      {report?.kind === "agentNotFitted" && !loading && (
        <p className="doctor-warning">
          No ratio is fitted for {agentLabel(report.agent)}, and this measurement is built on
          one. {agentLabel(report.agent)} records its own system prompt and has a public
          tokenizer, so its remaining gap is not a ratio to fit — there is no remainder here to
          recover, rather than one that could not be read.
        </p>
      )}

      {report?.kind === "insufficientGrowth" && !loading && (
        <p className="doctor-warning">
          The ratio is measured from turn-to-turn growth, and this session did not grow enough
          to measure one — {report.turnsWithUsage} turn(s) reported prompt usage. Nothing is
          estimated in its place, because a guessed ratio would return noise rather than a
          remainder.
        </p>
      )}

      {report?.kind === "overCounted" && !loading && (
        <>
          <p className="doctor-warning">
            A ratio fitted at {report.charsPerToken.toFixed(2)} characters per token across{" "}
            {report.pairsUsed} turn pairs, but all {report.turnsMeasured} turns reconstruct to
            more content than their prompts held. Every remainder comes out negative, so no
            chart is drawn.
          </p>
          <p className="doctor-more">
            This happens on roughly one Claude Code session in seven and its cause is not
            established. The measurement is refused rather than clamped to zero, which would
            claim a complete inventory of the context.
          </p>
        </>
      )}

      {report?.kind === "fitted" && !loading && (
        <>
          <div className="doctor-summary" aria-live="polite">
            <div>
              <span>Characters per token</span>
              <strong>{report.charsPerToken.toFixed(2)}</strong>
              <small>
                {report.pairsUsed} turn pairs · spread {report.dispersion.toFixed(2)}×
              </small>
            </div>
            <div>
              <span>Typical hidden constant</span>
              <strong>
                {report.unloggedOverhead == null
                  ? "not measurable"
                  : formatTokens(report.unloggedOverhead)}
              </strong>
              <small>{report.remainderConfidence} · prompts {report.promptConfidence}</small>
            </div>
            <div className={report.overCountedTurns ? "doctor-alert" : "doctor-clean"}>
              <span>Turns over-counted</span>
              <strong>
                {report.overCountedTurns} of {report.turnsMeasured}
              </strong>
              <small>
                {report.overCountedTurns
                  ? "remainder unknown, drawn as a gap"
                  : "every turn had a readable remainder"}
              </small>
            </div>
          </div>

          <div className="legend residual-legend">
            <span><i className="legend-residual" /> unlogged remainder</span>
            <span><i className="legend-step" /> sustained change</span>
            <span><i className="legend-step legend-step-explained" /> explained by a compaction</span>
            {report.overCountedTurns > 0 && (
              <span><i className="legend-gap" /> over-counted turn</span>
            )}
          </div>

          <ResidualChart points={report.points} steps={report.steps} />

          <p className="doctor-more">
            This line drifts: one fitted ratio cannot describe a session that starts as prose
            and ends dominated by tool output, and whatever the ratio gets wrong lands here.
            Read the trend, not the turn-to-turn wiggle — only changes of at least{" "}
            {formatTokens(report.stepThreshold)} tokens that hold are marked.
          </p>

          <ResidualSteps steps={report.steps} />
        </>
      )}
    </section>
  );
}

/** How many items a category lists before it stops and says how many are left. */
const COMPOSITION_ITEM_PREVIEW_LIMIT = 8;

/**
 * The items behind one category row.
 *
 * `unattributed` is the row this cannot enumerate, and says so rather than
 * rendering an empty list: the remainder is measured as a share of the
 * reported total precisely because it is *not* attributable to logged items,
 * so "no items found" would state the opposite of what the row measures.
 */
/** Opens the Config destination at a folder, optionally on one file there. */
type OpenConfig = (folder: string | null, focusPath?: string | null) => void;
const OpenConfigContext = createContext<OpenConfig | null>(null);

/** Instruction and project-config items are files the Config view can open. */
function isConfigSource(source: string): boolean {
  return source.startsWith("instruction file") || source.startsWith("project config");
}

function CompositionFile({ item, session, turn }: { item: ContextItemSummary; session: SessionSummary; turn: number }) {
  const openConfig = useContext(OpenConfigContext);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const target = item.fileTarget;
  if (!target) return <strong className="composition-item-label" title={item.label}>{item.label}</strong>;
  const available = target.status === "file" || target.status === "directory";
  const act = async (action: "open" | "reveal") => {
    setError(null); setBusy(true);
    try { await api.openContextFile(session.agent, session.id, turn, item.id, action); }
    catch (problem) { setError(errorMessage(problem)); }
    finally { setBusy(false); }
  };
  return <div className="composition-file">
    {target.canOpen ? <button type="button" className="composition-item-label file-link" title={target.resolvedPath ?? target.path}
      disabled={busy} onClick={() => void act("open")}>{item.label}</button>
      : <strong className="composition-item-label" title={target.path}>{item.label}</strong>}
    <div className="composition-file-actions">
      {available && <button type="button" disabled={busy} onClick={() => void act("reveal")}>Show in folder</button>}
      {openConfig && isConfigSource(item.source) && target.status === "file" && target.resolvedPath && (
        <button type="button" onClick={() => openConfig(session.project ?? null, target.resolvedPath)}>Open in Config</button>
      )}
      <button type="button" onClick={() => {
        setError(null);
        Promise.resolve().then(() => {
          if (!navigator.clipboard) throw new Error("Clipboard is unavailable. Copy the path from the tooltip.");
          return navigator.clipboard.writeText(target.resolvedPath ?? target.path);
        }).catch((problem) => setError(errorMessage(problem)));
      }}>Copy path</button>
      {!available && <span>{target.status === "missing" ? "File no longer available" : target.status === "unresolved" ? "Path unavailable locally" : "File could not be accessed"}</span>}
    </div>
    {error && <p className="composition-file-error" role="alert">{error}</p>}
  </div>;
}

function CompositionItems({
  category,
  items,
  session,
  turn,
}: {
  category: CategorySummary;
  items: ContextItemSummary[];
  session: SessionSummary;
  turn: number;
}) {
  const shown = items.slice(0, COMPOSITION_ITEM_PREVIEW_LIMIT);
  const remaining = items.length - shown.length;
  return (
    <div className="composition-items" id={`composition-items-${category.category}`}>
      {shown.length ? (
        <>
          {shown.map((item) => (
            <div className="composition-item" key={item.id}>
              <CompositionFile item={item} session={session} turn={turn} />
              <span className="composition-item-number">
                {formatTokens(item.tokens)} · {formatPercent(item.share)}
              </span>
              <span className="composition-item-meta">
                {item.source} · {item.confidence}
                {item.firstSeenTurn != null && ` · first seen turn ${item.firstSeenTurn}`}
              </span>
              {item.preview && <p className="composition-item-preview">{item.preview}</p>}
            </div>
          ))}
          {remaining > 0 && (
            <p className="composition-items-more">
              … {remaining} smaller {remaining === 1 ? "item" : "items"} not shown
            </p>
          )}
        </>
      ) : (
        <p className="composition-items-more">
          This row is the remainder of the reported total, not a logged item, so there is nothing
          to list.
        </p>
      )}
    </div>
  );
}

function ContextComposition({ context, session }: { context: ContextDetail; session: SessionSummary }) {
  const categories = Array.isArray(context.categories) ? context.categories : [];
  const items = Array.isArray(context.items) ? context.items : [];
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <section className="panel composition-panel" aria-labelledby="composition-heading">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Composition</span>
          <h2 id="composition-heading" tabIndex={-1}>What filled the context window</h2>
        </div>
        <span className="panel-total">{context.totalTokens.toLocaleString()} tokens</span>
      </div>
      <div className="composition-list">
        {categories.length ? (
          categories.map((category) => {
            const open = expanded === category.category;
            return (
              <div className="composition-entry" key={category.category}>
                <button
                  type="button"
                  className={open ? "composition-row expandable expanded" : "composition-row expandable"}
                  aria-expanded={open}
                  aria-controls={`composition-items-${category.category}`}
                  title={`Show the items behind ${category.label}`}
                  onClick={() => setExpanded((current) => (current === category.category ? null : category.category))}
                >
                  <div className="composition-label">
                    <span>{category.label}</span>
                    <small>
                      {category.itemCount} {category.itemCount === 1 ? "item" : "items"} ·{" "}
                      {category.confidence}
                    </small>
                  </div>
                  <div className="composition-bar-track">
                    <span
                      className={`composition-bar category-${category.category}`}
                      style={{ width: `${Math.max(category.share * 100, 0.8)}%` }}
                    />
                  </div>
                  <div className="composition-value">
                    <strong>{formatTokens(category.tokens)}</strong>
                    <span>{formatPercent(category.share)}</span>
                  </div>
                  <span className="composition-caret" aria-hidden="true" />
                </button>
                {open && (
                  <CompositionItems
                    category={category}
                    session={session}
                    turn={context.turn}
                    items={items.filter((item) => item.category === category.category)}
                  />
                )}
              </div>
            );
          })
        ) : (
          <p className="empty-inline">No context categories were reported for this turn.</p>
        )}
      </div>
      <p className="callout">
        <span aria-hidden="true">i</span>
        Confidence labels: observed = logged, derived = reconstructed, estimated = modelled.
        {context.calibrationScale != null && (
          <> Estimated items calibrated {context.calibrationScale.toFixed(2)}× to the reported total.</>
        )}
      </p>
      {context.residualIsMeaningful ? (
        context.residualTokens > 0 ? (
          <p className="callout">
            <span aria-hidden="true">?</span>
            {context.residualTokens.toLocaleString()} tokens are present in the reported total but
            not attributable from the session log—usually hidden system instructions, tool
            schemas, or request framing.
          </p>
        ) : (
          <p className="callout">
            <span aria-hidden="true">✓</span>
            Unattributed remainder: 0 tokens for this reconstruction.
          </p>
        )
      ) : (
        <p className="callout">
          <span aria-hidden="true">?</span>
          Unattributed remainder: not measurable. Rows are proportions of the reported total, not
          a complete inventory.
        </p>
      )}
    </section>
  );
}

function DiagnosticsRail({
  context,
  doctor,
  detail,
  onOpenContext,
}: {
  context: ContextDetail;
  doctor: DoctorReport | null;
  detail: SessionDetail;
  onOpenContext: () => void;
}) {
  const toolOutputs = context.categories.find((category) => category.category === "tool-outputs");
  const largest = context.contributors[0];
  const diagnostics: { tone: "danger" | "warn" | "tip"; title: string; detail: string }[] = [];

  const currentDoctor = doctor?.turn === context.turn ? doctor : null;
  const doctorHasFindings = currentDoctor != null && (
    currentDoctor.secretOccurrences > 0 || currentDoctor.duplicateGroups > 0 || currentDoctor.lowEntropyItems > 0
  );
  const doctorIncomplete = currentDoctor != null && (
    currentDoctor.unreadableRecords > 0 || currentDoctor.unmeasuredItems > 0
  );
  if (currentDoctor?.secretOccurrences) {
    diagnostics.push({
      tone: "danger",
      title: "Credential-shaped content detected",
      detail: `${currentDoctor.secretOccurrences} occurrence(s) found in turn ${context.turn}. Values stay hidden; review this turn before sharing the session.`,
    });
  }
  if (currentDoctor?.duplicateGroups) {
    diagnostics.push({
      tone: "warn",
      title: "Repeated content",
      detail: `${currentDoctor.duplicateGroups} exact duplicate group(s) account for ${formatTokens(currentDoctor.repeatedTokens)} repeated tokens in turn ${context.turn}.`,
    });
  }
  if (toolOutputs && toolOutputs.share >= 0.5) {
    diagnostics.push({
      tone: "warn",
      title: "Large tool output share",
      detail: `${formatPercent(toolOutputs.share)} of selected turn ${context.turn} is tool output. Review the contributor before deciding whether to trim it.`,
    });
  }
  if (currentDoctor?.lowEntropyItems) {
    diagnostics.push({
      tone: "warn",
      title: "Low-information payload",
      detail: `${currentDoctor.lowEntropyItems} block(s) are highly compressible and account for ${formatTokens(currentDoctor.wasteScoreTokens)} of waste score in turn ${context.turn}.`,
    });
  }
  if (largest && largest.share >= 0.25) {
    diagnostics.push({
      tone: "tip",
      title: "One contributor dominates",
      detail: `${largest.label} is ${formatPercent(largest.share)} of turn ${context.turn}. Model a reduction in Context.`,
    });
  }
  if (detail.peakPromptTokens && detail.contextWindow && detail.peakPromptTokens / detail.contextWindow >= 0.8) {
    diagnostics.push({
      tone: "danger",
      title: "Session peak approached the limit",
      detail: `${formatPercent(detail.peakPromptTokens / detail.contextWindow)} at peak${detail.peakTurn ? ` (turn ${detail.peakTurn})` : ""}; this is session-wide, not the selected turn.`,
    });
  }

  return (
    <section className="diagnostics-rail" aria-labelledby="diagnostics-heading">
      <div className="diagnostics-title">
      <span className="eyebrow">Local diagnostics · selected turn {context.turn}</span>
      <strong id="diagnostics-heading">Signals to review</strong>
      </div>
      {doctorIncomplete && <p className="diagnostics-coverage">Scan coverage is incomplete: {currentDoctor!.unreadableRecords} unreadable record(s), {currentDoctor!.unmeasuredItems} unmeasured item(s).</p>}
      <div className="diagnostics-list">
      {diagnostics.length ? diagnostics.slice(0, 4).map((item, index) => (
          <div className={`diagnostic-card ${item.tone}`} key={`${item.title}-${index}`}>
            <span className="diagnostic-icon" aria-hidden="true">{item.tone === "danger" ? "!" : item.tone === "warn" ? "~" : "i"}</span>
            <div><strong>{item.title}</strong><p>{item.detail}</p><button type="button" className="diagnostic-action" onClick={onOpenContext}>Inspect context</button></div>
          </div>
        )) : (
          <div className="diagnostic-card clean">
            <span className="diagnostic-icon" aria-hidden="true">{currentDoctor && !doctorHasFindings && !doctorIncomplete ? "✓" : "·"}</span>
            <div><strong>{!currentDoctor ? "Turn not scanned" : doctorHasFindings ? "Scan findings recorded" : doctorIncomplete ? "Scan incomplete" : "No configured signals found"}</strong><p>{!currentDoctor ? "Run the local scan to check this turn for duplicate, compression, and credential-shaped content." : doctorHasFindings ? "Review the scan categories and coverage note alongside the selected-turn signals." : doctorIncomplete ? "No configured signal was found in the readable measurements; some records could not be checked." : "The completed local scan found no configured signals in the records it checked."}</p></div>
          </div>
        )}
      </div>
    </section>
  );
}

function ReplayControl({
  detail,
  currentTurn,
  enabled,
  playing,
  onPlaying,
  onTurn,
}: {
  detail: SessionDetail;
  currentTurn: number | null;
  enabled: boolean;
  playing: boolean;
  onPlaying: (playing: boolean) => void;
  onTurn: (turn: number) => void;
}) {
  const points = detail.growth.filter((point) => point.promptTokens != null);
  const index = Math.max(0, points.findIndex((point) => point.turn === currentTurn));
  useEffect(() => {
    if (!enabled && playing) onPlaying(false);
    if (!enabled || !playing || points.length < 2) return;
    const timer = window.setInterval(() => {
      const next = index + 1;
      if (next >= points.length) onPlaying(false);
      else onTurn(points[next].turn);
    }, 850);
    return () => window.clearInterval(timer);
  }, [enabled, index, onPlaying, onTurn, playing, points]);

  return (
    <div className="replay-control" role="group" aria-label="Session replay">
      <span className="replay-label"><span className={playing ? "live-pip playing" : "live-pip"} /> Replay</span>
      <button type="button" className="replay-button" onClick={() => onPlaying(!playing)} disabled={!enabled || points.length < 2}>
        {playing ? "Stop replay" : "Play through turns"}
      </button>
      <span className="replay-position">{currentTurn ? `Selected turn ${currentTurn}` : "No selected turn"} · {points.length} measured turns</span>
    </div>
  );
}

function LiveMonitor({
  detail,
  context,
  live,
  onLive,
}: {
  detail: SessionDetail;
  context: ContextDetail | null;
  live: boolean;
  onLive: (live: boolean) => void;
}) {
  const utilisation = context ? context.utilisation : (detail.peakPromptTokens && detail.contextWindow ? detail.peakPromptTokens / detail.contextWindow : null);
  const tone = (utilisation ?? 0) >= .9 ? "critical" : (utilisation ?? 0) >= .75 ? "elevated" : "steady";
  return (
    <section className={`live-monitor ${live ? "following" : ""} ${context || detail.peakPromptTokens ? "measured" : "unmeasured"}`} aria-label="Session context monitor">
      <div className="live-monitor-heading">
        <span className="live-status"><span className="live-pip" /> {live ? "Following latest log" : "Snapshot · not live"}</span>
        <button type="button" onClick={() => onLive(!live)}>{live ? "Stop follow" : "Follow live"}</button>
      </div>
      <div className="live-gauge-wrap">
        <div className="live-gauge" style={{ "--gauge": `${Math.min(100, (utilisation ?? 0) * 100)}%` } as CSSProperties}>
          <span>{formatPercent(utilisation)}</span>
        </div>
        <div><strong>{context ? `Selected turn ${context.turn} · ${context.model ?? "model not recorded"}` : detail.peakTurn ? `Session peak · turn ${detail.peakTurn}` : "No measured turn"}</strong><p>{context ? formatContextUsage(context.totalTokens, context.contextWindow) : formatContextUsage(detail.peakPromptTokens, detail.contextWindow)}</p></div>
      </div>
      <small>{live ? "Refreshes local session evidence every 2.5s · use Ctrl+C in the agent terminal to stop the run." : "This is the selected-turn snapshot or recorded session peak. Follow mode reads the local log as it grows; it never controls the agent. Follow pauses when you leave Overview."}</small>
      <div className={`live-headroom ${tone}`}><span style={{ width: `${Math.min(100, (utilisation ?? 0) * 100)}%` }} /></div>
    </section>
  );
}

function ContextDiffBoard({ ghost }: { ghost: TemporalGhost | null }) {
  if (!ghost) return null;
  if (ghost.status === "unavailable") {
    return <div className="diff-board-empty">{ghost.reason}</div>;
  }
  const groups = [
    { key: "removed", label: "Evicted", tone: "removed", items: ghost.removed },
    { key: "retained", label: "Retained", tone: "retained", items: ghost.retained },
    { key: "gained", label: "Injected", tone: "gained", items: ghost.gained },
  ] as const;
  return (
    <div className="rich-diff" aria-label={`Context diff from turn ${ghost.leftTurn} to turn ${ghost.rightTurn}`}>
      <div className="rich-diff-header"><strong>Turn {ghost.leftTurn}</strong><span>Context identity diff</span><strong>Turn {ghost.rightTurn}</strong></div>
      <div className="rich-diff-columns">
        {groups.map((group) => (
          <div className={`rich-diff-column ${group.tone}`} key={group.key}>
            <div className="rich-diff-column-title"><span className="diff-swatch" /> <strong>{group.label}</strong><span>{group.items.length}</span></div>
            {group.items.length ? group.items.slice(0, 8).map((item) => (
              <div className="rich-diff-item" key={`${group.key}-${item.id}`}>
                <strong title={item.label}>{item.label}</strong><span>{formatTokens(item.leftTokens ?? item.rightTokens ?? 0)}</span><small>{item.category} · {item.source}</small>
              </div>
            )) : <p className="diff-board-empty">No blocks in this group.</p>}
            {group.items.length > 8 && <small className="diff-more">+{group.items.length - 8} more blocks</small>}
          </div>
        ))}
      </div>
      <p className="diff-board-note">Identity is based on stable reconstructed context items, not returned secret values or an invented text diff.</p>
    </div>
  );
}

function TokenDiet({
  context,
  cost,
  excluded,
  onToggle,
  budgetShare,
  onBudgetShare,
}: {
  context: ContextDetail;
  cost: CostReport | null;
  excluded: Set<string>;
  onToggle: (id: string) => void;
  budgetShare: number;
  onBudgetShare: (value: number) => void;
}) {
  const removed = context.contributors.filter((item) => excluded.has(item.id));
  const saved = removed.reduce((sum, item) => sum + item.tokens, 0);
  const remaining = Math.max(0, context.totalTokens - saved);
  const perToken = cost && cost.total > 0 ? cost.total / Math.max(1, context.totalTokens) : 0;
  const savedCost = saved * perToken;
  const toolShare = context.categories.find((category) => category.category === "tool-outputs")?.share ?? 0;
  const thresholdHit = toolShare * 100 >= budgetShare;
  return (
    <section className="panel sandbox-panel" aria-labelledby="sandbox-heading">
      <div className="panel-heading"><div><span className="eyebrow">Context sandbox</span><h2 id="sandbox-heading">Token Diet · what-if analysis</h2></div><span className="sandbox-badge">simulation only</span></div>
      <p className="sandbox-intro">Toggle a contributor to model an ignore rule or output cap. The source log stays read-only.</p>
      <div className="sandbox-metrics"><div><span>Simulated prompt</span><strong>{formatTokens(remaining)}</strong><small>{formatPercent(remaining / Math.max(1, context.totalTokens))} of current</small></div><div><span>Tokens saved</span><strong>{formatTokens(saved)}</strong><small>{cost ? `$${(savedCost / 1_000_000).toFixed(4)} / turn` : "load pricing for cost"}</small></div><div><span>Tool-output budget</span><strong>{formatPercent(toolShare)}</strong><small className={thresholdHit ? "budget-hit" : ""}>{thresholdHit ? "threshold exceeded" : "within budget"}</small></div></div>
      <div className="budget-control"><label htmlFor="tool-budget">Warn when tool outputs exceed <strong>{budgetShare}%</strong></label><input id="tool-budget" type="range" min={10} max={90} step={5} value={budgetShare} onChange={(event) => onBudgetShare(Number(event.target.value))} /></div>
      <div className="diet-list">{context.contributors.slice(0, 8).map((item) => <label className={excluded.has(item.id) ? "diet-row excluded" : "diet-row"} key={item.id}><input type="checkbox" checked={!excluded.has(item.id)} onChange={() => onToggle(item.id)} /><span><strong>{item.label}</strong><small>{item.category} · {formatTokens(item.tokens)}</small></span><span className="diet-bar"><i style={{ width: `${Math.max(2, item.share * 100)}%` }} /></span><em>{formatPercent(item.share)}</em></label>)}</div>
    </section>
  );
}

function SecurityDashboard({ doctor, loading, onScan }: { doctor: DoctorReport | null; loading: boolean; onScan: () => void }) {
  const findings = doctor?.secretOccurrences ?? 0;
  return (
    <section className={`panel security-dashboard ${findings ? "has-findings" : ""}`} id="security" aria-labelledby="security-heading">
      <div className="panel-heading"><div><span className="eyebrow">Security & leaks</span><h2 id="security-heading">Secret Scanner dashboard</h2></div><button className="doctor-run" onClick={onScan} disabled={loading}>{loading ? "Scanning locally…" : doctor ? "Scan again" : "Scan for secrets"}</button></div>
      <div className="security-hero"><div className="security-orb">{findings ? "!" : doctor ? "✓" : "?"}</div><div><strong>{findings ? `${findings} credential-shaped value(s) found` : doctor ? "No recognised credentials found" : "Scan the session before sharing it"}</strong><p>{findings ? "Values are never returned to the UI. Review the locations below and redact before exporting." : "The scan checks local model-visible records for AWS keys, tokens, .env-style values, and other known credential shapes."}</p></div></div>
      {doctor?.secrets.length ? <div className="security-findings">{doctor.secrets.map((finding, index) => <div className="security-finding" key={`${finding.kind}-${finding.line}-${index}`}><span className="security-severity">HIGH</span><div><strong>{finding.kind}</strong><small>turn {finding.turn ?? "?"} · line {finding.line} · {finding.eventType}</small></div><em>{finding.occurrences} hit(s)</em></div>)}</div> : <div className="security-empty"><span>LOCAL ONLY</span><p>No secret values are displayed or sent anywhere. An unscanned session is not the same as a clean session.</p></div>}
      {doctor?.unreadableRecords ? <p className="security-warning">{doctor.unreadableRecords} record(s) were unreadable, so coverage is incomplete.</p> : null}
    </section>
  );
}

function SpendDashboard({ cost, loading, enabled, onRun }: { cost: CostReport | null; loading: boolean; enabled: boolean; onRun: (pricing: string | null, turns: number | null) => void }) {
  const [forecastTurns, setForecastTurns] = useState("10");
  useEffect(() => { if (enabled && !cost) onRun(null, 10); }, [enabled, cost, onRun]);
  const burn = cost?.forecast?.averageTokensPerTurn.reduce((sum, category) => sum + category.cost, 0);
  return (
    <section className="panel spend-dashboard" id="spend" aria-labelledby="spend-heading">
      <div className="panel-heading"><div><span className="eyebrow">Cost forecast</span><h2 id="spend-heading">Spend dashboard</h2></div><span className="pricing-chip">{cost?.pricingVersion ?? "Loading automatic prices"}</span></div>
      <div className="spend-controls"><span>Automatic prices from LiteLLM</span><input value={forecastTurns} onChange={(event) => setForecastTurns(event.target.value)} inputMode="numeric" aria-label="Forecast turns" /><button type="button" onClick={() => onRun(null, Number(forecastTurns) || null)} disabled={loading}>{loading ? "Forecasting…" : "Refresh forecast"}</button></div>
      {cost ? <>
        <div className="spend-hero cache-usage-grid" aria-label="Recorded cache usage">
          <div><span>Fresh input</span><strong>{cost.cacheUsage.freshInputTokens?.toLocaleString() ?? "Not reported"}</strong><small>uncached tokens</small></div>
          <div><span>Cache reads</span><strong>{cost.cacheUsage.cacheReadTokens?.toLocaleString() ?? "Not reported"}</strong><small>tokens served from cache</small></div>
          <div><span>Cache writes</span><strong>{cost.cacheUsage.cacheWriteTokens?.toLocaleString() ?? "Not reported"}</strong><small>tokens stored in cache</small></div>
          <div><span>Cache read share</span><strong>{formatPercent(cost.cacheUsage.cacheReadShare)}</strong><small>{cost.cacheUsage.completeTurns} / {cost.cacheUsage.totalTurns} turns have a complete split</small></div>
        </div>
        <p className="spend-note">Recorded request tokens, including unpriced turns. Read share is cached reads / total input for turns with a complete split; fresh input and writes are not cache lookup misses. Lookup hit/miss counts and unreported cache writes are unavailable.{cost.cacheUsage.multiCallTurns > 0 ? ` ${cost.cacheUsage.multiCallTurns} multi-call turn(s) retain only the largest request's input; these are excluded from spend.` : ""}</p>
        <div className="spend-hero">
          <div><span>Burn rate</span><strong>{burn === undefined ? "Unavailable" : "$" + (burn / 1_000_000).toFixed(4)}</strong><small>per modeled turn at current rates</small></div>
          <div><span>Projected session</span><strong>{cost.forecast ? "$" + (cost.forecast.projectedTotal / 1_000_000).toFixed(4) : "Unavailable"}</strong><small>{cost.forecast ? cost.forecast.additionalTurns + " additional turns" : "Forecast needs complete pricing"}</small></div>
          <div><span>{cost.unpriced.length ? "Partial spend estimate" : "Estimated spend"}</span><strong>{cost.turns.length ? "$" + (cost.total / 1_000_000).toFixed(4) : "Unavailable"}</strong><small>{cost.pricingSource}</small></div>
        </div>
        <div className="spend-bars" aria-label="Spend by context category">{cost.categories.map((category) => <div className="spend-bar-row" key={category.name}><span>{category.name}</span><div><i style={{ width: Math.max(0, Math.min(100, category.cost / Math.max(1, cost.total) * 100)) + "%" }} /></div><strong>{"$" + (category.cost / 1_000_000).toFixed(4)}</strong></div>)}</div>
        {cost.unpriced.length > 0 && <div className="spend-note" role="status"><strong>{cost.unpriced.length} unpriced turn(s)</strong><ul>{cost.unpriced.map((turn) => <li key={turn.turn}>Turn {turn.turn} · {turn.model ?? "Unknown model"}: {turn.reason}</li>)}</ul></div>}
        {cost.warning && <p className="spend-note">{cost.warning}</p>}
      </> : <div className="spend-empty"><strong>{loading ? "Loading current and historical rates…" : "Automatic pricing is available."}</strong><p>Model rates come from LiteLLM and are cached locally. No price entry or API key is needed.</p></div>}
    </section>
  );
}

function SessionComparePanel({
  current,
  other,
  sessions,
  loading,
  onSelect,
}: {
  current: SessionDetail;
  other: SessionDetail | null;
  sessions: SessionSummary[];
  loading: boolean;
  onSelect: (value: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [catalog, setCatalog] = useState<SessionSummary[]>(sessions);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError(null);
    api.searchSessions(undefined, search.trim(), 0, 100, false, { kind: "any" }, true)
      .then((page) => { if (!cancelled) setCatalog(page.sessions); })
      .catch((error: unknown) => {
        if (!cancelled) {
          setCatalog([]);
          setCatalogError(errorMessage(error));
        }
      })
      .finally(() => { if (!cancelled) setCatalogLoading(false); });
    return () => { cancelled = true; };
  }, [search]);
  const candidates = catalog.filter((session) => !(session.agent === current.session.agent && session.id === current.session.id));
  const currentPeak = current.peakPromptTokens ?? 0;
  const otherPeak = other?.peakPromptTokens ?? 0;
  const tokenDelta = other ? otherPeak - currentPeak : 0;
  return (
    <section className="panel session-compare-panel" aria-labelledby="session-compare-heading">
      <div className="panel-heading"><div><span className="eyebrow">A/B lab</span><h2 id="session-compare-heading">Session Compare · prompt architecture</h2></div><span className="sandbox-badge">empirical, local evidence</span></div>
      <div className="ab-controls"><label>Search all sessions<input aria-label="Search all sessions to compare" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Project, title, or ID" /></label><label>Comparing with<input aria-label="Selected comparison session" value={other ? `${sessionName(other.session)} · ${shortId(other.session.id)}` : ""} placeholder="Choose a session below…" readOnly /></label><small className="compare-session-scope">Search includes archived session records in the local catalog and ignores the sidebar filters.</small>{catalogError && <p className="inline-error" role="status">Could not search all sessions: {catalogError}</p>}<div className="ab-options">{candidates.slice(0, 8).map((session) => <button type="button" key={`${session.agent}:${session.id}`} onClick={() => onSelect(JSON.stringify({ agent: session.agent, id: session.id }))}>{sessionName(session)} · {shortId(session.id)}</button>)}</div>{catalogLoading && <Spinner label="Searching all sessions…" />}{!catalogLoading && !catalogError && !candidates.length && <p className="empty-inline">No other sessions match this search.</p>}{loading && <Spinner label="Loading comparison…" />}</div>
      {other ? <div className="ab-grid"><div className="ab-side"><span className="ab-label">Session A · current</span><strong>{sessionName(current.session)}</strong><div className="ab-stat"><span>Turns</span><b>{current.turnCount}</b></div><div className="ab-stat"><span>Peak prompt</span><b>{formatTokens(currentPeak)}</b></div><div className="ab-stat"><span>Output tokens</span><b>{formatTokens(current.totalOutputTokens)}</b></div></div><div className="ab-arrow">→<small>{tokenDelta <= 0 ? `${formatTokens(Math.abs(tokenDelta))} fewer peak tokens` : `${formatTokens(tokenDelta)} more peak tokens`}</small></div><div className="ab-side alt"><span className="ab-label">Session B · candidate</span><strong>{sessionName(other.session)}</strong><div className="ab-stat"><span>Turns</span><b>{other.turnCount}</b></div><div className="ab-stat"><span>Peak prompt</span><b>{formatTokens(otherPeak)}</b></div><div className="ab-stat"><span>Output tokens</span><b>{formatTokens(other.totalOutputTokens)}</b></div></div></div> : <div className="ab-empty"><strong>Turn prompt experiments into evidence.</strong><p>Run the same task twice, select the second session, and ContextTrace will line up turns, peak prompt size, and output volume.</p></div>}
    </section>
  );
}

function Contributors({
  context,
  selectedItem,
  onSelect,
}: {
  context: ContextDetail;
  selectedItem: string | null;
  onSelect: (item: string) => void;
}) {
  const contributors = Array.isArray(context.contributors) ? context.contributors : [];
  const items = Array.isArray(context.items) ? context.items : [];
  return (
    <section className="panel contributors-panel" aria-labelledby="contributors-heading">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Largest contributors</span>
          <h2 id="contributors-heading">Where the context went</h2>
        </div>
        <span className="count-pill">{contributors.length} shown</span>
      </div>
      <div className="contributor-list">
        {contributors.length ? (
          contributors.map((item, index) => {
            const selected = selectedItem === item.id;
            return (
              <div className="contributor-entry" key={item.id}>
                <button
                  type="button"
                  className={selected ? "contributor-row selected" : "contributor-row"}
                  onClick={() => onSelect(item.id)}
                  aria-expanded={selected}
                  aria-controls={`contributor-detail-${item.id}`}
                  title={`Show ${item.label} in full and trace it through the session`}
                >
                  <span className="rank">{String(index + 1).padStart(2, "0")}</span>
                  <div className="contributor-copy">
                    <strong title={item.label}>{item.label}</strong>
                    <span>
                      {item.category} · {item.source}
                    </span>
                  </div>
                  <span className={`confidence confidence-${item.confidence}`}>
                    {item.confidence}
                  </span>
                  <div className="contributor-number">
                    <strong>{formatTokens(item.tokens)}</strong>
                    <span>{formatPercent(item.share)}</span>
                  </div>
                </button>
                {selected && (
                  <ContributorDetail
                    contributor={item}
                    item={items.find((candidate) => candidate.id === item.id) ?? null}
                  />
                )}
              </div>
            );
          })
        ) : (
          <p className="empty-inline">No individual contributors were reported for this turn.</p>
        )}
      </div>
    </section>
  );
}

/**
 * The selected contributor, at full length.
 *
 * The collapsed row ellipsis-truncates on purpose — the panel is a ranking and
 * has to stay scannable — but most labels in a real session share a prefix
 * (`Read(src/...`, `Bash(npm ...`), so the truncated form frequently
 * identifies nothing. This is where the whole string lives, wrapping rather
 * than clipping.
 */
function ContributorDetail({
  contributor,
  item,
}: {
  contributor: ContributorSummary;
  item: ContextItemSummary | null;
}) {
  return (
    <div className="contributor-detail" id={`contributor-detail-${contributor.id}`}>
      <strong className="contributor-detail-label">{contributor.label}</strong>
      <dl>
        <dt>Source</dt>
        <dd title={contributor.source}>{contributor.source}</dd>
        <dt>Category</dt>
        <dd>{contributor.category}</dd>
        <dt>Size</dt>
        <dd>
          {formatTokens(contributor.tokens)} tokens · {formatPercent(contributor.share)} of the
          turn · {contributor.confidence}
        </dd>
        {item?.firstSeenTurn != null && (
          <>
            <dt>First seen</dt>
            <dd>turn {item.firstSeenTurn}</dd>
          </>
        )}
      </dl>
      {item?.preview && <p className="contributor-preview">{item.preview}</p>}
    </div>
  );
}

function departureText(report: LifecycleReport): string {
  const departure = report.departure;
  if (!departure) {
    return report.stillPresent
      ? `Still present at the last scanned turn (${report.lastScannedTurn ?? "unknown"}).`
      : "No departure can be established from the readable turns.";
  }
  if (departure.kind === "compaction") {
    const reclaimed = departure.reclaimed
      ? `, which reclaimed ${formatTokens(departure.reclaimed)}`
      : "";
    return `Removed by a recorded compaction${departure.turn ? ` at turn ${departure.turn}` : ""}${reclaimed}.`;
  }
  if (departure.kind === "branch-diverged") {
    return `The conversation moved to a different Claude Code branch at turn ${departure.turn}; this was not an eviction.`;
  }
  return `The item disappeared before turn ${departure.turn}, but the log records no cause.`;
}

/**
 * "history #N" and "replacement #N -> replacement #N" match `ct compactions`'
 * own labelling verbatim (see render.rs's `compactions()`), including the
 * footer note below: the CLI already solved this labelling problem, so the
 * desktop must not invent a second vocabulary for the same two lists.
 */
function compactionPositionLabel(disposition: CompactionItemDisposition): string {
  switch (disposition.kind) {
    case "dropped":
      return `history #${disposition.historyIndex}`;
    case "preserved":
      return `history #${disposition.historyIndex} → replacement #${disposition.replacementIndex}`;
    case "addedByReplacement":
      return `replacement #${disposition.replacementIndex}`;
  }
}

function compactionUnavailableText(reason: CompactionDiffUnavailableReason): string {
  switch (reason) {
    case "missingReplacementHistory":
      return "This compaction's log line carries no replacement history, so there is nothing to diff.";
    case "oversizedRawLine":
      return "The raw log line behind this compaction is larger than this build parses, so its replacement history could not be read.";
    case "unavailableRawLine":
      return "The log line behind this compaction could not be read from disk.";
    case "malformedRawLine":
      return "The log line behind this compaction is not valid JSON.";
    case "malformedPrecedingItem":
      return "An item in the history immediately before this compaction could not be parsed, so the two lists cannot be compared.";
    case "unknownPrecedingHistory":
      return "An earlier compaction in this session could not be read, so the history this one replaced is not known.";
  }
}

function CompactionRow({ item }: { item: CompactionDiffItem }) {
  return (
    <div className="doctor-row compaction-row">
      <div className="doctor-row-copy">
        <strong>
          {item.itemType}
          {item.role ? ` · ${item.role}` : ""}
        </strong>
        <span>{compactionPositionLabel(item.disposition)}</span>
        <small className={`confidence confidence-${item.confidence}`}>{item.confidence}</small>
      </div>
      <div className="doctor-row-number">
        <strong>{formatBytes(item.normalizedJsonBytes)}</strong>
        <span>{item.textTokens != null ? `${formatTokens(item.textTokens)} tokens` : "opaque / structured"}</span>
      </div>
    </div>
  );
}

function CompactionGroup({
  title,
  note,
  items,
}: {
  title: string;
  note: string;
  items: CompactionDiffItem[];
}) {
  if (items.length === 0) return null;
  return (
    <div className="doctor-section compaction-group">
      <div className="doctor-section-title">
        <strong>{title}</strong>
        <span>{note}</span>
      </div>
      {items.map((item, index) => (
        <CompactionRow item={item} key={`${title}-${index}-${item.itemType}`} />
      ))}
    </div>
  );
}

/** Groups items by disposition so the three outcomes -- dropped, preserved,
 *  added by replacement -- are distinguishable at a glance. */
function CompactionGroups({ items }: { items: CompactionDiffItem[] }) {
  const dropped = items.filter((item) => item.disposition.kind === "dropped");
  const preserved = items.filter((item) => item.disposition.kind === "preserved");
  const added = items.filter((item) => item.disposition.kind === "addedByReplacement");
  return (
    <>
      <div className="doctor-summary compaction-summary" aria-live="polite">
        <div>
          <span>Dropped</span>
          <strong>{dropped.length}</strong>
          <small>present only in history</small>
        </div>
        <div>
          <span>Preserved</span>
          <strong>{preserved.length}</strong>
          <small>carried into the replacement</small>
        </div>
        <div>
          <span>Added by replacement</span>
          <strong>{added.length}</strong>
          <small>no identical predecessor</small>
        </div>
      </div>
      <CompactionGroup
        title="Dropped"
        note="Present only in the pre-compaction history"
        items={dropped}
      />
      <CompactionGroup
        title="Preserved"
        note="Present in both lists; the arrow shows where it moved to"
        items={preserved}
      />
      <CompactionGroup
        title="Added by replacement"
        note="Introduced by the replacement, with no identical predecessor"
        items={added}
      />
      <p className="compaction-note">
        Sizes are normalized compact item bytes [derived]; text tokens are measured only for
        wholly textual items. "history #N" indexes the pre-compaction history; "replacement #N"
        indexes the replacement — the two lists are numbered separately.
      </p>
    </>
  );
}

function CompactionAutopsy({
  diff,
  loading,
  onClose,
}: {
  diff: CompactionDiff | null;
  loading: boolean;
  onClose: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (diff && !loading) headingRef.current?.focus({ preventScroll: true });
  }, [diff, loading]);
  if (!diff && !loading) return null;
  const heading =
    diff?.status === "available"
      ? `What turn ${diff.turn ?? "?"}'s compaction replaced`
      : diff?.status === "unavailable"
        ? `Compaction at turn ${diff.turn ?? "?"}: evidence unavailable`
        : "Compaction autopsy unavailable";
  return (
    <section
      className="panel compaction-panel"
      id="compaction-autopsy"
      aria-labelledby="compaction-heading"
      aria-busy={loading}
    >
      {loading && !diff ? (
        <Spinner label="Reading the compaction's replacement history…" />
      ) : diff ? (
        <>
          <div className="panel-heading compaction-heading">
            <div>
              <span className="eyebrow">Compaction autopsy</span>
           <h2 ref={headingRef} id="compaction-heading" tabIndex={-1}>{heading}</h2>
            </div>
            <button className="compaction-close" onClick={onClose} aria-label="Close compaction autopsy">×</button>
          </div>
          {diff.status === "unsupported" && (
            <p className="compaction-refusal">
              This agent does not record a literal replacement history for its compactions, so
              there is no diff to show. Showing one anyway would misrepresent evidence this tool
              does not have.
              <br />
              <small>{diff.detail}</small>
            </p>
          )}
          {diff.status === "unavailable" && (
            <p className="compaction-refusal">{compactionUnavailableText(diff.reason)}</p>
          )}
          {diff.status === "available" && <CompactionGroups items={diff.items} />}
        </>
      ) : null}
    </section>
  );
}

function LifecyclePanel({
  report,
  loading,
  onClose,
}: {
  report: LifecycleReport | null;
  loading: boolean;
  onClose: () => void;
}) {
  if (!report && !loading) return null;
  return (
    <section className="panel lifecycle-panel" id="item-lifecycle" aria-labelledby="lifecycle-heading" aria-busy={loading}>
      {loading && !report ? (
        <Spinner label="Tracing this item across every turn…" />
      ) : report ? (
        <>
          <div className="panel-heading lifecycle-heading">
            <div>
              <span className="eyebrow">Item lifecycle</span>
              <h2 id="lifecycle-heading" title={report.label}>{report.label}</h2>
              <p>{report.category} · {report.source}</p>
            </div>
            <button className="lifecycle-close" onClick={onClose} aria-label="Close item lifecycle">×</button>
          </div>
          <div className="lifecycle-metrics">
            <div><span>First in prompt</span><strong>{report.firstPresent ?? "—"}</strong></div>
            <div><span>Last in prompt</span><strong>{report.lastPresent ?? "—"}</strong></div>
            <div><span>Turns present</span><strong>{report.turnsPresent}</strong></div>
            <div><span>Runs</span><strong>{report.runs.length}</strong></div>
          </div>
          <div className="lifecycle-runs" aria-label="Observed presence ranges">
            {report.runs.map((run) => (
              <span key={`${run.from}-${run.to}`}>
                {run.from === run.to ? `turn ${run.from}` : `turns ${run.from}–${run.to}`}
                <small>{run.turns} observed</small>
              </span>
            ))}
          </div>
          <p className={`lifecycle-departure ${report.departure?.kind ?? "present"}`}>
            {departureText(report)}
          </p>
          {report.firstSeenDisagrees && (
            <p className="lifecycle-note">
              The log wrote this item at turn {report.recordedFirstSeen}, while reconstruction first observed it in a prompt at turn {report.firstPresent}. Both facts are preserved.
            </p>
          )}
          {report.unknownTurns.length > 0 && (
            <p className="lifecycle-note">
              Presence is unknown at unreadable turn(s): {report.unknownTurns.join(", ")}.
            </p>
          )}
          {report.otherThreadTurns > 0 && (
            <p className="lifecycle-note">
              {report.otherThreadTurns} turn(s) on the other main/subagent context were excluded.
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}

function ContextDoctor({
  turn,
  report,
  loading,
  onRun,
}: {
  turn: number;
  report: DoctorReport | null;
  loading: boolean;
  onRun: () => void;
}) {
  const clean =
    report &&
    report.duplicateGroups === 0 &&
    report.lowEntropyItems === 0 &&
    report.secretOccurrences === 0;

  return (
    <section className="panel doctor-panel" aria-labelledby="doctor-heading" aria-busy={loading}>
      <div className="panel-heading doctor-heading">
        <div>
          <span className="eyebrow">Context Doctor</span>
          <h2 id="doctor-heading">Find waste and possible secrets</h2>
        </div>
        <button className="doctor-run" onClick={onRun} disabled={loading}>
          {loading ? "Scanning locally…" : report ? "Scan again" : `Analyze turn ${turn}`}
        </button>
      </div>

      {!report && !loading && (
        <p className="doctor-intro">
          Opt in to a deeper local read. ContextTrace fingerprints and compresses model-visible
          records, then scans credential shapes without returning their values. Nothing leaves
          this computer.
        </p>
      )}
      {loading && <Spinner label="Fingerprinting, compressing, and checking local records…" />}
      {report && !loading && (
        <>
          <div className="doctor-summary" aria-live="polite">
            <div>
              <span>Exact repeats</span>
              <strong>{formatTokens(report.repeatedTokens)}</strong>
              <small>{report.duplicateGroups} duplicate group(s)</small>
            </div>
            <div>
              <span>Low-information score</span>
              <strong>{formatTokens(report.wasteScoreTokens)}</strong>
              <small>{report.lowEntropyItems} qualifying block(s)</small>
            </div>
            <div className={report.secretOccurrences ? "doctor-alert" : "doctor-clean"}>
              <span>Potential secrets</span>
              <strong>{report.secretOccurrences}</strong>
              <small>{report.scannedRecords} record(s) checked</small>
            </div>
          </div>

          {clean && (
            <p className="doctor-clean-state">
              No exact repeats, qualifying low-information blocks, or recognised credential
              shapes were found for this view.
            </p>
          )}

          {report.duplicates.length > 0 && (
            <div className="doctor-section">
              <div className="doctor-section-title">
                <strong>Repeated content</strong>
                <span>Exact model-visible matches · turn {report.turn}</span>
              </div>
              {report.duplicates.map((finding, index) => (
                <div className="doctor-row" key={`duplicate-${index}-${finding.items[0]?.label}`}>
                  <div className="doctor-row-copy">
                    <strong title={finding.items[0]?.label}>{finding.items[0]?.label}</strong>
                    <span>
                      {finding.copies} copies · {formatTokens(finding.totalTokens)} total · {formatPercent(finding.share)} of prompt
                    </span>
                    <small title={finding.items.map((item) => item.source).join(" · ")}>
                      {finding.items.map((item) => item.source).join(" · ")}
                    </small>
                  </div>
                  <div className="doctor-row-number">
                    <strong>{formatTokens(finding.repeatedTokens)}</strong>
                    <span>repeated</span>
                  </div>
                </div>
              ))}
              {report.duplicateGroups > report.duplicates.length && (
                <p className="doctor-more">
                  {report.duplicateGroups - report.duplicates.length} smaller duplicate group(s) included in the total.
                </p>
              )}
            </div>
          )}

          {report.lowEntropy.length > 0 && (
            <div className="doctor-section">
              <div className="doctor-section-title">
                <strong>Low-information blocks</strong>
                <span>Large payloads compressed to 75% or less</span>
              </div>
              {report.lowEntropy.map((finding) => (
                <div className="doctor-row" key={`entropy-${finding.label}-${finding.source}`}>
                  <div className="doctor-row-copy">
                    <strong title={finding.label}>{finding.label}</strong>
                    <span>{finding.source} · {formatTokens(finding.tokens)} · {formatPercent(finding.share)} of prompt</span>
                    <small>{formatPercent(finding.compressionRatio)} compressed/original; score is a ranking, not a savings claim</small>
                  </div>
                  <div className="doctor-row-number">
                    <strong>{formatTokens(finding.wasteScoreTokens)}</strong>
                    <span>waste score</span>
                  </div>
                </div>
              ))}
              {report.lowEntropyItems > report.lowEntropy.length && (
                <p className="doctor-more">
                  {report.lowEntropyItems - report.lowEntropy.length} smaller block(s) included in the total.
                </p>
              )}
            </div>
          )}

          {report.secrets.length > 0 && (
            <div className="doctor-section secret-section">
              <div className="doctor-section-title">
                <strong>Potential credentials</strong>
                <span>Values are deliberately never returned</span>
              </div>
              {report.secrets.map((finding, index) => (
                <div className="secret-row" key={`${finding.line}-${finding.kind}-${index}`}>
                  <strong>{finding.kind}</strong>
                  <span>{finding.occurrences} occurrence(s)</span>
                  <code>line {finding.line}{finding.turn ? ` · turn ${finding.turn}` : ""} · {finding.eventType}</code>
                </div>
              ))}
              {report.secretFindings > report.secrets.length && (
                <p className="doctor-more">
                  {report.secretFindings - report.secrets.length} additional location(s) included in the total.
                </p>
              )}
            </div>
          )}

          {report.unreadableRecords > 0 && (
            <p className="doctor-warning">
              {report.unreadableRecords} context-bearing record(s) could not be read; the secret scan is incomplete.
            </p>
          )}

          {report.unmeasuredItems > 0 && (
            <p className="doctor-warning">
              {report.unmeasuredItems} item(s) had no content measurement and were not checked for duplicates or low-information content.
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** How this row's redaction reads to someone glancing down the list: the
 *  default named plainly, the opt-in named as the unusual choice it is. */
function redactionLabel(redaction: ArchiveEntrySummary["redaction"]): string {
  return redaction === "raw" ? "Raw — credentials kept" : "Redacted";
}

/**
 * What one verification found, rendered as the four genuinely different
 * situations `ArchiveIntegritySummary` is -- never collapsed to a red/green
 * badge. `sourceGone` is the case archiving exists for, and reads as
 * important information rather than as an error: the source is gone, and
 * this copy either still proves itself or it does not, and both outcomes get
 * their own sentence rather than one badge trying to cover both.
 */
function ArchiveIntegrityNote({ verification }: { verification: ArchiveVerification }) {
  const integrity = verification.integrity;
  if (integrity.kind === "intact") {
    return (
      <p className="callout archive-note">
        <span aria-hidden="true">✓</span>
        Matches its source exactly. Nothing to do.
      </p>
    );
  }
  if (integrity.kind === "sourceChanged") {
    return (
      <p className="callout archive-note">
        <span aria-hidden="true">i</span>
        The live log has grown since this copy was made ({formatBytes(integrity.recordedBytes)} →{" "}
        {formatBytes(integrity.currentBytes)}) — the session kept going. Re-archive to bring the
        copy current.
      </p>
    );
  }
  if (integrity.kind === "sourceGone") {
    return (
      <p
        className={
          verification.copyIsSound
            ? "callout archive-note archive-important"
            : "callout archive-note archive-alert"
        }
      >
        <span aria-hidden="true">{verification.copyIsSound ? "◆" : "!"}</span>
        {verification.copyIsSound
          ? "The source log is gone. This copy is the only evidence left, and it still matches what was written — nothing can rebuild it, so this is what there is."
          : "The source log is gone, and this copy no longer matches what was written either. Treat it as unreliable; nothing here can recover the original."}
      </p>
    );
  }
  return (
    <p className="callout archive-note archive-alert">
      <span aria-hidden="true">!</span>
      This archived file no longer matches its recorded digest. Whatever it says now, it is not
      what was archived. Re-archive from the source if it is still present.
    </p>
  );
}

/** One archived session. Deliberately not a button: see `ArchivePanel` for
 *  why a clickable row here would be worse than doing nothing at all. */
function ArchiveEntryRow({
  entry,
  verification,
  onVerify,
}: {
  entry: ArchiveEntrySummary;
  verification: ArchiveVerification | "loading" | Error | undefined;
  onVerify: () => void;
}) {
  return (
    <div className="archive-row" role="listitem">
      <div className="archive-row-copy">
        <div className="archive-row-title">
          <AgentMark agent={entry.agent} />
          <strong title={entry.project ?? undefined}>{projectName(entry.project)}</strong>
          <span className={entry.redaction === "raw" ? "redaction-badge redaction-raw" : "redaction-badge"}>
            {redactionLabel(entry.redaction)}
          </span>
        </div>
        <span className="archive-row-meta">
          {shortId(entry.id)} · archived {formatActivity(entry.archivedAt)} ·{" "}
          {entry.records.toLocaleString()} record(s) · {formatBytes(entry.archivedBytes)}
        </span>
        {entry.differsFromSource && (
          <small className="archive-differs">
            {entry.redactedValues.toLocaleString()} value(s) replaced — this copy is not
            byte-identical to its source.
          </small>
        )}
      </div>
      <div className="archive-row-actions">
        <button type="button" onClick={onVerify} disabled={verification === "loading"}>
          {verification === "loading" ? "Verifying…" : "Verify"}
        </button>
      </div>
      {verification &&
        verification !== "loading" &&
        (verification instanceof Error ? (
          <p className="callout archive-note archive-alert">
            <span aria-hidden="true">!</span>
            {verification.message}
          </p>
        ) : (
          <ArchiveIntegrityNote verification={verification} />
        ))}
    </div>
  );
}

/**
 * What the archive holds, and the one control that adds to it.
 *
 * Rows are deliberately not clickable: in a GUI a list this shape reads as
 * "open on click", and nothing can read an archived session back yet -- that
 * is a separate, not-yet-built capability. A row that silently did nothing
 * would make this worse than the CLI on the same capability; a row that
 * opened the *live* session in its place would misrepresent a copy as the
 * thing itself. So the affordance is stated in words, and the only
 * interactive element per row is the explicit "Verify" action.
 *
 * `holding.root` is shown unconditionally: it is the first directory this
 * tool ever writes to, and the app's privacy claim rests on naming it. The
 * startup panel's roots disclosure also names it (as the written entry
 * alongside the read ones), so a user who never opens a session still sees
 * it -- this panel repeats it for whoever is already looking here.
 */
function ArchivePanel({
  holding,
  loading,
  selected,
  archiving,
  archiveRaw,
  onToggleRaw,
  onArchive,
  verifications,
  onVerify,
  demoData,
}: {
  holding: ArchiveHolding | null;
  loading: boolean;
  selected: SessionSummary;
  archiving: boolean;
  archiveRaw: boolean;
  onToggleRaw: (raw: boolean) => void;
  onArchive: () => void;
  verifications: Record<string, ArchiveVerification | "loading" | Error>;
  onVerify: (agent: Agent, id: string) => void;
  demoData: boolean;
}) {
  const selectedKey = `${selected.agent}:${selected.id}`;
  const selectedEntry = holding?.entries.find((entry) => `${entry.agent}:${entry.id}` === selectedKey);
  const otherEntries = holding?.entries.filter((entry) => `${entry.agent}:${entry.id}` !== selectedKey) ?? [];
  return (
    <section className="panel archive-panel" aria-labelledby="archive-heading">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Preserve this session</span>
          <h2 id="archive-heading">Save and export</h2>
        </div>
        {selectedEntry && <span className="panel-total">Already archived</span>}
      </div>

      <p className="archive-root">
        Written to <code>{holding ? holding.root : "…"}</code> — the one directory ContextTrace
        writes to.
      </p>

      <p className="callout archive-affordance">
        <span aria-hidden="true">i</span>
        These rows do not open a session. Nothing reads a copy back yet — here or in the CLI —
        so a copy taken now is insurance against losing the log, not a second way to read it.
        <code>Verify</code> re-checks a copy against its source without opening either.
      </p>

      <div className="archive-add">
        <label className="archive-raw-toggle">
          <input
            type="checkbox"
            checked={archiveRaw}
            onChange={(event) => onToggleRaw(event.target.checked)}
          />
          Keep credentials instead of redacting them — not the usual choice
        </label>
        <button type="button" onClick={onArchive} disabled={archiving || demoData}>
          {archiving ? "Archiving…" : `Add ${projectName(selected.project)} to the archive`}
        </button>
      </div>
      {demoData && (
        <p className="callout">
          <span aria-hidden="true">i</span>
          Demo mode has nothing to write. Run the desktop app against local logs to archive a
          session.
        </p>
      )}

      {loading && !holding ? (
        <Spinner label="Reading the archive…" />
      ) : !selectedEntry ? (
        <p className="empty-inline">This session has no saved copy yet.</p>
      ) : null}
      {selectedEntry && (
        <section className="selected-archive-copy" aria-label="Saved copy of the selected session">
          <h3>Copy of this session</h3>
          <ArchiveEntryRow
            entry={selectedEntry}
            verification={verifications[selectedKey]}
            onVerify={() => onVerify(selectedEntry.agent, selectedEntry.id)}
          />
        </section>
      )}
      {otherEntries.length > 0 && (
        <details className="all-archive-copies">
          <summary>Manage all archive copies ({otherEntries.length} other sessions)</summary>
          <p>These copies belong to other sessions and do not describe the session currently open.</p>
          <div className="archive-list" role="list" aria-label="Archive copies of other sessions">
            {otherEntries.map((entry) => (
              <ArchiveEntryRow
                key={`${entry.agent}:${entry.id}`}
                entry={entry}
                verification={verifications[`${entry.agent}:${entry.id}`]}
                onVerify={() => onVerify(entry.agent, entry.id)}
              />
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

/**
 * Writing one session out as NDJSON, and reporting exactly what was written.
 *
 * Defaults to redaction, which `ct export` does not, because the two write to
 * different places. The CLI writes to stdout: the user picks the destination
 * in the same breath as the command, and often it is a pipe that never
 * becomes a file. This writes a durable file into a ContextTrace-owned
 * directory that sits beside the archive -- so the argument that made the
 * archive redact by default applies here unchanged, and having one
 * subdirectory of that root default to redacted while its sibling defaulted
 * to raw would be a distinction no one could hold in their head.
 *
 * The checkbox therefore turns redaction *off*, and says what that leaves in
 * the file rather than merely naming the flag.
 */
function ExportControl({
  exporting,
  outcome,
  error,
  archiveRoot,
  keepSecrets,
  onToggleKeep,
  onExport,
  demoData,
}: {
  exporting: boolean;
  outcome: ExportOutcome | null;
  error: string | null;
  archiveRoot: string | null;
  keepSecrets: boolean;
  onToggleKeep: (keep: boolean) => void;
  onExport: () => void;
  demoData: boolean;
}) {
  return (
    <section className="panel export-panel" aria-labelledby="export-heading">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Export</span>
          <h2 id="export-heading">Export this session</h2>
        </div>
      </div>

      {archiveRoot && (
        <p className="archive-root">
          Written under <code>{archiveRoot}\exports</code> — inside the one directory ContextTrace
          writes to, not a second one.
        </p>
      )}

      <label className="export-toggle">
        <input
          type="checkbox"
          checked={keepSecrets}
          onChange={(event) => onToggleKeep(event.target.checked)}
        />
        Keep recognised credentials in the file instead of replacing them — not the usual choice
      </label>
      <button type="button" onClick={onExport} disabled={exporting || demoData}>
        {exporting ? "Exporting…" : "Export to NDJSON"}
      </button>
      {demoData && (
        <p className="callout">
          <span aria-hidden="true">i</span>
          Demo mode has nothing to write. Run the desktop app against local logs to export a
          session.
        </p>
      )}
      {error && (
        <p className="callout archive-note archive-alert">
          <span aria-hidden="true">!</span>
          {error}
        </p>
      )}
      {outcome && (
        <dl className="export-outcome">
          <div>
            <dt>Written to</dt>
            <dd>
              <code>{outcome.path}</code>
            </dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd>{formatBytes(outcome.bytes)}</dd>
          </div>
          <div>
            <dt>Records</dt>
            <dd>{outcome.records.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Credentials</dt>
            <dd>
              {outcome.redaction === "secrets"
                ? `scanned — ${outcome.redactions.toLocaleString()} value(s) replaced`
                : "kept — this file holds whatever the log held"}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}

function EvidenceTools({
  instructionFiles,
  instructionFilesLoading,
  onRunInstructionFiles,
  ghost,
  ghostLoading,
  onRunGhost,
  currentTurn,
  pinnedTurn,
  onTogglePin,
  cost,
  costLoading,
  onRunCost,
}: {
  instructionFiles: InstructionFileReport | null;
  instructionFilesLoading: boolean;
  onRunInstructionFiles: () => void;
  ghost: TemporalGhost | null;
  ghostLoading: boolean;
  onRunGhost: () => void;
  currentTurn: number | null;
  pinnedTurn: number | null;
  onTogglePin: () => void;
  cost: CostReport | null;
  costLoading: boolean;
  onRunCost: (pricingPath: string | null, forecastTurns: number | null) => void;
}) {
  const [pricingPath, setPricingPath] = useState("");
  const [forecastTurns, setForecastTurns] = useState("");
  // Two turns, and two *different* turns: the reconstruction compares a pinned
  // baseline against the turn on screen, so pinning the turn you are already
  // looking at leaves nothing to compare. Stating both conditions here is what
  // keeps the button's disabled state and the sentence under it in agreement.
  const ghostReady = pinnedTurn != null && currentTurn != null && pinnedTurn !== currentTurn;
  const ghostBlocker =
    currentTurn == null
      ? "Open a turn first — there is nothing to compare yet."
      : pinnedTurn == null
        ? "Pin a baseline turn, then step to another turn to compare it against."
        : pinnedTurn === currentTurn
          ? `Turn ${pinnedTurn} is both the baseline and the turn on screen. Step to another turn to compare them.`
          : null;
  return (
    <section className="panel evidence-tools" aria-labelledby="evidence-tools-heading">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Investigate</span>
          <h2 id="evidence-tools-heading">Investigate what changed</h2>
        </div>
        <div className="button-row">
          <button type="button" onClick={onRunInstructionFiles} disabled={instructionFilesLoading}>
            {instructionFilesLoading ? "Checking files…" : "Check instruction files"}
          </button>
          <button
            type="button"
            onClick={onRunGhost}
            disabled={ghostLoading || !ghostReady}
            title={ghostBlocker ?? `Compare turn ${pinnedTurn} with turn ${currentTurn}`}
          >
            {ghostLoading ? "Reconstructing…" : "Find hidden changes"}
          </button>
        </div>
      </div>
      <div className="ghost-baseline">
        <span>
          {pinnedTurn == null
            ? ghostBlocker
            : `Baseline: turn ${pinnedTurn}${ghostReady ? ` → turn ${currentTurn}` : ""}`}
        </span>
        {pinnedTurn != null && ghostBlocker && <span>{ghostBlocker}</span>}
        <button
          type="button"
          onClick={onTogglePin}
          disabled={currentTurn == null}
          aria-pressed={pinnedTurn != null}
        >
          {pinnedTurn == null ? `Pin turn ${currentTurn ?? "—"} as baseline` : `Unpin turn ${pinnedTurn}`}
        </button>
      </div>
      {instructionFiles && (
        <div className="evidence-result">
          <strong>Instruction files</strong>
          {instructionFiles.comparisons.length === 0 ? (
            <p>No repository instruction files were recorded.</p>
          ) : (
            instructionFiles.comparisons.map((comparison) => (
              <div className="evidence-row" key={`${comparison.path}:${comparison.line}`}>
                <span className={`status-dot ${comparison.status}`} />
                <code>{comparison.path}</code>
                <span>{comparison.status}</span>
                <small>{comparison.detail}</small>
              </div>
            ))
          )}
        </div>
      )}
      {ghost && (
        <div className="evidence-result">
          <strong>Temporal ghost</strong>
          {ghost.status === "unavailable" ? (
            <p>{ghost.reason}</p>
          ) : (
            <>
              <p>
                Turn {ghost.leftTurn} → {ghost.rightTurn}: {ghost.gained.length} gained, {ghost.retained.length} retained, {ghost.removed.length} removed.
              </p>
              <div className="ghost-columns">
                {(["gained", "removed"] as const).map((group) => (
                  <div key={group}>
                    <span className="eyebrow">{group}</span>
                    {ghost[group].slice(0, 8).map((item) => (
                      <div className="ghost-item" key={`${group}:${item.id}`}>
                        {item.label} <small>{item.confidence}</small>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      <div className="evidence-result">
        <strong>Estimate future cost</strong>
        <div className="cost-controls">
          <label>
            Pricing file <span className="field-help">Optional; blank uses built-in rates.</span>
            <input
              value={pricingPath}
              onChange={(event) => setPricingPath(event.target.value)}
              placeholder="e.g. C:\\path\\pricing.json"
            />
          </label>
          <label>
            More turns <span className="field-help">How many future turns should we model?</span>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Additional forecast turns"
              value={forecastTurns}
              placeholder="e.g. 10"
              onChange={(event) => setForecastTurns(event.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={costLoading}
            onClick={() => onRunCost(pricingPath.trim() || null, Number(forecastTurns) || null)}
          >
            {costLoading ? "Estimating…" : "Estimate"}
          </button>
        </div>
        {cost && (
          <p>
            {cost.pricingSource}: ${(cost.total / 1_000_000).toFixed(6)} observed
            {cost.forecast &&
              ` · $${(cost.forecast.projectedTotal / 1_000_000).toFixed(6)} projected`}
          </p>
        )}
      </div>
    </section>
  );
}

/** A labelled proportion bar, reusing the spend-bar shape already in the app. */
function CorpusBars({
  label,
  rows,
  note,
}: {
  label: string;
  rows: Array<{
    key?: string;
    name: string;
    value: number;
    note: string;
    title?: string;
    actionLabel?: string;
    onActivate?: () => void;
  }>;
  /** Names the part of the corpus the panel could not account for. */
  note?: string;
}) {
  const largest = Math.max(1, ...rows.map((row) => row.value));
  return (
    <div className="corpus-bars" aria-label={label}>
      <h3>{label}</h3>
      {rows.map((row) => (
        <div className="corpus-bar-row" key={row.key ?? row.name}>
          {row.onActivate ? (
            <button
              type="button"
              className="corpus-bar-label-action"
              title={row.title}
              aria-label={row.actionLabel}
              onClick={row.onActivate}
            >
              <span>{row.name}</span>
              <small>Show sessions</small>
            </button>
          ) : (
            <span title={row.title ?? row.name}>{row.name}</span>
          )}
          <div>
            <i style={{ width: `${Math.max(2, (row.value / largest) * 100)}%` }} />
          </div>
          <strong>{row.note}</strong>
        </div>
      ))}
      {note && <p className="corpus-note">{note}</p>}
    </div>
  );
}

function tailTruncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `…${value.slice(-(maxLength - 1))}` : value;
}

function projectParentName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]+/);
  return parts.length > 1 ? parts[parts.length - 2] : path;
}

/**
 * What the whole local corpus adds up to.
 *
 * Every other view in this app is scoped to one session. This one exists for
 * the questions a single session cannot answer -- where the month went, which
 * tool returns the most text, and how large recorded prompts became --
 * and it states its own limits in the same breath, because a large share of
 * any real corpus is unpriced and unmeasured.
 */
function CorpusPanel({
  demoData,
  projectFilter,
  onFilterProject,
  onClearProjectFilter,
  onOpenSession,
}: {
  demoData: boolean;
  projectFilter: ProjectFilter;
  onFilterProject: (path: string) => void;
  onClearProjectFilter: () => void;
  onOpenSession: (session: SessionKey) => void;
}) {
  const [report, setReport] = useState<CorpusReport | null>(null);
  const [progress, setProgress] = useState<CorpusProgress | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback((refresh: boolean) => {
    setLoading(true);
    setError(null);
    setProgress(null);
    api.getCorpus(refresh)
      .then(setReport)
      .catch((problem: unknown) => setError(errorMessage(problem)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    // Paint last time's numbers immediately, then let the sweep below replace
    // them. Without this the view the app opens on begins with a spinner for
    // as long as the corpus takes to read.
    api.getCorpusCached()
      .then((remembered) => {
        if (remembered) setReport((current) => current ?? remembered);
      })
      .catch(() => undefined);
    load(false);
    let unlisten: (() => void) | undefined;
    api.listenForCorpusProgress(setProgress).then((stop) => {
      unlisten = stop;
    });
    return () => unlisten?.();
  }, [load]);

  if (loading && !report) {
    return (
      <div className="workspace-centered">
        <Spinner
          label={
            progress
              ? `Reading session ${progress.done} of ${progress.total}…`
              : "Reading every local session…"
          }
        />
      </div>
    );
  }
  if (error) {
    return (
      <div className="corpus-error" role="alert">
        <p className="empty-inline">Could not read the local corpus: {error}</p>
        <button type="button" onClick={() => load(true)}>Retry sweep</button>
      </div>
    );
  }
  if (!report) return null;

  const pressure = report.pressure;
  const modelTurns = report.models.reduce((sum, [, turns]) => sum + turns, 0);
  const unattributedModelTurns = Math.max(0, report.turns - modelTurns);
  const measuredPressure =
    pressure.comfortable + pressure.warming + pressure.tight + pressure.critical;
  const projectNames = new Map<string, number>();
  for (const project of report.byProject) {
    const name = projectName(project.project);
    projectNames.set(name, (projectNames.get(name) ?? 0) + 1);
  }

  return (
    <main className="workspace corpus" aria-busy={loading}>
      {/* Not `.workspace-header`, which the redesign hides in favour of the
          topbar breadcrumb -- and that breadcrumb names the selected session,
          which is exactly what this view is not about. */}
      <header className="corpus-header">
        <div>
          <span className="eyebrow">Every local session</span>
          <h1>All sessions</h1>
          <p>
            {report.turns.toLocaleString()} turns · {report.events.toLocaleString()} events ·{" "}
            {report.cached ? "from the last sweep" : "swept just now"}
            {loading && report.cached &&
              (progress
                ? ` · re-reading ${progress.done} of ${progress.total}`
                : " · re-reading now")}
            {demoData && " · fabricated"}
          </p>
        </div>
        <button type="button" className="corpus-refresh" onClick={() => load(true)} disabled={loading}>
          {loading ? "Sweeping…" : "Re-sweep"}
        </button>
      </header>

      <section className="corpus-heroes" aria-label="Key totals">
        <div className="corpus-hero sessions-hero">
          <span>Total sessions</span>
          <strong>{report.sessions.toLocaleString()}</strong>
          <small>Across your local agent history</small>
        </div>
        <div className="corpus-hero corpus-spend-hero">
          <span>Priced spend</span>
          <strong>${(report.costMicros / 1_000_000).toFixed(2)}</strong>
          <small>
            {report.unpricedTurns
              ? `A floor · ${report.unpricedTurns.toLocaleString()} turns had no published rate`
              : "Every turn priced"}
          </small>
        </div>
      </section>

      <section className="corpus-secondary-metrics" aria-label="More corpus totals">
        <div><span>Output tokens</span><strong>{formatTokens(report.outputTokens)}</strong><small>Billed output across every session</small></div>
        <div className={report.toolErrors > 0 ? "has-errors" : ""}>
          <span>Tool calls</span><strong>{report.toolCalls.toLocaleString()}</strong>
          <small>
            {report.toolErrors.toLocaleString()} reported errors
            {report.toolErrors > 0 && report.toolCalls > 0 &&
              ` · ${((report.toolErrors / report.toolCalls) * 100).toFixed(1)}% error rate`}
          </small>
        </div>
        <div>
          <span>Compactions</span><strong>{report.compactions.toLocaleString()}</strong>
          <small>
            {report.compactionsMeasured
              ? `${formatTokens(report.reclaimedTokens)} reclaimed across ${report.compactionsMeasured} measured`
              : "No before/after sizes recorded"}
          </small>
        </div>
      </section>

      {projectFilter.kind !== "any" && (
        <div className="corpus-filter-notice" role="status">
          <span>Session list filter: <strong title={projectFilter.kind === 'path' ? projectFilter.path : undefined}>{projectFilter.kind === 'path' ? projectName(projectFilter.path) : projectFilter.kind === 'temporary' ? 'Temporary workspaces' : 'No recorded folder'}</strong>. The dashboard totals and charts still cover all local sessions.</span>
          <button type="button" onClick={onClearProjectFilter}>Clear filter</button>
        </div>
      )}

      {(report.unreadable > 0 || report.unrecognisedEvents > 0) && (
        <p className="corpus-caveat" role="status">
          {report.unreadable > 0 &&
            `${report.unreadable} session(s) could not be parsed and are excluded from every figure above. `}
          {report.unrecognisedEvents > 0 &&
            `${report.unrecognisedEvents.toLocaleString()} event(s) were not recognised by this build${describeUnrecognised(report.unrecognisedTypes)}.`}
        </p>
      )}

      <section className="corpus-ranked">
        <div className="corpus-ranked-heading">
          <div>
            <h3>Largest sessions to inspect</h3>
            <p>Ranked by peak prompt size; size alone does not mean a session is in trouble.</p>
          </div>
        </div>
        <ol>
          {report.largestSessions.map((rank) => {
            const project = projectName(rank.project);
            const title = rank.title ?? project;
            const { lastActivity } = rank;
            const activityDate = lastActivity
              ? new Date(lastActivity).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" })
              : null;
            return (
              <li key={`${rank.agent}:${rank.id}`}>
                <button
                  type="button"
                  className="corpus-ranked-open"
                  aria-label={`Open session ${title} from ${project}, last activity ${activityDate ?? "unknown"}`}
                  onClick={() => onOpenSession({ agent: rank.agent, id: rank.id })}
                >
                  <AgentMark agent={rank.agent} />
                  <span className="corpus-ranked-copy">
                    <strong>{title}</strong>
                    <small>
                      {project} · {shortId(rank.id)} · {rank.turns} turns
                    </small>
                  </span>
                  <span className="corpus-ranked-stats">
                    <b>{formatTokens(rank.peakPromptTokens)} prompt tokens</b>
                    <small>
                      {lastActivity
                        ? <>Last activity · <time dateTime={lastActivity}>{activityDate}</time></>
                        : "Last activity unknown"}
                    </small>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </section>

      <details className="corpus-history">
        <summary>Historical breakdowns · projects, models, tools, days, and pressure</summary>
      <section className="corpus-grid" aria-label="Historical session breakdowns">
        <CorpusBars
          label="Turns by project"
          rows={report.byProject.map((project) => {
            const baseName = projectName(project.project);
            const name = projectNames.get(baseName)! > 1
              ? `${projectParentName(project.project)} / ${baseName}`
              : baseName;
            return {
              key: project.project,
              name: tailTruncate(name, 24),
              title: project.project,
              actionLabel: `Filter the session browser to ${project.project}`,
              onActivate: () => onFilterProject(project.project),
              value: project.turns,
              note: `${project.turns.toLocaleString()} turns · $${(project.costMicros / 1_000_000).toFixed(2)}`,
            };
          })}
        />
        <CorpusBars
          label="Turns by model"
          rows={report.models.map(([model, turns]) => ({
            name: model,
            value: turns,
            note: `${turns.toLocaleString()} turns`,
          }))}
          // A turn is counted only where the log named the model on that turn,
          // so the rows can sum to less than the corpus. Saying which share is
          // unattributed is the difference between a model breakdown and a
          // claim that every turn ran on one of these.
          note={
            unattributedModelTurns > 0
              ? `${unattributedModelTurns.toLocaleString()} of ${report.turns.toLocaleString()} turns recorded no model, so no row counts them.`
              : undefined
          }
        />
        <CorpusBars
          label="Text returned by tool"
          rows={report.byTool.map((tool) => ({
            name: tool.tool,
            value: tool.resultChars,
            // Characters, not tokens: no estimator ran during the sweep, and
            // labelling these as tokens would invent precision.
            note: `${formatTokens(tool.resultChars)} chars · ${tool.calls.toLocaleString()} calls${
              tool.errors ? ` · ${tool.errors} failed` : ""
            }`,
          }))}
        />
        <CorpusBars
          label="Turns per day"
          rows={report.byDay.slice(-14).map((day) => ({
            name: day.day,
            value: day.turns,
            note: `${day.turns.toLocaleString()} turns · ${day.sessions} sessions`,
          }))}
        />
        <div className="corpus-bars" aria-label="Peak context pressure">
          <h3>Peak context pressure</h3>
          {[
            { name: "under 50%", value: pressure.comfortable },
            { name: "50–75%", value: pressure.warming },
            { name: "75–90%", value: pressure.tight },
            { name: "over 90%", value: pressure.critical },
          ].map((band, index) => (
            <div className={`corpus-bar-row pressure-band-${index}`} key={band.name}>
              <span>{band.name}</span>
              <div>
                <i style={{ width: `${Math.max(2, (band.value / Math.max(1, measuredPressure)) * 100)}%` }} />
              </div>
              <strong>{band.value}</strong>
            </div>
          ))}
          {/* Named, not omitted: the share of a corpus this question cannot be
              asked of is part of the answer, and it is usually large. */}
          <p className="corpus-note">
            {pressure.unmeasured} of {report.sessions} sessions never recorded both a prompt size
            and a context window, so no band applies to them.
          </p>
        </div>
      </section>
      </details>

    </main>
  );
}

/** The most frequent unknown record types, so new bookkeeping reads differently from a format change. */
function describeUnrecognised(types: CorpusReport["unrecognisedTypes"]): string {
  if (!types.length) return "";
  const shown = types.slice(0, 3).map((type) => `${type.rawType.slice(0, 60)} (${type.events.toLocaleString()})`);
  const more = types.length - shown.length;
  return `: ${shown.join(", ")}${more > 0 ? ` and ${more} more type(s)` : ""}`;
}

const TRANSCRIPT_KIND_LABELS: Record<TranscriptKind, string> = {
  user: "You",
  assistant: "Agent",
  reasoning: "Reasoning",
  toolCall: "Tool call",
  toolResult: "Tool result",
  injection: "Injected",
  command: "Command",
  compaction: "Compaction",
};

/**
 * The nearest ancestor that actually scrolls.
 *
 * `scrollIntoView` is specified to scroll every scrollable ancestor until the
 * element is visible, and the app shell is one of them -- so bringing a record
 * into view also slid the top bar, search box and notification bell off the top
 * of the window. Moving one pane by hand is what keeps the chrome still.
 */
function scrollingParent(node: HTMLElement): HTMLElement | null {
  let parent = node.parentElement;
  while (parent) {
    const overflow = getComputedStyle(parent).overflowY;
    if (
      (overflow === "auto" || overflow === "scroll") &&
      parent.scrollHeight > parent.clientHeight
    ) {
      return parent;
    }
    parent = parent.parentElement;
  }
  return null;
}

/** Frames spent re-aligning a jump target while rows around it take their real size. */
const HIGHLIGHT_SETTLE_FRAMES = 6;

/** `callback` behind an identity that never changes, for memoized children. */
function useStableCallback<Args extends unknown[]>(callback: (...args: Args) => void): (...args: Args) => void {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}

/**
 * A collapsed record can open without loading its full text in the page response.
 *
 * Memoized because a long conversation holds thousands of these: every prop
 * must keep its identity while the row it describes is unchanged.
 */
const TranscriptRow = memo(function TranscriptRow({
  entry,
  agent,
  sessionId,
  onTurn,
  highlighted,
  highlightRequest,
  partIndex,
  scrollTarget = true,
}: {
  entry: TranscriptEntry;
  agent: Agent;
  sessionId: string;
  onTurn: (turn: number, line?: number) => void;
  highlighted: boolean;
  highlightRequest: number;
  partIndex?: number;
  scrollTarget?: boolean;
}) {
  const row = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(!entry.collapsed);
  const [full, setFull] = useState<TranscriptEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const shown = full ?? entry;
  const role = TRANSCRIPT_KIND_LABELS[entry.kind];
  const needsFetch = expanded && entry.truncated && !full && !loading && !loadError;

  useEffect(() => {
    if (!needsFetch) return;
    setLoading(true);
    api.getTranscriptEntry(agent, sessionId, entry.index)
      .then((record) => {
        const part = partIndex == null ? null : record.parts?.[partIndex];
        if (partIndex != null && !part) throw new Error("This record changed. Reload the conversation.");
        setFull(part ? { ...record, ...part } : record);
      })
      .catch((problem: unknown) => setLoadError(errorMessage(problem)))
      .finally(() => setLoading(false));
  }, [needsFetch, agent, sessionId, entry.index, partIndex]);

  // A notification names one record, and that record is usually collapsed and
  // a long way down the conversation. Opening it and bringing it into view is
  // the whole point of following the notification, so the highlight drives
  // both rather than only painting a border on something off-screen.
  useEffect(() => {
    if (!highlighted) return;
    setExpanded(true);
  }, [highlighted, highlightRequest]);

  // Expansion and the full-text response both change the row's geometry.
  // Align its header after layout, keeping even a very tall record readable.
  useLayoutEffect(() => {
    if (!highlighted || !expanded || !scrollTarget) return;
    const node = row.current;
    const pane = node && scrollingParent(node);
    if (!node || !pane) return;
    const align = () => {
      const top = node.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
      if (Math.abs(top) >= 1) pane.scrollBy?.({ top, behavior: "instant" });
    };
    align();
    // Rows that were never on screen have an estimated height, and get their
    // real one only as the jump brings them near.
    let remaining = HIGHLIGHT_SETTLE_FRAMES;
    let frame = requestAnimationFrame(function settle() {
      align();
      if (--remaining > 0) frame = requestAnimationFrame(settle);
    });
    return () => cancelAnimationFrame(frame);
  }, [highlighted, highlightRequest, expanded, shown.text, loading, scrollTarget]);

  return (
    <div
      role="listitem"
      ref={row}
      className={`transcript-entry ${entry.kind}${entry.error ? " failed" : ""}${highlighted ? " highlighted" : ""}${expanded ? "" : " is-collapsed"}`}
      onClick={expanded ? undefined : (event) => {
        if ((event.target as Element).closest("button")) return;
        const selection = window.getSelection();
        if (selection?.isCollapsed === false && event.currentTarget.contains(selection.anchorNode)) return;
        setExpanded(true);
      }}
    >
      <div className="transcript-head">
        <button
          type="button"
          className="transcript-toggle"
          aria-label={`${expanded ? "Collapse" : "Expand"} ${role}${entry.label ? ` · ${entry.label}` : ""} · line ${entry.line}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <span className="transcript-chevron" aria-hidden="true" />
          <span className="transcript-role">{role}</span>
          {entry.label && <span className="transcript-label" title={entry.label}>{entry.label}</span>}
          {entry.sidechain && <span className="transcript-flag">subagent</span>}
          {entry.error && <span className="transcript-flag error">error</span>}
        </button>
        <span className="transcript-meta">
          {entry.chars != null && `${entry.chars.toLocaleString()} chars`}
          {entry.turn != null && (
            <>
              {" · "}
              <button type="button" onClick={() => onTurn(entry.turn!, entry.line)}>
                turn {entry.turn}
              </button>
            </>
          )}
          {" · "}line {entry.line}
          {partIndex != null && (entry.parts?.length ?? 0) > 1 && ` · block ${partIndex + 1}/${entry.parts!.length}`}
        </span>
      </div>
      {expanded ? (
        <>
          <TranscriptContent text={shown.text} incomplete={shown.truncated || Boolean(shown.unavailable)} />
          {shown.unavailable && <p className="transcript-load-error" role="status">The original text is unavailable; only a saved preview can be shown. Reload the conversation to recheck the source.</p>}
          {loading && <Spinner label="Reading the rest of this entry…" />}
          {shown.truncated && !loading && (
            <p className="transcript-truncation">
              Showing the first {Array.from(shown.text.replace(/…$/, '')).length.toLocaleString()} of{" "}
              {shown.chars?.toLocaleString() ?? "?"} characters.
            </p>
          )}
          {loadError && (
            <p className="transcript-load-error" role="alert">
              Could not read the rest of this entry: {loadError}{" "}
              <button type="button" onClick={() => setLoadError(null)}>Retry</button>
            </p>
          )}
        </>
      ) : (
        <p className="transcript-collapsed">{entry.text.split("\n")[0].slice(0, 140) || "—"}</p>
      )}
    </div>
  );
});

interface TranscriptRowData {
  entry: TranscriptEntry;
  partIndex: number | undefined;
}

/**
 * The session, read back as the conversation it was.
 *
 * Fetches its own data rather than taking it from `SessionWorkspace`: the
 * transcript is paged and independently scrolled, and threading four more
 * pieces of state through a component that already takes fifty props would
 * make both harder to follow.
 */
const PAGE_SIZE = 40;
/**
 * Records in one block of rows, which the browser skips as a whole while it is
 * off screen. Tracking thousands of rows one by one costs more than it saves.
 */
const RECORDS_PER_BLOCK = 40;
/** A collapsed row and the gap below it, in pixels, until a block is measured. */
const ESTIMATED_ROW_HEIGHT = 84;
/** The most records the backend serves at once. */
const JUMP_PAGE_SIZE = 200;

const TranscriptPanel = memo(function TranscriptPanel({
  session,
  modelUsage,
  unattributedModelTurns,
  enabled,
  onTurn,
  highlightLine,
  highlightTurn,
  highlightRequest,
}: {
  session: SessionSummary;
  modelUsage: ModelUsage[];
  unattributedModelTurns: number;
  enabled: boolean;
  onTurn: (turn: number) => void;
  highlightLine: number | null;
  highlightTurn: number | null;
  highlightRequest: number;
}) {
  const [page, setPage] = useState<TranscriptPage | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryGeneration, setRetryGeneration] = useState(0);
  const [searchText, setSearchText] = useState("");
  const [kindFilter, setKindFilter] = useState<TranscriptKind | "all">("all");

  const key = `${session.agent}:${session.id}`;
  useEffect(() => {
    // Visibility is only a reason to defer the first read. Once this cached
    // panel has loaded any page, returning to the tab must retain its pages,
    // filters, expanded entries, and scroll position.
    if (!enabled || page != null || entries.length > 0) return;
    let live = true;
    setLoading(true);
    setError(null);
    api.getTranscript(session.agent, session.id, 0)
      .then((first) => {
        if (!live) return;
        setPage(first);
        setEntries(first.entries);
      })
      .catch((problem: unknown) => live && setError(errorMessage(problem)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // Keyed on the session, not on the objects: a re-render must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, entries.length, key, page, retryGeneration]);

  const loadMore = (limit = PAGE_SIZE) => {
    if (!page?.hasMore || loading) return;
    setLoading(true);
    api.getTranscript(session.agent, session.id, entries.length, limit)
      .then((next) => {
        setPage(next);
        setEntries((current) => [...current, ...next.entries]);
      })
      .catch((problem: unknown) => setError(errorMessage(problem)))
      .finally(() => setLoading(false));
  };

  const retryTranscript = () => {
    if (entries.length && page?.hasMore) {
      setError(null);
      loadMore();
    } else {
      setRetryGeneration((current) => current + 1);
    }
  };

  const reloadTranscript = () => {
    setPage(null);
    setEntries([]);
    setError(null);
    setRetryGeneration((current) => current + 1);
  };

  // The named record can sit past the first page, and a page that was never
  // fetched cannot be scrolled to. Keep pulling pages until the line arrives
  // or the transcript runs out; landing the reader at the top of a long
  // conversation with nothing highlighted is the failure this avoids.
  const targetLine = highlightLine ?? (highlightTurn == null ? null : entries.find((entry) => entry.turn === highlightTurn)?.line ?? null);
  const highlightRequested = highlightLine != null || highlightTurn != null;
  const targetDescription = highlightLine != null ? `Log line ${highlightLine}` : `Turn ${highlightTurn}`;
  const highlightLoaded =
    targetLine != null && entries.some((entry) => entry.line === targetLine);
  useEffect(() => {
    if (!enabled || !highlightRequested || highlightLoaded || loading || error || !page?.hasMore) return;
    // Every page redraws the list, so reach a distant record in few of them.
    loadMore(JUMP_PAGE_SIZE);
    // loadMore is redefined on every render; depending on it would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, error, highlightRequested, highlightTurn, targetLine, highlightLoaded, loading, page?.hasMore]);

  const needle = searchText.trim().toLocaleLowerCase();
  const partRows = useRef(new WeakMap<TranscriptEntry, TranscriptRowData[]>());
  const rows = useMemo(() => entries.flatMap((entry) => {
    // A part's row object is new; keep it with its record so that loading
    // another page does not re-render the rows already on screen.
    const known = partRows.current.get(entry);
    if (known) return known;
    const made: TranscriptRowData[] = entry.parts?.length
      ? entry.parts.map((part, partIndex) => ({ entry: { ...entry, ...part }, partIndex }))
      : [{ entry, partIndex: undefined }];
    partRows.current.set(entry, made);
    return made;
  }), [entries]);
  const { visibleEntries, highlightedEntryHiddenByFilters } = useMemo(() => {
    let hidden = false;
    const visible = rows.filter(({ entry }) => {
      const matches = (kindFilter === "all" || entry.kind === kindFilter) &&
        (!needle || `${entry.label ?? ""}\n${entry.text}`.toLocaleLowerCase().includes(needle));
      const linked = targetLine != null && entry.line === targetLine;
      if (linked && !matches) hidden = true;
      return matches || linked;
    });
    return { visibleEntries: visible, highlightedEntryHiddenByFilters: hidden };
  }, [kindFilter, needle, rows, targetLine]);
  const firstHighlightedRow = targetLine == null ? undefined : visibleEntries.find(({ entry }) => entry.line === targetLine);
  const blocks = useMemo(() => {
    // Grouped by record rather than by position: a row that changed block when
    // a filter changed would be mounted again and lose its expanded text.
    const grouped = new Map<number, TranscriptRowData[]>();
    for (const row of visibleEntries) {
      const block = Math.floor(row.entry.index / RECORDS_PER_BLOCK);
      const rows = grouped.get(block);
      if (rows) rows.push(row);
      else grouped.set(block, [row]);
    }
    return [...grouped];
  }, [visibleEntries]);

  if (loading && !entries.length) return <Spinner label="Reading the conversation…" />;
  if (error && !entries.length) {
    return (
      <div className="transcript-error" role="alert">
        <p className="empty-inline">Could not read this conversation: {error}</p>
        <button type="button" onClick={retryTranscript}>Retry conversation</button>
      </div>
    );
  }
  if (!entries.length) {
    return <p className="empty-inline">This session recorded no messages.</p>;
  }

  return (
    <section className="transcript" aria-label="Session conversation">
      <header className="transcript-header">
        <div className="transcript-title">
          <span className="eyebrow">Conversation</span>
          <h2>{sessionName(session)}</h2>
          <ModelsUsed
            usage={modelUsage}
            unattributedTurns={unattributedModelTurns}
            compact
          />
        </div>
        {/* Injected content and tool results are entries here, so this count
            is larger than the number of messages exchanged. Saying "entries"
            rather than "messages" is the difference. */}
        <p>{visibleEntries.length} blocks shown · {entries.length} records loaded of {page?.total ?? entries.length}</p>
        <button type="button" className="quiet-action" onClick={reloadTranscript} disabled={loading}>Reload conversation</button>
      </header>
      <div className="transcript-tools" role="search">
        <label><span>Find in loaded entries</span><input type="search" value={searchText} onChange={(event) => setSearchText(event.target.value)} placeholder="Preview text or tool name" /></label>
        <label><span>Entry type</span><select value={kindFilter} onChange={(event) => setKindFilter(event.target.value as TranscriptKind | "all")}>
          <option value="all">All types</option>
          {Object.entries(TRANSCRIPT_KIND_LABELS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
        </select></label>
        <small>Search covers loaded previews and tool names. Text beyond a truncated preview is not searched. Load another page to include more records.</small>
      </div>
      {highlightedEntryHiddenByFilters && (
        <p className="callout transcript-filter-override" role="status">
          The linked record is shown even though it does not match the current conversation filters.
        </p>
      )}
      {error && (
        <p className="transcript-load-error" role="alert">
          Could not load the next page: {error}{" "}
          <button type="button" onClick={retryTranscript}>Retry</button>
        </p>
      )}
      {highlightRequested && !highlightLoaded && (
        <p className="callout" role="status">
          {page?.hasMore
            ? `Loading the linked record for ${targetDescription.toLowerCase()}…`
            : `${targetDescription} is not available in this conversation. The session may have changed, or the finding may refer to session metadata.`}
        </p>
      )}
      {visibleEntries.length ? <div className="transcript-list" role="list">
        {blocks.map(([block, blockRows]) => (
          <div
            key={block}
            role="presentation"
            className="transcript-block"
            style={{ containIntrinsicSize: `auto ${blockRows.length * ESTIMATED_ROW_HEIGHT}px` }}
          >
            {blockRows.map((row) => {
              const { entry, partIndex } = row;
              const highlighted = enabled && targetLine != null && entry.line === targetLine;
              return (
                <TranscriptRow
                  key={`${entry.index}:${partIndex ?? 'record'}`}
                  entry={entry}
                  agent={session.agent}
                  sessionId={session.id}
                  onTurn={onTurn}
                  highlighted={highlighted}
                  scrollTarget={row === firstHighlightedRow}
                  highlightRequest={highlighted ? highlightRequest : 0}
                  partIndex={partIndex}
                />
              );
            })}
          </div>
        ))}
      </div> : <p className="empty-inline">No loaded entries match these filters.</p>}
      {page?.hasMore && (
        <button type="button" className="load-more" onClick={() => loadMore()} disabled={loading}>
          {loading ? "Loading…" : `Load more (${(page.total - entries.length).toLocaleString()})`}
        </button>
      )}
    </section>
  );
});

/** Keep a small, in-memory LRU of visited chats so tab changes and recent
 * session switches do not discard pages, expanded records, or reading position.
 * Transcript content is never written to persistent storage. */
function TranscriptCache({
  session,
  modelUsage,
  unattributedModelTurns,
  enabled,
  onTurn,
  highlightLine,
  highlightTurn,
  highlightRequest,
}: {
  session: SessionSummary | null;
  modelUsage: ModelUsage[];
  unattributedModelTurns: number;
  enabled: boolean;
  onTurn: (turn: number) => void;
  highlightLine: number | null;
  highlightTurn: number | null;
  highlightRequest: number;
}) {
  const [visits, setVisits] = useState<TranscriptVisit[]>([]);
  const openTurn = useStableCallback(onTurn);
  useEffect(() => {
    if (!enabled || !session) return;
    const visit: TranscriptVisit = { session, modelUsage, unattributedModelTurns };
    const key = `${session.agent}:${session.id}`;
    setVisits((current) => [
      ...current.filter((item) => `${item.session.agent}:${item.session.id}` !== key),
      visit,
    ].slice(-4));
  }, [enabled, modelUsage, session, unattributedModelTurns]);

  return (
    <div id="chat-panel" className="workspace chat-cache" role="tabpanel" aria-labelledby="chat-tab" hidden={!enabled || !session}>
      {visits.map((visit) => {
        const isCurrent = session != null && sameSession(visit.session, session);
        return (
          <div className="transcript-session" key={`${visit.session.agent}:${visit.session.id}`} hidden={!isCurrent}>
            <TranscriptPanel
              key={`${visit.session.path}:${visit.session.sizeBytes}:${visit.session.lastActivity ?? ''}`}
              session={visit.session}
              modelUsage={visit.modelUsage}
              unattributedModelTurns={visit.unattributedModelTurns}
              enabled={enabled && isCurrent}
              onTurn={openTurn}
              highlightLine={isCurrent ? highlightLine : null}
              highlightTurn={isCurrent ? highlightTurn : null}
              highlightRequest={isCurrent ? highlightRequest : 0}
            />
          </div>
        );
      })}
    </div>
  );
}

function SessionWorkspace({
  activeView,
  detail,
  context,
  contextLoading,
  contextError,
  doctor,
  doctorLoading,
  lifecycle,
  lifecycleLoading,
  lifecycleItem,
  compactionDiff,
  compactionLoading,
  compactionLineNo,
  turnDiff,
  turnDiffLoading,
  pinnedTurn,
  onTogglePin,
  onPinTurn,
  sessions,
  leftTarget,
  rightTarget,
  crossSession,
  crossTurnInput,
  onSetCrossSession,
  onSetCrossTurnInput,
  residual,
  residualLoading,
  onRunResidual,
  measuredSessions,
  demoData,
  archive,
  archiveLoading,
  archiving,
  archiveRaw,
  onToggleArchiveRaw,
  onArchiveSelected,
  verifications,
  onVerifyEntry,
  exporting,
  exportOutcome,
  exportError,
  exportKeepSecrets,
  onToggleExportKeep,
  onExportSelected,
  onContributor,
  onCloseLifecycle,
  onRunDoctor,
  onTurn,
  onTranscriptTurn,
  onReturnToChat,
  onCompaction,
  onCloseCompaction,
  instructionFiles,
  instructionFilesLoading,
  onRunInstructionFiles,
  ghost,
  ghostLoading,
  onRunGhost,
  cost,
  costLoading,
  onRunCost,
  otherDetail,
  compareLoading,
  onCompareSession,
  liveFollow,
  onLiveFollow,
  transcriptHighlightLine,
  focusComposition,
  onCompositionFocused,
  onOpenContext,
}: {
  activeView: WorkspaceView;
  detail: SessionDetail;
  context: ContextDetail | null;
  contextLoading: boolean;
  contextError: string | null;
  doctor: DoctorReport | null;
  doctorLoading: boolean;
  lifecycle: LifecycleReport | null;
  lifecycleLoading: boolean;
  lifecycleItem: string | null;
  compactionDiff: CompactionDiff | null;
  compactionLoading: boolean;
  compactionLineNo: number | null;
  transcriptHighlightLine: number | null;
  turnDiff: TurnDiff | null;
  turnDiffLoading: boolean;
  pinnedTurn: number | null;
  onTogglePin: () => void;
  onPinTurn: (turn: number) => void;
  sessions: SessionSummary[];
  leftTarget: TurnTarget | null;
  rightTarget: TurnTarget | null;
  crossSession: { agent: Agent; id: string } | null;
  crossTurnInput: string;
  onSetCrossSession: (target: { agent: Agent; id: string } | null) => void;
  onSetCrossTurnInput: (value: string) => void;
  residual: ResidualReport | null;
  residualLoading: boolean;
  onRunResidual: () => void;
  measuredSessions: { current: Set<string> };
  demoData: boolean;
  archive: ArchiveHolding | null;
  archiveLoading: boolean;
  archiving: boolean;
  archiveRaw: boolean;
  onToggleArchiveRaw: (raw: boolean) => void;
  onArchiveSelected: () => void;
  verifications: Record<string, ArchiveVerification | "loading" | Error>;
  onVerifyEntry: (agent: Agent, id: string) => void;
  exporting: boolean;
  exportOutcome: ExportOutcome | null;
  exportError: string | null;
  exportKeepSecrets: boolean;
  onToggleExportKeep: (keep: boolean) => void;
  onExportSelected: () => void;
  onContributor: (item: string) => void;
  onCloseLifecycle: () => void;
  onRunDoctor: () => void;
  onTurn: (turn: number) => void;
  onTranscriptTurn: (turn: number, line?: number) => void;
  onReturnToChat: () => void;
  onCompaction: (lineNo: number) => void;
  onCloseCompaction: () => void;
  instructionFiles: InstructionFileReport | null;
  instructionFilesLoading: boolean;
  onRunInstructionFiles: () => void;
  ghost: TemporalGhost | null;
  ghostLoading: boolean;
  onRunGhost: () => void;
  cost: CostReport | null;
  costLoading: boolean;
  onRunCost: (pricingPath: string | null, forecastTurns: number | null) => void;
  otherDetail: SessionDetail | null;
  compareLoading: boolean;
  onCompareSession: (value: string) => void;
  liveFollow: boolean;
  onLiveFollow: (value: boolean) => void;
  focusComposition: boolean;
  onCompositionFocused: () => void;
  onOpenContext: () => void;
}) {
  const growth = Array.isArray(detail.growth) ? detail.growth : [];
  // The tab exists to answer where a session's context went, and opening it
  // with the answer missing made the reader ask for it every time. Keyed on the
  // session so returning to the tab is not a new question, and guarded on the
  // in-flight state so a slow reconstruction is not started twice. The set
  // itself lives in the parent, not here, because this component remounts on
  // every session switch -- see the comment beside its declaration in App.
  const sessionKey = `${detail.session.agent}:${detail.session.id}`;
  useEffect(() => {
    if (activeView !== "turns" || residualLoading || measuredSessions.current.has(sessionKey)) return;
    measuredSessions.current.add(sessionKey);
    onRunResidual();
  }, [activeView, onRunResidual, residualLoading, sessionKey, measuredSessions]);
  useEffect(() => {
    if (!focusComposition || activeView !== "turns" || !context) return;
    const heading = document.getElementById("composition-heading");
    if (!heading) return;
    heading.focus();
    onCompositionFocused();
  }, [activeView, context?.turn, focusComposition, onCompositionFocused]);
  const measuredTurns = growth.filter((point) => point.promptTokens != null);
  const selectedIndex = Math.max(
    0,
    measuredTurns.findIndex((point) => point.turn === context?.turn),
  );
  const peakUtilisation =
    detail.peakPromptTokens && detail.contextWindow
      ? detail.peakPromptTokens / detail.contextWindow
      : null;
  const [playing, setPlaying] = useState(false);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [budgetShare, setBudgetShare] = useState(50);

  return (
    <main className="workspace" aria-busy={contextLoading} hidden={activeView === "chat"}>
      <div id="overview-panel" className="workspace-section" role="tabpanel" aria-labelledby="overview-tab" hidden={activeView !== "overview"}>
      <header className="workspace-header">
        <div>
          <div className="title-line">
            <AgentMark agent={detail.session.agent} />
            <h1>{sessionName(detail.session)}</h1>
          </div>
          {/* The heading is the session; the line under it is where it ran.
              While the heading *was* the project these said the same thing
              twice, which is how a workspace could be open on the wrong
              session without anything on screen contradicting you. */}
          <p className="path" title={detail.session.project ?? detail.session.path}>
            {detail.session.project ?? detail.session.path}
          </p>
          <div className="session-tags">
            <span>default model: {detail.model ?? "not recorded"}</span>
            {detail.gitBranch && <span>branch: {detail.gitBranch}</span>}
            <span>{shortId(detail.session.id)}</span>
            {detail.session.threadRole.kind === "subagent" && (
              <span>subagent of {shortId(detail.session.threadRole.parent)}</span>
            )}
            {detail.source?.kind === "archive" && (
              <span>
                archive copy
                {detail.source.differsFromSource ? " · redacted" : ""}
              </span>
            )}
          </div>
        </div>
        {demoData ? (
          <div className="privacy-badge demo-badge">
            <span className="demo-dot" />
            Demo data
          </div>
        ) : (
          <div className="privacy-badge">
            <span className="privacy-dot" />
            Local only
          </div>
        )}
      </header>

      <section className="metrics">
        <Metric
          label="Largest prompt"
          value={formatTokens(detail.peakPromptTokens)}
          note={detail.peakTurn ? `at turn ${detail.peakTurn}` : "No usage recorded"}
          accent
        />
        <Metric
          label="Context used"
          value={formatPercent(peakUtilisation)}
          note={
            `${formatContextUsage(detail.peakPromptTokens, detail.contextWindow)} · session peak`
          }
        />
        <Metric
          label="Turns"
          value={`${detail.turnCount}`}
          note={`${detail.eventCount.toLocaleString()} events`}
        />
        <Metric
          label="Data coverage"
          value={formatPercent(detail.fidelity)}
          note={
            detail.unrecognisedEvents
              ? `${detail.unrecognisedEvents} unrecognised`
              : "Every event understood"
          }
        />
      </section>

      {context && <DiagnosticsRail context={context} doctor={doctor} detail={detail} onOpenContext={onOpenContext} />}

      <section className="panel timeline-panel" aria-labelledby="timeline-heading">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Context over time</span>
            <h2 id="timeline-heading">How this session grew</h2>
          </div>
          <div className="legend">
            <span><i className="legend-growth" /> prompt size</span>
            <span><i className="legend-compaction" /> compaction</span>
          </div>
        </div>
        <GrowthChart
          points={growth}
          selectedTurn={context?.turn ?? detail.peakTurn}
          onTurn={onTurn}
          selectedCompactionLineNo={compactionLineNo}
          onCompaction={onCompaction}
        />
        {measuredTurns.length > 0 && (
          <div className="turn-control">
            <label htmlFor="turn-range">
              Inspect turn <strong>{context?.turn ?? detail.peakTurn ?? "—"}</strong>
            </label>
            <input
              id="turn-range"
              type="range"
              min={0}
              max={Math.max(0, measuredTurns.length - 1)}
              value={selectedIndex}
              onChange={(event) => onTurn(measuredTurns[Number(event.target.value)].turn)}
            />
            <output aria-live="polite">
              {context ? `${context.totalTokens.toLocaleString()} tokens` : "Loading context"}
            </output>
            <button
              type="button"
              className={pinnedTurn == null ? "pin-turn" : "pin-turn pinned"}
              onClick={onTogglePin}
              aria-pressed={pinnedTurn != null}
              aria-label={
                pinnedTurn == null
                  ? "Pin this turn as the comparison baseline"
                  : `Unpin turn ${pinnedTurn}, the comparison baseline`
              }
            >
              {pinnedTurn == null ? "Pin as baseline" : `Baseline: turn ${pinnedTurn} ✕`}
            </button>
          </div>
        )}
        <ReplayControl
          detail={detail}
          currentTurn={context?.turn ?? detail.peakTurn}
          enabled={activeView === "overview"}
          playing={playing}
          onPlaying={setPlaying}
          onTurn={onTurn}
        />
      </section>

      <LiveMonitor detail={detail} context={context} live={liveFollow} onLive={onLiveFollow} />

      <section className="panel models-used-panel" aria-labelledby="models-used-heading">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Session metadata</span>
            <h2 id="models-used-heading">Models used</h2>
          </div>
          <p className="panel-total">
            {detail.modelUsage.length
              ? `${detail.modelUsage.length} recorded model${detail.modelUsage.length === 1 ? "" : "s"}`
              : "Not recorded"}
          </p>
        </div>
        <ModelsUsed usage={detail.modelUsage} unattributedTurns={detail.unattributedModelTurns} />
      </section>
      </div>

      <div id="diff-panel" className="workspace-section" role="tabpanel" aria-labelledby="diff-tab" hidden={activeView !== "diff"}>
      <TurnComparison
        diff={turnDiff}
        loading={turnDiffLoading}
        currentTurn={context?.turn ?? detail.peakTurn}
        onPinTurn={onPinTurn}
        leftTarget={leftTarget}
        rightTarget={rightTarget}
        sessions={sessions}
        crossSession={crossSession}
        crossTurnInput={crossTurnInput}
        onSetCrossSession={onSetCrossSession}
        onSetCrossTurnInput={onSetCrossTurnInput}
      />

      <CompactionAutopsy
        diff={compactionDiff}
        loading={compactionLoading}
        onClose={onCloseCompaction}
      />
      <ContextDiffBoard ghost={ghost} />
      <SessionComparePanel current={detail} other={otherDetail} sessions={sessions} loading={compareLoading} onSelect={onCompareSession} />
      </div>

      <div id="turns-panel" className="workspace-section" role="tabpanel" aria-labelledby="turns-tab" hidden={activeView !== "turns"}>
      {contextLoading && !context ? (
        <Spinner label="Reconstructing context…" />
      ) : context ? (
        <>
          <section className="panel selected-turn-summary" aria-label="Selected turn summary">
            <div><span className="eyebrow">Context · selected turn</span><strong>Turn {context.turn}</strong></div>
            <span>{formatContextUsage(context.totalTokens, context.contextWindow)} · {formatPercent(context.utilisation)} · {context.model ?? "model not recorded"}</span>
            <button type="button" className="quiet-action" onClick={onReturnToChat}>Return to conversation{transcriptHighlightLine != null ? ` · line ${transcriptHighlightLine}` : ""}</button>
          </section>
          <div className={contextLoading ? "context-grid refreshing" : "context-grid"}>
            <ContextComposition context={context} session={detail.session} />
            <Contributors
              context={context}
              selectedItem={lifecycleItem}
              onSelect={onContributor}
            />
          </div>
          <LifecyclePanel
            report={lifecycle}
            loading={lifecycleLoading}
            onClose={onCloseLifecycle}
          />
          <ContextDoctor
            turn={context.turn}
            report={doctor?.turn === context.turn ? doctor : null}
            loading={doctorLoading}
            onRun={onRunDoctor}
          />
          <SecurityDashboard doctor={doctor} loading={doctorLoading} onScan={onRunDoctor} />
          <UnloggedContext report={residual} loading={residualLoading} onRun={onRunResidual} />
          <EvidenceTools
            instructionFiles={instructionFiles}
            instructionFilesLoading={instructionFilesLoading}
            onRunInstructionFiles={onRunInstructionFiles}
            ghost={ghost}
            ghostLoading={ghostLoading}
            onRunGhost={onRunGhost}
            currentTurn={context.turn}
            pinnedTurn={pinnedTurn}
            onTogglePin={onTogglePin}
            cost={cost}
            costLoading={costLoading}
            onRunCost={onRunCost}
          />
          <TokenDiet
            context={context}
            cost={cost}
            excluded={excluded}
            onToggle={(id) => setExcluded((current) => {
              const next = new Set(current);
              if (next.has(id)) next.delete(id); else next.add(id);
              return next;
            })}
            budgetShare={budgetShare}
            onBudgetShare={setBudgetShare}
          />
          <SpendDashboard cost={cost} loading={costLoading} enabled={activeView === "turns"} onRun={onRunCost} />
        </>
      ) : (
        <p className="empty-inline">Context unavailable: {contextError ?? "This session has no reconstructable prompt turn."}</p>
      )}
      </div>

      <div id="evidence-panel" className="workspace-section" role="tabpanel" aria-labelledby="evidence-tab" hidden={activeView !== "evidence"}>
        <ArchivePanel
          holding={archive}
          loading={archiveLoading}
          selected={detail.session}
          archiving={archiving}
          archiveRaw={archiveRaw}
          onToggleRaw={onToggleArchiveRaw}
          onArchive={onArchiveSelected}
          verifications={verifications}
          onVerify={onVerifyEntry}
          demoData={demoData}
        />

        <ExportControl
          exporting={exporting}
          outcome={exportOutcome}
          error={exportError}
          archiveRoot={archive?.root ?? null}
          keepSecrets={exportKeepSecrets}
          onToggleKeep={onToggleExportKeep}
          onExport={onExportSelected}
          demoData={demoData}
        />
      </div>
    </main>
  );
}

const NOTIFICATION_RULES: Array<{
  id: NotificationRuleId;
  label: string;
  detail: string;
  unit?: string;
}> = [
  { id: 'contextPressure', label: 'Context pressure', detail: 'Context window utilization crosses a warning band.', unit: '%' },
  { id: 'promptSpike', label: 'Prompt spike', detail: 'A measured turn grows suddenly.', unit: 'tokens' },
  { id: 'toolErrorStreak', label: 'Tool-error streak', detail: 'The same tool and target fail repeatedly.', unit: 'failures' },
  { id: 'secretExposure', label: 'Secret exposure', detail: 'A new potential credential enters context.' },
  { id: 'formatDrift', label: 'Format drift', detail: 'An agent writes an event type ContextTrace has not seen.' },
  { id: 'compaction', label: 'Compaction', detail: 'The agent compacts its context.' },
  { id: 'contextDominance', label: 'Context dominance', detail: 'Alerts once per item when it reaches the token or share threshold.', unit: '%' },
  { id: 'residualStep', label: 'Hidden-context change', detail: 'Unlogged context changes materially.', unit: 'tokens' },
  { id: 'instructionDrift', label: 'Instruction drift', detail: 'The recorded size of an instruction changes within a session.' },
  { id: 'contextWaste', label: 'Context waste', detail: 'Duplicate or low-information content exceeds budget.', unit: 'tokens' },
  { id: 'costBudget', label: 'Cost budget', detail: 'Observed or projected session cost crosses the configured budget.', unit: 'USD' },
];

/**
 * What to say about OS delivery in one line.
 *
 * Not the raw permission: the notification plugin answers `granted` on Windows
 * whatever the truth is, so showing it alone told every user their toasts were
 * fine. Deliverability is the half of the answer that can be negative, so it
 * leads whenever it is.
 */
function osDeliveryLabel(status: NotificationStatus): string {
  switch (status.deliverability.state) {
    case 'ready':
      return status.osPermission === 'denied' ? 'denied' : status.osPermission === 'unknown' ? 'permission unknown' : 'ready';
    case 'unregistered':
      return 'app not installed';
    case 'unsupported':
      return 'unsupported';
  }
}

/**
 * One toast, on demand, reported as it happened.
 *
 * Waiting for one of eleven rules to fire is a poor way to answer "do OS
 * notifications reach me", and the feed could not answer it either while every
 * send was recorded as delivered. This is the falsifiable version: press it,
 * and either a toast appears and this says so, or it names the reason none did.
 */
function NotificationDeliveryTest() {
  const [result, setResult] = useState<TestNotificationResult | null>(null);
  const [sending, setSending] = useState(false);
  return (
    <div className='notification-delivery-test'>
      <button
        type='button'
        disabled={sending}
        onClick={() => {
          setSending(true);
          setResult(null);
          api.sendTestNotification()
            .then(setResult)
            .catch((error: unknown) => setResult({
              delivered: false,
              reason: errorMessage(error),
              deliverability: { state: 'unsupported' },
            }))
            .finally(() => setSending(false));
        }}
      >
        {sending ? 'Sending…' : 'Send test notification'}
      </button>
      {result && (
        <p className={result.delivered ? 'delivery-result' : 'delivery-result failed'} role='status'>
          {result.delivered
            ? 'Notification submitted to the operating system. If nothing appeared, check your notification settings and Focus mode.'
            : result.reason ?? 'No notification was sent.'}
        </p>
      )}
    </div>
  );
}

function NotificationCenter({
  open,
  settingsOpen,
  loading,
  page,
  settings,
  status,
  error,
  onClose,
  onToggleSettings,
  onSettings,
  onRetrySettings,
  onSelect,
  onReadAll,
  onDismiss,
  onClear,
  onLoadMore,
}: {
  open: boolean;
  settingsOpen: boolean;
  loading: boolean;
  page: NotificationPage | null;
  settings: NotificationSettings | null;
  status: NotificationStatus | null;
  error: string | null;
  onClose: () => void;
  onToggleSettings: () => void;
  onSettings: (settings: NotificationSettings) => void;
  onRetrySettings: () => void;
  onSelect: (notification: NotificationRecord) => void;
  onReadAll: () => void;
  onDismiss: (id: string) => void;
  onClear: () => void;
  onLoadMore: () => void;
}) {
  const drawerRef = useRef<HTMLElement | null>(null);
  useModalFocusTrap(open, drawerRef, onClose);
  if (!open) return null;
  const notifications = page?.notifications ?? [];
  // The missing-settings arm below prints its own copy of `error`, so the
  // shared banner would otherwise duplicate the same sentence on screen.
  const settingsMissing = settingsOpen && !settings;
  return (
    <>
      <button className='notification-scrim' type='button' tabIndex={-1} aria-label='Close notifications' onClick={onClose} />
      <aside ref={drawerRef} className='notification-drawer' role='dialog' aria-modal='true' aria-label='Notifications'>
        <header className='notification-drawer-header'>
          <div>
            <span className='eyebrow'>Local activity</span>
            <h2>Notifications</h2>
          </div>
          <div className='notification-header-actions'>
            <button type='button' className='notification-settings-toggle' data-modal-initial-focus onClick={onToggleSettings} aria-pressed={settingsOpen}>
              <span aria-hidden='true'>⚙</span>
              <span>Settings</span>
            </button>
            <button type='button' onClick={onClose} aria-label='Close notification drawer'>×</button>
          </div>
        </header>

        {/* Above both branches: a settings failure used to report itself on the
            feed, which is the screen the reader was trying to leave. The
            missing-settings arm shows this same string itself, so it is
            skipped here to avoid printing it twice. */}
        {error && !settingsMissing && <p className='notification-feed-error' role='alert'>{error}</p>}

        {settingsOpen ? (settings ? (
          <div className='notification-settings'>
            <label className='notification-master-toggle'>
              <span><strong>Monitor live sessions</strong><small>Reads changed local logs while ContextTrace is open.</small></span>
              <input
                type='checkbox'
                checked={settings.enabled}
                onChange={(event) => onSettings({ ...settings, enabled: event.target.checked, onboardingComplete: true })}
              />
            </label>
            <div className='notification-health' role='status'>
              <i className={status?.monitoring ? 'healthy' : ''} />
              <span>{status?.monitoring ? 'Monitoring' : 'Not monitoring'}</span>
              <small>OS: {status ? osDeliveryLabel(status) : 'unknown'}</small>
            </div>
            {status?.osPermission === 'denied' && (
              <p className='notification-permission-note'>OS permission is denied. Feed entries will still be recorded.</p>
            )}
            {status?.obstacle && (
              <p className='notification-permission-note danger'>
                <strong>OS notifications cannot be delivered from this build.</strong> {status.obstacle}
              </p>
            )}
            {status?.error && <p className='notification-permission-note danger'>{status.error}</p>}
            <NotificationDeliveryTest />
            <label className='notification-master-toggle compact'>
              <span><strong>Subagent OS alerts</strong><small>Subagent findings always remain available in the feed.</small></span>
              <input
                type='checkbox'
                checked={settings.subagentOsNotifications}
                onChange={(event) => onSettings({ ...settings, subagentOsNotifications: event.target.checked })}
              />
            </label>
            <div className='notification-rule-list'>
              {NOTIFICATION_RULES.map((rule) => {
                const value = settings.rules[rule.id];
                return (
                  <div className='notification-rule' key={rule.id}>
                    <div><strong>{rule.label}</strong><small>{rule.detail}</small></div>
                    <select
                      aria-label={`${rule.label} delivery`}
                      value={value.delivery}
                      onChange={(event) => onSettings({
                        ...settings,
                        rules: {
                          ...settings.rules,
                          [rule.id]: { ...value, delivery: event.target.value as NotificationDelivery },
                        },
                      })}
                    >
                      <option value='off'>Off</option>
                      <option value='feed'>Feed</option>
                      <option value='feedAndOs'>Feed + OS</option>
                    </select>
                    {rule.unit && (
                      <label className='notification-threshold'>
                        <input
                          type='number'
                          min='0'
                          aria-label={`${rule.label} threshold`}
                          value={rule.id === 'costBudget' ? settings.costBudgetUsd ?? '' : value.threshold ?? ''}
                          placeholder='Not set'
                          onChange={(event) => {
                            const threshold = event.target.value === '' ? null : Number(event.target.value);
                            onSettings(rule.id === 'costBudget'
                              ? { ...settings, costBudgetUsd: threshold, rules: { ...settings.rules, costBudget: { ...value, threshold } } }
                              : { ...settings, rules: { ...settings.rules, [rule.id]: { ...value, threshold } } });
                          }}
                        />
                        <span>{rule.unit}</span>
                      </label>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className='notification-settings notification-settings-missing' role='status'>
            <strong>These settings could not be read</strong>
            <p>{error ?? 'The desktop bridge did not answer.'}</p>
            <button type='button' onClick={onRetrySettings}>Retry loading settings</button>
          </div>
        )) : (
          <div className='notification-feed'>
            <div className='notification-feed-tools'>
              <span>{page?.unreadCount ?? 0} unread</span>
              <button type='button' onClick={onReadAll} disabled={!page?.unreadCount}>Mark all read</button>
              <button type='button' onClick={onClear} disabled={!notifications.length}>Clear history</button>
            </div>
            {loading && !notifications.length ? <Spinner label='Loading notifications…' /> : notifications.length ? (
              <ol className='notification-list'>
                {notifications.map((notification) => (
                  <li key={notification.id} className={`${notification.severity} ${notification.readAt ? 'read' : 'unread'}`}>
                    <button className='notification-card' type='button' onClick={() => onSelect(notification)}>
                      <span className='notification-severity' aria-hidden='true' />
                      <span className='notification-copy'>
                        <span className='notification-title-line'>
                          <strong>{notification.title}</strong>
                          {notification.catchUp && <em>catch-up</em>}
                          {notification.osDelivery.status === 'delivered' && <em className='os-delivered'>OS sent</em>}
                          {notification.osDelivery.status === 'failed' && (
                            <em className='os-failed' title={notification.osDelivery.reason}>OS failed</em>
                          )}
                        </span>
                        <span>{notification.description}</span>
                        <small>
                          {projectName(notification.location.project)} · {shortId(notification.location.sessionId)}
                          {notification.location.turn != null ? ` · turn ${notification.location.turn}` : ''}
                          {' · '}{formatActivity(notification.occurredAt)} · {notification.confidence}
                        </small>
                        {notification.osDelivery.status === 'failed' && (
                          <small className='notification-os-reason'>No OS notification: {notification.osDelivery.reason}</small>
                        )}
                      </span>
                    </button>
                    <button type='button' className='notification-dismiss' onClick={() => onDismiss(notification.id)} aria-label={`Dismiss ${notification.title}`}>×</button>
                  </li>
                ))}
              </ol>
            ) : (
              <div className='notification-empty'><strong>No notifications yet</strong><span>New findings from monitored sessions will appear here.</span></div>
            )}
            {page?.nextCursor && <button className='notification-load-more' type='button' onClick={onLoadMore} disabled={loading}>{loading ? 'Loading…' : 'Load older'}</button>}
          </div>
        )}
      </aside>
    </>
  );
}

function NotificationOnboarding({
  settings,
  onDecision,
}: {
  settings: NotificationSettings;
  onDecision: (enabled: boolean) => void;
}) {
  const onboardingRef = useRef<HTMLElement | null>(null);
  useModalFocusTrap(
    !settings.onboardingComplete,
    onboardingRef,
    () => onDecision(false),
  );
  if (settings.onboardingComplete) return null;
  return (
    <div className='notification-onboarding-backdrop'>
      <section ref={onboardingRef} className='notification-onboarding' role='dialog' aria-modal='true' aria-labelledby='notification-onboarding-title' tabIndex={-1}>
        <span className='notification-onboarding-icon' aria-hidden='true'>♢</span>
        <span className='eyebrow'>Optional · local only</span>
        <h2 id='notification-onboarding-title'>Know when a session needs attention</h2>
        <p>ContextTrace can watch changed Codex and Claude Code logs while this app is open, keep a 30-day activity feed, and surface actionable OS alerts.</p>
        <ul>
          <li>Existing sessions are baselined silently.</li>
          <li>Notification text never includes prompts, tool output, secrets, or full paths.</li>
          <li>Cost alerts download public model prices; session contents stay local.</li>
        </ul>
        <div>
          <button type='button' className='primary' data-modal-initial-focus onClick={() => onDecision(true)}>Enable monitoring</button>
          <button type='button' onClick={() => onDecision(false)}>Not now</button>
        </div>
      </section>
    </div>
  );
}

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 620;
const SIDEBAR_DEFAULT = 250;

function storedSidebarWidth(): number {
  const stored = Number(window.localStorage.getItem("ct.sidebarWidth"));
  // A stored value out of range would restore a panel the reader cannot see or
  // cannot get past, so it is discarded rather than clamped into something they
  // never chose.
  return Number.isFinite(stored) && stored >= SIDEBAR_MIN && stored <= SIDEBAR_MAX
    ? stored
    : SIDEBAR_DEFAULT;
}

function storedSidebarCollapsed(): boolean {
  return window.localStorage.getItem("ct.sidebarCollapsed") === "true";
}

export default function App() {
  // Without the desktop bridge every panel below is filled from `demo.ts`.
  // A tool that argues for evidence over invention cannot render invented
  // sessions in the same chrome as a real read, so this drives a label on
  // every surface those figures reach.
  const demoData = api.isDemoData();
  const [startup, setStartup] = useState<StartupSummary | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [hasMoreSessions, setHasMoreSessions] = useState(false);
  const [selected, setSelected] = useState<SessionKey | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailFor, setDetailFor] = useState<SessionKey | null>(null);
  const [context, setContext] = useState<ContextDetail | null>(null);
  const [activeView, setActiveView] = useState<WorkspaceView>("overview");
  const [focusComposition, setFocusComposition] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [sidebarWidth, setSidebarWidth] = useState(storedSidebarWidth);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(storedSidebarCollapsed);
  const [resizing, setResizing] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window.matchMedia === "function" && window.matchMedia("(max-width: 700px)").matches,
  );
  const sidebarRef = useRef<HTMLElement | null>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement | null>(null);
  const pendingSessionFocus = useRef<string | null>(null);
  const mobileSidebarWasOpen = useRef(false);
  const mobileSidebarOpen = isMobileViewport && !sidebarCollapsed;

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 700px)");
    const update = () => setIsMobileViewport(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);

  const applySidebarWidth = useCallback((width: number) => {
    const clamped = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(width)));
    setSidebarWidth(clamped);
    window.localStorage.setItem("ct.sidebarWidth", String(clamped));
  }, []);
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      window.localStorage.setItem("ct.sidebarCollapsed", String(next));
      return next;
    });
  }, []);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteActiveIndex, setPaletteActiveIndex] = useState(0);
  const [agentFilter, setAgentFilter] = useState<AgentFilter>("all");
  const [searchMode, setSearchMode] = useState<SearchMode>("sessions");
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>({ kind: "any" });
  const [showSubagents, setShowSubagents] = useState(false);
  const [projectOptions, setProjectOptions] = useState<ProjectOption[]>([]);
  const [resumeTarget, setResumeTarget] = useState<SessionSummary | null>(null);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [memoryHits, setMemoryHits] = useState<MemoryHit[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingContext, setLoadingContext] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [loadingDoctor, setLoadingDoctor] = useState(false);
  const [lifecycle, setLifecycle] = useState<LifecycleReport | null>(null);
  const [lifecycleItem, setLifecycleItem] = useState<string | null>(null);
  const [loadingLifecycle, setLoadingLifecycle] = useState(false);
  const [compactionDiff, setCompactionDiff] = useState<CompactionDiff | null>(null);
  const [compactionLineNo, setCompactionLineNo] = useState<number | null>(null);
  const [loadingCompaction, setLoadingCompaction] = useState(false);
  const [pinnedTurn, setPinnedTurn] = useState<number | null>(null);
  const [turnDiff, setTurnDiff] = useState<TurnDiff | null>(null);
  const [loadingTurnDiff, setLoadingTurnDiff] = useState(false);
  // Measured over the whole session, so unlike the doctor report this survives
  // moving the selected turn and is cleared only when the session changes.
  const [residual, setResidual] = useState<ResidualReport | null>(null);
  const [loadingResidual, setLoadingResidual] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRoots, setShowRoots] = useState(false);
  /** Whether the workspace is showing the corpus instead of one session. */
  // The app opens on the whole corpus rather than on one session, because
  // "what happened across everything" is the question you have before you know
  // which session to look at. The sweep behind it is cached to disk, so this
  // costs a read rather than a rescan on every launch.
  const [destination, setDestination] = useState<"corpus" | "session" | "config">("corpus");
  const corpusOpen = destination === "corpus";
  const sessionOpen = destination === "session";
  // Config stays mounted once visited, so unsaved edits survive a trip to a
  // session and back.
  const [configVisited, setConfigVisited] = useState(false);
  const [configRequest, setConfigRequest] = useState<ConfigRequest>({ folder: null, focusPath: null, request: 0 });
  const openConfig = useCallback<OpenConfig>((folder, focusPath = null) => {
    setConfigVisited(true);
    setDestination("config");
    if (folder || focusPath) {
      setConfigRequest((current) => ({ folder, focusPath, request: current.request + 1 }));
    }
  }, []);
  // Which session the turn-comparison panel's right side names, when it is
  // not the currently open session's own slider turn. `crossTurnInput` stays
  // a string rather than a number so the field can sit empty mid-edit
  // without snapping to 0, which would silently ask to compare against turn
  // zero -- a request no session can answer.
  const [crossSession, setCrossSession] = useState<{ agent: Agent; id: string } | null>(null);
  const [crossTurnInput, setCrossTurnInput] = useState("");
  const [archive, setArchive] = useState<ArchiveHolding | null>(null);
  const [loadingArchive, setLoadingArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveRaw, setArchiveRaw] = useState(false);
  const [verifications, setVerifications] = useState<
    Record<string, ArchiveVerification | "loading" | Error>
  >({});
  const [exporting, setExporting] = useState(false);
  const [exportOutcome, setExportOutcome] = useState<ExportOutcome | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  // Redaction is the default here even though `ct export`'s is not; see
  // `ExportControl` for why the destination changes the answer.
  const [exportKeepSecrets, setExportKeepSecrets] = useState(false);
  const [instructionFiles, setInstructionFiles] = useState<InstructionFileReport | null>(null);
  const [instructionFilesLoading, setInstructionFilesLoading] = useState(false);
  const [ghost, setGhost] = useState<TemporalGhost | null>(null);
  const [ghostLoading, setGhostLoading] = useState(false);
  const [cost, setCost] = useState<CostReport | null>(null);
  const [costLoading, setCostLoading] = useState(false);
  const [liveFollow, setLiveFollow] = useState(false);
  const [compareDetail, setCompareDetail] = useState<SessionDetail | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [notificationDrawerOpen, setNotificationDrawerOpen] = useState(false);
  const [notificationSettingsOpen, setNotificationSettingsOpen] = useState(false);
  const [notificationSettings, setNotificationSettings] = useState<NotificationSettings | null>(null);
  const [notificationStatus, setNotificationStatus] = useState<NotificationStatus | null>(null);
  const [notificationPage, setNotificationPage] = useState<NotificationPage | null>(null);
  const [notificationLoading, setNotificationLoading] = useState(false);
  const [notificationError, setNotificationError] = useState<string | null>(null);
  // The line is meaningless without the session it was found in: line 191 of
  // another conversation is a different record, and a highlight left pointing
  // at it would send the transcript paging through a session nobody asked
  // about. Keeping the two together lets the render gate on identity.
  const [notificationHighlight, setNotificationHighlight] = useState<
    { agent: Agent; id: string; line: number | null; turn?: number | null; request: number } | null
  >(null);
  const recordNavigationRequest = useRef(0);
  const sessionRequest = useRef(0);
  const turnRequest = useRef(0);
  const doctorRequest = useRef(0);
  const lifecycleRequest = useRef(0);
  const compactionRequest = useRef(0);
  const turnDiffRequest = useRef(0);
  const residualRequest = useRef(0);
  // Lives here rather than inside SessionWorkspace: that panel remounts on
  // every session switch (detail is nulled out while the next one loads), so
  // a ref kept there would forget a session was already measured the moment
  // its own unmount happened to intervene. Keeping the memory at the level
  // that survives a session switch makes "already measured" a fact about the
  // session, not a fact about how long the panel that asked has stayed mounted.
  const measuredSessions = useRef<Set<string>>(new Set());
  const catalogRequest = useRef(0);
  const archiveRequest = useRef(0);
  const instructionRequest = useRef(0);
  const ghostRequest = useRef(0);
  const costRequest = useRef(0);
  const compareRequest = useRef(0);
  const notificationRequest = useRef(0);
  const paletteRef = useRef<HTMLElement | null>(null);
  const paletteInputRef = useRef<HTMLInputElement | null>(null);
  const paletteActionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const palettePreviousFocus = useRef<HTMLElement | null>(null);
  const paletteWasOpen = useRef(false);
  const appContentRef = useRef<HTMLDivElement | null>(null);
  const onboardingOpen = notificationSettings != null && !notificationSettings.onboardingComplete;
  const modalOpen = onboardingOpen || notificationDrawerOpen || paletteOpen || resumeTarget != null;

  useEffect(() => {
    if (!mobileSidebarOpen) {
      if (mobileSidebarWasOpen.current && !modalOpen) sidebarToggleRef.current?.focus();
      mobileSidebarWasOpen.current = false;
      return;
    }
    if (modalOpen) return;
    mobileSidebarWasOpen.current = true;
    sidebarRef.current?.querySelector<HTMLInputElement>(".search-box input")?.focus();
    const trapSidebarFocus = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setSidebarCollapsed(true);
        return;
      }
      if (event.key !== "Tab" || !sidebarRef.current) return;
      const focusable = Array.from(sidebarRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]',
      )).filter((element) => !element.closest("[hidden]"));
      if (!focusable.length) {
        event.preventDefault();
        sidebarRef.current.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !sidebarRef.current.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !sidebarRef.current.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", trapSidebarFocus);
    return () => document.removeEventListener("keydown", trapSidebarFocus);
  }, [mobileSidebarOpen, modalOpen]);

  useEffect(() => {
    if (mobileSidebarOpen && modalOpen) setSidebarCollapsed(true);
  }, [mobileSidebarOpen, modalOpen]);

  useEffect(() => {
    const content = appContentRef.current;
    if (!content) return;
    if (modalOpen) {
      content.setAttribute("inert", "");
    } else {
      content.removeAttribute("inert");
    }
  }, [modalOpen]);

  const openPalette = useCallback(() => {
    if (notificationDrawerOpen || onboardingOpen) return;
    if (!paletteOpen && document.activeElement instanceof HTMLElement) {
      const active = document.activeElement;
      palettePreviousFocus.current = mobileSidebarOpen && sidebarRef.current?.contains(active)
        ? sidebarToggleRef.current
        : active;
    }
    setPaletteOpen(true);
    setPaletteQuery("");
    setPaletteActiveIndex(0);
  }, [mobileSidebarOpen, notificationDrawerOpen, onboardingOpen, paletteOpen]);

  const closePalette = useCallback(() => {
    setPaletteOpen(false);
    setPaletteQuery("");
    setPaletteActiveIndex(0);
  }, []);

  useEffect(() => {
    if (paletteOpen) {
      paletteWasOpen.current = true;
      paletteInputRef.current?.focus();
      return;
    }
    if (!paletteWasOpen.current) return;
    paletteWasOpen.current = false;
    const previous = palettePreviousFocus.current;
    palettePreviousFocus.current = null;
    if (previous && document.contains(previous) && !previous.closest("[hidden], [inert]")) {
      previous.focus();
    } else {
      sidebarToggleRef.current?.focus();
    }
  }, [paletteOpen]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (resumeTarget) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !notificationDrawerOpen && !onboardingOpen) {
        event.preventDefault();
        openPalette();
      } else if (event.key === "Escape" && paletteOpen) {
        closePalette();
      } else if (event.key === 'Escape' && notificationDrawerOpen) {
        setNotificationDrawerOpen(false);
      } else if (!event.ctrlKey && !event.metaKey && !event.altKey && /^[1-5]$/.test(event.key) && sessionOpen && sameSession(detailFor, selected)) {
        const target = event.target;
        const typing = target instanceof HTMLElement && (
          target.isContentEditable ||
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement
        );
        if (!typing && !paletteOpen && !notificationDrawerOpen && !onboardingOpen) {
          event.preventDefault();
          setActiveView(WORKSPACE_VIEWS[Number(event.key) - 1].id);
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closePalette, sessionOpen, detailFor, notificationDrawerOpen, onboardingOpen, openPalette, paletteOpen, selected, resumeTarget]);

  // Recomputed when the agent, subagent, or search filter changes, so the
  // count beside an option always describes what selecting it would actually
  // show against the session list on screen right now, including whatever
  // the search box has already narrowed away.
  useEffect(() => {
    if (typeof api.listProjects !== "function") return;
    let cancelled = false;
    api.listProjects(agentFilter === "all" ? undefined : agentFilter, searchMode === "sessions" ? debouncedQuery : "", showSubagents)
      .then((options) => { if (!cancelled) setProjectOptions(options); })
      .catch((loadError) => {
        // Keep whatever options are already on screen rather than emptying
        // the dropdown: "All projects" plus nothing else is indistinguishable
        // from "you genuinely have one project," so silently clearing the
        // list on a backend failure would misreport the failure as a fact
        // about the user's data instead of surfacing it as an error.
        if (!cancelled) setError(errorMessage(loadError));
      });
    return () => { cancelled = true; };
  }, [agentFilter, debouncedQuery, searchMode, showSubagents]);

  const refreshSessions = useCallback(
    async (forceRefresh = false) => {
      const request = ++catalogRequest.current;
      setLoadingSessions(true);
      setLoadingMore(false);
      setError(null);
      try {
        const page = await api.searchSessions(
          agentFilter === "all" ? undefined : agentFilter,
          searchMode === "sessions" ? debouncedQuery : "",
          0,
          200,
          forceRefresh,
          projectFilter,
          showSubagents,
        );
        if (request !== catalogRequest.current) return;
        setSessions(page.sessions);
        setSessionTotal(page.total);
        setHasMoreSessions(page.hasMore);
      } catch (loadError) {
        if (request === catalogRequest.current) setError(errorMessage(loadError));
      } finally {
        if (request === catalogRequest.current) setLoadingSessions(false);
      }
    },
    [agentFilter, debouncedQuery, projectFilter, searchMode, showSubagents],
  );

  const loadMoreSessions = useCallback(async () => {
    if (loadingMore || !hasMoreSessions) return;
    const request = ++catalogRequest.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await api.searchSessions(
        agentFilter === "all" ? undefined : agentFilter,
        searchMode === "sessions" ? debouncedQuery : "",
        sessions.length,
        200,
        false,
        projectFilter,
        showSubagents,
      );
      if (request !== catalogRequest.current) return;
      setSessions((current) => {
        const existing = new Set(current.map((session) => `${session.agent}:${session.id}`));
        return [
          ...current,
          ...page.sessions.filter(
            (session) => !existing.has(`${session.agent}:${session.id}`),
          ),
        ];
      });
      setSessionTotal(page.total);
      setHasMoreSessions(page.hasMore);
    } catch (loadError) {
      if (request === catalogRequest.current) setError(errorMessage(loadError));
    } finally {
      if (request === catalogRequest.current) setLoadingMore(false);
    }
  }, [
    agentFilter,
    debouncedQuery,
    hasMoreSessions,
    loadingMore,
    projectFilter,
    searchMode,
    sessions.length,
    showSubagents,
  ]);

  useEffect(() => {
    api.getStartup().then(setStartup).catch((loadError) => setError(errorMessage(loadError)));
  }, []);

  const loadNotificationPage = useCallback(async (append = false) => {
    if (typeof api.listNotifications !== 'function') return;
    const request = ++notificationRequest.current;
    const cursor = append ? notificationPage?.nextCursor ?? null : null;
    if (append && !cursor) return;
    setNotificationLoading(true);
    setNotificationError(null);
    try {
      const page = await api.listNotifications(cursor, 30, false);
      if (request !== notificationRequest.current) return;
      setNotificationPage((current) => append && current ? {
        notifications: [
          ...current.notifications,
          ...page.notifications.filter((candidate) => !current.notifications.some((item) => item.id === candidate.id)),
        ],
        nextCursor: page.nextCursor,
        unreadCount: page.unreadCount,
      } : page);
    } catch (loadError) {
      if (request === notificationRequest.current) setNotificationError(errorMessage(loadError));
    } finally {
      if (request === notificationRequest.current) setNotificationLoading(false);
    }
  }, [notificationPage?.nextCursor]);

  useEffect(() => {
    if (
      typeof api.getNotificationSettings !== 'function' ||
      typeof api.getNotificationStatus !== 'function'
    ) return;
    let cancelled = false;
    // Settled independently rather than as one Promise.all: these three are
    // unrelated reads, and joining them meant a single malformed payload blanked
    // all three. That is how an invalid status left the settings panel rendering
    // nothing at all when its button was pressed.
    const apply = <T,>(
      load: Promise<T>,
      accept: (value: T) => void,
    ) => load
      .then((value) => { if (!cancelled) accept(value); })
      .catch((loadError) => { if (!cancelled) setNotificationError(errorMessage(loadError)); });

    void apply(api.getNotificationSettings(), setNotificationSettings);
    void apply(api.getNotificationStatus(), setNotificationStatus);
    if (typeof api.listNotifications === 'function') {
      void apply(api.listNotifications(null, 30, false), setNotificationPage);
    }
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (typeof api.listenForNotificationUpdates !== 'function') return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    api.listenForNotificationUpdates(() => { void loadNotificationPage(false); })
      .then((next) => { if (disposed) next(); else unlisten = next; })
      .catch((loadError) => { if (!disposed) setNotificationError(errorMessage(loadError)); });
    return () => { disposed = true; unlisten?.(); };
  }, [loadNotificationPage]);

  const saveNotificationSettings = useCallback(async (settings: NotificationSettings) => {
    setNotificationSettings(settings);
    setNotificationError(null);
    if (typeof api.updateNotificationSettings !== 'function') return;
    try {
      const saved = await api.updateNotificationSettings(settings);
      setNotificationSettings(saved);
      if (typeof api.getNotificationStatus === 'function') {
        setNotificationStatus(await api.getNotificationStatus());
      }
    } catch (saveError) {
      setNotificationError(errorMessage(saveError));
      if (typeof api.getNotificationSettings === 'function') {
        try { setNotificationSettings(await api.getNotificationSettings()); } catch { /* retain the actionable save error */ }
      }
    }
  }, []);

  const retryNotificationSettings = useCallback(async () => {
    if (typeof api.getNotificationSettings !== 'function') return;
    setNotificationError(null);
    try {
      setNotificationSettings(await api.getNotificationSettings());
    } catch (loadError) {
      setNotificationError(errorMessage(loadError));
    }
  }, []);

  const markAllNotificationsRead = useCallback(async () => {
    const readAt = new Date().toISOString();
    setNotificationPage((current) => current ? {
      ...current,
      unreadCount: 0,
      notifications: current.notifications.map((item) => ({ ...item, readAt: item.readAt ?? readAt })),
    } : current);
    try {
      if (typeof api.markNotificationsRead === 'function') await api.markNotificationsRead(null);
    } catch (readError) {
      setNotificationError(errorMessage(readError));
      await loadNotificationPage(false);
    }
  }, [loadNotificationPage]);

  const dismissFeedNotification = useCallback(async (id: string) => {
    setNotificationPage((current) => current ? {
      ...current,
      notifications: current.notifications.filter((item) => item.id !== id),
      unreadCount: Math.max(0, current.unreadCount - (current.notifications.some((item) => item.id === id && !item.readAt) ? 1 : 0)),
    } : current);
    try {
      if (typeof api.dismissNotification === 'function') await api.dismissNotification(id);
    } catch (dismissError) {
      setNotificationError(errorMessage(dismissError));
      await loadNotificationPage(false);
    }
  }, [loadNotificationPage]);

  const clearFeed = useCallback(async () => {
    if (!window.confirm('Clear visible notification history? Monitoring baselines and deduplication will be preserved.')) return;
    try {
      if (typeof api.clearNotificationHistory === 'function') await api.clearNotificationHistory();
      setNotificationPage({ notifications: [], nextCursor: null, unreadCount: 0 });
    } catch (clearError) {
      setNotificationError(errorMessage(clearError));
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const memorySearch = Object.prototype.hasOwnProperty.call(api, "searchMemory") ? api.searchMemory : null;
    if (searchMode !== "content" || demoData || !debouncedQuery || typeof memorySearch !== "function") {
      setMemoryHits([]);
      setMemoryLoading(false);
      setMemoryError(null);
      return;
    }
    let cancelled = false;
    setMemoryLoading(true);
    setMemoryError(null);
    Promise.resolve(memorySearch!(agentFilter === "all" ? undefined : agentFilter, debouncedQuery, 50))
      .then((hits) => { if (!cancelled) setMemoryHits(Array.isArray(hits) ? hits : []); })
      .catch((problem: unknown) => {
        if (cancelled) return;
        setMemoryHits([]);
        setMemoryError(errorMessage(problem));
      })
      .finally(() => { if (!cancelled) setMemoryLoading(false); });
    return () => { cancelled = true; };
  }, [agentFilter, debouncedQuery, demoData, searchMode]);

  useEffect(() => {
    refreshSessions();
  }, [refreshSessions]);

  useEffect(() => {
    if (!selected) {
      sessionRequest.current += 1;
      turnRequest.current += 1;
      doctorRequest.current += 1;
      lifecycleRequest.current += 1;
      compactionRequest.current += 1;
      residualRequest.current += 1;
      instructionRequest.current += 1;
      ghostRequest.current += 1;
      setGhost(null);
      setGhostLoading(false);
      costRequest.current += 1;
      compareRequest.current += 1;
      setDetail(null);
      setDetailFor(null);
      setContext(null);
      setContextError(null);
      setFocusComposition(false);
      setDoctor(null);
      setLifecycle(null);
      setLifecycleItem(null);
      setCompactionDiff(null);
      setCompactionLineNo(null);
      setResidual(null);
      setLoadingDetail(false);
      setLoadingContext(false);
      setLoadingDoctor(false);
      setLoadingLifecycle(false);
      setLoadingCompaction(false);
      setLoadingResidual(false);
      setPinnedTurn(null);
      setCrossSession(null);
      setCrossTurnInput("");
      setExportOutcome(null);
      setExportError(null);
      setExporting(false);
      setInstructionFiles(null);
      setGhost(null);
      setInstructionFilesLoading(false);
      setGhostLoading(false);
      setCost(null);
      setCostLoading(false);
      setLiveFollow(false);
      setCompareDetail(null);
      setCompareLoading(false);
      return;
    }
    const request = ++sessionRequest.current;
    turnRequest.current += 1;
    doctorRequest.current += 1;
    lifecycleRequest.current += 1;
    compactionRequest.current += 1;
    residualRequest.current += 1;
    instructionRequest.current += 1;
    ghostRequest.current += 1;
    costRequest.current += 1;
    compareRequest.current += 1;
    setDetail(null);
    setDetailFor(null);
    setContext(null);
    setContextError(null);
    setFocusComposition(false);
    setDoctor(null);
    setLifecycle(null);
    setLifecycleItem(null);
    setCompactionDiff(null);
    setCompactionLineNo(null);
    setResidual(null);
    setInstructionFiles(null);
    setGhost(null);
    setCost(null);
    setLoadingDetail(true);
    setLoadingContext(false);
    setLoadingDoctor(false);
    setLoadingLifecycle(false);
    setLoadingCompaction(false);
    setLoadingResidual(false);
    setInstructionFilesLoading(false);
    setGhostLoading(false);
    setCostLoading(false);
    setLiveFollow(false);
    setCompareDetail(null);
    setCompareLoading(false);
    // The baseline, the cross-session pick and the last export result all
    // name a specific session; carrying any of them into a newly selected one
    // would present a stale answer as though it were about the session now on
    // screen. The pin is the sharpest case: it is a bare turn number, so it
    // would silently rebase onto the new session -- at a turn the user picked
    // for a different one, and which this session may not even have.
    setPinnedTurn(null);
    setCrossSession(null);
    setCrossTurnInput("");
    setExportOutcome(null);
    setExportError(null);
    setExporting(false);
    setError(null);
    // Browsing is available as soon as inspection succeeds; context is optional.
    const contextRequest = turnRequest.current;
    setLoadingContext(true);
    api.inspectSession(selected.agent, selected.id)
      .then((nextDetail) => {
        if (request !== sessionRequest.current) return;
        setDetail(nextDetail);
        setDetailFor(selected);
      })
      .catch((loadError) => {
        if (request === sessionRequest.current) setError(errorMessage(loadError));
      })
      .finally(() => {
        if (request === sessionRequest.current) setLoadingDetail(false);
      });
    api.getContext(selected.agent, selected.id)
      .then((nextContext) => {
        if (request !== sessionRequest.current || contextRequest !== turnRequest.current) return;
        setContext(nextContext);
        setContextError(null);
      })
      .catch((loadError) => {
        if (request === sessionRequest.current && contextRequest === turnRequest.current) {
          setContextError(errorMessage(loadError));
        }
      })
      .finally(() => {
        if (request === sessionRequest.current && contextRequest === turnRequest.current) setLoadingContext(false);
      });
  }, [selected]);

  useEffect(() => {
    if (!liveFollow || !selected) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const session = selected;
    let refreshRequest = 0;
    const follow = () => {
      const request = ++refreshRequest;
      const contextRequest = ++turnRequest.current;
      setLoadingContext(true);
      const current = () => !cancelled && request === refreshRequest;
      void api.inspectSession(session.agent, session.id)
        .then((nextDetail) => {
          if (!current()) return;
          setDetail(nextDetail);
          setDetailFor(session);
        })
        .catch((loadError) => { if (current()) setError(errorMessage(loadError)); });
      void api.getContext(session.agent, session.id)
        .then((nextContext) => {
          if (!current() || contextRequest !== turnRequest.current) return;
          setContext(nextContext);
          setContextError(null);
        })
        .catch((loadError) => {
          if (current() && contextRequest === turnRequest.current) {
            setContext(null);
            setContextError(errorMessage(loadError));
          }
        })
        .finally(() => {
          if (current() && contextRequest === turnRequest.current) setLoadingContext(false);
        });
    };
    if (typeof api.listenForSessionUpdates === 'function') {
      api.listenForSessionUpdates((event) => {
        if (event.agent === session.agent && event.sessionId === session.id) void follow();
      }).then((next) => { if (cancelled) next(); else unlisten = next; })
        .catch((loadError) => { if (!cancelled) setError(errorMessage(loadError)); });
    }
    return () => { cancelled = true; unlisten?.(); };
  }, [liveFollow, selected]);

  useEffect(() => {
    if (liveFollow && (!sessionOpen || activeView !== "overview")) setLiveFollow(false);
  }, [activeView, sessionOpen, liveFollow]);

  const compareSession = useCallback(async (value: string) => {
    const request = ++compareRequest.current;
    const session = selected;
    if (!value) {
      setCompareDetail(null);
      setCompareLoading(false);
      return;
    }
    const target = JSON.parse(value) as { agent: Agent; id: string };
    setCompareLoading(true);
    try {
      const detail = await api.inspectSession(target.agent, target.id);
      if (request === compareRequest.current && sameSession(session, selected)) {
        setCompareDetail(detail);
      }
    } catch (loadError) {
      if (request === compareRequest.current && sameSession(session, selected)) {
        setError(errorMessage(loadError));
        setCompareDetail(null);
      }
    } finally {
      if (request === compareRequest.current) setCompareLoading(false);
    }
  }, [selected]);

  const selectTurn = useCallback(
    async (turn: number) => {
      if (!selected || turn === context?.turn) return;
      const request = ++turnRequest.current;
      doctorRequest.current += 1;
      lifecycleRequest.current += 1;
      ghostRequest.current += 1;
      setGhost(null);
      setGhostLoading(false);
      const session = selected;
      setContext(null);
      setContextError(null);
      setDoctor(null);
      setLifecycle(null);
      setLifecycleItem(null);
      setLoadingDoctor(false);
      setLoadingLifecycle(false);
      setLoadingContext(true);
      setError(null);
      try {
        const nextContext = await api.getContext(session.agent, session.id, turn);
        if (request === turnRequest.current && sameSession(session, selected)) {
          setContext(nextContext);
        }
      } catch (loadError) {
        if (request === turnRequest.current && sameSession(session, selected)) {
          setError(errorMessage(loadError));
        }
      } finally {
        if (request === turnRequest.current && sameSession(session, selected)) {
          setLoadingContext(false);
        }
      }
    },
    [context?.turn, selected],
  );

  const selectTranscriptTurn = useCallback((turn: number, line?: number) => {
    if (selected && line != null) setNotificationHighlight({ ...selected, line, request: ++recordNavigationRequest.current });
    setActiveView("turns");
    setFocusComposition(true);
    void selectTurn(turn);
  }, [selectTurn, selected]);

  const compositionFocused = useCallback(() => setFocusComposition(false), []);

  /**
   * Open a session, leaving the corpus view if it is showing.
   *
   * The corpus panel replaces the workspace rather than sitting beside it, so
   * without this a click on a session row would select a session nobody can
   * see. Harmless while the corpus was a detour; a dead end now that it is
   * where the app starts.
   */
  const selectSession = useCallback((session: SessionKey) => {
    setDestination("session");
    if (isMobileViewport) {
      setSidebarCollapsed(true);
      pendingSessionFocus.current = `${session.agent}:${session.id}`;
    }
    if (!sameSession(selected, session)) setActiveView("overview");
    setSelected((current) => sameSession(current, session) ? current : session);
  }, [isMobileViewport, selected]);

  const selectMemoryHit = useCallback((hit: MemoryHit) => {
    const destination = { agent: hit.agent, id: hit.sessionId };
    setDestination("session");
    if (isMobileViewport) {
      setSidebarCollapsed(true);
      pendingSessionFocus.current = `${destination.agent}:${destination.id}`;
    }
    setNotificationHighlight({ ...destination, line: hit.line, request: ++recordNavigationRequest.current });
    setActiveView("chat");
    setSelected((current) => (sameSession(current, destination) ? current : destination));
  }, [isMobileViewport]);

  const openFeedNotification = useCallback((notification: NotificationRecord) => {
    const readAt = notification.readAt ?? new Date().toISOString();
    setNotificationPage((current) => current ? {
      ...current,
      unreadCount: Math.max(0, current.unreadCount - (notification.readAt ? 0 : 1)),
      notifications: current.notifications.map((item) => item.id === notification.id ? { ...item, readAt } : item),
    } : current);
    if (!notification.readAt && typeof api.markNotificationsRead === 'function') {
      api.markNotificationsRead([notification.id]).catch((readError) => setNotificationError(errorMessage(readError)));
    }
    setNotificationDrawerOpen(false);
    setNotificationSettingsOpen(false);
    const destination = { agent: notification.location.agent, id: notification.location.sessionId };
    setDestination("session");
    setSelected((current) => sameSession(current, destination) ? current : destination);
    // Any finding naming a record lands in Conversation, from every tab.
    const recordRoute = notification.location.sourceLine != null || notification.location.turn != null;
    setNotificationHighlight(
      recordRoute
        ? { ...destination, line: notification.location.sourceLine, turn: notification.location.turn, request: ++recordNavigationRequest.current }
        : null,
    );
    if (recordRoute) {
      setActiveView('chat');
    } else {
      setActiveView('overview');
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let pending = Promise.resolve();
    const drain = () => {
      pending = pending.then(async () => {
        if (disposed) return;
        const requests = await api.takeNotificationActivations();
        if (disposed) return;
        for (const request of requests) {
          if (request.notification) openFeedNotification(request.notification);
          else {
            setNotificationDrawerOpen(true);
            setNotificationSettingsOpen(false);
            if (request.unavailable) setNotificationError("This notification is no longer in local history.");
          }
        }
      }).catch((problem) => { if (!disposed) setNotificationError(errorMessage(problem)); });
    };
    // Subscribe before draining: activations arriving during startup stay queued.
    api.listenForNotificationActivations(drain).then((stop) => {
      if (disposed) { stop(); return; }
      unlisten = stop;
      drain();
    }).catch((problem) => { if (!disposed) setNotificationError(errorMessage(problem)); });
    return () => { disposed = true; unlisten?.(); };
  }, [openFeedNotification]);

  const runDoctor = useCallback(async () => {
    if (!selected || !context) return;
    const request = ++doctorRequest.current;
    const session = selected;
    const turn = context.turn;
    setLoadingDoctor(true);
    setError(null);
    try {
      const report = await api.runDoctor(session.agent, session.id, turn);
      if (
        request === doctorRequest.current &&
        sameSession(session, selected) &&
        turn === context.turn
      ) {
        setDoctor(report);
      }
    } catch (loadError) {
      if (request === doctorRequest.current) setError(errorMessage(loadError));
    } finally {
      if (request === doctorRequest.current) setLoadingDoctor(false);
    }
  }, [context, selected]);

  /**
   * Measure the whole session's unlogged remainder.
   *
   * Depends on `selected` alone, not on the selected turn: the measurement is a
   * property of the session, and re-running it every time the turn slider moves
   * would pay for a full-session reconstruction to produce the same answer.
   */
  const runResidual = useCallback(async () => {
    if (!selected) return;
    const request = ++residualRequest.current;
    const session = selected;
    setLoadingResidual(true);
    setError(null);
    try {
      const report = await api.getResidual(session.agent, session.id);
      if (request === residualRequest.current && sameSession(session, selected)) {
        setResidual(report);
      }
    } catch (loadError) {
      if (request === residualRequest.current) setError(errorMessage(loadError));
    } finally {
      if (request === residualRequest.current) setLoadingResidual(false);
    }
  }, [selected]);

  const runInstructionFiles = useCallback(async () => {
    if (!selected) return;
    const request = ++instructionRequest.current;
    const session = selected;
    setInstructionFilesLoading(true);
    setError(null);
    try {
      const report = await api.getInstructionFiles(session.agent, session.id);
       if (request === instructionRequest.current && sameSession(session, selected)) {
        setInstructionFiles(report);
      }
    } catch (loadError) {
      if (request === instructionRequest.current && sameSession(session, selected)) setError(errorMessage(loadError));
    } finally {
      if (request === instructionRequest.current) setInstructionFilesLoading(false);
    }
  }, [selected]);

  const runGhost = useCallback(async () => {
    if (!selected || !context || pinnedTurn == null || pinnedTurn === context.turn) return;
    const request = ++ghostRequest.current;
    const session = selected;
    const baselineTurn = pinnedTurn;
    const currentTurn = context.turn;
    setGhostLoading(true);
    setError(null);
    try {
      const report = await api.getTemporalGhost(
        session.agent,
        session.id,
        baselineTurn,
        currentTurn,
      );
      if (
        request === ghostRequest.current &&
        sameSession(session, selected) &&
        pinnedTurn === baselineTurn &&
        context?.turn === currentTurn
      ) {
        setGhost(report);
      }
    } catch (loadError) {
      if (request === ghostRequest.current && sameSession(session, selected)) setError(errorMessage(loadError));
    } finally {
      if (request === ghostRequest.current) setGhostLoading(false);
    }
  }, [context, pinnedTurn, selected]);

  const runCost = useCallback(
    async (pricingPath: string | null, forecastTurns: number | null) => {
      if (!selected) return;
      const request = ++costRequest.current;
      const session = selected;
      setCostLoading(true);
      setError(null);
      try {
        const report = await api.getCost(session.agent, session.id, pricingPath, forecastTurns);
         if (request === costRequest.current && sameSession(session, selected)) {
          setCost(report);
        }
      } catch (loadError) {
        if (request === costRequest.current && sameSession(session, selected)) setError(errorMessage(loadError));
      } finally {
        if (request === costRequest.current) setCostLoading(false);
      }
    },
    [selected],
  );

  const inspectContributor = useCallback(
    async (item: string) => {
      if (!selected) return;
      const request = ++lifecycleRequest.current;
      const session = selected;
      setLifecycleItem(item);
      setLifecycle(null);
      setLoadingLifecycle(true);
      setError(null);
      try {
        const report = await api.getLifecycle(session.agent, session.id, item);
        if (request === lifecycleRequest.current && sameSession(session, selected)) {
          setLifecycle(report);
        }
      } catch (loadError) {
        if (request === lifecycleRequest.current) setError(errorMessage(loadError));
      } finally {
        if (request === lifecycleRequest.current) setLoadingLifecycle(false);
      }
    },
    [selected],
  );

  const closeLifecycle = useCallback(() => {
    lifecycleRequest.current += 1;
    setLifecycle(null);
    setLifecycleItem(null);
    setLoadingLifecycle(false);
  }, []);

  const inspectCompaction = useCallback(
    async (lineNo: number) => {
      if (!selected) return;
      setActiveView("diff");
      const request = ++compactionRequest.current;
      const session = selected;
      setCompactionLineNo(lineNo);
      setCompactionDiff(null);
      setLoadingCompaction(true);
      setError(null);
      try {
        const diff = await api.getCompactionDiff(session.agent, session.id, lineNo);
        if (request === compactionRequest.current && sameSession(session, selected)) {
          setCompactionDiff(diff);
        }
      } catch (loadError) {
        if (request === compactionRequest.current) setError(errorMessage(loadError));
      } finally {
        if (request === compactionRequest.current) setLoadingCompaction(false);
      }
    },
    [selected],
  );

  const closeCompaction = useCallback(() => {
    compactionRequest.current += 1;
    setCompactionDiff(null);
    setCompactionLineNo(null);
    setLoadingCompaction(false);
  }, []);

  // Recomputed whenever either end moves, so scrubbing the slider with a turn
  // pinned reads as a live comparison rather than as a stale one the user has
  // to remember to refresh.
  const comparisonTurn = context?.turn ?? null;

  // The baseline is always a turn of the currently open session -- only the
  // right side can name a different one.
  const leftTarget: TurnTarget | null =
    selected && pinnedTurn != null ? { agent: selected.agent, id: selected.id, turn: pinnedTurn } : null;

  const crossTurnParsed = crossTurnInput.trim() === "" ? null : Number(crossTurnInput);
  const crossTurnValid =
    crossTurnParsed != null && Number.isInteger(crossTurnParsed) && crossTurnParsed >= 1;
  const rightTarget: TurnTarget | null = crossSession
    ? crossTurnValid
      ? { agent: crossSession.agent, id: crossSession.id, turn: crossTurnParsed as number }
      : null
    : selected && comparisonTurn != null
      ? { agent: selected.agent, id: selected.id, turn: comparisonTurn }
      : null;

  useEffect(() => {
    if (!leftTarget || !rightTarget || sameTarget(leftTarget, rightTarget)) {
      // Comparing a turn with itself is a valid request with a useless answer
      // (or, with nothing picked yet, no request at all); saying so beats
      // rendering a table of zeroes. Identity, not just the turn number,
      // decides this now: turn 5 of one session against turn 5 of another is
      // a real comparison, not a self-compare.
      setTurnDiff(null);
      return;
    }
    const request = ++turnDiffRequest.current;
    let cancelled = false;
    setLoadingTurnDiff(true);
    api
      .getTurnDiff(leftTarget, rightTarget)
      .then((diff) => {
        if (!cancelled && request === turnDiffRequest.current) setTurnDiff(diff);
      })
      .catch((loadError) => {
        if (!cancelled && request === turnDiffRequest.current) setError(errorMessage(loadError));
      })
      .finally(() => {
        if (!cancelled && request === turnDiffRequest.current) setLoadingTurnDiff(false);
      });
    return () => {
      cancelled = true;
    };
    // Depends on the scalar fields of `leftTarget`/`rightTarget` rather than
    // the objects themselves: both are plain literals rebuilt fresh every
    // render, so depending on their identity would refire this effect on
    // every render that touches unrelated state, not just when the turns or
    // sessions being compared actually change.
  }, [leftTarget?.agent, leftTarget?.id, leftTarget?.turn, rightTarget?.agent, rightTarget?.id, rightTarget?.turn]);

  const togglePin = useCallback(() => {
    ghostRequest.current += 1;
    setGhost(null);
    setGhostLoading(false);
    setPinnedTurn((current) => (current == null ? (comparisonTurn ?? null) : null));
  }, [comparisonTurn]);

  const loadArchive = useCallback(async () => {
    const request = ++archiveRequest.current;
    setLoadingArchive(true);
    try {
      const holding = await api.archivedSessions();
      if (request === archiveRequest.current) setArchive(holding);
    } catch (loadError) {
      if (request === archiveRequest.current) setError(errorMessage(loadError));
    } finally {
      if (request === archiveRequest.current) setLoadingArchive(false);
    }
  }, []);

  useEffect(() => {
    loadArchive();
  }, [loadArchive]);

  const archiveSelected = useCallback(async () => {
    if (!selected) return;
    setArchiving(true);
    setError(null);
    try {
      await api.archiveSession(selected.agent, selected.id, archiveRaw);
      // Re-read rather than splice the new entry in locally: the holding's
      // `root` and ordering are the backend's to state, not this component's
      // to reconstruct from one call's answer.
      await loadArchive();
    } catch (archiveErrorValue) {
      setError(errorMessage(archiveErrorValue));
    } finally {
      setArchiving(false);
    }
  }, [selected, archiveRaw, loadArchive]);

  const verifyEntry = useCallback(async (agent: Agent, id: string) => {
    const key = `${agent}:${id}`;
    setVerifications((current) => ({ ...current, [key]: "loading" }));
    try {
      const result = await api.verifyArchived(agent, id);
      setVerifications((current) => ({ ...current, [key]: result }));
    } catch (verifyErrorValue) {
      setVerifications((current) => ({
        ...current,
        [key]: verifyErrorValue instanceof Error ? verifyErrorValue : new Error(errorMessage(verifyErrorValue)),
      }));
    }
  }, []);

  const exportSelected = useCallback(async () => {
    if (!selected) return;
    setExporting(true);
    setExportError(null);
    try {
      const outcome = await api.exportSession(selected.agent, selected.id, !exportKeepSecrets);
      setExportOutcome(outcome);
    } catch (exportErrorValue) {
      setExportError(errorMessage(exportErrorValue));
      setExportOutcome(null);
    } finally {
      setExporting(false);
    }
  }, [selected, exportKeepSecrets]);

  const visibleDetail = sameSession(detailFor, selected) ? detail : null;
  useEffect(() => {
    if (!isMobileViewport || !visibleDetail) return;
    const key = `${visibleDetail.session.agent}:${visibleDetail.session.id}`;
    if (pendingSessionFocus.current !== key) return;
    document.getElementById("session-context-heading")?.focus();
    pendingSessionFocus.current = null;
  }, [isMobileViewport, sidebarCollapsed, visibleDetail]);
  const availableTurns = (visibleDetail?.growth ?? []).filter((point) => point.promptTokens != null);
  const currentTurn = context?.turn ?? visibleDetail?.peakTurn ?? null;
  const currentTurnIndex = availableTurns.findIndex((point) => point.turn === currentTurn);
  const canStepBack = currentTurnIndex > 0;
  const canStepForward = currentTurnIndex >= 0 && currentTurnIndex < availableTurns.length - 1;
  const stepTurn = (direction: -1 | 1) => {
    if (currentTurnIndex < 0) return;
    const next = availableTurns[currentTurnIndex + direction];
    if (next) selectTurn(next.turn);
  };
  const latestCompaction = [...(visibleDetail?.growth ?? [])].reverse().find((point) => point.compaction);
  const selectedInResults = selected != null && sessions.some(
    (session) => session.agent === selected.agent && session.id === selected.id,
  );
  const hasActiveSessionFilters =
    (searchMode === "sessions" && debouncedQuery.length > 0) ||
    agentFilter !== "all" || projectFilter.kind !== "any" || !showSubagents;
  const paletteActions = [
    ...WORKSPACE_VIEWS.map((view) => ({
      id: view.id,
      label: `Go to ${view.label}`,
      kind: "Tab",
      shortcut: view.shortcut,
      run: () => setActiveView(view.id),
    })),
    ...(visibleDetail?.peakTurn ? [{
      id: "peak-turn",
      label: `Jump to peak turn (${visibleDetail.peakTurn})`,
      kind: "Turn",
      shortcut: "",
      run: () => { setActiveView("turns"); selectTurn(visibleDetail.peakTurn!); },
    }] : []),
    ...(latestCompaction?.compaction ? [{
      id: "latest-compaction",
      label: `Inspect compaction at turn ${latestCompaction.turn}`,
      kind: "Turn",
      shortcut: "",
      run: () => {
        setActiveView("diff");
        selectTurn(latestCompaction.turn);
        inspectCompaction(latestCompaction.compaction!.lineNo);
      },
    }] : []),
    ...(visibleDetail ? [{
      id: "archive",
      label: "Archive this session…",
      kind: "Action",
      shortcut: "",
      run: () => setActiveView("evidence"),
    }, {
      id: "export",
      label: "Export session…",
      kind: "Action",
      shortcut: "",
      run: () => setActiveView("evidence"),
    }] : []),
    {
      id: "config",
      label: "Open Config",
      kind: "Go to",
      shortcut: "",
      run: () => openConfig(null),
    },
    ...(visibleDetail?.session.project ? [{
      id: "config-folder",
      label: `Config for ${projectName(visibleDetail.session.project)}`,
      kind: "Go to",
      shortcut: "",
      run: () => openConfig(visibleDetail.session.project),
    }] : []),
    {
      id: "theme",
      label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`,
      kind: "View",
      shortcut: "",
      run: () => setTheme((current) => current === "dark" ? "light" : "dark"),
    },
    {
      id: "refresh",
      label: "Refresh local sessions",
      kind: "Action",
      shortcut: "",
      run: () => refreshSessions(true),
    },
  ].filter((action) => {
    const needle = paletteQuery.trim().toLowerCase();
    return !needle || action.label.toLowerCase().includes(needle) || action.kind.toLowerCase().includes(needle);
  });
  useEffect(() => {
    paletteActionRefs.current.length = paletteActions.length;
    setPaletteActiveIndex((current) =>
      paletteActions.length ? Math.min(current, paletteActions.length - 1) : 0,
    );
  }, [paletteActions.length]);

  const handlePaletteKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePalette();
      return;
    }

    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && paletteActions.length) {
      event.preventDefault();
      const focusedIndex = paletteActionRefs.current.findIndex(
        (button) => button === document.activeElement,
      );
      const nextIndex = focusedIndex < 0
        ? event.key === "ArrowDown" ? 0 : paletteActions.length - 1
        : (focusedIndex + (event.key === "ArrowDown" ? 1 : -1) + paletteActions.length) % paletteActions.length;
      setPaletteActiveIndex(nextIndex);
      paletteActionRefs.current[nextIndex]?.focus();
      return;
    }

    if (event.key !== "Tab" || !paletteRef.current) return;
    const focusable = [paletteInputRef.current, ...paletteActionRefs.current]
      .filter(
        (element): element is HTMLInputElement | HTMLButtonElement =>
          element != null && !element.hasAttribute("disabled"),
      );
    if (!focusable.length) {
      event.preventDefault();
      paletteRef.current.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const runPaletteAction = (run: () => void) => {
    run();
    closePalette();
  };

  return (
    <OpenConfigContext.Provider value={openConfig}>
    <div
      className={resizing ? "app-shell resizing" : "app-shell"}
      data-theme={theme}
      style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}
    >
      {resumeTarget && <ResumeDialog key={`${resumeTarget.agent}:${resumeTarget.id}`} session={resumeTarget} onClose={() => setResumeTarget(null)} />}
      {notificationSettings && (
        <NotificationOnboarding
          settings={notificationSettings}
          onDecision={(enabled) => void saveNotificationSettings({
            ...notificationSettings,
            enabled,
            onboardingComplete: true,
          })}
        />
      )}
      <NotificationCenter
        open={notificationDrawerOpen}
        settingsOpen={notificationSettingsOpen}
        loading={notificationLoading}
        page={notificationPage}
        settings={notificationSettings}
        status={notificationStatus}
        error={notificationError}
        onClose={() => setNotificationDrawerOpen(false)}
        onToggleSettings={() => setNotificationSettingsOpen((current) => !current)}
        onSettings={(settings) => void saveNotificationSettings(settings)}
        onRetrySettings={() => void retryNotificationSettings()}
        onSelect={openFeedNotification}
        onReadAll={() => void markAllNotificationsRead()}
        onDismiss={(id) => void dismissFeedNotification(id)}
        onClear={() => void clearFeed()}
        onLoadMore={() => void loadNotificationPage(true)}
      />
      {paletteOpen && (
        <div className="command-backdrop" onMouseDown={closePalette}>
          <section
            className="command-palette"
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            tabIndex={-1}
            ref={paletteRef}
            onKeyDown={handlePaletteKeyDown}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="command-input-row">
              <span aria-hidden="true">⌕</span>
              <input
                ref={paletteInputRef}
                value={paletteQuery}
                onChange={(event) => {
                  setPaletteQuery(event.target.value);
                  setPaletteActiveIndex(0);
                }}
                placeholder="Jump to a tab or action…"
                aria-label="Command palette search"
              />
              <kbd>Esc</kbd>
            </div>
            <div className="command-results">
              {paletteActions.length ? paletteActions.map((action, index) => (
                <button
                  key={action.id}
                  type="button"
                  className={index === paletteActiveIndex ? "active" : undefined}
                  ref={(button) => { paletteActionRefs.current[index] = button; }}
                  onFocus={() => setPaletteActiveIndex(index)}
                  onClick={() => runPaletteAction(action.run)}
                >
                  <span>{action.label}</span>
                  <small>{action.kind}</small>
                  <kbd>{action.shortcut}</kbd>
                </button>
              )) : <p>Nothing matches that.</p>}
            </div>
          </section>
        </div>
      )}

      <div ref={appContentRef} className="app-content">
      <header className="app-topbar">
        <div className="topbar-context">
          <span className="compact-mark" aria-hidden="true"><i /><i /></span>
          <strong>ContextTrace</strong>
        </div>
        <button className="command-trigger" type="button" onClick={openPalette} aria-haspopup="dialog">
          <span aria-hidden="true">⌕</span>
          <span>Commands and navigation…</span>
          <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
        </button>
        <div className="topbar-actions">
          <button
            type='button'
            className='notification-bell'
            aria-label={`Notifications${notificationPage?.unreadCount ? `, ${notificationPage.unreadCount} unread` : ''}`}
            aria-haspopup='dialog'
            aria-expanded={notificationDrawerOpen}
            onClick={(event) => {
              if (!notificationDrawerOpen) event.currentTarget.focus();
              setNotificationDrawerOpen((current) => !current);
              setNotificationSettingsOpen(false);
            }}
          >
            <span aria-hidden='true'>♢</span>
            {!!notificationPage?.unreadCount && <b>{notificationPage.unreadCount > 99 ? '99+' : notificationPage.unreadCount}</b>}
          </button>
          <span className={demoData ? "topbar-status demo" : "topbar-status"}><i />{demoData ? "Demo data" : "Local only"}</span>
          <button type="button" className="theme-toggle" onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}>
            {theme === "dark" ? "☾ Dark" : "☀ Light"}
          </button>
        </div>
      </header>

      <div className={sidebarCollapsed ? "app-body sidebar-collapsed" : "app-body"}>
      <aside
        ref={sidebarRef}
        className={sidebarCollapsed ? "sidebar collapsed" : "sidebar"}
        role={mobileSidebarOpen ? "dialog" : undefined}
        aria-modal={mobileSidebarOpen || undefined}
        aria-label={mobileSidebarOpen ? "Sessions" : undefined}
        tabIndex={mobileSidebarOpen ? -1 : undefined}
      >
        <div className="sidebar-caption">
          <span>Sessions <b>{sessionTotal}</b></span>
          <button
            type="button"
            ref={sidebarToggleRef}
            className="sidebar-collapse-toggle"
            aria-label={sidebarCollapsed ? "Expand sessions sidebar" : "Collapse sessions sidebar"}
            aria-expanded={!sidebarCollapsed}
            aria-controls="session-sidebar-content"
            title={sidebarCollapsed ? "Expand sessions sidebar" : "Collapse sessions sidebar"}
            onClick={toggleSidebar}
          >
            {sidebarCollapsed ? "›" : "‹"}
          </button>
        </div>
        <div id="session-sidebar-content" className="sidebar-content" hidden={sidebarCollapsed}>

        {/* All sessions is a destination. Returning to the inspected session
            is a separate action, so clicking this again never hides the page. */}
        <button
          type="button"
          className={corpusOpen ? "corpus-entry active" : "corpus-entry"}
          aria-pressed={corpusOpen}
          onClick={() => setDestination("corpus")}
        >
          <span aria-hidden="true">◫</span>
          <span>All sessions</span>
        </button>
        <button
          type="button"
          className={destination === "config" ? "corpus-entry active" : "corpus-entry"}
          aria-pressed={destination === "config"}
          onClick={() => openConfig(null)}
        >
          <span aria-hidden="true">⚙</span>
          <span>Config</span>
        </button>
        {!sessionOpen && visibleDetail && (
          <button
            type="button"
            className="return-session-entry"
            onClick={() => setDestination("session")}
          >
            Return to <strong>{sessionName(visibleDetail.session)}</strong>
          </button>
        )}

        <div className="search-box">
          <span aria-hidden="true">⌕</span>
          <input
            type="search"
            placeholder={searchMode === "sessions" ? "Search sessions and projects…" : "Search recorded content…"}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={searchMode === "sessions" ? "Search sessions and projects" : "Search recorded content"}
          />
          {query && (
            <button onClick={() => setQuery("")} aria-label="Clear search">
              ×
            </button>
          )}
        </div>
        <div className="search-mode-switch" role="group" aria-label="Search scope">
          <button type="button" aria-pressed={searchMode === "sessions"} className={searchMode === "sessions" ? "active" : ""} onClick={() => setSearchMode("sessions")}>Sessions</button>
          <button type="button" aria-pressed={searchMode === "content"} className={searchMode === "content" ? "active" : ""} onClick={() => setSearchMode("content")}>Content</button>
        </div>
        <MemorySearchResults
          hits={searchMode === "content" ? memoryHits : []}
          loading={searchMode === "content" && memoryLoading}
          error={searchMode === "content" ? memoryError : null}
          onSelect={selectMemoryHit}
        />

        <div className="filter-row" role="group" aria-label="Filter sessions by agent">
          {(["all", "codex", "claude-code"] as AgentFilter[]).map((agent) => (
            <button
              key={agent}
              className={agentFilter === agent ? "active" : ""}
              onClick={() => setAgentFilter(agent)}
              aria-pressed={agentFilter === agent}
            >
              {agent === "all" ? "All" : agent === "codex" ? "Codex" : "Claude"}
            </button>
          ))}
          <button
            className="refresh"
            onClick={() => refreshSessions(true)}
            aria-label="Refresh sessions"
            disabled={loadingSessions}
          >
            ↻
          </button>
        </div>

        <div className="filter-row secondary">
          <ProjectPicker options={projectOptions} value={projectFilter} onChange={setProjectFilter} />
          <label className="subagent-toggle">
            <input
              type="checkbox"
              aria-label="Show subagent sessions"
              checked={showSubagents}
              onChange={(event) => setShowSubagents(event.target.checked)}
            />
            {/* A subagent thread has its own context window and is rarely the
                run the reader went looking for, so it is off by default. */}
            <span>Subagents</span>
          </label>
        </div>

        <div className="session-list-heading" aria-live="polite" aria-atomic="true">
          <span>{demoData ? "Demonstration sessions" : searchMode === "content" ? "Sessions · current filters" : "Your sessions"}</span>
          <span>
            {sessions.length === sessionTotal
              ? sessionTotal
              : `${sessions.length} / ${sessionTotal}`}
          </span>
        </div>

        {!loadingSessions && selected && !selectedInResults && sessionOpen && (
          <div className="session-result-notice" role="status">
            <span>{hasActiveSessionFilters ? "The open session is outside the current filters." : "The open session is beyond the first page."}</span>
            {hasActiveSessionFilters && <button
              type="button"
              onClick={() => {
                setQuery("");
                setDebouncedQuery("");
                setAgentFilter("all");
                setProjectFilter({ kind: "any" });
                setShowSubagents(true);
              }}
            >
              Clear filters
            </button>}
          </div>
        )}

        {selected && !selectedInResults && sessionOpen && visibleDetail && (
          <div className="open-session-pin">
            <div>Open session · outside the current results</div>
            <SessionListItem
              session={visibleDetail.session}
              selected
              onSelect={() => selectSession(visibleDetail.session)}
              onResume={() => setResumeTarget(visibleDetail.session)}
            />
          </div>
        )}

        <nav className="session-list" aria-label="Sessions" aria-busy={loadingSessions}>
          {loadingSessions ? (
            <Spinner label="Discovering local sessions…" />
          ) : sessions.length ? (
            <>
              {sessions.map((session) => (
                <SessionListItem
                  key={`${session.agent}-${session.id}`}
                  session={session}
                  selected={selected?.agent === session.agent && selected?.id === session.id}
                  onSelect={() => selectSession({ agent: session.agent, id: session.id })}
                  onResume={() => setResumeTarget(session)}
                />
              ))}
              {hasMoreSessions && (
                <button
                  className="load-more"
                  onClick={loadMoreSessions}
                  disabled={loadingMore}
                >
                  {loadingMore ? "Loading…" : `Load more (${sessionTotal - sessions.length})`}
                </button>
              )}
            </>
          ) : (
            <div className="empty-list" role="status">
              <strong>No matching sessions</strong>
              <span>Try another project name or agent.</span>
            </div>
          )}
        </nav>

        <footer className="sidebar-footer">
          <button
            onClick={() => setShowRoots((value) => !value)}
            aria-expanded={showRoots}
            aria-controls="local-log-roots"
          >
            <span className={demoData ? "shield demo-shield" : "shield"}>
              {demoData ? "!" : "✓"}
            </span>
            <span>
              <strong>{demoData ? "Demonstration data" : "Private by design"}</strong>
              <small>
                {demoData
                  ? "Fabricated fixtures. No local logs are being read."
                  : "Local logs. Public pricing downloads."}
              </small>
            </span>
            <span>{showRoots ? "⌃" : "⌄"}</span>
          </button>
          {showRoots && startup && (
            <div className="roots" id="local-log-roots">
              <div className="roots-group">
                <span className="roots-group-label">Reads</span>
                {startup.roots.map((root) => (
                  <div key={root.agent}>
                    <strong>{root.agent}</strong>
                    {root.paths.map((path) => (
                      <code key={path}>{path}</code>
                    ))}
                  </div>
                ))}
              </div>
              {/* The one directory this tool writes to, in the same
                  disclosure as the ones it only reads -- distinguished by
                  its own label rather than folded into the list above,
                  where it would read as another source being observed. */}
              <div className="roots-group">
                <span className="roots-group-label">Writes</span>
                <div>
                  <strong>archive</strong>
                  <code>{startup.archiveRoot}</code>
                </div>
              </div>
            </div>
          )}
        </footer>
        </div>
      </aside>

      {!sidebarCollapsed && (
        <button
          type="button"
          className="mobile-sidebar-scrim"
          aria-label="Close sessions sidebar"
          onClick={() => setSidebarCollapsed(true)}
        />
      )}

      {/* A real separator rather than a styled ::after, so the panel can be
          resized without a mouse. */}
      <div
        className="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the sessions panel"
        aria-valuenow={sidebarWidth}
        aria-valuemin={SIDEBAR_MIN}
        aria-valuemax={SIDEBAR_MAX}
        tabIndex={0}
        onDoubleClick={() => applySidebarWidth(SIDEBAR_DEFAULT)}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setResizing(true);
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          applySidebarWidth(event.clientX);
        }}
        onPointerUp={(event) => {
          event.currentTarget.releasePointerCapture(event.pointerId);
          setResizing(false);
        }}
        // A drag does not always end at `onPointerUp`: alt-tab, a system
        // dialog, or anything else that steals the pointer fires
        // `pointercancel` or `lostpointercapture` instead. Without these,
        // `resizing` would stick true and `.app-shell.resizing` would keep
        // `cursor: col-resize` and `user-select: none` over the whole app --
        // in a tool whose purpose is reading and copying transcript text,
        // an unrecoverable-looking loss of text selection.
        onPointerCancel={() => setResizing(false)}
        onLostPointerCapture={() => setResizing(false)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") applySidebarWidth(sidebarWidth - 16);
          else if (event.key === "ArrowRight") applySidebarWidth(sidebarWidth + 16);
          else if (event.key === "Home") applySidebarWidth(SIDEBAR_MIN);
          else if (event.key === "End") applySidebarWidth(SIDEBAR_MAX);
          else return;
          event.preventDefault();
        }}
      />

      <div
        className={demoData ? "main-area demo-mode" : "main-area"}
        aria-busy={loadingDetail}
      >
        {/* The tab strip names views of the selected session, so it is absent
            while the corpus is open rather than sitting there disabled. */}
        {sessionOpen && visibleDetail && (
        <div id="session-context-heading" className="session-context-bar" tabIndex={-1}>
          <div className="session-context-title">
            <AgentMark agent={visibleDetail.session.agent} />
            <strong title={sessionName(visibleDetail.session)}>{sessionName(visibleDetail.session)}</strong>
            <span>{visibleDetail.session.agent === "codex" ? "Codex" : "Claude Code"}</span>
            <span className="session-context-id">{shortId(visibleDetail.session.id)}</span>
          </div>
          <details className="session-context-details">
            <summary>Session details</summary>
            <div>
              <span title={visibleDetail.session.project ?? visibleDetail.session.path}>
                {visibleDetail.session.project ?? visibleDetail.session.path}
              </span>
              {visibleDetail.gitBranch && <span>Branch: {visibleDetail.gitBranch}</span>}
              {visibleDetail.session.threadRole.kind === "subagent" && (
                <span>Subagent of {shortId(visibleDetail.session.threadRole.parent)}</span>
              )}
              {visibleDetail.source?.kind === "archive" && (
                <span>Archive copy{visibleDetail.source.differsFromSource ? " · redacted" : ""}</span>
              )}
              {visibleDetail.session.project && (
                <button type="button" className="session-config-link" onClick={() => openConfig(visibleDetail.session.project)}>
                  Config for this folder
                </button>
              )}
            </div>
          </details>
        </div>
        )}
        {sessionOpen && (
        <nav className="workspace-tabs" aria-label="Session views" role="tablist">
          {WORKSPACE_VIEWS.map((view) => (
            <button
              key={view.id}
              id={`${view.id}-tab`}
              type="button"
              role="tab"
              aria-controls={`${view.id}-panel`}
              aria-selected={activeView === view.id}
              tabIndex={activeView === view.id ? 0 : -1}
              className={activeView === view.id ? "active" : ""}
              onClick={() => setActiveView(view.id)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                event.preventDefault();
                const direction = event.key === "ArrowRight" ? 1 : -1;
                const index = WORKSPACE_VIEWS.findIndex((item) => item.id === view.id);
                const next = WORKSPACE_VIEWS[(index + direction + WORKSPACE_VIEWS.length) % WORKSPACE_VIEWS.length];
                setActiveView(next.id);
                document.getElementById(`${next.id}-tab`)?.focus();
              }}
              disabled={!visibleDetail}
            >
              {view.label}
            </button>
          ))}
          {activeView !== "evidence" && <div className="turn-stepper" aria-label="Selected turn">
            <span>turn</span>
            <button type="button" onClick={() => stepTurn(-1)} disabled={!canStepBack} aria-label="Previous measured turn">‹</button>
            <output>{currentTurn == null ? "—" : String(currentTurn).padStart(2, "0")}</output>
            <button type="button" onClick={() => stepTurn(1)} disabled={!canStepForward} aria-label="Next measured turn">›</button>
          </div>}
        </nav>
        )}

        {demoData && (
          <div className="demo-banner" role="status">
            <span aria-hidden="true">◆</span>
            <p>
              <strong>Demonstration data.</strong>
              The desktop bridge is not available, so every session, token count and
              finding on this screen is fabricated. Run the ContextTrace desktop app
              to read your own local logs.
            </p>
          </div>
        )}
        {error && (
          <div className="error-banner" role="alert" aria-atomic="true">
            <span aria-hidden="true">!</span>
            <p><strong>ContextTrace couldn’t complete that view.</strong>{error}</p>
            <button onClick={() => setError(null)}>Dismiss</button>
          </div>
        )}
        {startup?.warnings.map((warning) => (
          <div className="warning-banner" key={warning} role="status">{warning}</div>
        ))}
        {destination === "config" ? null : corpusOpen ? (
          <CorpusPanel
            demoData={demoData}
            projectFilter={projectFilter}
            onFilterProject={(path) => setProjectFilter({ kind: "path", path })}
            onClearProjectFilter={() => setProjectFilter({ kind: "any" })}
            onOpenSession={selectSession}
          />
        ) : loadingDetail && !visibleDetail ? (
          <div className="workspace-centered">
            <Spinner label="Reading session…" />
          </div>
        ) : visibleDetail ? (
          <SessionWorkspace
            activeView={activeView}
            transcriptHighlightLine={
              sameSession(notificationHighlight, visibleDetail.session)
                ? notificationHighlight!.line
                : null
            }
            detail={visibleDetail}
            context={context}
            contextLoading={loadingContext}
            contextError={contextError}
            doctor={doctor}
            doctorLoading={loadingDoctor}
            lifecycle={lifecycle}
            lifecycleLoading={loadingLifecycle}
            lifecycleItem={lifecycleItem}
            compactionDiff={compactionDiff}
            compactionLoading={loadingCompaction}
            compactionLineNo={compactionLineNo}
            turnDiff={turnDiff}
            turnDiffLoading={loadingTurnDiff}
            pinnedTurn={pinnedTurn}
            onTogglePin={togglePin}
            onPinTurn={setPinnedTurn}
            sessions={sessions}
            leftTarget={leftTarget}
            rightTarget={rightTarget}
            crossSession={crossSession}
            crossTurnInput={crossTurnInput}
            onSetCrossSession={setCrossSession}
            onSetCrossTurnInput={setCrossTurnInput}
            residual={residual}
            residualLoading={loadingResidual}
            onRunResidual={runResidual}
            measuredSessions={measuredSessions}
            demoData={demoData}
            archive={archive}
            archiveLoading={loadingArchive}
            archiving={archiving}
            archiveRaw={archiveRaw}
            onToggleArchiveRaw={setArchiveRaw}
            onArchiveSelected={archiveSelected}
            verifications={verifications}
            onVerifyEntry={verifyEntry}
            exporting={exporting}
            exportOutcome={exportOutcome}
            exportError={exportError}
            exportKeepSecrets={exportKeepSecrets}
            onToggleExportKeep={setExportKeepSecrets}
            onExportSelected={exportSelected}
            onContributor={inspectContributor}
            onCloseLifecycle={closeLifecycle}
            onRunDoctor={runDoctor}
            onTurn={selectTurn}
            onTranscriptTurn={selectTranscriptTurn}
            onReturnToChat={() => setActiveView("chat")}
            onCompaction={inspectCompaction}
            onCloseCompaction={closeCompaction}
            instructionFiles={instructionFiles}
            instructionFilesLoading={instructionFilesLoading}
            onRunInstructionFiles={runInstructionFiles}
            ghost={ghost}
            ghostLoading={ghostLoading}
            onRunGhost={runGhost}
            cost={cost}
            costLoading={costLoading}
            onRunCost={runCost}
            otherDetail={compareDetail}
            compareLoading={compareLoading}
            onCompareSession={compareSession}
            liveFollow={liveFollow}
            onLiveFollow={setLiveFollow}
            focusComposition={focusComposition}
            onCompositionFocused={compositionFocused}
            onOpenContext={() => setActiveView("turns")}
          />
        ) : (
          <div className="workspace-centered empty-workspace">
            <span className="empty-glyph">◎</span>
            <h1>Select a session</h1>
            <p>Choose a Codex or Claude Code run to see where its context went.</p>
          </div>
        )}
        <TranscriptCache
          session={visibleDetail?.session ?? null}
          modelUsage={visibleDetail?.modelUsage ?? []}
          unattributedModelTurns={visibleDetail?.unattributedModelTurns ?? 0}
          enabled={sessionOpen && activeView === "chat" && visibleDetail != null}
          onTurn={selectTranscriptTurn}
          highlightLine={visibleDetail && sameSession(notificationHighlight, visibleDetail.session) ? notificationHighlight!.line : null}
          highlightTurn={visibleDetail && sameSession(notificationHighlight, visibleDetail.session) ? notificationHighlight?.turn ?? null : null}
          highlightRequest={notificationHighlight?.request ?? 0}
        />
        {configVisited && <ConfigView active={destination === "config"} request={configRequest} />}
      </div>
      </div>
      </div>
    </div>
    </OpenConfigContext.Provider>
  );
}
