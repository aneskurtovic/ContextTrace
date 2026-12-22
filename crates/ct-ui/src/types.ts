export type Agent = "codex" | "claude-code";

export interface RootSummary {
  agent: Agent;
  paths: string[];
}

export interface StartupSummary {
  roots: RootSummary[];
  warnings: string[];
  /** The one directory ContextTrace writes to -- `ct roots`' own figure for
   *  it. `roots` above lists directories this tool only ever reads; the
   *  written directory belongs in the same disclosure, distinguished as
   *  written rather than read, not folded into `roots` as though archiving
   *  were another source this tool merely observes. */
  archiveRoot: string;
}

/**
 * Where a session sits in its thread group.
 *
 * A discriminated union rather than `{ kind, parent: string | null }`, so the
 * pairing the backend guarantees is the pairing the compiler enforces: a
 * `"root"` with a parent attached, or a `"subagent"` without one, cannot be
 * written here at all. The looser shape typechecks every call site through a
 * `parent ?? ""` fallback that can never fire — a branch no test can reach and
 * no reader can justify. This mirrors the Rust `ThreadRole`, where
 * `Subagent { parent }` carries its parent in the variant for the same reason.
 */
export type ThreadRole =
  | { kind: "root"; parent: null }
  | { kind: "subagent"; parent: string };

/**
 * Where a session's name came from.
 *
 * `agentGenerated` is the agent's own summary of the session.
 * `firstPrompt` is the first thing the user typed, which describes the session
 * only as well as an opening request ever does. Rendered differently for that
 * reason: the two are not equally strong claims about what a session is.
 */
export type TitleSource = 'agentGenerated' | 'firstPrompt';

export interface SessionTitle {
  text: string;
  source: TitleSource;
}

export interface SessionSummary {
  id: string;
  agent: Agent;
  path: string;
  sizeBytes: number;
  project: string | null;
  /** `null` when the log offered no name; the row falls back to its project. */
  title: SessionTitle | null;
  gitBranch: string | null;
  startedAt: string | null;
  lastActivity: string | null;
  threadRole: ThreadRole;
}

/** A model recorded on one or more turns of a session. */
export interface ModelUsage {
  model: string;
  turns: number;
}

/**
 * How close sessions came to their context window, in bands.
 *
 * Bands rather than an average: an average utilization across a corpus is a
 * number no session ever had. `unmeasured` counts sessions where either the
 * peak or the window was never recorded — the share of the corpus the question
 * cannot be asked of is part of the answer.
 */
export interface PressureBands {
  comfortable: number;
  warming: number;
  tight: number;
  critical: number;
  unmeasured: number;
}

export interface AgentTotals {
  agent: string;
  sessions: number;
  turns: number;
  events: number;
  outputTokens: number;
}

export interface ProjectTotals {
  project: string;
  sessions: number;
  turns: number;
  outputTokens: number;
  costMicros: number;
}

export interface ToolTotals {
  tool: string;
  calls: number;
  errors: number;
  /** Characters, not tokens: no estimator ran during the sweep. */
  resultChars: number;
}

export interface DayTotals {
  day: string;
  sessions: number;
  turns: number;
  outputTokens: number;
}

export interface SessionRank {
  id: string;
  agent: Agent;
  title: string | null;
  project: string | null;
  lastActivity: string | null;
  turns: number;
  peakPromptTokens: number | null;
  outputTokens: number;
  costMicros: number;
}

/** Everything one sweep of the local corpus found. */
export interface CorpusReport {
  sessions: number;
  turns: number;
  events: number;
  outputTokens: number;
  unreadable: number;
  unrecognisedEvents: number;
  /** The same events by type, most frequent first. */
  unrecognisedTypes: { agent: string; rawType: string; events: number }[];
  compactions: number;
  sessionsWithCompaction: number;
  /** Compactions that recorded both a before and an after size — the
   *  denominator for `reclaimedTokens`, and the difference between "freed
   *  nothing" and "nothing measured it". */
  compactionsMeasured: number;
  reclaimedTokens: number;
  toolCalls: number;
  toolErrors: number;
  costMicros: number;
  /** Turns no published rate could price, which makes every cost above a floor. */
  unpricedTurns: number;
  pressure: PressureBands;
  byAgent: AgentTotals[];
  byProject: ProjectTotals[];
  byDay: DayTotals[];
  byTool: ToolTotals[];
  models: Array<[string, number]>;
  largestSessions: SessionRank[];
  costliestSessions: SessionRank[];
  /** Whether this answer was reused from the last sweep. */
  cached: boolean;
}

export interface CorpusProgress {
  done: number;
  total: number;
}

/**
 * What one entry of a session's conversation is.
 *
 * `injection` is content the harness put in the prompt rather than anything a
 * person or the model wrote. It appears in the transcript because the model
 * read it: a conversation showing only the typed parts would misrepresent what
 * was actually in the context window.
 */
