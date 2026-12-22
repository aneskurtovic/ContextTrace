import type {
  Agent,
  ArchiveHolding,
  CliVersion,
  ConfigArtifact,
  ConfigArtifactKind,
  ConfigDiagnostic,
  ConfigDocument,
  ConfigEvidence,
  ConfigFileAnalysis,
  ConfigFileFormat,
  ConfigFrontmatterField,
  ConfigInventory,
  ConfigLoadTiming,
  ConfigProbe,
  ConfigSaveCheck,
  ConfigSaveOutcome,
  ConfigScope,
  ConfigSecretWarning,
  ConfigSecurityChange,
  ConfigSnapshot,
  ConfigSnapshotText,
  ConfigStackEntry,
  ConfigTemplate,
  NewConfigTarget,
  ResolvedConfig,
  ArchiveIntegritySummary,
  ArchiveVerification,
  Comparability,
  CompactionDiff,
  ContextDetail,
  ContextItemSummary,
  CorpusReport,
  CostReport,
  DoctorReport,
  GrowthPoint,
  InstructionFileReport,
  LifecycleReport,
  NotificationPage,
  NotificationSettings,
  NotificationStatus,
  ResidualPoint,
  ResidualReport,
  ResidualStep,
  SessionDetail,
  SessionSummary,
  StartupSummary,
  ThreadRole,
  TranscriptEntry,
  TranscriptPage,
  TurnDiff,
  TurnTarget,
  TemporalGhost,
} from "./types";

/** The log line the demo session's one compaction marker sits on. Arbitrary
 *  but fixed, so `demoCompactionDiff` below can be looked up by the same
 *  identity a real session would use. */
const DEMO_COMPACTION_LINE_NO = 4821;

const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();

const root: ThreadRole = { kind: "root", parent: null };

export const demoSessions: SessionSummary[] = [
  {
    id: "0198fce2e48a7b12",
    agent: "codex",
    path: "C:\\Users\\demo\\.codex\\sessions\\contexttrace.jsonl",
    sizeBytes: 3_829_760,
    project: "C:\\work\\ContextTrace",
    title: { text: "Trace the 38k-token tool result in the planner", source: "agentGenerated" },
    gitBranch: "main",
    startedAt: ago(5),
    lastActivity: ago(0.4),
    threadRole: root,
  },
  {
    id: "a30cb9e1-f9f4-4a37",
    agent: "claude-code",
    path: "C:\\Users\\demo\\.claude\\projects\\atlas\\session.jsonl",
    sizeBytes: 1_677_721,
    project: "C:\\work\\atlas-dashboard",
    title: { text: "Why does the dashboard reload twice on login?", source: "firstPrompt" },
    gitBranch: "fix/double-reload",
    startedAt: ago(30),
    lastActivity: ago(23),
    threadRole: root,
  },
  {
    id: "0198fb914e330a81",
    agent: "codex",
    path: "C:\\Users\\demo\\.codex\\sessions\\search.jsonl",
    sizeBytes: 812_413,
    project: "C:\\work\\semantic-search",
    title: { text: "Add hybrid ranking to the query planner", source: "agentGenerated" },
    gitBranch: "feat/hybrid-ranking",
    startedAt: ago(51),
    lastActivity: ago(47),
    threadRole: root,
  },
  {
    id: "f485150f-0982-4876",
    agent: "claude-code",
    path: "C:\\Users\\demo\\.claude\\projects\\payments\\session.jsonl",
    sizeBytes: 7_130_317,
    project: "C:\\work\\payment-service",
    title: { text: "Refund webhook retries are duplicating charges", source: "firstPrompt" },
    gitBranch: "main",
    startedAt: ago(76),
    lastActivity: ago(70),
    threadRole: root,
  },
  {
    id: "0198f420c9740dac",
    agent: "codex",
    path: "C:\\Users\\demo\\.codex\\sessions\\compiler.jsonl",
    sizeBytes: 2_075_648,
    project: "C:\\work\\compiler-lab",
    title: { text: "Constant folding pass drops side effects", source: "agentGenerated" },
    gitBranch: "spike/const-fold",
    startedAt: ago(110),
    lastActivity: ago(99),
    threadRole: root,
  },
  {
    // Demonstrate a subagent linked to the Codex session above.
    id: "0198fce2-a9c1-4f30",
    agent: "codex",
    path: "C:\\Users\\demo\\.codex\\sessions\\contexttrace-subagent.jsonl",
    sizeBytes: 214_030,
    project: "C:\\work\\ContextTrace",
    // A subagent's name is the brief it was handed, which is why its title
    // reads as an instruction rather than as a summary.
    title: { text: "Read the planner's tool results and report the largest", source: "firstPrompt" },
    gitBranch: "main",
    startedAt: ago(5),
    lastActivity: ago(4.6),
    threadRole: { kind: "subagent", parent: "0198fce2e48a7b12" },
  },
  {
    // Deliberately short. A session this brief never grows enough for a
    // characters-per-token ratio to be measured from it, which is the ordinary
    // reason the unlogged-context view declines — and a demo that only ever
    // showed the successful fit would hide the state most sessions are in.
    id: "b71d4c08-2e55-41aa",
    agent: "claude-code",
    path: "C:\\Users\\demo\\.claude\\projects\\atlas\\quick-question.jsonl",
    sizeBytes: 48_216,
    project: "C:\\work\\atlas-dashboard",
    // Untitled on purpose. A session too brief to have earned a name is a real
    // state, and the row has to stay readable in it.
    title: null,
    gitBranch: null,
    startedAt: ago(2),
    lastActivity: ago(1.9),
    threadRole: root,
  },
];

export const demoNotificationSettings: NotificationSettings = {
  enabled: false,
  onboardingComplete: true,
  subagentOsNotifications: false,
  costBudgetUsd: null,
  rules: {
    contextPressure: { delivery: 'feedAndOs', threshold: 75 },
    promptSpike: { delivery: 'feedAndOs', threshold: 20_000 },
    toolErrorStreak: { delivery: 'feedAndOs', threshold: 3 },
    secretExposure: { delivery: 'feedAndOs', threshold: null },
    formatDrift: { delivery: 'feedAndOs', threshold: null },
    compaction: { delivery: 'feed', threshold: null },
    contextDominance: { delivery: 'feed', threshold: 25 },
    residualStep: { delivery: 'feedAndOs', threshold: 5_000 },
    instructionDrift: { delivery: 'feed', threshold: null },
    contextWaste: { delivery: 'feed', threshold: 10_000 },
    costBudget: { delivery: 'off', threshold: null },
  },
};

export const demoNotificationStatus: NotificationStatus = {
  monitoring: false,
  osPermission: 'prompt',
  lastSuccessfulPoll: null,
  error: null,
  // Without the desktop bridge there is no OS to deliver through, and the demo
  // must not imply otherwise -- the whole point of labelling demo data is that
  // it never poses as a working local install.
  deliverability: { state: 'unsupported' },
  obstacle: 'OS notifications are supported on Windows and macOS only.',
};

export const demoNotificationPage: NotificationPage = {
  unreadCount: 2,
  nextCursor: null,
  notifications: [
    {
      id: 'demo-notification-pressure',
      ruleId: 'contextPressure',
      severity: 'warning',
      delivery: 'feedAndOs',
      confidence: 'observed',
      title: 'Context crossed 75%',
      description: 'Context utilization reached 78% at turn 32.',
      occurredAt: ago(0.3),
      detectedAt: ago(0.3),
      readAt: null,
      dismissedAt: null,
      catchUp: false,
      osDelivery: { status: 'failed', reason: 'no OS notification was sent in demo mode' },
      location: {
        agent: 'codex',
        sessionId: demoSessions[0].id,
        project: demoSessions[0].project,
        turn: 32,
        sourceLine: null,
      },
    },
    {
      id: 'demo-notification-compaction',
      ruleId: 'compaction',
      severity: 'info',
      delivery: 'feed',
      confidence: 'observed',
      title: 'Context compacted',
      description: 'Compaction reclaimed 18,400 tokens.',
      occurredAt: ago(1.1),
      detectedAt: ago(0.8),
      readAt: null,
      dismissedAt: null,
      catchUp: true,
      osDelivery: { status: 'notRequested' },
      location: {
        agent: 'codex',
        sessionId: demoSessions[0].id,
        project: demoSessions[0].project,
        turn: 18,
        sourceLine: DEMO_COMPACTION_LINE_NO,
      },
    },
  ],
};

/** The demo sessions each residual state is attached to, so all four are
 *  reachable in the browser without a local corpus. */
const RESIDUAL_FITTED_SESSION = "a30cb9e1-f9f4-4a37";
const RESIDUAL_OVER_COUNTED_SESSION = "f485150f-0982-4876";
const RESIDUAL_SHORT_SESSION = "b71d4c08-2e55-41aa";

/** The one directory this demo pretends to write to. Named consistently with
 *  `demoArchiveHolding.root` below -- the startup panel and the archive
 *  panel are stating the same fact from two places, and a real backend
 *  would have to agree with itself too. */
const DEMO_ARCHIVE_ROOT = "C:\\Users\\demo\\AppData\\Local\\ContextTrace-archive";

export const demoStartup: StartupSummary = {
  roots: [
    { agent: "codex", paths: ["C:\\Users\\demo\\.codex\\sessions"] },
    { agent: "claude-code", paths: ["C:\\Users\\demo\\.claude\\projects"] },
  ],
  warnings: [],
  archiveRoot: DEMO_ARCHIVE_ROOT,
};

