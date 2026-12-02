# Factory

A self-hosted agent software factory on Cloudflare. Connect GitHub repositories, label issues, and let Codex or Claude Code agents implement them in isolated containers. Factory opens a pull request, fixes failing CI until it is green, and closes the issue. Low-risk tickets can merge automatically.

Factory runs on Cloudflare Workers, D1, R2, Queues and Containers (the [Sandbox SDK](https://developers.cloudflare.com/sandbox/)). Agents use your own ChatGPT (Codex) or Claude (Claude Code) subscriptions. No model API keys are required.

> Subscriptions are subject to OpenAI's and Anthropic's terms. Check that your plan permits the way you share and automate it.

## How it works

1. Team members sign in with Google Workspace. Only domains in `ALLOWED_EMAIL_DOMAINS` are accepted.
2. On **Subscriptions**, each member connects a ChatGPT account for Codex by device-code sign-in or by importing a Codex `auth.json`, or a Claude Pro/Max account for Claude Code by pasting a token from `claude setup-token`. **Replace token** swaps in a fresh Claude token. Subscriptions are private by default; owners can share one with the team. **Test connection** runs a small coding task and its tests.
3. Install your Factory GitHub App on selected repositories and import their issues.
4. Assign a ticket to an agent, or label it for automatic pickup. The pool picks an idle permitted subscription with available usage, preferring the least recently used account.
5. The agent (Codex or Claude Code, matching the subscription) clones the repository, implements the ticket and runs tests in a disposable container. Before every push, a fresh agent session reviews the change adversarially; high and medium findings go back to the agent to fix, up to three rounds, and changes that only bump dependency versions skip the review. A requirement that needs another issue's unmerged work (for example a table a sibling ticket adds) is not sent back for fixing: the work so far is pushed for review, the issue is labelled `<prefix>:waits-on` and stays open, and nothing merges automatically. Later runs on that branch respect the label; remove it once the outstanding work is done. A separate supervisor publishes the changes as a branch and ready-for-review PR, then watches checks, commit statuses and Actions runs on the PR head. Failed CI is fed back to Codex, which pushes repairs to the same branch until CI is green. Only then does the supervisor close the issue and move the ticket to Done.

Subscriptions keep their own usage windows; the pool never combines or extends quotas. An agent can be pinned to Codex or Claude subscriptions, or use any available one. A custom model requires a pinned agent and must be available to that subscription; blank uses the CLI's default. Claude usage windows (five-hour and weekly) are read from each run's rate-limit events. Interrupted runs retry with exponential backoff (one to fifteen minutes). Exhausted subscriptions wait for reset; revoked credentials need reconnecting; reconnected within six hours, the same durable job resumes. A job whose starts keep failing for six hours (for example a subscription left disconnected) fails with the reason, so Factory's retry can pick another subscription. Recovery appends to a run's log rather than replacing it, and a lost container is named as the cause.

Owners, and team members using a shared subscription, can **Disable subscription** to exclude it from new work without disconnecting it. Running jobs finish normally.

## Labels and risk

Factory-owned GitHub labels use a configurable prefix (`NEXT_PUBLIC_LABEL_PREFIX`, default `factory`):

| Label | Meaning |
| --- | --- |
| `factory:ready` | Request automatic pickup |
| `factory:done` | Applied when Factory completes a ticket |
| `factory:risk:low` / `medium` / `high` | Risk rating set from the project board |

`risk:low` and `severity:low` are also recognised. Conflicting labels keep the highest risk. Low-risk PRs merge automatically after green CI with a merge commit, so every PR commit lands unchanged. Factory never squashes or rebases; if a repository disallows merge commits, the PR is left for review. Unrated tickets never auto-merge, and auto-merge never bypasses branch protection.

## Automatic pickup and the work board

Enable **Background worker** to react to GitHub issue events with the browser closed. Verified webhooks update the ticket and enqueue pickup immediately; finished runs enqueue another pickup to fill free slots. Tickets must be open, in intake/assigned, and unassigned or assigned to a Factory worker. Tickets with a previous run need manual review and restart.

The pool starts with 10 agents, adjustable to 15 or 20. Each run gets its own Sandbox container (capacity 20). Each enabled subscription still runs one job at a time. Every five minutes a fallback reconciles the 24 least-recently-refreshed boards. Queue messages retry busy or interrupted checks; exhausted retries go to the dead-letter queue.

**Work board** is the global kanban: Needs preparation, Queued, Running, Waiting, Review, Needs attention, Done. It also lists recently completed runs and open Factory PRs awaiting review. Click a running ticket or **Watch live** to stream its redacted execution log (commands, results, file changes and messages) over server-sent events. Closing the browser never stops a job.

Displayed times use Australia/Sydney. Stored timestamps are UTC.

## Memory

Factory remembers what it learns about your software. Before each run it ranks the active memories for the project, plus global ones, and adds the best within the project's character budget to the prompt. Ranking uses weight, outcomes and relevance to the ticket; pinned memories always go first. Memory is framed as context that may be outdated, never as permission.

- **Teach it**: add conventions, architecture notes, gotchas and commands on the **Memory** page, over the API (`POST /api/v1/memories`), or via MCP (`factory_create_memory`).
- **It learns**: at the end of a run Codex may write durable learnings. They wait in **Needs review** as suggested project memories at low weight (20), linked to the run and ticket that produced them, and reach no prompt until a person accepts one. A project can opt in to using its own agent learnings without review. Agents never write global memory. Rediscovering a learning raises its weight by 5, up to 60.
- **Outcomes tune it**: memories used by a run that reaches green CI gain score, and memories used by a failed run lose it. Agent memories that keep failing are archived automatically.
- **You tune it**: edit content or kind, set weight 0 to 100, pin, archive or accept suggestions. Each project has a per-run budget. **Preview** shows the exact block a ticket would receive. Every change is audited with its actor and can be reverted.

## Plans and agent collaboration

Label a large issue `factory:plan` to have a planner agent carve it up. The planner inspects the repository without changing it and proposes subtasks with dependencies and likely files. Tasks that touch the same files in parallel are flagged. Approve the plan on the **Plans** page, or enable auto-approve per project on the Memory page. Factory then creates GitHub sub-issues labelled `factory:ready` that inherit the epic's Factory risk label.

A ready issue that depends on another open issue waits until that issue closes. Factory reads GitHub's "blocked by" links and lines in the issue body such as `Depends on #12` or `Blocked by: #3, #4`, checked just before each pickup.

- A subtask is not picked up until every ticket it builds on is closed.
- Each subtask run sees the epic's goal, the planner's approach, sibling status and the epic thread.
- Finished runs post handoff notes (new interfaces, things siblings must know) to the epic thread, which is mirrored as GitHub comments. Team members can add guidance to the thread from the Plans page or `POST /api/v1/tickets/{id}/messages`.
- Factory closes the epic once all its subtasks are closed.

- While a run is working, Codex has a live MCP channel (`/api/runs/mcp`). It can search memory, propose learnings, read the epic thread, post updates for sibling agents, and check sibling status. Each run gets its own token, which works only while that run is running. The token covers only that run's project and epic, and each run can post at most 8 updates and propose at most 10 memories.
- Applying a plan is crash-safe. Each sub-issue carries a hidden task marker, so an interrupted apply finds what it already created instead of duplicating it. Stuck applies resume on the next automation pass, and webhook or sync imports link marked issues back to their epic.

Thread messages and memory are shared across agents but treated as untrusted context in prompts.

## Factory Blueprints (workflows as code)

On the **Blueprints** page (or over `/api/v1/blueprints` and MCP), define software factory workflows as declarative YAML rather than hardcoding flow logic into prompts:

- **Stages**: discrete stations (`triage`, `spec`, `implement`, `handoff`, etc.) with focused prompts and execution modes (`assess` read-only, `plan`, or `implement`).
- **Semantic transitions**: conditional `to` / `when` rules evaluated by the coordinating agent (including fast-track skips and revision loops like `spec -> spec` on feedback), plus an explicit **foreman escape hatch** (`override: true` with rationale) when requester instructions or agent judgment justify stepping outside the declared graph. An empty blueprint (`stages: {}`) acts as a pure dynamic orchestrator.
- **Human gates**: explicit checkpoints (`within` or `after` a stage, or on a specific transition) that pause work until a person approves, requests changes with feedback, or rejects. Pending gates block automatic pickup until decided.
- **Decoupled workers**: `workers` define provider, model, base prompt, sandbox mode, and context mode (`shared` vs `fresh`) independently of stages, so multiple stages can share a worker's accumulated context or isolate across distinct workers.
- **Base templates & inheritance**: reusable base blueprints (`standard-4-stage`, `schema-gated`, `direct-implement`, `dynamic-orchestrator`, or custom org templates) can be extended per project with `extends: <base-slug>`.
- **Live visualization, bottlenecks & benchmarking**: the Blueprints page renders the stage graph with live queue depths, bottleneck highlights, per-stage latency/token/gate/override metrics, and version-by-version benchmark tables.

## Morning digest (optional)

After 07:00 Sydney time, the cron sends one daily email summarising unfinished tickets and open Factory PRs through [PaperBoy](https://github.com/yumaitau/paperboy), a self-hosted transactional email service. Set `PAPERBOY_API_URL`, `PAPERBOY_API_KEY` and `PAPERBOY_FROM` to enable it. Recipients are `PAPERBOY_DIGEST_TO`, or every user on an allowed domain.

## HTTP API and MCP

Factory exposes the same operations over HTTP and MCP, so other agents can run it: create tickets (queued, planned as an epic, or left for preparation), start, stop and prompt runs, read run logs and sessions, move and retry tasks, set risk and assignment, sync repositories and issues, accept and merge reviews, tune memory and roll back its changes, set project memory and planning settings, and control the worker pool and subscriptions, including sharing them and refreshing their limits. Creating API keys and connecting or disconnecting subscriptions stay in the app, because they handle credentials.

- Catalog: `GET /api/v1`
- OpenAPI: `GET /api/v1/openapi.json`
- MCP (Streamable HTTP): `/api/mcp`

Authenticate with `Authorization: Bearer <key>`. Create a personal key on **API keys**; it acts as you, and the page shows a ready MCP client configuration:

```json
{ "mcpServers": { "factory": { "type": "http", "url": "https://<factory>/api/mcp", "headers": { "Authorization": "Bearer fk_…" } } } }
```

Keys are shown once, stored as SHA-256 digests, expire after 90 days, stop working when their owner may no longer sign in, and can be revoked at any time. They are created only in the app, never over the API. Calls that change anything need a bearer key; a browser session can only read, and cross-origin browser requests are refused. The shared `FACTORY_API_KEY` still works for read-only operations, memory, plans and the daily digest. Operations marked `person` in the catalog, which include posting team guidance to an epic thread, need a personal key or a session, and forcing an extra digest needs a personal key. One MCP request may batch at most 20 messages. MCP tools are named `factory_*` and map one-to-one to the `/api/v1` routes.

## Architecture

- **Main app** (repository root): Next.js on OpenNext for Cloudflare. UI, Google SSO (Better Auth), GitHub App integration, D1 metadata, Queue consumer and cron.
- **Runner** (`sandbox-runner/`): Worker with the Cloudflare Sandbox SDK, Codex CLI and Claude Code. One container and process per job.
- **`CODEX_VAULT`**: private R2 bucket holding AES-GCM encrypted Codex logins and Claude tokens, job records and results, keyed by the runner-only `CODEX_AUTH_KEY`. Tokens never enter D1 or browser responses.
- GitHub credentials stay in the supervisor's root-only directory. The agent runs as an unprivileged user without them. Publication uses a separate pristine clone, so agent-controlled Git config cannot reach the installation token.
- Each implementation or repair attempt has a 45-minute limit. Container loss is reported as failure, never success.
- Every run on an installation shares one GitHub rate limit. When GitHub reports a primary or secondary limit (`retry-after`, `x-ratelimit-remaining: 0`, or a rate-limit message), the supervisor waits for the reset, up to 65 minutes, and logs the wait instead of failing the run. Other 403s are permission errors and fail at once. Polling GETs are conditional, so unchanged answers (304) do not use up the limit. Repeated secondary limits back off exponentially, and time spent waiting does not count toward CI deadlines. Idempotent requests (GET, PATCH, DELETE) retry server errors with jittered backoff; POST and PUT never retry, so a lost response cannot open a second PR or comment, or repeat a merge.

## Local development

Requires Node 22+, pnpm 10 and a Cloudflare account for Containers.

```bash
pnpm install
cp .dev.vars.example .dev.vars   # fill in values; see SECRETS.md
pnpm d1:migrate:local
pnpm dev
```

Checks:

```bash
pnpm test         # unit and integration tests
pnpm typecheck
pnpm lint
pnpm test:e2e     # Playwright; uses a local-only test session, no real credentials
(cd sandbox-runner && pnpm install && pnpm run typecheck)
```

Never enable `E2E_AUTH_ENABLED` or `E2E_DISABLE_AUTH_RATE_LIMIT` in production.

## Deploying

1. **Create Cloudflare resources** and put their names/IDs in `wrangler.jsonc` and `sandbox-runner/wrangler.jsonc`:

   ```bash
   pnpm exec wrangler d1 create factory              # copy database_id into wrangler.jsonc
   pnpm exec wrangler r2 bucket create factory-artifacts
   pnpm exec wrangler r2 bucket create factory-cache
   pnpm exec wrangler r2 bucket create factory-codex-vault
   pnpm exec wrangler queues create factory-events
   pnpm exec wrangler queues create factory-events-failed
   ```

   Add a `routes` entry to `wrangler.jsonc` if you want a custom domain.

2. **Create a Google OAuth client** and a **GitHub App** as described in [SECRETS.md](SECRETS.md).

3. **Deploy the runner** (Docker must be running to build the container image):

   ```bash
   cd sandbox-runner
   pnpm install
   pnpm exec wrangler secret put RUNNER_SHARED_SECRET
   pnpm exec wrangler secret put CODEX_AUTH_KEY
   pnpm run deploy
   ```

4. **Deploy the main app**:

   ```bash
   pnpm d1:migrate:remote
   pnpm exec wrangler secret put BETTER_AUTH_SECRET   # repeat for each secret in SECRETS.md
   NEXT_PUBLIC_APP_NAME="Factory" NEXT_PUBLIC_LABEL_PREFIX=factory pnpm run deploy
   ```

Apply migrations before deploying the main app. Deploying with `--keep-vars` preserves variables set in the dashboard. Keep `CODEX_AUTH_KEY` stable across deployments, and keep the Docker image's Sandbox SDK tag aligned with the runner package version. Running jobs keep their current container until their next attempt.

### Required CI checks

Factory completes a ticket on verified green CI. The one exception is a low-risk ticket in a repository that has no CI at all, described below. Required checks are read from classic branch protection and active repository or organisation rulesets on the PR base branch, at every poll and immediately before closing. A policy Factory cannot read, or any required-workflow rule (with or without named status checks), keeps the ticket open. Named required status checks are recommended: every one of them must report before CI counts as green. Without any, Factory judges whatever CI reports on the head commit and needs at least one successful check. Failed, cancelled and timed-out checks are never green, and pending or missing required checks keep the ticket waiting. Skipped and neutral checks count as passing, as they do for GitHub, so a conditional job that did not run does not block a ticket; on their own they are not enough when no required checks are configured. Green must be seen twice on the same head before the ticket closes. Draft PRs keep the ticket open. Review approvals still gate non-low-risk merges.

AI review bots (CodeRabbit, Sourcery, Greptile, Ellipsis, CodeAnt, Qodo) are not CI: their statuses are ignored unless a branch rule names them as required. If nothing at all registers on a PR within 30 minutes, Factory releases the subscription and leaves the PR in Review with the issue open, without merging. CI that has registered but stays pending, including configured required checks that never report, is given 2 hours instead. A repository with no workflow files and no required checks can only get CI from an external app: if none has reported after 5 minutes, Factory merges a non-draft low-risk PR through the same recorded merge path and closes the issue. An external CI app slower than that does not hold the merge. If GitHub or Factory blocks the merge, or the PR is not low risk, the PR is left for review with the issue open. After a low-risk merge, Factory watches the default-branch pipeline and repairs failures, waiting up to 2 hours for queued jobs. If no pipeline registers on the merge commit within 10 minutes, the PR's CI is taken as final and the issue closes.

Repairs also fix failures that predate the ticket, and the adversarial review of a repair is told it is one, so it does not revert those fixes as out of scope. If no repository change can fix CI (a workflow edit, a secret or a GitHub setting), the agent says why and the run stops for a person instead of retrying. So does CI that three repairs in a row could not change: another attempt would repeat them. When GitHub itself refuses to run jobs (Actions billing, budget or artifact storage quota), Factory asks GitHub to re-run the failed jobs once, then re-checks the PR after 1, 3, 6, 12, 24 and 24 hours without spending agent work; re-runs need the App's Actions write permission; without it the run log says GitHub refused the re-run, and Factory waits for someone to re-run them. If an agent makes no change because the work is already done, a second agent tries to refute that; only a confirmed claim closes the issue, with the evidence as a comment. If it makes no change because no repository change can do the ticket, it says why instead: Factory skips that check, records the reason and makes one fresh attempt before leaving the ticket to a person. If review findings remain after the fix rounds, the PR is still pushed, the issue's low-risk label is removed and the findings are posted, so nothing merges automatically. A pull request that changes the `next` or `@opennextjs/*` version never merges automatically, whatever its risk: those upgrades have taken Cloudflare apps down with CI green.

Before pushing, Factory runs the repository's own `lint`, type check, unit test and `build` scripts in the sandbox (pnpm and npm lockfiles), so broken changes don't take CI runners. Only failures that pass on the base commit go back to the agent, for up to two fix passes; anything already broken or not runnable there is left to CI. CI still runs everything and decides every merge.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