export type TranscriptKind =
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'toolCall'
  | 'toolResult'
  | 'injection'
  | 'command'
  | 'compaction';

export interface TranscriptEntry {
  index: number;
  kind: TranscriptKind;
  turn: number | null;
  label: string | null;
  text: string;
  /** True when `text` is a prefix of what is on disk. */
  truncated: boolean;
  /** The whole entry's length, which is what a collapsed row states. */
  chars: number | null;
  sidechain: boolean;
  error: boolean;
  line: number;
  /** Whether this kind arrives collapsed. Decided by the backend so the CLI
   *  and the desktop cannot disagree about what a conversation looks like. */
  collapsed: boolean;
  /** Distinct blocks from this log record, in recorded order. */
  parts?: TranscriptPart[];
  unavailable?: boolean;
}

export type TranscriptPart = Pick<TranscriptEntry,
  'kind' | 'label' | 'text' | 'truncated' | 'chars' | 'error' | 'collapsed'>;

export interface TranscriptPage {
  entries: TranscriptEntry[];
  total: number;
  offset: number;
  hasMore: boolean;
}

/**
 * Whether two turns' token figures may be subtracted, and how far.
 *
 * A discriminated union because these are not degrees of one claim:
 * `identical` means the subtraction is exact, `skewed` means exact to within
 * a stated bound, and `incomparable` means no bound exists at all. That third
 * case is emphatically not "skew of zero" — zero is the *strongest* claim
 * available, so a `skew: number | null` shape would let a missing bound fall
 * back to asserting perfect comparability.
 */
export type Comparability =
  | { kind: "identical"; estimator: string }
  | { kind: "skewed"; left: string; right: string; skew: number }
  | { kind: "incomparable"; left: string; right: string; reason: string };

/**
 * One side of a turn comparison. Carries `id`/`agent` so the two sides of a
 * cross-session diff never present as one session with two turn numbers --
 * the comparison used to be within a single already-selected session, and a
 * caller could read "which session" off the page it came from. It cannot
 * once the right side may be a different session, so the fact travels with
 * the side.
 */
export interface TurnSide {
  id: string;
  agent: Agent;
  turn: number;
  totalTokens: number;
  items: number;
  residual: number;
  confidence: Confidence;
}

export interface CategoryDelta {
  category: string;
  left: number;
  right: number;
  delta: number;
  leftItems: number;
  rightItems: number;
  itemDelta: number;
  /** `null` when no bound can be stated; `meaningful` is then false and
   *  `delta` is arithmetic with no claim attached. */
  instrumentBound: number | null;
  meaningful: boolean;
}

export interface ToolDelta {
  tool: string;
  leftCalls: number;
  rightCalls: number;
  leftTokens: number;
  rightTokens: number;
  callDelta: number;
  tokenDelta: number;
  instrumentBound: number | null;
  meaningful: boolean;
}

/** One side of a turn comparison, as a caller names it before asking: which
 *  session, and which turn of it. `TurnSide` above is the answer that comes
 *  back; this is the question. */
export interface TurnTarget {
  agent: Agent;
  id: string;
  turn: number;
}

export interface TurnDiff {
  left: TurnSide;
  right: TurnSide;
  comparability: Comparability;
  /** Read from both sides' own usage records, so it is free of the instrument
   *  question the rest of this type manages — but only when
   *  `totalsAreObserved`. */
  promptDelta: number;
  totalsAreObserved: boolean;
  categories: CategoryDelta[];
  tools: ToolDelta[];
}

export type InstructionFileStatus =
  | "matching"
  | "changed"
  | "missing"
  | "unreadable"
  | "recordedBodyUnavailable"
  | "unsafePath"
  | "tooLarge"
  | "notRegular";

export interface InstructionFileComparison {
  path: string;
  turn: number | null;
  line: number;
  status: InstructionFileStatus;
  recordedDigest: string | null;
  currentDigest: string | null;
  recordedChars: number;
  currentChars: number | null;
  comparisonBasis: string;
  detail: string | null;
}

export interface InstructionFileReport {
  sessionId: string;
  projectRoot: string | null;
  comparisons: InstructionFileComparison[];
  refusalCount: number;
}

export interface CostCategory {
  name: string;
  tokens: number;
  cost: number;
  confidence: string;
}

export interface CostForecast {
  additionalTurns: number;
  averageTokensPerTurn: CostCategory[];
  projectedAdditional: number;
  projectedTotal: number;
  assumptions: string[];
}

export interface CostTurn {
  pricingVersion?: string;
  pricingSource?: string;
  turn: number;
  model: string | null;
  priced: boolean;
  categories: CostCategory[];
  total: number;
}

/**
 * A turn no published rate covered, and why.
 *
 * Kept apart from `turns` rather than folded in at zero cost: "this turn cost
 * nothing" and "this turn's model is unpriced" are different claims, and
 * summing the second as though it were the first is how a spend figure comes
 * to understate itself without saying so.
 */