/**
 * What checking each demo archived session finds, keyed by id.
 *
 * Five entries cover the four `ArchiveIntegrity` kinds plus both readings of
 * `sourceGone`'s own boolean -- `archiveMatchesDigest: true` is the case this
 * whole feature exists for (a vanished source with a copy that still proves
 * itself), and `false` is the one situation nothing can recover from, which
 * a demo that stopped at the first `sourceGone` would never show.
 */
const DEMO_ARCHIVE_SOURCE_CHANGED_ID = "0198fb914e330a81";
const DEMO_ARCHIVE_SOURCE_GONE_SOUND_ID = "0198e0a1b2c3d4e5";
const DEMO_ARCHIVE_SOURCE_GONE_UNSOUND_ID = "0198e0f9c1a2b3d4";
const DEMO_ARCHIVE_DAMAGED_ID = "0198e155d2e3f405";

const DEMO_ARCHIVE_INTEGRITY: Record<string, ArchiveIntegritySummary> = {
  "0198fce2e48a7b12": { kind: "intact" },
  [DEMO_ARCHIVE_SOURCE_CHANGED_ID]: {
    kind: "sourceChanged",
    recordedDigest: "3f2c9a7e1d5b8046b12f0c3ae99d21a4",
    currentDigest: "8b41ff02cc7719ad4e6a0d5f8b213c77",
    recordedBytes: 640_000,
    // Matches this id's live `sizeBytes` in `demoSessions`: the session kept
    // going after it was archived, which is the ordinary reason a log grows.
    currentBytes: 812_413,
  },
  [DEMO_ARCHIVE_SOURCE_GONE_SOUND_ID]: { kind: "sourceGone", archiveMatchesDigest: true },
  [DEMO_ARCHIVE_SOURCE_GONE_UNSOUND_ID]: { kind: "sourceGone", archiveMatchesDigest: false },
  [DEMO_ARCHIVE_DAMAGED_ID]: {
    kind: "archiveDamaged",
    recordedDigest: "1a2b3c4d5e6f70899fedcba012345678",
    currentDigest: "90a1b2c3d4e5f60712345678abcdefab",
  },
};

/** Mirrors `ArchiveIntegrity::copy_is_sound` / `::rebuildable`
 *  (`ct_domain::model::archive`) so the demo booleans agree with the rule
 *  the domain actually enforces, rather than being typed in by hand beside
 *  it -- the same discipline `demoStepAt` uses for the residual step rule. */
function deriveArchiveVerification(integrity: ArchiveIntegritySummary): ArchiveVerification {
  const copyIsSound =
    integrity.kind === "archiveDamaged"
      ? false
      : integrity.kind === "sourceGone"
        ? integrity.archiveMatchesDigest
        : true;
  const rebuildable = integrity.kind === "sourceChanged" || integrity.kind === "archiveDamaged";
  return { integrity, copyIsSound, rebuildable };
}

/** Everything this demo pretends the archive holds, most recently archived
 *  first like the real listing. Two entries reuse a live demo session's id
 *  (the ordinary case: the source is still on disk) and three name sessions
 *  that appear nowhere in `demoSessions` at all -- the archive is the only
 *  place left holding them, which is what `sourceGone` and `archiveDamaged`
 *  mean. */
export const demoArchiveHolding: ArchiveHolding = {
  root: DEMO_ARCHIVE_ROOT,
  entries: [
    {
      id: DEMO_ARCHIVE_DAMAGED_ID,
      agent: "codex",
      project: "C:\\work\\bit-rot-check",
      archivedAt: ago(300),
      redaction: "redacted",
      records: 12,
      sourceBytes: 40_000,
      archivedBytes: 40_000,
      redactedRecords: 0,
      redactedValues: 0,
      differsFromSource: false,
    },
    {
      id: DEMO_ARCHIVE_SOURCE_GONE_UNSOUND_ID,
      agent: "claude-code",
      project: "C:\\work\\retired-service",
      archivedAt: ago(1_400),
      // Raw is the explicit, unusual opt-in -- the one demo row that carries
      // it, so the "not the default" copy has something concrete beside it.
      redaction: "raw",
      records: 58,
      sourceBytes: 98_000,
      archivedBytes: 98_000,
      redactedRecords: 0,
      redactedValues: 0,
      differsFromSource: false,
    },
    {
      id: DEMO_ARCHIVE_SOURCE_GONE_SOUND_ID,
      agent: "codex",
      project: "C:\\work\\deprecated-tool",
      archivedAt: ago(900),
      redaction: "redacted",
      records: 96,
      sourceBytes: 210_000,
      archivedBytes: 210_340,
      redactedRecords: 2,
      redactedValues: 3,
      // The row this flag exists for: the copy is not byte-identical to a
      // source that no longer exists to compare it against.
      differsFromSource: true,
    },
    {
      id: DEMO_ARCHIVE_SOURCE_CHANGED_ID,
      agent: "codex",
      project: "C:\\work\\semantic-search",
      archivedAt: ago(50),
      redaction: "redacted",
      records: 210,
      sourceBytes: 640_000,
      archivedBytes: 640_000,
      redactedRecords: 0,
      redactedValues: 0,
      differsFromSource: false,
    },
    {
      id: "0198fce2e48a7b12",
      agent: "codex",
      project: "C:\\work\\ContextTrace",
      archivedAt: ago(4),
      redaction: "redacted",
      records: 842,
      sourceBytes: 3_829_760,
      archivedBytes: 3_829_760,
      redactedRecords: 0,
      redactedValues: 0,
      differsFromSource: false,
    },
  ],
};

/** Verifying one demo archived session. Any id not named in
 *  `DEMO_ARCHIVE_INTEGRITY` reports `intact` -- the ordinary case for a copy
 *  nothing has checked yet, not a refusal. */
export function demoArchiveVerification(_agent: Agent, id: string): ArchiveVerification {
  return deriveArchiveVerification(DEMO_ARCHIVE_INTEGRITY[id] ?? { kind: "intact" });
}

const growthValues = [
  12_840, 15_320, 18_010, 22_870, 27_430, 31_220, 37_980, 41_500,
  46_860, 52_340, 58_900, 64_120, 69_400, 74_890, 80_420, 85_170,
  28_600, 34_800, 42_300, 49_700, 55_100, 63_400, 70_800, 76_200,
  81_900, 88_400, 94_200, 99_800, 105_600, 111_340, 116_980, 121_760,
];

const growth: GrowthPoint[] = growthValues.map((promptTokens, index) => ({
  turn: index + 1,
  promptTokens,
  compaction:
    index === 16
      ? { turn: 17, reclaimed: 61_200, lineNo: DEMO_COMPACTION_LINE_NO }
      : null,
}));

export function demoDetail(id: string): SessionDetail {
  const session = demoSessions.find((candidate) => candidate.id === id) ?? demoSessions[0];
  return {
    session,
    model: session.agent === "codex" ? "gpt-5.4" : "claude-opus-4.5",
    modelUsage: [{
      model: session.agent === "codex" ? "gpt-5.4" : "claude-opus-4.5",
      turns: growth.length,
    }],
    unattributedModelTurns: 0,
    agentVersion: "0.1-preview",
    gitBranch: "main",
    turnCount: growth.length,
    eventCount: 1_842,
    totalOutputTokens: 76_320,
    peakTurn: 32,
    peakPromptTokens: 121_760,
    contextWindow: 200_000,
    fidelity: 1,
    unrecognisedEvents: 0,
    unplacedCompactions: 0,
    growth,
  };
}

/**
 * Plausible item names per category, so an expanded row reads like a session
 * rather than like "item 1, item 2".
 */
const demoItemLabels: Record<string, string[]> = {
  "tool-outputs": [
    "tool: shell_command → test output",
    "Compilation and linker diagnostics",
    "Workspace dependency graph",
    "tool: shell_command → git status",
    "tool: ripgrep → matches for `snapshot(`",
  ],
  "assistant-messages": [
    "Prior assistant implementation",
    "Explanation of the adapter boundary",
    "Summary of the failing test",
    "Proposed reconstruction strategy",
  ],
  "file-contents": [
    "crates/ct-adapters/src/codex/reconstruct.rs",
    "Tauri configuration reference",
    "crates/ct-domain/src/model/context.rs",
    "crates/ct-ui/src/api.ts",
  ],
  "user-messages": [
    "Current implementation request",
    "Follow-up on the residual figure",
    "Correction to the earlier instruction",
  ],
  "system-instructions": ["Agent system prompt", "Tool definitions", "Harness safety preamble"],
  reasoning: ["Reasoning about the parse failure", "Reasoning about token attribution"],
};

/**
 * The provenance string for a demo item, read off its own name where the name
 * says so.
 *
 * Tracing an item to its source is the feature this fixture is standing in
 * for, so a demo that labelled every tool output `tool: shell_command`
 * regardless of which tool produced it would be demonstrating the wrong
 * answer.
 */
function demoItemSource(category: string, label: string): string {
  if (label.startsWith("tool: ")) return label.slice(0, label.indexOf(" →")) || label;
  switch (category) {
    case "file-contents":
      return "file read";
    case "assistant-messages":
    case "reasoning":
      return "model output";
    case "user-messages":
      return "user prompt";
    case "system-instructions":
      return "agent system prompt";
    default:
      return "tool: cargo";
  }
}

/**
 * The per-item inventory behind each category row.
 *
 * Counts match `itemCount` exactly, because the drill-down is only worth
 * having if expanding "18 items" produces eighteen of them. `unattributed` is
 * deliberately absent: the backend reports the remainder as a category share
 * with no logged item behind it, and inventing one here would let a fixture
 * claim evidence the real thing never has.
 */
