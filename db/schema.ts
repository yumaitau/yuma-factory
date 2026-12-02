import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/* -------------------------------------------------------------------------- */
/* Better Auth tables (plural names, used by lib/auth.ts).                    */
/* -------------------------------------------------------------------------- */

export const rateLimits = sqliteTable("rate_limits", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: integer("last_request").notNull(),
});

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" })
    .notNull()
    .default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }).default(
    false,
  ),
});

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

export const accounts = sqliteTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("accounts_user_provider_idx").on(table.userId, table.providerId),
  ],
);

export const verifications = sqliteTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }),
    updatedAt: integer("updated_at", { mode: "timestamp" }),
  },
  (table) => [index("verifications_identifier_idx").on(table.identifier)],
);

/* -------------------------------------------------------------------------- */
/* Factory domain                                                             */
/* -------------------------------------------------------------------------- */

/**
 * A GitHub App installation connected by a Factory user. Installation access
 * tokens are short-lived and minted on demand from the app private key, so we
 * only persist the installation id + account metadata here, never a token.
 */
export const githubInstallations = sqliteTable(
  "github_installations",
  {
    id: text("id").primaryKey(),
    installationId: integer("installation_id").notNull().unique(),
    accountLogin: text("account_login").notNull(),
    accountType: text("account_type").notNull(), // 'Organization' | 'User'
    connectedByUserId: text("connected_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("github_installations_account_idx").on(table.accountLogin)],
);

/** A connected repository, rendered as a project card on the dashboard. */
export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    installationId: text("installation_id")
      .notNull()
      .references(() => githubInstallations.id, { onDelete: "cascade" }),
    repoFullName: text("repo_full_name").notNull(), // owner/name
    repoId: integer("repo_id").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    description: text("description"),
    private: integer("private", { mode: "boolean" }).notNull().default(true),
    status: text("status").notNull().default("active"), // 'active' | 'archived'
    issuesSyncedAt: integer("issues_synced_at", { mode: "timestamp" }),
    // Characters of memory injected into each run prompt.
    memoryBudget: integer("memory_budget").notNull().default(6000),
    // Opt-in: this project's agent learnings skip review and go active. Off by default, so one bad run
    // cannot teach later runs unreviewed. The retired auto_learn column stays in the table, unread.
    activateLearnings: integer("activate_learnings", { mode: "boolean" }).notNull().default(false),
    // Planner breakdowns create subtasks without waiting for approval.
    autoApprovePlans: integer("auto_approve_plans", { mode: "boolean" }).notNull().default(false),
    // Where a merged change is deployed from. Null hides the Deploy control; Factory builds no pipelines.
    deploymentTarget: text("deployment_target"),
    // Active Factory Blueprint for this project (base template or project blueprint). Null = dynamic default.
    blueprintId: text("blueprint_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("projects_repo_uidx").on(table.repoId)],
);

/**
 * A registered agent, owned by a Factory user. Ownership drives the
 * "my agents vs my co-founder's agents" attribution on the boards.
 */
export const agents = sqliteTable(
  "agents",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Display accent so each owner's agents are visually distinct on a board.
    color: text("color").notNull().default("#6366f1"),
    // Optional model; null uses the subscription default.
    modelId: text("model_id"),
    // 'codex' | 'claude' pins the agent CLI; null uses any available subscription.
    provider: text("provider"),
    systemPrompt: text("system_prompt"),
    status: text("status").notNull().default("idle"), // 'idle' | 'working' | 'disabled'
    automationSlot: integer("automation_slot").unique(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("agents_owner_idx").on(table.ownerUserId)],
);

/** A GitHub issue pulled into the factory and moved through the workflow. */
export const tickets = sqliteTable(
  "tickets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    githubIssueNumber: integer("github_issue_number").notNull(),
    githubIssueId: integer("github_issue_id").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    labels: text("labels"), // JSON array of label names
    githubState: text("github_state").notNull().default("open"), // 'open' | 'closed'
    // Factory workflow stage.
    stage: text("stage").notNull().default("intake"),
    // Assigned agent (nullable until an agent picks it up).
    assignedAgentId: text("assigned_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    htmlUrl: text("html_url").notNull(),
    // Epic this subtask was carved from; its goal and thread flow into the prompt.
    parentTicketId: text("parent_ticket_id"),
    // `<planId>:<taskKey>` for subtasks created from a plan; survives issue renames.
    planTask: text("plan_task"),
    // Set when a human moves the ticket back; earlier runs stop blocking pickup.
    requeuedAt: integer("requeued_at", { mode: "timestamp" }),
    // Rotate rejected dispatches so old unstartable tickets cannot starve new work.
    dispatchCheckedAt: integer("dispatch_checked_at", { mode: "timestamp" }),
    // Current Factory Blueprint stage (e.g. triage, spec, implement, handoff, end). Null when dynamic/unassigned.
    blueprintStage: text("blueprint_stage"),
    // When the ticket entered its current blueprint stage (for live queue & bottleneck metrics).
    blueprintStageEnteredAt: integer("blueprint_stage_entered_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("tickets_parent_idx").on(table.parentTicketId),
    uniqueIndex("tickets_plan_task_uidx").on(table.planTask),
    uniqueIndex("tickets_project_issue_uidx").on(
      table.projectId,
      table.githubIssueNumber,
    ),
    index("tickets_stage_idx").on(table.stage),
    index("tickets_agent_idx").on(table.assignedAgentId),
    index("tickets_blueprint_stage_idx").on(table.blueprintStage),
  ],
);

/** A single attempt by an agent to work a ticket in a sandbox. */
export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    ticketId: text("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("queued"), // queued|running|succeeded|failed|cancelled
    sandboxId: text("sandbox_id"),
    codexAccountId: text("codex_account_id"),
    requestedByUserId: text("requested_by_user_id"),
    modelId: text("model_id").notNull(),
    mode: text("mode").notNull().default("implement"), // implement|plan
    // Rolling log stored inline for small runs; large logs go to R2 (logKeyR2).
    log: text("log").notNull().default(""),
    logKeyR2: text("log_key_r2"),
    pullRequestUrl: text("pull_request_url"),
    // Last seen GitHub state of pullRequestUrl: open|merged|closed. Closed PRs leave the Work board.
    pullRequestState: text("pull_request_state"),
    pullRequestCheckedAt: integer("pull_request_checked_at", { mode: "timestamp" }),
    // Usage reported by the Codex run.
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    startedAt: integer("started_at", { mode: "timestamp" }),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    // Branch this run publishes to; a follow-up run reuses its parent's branch and PR.
    branchName: text("branch_name"),
    // The finished run a follow-up prompt continued from.
    parentRunId: text("parent_run_id"),
    // Agent's latest plan, replaced wholesale: JSON [{content, status: pending|inProgress|completed|canceled}].
    plan: text("plan"),
    // 1 for a fresh attempt; an automatic retry is its failed parent's attempt + 1.
    attempt: integer("attempt").notNull().default(1),
    // Set when a run fails: retry | retry_once | human (lib/run-retry.ts).
    failureKind: text("failure_kind"),
    // Last seen head commit of pullRequestUrl. Evidence recorded on any other commit is stale.
    pullRequestHeadSha: text("pull_request_head_sha"),
    // Blueprint context for this run (stage, decoupled worker name, blueprint id & version).
    blueprintId: text("blueprint_id"),
    blueprintVersion: integer("blueprint_version"),
    blueprintStage: text("blueprint_stage"),
    blueprintWorker: text("blueprint_worker"),
  },
  (table) => [
    index("runs_ticket_idx").on(table.ticketId),
    index("runs_agent_idx").on(table.agentId),
    index("runs_status_idx").on(table.status),
  ],
);

/**
 * A run's agent session timeline: what the agent thought and did, and what people asked of it.
 * seq is monotonic per run and assigned on insert. Agent activities dedupe on sourceKey.
 */
export const runActivities = sqliteTable(
  "run_activities",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(), // thought|action|elicitation|response|error|prompt
    body: text("body").notNull().default(""),
    // type=action only: verb, its short target, and a truncated result.
    action: text("action"),
    parameter: text("parameter"),
    result: text("result"),
    // thought/action only: hidden once a later agent activity arrives.
    ephemeral: integer("ephemeral", { mode: "boolean" }).notNull().default(false),
    signal: text("signal"), // prompt only: 'stop' | null
    authorUserId: text("author_user_id"),
    // `<bridge process>:<n>` from the runner; null for prompts.
    sourceKey: text("source_key"),
    // prompt only: when the runner took it, or when it was applied on the app side.
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("run_activities_seq_uidx").on(table.runId, table.seq),
    uniqueIndex("run_activities_source_uidx").on(table.runId, table.sourceKey),
    index("run_activities_ticket_idx").on(table.ticketId),
  ],
);

/**
 * Review evidence for a run: a check, command, preview or note, pinned to the commit it ran against.
 * Only records on the pull request's current head count toward review (lib/review-evidence.ts).
 */
export const runEvidence = sqliteTable(
  "run_evidence",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // check|command|preview|note
    name: text("name").notNull(),
    sourceSha: text("source_sha").notNull(),
    environment: text("environment"),
    startedAt: integer("started_at", { mode: "timestamp" }),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    result: text("result").notNull().default("unknown"), // passed|failed|skipped|unknown
    url: text("url"),
    logKey: text("log_key"),
    recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("run_evidence_uidx").on(table.runId, table.sourceSha, table.kind, table.name),
    index("run_evidence_ticket_idx").on(table.ticketId),
  ],
);