export interface UnpricedTurn {
  turn: number;
  model: string | null;
  reason: string;
}

export interface CostReport {
  sessionId: string;
  pricingVersion: string;
  pricingSource: string;
  warning: string;
  categories: CostCategory[];
  /** Millionths of a dollar, as the backend counts them. */
  total: number;
  turns: CostTurn[];
  unpriced: UnpricedTurn[];
  forecast: CostForecast | null;
  cacheUsage: {
    freshInputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    cacheReadShare: number | null;
    completeTurns: number;
    totalTurns: number;
    multiCallTurns: number;
  };
}

export interface GhostItem {
  id: string;
  label: string;
  category: string;
  source: string;
  leftTokens: number | null;
  rightTokens: number | null;
  tokenDelta: number | null;
  meaningfulTokenDelta: boolean;
  confidence: Confidence;
}

export type TemporalGhost =
  | {
      status: "available";
      leftTurn: number;
      rightTurn: number;
      comparability: Comparability;
      gained: GhostItem[];
      retained: GhostItem[];
      removed: GhostItem[];
      assumptions: string[];
    }
  | { status: "unavailable"; leftTurn: number; rightTurn: number; reason: string };

/**
 * Which project the session list is narrowed to.
 *
 * Explicit states rather than `string | null`, because the absence of a project
 * is itself selectable: a Codex rollout whose log never recorded a `cwd` has
 * no folder to name, and "every project" is not the same request. Temporary
 * workspaces form a selectable group as well as retaining individual paths.
 */
export type ProjectFilter =
  | { kind: 'any' }
  | { kind: 'temporary' }
  | { kind: 'unrecorded' }
  | { kind: 'path'; path: string };

export interface ProjectOption {
  /** The full path the filter matches on; `null` for sessions with no folder. */
  path: string | null;
  label: string;
  count: number;
  temporary?: boolean;
  directoryState?: 'available' | 'missing' | 'unknown';
}

export interface ResumePlan {
  agent: Agent;
  id: string;
  project: string | null;
  directory: string | null;
  command: string;
  canLaunch: boolean;
  reason: string | null;
  isParent: boolean;
}

export interface SessionPage {
  sessions: SessionSummary[];
  total: number;
  offset: number;
  hasMore: boolean;
}

export interface MemoryHit {
  sessionId: string;
  agent: Agent;
  project: string | null;
  line: number;
  turn: number | null;
  preview: string;
}

export interface CompactionSummary {
  turn: number | null;
  reclaimed: number | null;
  /** The log line this compaction was recorded on -- the identity a
   *  compaction autopsy is looked up by, because a turn number is not
   *  guaranteed unique across compactions in the same session. */
  lineNo: number;
}

export interface GrowthPoint {
  turn: number;
  promptTokens: number | null;
  compaction: CompactionSummary | null;
}

export interface SessionDetail {
  session: SessionSummary;
  source?: {
    kind: "live-log" | "archive";
    archivedAt: string | null;
    redaction: string | null;
    differsFromSource: boolean | null;
  };
  model: string | null;
  modelUsage: ModelUsage[];
  /** Turns whose records did not identify a model. */
  unattributedModelTurns: number;
  agentVersion: string | null;
  gitBranch: string | null;
  turnCount: number;
  eventCount: number;
  totalOutputTokens: number;
  peakTurn: number | null;
  peakPromptTokens: number | null;
  contextWindow: number | null;
  fidelity: number;
  unrecognisedEvents: number;
  unplacedCompactions: number;
  growth: GrowthPoint[];
}

export type Confidence = "observed" | "derived" | "estimated";

/** Stable identifiers shared by the evaluator, persisted settings, and UI. */
export type NotificationRuleId =
  | 'contextPressure'
  | 'promptSpike'
  | 'toolErrorStreak'
  | 'secretExposure'
  | 'formatDrift'
  | 'compaction'
  | 'contextDominance'
  | 'residualStep'
  | 'instructionDrift'
  | 'contextWaste'
  | 'costBudget';

export type NotificationSeverity = 'info' | 'warning' | 'critical';
export type NotificationDelivery = 'off' | 'feed' | 'feedAndOs';
export type NotificationPermission = 'granted' | 'denied' | 'prompt' | 'unsupported' | 'unknown';

export interface NotificationRuleSetting {
  delivery: NotificationDelivery;
  /** The rule's primary editable threshold. `null` means it is not configured. */
  threshold: number | null;
}

export interface NotificationSettings {
  enabled: boolean;
  onboardingComplete: boolean;
  subagentOsNotifications: boolean;
  rules: Record<NotificationRuleId, NotificationRuleSetting>;
  costBudgetUsd: number | null;
}

