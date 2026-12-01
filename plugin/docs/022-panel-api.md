# 022 Panel API

The DeepSeek Harness panel and conversation extensions use these management routes. The wire types are in [api.ts](../src/app/api.ts); the host mounts them in [http.ts](../src/app/http.ts). This contract does not give Hub or Worker Sessions management write authority.

## Transport and scope

Use `/orchestrator/api/` on the [loopback management origin](006-deployment.md#management-api) with `x-orchestrator-request: 1`. JSON responses are not cached. URL-encode each path parameter as one segment and encode query values separately. Send JSON bodies with `Content-Type: application/json` unless the route takes no body. The ordinary JSON body limit is 128 KiB; prompt payloads have their own configured bound.

Read `GET runtime` for the mounted project ID. Use `x-orchestrator-project-id: <mounted ID>` from the same view on project requests. The header checks scope; it does not select projects or grant authority. Never change the header on a pending save after a project switch. Use the [project scope contract](012-project-runtime.md#project-scope) for existing routes that also support legacy mounts.

| Status | Response and handling |
| --- | --- |
| `400` | `{error}` for malformed requests; validation can also return `issues: {path, message}[]` or a domain `code` with `values`. The new reads reject unsupported query keys and repeated parameters. |
| `403` | `{error}` when the management origin or request marker is invalid. |
| `404` | `{error}` or `{error, code, values}`. The operation or selected record does not exist in this mount; do not look up the same ID in a different mount. |
| `409` | `{error, code}` for `noProject`, `projectScopeRequired`, `staleProject`, `switching` or `projectConflict`, or a named operation conflict below. Refresh the original scope and revision before retrying. |
| `500` | `{error}`. A read failure is not an empty result. For a write, it does not establish whether the change persisted; read the current value and version before deciding whether to submit again. |

## Installation and projects

Use `GET onboarding` when opening the panel. Call `POST onboarding/github/verify` with `{cli}` for the host's dedicated GitHub CLI; this is not a token field. Only `status: "ready"` permits registration. `status: "blocked"` can be a successful HTTP round trip with a failed GitHub check. Use [model settings](#settings) when the view names missing development routes. Review the default run preset and runtime-mode reminder before submitting project creation.

| Method and relative path | Input and result |
| --- | --- |
| `GET runtime` | No input. Returns mounted project, mode, health of the mount and startup recovery summary. |
| `GET onboarding` | No input. Returns `OnboardingView`. |
| `POST onboarding/github/verify` | `{cli: string}`. Returns `OnboardingView`, without CLI diagnostics or credentials. |
| `GET projects` | No input. Returns `{activeProjectId, projects: ProjectView[]}`. |
| `POST projects` | `{repository: string, workspace: string, baseRef: string, policy?: PolicyConfig}`. Returns `{project: ProjectView, reused: boolean, restarting: boolean}`. |
| `POST projects/:projectId/select` | No body. Returns `{project: ProjectView, restarting: boolean}`. Poll `runtime` after a reported remount. |

[Installation API](012-project-runtime.md#installation-api) defines all installation view fields, identity and binding validation, registration reuse, and failure codes. A successful register or select is not evidence that a project is already mounted.

## Native project conversation

`GET project/conversation` takes no query or body and requires the explicit mounted project header. It returns `projectId`, `repository`, the `hubSessionId`, nullable `planId`, `running`, `awaitingHuman`, and `stage` (`alignment`, `planning`, `clarification`, `splitting`, `execution`, `waiting`, `paused`, `listening` or `starting`). The counts come from the shared attention summary. A local hold does not stop an in-progress Plan.

`workers` supplies the bound Worker `sessionId`, `ticketId`, title, display state and, when present, Plan/node IDs. `credentials` contains existing credential actions, never secret values. `quotas` contains the affected title, any Plan/node IDs, scope, reason (`exhausted`, `usage-missing` or `reserved`), effective limit and whether the affected ticket limit is overridden. `preset` contains the effective configuration and the executor block `revision`. Use the existing credential and settings-confirmation routes for controlled actions. Handoff confirmation itself is a native action-card operation, not an HTTP write.

## Plan graph

These three GETs require the explicit ID of a mounted managed project. Plan IDs are the registered Handoff IDs; node IDs are stable within the Plan. No route here takes a body.

| Relative path | Query | HTTP 200 |
| --- | --- | --- |
| `plans` | `offset` (default 0), `limit` (default 20, 1–100) | `{items: [{id, handoffId, specId}], total: number, next_offset: number \| null}` ordered by ID. The catalog includes registered Plans only. |
| `plans/:id` | `view=focus\|all` (default `focus`), `role=backend\|frontend` (optional) | Plan graph below. An unknown or unregistered ID returns `404 unknownPlan`. |
| `plans/:id/nodes/:nodeId` | None | Node detail below. An unknown Plan/node pair returns `404 unknownPlanNode`. |

The graph includes `id`, `handoffId`, `specId`, `revision`, `goal`, registration `status: "registered"`, `features: {id, kind}[]`, `frontier: string[]`, `nodes`, and `edges: {from: string, to: string}[]`. An edge goes from a predecessor to its dependent. There is one edge per visible dependency. `view=focus` selects executing and awaiting-human nodes plus their immediate predecessors; it can return no nodes. `view=all` includes every node of the current revision before role filtering. `role` filters the visible nodes, not the totals or `frontier`. `blockedBy` can refer to a node hidden by the current filter. `frontier` is the unclaimed dependency frontier, not a grant to dispatch.

- `backendCount` and `frontendCount` count all nodes of their respective roles. `stats.backend` and `stats.frontend` each contain `{total, delivered}` for the entire current revision. `delivered` counts formal Ticket receipts, not Worker reports, PR closures or queue intent.
- `summary` gives `status`, `running` and `awaitingHuman`. A Plan can be `in-progress` with `awaitingHuman > 0`; do not label the entire Plan stopped because a node needs attention. `paused` is an explicit Plan-wide or project-wide hold; `waiting` means no active or available step in the current projection. `completed` requires the applicable verified artifact or release outcome, not just all nodes delivered.
- Nodes contain `id`, `featureId`, `title`, `role`, `acceptance` (one-based Spec criterion refs), `demonstration`, `blockedBy`, optional `interfaceContract`, execution `status`, `action`, and `focused`. When present, `waiting_for`, `waiting_on`, `paused`, `attention`, `blockedReason`, `claim`, `delivery` and `recovery` explain the node's observed state. Render the action and reason as text, not just as a color.

`action` is the current step, not a delivery receipt. Use the following codes to select text for the panel:

| Meaning | Action codes |
| --- | --- |
| Preparing or doing work | `claimed`, `waiting-for-slot`, `queued`, `launch`, `resume`, `running`, `diagnose`, `reassigned` |
| Needs attention or verification | `answer`, `credential`, `delivery` (input delivery failed), `review`, `awaiting-delivery`, `blocked`, `quota-paused`, `waiting-for-budget`, `stalled` |
| Not currently executing | `idle`, `paused`, `failed`, `stopped`, `superseded`, `delivered` |

`blockedReason`, when present, is `predecessors`, `superseded-writers`, `plan-control`, `credential`, `answer`, `delivery`, `blocked`, `failed`, `quota-paused`, `waiting-for-budget`, `stalled`, `invalid-ticket-binding`, or `unverified-delivery`. `waiting_on` names the relevant predecessor or superseded writer references; a credential action points to controlled verification, never a secret field.

Node detail includes `criteria` with the original `{id, statement, observable, delivery}` for the node. Criterion `id` is the decimal string of its one-based Spec reference, as in the Ticket's delivery evidence. It also supplies addressed `instructions` and, when available, `ticketId`, `execution`, `ticketStage`, and recovery details. It can return a `superseded` definition with its replacement references. An unclaimed node has no execution evidence. The [Plan read projection](../src/app/views/plans.ts) is shared with Hub `plan/<id>` and `plan/<id>/node/<node-id>`; Hub pagination and background context are [separate from the HTTP filter](009-handoff.md#reads). The full attention counts and credential actions use [the attention API](015-scoped-attention.md#read-attention-and-request-verification) and remain independent of the selected graph filter.

## Ticket evidence

Use `ticketId` from node detail, not the node ID. All reads below take no query or body. Send the current project header; it is required for delivery-check, Ticket Actions, Plan delivery and artifact reads.

| Relative GET path | HTTP 200 |
| --- | --- |
| `tickets/:id` | `TicketPageView`: Ticket, stage, Mandate, worktree `execution`, Assignments (reports and independent reviews), Inputs and Threads, with `planId` and `mainline` when recorded. See [Ticket view](005-panel.md#reading-individual-records). |
| `tickets/:id/delivery-check` | Structured `TicketDeliveryEvidence`, below. The same facts feed Hub `ticket/<id>/delivery-check`. Missing Ticket: `404 unknownTicket`. |
| `tickets/:id/actions/:commit` | `ActionsEvidence` for the exact 40-character lowercase candidate SHA, shared with Hub `actions/ticket/<id>/commit/<commit>`. |
| `plans/:id/delivery` | `PlanIntegrationView` with actual verification, artifact and any separately authorized release evidence. |
| `plans/:id/artifact` | Available retained artifact bytes, not JSON. A download is not proof of publication. |

`TicketDeliveryEvidence` has `ticket_id`, nullable `assignment_id`, `base`, `candidate`, `generation`, `clean`, `missing`, `ready`, `ci_status`, `status` (`ready_to_queue` or `return_for_recheck`), `mainline`, and optional `formal_delivery`. The nested `evidence` has `observed_at`, the same ticket/revision IDs and mainline attempt, canonical `criteria`, version-scoped `local` results (tests, Doc Tree, both review axes, retained failures, retro and acceptance), `revisions` (verified base/candidate Git identity or `null`) and `ci: {status, required, evidence, failure?}`. Hub wraps that nested object as pageable JSON text; HTTP does not use the Hub's offsets or session cache. A missing or stale candidate is not ready even if an older complete record exists. A ready Ticket can still wait for verified mainline closure. See [delivery-check](013-development-verification.md#delivery-check) for evidence order and [Plan integration API](017-plan-integration.md#durable-verification) for Plan delivery and artifact fields and refusals.

Use the Actions route for job and artifact links. Before closure it reads live evidence for the verified candidate. After closure, pass `formal_delivery.receipt.candidate` from delivery-check; the result is the run, attempt, jobs and artifact references saved in the same transaction as formal closure. It remains the original observation after a rerun, PR detachment, worktree removal or restart. An older closure without that evidence snapshot returns `404 unknownTicket`, as does an unknown Ticket or unproven commit. Neither read triggers CI. A queue readiness result is not historical CI evidence.

For Hub Actions pages, follow `next_offset` after reading offset `0`. A Ticket that closes between pages invalidates its live evidence pagination; restart from offset `0` to read the saved result instead of appending to the live text.

`ActionsEvidence` includes `provider: "github-actions"`, `repository`, `work: {kind: "ticket", id}`, `sha`, exact job names in `required`, `satisfied`, and optional `reason` (`required_checks_unconfigured` or `required_workflow_unconfigured`). Each `checks` item has `{name, workflowId, status, conclusion: string | null, passed, run?, job?, artifacts}`. A run has `{id, attempt, sha, url, mergeSha?}`, a job `{id, url}`, and an artifact `{id, name, url, expired}`. These links do not guarantee current artifact availability; `expired` on a closed Ticket is the observation at closure. Malformed SHA or query is `400`. An unexpected evidence failure is a redacted `500`.

## Doc Tree

`GET doc-tree` requires the explicit mounted project header and takes no body. Supply at most one of each query key:

- `path`: defaults to `DOCS.md`. A repository-relative `.md` or `.markdown` path, at most 512 UTF-16 code units, using `/` between non-empty segments. No `.` or `..` segments, colon, backslash, control characters or unpaired surrogates. Resolve Markdown links relative to the returned document before asking for the next path; do not pass a URL, Git revision or fragment as `path`.
- `ticketId`: optional persistent Ticket ID in the same project (nonblank, at most 256 characters). Omit for mainline. The server never falls back to mainline if a Ticket read fails.

HTTP 200 returns `{path: string, markdown: string, source}`. `markdown` is unrendered, committed content; a renderer must treat it as untrusted text, not active HTML. The source is one of:

| `source.kind` | Remaining fields | Snapshot |
| --- | --- | --- |
| `mainline` | `{ref: string, commit: string, observedAt?: string}` | Configured local base ref, never the checkout's implicit `HEAD`. If a same-target verified queue or formal closure observation proves a newer mainline commit, use that locally available commit and include `observedAt` (ISO time of the remote observation). This is not live GitHub polling. Divergent or missing proven history fails rather than substituting a stale ref. |
| `ticket` | `{ticketId: string, worktree: string, commit: string, unmerged: boolean}` | The selected Ticket's verified linked worktree at its committed `HEAD`. `unmerged` means that commit is not reachable from the sampled mainline commit. It is not a formal delivery receipt. |

Each response comes from one Git commit. Nothing reads dirty files, the index, another Ticket, or another repository. Replacing the physical checkout, even at the same path and origin, invalidates the current mount's Doc Tree reads. Restart the host to bind the intended checkout. Missing or ineligible Ticket/worktree, missing document, linked file, non-text blob or blob over 1 MiB returns `404 Doc Tree document not found`. Invalid query returns `400`. An invalidated mount, unprovable mainline or unexpected Git failure returns `500 {error: "Doc Tree read failed."}`. Reads do not fetch remote objects. Keep the same project and `ticketId` for navigation; if `source.commit` changes, reload the navigation root rather than mixing two versions. For a different navigation root, pass its repository-relative path explicitly.

## Usage

`GET project/meter`, `GET plans/:id/meter`, and `GET tickets/:id/meter` have no query or body. They return the same deduplicated scope subtotals and Session rows as the corresponding Hub meter resource, with separate context snapshots, attributed usage, project-shared overhead, and sample quality. [Project metering API](014-project-metering.md#read-a-meter) defines every field, unknown versus zero, log coverage, scope errors and Hub pagination. Do not add shared or descendant rows into a scope total again.

## Settings

| Method and relative path | Contract |
| --- | --- |
| `GET models` | No input. `ModelCatalog` has `default: {provider, model, reasoningEffort?}`, `routableProviders: string[]`, `groups: {id, name, models: {id, name, description?, reasoning?}[]}[]` and `failures: {id, name, message}[]`. `reasoning` has `efforts: {id, name, description?}[]` and optional `defaultEffort`. A failed provider lookup can appear in a successful catalog. |
| `GET settings` | Versioned blocks and [effective run preset](016-run-limits.md#preset-and-operator-override) as `runLimitConfiguration: {preset, defaults, overrides, effective}`. Can be read before registering a project. |
| `PUT settings/executor` | `{value, revision}` with the complete executor block from `GET settings`. Save the required `backendModel` and `frontendModel` routes, optional `lightweightModel`, and overrides for the `default` run preset here. Use the block revision. |
| `GET prompts`, `POST prompts/preview`, `PUT prompts` | Read and preview custom Skills and stage a version for independent maintenance review; [Custom Skill API](004-prompts.md#custom-skill-management-api) defines the wire shapes, validation, revision and publication gates. Staging does not hot-replace a running Ticket's Skill. |
| `POST settings-confirmations`, `GET settings-confirmations/:id`, `POST settings-confirmations/:id/approve` | [Versioned confirmation](019-confirmed-settings.md#management-api) for scoped increases and Feishu listening. HTTP and the trusted Feishu button act on the same proposal and saved block revision. One approval changes the value; a stale, wrong-project or repeated approval cannot write again. |

An executor save returns `{saved: true, revision, policy_changed, restarting, context_delivery: "injected" | "pending"}`. It can be a no-op with the same revision. Handle a `409` stale save by refreshing the block, not by resubmitting the same body. A malformed block or invalid model returns `400`. Save selection is not model execution or deployment authorization. See [development model configuration](012-project-runtime.md#development-model-configuration) for route validation and [run limits](016-run-limits.md#preset-and-operator-override) for allowed overrides.

### Runtime mode

`GET runtime/mode` has no body or query. `PUT runtime/mode` takes exactly `{mode: "desktop" | "headless", revision: string}` with no query. Both return `{mode, revision: string | null, writable: boolean}`. These routes target the current host **profile**, not a project setting; a supplied project scope must still match the mount. `GET runtime` reports the effective mode but not an editable revision.

Pass the opaque `revision` exactly as returned by `GET runtime/mode`; do not substitute a project or native numeric revision. It binds the native revision to this profile and mount. `409 runtimeModeConflict` means the revision is stale or belongs to a different mount. `409 runtimeModeReadOnly` means there is no writable native profile field for this mount. `409 switching` fences an active mount transition. The host editor rechecks its own revision and configuration entry before applying the original field. Changing the mode changes what this host reports; it does not launch or move a process. In desktop mode, closing the host or suspending the computer pauses work and listeners. Continuous headless operation requires [server deployment](006-deployment.md#start-and-stop).

A successful save returns the mode read back from the same profile document and active plugin entry. If verification fails after the write, read the active mode and revision before deciding whether to retry.

## Verification

From `plugin/`, target [management HTTP](../tests/http.spec.ts), [Plan/Hub parity](../tests/plans.spec.ts), [Git snapshot isolation](../tests/panel-doc-tree.spec.ts), [closed Ticket evidence](../tests/mainline-queue.spec.ts), [Hub Actions evidence](../tests/tools.spec.ts), [runtime and profile revision](../tests/runtime.spec.ts), [Feishu confirmation](../tests/topic-binding.spec.ts), and [Doc Tree navigation](../tests/docs.spec.ts). The simulated host and repository fixtures do not verify a real user's credentials, remote host uptime, or a production release.

Use the separate [native runtime mode smoke check](006-deployment.md#native-runtime-mode-smoke-check) for profile persistence and restart on a real DSH Web host.