/**
 * A person's acceptance of one pull request head. Accepting never merges. A new head supersedes it;
 * superseded rows stay as history. At most one active acceptance per pull request.
 */
export const reviewAcceptances = sqliteTable(
  "review_acceptances",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    pullRequestUrl: text("pull_request_url").notNull(),
    headSha: text("head_sha").notNull(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("active"), // active|superseded
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    supersededAt: integer("superseded_at", { mode: "timestamp" }),
  },
  (table) => [
    uniqueIndex("review_acceptances_active_uidx").on(table.pullRequestUrl).where(sql`status = 'active'`),
    index("review_acceptances_ticket_idx").on(table.ticketId, table.createdAt),
  ],
);

/**
 * One row per merge attempt, by a person or by Factory's low-risk policy, naming the head SHA.
 * The partial unique index admits one pending or merged row per pull request: concurrent
 * attempts resolve to a single GitHub merge and share its recorded result.
 */
export const mergeEvents = sqliteTable(
  "merge_events",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    pullRequestUrl: text("pull_request_url").notNull(),
    headSha: text("head_sha").notNull(),
    actor: text("actor").notNull(), // user|factory
    userId: text("user_id"),
    acceptanceId: text("acceptance_id"),
    status: text("status").notNull().default("pending"), // pending|merged|already-merged|blocked|refused|failed|abandoned
    mergeSha: text("merge_sha"),
    message: text("message"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
  },
  (table) => [
    uniqueIndex("merge_events_open_uidx").on(table.pullRequestUrl).where(sql`status in ('pending', 'merged')`),
    index("merge_events_ticket_idx").on(table.ticketId, table.createdAt),
  ],
);