/**
 * Whether a toast sent from this build can reach the Windows shell.
 *
 * Separate from `osPermission`, which the notification plugin answers
 * `granted` unconditionally on Windows and so cannot be read as a promise that
 * anything will appear. This is the observation that can come back negative.
 */
export type Deliverability =
  | { state: 'ready'; appId: string }
  | { state: 'unregistered'; appId: string; exeDir: string | null }
  | { state: 'unsupported' };

export interface NotificationStatus {
  monitoring: boolean;
  osPermission: NotificationPermission;
  lastSuccessfulPoll: string | null;
  error: string | null;
  deliverability: Deliverability;
  /** The one-line reason OS delivery cannot work, or `null` when it can. */
  obstacle: string | null;
}

/** The result of the toast the user asked for, reported as it happened. */
export interface TestNotificationResult {
  delivered: boolean;
  reason: string | null;
  deliverability: Deliverability;
}

/**
 * What became of a record's OS toast.
 *
 * `notRequested` covers both a feed-only rule and a record caught up after the
 * fact; `failed` carries what Windows said, or why this build never asked it.
 */
export type OsDelivery =
  | { status: 'notRequested' }
  | { status: 'delivered' }
  | { status: 'failed'; reason: string };

export interface NotificationLocation {
  agent: Agent;
  sessionId: string;
  project: string | null;
  turn: number | null;
  sourceLine: number | null;
}

export interface NotificationRecord {
  id: string;
  ruleId: NotificationRuleId;
  severity: NotificationSeverity;
  delivery: NotificationDelivery;
  confidence: Confidence;
  title: string;
  /** Privacy-safe summary produced by the backend; never prompt or tool content. */
  description: string;
  occurredAt: string;
  detectedAt: string;
  readAt: string | null;
  dismissedAt: string | null;
  catchUp: boolean;
  location: NotificationLocation;
  osDelivery: OsDelivery;
}

export interface NotificationPage {
  notifications: NotificationRecord[];
  nextCursor: string | null;
  unreadCount: number;
}

export interface SessionUpdatedEvent {
  agent: Agent;
  sessionId: string;
}

export interface CategorySummary {
  category: string;
  label: string;
  tokens: number;
  share: number;
  itemCount: number;
  confidence: Confidence;
}

export interface ContributorSummary {
  id: string;
  label: string;
  category: string;
  source: string;
  tokens: number;
  share: number;
  confidence: Confidence;
}

/**
 * One item behind a category's item count, or behind a contributor's
 * truncated name.
 *
 * `category` is the slug, matching `CategorySummary.category` — not the human
 * label `ContributorSummary.category` carries. The drill-down joins on this,
 * so the two must not be swapped.
 *
 * `share` is a share of the whole turn, never of the category it was expanded
 * from: three tool outputs do not account for 100% of the context, and the
 * rest of it is exactly what someone expanding the row needs to keep in view.
 */
export interface FileTarget {
  path: string;
  resolvedPath: string | null;
  status: "file" | "directory" | "missing" | "unresolved" | "unreadable";
  canOpen: boolean;
}

export interface NotificationActivation {
  notification: NotificationRecord | null;
  unavailable: boolean;
}

export interface ContextItemSummary {
  fileTarget?: FileTarget | null;
  id: string;
  label: string;
  category: string;
  source: string;
  tokens: number;
  share: number;
  confidence: Confidence;
  firstSeenTurn: number | null;
  preview: string | null;
}

export interface ContextDetail {
  turn: number;
  model: string | null;
  totalTokens: number;
  residualTokens: number;
  residualIsMeaningful: boolean;
  contextWindow: number | null;
  utilisation: number | null;
  calibrationScale: number | null;
  categories: CategorySummary[];
  /** The twenty largest, for the ranked panel. */
  contributors: ContributorSummary[];
  /** Every item in the turn, largest first, for the expansions. */
  items: ContextItemSummary[];
}

export interface DiagnosticItemSummary {
  label: string;
  source: string;
  tokens: number;
}

export interface DuplicateSummary {
  copies: number;
  totalTokens: number;
  repeatedTokens: number;
  share: number;
  confidence: Confidence;
  items: DiagnosticItemSummary[];
}

export interface LowEntropySummary {
  label: string;
  source: string;
  tokens: number;
  compressionRatio: number;
  wasteScoreTokens: number;
  share: number;
  confidence: Confidence;
}

export interface SecretFindingSummary {
  kind: string;
  occurrences: number;
  turn: number | null;
  line: number;
  eventType: string;
}

export interface DoctorReport {
  turn: number;
  duplicateGroups: number;
  repeatedTokens: number;
  duplicates: DuplicateSummary[];
  lowEntropyItems: number;
  wasteScoreTokens: number;
  lowEntropy: LowEntropySummary[];
  secretFindings: number;
  secretOccurrences: number;
  scannedRecords: number;
  unreadableRecords: number;
  /** Items the duplicate and low-information detectors could not examine,
   *  because their logs exposed no content to measure. An empty `duplicates`
   *  means "none found among the rest", not "none present". */
  unmeasuredItems: number;
  secrets: SecretFindingSummary[];
}