function demoItems(
  categories: readonly (readonly [string, string, number, number, string])[],
  scale: number,
  sized: (tokens: number) => number,
  total: number,
): ContextItemSummary[] {
  const items: ContextItemSummary[] = [];
  for (const [category, , tokens, itemCount, confidence] of categories) {
    if (category === "unattributed") continue;
    // The same expression the category row reports, so the count someone
    // clicks and the list they get are the same number by construction.
    const count = Math.max(1, Math.round(itemCount * scale));
    const budget = sized(tokens);
    const labels = demoItemLabels[category] ?? [`${category} item`];
    // A decaying split: one dominant item and a long tail, which is the shape
    // a real turn has and the shape that makes "… N more" worth showing.
    const weights = Array.from({ length: count }, (_, index) => 1 / (index + 1.6));
    const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
    let spent = 0;
    for (let index = 0; index < count; index += 1) {
      const last = index === count - 1;
      const itemTokens = last
        ? Math.max(1, budget - spent)
        : Math.max(1, Math.round((budget * weights[index]) / weightTotal));
      spent += itemTokens;
      const base = labels[index % labels.length];
      items.push({
        id: `demo-item-${category}-${index}`,
        label: index < labels.length ? base : `${base} (${Math.floor(index / labels.length) + 1})`,
        category,
        source: demoItemSource(category, base),
        tokens: itemTokens,
        share: itemTokens / total,
        confidence: confidence as "observed" | "derived" | "estimated",
        firstSeenTurn: null,
        preview: null,
      });
    }
  }
  return items.sort((left, right) => right.tokens - left.tokens);
}

export function demoContext(turn = 32): ContextDetail {
  const promptTokens = growth.find((point) => point.turn === turn)?.promptTokens ?? 121_760;
  const scale = promptTokens / 121_760;
  const sized = (tokens: number) => Math.round(tokens * scale);
  const categories = [
    ["tool-outputs", "Tool outputs", 43_720, 18, "derived"],
    ["assistant-messages", "Assistant messages", 22_840, 21, "derived"],
    ["file-contents", "File contents", 17_260, 9, "derived"],
    ["user-messages", "User messages", 13_920, 20, "observed"],
    ["system-instructions", "System instructions", 10_180, 3, "observed"],
    ["reasoning", "Reasoning", 8_040, 12, "derived"],
    ["unattributed", "Unattributed", 5_800, 1, "estimated"],
  ] as const;
  const total = categories.reduce((sum, [, , tokens]) => sum + sized(tokens), 0);

  return {
    turn,
    model: "gpt-5.4",
    totalTokens: total,
    residualTokens: sized(5_800),
    residualIsMeaningful: true,
    contextWindow: 200_000,
    utilisation: total / 200_000,
    calibrationScale: 0.94,
    categories: categories.map(([category, label, tokens, itemCount, confidence]) => ({
      category,
      label,
      tokens: sized(tokens),
      share: sized(tokens) / total,
      // Item counts grow with the turn, like the tokens do. Holding them fixed
      // made every turn-to-turn comparison report "0 items" changed while the
      // token columns moved, which is not a shape a real session can produce.
      itemCount: Math.max(1, Math.round(itemCount * scale)),
      confidence,
    })),
    contributors: [
      ["tool: shell_command → test output", "Tool outputs", "tool: shell_command", 18_430, "derived"],
      ["crates/ct-adapters/src/codex/reconstruct.rs", "File contents", "file read", 12_890, "observed"],
      ["Compilation and linker diagnostics", "Tool outputs", "tool: cargo", 9_720, "derived"],
      ["Repository instructions", "Repository instructions", "instruction file AGENTS.md", 7_340, "observed"],
      ["Prior assistant implementation", "Assistant messages", "model output", 6_810, "derived"],
      ["Tauri configuration reference", "File contents", "file read", 5_420, "observed"],
      ["Current implementation request", "Current prompt", "user prompt", 3_980, "observed"],
      ["Workspace dependency graph", "Tool outputs", "tool: cargo metadata", 2_760, "derived"],
    ].map(([label, category, source, tokens, confidence], index) => ({
      id: `demo-${index}`,
      label: String(label),
      category: String(category),
      source: String(source),
      tokens: sized(Number(tokens)),
      share: sized(Number(tokens)) / total,
      confidence: confidence as "observed" | "derived" | "estimated",
    })),
    items: demoItems(categories, scale, sized, total),
  };
}

export function demoDoctor(turn = 32): DoctorReport {
  return {
    turn,
    duplicateGroups: 3,
    repeatedTokens: 18_240,
    duplicates: [
      {
        copies: 3,
        totalTokens: 27_360,
        repeatedTokens: 18_240,
        share: 0.15,
        confidence: "derived",
        items: [
          { label: "Repeated test output", source: "tool: shell_command", tokens: 9_120 },
          { label: "Repeated test output", source: "tool: shell_command", tokens: 9_120 },
          { label: "Repeated test output", source: "tool: shell_command", tokens: 9_120 },
        ],
      },
    ],
    lowEntropyItems: 2,
    wasteScoreTokens: 13_480,
    lowEntropy: [
      {
        label: "Compilation and linker diagnostics",
        source: "tool: cargo",
        tokens: 17_200,
        compressionRatio: 0.22,
        wasteScoreTokens: 13_416,
        share: 0.14,
        confidence: "derived",
      },
    ],
    secretFindings: 0,
    secretOccurrences: 0,
    scannedRecords: 196,
    unreadableRecords: 0,
    unmeasuredItems: 12,
    secrets: [],
  };
}

export function demoLifecycle(item: string): LifecycleReport {
  const contributor = demoContext().contributors.find((candidate) => candidate.id === item);
  return {
    id: item,
    label: contributor?.label ?? "Context item",
    category: contributor?.category ?? "Unknown",
    source: contributor?.source ?? "unknown",
    firstPresent: 9,
    lastPresent: 32,
    turnsPresent: 24,
    runs: [{ from: 9, to: 32, turns: 24 }],
    departure: null,
    stillPresent: true,
    unknownTurns: [],
    scannedTurns: 32,
    otherThreadTurns: 0,
    lastScannedTurn: 32,
    recordedFirstSeen: 8,
    firstSeenDisagrees: true,
  };
}

/**
 * Demonstrates all three shapes of `CompactionDiff` a real session can
 * return, split by agent -- Codex records replacement history and Claude
 * Code never does, so the refusal is not a fabricated edge case but the
 * ordinary answer for one whole agent. Shaped to match the committed Codex
 * fixture's one compaction (4 dropped, 1 preserved, 1 replacement-only) so a
 * developer running `npm run dev` sees the same mix covered by acceptance
 * tests.
 */
export function demoCompactionDiff(agent: Agent, lineNo: number): CompactionDiff {
  if (agent === "claude-code") {
    return {
      status: "unsupported",
      detail:
        "compaction item diff for claude-code: this agent does not record a literal replacement history",
    };
  }
  return {
    status: "available",
    turn: 17,
    lineNo,
    items: [
      {
        itemType: "message",
        role: "user",
        disposition: { kind: "dropped", historyIndex: 0 },
        normalizedJsonBytes: 812,
        textTokens: 210,
        confidence: "derived",
      },
      {
        itemType: "function_call",
        role: null,
        disposition: { kind: "dropped", historyIndex: 1 },
        normalizedJsonBytes: 640,
        textTokens: 140,
        confidence: "derived",
      },
      {
        itemType: "function_call_output",
        role: null,
        disposition: { kind: "dropped", historyIndex: 2 },
        normalizedJsonBytes: 15_420,
        textTokens: null,
        confidence: "derived",
      },
      {
        itemType: "reasoning",
        role: null,
        disposition: { kind: "dropped", historyIndex: 3 },
        normalizedJsonBytes: 3_960,
        textTokens: 940,
        confidence: "derived",
      },
      {
        itemType: "message",
        role: "user",
        disposition: { kind: "preserved", historyIndex: 4, replacementIndex: 0 },
        normalizedJsonBytes: 1_180,
        textTokens: 260,
        confidence: "derived",
      },
      {
        itemType: "message",
        role: "assistant",
        disposition: { kind: "addedByReplacement", replacementIndex: 1 },
        normalizedJsonBytes: 4_320,
        textTokens: null,
        confidence: "derived",
      },
    ],
  };
}

/**
 * Fitted characters-per-token ratios for the demo Claude Code sessions,
 * named individually rather than derived from a hash of the id.
 *
 * A hash can collide two different sessions onto the same ratio, which would
 * make a cross-session comparison between them report `identical` -- the
 * exact defect a hash-based stand-in would reproduce in demo mode. Naming
 * the three real Claude Code demo sessions here, each with its own figure,
 * is what `ct_runtime::calibrate_session` actually does: one fit per
 * session, from that session's own turns.
 */
const DEMO_CLAUDE_RATIOS: Record<string, number> = {
  "a30cb9e1-f9f4-4a37": 2.05,
  "f485150f-0982-4876": 2.42,
  "b71d4c08-2e55-41aa": 2.3,
};

/** The instrument one demo session would report, mirroring
 *  `ct_application::Instrument` and how `commands.rs`'s `turn_diff` picks
 *  one: a fitted ratio for Claude Code, the session's own tokenizer name for
 *  Codex. Codex's `chars_per_token` is `null` -- it has nothing to fit --
 *  which is what lets two different Codex sessions still compare as
 *  `identical` below, the same as the real backend. */