/** Connected Codex and Claude subscriptions. Credentials live only in the runner's encrypted vault. */
export const codexAccounts = sqliteTable("codex_accounts", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull().default("codex"), // 'codex' | 'claude'
  ownerUserId: text("owner_user_id")
    .notNull()
    .references(() => users.id),
  label: text("label").notNull(),
  email: text("email"),
  accountKey: text("account_key").unique(),
  plan: text("plan"),
  status: text("status").notNull().default("disconnected"),
  shared: integer("shared", { mode: "boolean" }).notNull().default(false),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  limitsJson: text("limits_json"),
  error: text("error"),
  // Exclusive maintenance lock (reconnect, refresh, test). Runs hold accountLeases.
  activeRunId: text("active_run_id"),
  // Tickets this subscription may work on at the same time.
  maxRuns: integer("max_runs").notNull().default(3),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** One row per run executing on a subscription; a paused run releases its lease. */
export const accountLeases = sqliteTable("account_leases", {
  holderId: text("holder_id").primaryKey(),
  accountId: text("account_id").notNull().references(() => codexAccounts.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (table) => [index("account_leases_account_idx").on(table.accountId)]);

/** Singleton scheduler settings and last-cycle health. No credentials stored here. */
export const automation = sqliteTable("automation", {
  id: text("id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  userId: text("user_id").notNull().references(() => users.id),
  agentId: text("agent_id").notNull().references(() => agents.id),
  targetAgents: integer("target_agents").notNull().default(10),
  boardsTotal: integer("boards_total").notNull().default(0),
  lastEventAt: integer("last_event_at", { mode: "timestamp" }),
  lastEvent: text("last_event"),
  label: text("label").notNull().default("factory:ready"),
  leaseId: text("lease_id"),
  leaseUntil: integer("lease_until", { mode: "timestamp" }),
  lastStartedAt: integer("last_started_at", { mode: "timestamp" }),
  lastFinishedAt: integer("last_finished_at", { mode: "timestamp" }),
  lastScheduledAt: integer("last_scheduled_at", { mode: "timestamp" }),
  summary: text("summary").notNull().default("Waiting for first check."),
  error: text("error"),
  reposSynced: integer("repos_synced").notNull().default(0),
  issuesSynced: integer("issues_synced").notNull().default(0),
  runsStarted: integer("runs_started").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** One row per Sydney calendar day for the morning PaperBoy outstanding digest. */
export const digestSends = sqliteTable("digest_sends", {
  id: text("id").primaryKey(),
  sydneyDate: text("sydney_date").notNull().unique(),
  sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
  messageId: text("message_id"),
  recipientCount: integer("recipient_count").notNull().default(0),
  error: text("error"),
});

/* -------------------------------------------------------------------------- */
/* Memory and collaboration                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Team knowledge injected into run prompts. projectId null means every project.
 * Agents only write project-scoped memories; global ones come from people.
 */
export const memories = sqliteTable(
  "memories",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    // projectId or 'global'; lets the dedupe index cover global memories.
    scopeKey: text("scope_key").notNull(),
    contentKey: text("content_key").notNull(),
    kind: text("kind").notNull().default("note"), // convention|architecture|gotcha|command|decision|note
    content: text("content").notNull(),
    status: text("status").notNull().default("active"), // active|archived
    source: text("source").notNull(), // human|agent|planner
    sourceRunId: text("source_run_id"),
    sourceTicketId: text("source_ticket_id"),
    createdByUserId: text("created_by_user_id"),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    weight: integer("weight").notNull().default(50), // 0-100
    uses: integer("uses").notNull().default(0),
    successes: integer("successes").notNull().default(0),
    failures: integer("failures").notNull().default(0),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("memories_scope_content_uidx").on(table.scopeKey, table.contentKey),
    index("memories_project_idx").on(table.projectId, table.status),
  ],
);

/** Append-only audit trail; `before` holds prior content so edits can be rolled back. */
export const memoryEvents = sqliteTable(
  "memory_events",
  {
    id: text("id").primaryKey(),
    memoryId: text("memory_id").notNull().references(() => memories.id, { onDelete: "cascade" }),
    actor: text("actor").notNull(), // user:<id>|run:<id>|api|system
    action: text("action").notNull(),
    before: text("before"),
    after: text("after"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("memory_events_memory_idx").on(table.memoryId, table.createdAt)],
);

/** Memories injected into a run, so its outcome can reinforce or penalise them. */
export const runMemories = sqliteTable(
  "run_memories",
  {
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    memoryId: text("memory_id").notNull().references(() => memories.id, { onDelete: "cascade" }),
  },
  (table) => [uniqueIndex("run_memories_uidx").on(table.runId, table.memoryId)],
);

/** Subtask blocked until the ticket it depends on is closed. */
export const ticketDependencies = sqliteTable(
  "ticket_dependencies",
  {
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    dependsOnTicketId: text("depends_on_ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("ticket_dependencies_uidx").on(table.ticketId, table.dependsOnTicketId),
    index("ticket_dependencies_on_idx").on(table.dependsOnTicketId),
  ],
);

/** A planner's proposed breakdown of an epic into subtasks. */
export const plans = sqliteTable(
  "plans",
  {
    id: text("id").primaryKey(),
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull().unique(),
    status: text("status").notNull().default("proposed"), // proposed|applying|applied|rejected|failed
    summary: text("summary").notNull(),
    tasksJson: text("tasks_json").notNull(),
    error: text("error"),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: integer("decided_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("plans_ticket_idx").on(table.ticketId, table.createdAt)],
);

/** Epic thread: planner, agent handoffs and human guidance. Mirrored to the GitHub epic. */
export const agentMessages = sqliteTable(
  "agent_messages",
  {
    id: text("id").primaryKey(),
    threadTicketId: text("thread_ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    fromTicketId: text("from_ticket_id"),
    runId: text("run_id"),
    agentId: text("agent_id"),
    userId: text("user_id"),
    kind: text("kind").notNull(), // plan|handoff|human
    body: text("body").notNull(),
    githubCommentId: integer("github_comment_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("agent_messages_thread_idx").on(table.threadTicketId, table.createdAt)],
);

/**
 * Personal API keys for the HTTP API and MCP. A key acts as its owner. Only a SHA-256 digest is
 * stored; the key is shown once at creation. Keys are created and revoked in the app, never over the API.
 */
export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // First characters of the key, so people can tell keys apart.
    prefix: text("prefix").notNull(),
    hash: text("hash").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp" }),
  },
  (table) => [uniqueIndex("api_keys_hash_uidx").on(table.hash), index("api_keys_user_idx").on(table.userId)],
);

/* -------------------------------------------------------------------------- */
/* Factory Blueprints: stages, semantic transitions, human gates, metrics     */
/* -------------------------------------------------------------------------- */

/**
 * A Factory Blueprint as code (YAML).
 * kind = 'base': reusable org/platform template that projects can use directly or extend via `extends`.
 * kind = 'project': project-specific blueprint (optionally extending a base template).
 */
export const blueprints = sqliteTable(
  "blueprints",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    kind: text("kind").notNull().default("base"), // 'base' | 'project'
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    extendsSlug: text("extends_slug"),
    yaml: text("yaml").notNull(),
    version: integer("version").notNull().default(1),
    createdByUserId: text("created_by_user_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("blueprints_project_uidx").on(table.projectId),
    index("blueprints_kind_idx").on(table.kind),
  ],
);

/**
 * An explicit human gate raised within or at the transition out of a blueprint stage.
 * While status = 'pending', automation holds the ticket until a person approves, requests changes, or rejects.
 */
export const blueprintGates = sqliteTable(
  "blueprint_gates",
  {
    id: text("id").primaryKey(),
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    blueprintId: text("blueprint_id").references(() => blueprints.id, { onDelete: "set null" }),
    stage: text("stage").notNull(),
    targetStage: text("target_stage"),
    timing: text("timing").notNull().default("after"), // 'within' | 'after'
    status: text("status").notNull().default("pending"), // 'pending' | 'approved' | 'changes_requested' | 'rejected'
    question: text("question").notNull(),
    artifact: text("artifact"),
    approvers: text("approvers"), // JSON array of expected approver roles/teams
    feedback: text("feedback"),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: integer("decided_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("blueprint_gates_ticket_idx").on(table.ticketId, table.createdAt),
    index("blueprint_gates_status_idx").on(table.status, table.createdAt),
    index("blueprint_gates_blueprint_idx").on(table.blueprintId, table.stage),
  ],
);

/**
 * Append-only audit & metrics ledger of blueprint stage transitions, stage artifacts,
 * duration, token cost, and foreman overrides.
 */
export const blueprintTransitions = sqliteTable(
  "blueprint_transitions",
  {
    id: text("id").primaryKey(),
    ticketId: text("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    blueprintId: text("blueprint_id").references(() => blueprints.id, { onDelete: "set null" }),
    blueprintVersion: integer("blueprint_version"),
    fromStage: text("from_stage"),
    toStage: text("to_stage").notNull(),
    worker: text("worker"),
    ruleMatched: text("rule_matched"),
    reason: text("reason").notNull().default(""),
    summary: text("summary"),
    artifact: text("artifact"),
    overridden: integer("overridden", { mode: "boolean" }).notNull().default(false),
    gateId: text("gate_id"),
    durationMs: integer("duration_ms"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("blueprint_transitions_ticket_idx").on(table.ticketId, table.createdAt),
    index("blueprint_transitions_blueprint_idx").on(table.blueprintId, table.blueprintVersion, table.createdAt),
  ],
);