export interface TurnRunSummary {
  from: number;
  to: number;
  turns: number;
}

export interface DepartureSummary {
  kind: "compaction" | "branch-diverged" | "unexplained";
  turn: number | null;
  reclaimed: number | null;
}

export interface LifecycleReport {
  id: string;
  label: string;
  category: string;
  source: string;
  firstPresent: number | null;
  lastPresent: number | null;
  turnsPresent: number;
  runs: TurnRunSummary[];
  departure: DepartureSummary | null;
  stillPresent: boolean;
  unknownTurns: number[];
  scannedTurns: number;
  otherThreadTurns: number;
  lastScannedTurn: number | null;
  recordedFirstSeen: number | null;
  firstSeenDisagrees: boolean;
}

/**
 * Where one item in a Codex compaction's replacement history sits, mirroring
 * `ct_domain::CompactionItemDisposition`.
 *
 * A discriminated union rather than a flattened
 * `{ kind, historyIndex: number | null, replacementIndex: number | null }`,
 * for the same reason as `ThreadRole` above: the Rust type names each index
 * on the variant that has it, so a preserved item's two positions (where it
 * was, where it moved to) cannot be pulled apart, and a dropped item cannot
 * carry a phantom `replacementIndex` no call site can ever read. The looser
 * shape would force a `?? 0` fallback at every render call site that could
 * never actually fire.
 */
export type CompactionItemDisposition =
  | { kind: "dropped"; historyIndex: number }
  | { kind: "preserved"; historyIndex: number; replacementIndex: number }
  | { kind: "addedByReplacement"; replacementIndex: number };

/** One item participating in a compaction's replacement, mirroring
 *  `ct_domain::CompactionDiffItem`. */
export interface CompactionDiffItem {
  /** Codex Responses API item type, e.g. `message` or `function_call_output`. */
  itemType: string;
  /** Present only on message items. */
  role: string | null;
  disposition: CompactionItemDisposition;
  /** Size after serializing the parsed JSON item into a normalized compact
   *  representation -- derived, not a token estimate or the original wire
   *  size. */
  normalizedJsonBytes: number;
  /** A tokenizer measurement only when the complete model-visible item was
   *  plain text. `null` for opaque blobs and structured outputs -- never
   *  coerced to zero, which would misrepresent "not measured" as "measured
   *  as empty". */
  textTokens: number | null;
  confidence: Confidence;
}

/** Why one specific compaction's structural diff could not be produced, even
 *  though this agent generally records replacement history. Mirrors
 *  `ct_domain::CompactionDiffUnavailable`. */
export type CompactionDiffUnavailableReason =
  | "missingReplacementHistory"
  | "oversizedRawLine"
  | "unavailableRawLine"
  | "malformedRawLine"
  | "malformedPrecedingItem"
  | "unknownPrecedingHistory";

/**
 * The outcome of asking for one compaction's structural diff.
 *
 * Three cases, not a `{ items: [], error: string | null }` shape: `available`
 * mirrors `ct_domain::CompactionDiff::Available`; `unavailable` mirrors
 * `CompactionDiff::Unavailable` -- one specific compaction's evidence could
 * not be read on an agent that generally supports this; `unsupported` is a
 * fact `CompactionDiff` cannot express at all -- the agent (Claude Code)
 * never records a literal replacement history for any of its compactions,
 * which fails at the adapter itself before any single compaction is
 * considered. Collapsing that distinction into one error string would make
 * "this specific compaction's raw line is corrupted" and "this agent never
 * had this evidence to begin with" look like the same failure, which they
 * are not -- and only the panel that keeps them apart can tell a Claude Code
 * user the evidence does not exist rather than that the feature is broken.
 */
export type CompactionDiff =
  | { status: "available"; turn: number | null; lineNo: number; items: CompactionDiffItem[] }
  | {
      status: "unavailable";
      turn: number | null;
      lineNo: number;
      reason: CompactionDiffUnavailableReason;
    }
  | { status: "unsupported"; detail: string };

/**
 * One turn's account of its own prompt, mirroring
 * `ct_application::ResidualPoint`.
 *
 * `unlogged` is `null` where the reconstructed content already exceeds the
 * prompt the agent reported for that turn, and that has to stay distinguishable
 * from zero. A zero would assert a complete inventory of the context — the one
 * claim this measurement exists to avoid making — so a renderer must draw a gap
 * there, never a point on the axis.
 */
export interface ResidualPoint {
  turn: number;
  /** The agent's own figure for this turn. Observed. */
  promptTokens: number;
  /** What the reconstructed content accounts for, at the fitted ratio. */
  accounted: number;
  unlogged: number | null;
  items: number;
}