function demoInstrument(agent: Agent, id: string): { name: string; charsPerToken: number | null } {
  if (agent === "codex") return { name: "o200k_base", charsPerToken: null };
  const ratio = DEMO_CLAUDE_RATIOS[id] ?? 2.2;
  return { name: `heuristic:chars/${ratio.toFixed(1)}`, charsPerToken: ratio };
}

/**
 * Mirrors `Comparability::of` (`ct_application::diff`) exactly, including its
 * reason text, so a demo cross-session comparison is reachable for *any* two
 * demo sessions a caller names -- not one hand-picked pair -- and reports the
 * same kind a real backend would for the same instrument combination.
 */
function demoComparability(left: TurnTarget, right: TurnTarget): Comparability {
  const agentsDiffer = left.agent !== right.agent;
  const l = demoInstrument(left.agent, left.id);
  const r = demoInstrument(right.agent, right.id);

  if (l.charsPerToken != null && r.charsPerToken != null) {
    if (l.charsPerToken === r.charsPerToken && l.name === r.name) {
      return { kind: "identical", estimator: l.name };
    }
    return { kind: "skewed", left: l.name, right: r.name, skew: Math.abs(l.charsPerToken / r.charsPerToken - 1) };
  }
  if (l.charsPerToken == null && r.charsPerToken == null && l.name === r.name) {
    return { kind: "identical", estimator: l.name };
  }
  return {
    kind: "incomparable",
    left: l.name,
    right: r.name,
    reason: agentsDiffer
      ? "one side is measured with a tokenizer and the other estimated from a ratio, and the " +
        "two agents do not log the same things -- Codex records its system prompt, so the " +
        "residuals are not the same quantity"
      : "the two sides were sized by different kinds of instrument, and no factor relates their scales",
  };
}

/**
 * A comparison of two turns -- of one demo session, as before, or of two
 * different ones now that the panel can ask for that.
 *
 * Category and tool figures are still read from `demoContext`, so the deltas
 * agree with what the composition panel shows for each turn rather than
 * being a second, independently invented set of numbers. What changed is
 * `comparability`: it is computed from the two sides' identities via
 * `demoComparability` instead of asserted as `identical`, so `skewed` and
 * `incomparable` are genuinely reachable here -- pick two different Claude
 * Code demo sessions for a skew, or a Codex and a Claude Code session for an
 * incomparable pair -- exactly as choosing them would produce on a real
 * backend.
 */
export function demoTurnDiff(left: TurnTarget, right: TurnTarget): TurnDiff {
  const leftContext = demoContext(left.turn);
  const rightContext = demoContext(right.turn);
  const byCategory = (detail: ContextDetail, label: string) =>
    detail.categories.find((category) => category.label === label);

  const comparability = demoComparability(left, right);
  // `Comparability::of` never widens the bound for skew; `identical` bounds
  // nothing away (0) and `incomparable` states no bound at all (null) --
  // mirrored here rather than read off `tokensComparable` in the UI, so the
  // fixture is honest about what a real backend would attach to each row.
  const skew =
    comparability.kind === "identical" ? 0 : comparability.kind === "skewed" ? comparability.skew : null;

  const labels = [...new Set(leftContext.categories.concat(rightContext.categories).map((c) => c.label))];
  const categories = labels
    .map((label) => {
      const l = byCategory(leftContext, label);
      const r = byCategory(rightContext, label);
      const leftTokens = l?.tokens ?? 0;
      const rightTokens = r?.tokens ?? 0;
      const bound = skew == null ? null : Math.ceil(Math.max(leftTokens, rightTokens) * skew);
      return {
        category: label,
        left: leftTokens,
        right: rightTokens,
        delta: rightTokens - leftTokens,
        leftItems: l?.itemCount ?? 0,
        rightItems: r?.itemCount ?? 0,
        itemDelta: (r?.itemCount ?? 0) - (l?.itemCount ?? 0),
        instrumentBound: bound,
        meaningful: bound != null && Math.abs(rightTokens - leftTokens) > bound,
      };
    })
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  const side = (target: TurnTarget, detail: ContextDetail) => ({
    id: target.id,
    agent: target.agent,
    turn: detail.turn,
    totalTokens: detail.totalTokens,
    items: detail.categories.reduce((sum, category) => sum + category.itemCount, 0),
    residual: detail.residualTokens,
    confidence: "derived" as const,
  });

  return {
    left: side(left, leftContext),
    right: side(right, rightContext),
    comparability,
    promptDelta: rightContext.totalTokens - leftContext.totalTokens,
    totalsAreObserved: true,
    categories,
    tools: [
      ["shell_command", 11, 18_420],
      ["read_file", 5, 7_260],
    ].map(([tool, calls, tokens]) => {
      // Derived from each side's own turn rather than fixed, so a comparison
      // never claims a later turn made fewer calls than an earlier one.
      const at = (detail: ContextDetail) => {
        const share = detail.totalTokens / 121_760;
        return {
          calls: Math.max(1, Math.round((calls as number) * share)),
          tokens: Math.round((tokens as number) * share),
        };
      };
      const l = at(leftContext);
      const r = at(rightContext);
      const bound = skew == null ? null : Math.ceil(Math.max(l.tokens, r.tokens) * skew);
      return {
        tool: String(tool),
        leftCalls: l.calls,
        rightCalls: r.calls,
        leftTokens: l.tokens,
        rightTokens: r.tokens,
        callDelta: r.calls - l.calls,
        tokenDelta: r.tokens - l.tokens,
        instrumentBound: bound,
        meaningful: bound != null && Math.abs(r.tokens - l.tokens) > bound,
      };
    }),
  };
}

export function demoInstructionFiles(id: string): InstructionFileReport {
  return {
    sessionId: id,
    projectRoot: "C:\\work\\ContextTrace",
    comparisons: [
      {
        path: "C:\\work\\ContextTrace\\AGENTS.md",
        turn: 1,
        line: 3,
        status: "matching",
        recordedDigest: "a".repeat(64),
        currentDigest: "a".repeat(64),
        recordedChars: 1280,
        currentChars: 1280,
        comparisonBasis: "SHA-256 of the recorded attachment payload versus SHA-256 of current file bytes",
        detail: "recorded attachment content fingerprint equals current file bytes",
      },
    ],
    refusalCount: 0,
  };
}

export function demoTemporalGhost(leftTurn: number, rightTurn: number): TemporalGhost {
  const left = demoContext(leftTurn);
  const right = demoContext(rightTurn);
  const item = (candidate: typeof left.contributors[number], side: "left" | "right") => ({
    id: candidate.id,
    label: candidate.label,
    category: candidate.category,
    source: candidate.source,
    leftTokens: side === "left" ? candidate.tokens : null,
    rightTokens: side === "right" ? candidate.tokens : null,
    tokenDelta: null,
    meaningfulTokenDelta: false,
    confidence: candidate.confidence,
  });
  return {
    status: "available",
    leftTurn,
    rightTurn,
    comparability: { kind: "identical", estimator: "demo" },
    gained: [item(right.contributors[1], "right")],
    retained: [item(left.contributors[0], "left")],
    removed: [item(left.contributors[2], "left")],
    assumptions: [
      "Demo content is illustrative and is not read from a local session.",
      "Item identity is the adapter's stable context-item id; it is not a text diff.",
    ],
  };
}

export function demoCost(id: string, forecastTurns: number): CostReport {
  const category = { name: "input", tokens: 48_000, cost: 240_000, confidence: "estimated" };
  return {
    sessionId: id,
    pricingVersion: "demo",
    pricingSource: "synthetic demo table",
    warning: "Synthetic demo prices; no public pricing request was made.",
    categories: [category],
    total: category.cost,
    turns: [{ turn: 1, model: "demo-model", priced: true, categories: [category], total: category.cost }],
    unpriced: [],
    cacheUsage: { freshInputTokens: 48_000, cacheReadTokens: 0, cacheWriteTokens: null, cacheReadShare: 0, completeTurns: 1, totalTurns: 1, multiCallTurns: 0 },
    forecast: forecastTurns > 0
      ? {
          additionalTurns: forecastTurns,
          averageTokensPerTurn: [category],
          projectedAdditional: category.cost * forecastTurns,
          projectedTotal: category.cost * (forecastTurns + 1),
          assumptions: ["Demo forecast uses one synthetic priced turn."],
        }
      : null,
  };
}

/**
 * The hidden constant this demo session is pretending to carry, turn by turn.
 *
 * Flat, then two sustained rises: the first at the compaction, where a rewritten
 * prompt plausibly changes what reconstruction can see, and the second with no
 * event in the log beside it — the shape that means a tool registered or an MCP
 * server connected. Both clear the 5,000-token step threshold, so the panel's
 * step markers are produced by the series rather than asserted alongside it.
 */
function demoOverheadAt(turn: number): number {
  const level = turn < 18 ? 9_400 : turn < 24 ? 15_200 : 22_700;
  // Plus drift and wobble, because a perfectly flat remainder is not a shape a
  // real session produces — and the panel's own caption says so. One fitted
  // ratio cannot describe a session that starts as prose and ends dominated by
  // tool output, so the remainder creeps upward and jitters, and the step
  // detector's whole job is to survive that. A flat demo line would show a
  // detector with nothing to survive.
  const drift = turn * 55;
  const wobble = (((turn * 37) % 11) - 5) * 90;
  return level + drift + wobble;
}