/**
 * A change in the unlogged remainder large enough, and sustained enough, to
 * mean the harness altered the prompt's hidden part. Mirrors
 * `ct_application::ResidualStep`.
 */
export interface ResidualStep {
  turn: number;
  from: number;
  to: number;
  /** Signed: a rise means the prompt gained content the log does not record. */
  growth: number;
  /**
   * A compaction close enough to this step to account for it. Decided on the
   * backend against the session's own compaction events, not re-derived here:
   * a step the log already explains must not also be narrated as an unrecorded
   * harness change, which would invent a second cause for one event.
   */
  nearCompaction: boolean;
}

/**
 * What one session can say about the context its agent never wrote down.
 *
 * Four cases rather than a fitted report with nullable figures, because three
 * of them are refusals with different causes and a caller must not be able to
 * paper over them. `agentNotFitted` says the measurement does not apply to this
 * agent at all; `insufficientGrowth` says this session never grew enough to
 * measure a ratio from; `overCounted` says a ratio was fitted but every turn's
 * reconstruction exceeded its own prompt, so no remainder can be read out of
 * the subtraction.
 *
 * That last one is the case this shape exists for. A session that over-counts
 * still yields a ratio, so a `fitted`-shaped report with an all-`null` series
 * would render a confident header — a measured characters-per-token figure —
 * above an empty chart. Splitting it out makes the refusal the answer instead
 * of an absence the reader has to notice. A session where only *some* turns
 * over-count stays `fitted` and states how many, which is a measurement rather
 * than a gap.
 */
export type ResidualReport =
  | {
      kind: "fitted";
      charsPerToken: number;
      /** Consecutive-turn pairs the ratio was taken from: the sample size. */
      pairsUsed: number;
      /** Spread of those per-pair ratios as p75/p25. Near 1.0 means the session
       *  tokenizes consistently; a large value means these figures deserve
       *  less weight. */
      dispersion: number;
      /** The session's typical hidden constant. `null` when it came out
       *  negative, which is reported rather than clamped to zero. */
      unloggedOverhead: number | null;
      turnsMeasured: number;
      overCountedTurns: number;
      /** The smallest sustained change reported as a step. */
      stepThreshold: number;
      promptConfidence: Confidence;
      remainderConfidence: Confidence;
      points: ResidualPoint[];
      steps: ResidualStep[];
    }
  | { kind: "overCounted"; charsPerToken: number; pairsUsed: number; dispersion: number; turnsMeasured: number }
  | { kind: "agentNotFitted"; agent: Agent }
  | { kind: "insufficientGrowth"; turnsWithUsage: number };

/**
 * Whether an archived copy still holds the credentials its source held.
 * Mirrors `ct_domain::model::archive::RedactionMode`. Redaction is the
 * default on the write path (see `ArchiveEntrySummary`); `"raw"` only ever
 * arrives from an explicit request, and every row states which it got so a
 * reader never has to assume.
 */
export type RedactionMode = "redacted" | "raw";

/**
 * One session as the archive's manifest records it, mirroring
 * `ct_domain::model::archive::ArchiveEntry`.
 *
 * `differsFromSource` is carried rather than re-derived from `redactedValues
 * > 0`: the domain owns that judgement (`ArchiveEntry::differs_from_source`),
 * and restating its condition here would be a second place for it to drift
 * from what the backend actually enforces.
 */
export interface ArchiveEntrySummary {
  id: string;
  agent: Agent;
  project: string | null;
  archivedAt: string;
  redaction: RedactionMode;
  records: number;
  sourceBytes: number;
  archivedBytes: number;
  redactedRecords: number;
  redactedValues: number;
  differsFromSource: boolean;
}

/**
 * What checking an archived session against the world found, mirroring
 * `ct_domain::model::archive::ArchiveIntegrity`.
 *
 * Four outcomes, not a red/green status: an intact archive needs nothing, a
 * changed source needs a re-ingest, a damaged copy needs a re-ingest *and*
 * means the previous copy cannot be trusted, and a vanished source makes this
 * copy the only evidence left -- the case archiving exists for, and the one a
 * plain "verified" badge would understate rather than state.
 */
export type ArchiveIntegritySummary =
  | { kind: "intact" }
  | {
      kind: "sourceChanged";
      recordedDigest: string;
      currentDigest: string;
      recordedBytes: number;
      currentBytes: number;
    }
  | { kind: "sourceGone"; archiveMatchesDigest: boolean }
  | { kind: "archiveDamaged"; recordedDigest: string; currentDigest: string };

/**
 * `copyIsSound` and `rebuildable` cross the wire as computed booleans rather
 * than being re-derived from `integrity` in TypeScript: they are judgements
 * the Rust domain owns (`ArchiveIntegrity::copy_is_sound`, `::rebuildable`),
 * and a second implementation here would be a second place for either to
 * drift from what the domain actually enforces.
 */