/** Median of the values, for recovering a step's levels from the series. */
function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * Recover each demo step's levels from the demo series, by the rule the backend
 * uses: the median of the five measured turns either side.
 *
 * Typing the levels in by hand would let the markers claim a move the line does
 * not make — which is the same defect as fabricating the fit, one layer down.
 * Turns whose remainder is unknown are excluded from the windows here too,
 * because they are excluded there.
 *
 * The five is `ct_application::STEP_WINDOW`. This is the one place that number
 * is duplicated in TypeScript; if it moves there, these demo markers go quietly
 * wrong and only looking at the chart would show it.
 */
function demoStepAt(points: ResidualPoint[], turn: number, nearCompaction: boolean): ResidualStep {
  const known = points.filter(
    (point): point is ResidualPoint & { unlogged: number } => point.unlogged != null,
  );
  const index = known.findIndex((point) => point.turn === turn);
  const from = medianOf(known.slice(index - 5, index).map((point) => point.unlogged));
  const to = medianOf(known.slice(index, index + 5).map((point) => point.unlogged));
  return { turn, from, to, growth: to - from, nearCompaction };
}

/** The one demo turn whose reconstruction exceeds its own prompt. Placed
 *  straight after the compaction, where a rebuilt ancestor chain is the
 *  documented cause of over-counting. */
const DEMO_OVER_COUNTED_TURN = 17;

/**
 * A fabricated unlogged-context measurement.
 *
 * Every point is built as `accounted = promptTokens - unlogged`, so the two
 * columns and the prompt agree by construction rather than by three lists
 * happening to have been typed consistently. The over-counted turn is the
 * exception and is the only one: its accounted figure exceeds the prompt, which
 * is exactly why its remainder is `null` and not a number.
 */
function demoResidualSeries(): ResidualPoint[] {
  return growth.flatMap<ResidualPoint>((point) => {
    if (point.promptTokens == null) return [];
    const items = Math.max(4, Math.round((point.promptTokens / 121_760) * 84));
    if (point.turn === DEMO_OVER_COUNTED_TURN) {
      return [
        {
          turn: point.turn,
          promptTokens: point.promptTokens,
          accounted: point.promptTokens + 1_500,
          unlogged: null,
          items,
        },
      ];
    }
    const unlogged = demoOverheadAt(point.turn);
    return [
      {
        turn: point.turn,
        promptTokens: point.promptTokens,
        accounted: point.promptTokens - unlogged,
        unlogged,
        items,
      },
    ];
  });
}

/**
 * Which residual state a demo session is in, keyed by identity.
 *
 * All four are reachable: Codex sessions refuse because no ratio is fitted for
 * that agent at all, the short session refuses for want of growth, one Claude
 * Code session over-counts throughout, and one carries the full series. A demo
 * that only rendered the successful case would show the panel's easy state and
 * hide the three it exists to get right.
 */
export function demoResidual(agent: Agent, id: string): ResidualReport {
  if (agent === "codex") return { kind: "agentNotFitted", agent };
  if (id === RESIDUAL_SHORT_SESSION) return { kind: "insufficientGrowth", turnsWithUsage: 3 };
  if (id === RESIDUAL_OVER_COUNTED_SESSION) {
    return {
      kind: "overCounted",
      charsPerToken: 2.84,
      pairsUsed: 19,
      dispersion: 1.62,
      turnsMeasured: 41,
    };
  }

  const points = demoResidualSeries();
  const measured = points
    .map((point) => point.unlogged)
    .filter((unlogged): unlogged is number => unlogged != null);

  return {
    kind: "fitted",
    charsPerToken: 3.42,
    pairsUsed: 24,
    dispersion: 1.19,
    // Read off the series rather than typed in beside it, so the session's
    // stated constant is the one its own turns carry.
    unloggedOverhead: medianOf(measured),
    turnsMeasured: points.length,
    overCountedTurns: points.filter((point) => point.unlogged == null).length,
    stepThreshold: 5_000,
    promptConfidence: "observed",
    remainderConfidence: "derived",
    points,
    steps: [
      // Turn 18 sits one turn after the demo compaction, so the panel has to
      // decline to narrate it; turn 24 has nothing beside it in the log.
      demoStepAt(points, 18, true),
      demoStepAt(points, 24, false),
    ],
  };
}

/**
 * A short fabricated conversation, arranged around the demo session's one
 * expensive tool result.
 *
 * The shape matters more than the words: a request, the model's reasoning, a
 * call, an enormous result, and the answer that followed it. That is the
 * sequence the transcript exists to make legible -- the 38k-token entry sits
 * between a question and an answer that both look ordinary.
 */
const demoTranscriptEntries: TranscriptEntry[] = [
  {
    index: 0,
    kind: "injection",
    turn: 1,
    label: "CLAUDE.md",
    text: "# ContextTrace\n\nLocal-first tooling. Never send session content anywhere.",
    truncated: false,
    chars: 1_284,
    sidechain: false,
    error: false,
    line: 3,
    collapsed: true,
  },
  {
    index: 1,
    kind: "user",
    turn: 1,
    label: null,
    text: "The planner keeps losing track of the schema halfway through a run. Can you work out what is filling its context?",
    truncated: false,
    chars: 113,
    sidechain: false,
    error: false,
    line: 7,
    collapsed: false,
  },
  {
    index: 2,
    kind: "reasoning",
    turn: 1,
    label: "recorded without its text",
    text: "[thinking, recorded without its text]",
    truncated: false,
    chars: 4_210,
    sidechain: false,
    error: false,
    line: 8,
    collapsed: true,
  },
  {
    index: 3,
    kind: "toolCall",
    turn: 1,
    label: "Read · src/planner/schema.json",
    text: JSON.stringify({ file_path: "C:\\work\\ContextTrace\\src\\planner\\schema.json" }),
    truncated: false,
    chars: 65,
    sidechain: false,
    error: false,
    line: 9,
    collapsed: false,
  },
  {
    index: 4,
    kind: "toolResult",
    turn: 1,
    label: "Read",
    // Truncated on purpose: this is the entry the whole view is built around,
    // and a demo where the largest item printed in full would misrepresent
    // both the cost and the interaction.
    text: '{"$schema":"https://json-schema.org/draft/2020-12/schema","title":"PlannerStep","type":"object",',
    truncated: true,
    chars: 152_480,
    sidechain: false,
    error: false,
    line: 10,
    collapsed: true,
  },
  {
    index: 5,
    kind: "assistant",
    turn: 1,
    label: null,
    text: "The schema file is 152,480 characters and it is re-read on every planning turn. That single item is most of the window by turn 12.",
    truncated: false,
    chars: 130,
    sidechain: false,
    error: false,
    line: 12,
    collapsed: false,
  },
  {
    index: 6,
    kind: "compaction",
    turn: 18,
    label: "auto",
    text: "Summary: the planner reads schema.json each turn; the user is deciding whether to cache it.",
    truncated: false,
    chars: 90,
    sidechain: false,
    error: false,
    line: DEMO_COMPACTION_LINE_NO,
    collapsed: false,
  },
  {
    index: 7,
    kind: "toolResult",
    turn: 19,
    label: "Bash",
    text: "error: could not compile `planner` (lib) due to 1 previous error",
    truncated: false,
    chars: 63,
    sidechain: false,
    error: true,
    line: 4_830,
    collapsed: true,
  },
];

export function demoTranscript(offset: number, limit: number): TranscriptPage {
  const entries = demoTranscriptEntries.slice(offset, offset + limit);
  return {
    entries,
    total: demoTranscriptEntries.length,
    offset,
    hasMore: offset + entries.length < demoTranscriptEntries.length,
  };
}

/** Expanding an entry serves the whole thing, so the demo grows the one entry
 *  that was truncated rather than returning the same text twice. */
export function demoTranscriptEntry(index: number): TranscriptEntry {
  const entry = demoTranscriptEntries[index] ?? demoTranscriptEntries[0];
  if (!entry.truncated) return entry;
  const properties = Object.fromEntries(Array.from({ length: 240 }, (_, field) => [
    `field${field + 1}`,
    { type: "string", description: `Planner field ${field + 1}` },
  ]));
  return {
    ...entry,
    text: `${entry.text}"properties":${JSON.stringify(properties)}}`,
    truncated: false,
  };
}

/**
 * A fabricated corpus summary.
 *
 * Shaped after the real sweep of this machine rather than invented from
 * nothing: two agents, a handful of projects with one dominating, a long tail
 * of tools where `exec` and `Read` return most of the text, and — importantly —
 * a large `unmeasured` pressure band and a large `unpricedTurns` count. A demo
 * where every figure was complete would misrepresent the view's whole point,
 * which is that it says what it could not measure.
 */
export const demoCorpus: CorpusReport = {
  sessions: 134,
  turns: 5_122,
  events: 31_354,
  outputTokens: 1_699_968,
  unreadable: 0,
  unrecognisedEvents: 0,
  unrecognisedTypes: [],
  compactions: 22,
  sessionsWithCompaction: 19,
  compactionsMeasured: 0,
  reclaimedTokens: 0,
  toolCalls: 4_816,
  toolErrors: 107,
  costMicros: 1_435_980_000,
  unpricedTurns: 2_046,
  pressure: { comfortable: 64, warming: 6, tight: 11, critical: 0, unmeasured: 53 },
  byAgent: [
    { agent: "claude-code", sessions: 52, turns: 1_872, events: 12_402, outputTokens: 780_408 },
    { agent: "codex", sessions: 82, turns: 3_241, events: 18_952, outputTokens: 915_475 },
  ],
  byProject: [
    { project: "C:\\work\\ContextTrace", sessions: 29, turns: 2_162, outputTokens: 812_004, costMicros: 692_950_000 },
    { project: "C:\\work\\VoxMux", sessions: 31, turns: 1_520, outputTokens: 561_233, costMicros: 619_290_000 },
    { project: "C:\\work\\Ludo.Nexus", sessions: 13, turns: 383, outputTokens: 194_820, costMicros: 78_490_000 },
    { project: "C:\\work\\atlas-dashboard", sessions: 8, turns: 214, outputTokens: 88_115, costMicros: 41_510_000 },
  ],
  byDay: [
    { day: "2026-08-11", sessions: 9, turns: 402, outputTokens: 121_884 },
    { day: "2026-08-12", sessions: 14, turns: 651, outputTokens: 198_402 },
    { day: "2026-08-13", sessions: 7, turns: 288, outputTokens: 96_113 },
    { day: "2026-08-14", sessions: 18, turns: 812, outputTokens: 260_551 },
    { day: "2026-08-15", sessions: 11, turns: 470, outputTokens: 151_290 },
    { day: "2026-08-16", sessions: 22, turns: 985, outputTokens: 318_774 },
    { day: "2026-08-17", sessions: 27, turns: 1_204, outputTokens: 402_663 },
  ],
  byTool: [
    { tool: "exec", calls: 1_847, errors: 0, resultChars: 14_282_271 },
    { tool: "Read", calls: 426, errors: 6, resultChars: 8_280_488 },
    { tool: "Bash", calls: 811, errors: 23, resultChars: 904_355 },
    { tool: "PowerShell", calls: 269, errors: 68, resultChars: 199_845 },
    { tool: "Grep", calls: 66, errors: 1, resultChars: 76_165 },
    { tool: "Edit", calls: 370, errors: 0, resultChars: 65_917 },
  ],
  models: [
    ["gpt-5.4", 3_241],
    ["claude-opus-4.5", 1_872],
  ],
  largestSessions: [
    { id: demoSessions[0].id, agent: "codex", title: demoSessions[0].title!.text, project: demoSessions[0].project, lastActivity: demoSessions[0].lastActivity, turns: 425, peakPromptTokens: 536_766, outputTokens: 214_882, costMicros: 402_110_000 },
    { id: demoSessions[3].id, agent: "claude-code", title: demoSessions[3].title!.text, project: demoSessions[3].project, lastActivity: demoSessions[3].lastActivity, turns: 249, peakPromptTokens: 360_770, outputTokens: 152_004, costMicros: 210_400_000 },
    { id: demoSessions[2].id, agent: "codex", title: demoSessions[2].title!.text, project: demoSessions[2].project, lastActivity: demoSessions[2].lastActivity, turns: 131, peakPromptTokens: 260_176, outputTokens: 88_113, costMicros: 96_220_000 },
  ],
  costliestSessions: [
    { id: demoSessions[0].id, agent: "codex", title: demoSessions[0].title!.text, project: demoSessions[0].project, lastActivity: demoSessions[0].lastActivity, turns: 425, peakPromptTokens: 536_766, outputTokens: 214_882, costMicros: 402_110_000 },
    { id: demoSessions[3].id, agent: "claude-code", title: demoSessions[3].title!.text, project: demoSessions[3].project, lastActivity: demoSessions[3].lastActivity, turns: 249, peakPromptTokens: 360_770, outputTokens: 152_004, costMicros: 210_400_000 },
  ],
  cached: false,
};

/* ---------------------------------------------------------------------------
 * Config demo: an in-memory stand-in for the desktop's config commands, so
 * the Config view can be developed and tested without the bridge. Edits made
 * here live only in this page.
 * ------------------------------------------------------------------------- */

const DEMO_HOME = "C:\\Users\\demo";
const DEMO_PROJECT = "C:\\work\\ContextTrace";

interface DemoConfigFile {
  artifact: ConfigArtifact;
  text: string | null;
  history: Array<{ snapshot: ConfigSnapshot; text: string | null }>;
}

function demoDigest(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `demo-${hash.toString(16).padStart(8, "0")}`;
}

function demoTokens(text: string | null): number | null {
  return text == null ? null : Math.ceil(text.length / 3.2);
}

const DEMO_TEXTS: Record<string, string> = {
  userClaude: "# Personal preferences\n\n- Prefer small, reviewable diffs.\n- Ask before adding a dependency.\n",
  userSettings: JSON.stringify({
    model: "opus",
    permissions: { allow: ["Bash(cargo test:*)", "Read(~/notes/**)"], deny: ["Read(./.env)"] },
    hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "cargo fmt" }] }] },
  }, null, 2) + "\n",
  userSkill: "---\nname: review\ndescription: Review the current diff for correctness bugs.\n---\n\n# Review\n\nRead the diff, then list real defects only.\n",
  codexConfig: "model = \"gpt-5-codex\"\napproval_policy = \"on-request\"\nproject_doc_max_bytes = 32768\n\n[mcp_servers.docs]\ncommand = \"docs-mcp\"\n",
  codexAgents: "# Global Codex notes\n\nRun the test suite before finishing.\n",
  projectClaude: "# ContextTrace\n\nLocal-first analysis of agent sessions.\n\n@docs/architecture.md\n\n## Rules\n\n- Never write session logs.\n- Run `cargo test --workspace` before finishing.\n<!-- maintainers: keep this file short -->\n",
  architecture: "# Architecture\n\nHexagonal: ct-domain has no I/O; adapters implement its ports.\n",
  projectSettings: JSON.stringify({ permissions: { allow: ["Bash(npm run test:*)"] } }, null, 2) + "\n",
  rustRule: "---\npaths:\n  - \"crates/**/*.rs\"\n---\n\n# Rust\n\nUse `thiserror` only in adapters.\n",
  projectAgents: "# ContextTrace for Codex\n\nSee CLAUDE.md; the same rules apply.\n",
  uiClaude: "# Desktop UI\n\nRun `npx vitest run` from crates/ct-ui.\n",
};

function demoArtifact(
  key: string,
  agent: Agent,
  kind: ConfigArtifactKind,
  scope: ConfigScope,
  format: ConfigFileFormat,
  path: string,
  label: string,
  timing: ConfigLoadTiming,
  text: string | null,
  extra: Partial<ConfigArtifact> = {},
): DemoConfigFile {
  return {
    artifact: {
      targetId: `demo-${key}`,
      agent,
      kind,
      scope,
      format,
      path,
      label,
      name: null,
      presence: text == null ? { kind: "missing" } : { kind: "file", bytes: text.length, modified: Math.floor(now / 1000) - 3600 },
      timing,
      sharing: scope === "user" || scope === "managed" ? "personal" : scope === "projectLocal" ? "ignored" : "tracked",
      editability: text == null ? { kind: "creatable" } : { kind: "editable" },
      chars: text?.length ?? null,
      lines: text == null ? null : text.split("\n").length - 1,
      estimatedTokens: demoTokens(text),
      placeholder: text == null,
      ...extra,
    },
    text,
    history: [],
  };
}

function demoConfigFiles(project: string): DemoConfigFile[] {
  const claude = `${DEMO_HOME}\\.claude`;
  const codex = `${DEMO_HOME}\\.codex`;
  return [
    demoArtifact("user-claude", "claude-code", "instructions", "user", "markdown", `${claude}\\CLAUDE.md`, "CLAUDE.md", "startup", DEMO_TEXTS.userClaude),
    demoArtifact("user-settings", "claude-code", "settings", "user", "json", `${claude}\\settings.json`, "settings.json", "settings", DEMO_TEXTS.userSettings),
    demoArtifact("user-skill", "claude-code", "skill", "user", "markdown", `${claude}\\skills\\review\\SKILL.md`, "skills/review/SKILL.md", "startupMetadata", DEMO_TEXTS.userSkill, { name: "review" }),
    demoArtifact("claude-json", "claude-code", "appState", "user", "json", `${DEMO_HOME}\\.claude.json`, ".claude.json", "settings", "{\n  \"numStartups\": 42\n}\n",
      { editability: { kind: "readOnly", reason: "the agent maintains this file itself" } }),
    demoArtifact("codex-config", "codex", "agentConfig", "user", "toml", `${codex}\\config.toml`, "config.toml", "settings", DEMO_TEXTS.codexConfig),
    demoArtifact("codex-agents", "codex", "instructions", "user", "markdown", `${codex}\\AGENTS.md`, "AGENTS.md", "startup", DEMO_TEXTS.codexAgents),
    demoArtifact("project-claude", "claude-code", "instructions", "project", "markdown", `${project}\\CLAUDE.md`, "CLAUDE.md", "startup", DEMO_TEXTS.projectClaude),
    demoArtifact("architecture", "claude-code", "instructions", "project", "markdown", `${project}\\docs\\architecture.md`, "docs/architecture.md", "startup", DEMO_TEXTS.architecture),
    demoArtifact("project-local", "claude-code", "instructions", "projectLocal", "markdown", `${project}\\CLAUDE.local.md`, "CLAUDE.local.md", "startup", null),
    demoArtifact("project-settings", "claude-code", "settings", "project", "json", `${project}\\.claude\\settings.json`, ".claude/settings.json", "settings", DEMO_TEXTS.projectSettings),
    demoArtifact("rust-rule", "claude-code", "rule", "project", "markdown", `${project}\\.claude\\rules\\rust.md`, ".claude/rules/rust.md", "pathScoped", DEMO_TEXTS.rustRule),
    demoArtifact("claude-skill-file", "claude-code", "skillResource", "user", "markdown", `${claude}\\skills\\review\\CHECKLIST.md`, "skills/review/CHECKLIST.md", "onDemand", "# Checklist\n\n- Error paths\n- Tests\n", { name: "review" }),
    demoArtifact("claude-agents", "claude-code", "instructions", "project", "markdown", `${project}\\AGENTS.md`, "AGENTS.md", "notLoaded", DEMO_TEXTS.projectAgents),
    demoArtifact("project-agents", "codex", "instructions", "project", "markdown", `${project}\\AGENTS.md`, "AGENTS.md", "startup", DEMO_TEXTS.projectAgents),
    demoArtifact("ui-claude", "claude-code", "instructions", "subdirectory", "markdown", `${project}\\crates\\ct-ui\\CLAUDE.md`, "crates/ct-ui/CLAUDE.md", "lazy", DEMO_TEXTS.uiClaude),
  ];
}