export interface ArchiveVerification {
  integrity: ArchiveIntegritySummary;
  copyIsSound: boolean;
  rebuildable: boolean;
}

/** Everything the archive holds, mirroring the `ct archive` listing.
 *  `root` is the directory copies are written to -- the same string `ct
 *  roots` prints, and the app's whole privacy claim rests on naming it.
 *  `entries` arrive most-recently-archived first; do not re-sort them. */
export interface ArchiveHolding {
  root: string;
  entries: ArchiveEntrySummary[];
}

/** What was requested when a session was exported, mirroring
 *  `ct_application::ExportRedaction`. `"none"` is the CLI's own default
 *  (`ExportRedaction::default()`); redaction on export is an opt-in, unlike
 *  the archive's default-redacted write path. */
export type ExportRedaction = "none" | "secrets";

/** The outcome of writing one session to NDJSON, mirroring
 *  `ct_application::ExportReport` plus the file facts `ct export` prints
 *  alongside it. `redactions` is how many values were actually replaced --
 *  zero whenever `redaction` is `"none"` or the session held nothing to
 *  redact, not an indication either way that the write failed. */
export interface ExportOutcome {
  path: string;
  bytes: number;
  records: number;
  redaction: ExportRedaction;
  redactions: number;
}

/* ---------------------------------------------------------------------------
 * Config: Claude Code and Codex configuration files.
 *
 * Mirrors `ct_domain::config` and the desktop's `commands::config`. Every file
 * the view can act on carries an opaque `targetId` registered by discovery;
 * paths are for display only and are never sent back to the backend.
 * ------------------------------------------------------------------------- */

export type ConfigArtifactKind =
  | "instructions" | "rule" | "autoMemory" | "agentMemory" | "skill" | "skillResource"
  | "subagent" | "command" | "outputStyle" | "settings" | "mcpConfig" | "agentConfig"
  | "execRules" | "hooks" | "appState" | "managedPolicy";

export type ConfigFileFormat = "markdown" | "json" | "toml" | "starlark" | "text";

/** Broadest to most specific, the order instruction text is concatenated in. */
export type ConfigScope =
  | "managed" | "system" | "plugin" | "user" | "ancestor" | "project" | "projectLocal" | "subdirectory";

export type ConfigSharing = "tracked" | "ignored" | "untracked" | "personal" | "noRepository" | "unknown";

export type ConfigPresence =
  | { kind: "file"; bytes: number; modified: number | null }
  | { kind: "missing" }
  | { kind: "link"; target: string | null }
  | { kind: "notRegular" }
  | { kind: "unreadable"; reason: string };

export type ConfigLoadTiming =
  | "startup" | "startupMetadata" | "pathScoped" | "lazy" | "onDemand" | "settings" | "notLoaded";

export type ConfigEditability =
  | { kind: "editable" }
  | { kind: "creatable" }
  | { kind: "readOnly"; reason: string };

export interface ConfigArtifact {
  targetId: string;
  agent: Agent;
  kind: ConfigArtifactKind;
  scope: ConfigScope;
  format: ConfigFileFormat;
  path: string;
  label: string;
  name: string | null;
  presence: ConfigPresence;
  timing: ConfigLoadTiming;
  sharing: ConfigSharing;
  editability: ConfigEditability;
  chars: number | null;
  lines: number | null;
  /** An estimate from the file on disk, never an observation. */
  estimatedTokens: number | null;
  /** A location the agent would read, listed so it can be created. */
  placeholder: boolean;
}

export interface ConfigRoot {
  agent: Agent;
  key: string;
  path: string;
}

export interface ConfigInventory {
  project: string | null;
  repositoryRoot: string | null;
  artifacts: ConfigArtifact[];
  roots: ConfigRoot[];
  rulesBasis: string[];
  historyRoot: string;
  /** Where writes go and what is never written, shown beside every save. */
  disclosure: string[];
}

export type ConfigLoadStatus =
  | { kind: "loaded" }
  | { kind: "truncated"; keptBytes: number }
  | { kind: "dropped"; reason: string }
  | { kind: "shadowed"; by: string }
  | { kind: "ignored"; reason: string };

export type ConfigImportStatus = "loaded" | "missing" | "tooDeep" | "cycle" | "needsApproval" | "refused";

export interface ConfigImportEdge {
  written: string;
  resolved: string | null;
  line: number;
  status: ConfigImportStatus;
}

export interface ConfigStackEntry {
  targetId: string;
  path: string;
  label: string;
  kind: ConfigArtifactKind;
  scope: ConfigScope;
  timing: ConfigLoadTiming;
  status: ConfigLoadStatus;
  countedBytes: number;
  estimatedTokens: number;
  /** Nesting below the entry that imported it; 0 for top-level files. */
  depth: number;
  imports: ConfigImportEdge[];
}