const USER_SCOPES: ConfigScope[] = ["managed", "system", "plugin", "user"];

function demoFrontmatter(text: string): ConfigFrontmatterField[] | null {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return null;
  const known = new Set(["name", "description", "paths", "model", "tools", "allowed-tools"]);
  const fields: ConfigFrontmatterField[] = [];
  for (const line of match[1].split("\n")) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (field) fields.push({ key: field[1], value: field[2], known: known.has(field[1]) });
    else if (fields.length && line.trim().startsWith("- ")) {
      const last = fields[fields.length - 1];
      last.value = [last.value, line.trim().slice(2)].filter(Boolean).join(", ");
    }
  }
  return fields;
}

function demoAnalysis(file: DemoConfigFile, text: string): ConfigFileAnalysis {
  const diagnostics: ConfigDiagnostic[] = [];
  let syntaxOk = true;
  if (file.artifact.format === "json") {
    try { JSON.parse(text); } catch (error) {
      syntaxOk = false;
      diagnostics.push({ code: "CT-CFG-001", severity: "error", agent: file.artifact.agent, path: file.artifact.path, line: null, message: `Invalid JSON: ${(error as Error).message}` });
    }
  }
  const imports = file.artifact.format === "markdown"
    ? text.split("\n").flatMap((line, index) => {
      const found = /^@(\S+)/.exec(line.trim());
      return found ? [{ written: found[1], resolved: `${DEMO_PROJECT}\\${found[1].replace(/\//g, "\\")}`, line: index + 1, status: "loaded" as const }] : [];
    })
    : [];
  return {
    syntaxOk,
    frontmatter: file.artifact.format === "markdown" ? demoFrontmatter(text) : null,
    diagnostics,
    imports,
    loadedChars: text.replace(/<!--[\s\S]*?-->/g, "").length,
  };
}

function demoSecrets(before: string, after: string): ConfigSecretWarning[] {
  const previous = new Set(before.split("\n"));
  return after.split("\n").flatMap((line, index) =>
    !previous.has(line) && /(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/.test(line)
      ? [{ kind: "API key", line: index + 1 }]
      : []);
}

function demoSecurity(file: DemoConfigFile, before: string, after: string): ConfigSecurityChange[] {
  if (file.artifact.kind !== "settings" && file.artifact.kind !== "agentConfig") return [];
  const changes: ConfigSecurityChange[] = [];
  const grab = (text: string) => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; } };
  const listOf = (value: Record<string, unknown>) => {
    const permissions = value.permissions as Record<string, unknown> | undefined;
    return new Set(Array.isArray(permissions?.allow) ? permissions!.allow.map(String) : []);
  };
  const was = listOf(grab(before));
  for (const rule of listOf(grab(after))) {
    if (!was.has(rule)) changes.push({ area: "Permissions", description: `Allows ${rule} without asking` });
  }
  if (JSON.stringify(grab(before).hooks ?? null) !== JSON.stringify(grab(after).hooks ?? null)) {
    changes.push({ area: "Hooks", description: "Hook commands changed; hooks run shell commands automatically" });
  }
  return changes;
}

function demoConfigStore() {
  let project = DEMO_PROJECT;
  let files = demoConfigFiles(project);
  const extra: DemoConfigFile[] = [];
  const all = () => [...files, ...extra];
  const find = (targetId: string) => {
    const file = all().find((item) => item.artifact.targetId === targetId);
    if (!file) return Promise.reject(new Error("This file is no longer listed. Refresh the Config view and open it again."));
    return Promise.resolve(file);
  };
  const clone = <T,>(value: T): T => structuredClone(value);
  const conflict = (file: DemoConfigFile) => Object.assign(
    new Error("Not saved: the file changed on disk since it was opened. Review the newer version first."),
    { kind: "conflict", currentDigest: file.text == null ? null : demoDigest(file.text) },
  );
  const refresh = (file: DemoConfigFile) => {
    const text = file.text;
    file.artifact.presence = text == null ? { kind: "missing" } : { kind: "file", bytes: text.length, modified: Math.floor(Date.now() / 1000) };
    file.artifact.chars = text?.length ?? null;
    file.artifact.lines = text == null ? null : text.split("\n").length - 1;
    file.artifact.estimatedTokens = demoTokens(text);
    file.artifact.placeholder = text == null;
    if (file.artifact.editability.kind !== "readOnly") file.artifact.editability = { kind: text == null ? "creatable" : "editable" };
  };
  const record = (file: DemoConfigFile, reason: string) => {
    file.history.unshift({
      snapshot: {
        id: `snap-${Date.now().toString(36)}-${file.history.length}`,
        path: file.artifact.path,
        createdAt: new Date().toISOString(),
        digest: file.text == null ? null : demoDigest(file.text),
        bytes: file.text?.length ?? null,
        reason,
      },
      text: file.text,
    });
  };
  const ensureProject = (folder: string | null) => {
    if (folder && folder !== project) {
      project = folder;
      files = demoConfigFiles(project);
    }
  };
  const stackFor = (agent: Agent, folder: string): ConfigStackEntry[] => {
    const inScope = (file: DemoConfigFile) => file.artifact.agent === agent && file.artifact.kind !== "appState" &&
      file.artifact.timing !== "settings" && file.text != null &&
      (file.artifact.scope !== "subdirectory" || folder.toLowerCase().startsWith(file.artifact.path.toLowerCase().replace(/\\[^\\]+$/, "")));
    const imported = all().some((file) => file.artifact.targetId === "demo-project-claude" && /^@AGENTS\.md$/m.test(file.text ?? ""));
    const skipped = (file: DemoConfigFile) => file.artifact.targetId === "demo-claude-agents" && !imported;
    return all().filter(inScope).map((file) => ({
      targetId: file.artifact.targetId,
      path: file.artifact.path,
      label: file.artifact.label,
      kind: file.artifact.kind,
      scope: file.artifact.scope,
      timing: file.artifact.targetId === "demo-claude-agents" && imported ? "startup" as const : file.artifact.timing,
      status: skipped(file) ? { kind: "ignored", reason: "a CLAUDE.md exists and does not import it" } as const : { kind: "loaded" } as const,
      countedBytes: file.text!.length,
      estimatedTokens: skipped(file) ? 0 : demoTokens(file.text) ?? 0,
      depth: file.artifact.label === "docs/architecture.md" || (file.artifact.targetId === "demo-claude-agents" && imported) ? 1 : 0,
      imports: demoAnalysis(file, file.text!).imports,
    }));
  };
  return {
    demoProject: DEMO_PROJECT,
    inventory(folder: string | null): Promise<ConfigInventory> {
      ensureProject(folder);
      const artifacts = all().filter((file) => (folder == null) === USER_SCOPES.includes(file.artifact.scope)).map((file) => file.artifact);
      return Promise.resolve(clone({
        project: folder,
        repositoryRoot: folder,
        artifacts,
        roots: [
          { agent: "claude-code" as const, key: "claude", path: `${DEMO_HOME}\\.claude` },
          { agent: "codex" as const, key: "codex", path: `${DEMO_HOME}\\.codex` },
          { agent: "codex" as const, key: "agents", path: `${DEMO_HOME}\\.agents` },
        ],
        rulesBasis: ["Claude Code docs, checked 2026-12-16", "Codex CLI docs, checked 2026-12-16"],
        historyRoot: `${DEMO_HOME}\\AppData\\Local\\ContextTrace\\config-history`,
        disclosure: [
          "Session logs, history and credential files are never modified.",
          "Config files are written only when you save, after a check and a diff.",
          "The previous version of every saved file is kept in config-history (50 per file, 90 days).",
        ],
      }));
    },
    resolve(folder: string): Promise<ResolvedConfig[]> {
      ensureProject(folder.toLowerCase().startsWith(project.toLowerCase()) ? project : folder);
      const claudeStack = stackFor("claude-code", folder);
      const codexStack = stackFor("codex", folder);
      const codexBytes = codexStack.filter((entry) => entry.scope !== "user").reduce((sum, entry) => sum + entry.countedBytes, 0);
      return Promise.resolve(clone([
        {
          agent: "claude-code" as const,
          folder,
          projectRoot: project,
          stack: claudeStack,
          budgets: [{ label: "MEMORY.md index", used: 0, limit: 200, unit: "lines" as const, detail: "Claude loads the first 200 lines of MEMORY.md" }],
          settings: {
            values: [
              { key: "model", value: "\"opus\"", source: `${DEMO_HOME}\\.claude\\settings.json`, scope: "user" as const, locked: false, overridden: false },
            ],
            permissions: [
              { list: "allow" as const, rule: "Bash(cargo test:*)", source: `${DEMO_HOME}\\.claude\\settings.json`, scope: "user" as const },
              { list: "allow" as const, rule: "Bash(npm run test:*)", source: `${project}\\.claude\\settings.json`, scope: "project" as const },
              { list: "deny" as const, rule: "Read(./.env)", source: `${DEMO_HOME}\\.claude\\settings.json`, scope: "user" as const },
            ],
            hooks: [
              { event: "PostToolUse", matcher: "Edit", handler: "command", target: "cargo fmt", source: `${DEMO_HOME}\\.claude\\settings.json`, scope: "user" as const },
            ],
            mcpServers: [],
          },
          diagnostics: [
            { code: "CT-CFG-031", severity: "warning" as const, agent: "claude-code" as const, path: `${project}\\CLAUDE.md`, line: 11, message: "HTML comments are stripped before loading; this text never reaches the model." },
          ],
          rulesBasis: "Claude Code docs, checked 2026-12-16",
          limitations: ["Plugins installed through the marketplace are not inspected."],
        },
        {
          agent: "codex" as const,
          folder,
          projectRoot: project,
          stack: codexStack,
          budgets: [{ label: "project_doc_max_bytes", used: codexBytes, limit: 32768, unit: "bytes" as const, detail: "Codex stops adding project instructions past this size" }],
          settings: {
            values: [
              { key: "model", value: "\"gpt-5-codex\"", source: `${DEMO_HOME}\\.codex\\config.toml`, scope: "user" as const, locked: false, overridden: false },
              { key: "approval_policy", value: "\"on-request\"", source: `${DEMO_HOME}\\.codex\\config.toml`, scope: "user" as const, locked: false, overridden: false },
            ],
            permissions: [],
            hooks: [],
            mcpServers: [
              { agent: "codex" as const, name: "docs", transport: "stdio", target: "docs-mcp", enabled: true, source: `${DEMO_HOME}\\.codex\\config.toml`, scope: "user" as const, envKeys: [], overridden: false },
            ],
          },
          diagnostics: [],
          rulesBasis: "Codex CLI docs, checked 2026-12-16",
          limitations: [],
        },
      ]));
    },
    async read(targetId: string): Promise<ConfigDocument> {
      const file = await find(targetId);
      const text = file.text ?? "";
      return clone({
        targetId,
        path: file.artifact.path,
        agent: file.artifact.agent,
        kind: file.artifact.kind,
        exists: file.text != null,
        text,
        digest: file.text == null ? null : demoDigest(file.text),
        lineEnding: "lf" as const,
        bom: false,
        editability: file.artifact.editability,
        sharing: file.artifact.sharing,
        analysis: demoAnalysis(file, text),
        snapshots: file.history.length,
      });
    },
    async check(targetId: string, text: string, base: string | null): Promise<ConfigSaveCheck> {
      const file = await find(targetId);
      const current = file.text == null ? null : demoDigest(file.text);
      const analysis = demoAnalysis(file, text);
      const secrets = demoSecrets(file.text ?? "", text);
      return {
        analysis,
        blocked: file.artifact.editability.kind === "readOnly"
          ? file.artifact.editability.reason
          : !analysis.syntaxOk ? "the file does not parse; saving it could stop the agent CLI from starting" : null,
        secrets,
        sharing: file.artifact.sharing,
        sharedSecretRisk: secrets.length > 0 && ["tracked", "untracked", "unknown"].includes(file.artifact.sharing),
        security: demoSecurity(file, file.text ?? "", text),
        conflict: current !== base,
        currentDigest: current,
        unchanged: file.text != null && file.text === text,
      };
    },
    async save(targetId: string, text: string, base: string | null): Promise<ConfigSaveOutcome> {
      const file = await find(targetId);
      const current = file.text == null ? null : demoDigest(file.text);
      if (current !== base) throw conflict(file);
      record(file, file.text == null ? "create" : "edit");
      file.text = text;
      refresh(file);
      return clone({ digest: demoDigest(text), snapshot: file.history[0].snapshot });
    },
    async history(targetId: string): Promise<ConfigSnapshot[]> {
      return clone((await find(targetId)).history.map((item) => item.snapshot));
    },
    async snapshot(targetId: string, snapshotId: string): Promise<ConfigSnapshotText> {
      const item = (await find(targetId)).history.find((entry) => entry.snapshot.id === snapshotId);
      if (!item) throw new Error("Not found: snapshot");
      return { exists: item.text != null, text: item.text };
    },
    async restore(targetId: string, snapshotId: string, base: string | null): Promise<string | null> {
      const file = await find(targetId);
      const item = file.history.find((entry) => entry.snapshot.id === snapshotId);
      if (!item) throw new Error("Not found: snapshot");
      if ((file.text == null ? null : demoDigest(file.text)) !== base) throw conflict(file);
      record(file, "restore");
      file.text = item.text;
      refresh(file);
      return file.text == null ? null : demoDigest(file.text);
    },
    purge(targetId: string | null): Promise<number> {
      let count = 0;
      for (const file of all()) {
        if (targetId == null || file.artifact.targetId === targetId) {
          count += file.history.length;
          file.history = [];
        }
      }
      return Promise.resolve(count);
    },
    templates(): Promise<ConfigTemplate[]> {
      return Promise.resolve([
        { id: "claude-project-instructions", agent: "claude-code" as const, kind: "instructions" as const, scope: "project" as const, label: "Project CLAUDE.md", relativePath: "{project}/CLAUDE.md", needsName: false, body: "# Project\n\n" },
        { id: "claude-local-instructions", agent: "claude-code" as const, kind: "instructions" as const, scope: "projectLocal" as const, label: "Personal CLAUDE.local.md", relativePath: "{project}/CLAUDE.local.md", needsName: false, body: "# My notes for this project\n\n" },
        { id: "claude-project-skill", agent: "claude-code" as const, kind: "skill" as const, scope: "project" as const, label: "Project skill", relativePath: "{project}/.claude/skills/{name}/SKILL.md", needsName: true, body: "---\nname: {name}\ndescription: What this skill does and when to use it.\n---\n\n# {name}\n" },
        { id: "codex-project-agents", agent: "codex" as const, kind: "instructions" as const, scope: "project" as const, label: "Project AGENTS.md", relativePath: "{project}/AGENTS.md", needsName: false, body: "# Agents\n\n" },
      ]);
    },
    async newFile(templateId: string, folder: string | null, name: string | null): Promise<NewConfigTarget> {
      const template = (await this.templates()).find((item) => item.id === templateId);
      if (!template) throw new Error(`Not found: template ${templateId}`);
      if (template.needsName && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name ?? "")) {
        throw new Error("Not saved: use letters, digits, - and _ only (up to 64 characters)");
      }
      if (template.relativePath.startsWith("{project}") && !folder) throw new Error("Not saved: choose a project folder first");
      const relative = template.relativePath.replace("{project}/", "").replace("{name}", name ?? "");
      const path = `${folder ?? DEMO_HOME}\\${relative.replace(/\//g, "\\")}`;
      const existing = all().find((file) => file.artifact.path.toLowerCase() === path.toLowerCase() && file.artifact.agent === template.agent);
      const body = template.body.replace(/\{name\}/g, name ?? "");
      if (existing) return clone({ targetId: existing.artifact.targetId, path, exists: existing.text != null, template: { ...template, body } });
      const created = demoArtifact(`new-${extra.length}`, template.agent, template.kind, template.scope, "markdown", path, relative, "startup", null);
      extra.push(created);
      return clone({ targetId: created.artifact.targetId, path, exists: false, template: { ...template, body } });
    },
    evidence(_folder: string, targetIds: string[]): Promise<ConfigEvidence[]> {
      return Promise.resolve(targetIds.map((targetId) => {
        const file = all().find((item) => item.artifact.targetId === targetId);
        const lazy = file?.artifact.timing === "lazy" || file?.artifact.kind === "skill";
        return {
          targetId,
          path: file?.artifact.path ?? "",
          sessionsSeen: lazy ? 3 : 0,
          sessionsExamined: 7,
          lastSession: lazy ? demoSessions[0].id : null,
          lastAgent: lazy ? file!.artifact.agent : null,
          lastTurn: lazy ? 12 : null,
          lastSeen: lazy ? ago(5) : null,
          recordedChars: lazy ? file?.text?.length ?? null : null,
          fingerprintMatches: lazy && file?.artifact.kind !== "skill" ? true : null,
          invocations: file?.artifact.kind === "skill" ? 4 : 0,
        };
      }));
    },
    probe(targetIds: string[]): Promise<ConfigProbe[]> {
      return Promise.resolve(targetIds.map((targetId) => {
        const file = all().find((item) => item.artifact.targetId === targetId);
        return { targetId, digest: file?.text == null ? null : demoDigest(file.text), error: file ? null : "not listed" };
      }));
    },
    cliVersions(): Promise<CliVersion[]> {
      return Promise.resolve([
        { agent: "claude-code" as const, program: "claude", path: `${DEMO_HOME}\\.local\\bin\\claude.exe`, version: "2.1.3 (Claude Code)", error: null },
        { agent: "codex" as const, program: "codex", path: null, version: null, error: "codex was not found on PATH" },
      ]);
    },
    /** Change a file as if another program had, for exercising conflicts. */
    touch(targetId: string, text: string) {
      const file = all().find((item) => item.artifact.targetId === targetId);
      if (file) { file.text = text; refresh(file); }
    },
    reset() {
      project = DEMO_PROJECT;
      files = demoConfigFiles(project);
      extra.length = 0;
    },
  };
}

export const demoConfig = demoConfigStore();