export interface ConfigBudget {
  label: string;
  used: number;
  limit: number | null;
  unit: "bytes" | "lines" | "tokens";
  detail: string;
}

export type ConfigSeverity = "info" | "warning" | "error";

export interface ConfigDiagnostic {
  code: string;
  severity: ConfigSeverity;
  agent: Agent | null;
  path: string | null;
  line: number | null;
  message: string;
}

export interface ConfigSettingValue {
  key: string;
  value: string;
  source: string;
  scope: ConfigScope;
  locked: boolean;
  overridden: boolean;
}

export interface ConfigPermissionRule {
  list: "allow" | "ask" | "deny";
  rule: string;
  source: string;
  scope: ConfigScope;
}

export interface ConfigHookEntry {
  event: string;
  matcher: string | null;
  handler: string;
  target: string;
  source: string;
  scope: ConfigScope;
}

export interface ConfigMcpServer {
  agent: Agent;
  name: string;
  transport: string;
  target: string;
  enabled: boolean;
  source: string;
  scope: ConfigScope;
  envKeys: string[];
  overridden: boolean;
}

export interface ConfigEffectiveSettings {
  values: ConfigSettingValue[];
  permissions: ConfigPermissionRule[];
  hooks: ConfigHookEntry[];
  mcpServers: ConfigMcpServer[];
}

/** What one agent would load when started in one folder. */
export interface ResolvedConfig {
  agent: Agent;
  folder: string;
  projectRoot: string | null;
  stack: ConfigStackEntry[];
  budgets: ConfigBudget[];
  settings: ConfigEffectiveSettings;
  diagnostics: ConfigDiagnostic[];
  rulesBasis: string;
  limitations: string[];
}

export interface ConfigFrontmatterField {
  key: string;
  value: string;
  known: boolean;
}

export interface ConfigFileAnalysis {
  syntaxOk: boolean;
  frontmatter: ConfigFrontmatterField[] | null;
  diagnostics: ConfigDiagnostic[];
  imports: ConfigImportEdge[];
  loadedChars: number;
}

export interface ConfigDocument {
  targetId: string;
  path: string;
  agent: Agent;
  kind: ConfigArtifactKind;
  exists: boolean;
  /** Without a byte-order mark, line endings as `\n`. */
  text: string;
  /** Digest of the bytes on disk: the base for conflict detection. */
  digest: string | null;
  lineEnding: "lf" | "crlf";
  bom: boolean;
  editability: ConfigEditability;
  sharing: ConfigSharing;
  analysis: ConfigFileAnalysis;
  snapshots: number;
}

/** A credential-shaped value on an added line. Never carries the value. */
export interface ConfigSecretWarning {
  kind: string;
  line: number;
}

export interface ConfigSecurityChange {
  area: string;
  description: string;
}

export interface ConfigSaveCheck {
  analysis: ConfigFileAnalysis;
  /** Why saving is refused. Only syntax errors and policy refusals block. */
  blocked: string | null;
  secrets: ConfigSecretWarning[];
  sharing: ConfigSharing;
  sharedSecretRisk: boolean;
  security: ConfigSecurityChange[];
  conflict: boolean;
  currentDigest: string | null;
  unchanged: boolean;
}

export interface ConfigSnapshot {
  id: string;
  path: string;
  createdAt: string;
  /** `null` when the file did not exist before the change. */
  digest: string | null;
  bytes: number | null;
  reason: string;
}

export interface ConfigSaveOutcome {
  digest: string;
  snapshot: ConfigSnapshot;
}

export interface ConfigSnapshotText {
  exists: boolean;
  text: string | null;
}

export interface ConfigTemplate {
  id: string;
  agent: Agent;
  kind: ConfigArtifactKind;
  scope: ConfigScope;
  label: string;
  relativePath: string;
  needsName: boolean;
  body: string;
}

export interface NewConfigTarget {
  targetId: string;
  path: string;
  /** A file is already there: open it instead of the template. */
  exists: boolean;
  template: ConfigTemplate;
}

export interface ConfigProbe {
  targetId: string;
  digest: string | null;
  error: string | null;
}

export interface ConfigEvidence {
  targetId: string;
  path: string;
  sessionsSeen: number;
  sessionsExamined: number;
  lastSession: string | null;
  lastAgent: Agent | null;
  lastTurn: number | null;
  lastSeen: string | null;
  recordedChars: number | null;
  fingerprintMatches: boolean | null;
  invocations: number;
}

export interface CliVersion {
  agent: Agent;
  program: string;
  path: string | null;
  version: string | null;
  error: string | null;
}

/** A rejected config command. `conflict` carries the digest now on disk. */
export interface ConfigFailure {
  kind: "conflict" | "blocked" | "refused" | "notFound" | "io";
  message: string;
  currentDigest: string | null;
}
