# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the installation state directory, opens the catalog and the mounted Store, and builds each component. If construction fails, it closes the databases and releases the lock. See `012-project-runtime.md` for selection, binding and recovery. The management routes and the resource host share one `SessionMeter` and its persisted cursor, so `GET sessions/<id>/meter` and `orchestrator_read` of `session/<id>` do not recompute usage separately.

Startup registers management routes, initializes the installation binding and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, syncs Policy, resumes handoffs and interrupted Assignments, and starts passes and effects. `Runtime.ready` marks completion of startup; the installation API can answer before that promise resolves.

`PlanIntegration` owns the durable Plan-level verification effect and its final delivery status and relay. The interface and recovery contract are in `017-plan-integration.md`.

Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.
Ticket review evidence is submitted only by a Worker descendant through `orchestrator_review_submit`; `Sessions` binds the real descendant Session ID, `DshExecutor` verifies the clean current worktree HEAD against the pinned base, and the Engine atomically records evidence on the current Assignment and writer generation. `ticket/<id>/reviews` returns current-generation evidence and pending when the live Worker lease, worktree HEAD or cleanliness no longer matches; `ticket/<id>/review/<review-id>` reads one persisted review.
`hubResumeText` (`src/app/hub-resume.ts`) builds a read-only Hub continuation from the mounted project's durable records. The resume input and recovery contract are described in `plugin/docs/010-session-boundaries.md` under Hub Session rotation.


| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The `Outbox` port for every Channel message and the only writer of its receipts: the Hub's replies, the acceptance acknowledgement, pull-request end notices and Source notices all go through `send`, which keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts eligible domain events and Worker activity to main-Session messages. Legacy report rules remain in `reportRelay`; Plan report push is limited to human questions, and `projectPushRelay` projects the Plan push allowlist. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |
| Session meter | `src/app/session-meter.ts` | One Session's context snapshot and cumulative usage read from its durable event log, with provenance, coverage ranges and the persisted exclusive cursor; a fork's inherited prefix is not charged to the child |
| Project meter | `src/app/project-meter.ts` | Persists Session attribution and business parentage; rolls up the Session meter's own usage across Tickets, Plans, and the mounted project |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now` and `emit`.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions, first Assignment and the acknowledgement an accept carries, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement an accept carries, queued through `acknowledgeAccepted` when `Tickets.create` creates the Ticket, and the answer, result and attention messages `Engine.reply` asks for, each by the rule that allows it; a Worker's take-up uses `Engine.takeUp` instead and writes no message | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow a Source Thread, marking it `own` if the Ticket opened it. Binding a closed Thread again reopens that follow. |
| Sources | `threadClosed(thread, outcome, at)` | Records a followed Thread's close for standalone Tickets and applies the standalone completion rule in [003 Execution](003-execution.md). It never merges or ends a Plan Ticket. |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment and Subscriptions, and queues the acceptance acknowledgement, atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session | `reply(request)` | Queues a message for the Channel its purpose names: the answer to a person's question, a result or an attention message, each by the rule that allows it |
| Executor | `takeUp(ticketId, triggerId)` | Records that the Ticket's Worker takes the person's message up, by appending the Ticket to the Trigger's disposition `acked` list; it writes no Channel message or outbox receipt and returns `{ticketId, triggerId, reused}`, where `reused` says whether the take-up was already recorded |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId, recoveryNote)` | A Worker interrupted mid-work, including one that received an Input after its last Report, continues its existing Assignment and Session with a persisted recovery note and unread Inputs. One waiting after a Report keeps its state. DshExecutor reconciles these oldest Ticket first and requeues launches that have not started |
| Executor | `reserveExecution(ticketId, assignmentId, identity)` | Reserves a Ticket's canonical repository, worktree, branch and pinned base in one transaction, with a new writer generation, before any prepare command or Session exists. It refuses an ended or replaced Assignment, a live or legacy writer whose idle state is unknown, a different ownership, or a worktree owned by another Ticket, and records the reason without discarding the existing claim |
| Executor | `recordExecutionVerified(claim, identity)` | Stores the Git-verified repository, worktree, branch and base and marks the preparation `verified`; a stale claim or a changed identity is refused |
| Executor | `rejectExecution(claim, reason)` | Records a readable rejection on the Ticket while keeping its ownership and write lease, so nothing is handed to another writer |
| Executor | `acquireExecutionWriter(claim, session)` | Binds the actual Worker Session to the claim and sets `active_writer` before the Session may write; refuses a Session already writing for another Ticket |
| Executor | `releaseExecutionWriter(claim, session?)` | Clears `active_writer` only after the Executor confirms the Session, its shell jobs and its subagents idle; a stale Assignment or generation cannot release a newer writer |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Taken-up, answered and handed-back messages are excluded. For older records without take-up dispositions, the acceptance acknowledgement's outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns eligible `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` events into notices. A human `trigger.received` delivered to Tickets can become a follow-up relay. `pullEndNotices` sends one chat notice, using a stable ID, when a legacy non-Plan Ticket ends merged or closed. Plan execution push uses the policy in `015-scoped-attention.md`.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose and later verified — its `name`, `directory` and `assignment`, plus the optional `repository`, `worktree`, `branch`, `base` (`ref`, `sha`), `session`, `active_writer` and `preparation` (`reserved`, `verified` or `rejected` with a reason), and the durable `ownership` of its directory and branch; `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

`ExecutionIdentity` names the repository, worktree, branch and `base` a Ticket claims; an `ExecutionClaim` adds `ticket`, `assignment`, `generation` and whether an earlier attempt verified it, and `ExecutionResult<T>` answers `{ok: true, value}` or `{ok: false, reason}`. An Assignment's `writer` records its `generation`, `state` and bound `session`, so a stale claim can never act for a newer writer.

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor took it up or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a “would accept” record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

`worktreePreparationConfig(executor)` returns the configured local repository and base ref, or a refusal naming the setting still missing. A launch that cannot prepare this way fails its Ticket; it does not fall back to an empty directory.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. `tickets.save` refuses to remove, reassign or revert a Ticket's worktree ownership or change its pinned base, and a unique index admits one Ticket per canonical worktree path. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: reserves and verifies its worktree, runs the prepare command when one is set, creates the Executor Session, and sends the assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command or worktree verification, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `planning` | Planning | Sends the confirmed brief or recorded answer to the planner Session | 1 | 2 s doubling to 60 s; defers while paused |
| `splitting` | Planning | Gives a published spec to its splitter; the durable intent is retired with Plan registration | 1 | 2 s doubling to 60 s for delivery failures; resumes unfinished work on restart |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `planControlResume` | DshExecutor | Rearms the existing Assignment after its Plan hold has been cleared and its Worker is confirmed idle | 4, none while paused | Defers while any scope or prerequisite still blocks the Ticket. The resume intent survives restart. |
| `mainlineDelivery` | MainlineQueue | Rechecks one verified intent for [formal Plan closure](003-execution.md#formal-plan-closure) | 8, only when configured | Resumes pending work on restart; evidence gaps stay on the Ticket until rechecked |
| `planIntegration` | PlanIntegration, using PlanRelease for publication | Verifies the target and attempt-matched package after all formal Ticket receipts; then, only for an authorized release, rechecks prerequisites, publishes and reconciles environment evidence | 4, none while paused | Persists each intent before its write, resumes by observing the exact Actions context or release request; preserves a verified deployment when restoring its specific package |
| `requirementScopeReview` | Runtime | Dispatches the sealed requirement scope comparison to its read-only reviewer | 1, when configured and unpaused | Reconciles the same Session and dispatch on restart |
| `inspection` | IdleInspection | Opens the already authorized inspection root and delivers its pinned scope | 1 | Reconciles the same intent and native inbox/history after restart; no second dispatch for a consumed task |
| `hubInbox` | Sessions | Moves a message claimed by a retired physical Hub generation into the current Hub through a durable per-source inbox queue, marking transferred user input as a relay rather than a new direct approval | 1 per current target | 2 s doubling to 60 s; resumes from the persisted queue after restart |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

`confirmationNotice` formats a text summary and a project-scoped Harness settings link. A channel can declare `confirmation: 'text-only'`; lack of a declaration or removal of an adapter never grants approval authority.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### Actions evidence

`src/sources/actions-evidence.ts` supplies shared GitHub Actions evidence and the dedicated Plan workflow dispatch; it is not a background CI poller. `actionsEvidence(commands, work, sha, required, pr?)` queries `actions/runs?head_sha=<sha>` in the configured repository and reads the selected runs' latest-attempt jobs and run-level artifacts. Plan integration dispatches only the configured numeric workflow for an exact commit and profile, then reads its exact-context run, Jobs and artifact metadata. Both paths page their collections and never read CI logs. The candidate SHA must be complete and lowercase. Tickets with an own PR or an originating PR use that PR's current head, not GitHub's synthetic merge commit. A run must match `head_sha` and include the same PR number, head SHA and base SHA in `pull_requests`. This rules out unrelated pushes and runs for another PR or base, even on the same head commit.

The result identifies the provider, repository, work item (`ticket` or `plan` and its id), candidate `sha` and required names. Each check reports its name, `workflowId`, status, conclusion, `passed`, run metadata when present (`id`, `attempt`, `sha`, optional `mergeSha`, `url`), the job id and URL when available, and artifact references. Ticket check artifacts are references only and are not verified against a rerun. Plan delivery separately downloads the file from the exact Actions run and validates its manifest and SHA-256 before recording it. `run.sha` is the REST `head_sha`; `mergeSha` is contextual PR metadata, not the query key or proof of the checkout. See [CI build and commit evidence](006-deployment.md#ci-build-and-commit-evidence) for Ticket CI manifests.

A ticket check passes only when the configured workflow's latest matching run and job both completed with `success`, and the job matches the exact name, run id, attempt and candidate SHA. Plan verification requires every configured identity and full-regression job to pass and rechecks the exact run and attempt after downloading the artifact file. For each configured workflow, select the highest GitHub `run_number`, then the highest `run_attempt` within that run. A late update to an older run or a same-name job in another workflow cannot replace the selected result. With no job, evidence keeps the applicable run's status (or `pending` if it has none); `not_run` denotes no matching run or a successful run that omitted the job. Missing, pending, failed, cancelled, skipped or timed-out evidence does not pass. API failures propagate instead of reporting success.

`satisfied` requires every configured job to pass. The GitHub Source's [`requiredChecks`](006-deployment.md#development-checks) supplies each exact job name and workflow ID. The provider returns `required_checks_unconfigured` for an empty list and `required_workflow_unconfigured` for any name-only row, without querying Actions in either case. It does not infer checks from branch protection or PR state and does not replace `pullChecks`, the Source's existing polling for Trigger events.

For live verification, use the private [isolated fixture PR](https://github.com/linxiovo/deepseek-harness-actions-evidence-test/pull/1) and its [Actions run](https://github.com/linxiovo/deepseek-harness-actions-evidence-test/actions/runs/44128511139). With a `gh` account that can read the fixture, query `actions/runs` with the PR head SHA (`ae03511396978eb5a198ce845e23cb5fef270ded`), then read the run's attempt jobs and artifacts. The `check` job reports the PR head; the artifact name and its `commit.txt` identify the built merge commit. Download it with `gh run download 44128511139 -R linxiovo/deepseek-harness-actions-evidence-test` from an empty directory. These are real GitHub API queries and an actual artifact download, separate from `tests/actions-evidence.spec.ts`, which uses simulated REST responses and neither contacts GitHub nor downloads artifacts.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and one verified Git worktree per Ticket. `start` and `deliver` enqueue `launch` and `delivery` effects. Plan dispatch uses `reserveLaunch` before its durable claim, then the same Ticket launch path; `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

A launch first waits for the previous writer's turn, jobs and subagents to stop, then checks the repository and destination read-only. `validateRepositoryIdentity` (`src/executor/repository-identity.ts`) requires the clone's single local `remote.origin.url` to be a direct github.com HTTPS, SSH or Git URL for the GitHub Source's `owner/name`, refusing an unset target, a missing, ambiguous, lookalike or different origin. `validateWorktreeDestination` (`src/executor/worktree.ts`) refuses a Ticket directory or configured worktree root that resolves inside the clone's primary checkout, a linked worktree registered there or an unrelated Git checkout, including through symlink aliases. Neither guard writes, so a refusal fails the Ticket before any prepare command and leaves every file as it was. The launch then resolves the configured repository to its canonical main checkout and `executor.baseRef` to a pinned commit, and reserves the directory and branch for its Assignment, before any prepare command or Session exists. With an empty `prepare` it creates the linked worktree itself, and otherwise runs that command with the pinned variables. `inspectWorktree` then checks the result and `recordExecutionVerified` stores the canonical repository, worktree, branch and base; a refusal records `preparation.rejected` with its reason, starts no Session and removes nothing. `acquireExecutionWriter` binds the actual Session before it is prompted; `releaseExecutionWriter` only after the worker's turn, shell jobs and subagents are idle. Every claim carries its Assignment and generation, so a late callback cannot release or overwrite a newer writer.

`prepare(ticket, outcome)` supplies the Engine's `prepareTicket` hook: short name, directory and `ticketExecution` assignment text. `workerSessionId(ticket.id)` derives the Session id.

`WorkerSlots` reserves capacity before a launch or a delivery that wakes an idle worker. A Plan dispatch reserves the same launch key synchronously before its claim transaction; a human message can use one slot beyond `maxWorkers`, and wakes have priority over launches. `activeCount` supplies panel load.

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, and `mandateInstructions` adds the matched-rule limits for inferred work.

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reports interrupted Assignments through `assignmentInterrupted` and requeues pending launches that do not wait for a person, oldest Ticket first. Plan Tickets reconstitute their persisted verified writer claim and reuse the stable Session delivery ID when a start receipt was interrupted.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

General settings saves name their origin (`panel`, `tool`, `sync`). Only the operator may change accept mode, Source authorization (apart from configured synchronization), required CI, execution environment, authorized run limits, Feishu listening scope, or fields listed in `SETUP_FIELDS`. A scoped settings confirmation (`019-confirmed-settings.md`) changes only its reviewed field, with history origin `panel` or `feishu`. Admission rule text and enablement change only through [rule publication](004-prompts.md#versions).

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. Management reads, previews and stages; only the formal delivery transaction publishes. See [Prompt versions](004-prompts.md#versions) for the contract.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for the Hub, Worker, planner and splitter roles. `ensure` checks the persisted handoff and workspace for a splitter, the active handoff for a planner, or verified worktree and writer grant for a Worker. `install` decorates loaded and newly created agents with role-specific prompts, skills and tools. Tool restrictions precede skill registration; `plugin/docs/010-session-boundaries.md` describes the enforced Session surface.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

`Sessions` registers prompt text and Skills from the Ticket's persisted snapshot or, for non-Ticket roles, from the effective revision. `status` and `promptVersion` serve prompt reads; `modelRetry` exposes model-budget retry state.

### Plan handoff navigation

The implementation path is summarized in the **Plan handoff change map** in `plugin/docs/009-handoff.md`: specification publication → durable Plan registration → Hub Frontier dispatch through `PlanDispatcher` → a Plan Ticket and the normal verified worktree/Worker Session → a formal delivery receipt before successor release. Registration itself still creates no executable Ticket, Worker Session, Assignment or worktree. Session restrictions are enforced as described in `plugin/docs/010-session-boundaries.md`; `tests/plans.spec.ts` covers the simulated-host path.

### Session metering

`SessionMeter` (`src/app/session-meter.ts`) answers two separate questions per Session: what its context looks like now, and what it has spent cumulatively. `read(sessionId, signal?)` flushes `ctx.sessionPersistence`, opens the stored Session read-only, folds its own events into usage and returns one `SessionMeterView`; only route metadata (`provider`, `model`, `capacity_tokens`) comes from a fork's inherited prefix. A Session that does not exist returns `undefined`. A stored log that exists but cannot be read, has non-contiguous sequence numbers, is shorter than its persisted cursor or fork cut, or changed its fork cut throws, so the management API answers 500 rather than calling it missing. When it has read events, it flushes again before persisting its cursor, so a write accepted during the read is not skipped. The read closes its handle, and the lifetime signal cancels it.

The view is `{session_id, inherited_events, cursor, context, usage}`. `cursor` is the exclusive upper bound of the folded own events, and the seq the next read starts at: an event with that seq is not counted yet. It is persisted with the view (alongside open compaction and retry-wait state) under `KV.meter.state(sessionId)` in one `atomic` transaction, so a restart or two concurrent queries do not count the same settlement twice. Events with `seq < inherited_events` are a fork's inherited prefix: they may seed route metadata (`provider`, `model`, `capacity_tokens`), but they never count as the child's own calls, input samples, or clock. Every `range` is half-open, `[from, through)`; `context.range` and `usage.range` cover the own events folded so far, from `inherited_events` through `cursor`. `sampled_at` is stable for the same event range: the last folded own event's time, or the child Session header's creation time (`createdAt`) when the own range is empty (`inherited_events === cursor`), never an ancestor event's time.

`context` is a snapshot, not a total: `model` and `provider` from the latest routing event (`request/context` or `request/header`'s call config), `capacity_tokens` (the request-plus-response `contextWindow` when `request/context` publishes one, cleared if a `request/header` changes provider or model without a matching `request/context`), `occupied_tokens`, `quality` (`measured`, `estimated` or `unknown`), `source` (`dsh-token-meter`, `session-events` or `none`), `sampled_at` and `range`, plus `last_input_tokens` (the uncached `inputTokens` of the latest `assistant/message` or `assistant/attempt` settlement that reported input, not its whole prompt), `last_input_at`, its one-event `last_input_range`, and `stale`. Any later own event makes that input a past sample (`stale: true`) until another assistant settlement reports input. For current occupancy, `SessionMeter.read` optionally inspects the host's `sessionProjections` service (`snapshot(session, ['contextPressure'])` on the active agent `Session`) at read time only, never persisting projections into durable meter state or `usage`. When `contextPressure.projectedTokens` is a finite non-negative number and its `asOfSeq` matches the durable `cursor` (`asOfSeq === cursor - 1`), `occupied_tokens` reports `projectedTokens` with `quality: 'estimated'` and `source: 'dsh-token-meter'`. When the projection service or active `Session` is absent, fails, returns no valid `projectedTokens`, or is stale or misaligned (`asOfSeq !== cursor - 1`), `occupied_tokens` is `null` and `quality` is `'unknown'`, with `source` naming `'session-events'` once routing metadata has been read and `'none'` before that. While `'measured'` remains in `context.quality`, neither `last_input_tokens` nor compaction `shadowedTokenCount` is ever reported as `occupied_tokens` or marked `'measured'`.

`usage` is separate and cumulative: `input_tokens` (uncached input), `cache_read_tokens`, `cache_write_tokens` and `output_tokens` are disjoint buckets; `reasoning_tokens` details `output_tokens` and is not added again. Only reported usage is counted: `known_components_total_tokens` sums the disjoint buckets that have evidence and is `null` when none does, while `reported_total_tokens` sums only authoritative provider totals, over `reported_total_calls`; unreported buckets stay `null`, never `0` or estimated, and `compaction/prune` (`shadowedTokenCount`) is never counted as usage. `total_complete` is true only when at least one settlement was counted, every counted settlement reported its own total, and nothing is missing or in flight. `counted_calls` counts settlements, and `missing` lists `{from, through, reason}` ranges: `no-usage` for a settlement with no usage and `coverage-gap` where the log cannot cover a call, never as zero. A settlement is counted once even when both an `assistant/message` and its stream carry usage; an `assistant/attempt`'s stream counts once, at its last usage chunk; a `compaction/summary`'s usage counts as the compaction call, while an `assistant/message`, `assistant/attempt` or `compaction/summary` without usage adds a `no-usage` range. `in_flight` is the half-open range of an open request, step, retry or compaction at sampling time (`request/header`, `step/start`, `llm/retry-started` or `compaction/start`). After a failed `assistant/attempt` within a step, the attempt's own reported usage (or `no-usage`) is folded immediately, while `in_flight` stays open from that attempt until the step or turn closes or another event supersedes it, because a retry may still follow. If `llm/retry-started` or a subsequent `request/header` arrives, `in_flight` moves to that new request without flagging the settled `assistant/attempt` as a gap, and becomes a `coverage-gap` only if that new request closes at `step/end` or `turn/end` (or is superseded by `step/start` or another `llm/retry-started`) without a settlement. If `step/end`, `turn/end` or `compaction/start` arrives after the failed attempt with no second request started, `in_flight` clears without fabricating a `coverage-gap`. By contrast, an open `request/header`, `step/start` or `llm/retry-started` closed without a settlement, or a `compaction/start` closed by `compaction/end` without a `compaction/summary`, records a `coverage-gap`. `quality` is `unknown` before any counted usage (`counted_calls === 0`), `partial` while `missing` is non-empty or `in_flight` is non-null, and `measured` otherwise, even when some settlements lack an authoritative total, which `total_complete` reports separately. `billing_status` is always `not-final`: this is observability from the Session log, not the provider's invoice, and `RetryHealth` is not usage.

### Session meter API

`GET /orchestrator/api/sessions/:id/meter` returns the `SessionMeterView` above, with `context` and `usage` as separate objects. It takes no query parameter and no body; `:id` is the Session id, decoded from the path. The route has the management API's loopback host and `x-orchestrator-request: 1` same-origin check. An unknown Session is `404` with `Session not found`; a stored log that exists but cannot be read is `500`; a Session with no usage still answers `200`, with null usage token fields (`occupied_tokens` also `null` unless a matching `dsh-token-meter` projection is available) and any `missing` or `in_flight` ranges. The Hub resource `session/<id>` returns the same view from the same meter instance, for the main Session only; an unknown id is refused as `Unknown session`.

Its fields, grouped by object:

```
{session_id, inherited_events, cursor,
 context: {model, provider, capacity_tokens, occupied_tokens, quality, source, sampled_at, range,
   last_input_tokens, last_input_at, last_input_range, stale},
 usage: {input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
   known_components_total_tokens, reported_total_tokens, reported_total_calls, total_complete,
   counted_calls, missing, in_flight, range, sampled_at, source, quality, billing_status, logs?}}
```

Each `range`, including one in `missing`, is `{from, through}`; a `missing` entry adds `reason` (`no-usage` or `coverage-gap`). `context.source` is `dsh-token-meter`, `session-events` or `none`; `usage.source` is `session-events`. `context.quality` is `measured`, `estimated` or `unknown`; `usage.quality` is `measured`, `partial` or `unknown`. A token field whose evidence is absent is `null`, not zero, and `billing_status` is always `not-final`.

For a reused ID, `usage.logs` separates physical log instances by `created_at` (omitted if an older persisted prefix had no provable creation timestamp). Entries include `sampled_at`, `range`, `missing`, `in_flight` and `status` (`current` or `unavailable`). The top-level context, cursor and untagged ranges still refer to the current instance; cumulative token counts include the prior known prefix. An old cursor with ambiguous log identity is not reused. See the scoped coverage contract in `plugin/docs/014-project-metering.md`.

Validation: `tests/session-meter.spec.ts` covers the read seam (absent vs corrupt logs, capacity present and absent, stale input samples after tool results and compaction, fresh vs absent or stale DSH `contextPressure.projectedTokens` projections, one settlement across message and stream, attempts and compaction summaries without treating `shadowedTokenCount` as usage or occupancy, failed attempts kept `in_flight` until close without fabricating gaps, unsettled retries as `coverage-gap`, `no-usage` ranges, the four buckets against authoritative totals, fork prefixes with child `createdAt` sampling on empty own ranges, and cursor replay and durability flushes across restarts and concurrent reads); `tests/http.spec.ts` covers the route's statuses and parameters; `tests/tools.spec.ts` covers the Hub resource, its main-Session restriction and equality with the HTTP read.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.

  `scripts/check-imports.mjs` parses TypeScript module references in `src/core` and `src/sources`. In core, only relative paths within core and the `node:crypto` hashing exception are allowed; runtime `import()` is always rejected. In Sources, direct paths into `src/app` are rejected after path normalization, including in type-only imports, re-exports, `import()` and `require`. Computed module references are rejected because the gate cannot resolve their targets.

- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Ticket's worktree ownership and write access (`execution.ownership`, `execution.active_writer`) | `Tickets`; the Executor inspects Git and confirms the previous writer idle. `pinMainlineRepair` changes the base only with the idle fenced writer and the durable repair Input in the same transaction. |
  | Confirmed handoffs and immutable specifications | `Handoffs` |
  | Plan DAGs, root background, and addressed node instructions | `Plans` |
  | Plan control holds and direct operator command receipts | `PlanControl` |
  | Mainline merge FIFOs and actual Git observations | `MainlineQueue` |
  | Plan integration view, Actions dispatch intent and final delivery relay | `PlanIntegration` |
  | External release intent and target lock | `PlanRelease`; its state transitions ask `PlanIntegration` to update the delivery view |
  | Project Session attribution and business parentage | `ProjectMeter`, through `bind` at a trusted delegation seam |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Configuration proposals, scoped card grants, delivery intent and decision | `SettingsConfirmations`, which calls `Settings` in the decision transaction |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Hub's replies, the acceptance acknowledgement, pull-request end notices and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals and the `actions/` evidence; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` through the Outbox for merged or closed Tickets.
- Executor tools bind reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- Sessions and Prompts register Source skills for GitHub and Feishu and separate unattended skills for specification and Plan DAG preparation. Migration converts the Source skills' schema-10 records.
- Setup probes only GitHub and Feishu account fields (`SETUP_FIELDS`). Only those Sources receive account setup problems through `SourceContext.problem`.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveDeployment` and `resolveFeishuBot` read the repository and the accounts from the Source settings, each CLI run as Executor shells run it; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation, and `worktreePreparationConfig`, whether the Execution settings name a repository and base ref able to prepare a real worktree |
| `src/confirmed-settings.ts` | Strict proposal and approval inputs, secret-free confirmation projection and native card-action identity |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session after catalog verification and routes project/ticket deep links into the mounted panel |
| `src/core/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, worktree ownership and writer lease, the Threads a Ticket follows, Subscriptions and Inputs |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/delivery-check.ts` | Orders retro, acceptance and repair evidence; selects current or independently reaffirmed observations (`013-development-verification.md`, Delivery-check) |
| `src/core/replies.ts` | `Replies`, with `ReplyRequest`, `Reply` and `TakeUp`: `reply` queues the Hub's answer, result and attention messages for a Channel; `acknowledgeAccepted` queues the acceptance acknowledgement from `Tickets.create`; `takeUpInternally` records a Worker's take-up on a Trigger's disposition |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/handoff.ts` | The handoff records: `ProjectRef`, `ReleaseTarget`, `HandoffInput`, `HandoffQuestion`, `SpecInput`, `Spec` and `Handoff`; a release grant binds an exact environment, target and scope as described in 009 Handoff |
| `src/core/plan.ts` | Plan DAG records and domain validation: role separation, acceptance coverage and explicit dependencies |
| `src/core/plan-topology.ts` | Technical graph transformations for unclaimed nodes; retain acceptance, dependency and interface commitments |
| `src/core/plan-integration.ts` | Plan regression and release configuration, exact run/artifact evidence, durable release intent, deployment receipt and environment-verification contracts |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports, including `TakeUp` and the Plan integration evidence contract |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/installation-api.ts` | Installation route contract, public views and typed refusals |
| `src/app/installation.ts` | GitHub onboarding, project registration and selection, and runtime lifecycle view |
| `src/app/runtime-mode.ts` | Read and save the host profile's runtime mode through its original versioned configuration service |
| `src/app/projects.ts` | SQLite project catalog, canonical bindings, selection and suspension records |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the `Outbox` port for the Hub's replies, the acceptance acknowledgement, pull-request end notices and Source notices; the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 migration: one step from schema 10 that writes every stored record in its current shape |
| `src/app/effects.ts` | Effects |
| `src/app/handoffs.ts` | `Handoffs`: the durable project and handoff records, their single question, answer and immutable specification |
| `src/app/handoff-card.ts`, `src/handoff-brief.ts` | Native action card approval, durable reconciliation, and the strict brief schema shared with direct user confirmation |
| `src/app/views/conversation.ts` | Mounted Hub stage, Worker progress, current blockers and preset information for native conversation and Workspace contributions |
| `src/app/topic-binding.ts` | Binds one observed Feishu destination to the selected project and accepts correlated answers from explicitly authorized senders; see `009-handoff.md` |
| `src/app/settings-confirmations.ts` | Proposal versions, per-request Feishu grants, original-card delivery receipts and atomic settings decisions |
| `src/app/maintenance.ts` | `Maintenance`: Stage 2 event intake, rule-based registration, recovery relays and durable feedback associations; see `009-handoff.md#stage-2-maintenance` |
| `src/app/idle-inspection.ts` | Due-time scheduling, read authorization, inspected-page evidence and operator-approved finding promotion through the shared Plan registry. Contract: `020-idle-inspection.md`. |
| `src/app/planning.ts` | `Planning`: durable `planning` and `splitting` effects for the specification planner and the Plan DAG splitter |
| `src/app/plans.ts` | `Plans`: validates and publishes immutable Plan revisions, retains old node definitions and claims, and gates Frontier and delivery |
| `src/app/plan-dispatch.ts` | `PlanDispatcher`: validates Frontier predecessors, reserves a launch slot, atomically claims a node into a stable Ticket/Assignment, and rearms the same claim on restart |
| `src/app/plan-control.ts` | `PlanControl`: authorizes direct Hub controls, persists scope holds and tracks the stop of each affected Worker. See `009-handoff.md`. |
| `src/app/plan-replan.ts` | Binds a technical replan to the current failure, effective authorization and graph revision |
| `src/app/plan-stagnation.ts` | `PlanStagnation`: durable technical failure and recovery state, diagnosis and reassignment policy, and failed-check gating |
| `src/app/plan-requirements.ts` | `PlanRequirements`: computes impact, records an independent scope verdict, consumes exact direct approval and applies one revision |
| `src/app/mainline-queue.ts` | Durable per-target FIFO, Ticket attempts, Worker repair, actual Git verification and formal closure coordination |
| `src/app/plan-integration.ts` | Durable Plan verification after formal Ticket receipts, exact Actions run/attempt checks, checksummed artifact acceptance, exactly-once relay and release hold |
| `src/app/plan-release.ts` | `PlanRelease`: exact-target credential gating, durable idempotent request IDs, release-target serialization, restart observation and deployment/verification reconciliation |
| `src/app/release-adapter.ts` | Runs the trusted operator release executable with bounded subprocess I/O and strictly validates its deployment/verification receipt |
| `src/app/plan-artifacts.ts` | Downloads one exact Actions artifact into private staging, validates its identity manifest, safe filename, media type and file SHA-256, retains it by Plan/context/run/attempt, and serves only a checksum-matching file |
| `src/app/scoped-attention.ts` | `ScopedAttention`: durable Plan Ticket credential blockers, deduplicated Hub relays, shared management and Hub projections, and verified continuation; contract in `plugin/docs/015-scoped-attention.md` |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions |
| `src/app/hub-authority.ts` | `HubAuthority`: durable project Hub identity, monotonic physical Session generations, and crash-recoverable rotation intent |
| `src/app/hub-session-root.ts` | `openNativeRoot` and `matchesNativeRoot` verify the exclusive creation marker, physical workspace, preset and original root before using a Hub successor or inspection Session. |
| `src/app/hub-resume.ts` | `hubResumeText`: bounded continuation from mounted durable tickets, unresolved Source events, authorized Handoffs, Plans, and effect metadata with readable resource pointers |
| `src/app/session-meter.ts` | `SessionMeter`: one Session's context snapshot and cumulative usage from its durable event log, with provenance, missing and in-flight ranges, and the persisted exclusive cursor; forked prefixes are excluded |
| `src/app/project-meter.ts` | `ProjectMeter`: project-local Session bindings and deduplicated scoped usage; contract in `plugin/docs/014-project-metering.md` |
| `src/app/run-limits.ts` | Atomic project, Ticket and inspection-scope reservations, authoritative settlements and scoped hold notifications; see `016-run-limits.md` and `020-idle-inspection.md`. |
| `src/app/model-admission.ts` | Pre-provider DSH stream admission and once-per-attempt usage receipt |
| `src/app/meter-recovery.ts` | Restores detached review attribution from durable review receipts and verified Session parent metadata |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id across restored and rotated Hub Sessions |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves configured DSH model routes and seeds the initial native request without changing the profile default |
| `src/app/lightweight-lookup.ts` | `LightweightLookup`: one read-only Session per Hub query, bounded project context and project-only model admission |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, including the pinned repository, base ref and SHA and the reserved branch, a Ticket's values, the worktree root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools |
| `src/app/tools/planner.ts` | `plannerTools`: a planner Session's own handoff read, product-intent question and specification publication |
| `src/app/tools/splitter.ts` | The splitter's scoped handoff and spec read and Plan DAG registration |
| `src/app/tools/requirement-scope.ts` | The proposal's independent read-only Session records its scoped verdict |
| `src/app/tools/inspection.ts` | Mounts paged snapshot reads and evidenced findings on the verified native inspection root only. |
| `src/app/tools/executor.ts` | An Executor Session's tools |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure |
| `src/app/api.ts` | Typed HTTP request and response contracts consumed by the panel; see `022-panel-api.md` |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links; `ticketExecution`, the public projection of verified worktree facts that reads a legacy record as unverified; and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/plans.ts` | Plan graph, progress and node evidence shared by the panel and Hub |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/executor/dsh.ts` | The DshExecutor, its worktree preparation and writer-claim flow, `WorkerSlots`, `ticketExecution`, `inputMessage` and `mandateInstructions` |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`): `runningJobs`, `untilQuiet`, `killJobs`, `collectJobs`, `stopSubagents` (descendant cleanup per `010-session-boundaries.md`), `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop of their subagents cancelled |
| `src/executor/worktree.ts` | Read-only inspection of the canonical clone, linked worktrees, branch, base and destination. On repair, Worker reclaim accepts the last queued candidate as a temporary lineage anchor, but evidence still requires the new base. |
| `src/executor/inspection-git.ts` | Pins the scoped object in the local project ref and reads only ordinary Git tree/blob pages at that commit. |
| `src/executor/repository-identity.ts` | `validateRepositoryIdentity` reads the clone's local `remote.origin.url` without modifying it or contacting GitHub; it accepts one direct github.com HTTPS, SSH or Git URL for the configured owner/name, case-insensitively and with an optional `.git` suffix, and refuses missing, ambiguous, unsupported or mismatched origins with `WorktreeRejected` |
| `src/executor/mainline-git.ts` | Isolated GitHub branch observation, committed shared-rule manifest inspection, reproducible integration commits and lease-checked fast-forward writes |
| `src/executor/doc-tree.ts` | Committed Markdown snapshots for the panel (`022-panel-api.md`) and candidate-bound structure evidence for Worker review (`011-doc-tree-impact.md`) |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. Supports native Windows batch wrappers and process-tree cancellation. `CliError` carries the code reported by the CLI, such as a GitHub HTTP status; when nothing is printed, the error describes how the command ended without exposing its arguments. `validItems` skips and counts malformed list items |
| `src/infra/environment.ts` | The agent's process environment: platform-specific command shims, the git configuration and credential helper, `runAsWorker` through the DeepSeek Harness subprocess interface, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/prompt-file.ts` | Loads and normalizes packaged prompt text for the application and Sources |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: a poll round of notifications, the pull requests of open Tickets with their CI, and subscribed Threads |
| `src/sources/github-environment.ts` | Projects verified GitHub identity, repository and ticket references into documented Session variables |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, and GitHub addresses |
| `src/sources/github-pull.ts` | The pull request rules: which pull requests a Ticket follows (`claimPull`, `observePull`), the closes it reports to the Engine, and `pullEndNotices`, the chat notice of a Ticket that ended merged or closed |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources, and `githubThreadContext`: an Issue's or pull request's conversation by page |
| `src/sources/actions-evidence.ts` | Shared GitHub Actions provider: existing Ticket candidate CI, plus exact-context Plan dispatch and same-attempt full-regression job and artifact verification |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers: live `reply_to` and history/topic `parent_id` identify the direct parent, not the topic root (`root_id`) |
| `src/sources/feishu-loops.ts` | The Feishu event consumer, including Windows batch-wrapper launch and process-tree cancellation, history recovery, chat names and polling of subscribed topics. Event-processing errors stay visible for that consumer run even if readiness arrives later |
| `src/sources/feishu-channel.ts` | The Feishu Channel: private-chat sends and topic replies, `sent` or `gone`. The CLI transport sends Markdown via UTF-8 stdin (`--markdown -`), not as a shell argument. |
| `src/sources/feishu-card.ts` | Renders the operator's reviewed change, sends an interactive card to the bound destination, and accepts only native button events |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/hub-conversation.ts` | Follows a retired Hub to its published successor inside the mounted project's native Web conversation |
| `src/client/conversation.tsx` | Registers native conversation and Workspace row contributions and the right-sidebar tabs; shares one project read across them |
| `src/client/conversation-cards.tsx` | Renders the exact Handoff offer and controlled credential or quota actions without collecting secrets; the Plan node drawer reuses its credential card |
| `src/client/conversation-dock.tsx` | Scoped Plan DAG and committed Doc Tree right-sidebar views; the Plan view is the shared canvas with its node drawer inline, and an interface document opens in the Doc Tree tab |
| `src/client/plans.tsx` | The Plan tab: the Plan's own status, each role's ring and who needs a person, the focus and role filters, the canvas, the node drawer, the full-screen canvas and the Doc Tree sheet, with the Plan, filters and selected node kept in the route |
| `src/client/plan-graph.tsx` | The Plan canvas — role lanes, columns by dependency depth, one node per Ticket and one edge per visible prerequisite, zoom, pan and arrow-key walking — with the reads it draws from, the filter group, role rings and meters, tone glyphs and the legend |
| `src/client/plan-layout.ts` | The canvas geometry as pure functions: lanes, columns, ordering, spread ports, rails for dependencies that skip a column, and one edge path shape so a filter change can morph it |
| `src/client/plan-model.ts` | The panel's reading of the Plan views: node tones, the words for each action and wait (such as an interface a frontend node waits for or an account to set up), the Plan status, the two review lanes and where a contract is read from |
| `src/client/plan-node.tsx` | The node drawer: dependency navigation, then acceptance, execution and worktree, reviews and verification, interface documents, Ticket usage and the Plan artifact, each read only when its tab opens and empty with a reason when the node has no Ticket |
| `src/client/plan-delivery.tsx` | Plan-level verification, artifact and release, shared by the Ticket page and the node drawer without reading panel context |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route, inside the hub shell that puts the project rail around them |
| `src/client/hub.tsx` | The installation reads the hub shell shares — GitHub onboarding, the project catalog and the runtime — read together, with the refusal wording the panel owns |
| `src/client/onboarding.tsx` | The first-run guide: verify GitHub, save the backend, frontend and optional lightweight models, state the presets and the runtime window, then register the first project |
| `src/client/projects.tsx` | The project rail with the mounted project's counts, and the form that registers a local checkout with its GitHub repository |
| `src/client/progress.tsx` | Per-role delivery progress of the mounted project, summed from each plan's own stats and partial when a plan cannot be read |
| `src/client/provider.tsx` | What every page reads from its host: copy, scoped and installation calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview: who waits for a person, problems, activity, Executor load and the hub's delivery progress |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments; a Plan Ticket links to its node in the Plan graph |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context. `useLayer` stacks open overlays so Escape and Tab trapping act on the top one only |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |

`src/sources/github.ts` and `src/sources/feishu.ts` are also the entries of the two Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch` and `./feishu-watch`. The bundle's `cordis.patch.yml` inserts the three plugins, with Feishu disabled.

The TypeScript build configuration uses tsdown's automatic loader. The `unrun` development dependency supports Node runtimes that do not expose native TypeScript stripping.

`scripts/` holds standalone operational CLIs outside `src/`: `scripts/dsh-superagent` manages the local service process, and `scripts/verify-linux.mjs` runs `pnpm install --frozen-lockfile && pnpm check` against a committed Linux or WSL snapshot with logs and a manifest under `plugin/.artifacts/verify/`.

`scripts/test.mjs` is the shared `pnpm test*` runner; its Windows scheduling contract is in `013-development-verification.md`. `scripts/credential-smoke.mjs` exercises the real host's scoped credential management interface; see `015-scoped-attention.md` for its operator procedure and limits.

## Tests

| Test | Covers |
| --- | --- |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, take-up, failed deliveries and dismissed problems |
| `tests/import-boundaries.spec.ts` | The import gate: core's hashing and internal-path exceptions, Source paths into and outside app, and module reference forms including type imports, re-exports, `import()` and `require` |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, cross-platform Feishu event consumer launch and cancellation, health |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/feishu-card-recovery.spec.ts` | Feishu card history reconciliation, including original app and topic attribution and incomplete or ambiguous reads |
| `tests/actions-evidence.spec.ts` | Simulated GitHub REST responses: candidate-SHA runs, PR provenance matching (`number`, `head.sha`, `base.sha`) and `mergeSha` context, workflow and job `success` gates, queued/waiting runs without jobs vs `not_run`, run and job URLs, artifact references, stale SHAs, newer attempts, an empty required set and paginated lists |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, a host that stops, and bounded subagent release |
| `tests/worktrees.spec.ts` | Real Git worktrees through acceptance and the Ticket query: each Ticket's Session, branch and pinned base, isolated writes, refusal of an ordinary directory, another Ticket's worktree or a wrong base without cleanup, one writer for concurrent claims, and a retry only after the previous writer stops and ownership matches |
| `tests/worktree-inspector.spec.ts` | `inspectRepository`, `inspectWorktree` and `validateWorktreeDestination` on temporary Git repositories: a canonical clone and linked worktree accepted, while an ordinary folder, a foreign repository or worktree, a wrong branch or base, and an alias path are refused without changing the tree; destination isolation refuses the primary checkout, registered worktrees, symlink aliases and unrelated Git checkouts without creating paths; reuse requires a previously verified claim |
| `tests/doc-tree.spec.ts` | Doc Tree structure and committed-candidate evidence in real Git repositories |
| `tests/panel-doc-tree.spec.ts` | Managed Doc Tree HTTP reads against real Git worktrees, verified mainline observations and isolated Ticket revisions |
| `tests/repository-identity.spec.ts` | Real Git clones: the fixture's matching origin, GitHub HTTPS/SSH/Git variants, and refusals of wrong owner or repository, missing or duplicate origins, and disguised or unsupported URLs without modifying the clone |
| `tests/mainline-git.spec.ts` | Real Git mainline fetches, strict ancestry, atomic lease rejection and committed shared-rule manifest inspection |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the worker, read-only router and planner presets it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/hub-rotation.spec.ts` | Hub input fencing, crash windows before and after durable history, request retry deduplication, successor ownership, and stable Worker Assignment |
| `tests/hub-conversation.spec.ts` | Native Web conversation continuation, including stale lookups and selecting another conversation while the host's catalog reloads |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP, verifying the Hub, Worker and subagent boundaries in `010-session-boundaries.md` |
| `tests/runtime-crash.spec.ts` | Process-level recovery after `SIGKILL` at project selection, unconfirmed Worker dispatch, and a GitHub merge not yet observed locally |
| `tests/plan-integration-crash.spec.ts` | SIGKILL after GitHub accepts workflow dispatch but before the effect records a result; SQLite recovery observes the existing run without another dispatch |
| `tests/maintenance-recovery.spec.ts` | Stage 2 inbox and native-history recovery, stale authority during workspace validation, and maintenance replay of paired live/history Feishu private-chat samples |
| `tests/idle-inspection.spec.ts` | Explicit read and repair grants, controllable clock, native tool calls, finding and approval replay, model selection, project usage and event precedence. |
| `tests/lightweight-lookup.spec.ts` | Hub code lookup, Doc Tree navigation and status summary through the native model request, default routing and project authorization |
| `tests/inspection-git.spec.ts` | Immutable snapshot pagination, path and object boundaries, missing objects, and preservation of checkout/index/ref. |
| `tests/inspection-quota.spec.ts` | Dual-pool reservation, settlement and recovery; missing usage pauses the strict scope, not independently authorized Tickets. |
| `tests/mainline-queue.spec.ts` | Queue admission, CI, conflicts, formal closure and Frontier; artifact and controlled release delivery; Stage 2 through Harness, GitHub and bound Feishu events |
| `tests/plan-artifacts.spec.ts` | Exact workflow attempt/profile binding, safe filenames and media types, package SHA-256, strict archive contents, restart staging cleanup and retained-file tamper rejection |
| `tests/plan-release.spec.ts` | Public PlanIntegration effect seam: no release without exact authorization, credentials or target match; exact artifact verification, controlled credential relay and lost-response restart reconciliation |
| `tests/panel-execution.spec.tsx` | Ticket delivery status in Harness, release-verification hold and project-scoped artifact download |
| `tests/session-meter.spec.ts` | Context capacity and occupancy, deduplicated usage, missing ranges, fork exclusion, and replay or concurrent reads |
| `tests/tools.spec.ts` | Role-scoped `orchestrator_read`, review and Actions evidence bound to a work item and checkout, main tools including mounted Hub maintenance, and internal Worker take-up without an outbound message |
| `tests/handoff.spec.ts` | A confirmed handoff through the public Hub and planner tools: persistence across a restart, one planner task, the single question and resume, publication, and the refusals |
| `tests/handoff-card.spec.ts` | Native action service: completed proposals, operator access, stale and foreign offers, preset revisions, duplicate actions and recovery of a lost card receipt |
| `tests/topic-binding.spec.ts` | Mounted-project Feishu topic isolation, answer provenance, card and API confirmation races, fallback/expiry, effective listening and model admission after a quota approval |
| `tests/plans.spec.ts` | Plan graph and evidence parity across Hub and scoped HTTP, invalid graph refusal, usage, scoped pauses, model admission and claim replay |
| `tests/credential-smoke.spec.ts` | Credential smoke CLI against loopback HTTP: request scope, explicit verification and safe results; not a live account check |
| `tests/runtime-concurrency.spec.ts` | Overlapping Triggers, deliveries and launches; Worker inbox recovery after restart, checked after the runtime drains launch and delivery effects against real Git worktrees |
| `tests/http.spec.ts` | Management request bounds; ticket worktree and writer projections; meter status, ID decoding, project-scoped binary artifact streaming, same-origin protection and project switch races |
| `tests/projects.spec.ts` | Durable project registration, selection, re-open and workspace collision checks |
| `tests/project-work.spec.ts` | Bound handoff and Hub work gates, legacy receipt replay and project-scoped Worker IDs |
| `tests/github-onboarding.spec.ts` | Managed setup only uses the verified account and bound repository |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, the refusals of the pause, a sync and a block, and the required local repository and base ref with their preparation variables |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/verify-linux.spec.ts` | `scripts/verify-linux.mjs` against temporary git repositories and external Linux/WSL boundaries: fixed-commit export, native tool preflight, failure exit with preserved logs and paths with spaces |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, verified Session navigation, validated project/Ticket deep links and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/conversation-dock.spec.tsx` | Plan focus, role filters that keep both roles' totals, directed dependencies, inline node evidence and the interface a frontend node waits for opened in the Doc Tree tab; committed Doc Tree isolation and revision changes during navigation |
| `tests/plan-graph.spec.ts` | The Plan read model and layout: one node per Ticket and one edge per prerequisite with separate ports, role lanes, dependency-depth columns, rails for skipped columns, morphable paths, worded actions and waits, review lanes and contract sources |
| `tests/panel-plan.spec.tsx` | The Plan tab against the fake management API: focus and full graph, per-role tallies through filters, worded states, the node drawer's tabs, an unclaimed node, separate dependency and Doc Tree entrances, layered Escape and Ticket links |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/panel-onboarding.spec.tsx`, `tests/panel-hub.spec.tsx` | The first-run guide — a refused GitHub check as a result, the whole Executor block saved, a moved revision, the presets and the first project — and the project workspace: the rail, a switch that waits for the mount, per-role progress from plan stats, and the old-host fallback |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents are consecutive, indexed in `plugin/DOCS.md` with `plugin/README.md` linking to that index, link only to earlier ones with inline-code guidance on violations, every local link resolves including root `DOCS.md` and `plugin/DOCS.md`, no document has merge conflict markers, `010` explicit file paths exist, and this document's tables list every module and every test |

`tests/fixtures/` holds shared test inputs: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; `async.ts`; and `feishu-live-reply-lark-cli-1.0.100.json`, an example from the live-event schema. See `plugin/docs/009-handoff.md` for the paired private-chat capture.

## Persistence

Each Store owns its project's `orchestrator.sqlite`. See `012-project-runtime.md` for catalog paths and adoption behavior.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor took it up or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution (including worktree ownership, pinned base and active writer), Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision` (latest proposal sequence), `prompt-version:<n>` (history), `prompt-active-revision` (published pointer), `prompt-snapshot:<n>` (resolved content), `ticket-prompt-revision:<ticket id>` (immutable pin), `ticket-prompt-proposal:<ticket id>` (latest proposal) |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Session meter | `session-meter:<session id>`: the durable meter state, whose `cursor` is the exclusive upper bound of the folded own events and the next read's first seq |
| Mainline intent | `mainline-ticket:<ticket id>` versioned attempts and `mainline-pending:<target>` pending Ticket order; effect rows commit with the relevant queue, repair or verified-merge transition |
| Plan Ticket CI | `plan-ticket-required-checks:<ticket id>` keeps the required Actions jobs fixed for that Ticket |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Main Session tools

Main Session tools are grouped here by purpose; `plugin/docs/010-session-boundaries.md` owns access rules:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Hand off a project brief | `orchestrator_handoff_confirm`, `orchestrator_handoff_answer` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync` |

`orchestrator_reply` sends an `answer`, `result` or `attention` message through the Outbox; it cannot send an acceptance acknowledgement. The host queues that acknowledgement, pull-request end notices and Source notices itself, also through the Outbox. A Worker's take-up and report queue no Channel message directly.

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id.

The main Session also has the read-only Harness inspection tools; it has no shell, background-job, subagent, web or file-writing tool. The runtime's `tools.restrict` enforces the inherited surface at call time, not a prompt rule; `010-session-boundaries.md` owns the exact contract.

### Presets and tool boundary

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`), a read-only preset whose tool surface the runtime restricts through `HUB_TOOLS`; `010-session-boundaries.md` states the exact allowed and refused tools and why a prompt cannot widen them. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `WORKER_PRESET` for a worker. Sessions retain the preset selected at creation.

### Executor tools

The active parent Worker has the application tools below. A marked independent review descendant receives only the child-only `orchestrator_review_submit` application tool; the parent Worker, Hub, Planner and Splitter cannot submit reviews.

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Record the worker's internal take-up of a request; no message is queued for a person |
| `orchestrator_doc_impact` | Collect candidate-bound documentation evidence; input and results are defined in `011-doc-tree-impact.md` |
| `orchestrator_test_evidence` | Bind Worker-reported checks to the current candidate as described in `013-development-verification.md` |
| `orchestrator_retro_evidence` | Record candidate-bound retro, acceptance and repairs as described in `013-development-verification.md` |
| `orchestrator_report` | Report progress or an outcome, binding a pull request under the pull-request rules; it notifies the Hub only and queues no Channel message directly |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |

Only a live Worker descendant whose first user message carries a valid `DSH_REVIEW_ASSIGNMENT` marker and whose Session history contains a `skill` call loading `dsh-worker-code-review` can call `orchestrator_review_submit`. The marker binds axis, pinned base, candidate and writer generation; the runtime supplies the actual reviewer Session ID. Submission rechecks the clean current candidate. The Engine persists evidence on the Assignment and aggregates only the active generation; the parent Worker cannot submit a review for itself.

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently.

Ordinary Worker descendants retain the `WORK_TOOLS` surface described in `010-session-boundaries.md`; only a valid marked review child receives the narrower `REVIEW_TOOLS` surface and review tool.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch.

`orchestrator_ack` returns `{trigger_id, taken_up: true, reused}`; it queues no message.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept or assessment; the host queues an accepted one.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/reviews`, `/review/<review id>`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults` | Effective rule versions, history and Ticket-bound prompt configurations |
| `models`, `models/<provider>` | Available models |
| `session/<id>` | The `SessionMeterView` of one Session: its `context` snapshot and cumulative `usage`, with provenance, quality, sampled ranges and missing ranges; main Session only |
| `project/meter`, `plan/<id>/meter`, `ticket/<id>/meter` | Hub-only scoped usage, shared overhead, and per-Session samples; contract in `plugin/docs/014-project-metering.md` |
| `project/attention`, `plan/<id>/attention` | Hub-only Plan execution and awaiting-human summary, including credential actions; contract in `plugin/docs/015-scoped-attention.md` |
| `plan/<id>/revision/<n>`, `plan-requirement/<id>`, `ticket/<id>/plan-scope` | Revision history, product-change previews and ticket-specific verification scope; contract in `plugin/docs/018-plan-replanning.md` |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |
| `actions/<ticket\|plan>/<id>/commit/<40 lowercase hex SHA>` | GitHub Actions evidence for one owned commit, main Session only |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Compact Ticket details omit inline report previews but retain the links to full reports. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

`ticket/<id>/reviews` returns `{ticket_id, assignment_id, base, candidate, generation, clean, stale, aggregate, standards, spec, history, next_offset}`. `aggregate` is `pending`, `blocked` or `passed`; it is pending whenever the observed HEAD/cleanliness or the in-process Worker lease generation does not match the recorded target. `standards` and `spec` contain only current-generation evidence. Each evidence item has `{id, axis, reviewer_session, generation, basis, base, candidate, conclusion, blockers, summary, at}`. `history` lists the latest Assignment's reviews newest first, paged with `offset`/`limit` (up to 50), with `next_offset` and a `read` pointer for each row. `/review/<review id>` opens a retained review from any Assignment of that Ticket and returns the current base and candidate. The record is stale unless it belongs to the active review pair and writer generation; stale records never count toward the aggregate.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

`actions/<ticket|plan>/<id>/commit/<40 lowercase hex SHA>` exposes [Actions evidence](#actions-evidence) to the main Session only. The resource requires a stored Ticket or handoff and an exact commit, not a ref or abbreviated SHA. Before querying Actions, it verifies that the candidate belongs to the work item and the configured repository:

- For a Ticket with its own GitHub pull request, the latest such binding supplies the PR number. The PR's current head SHA and head repository must match the candidate and configured repository. The PR's number, current base SHA, and optional synthetic merge SHA go to the evidence provider.
- For a Ticket without its own GitHub PR, its recorded execution directory must be the checkout root, with an `origin` matching the configured repository and `HEAD` equal to the candidate SHA.
- For a plan, the handoff's project repository must match the configured repository, and its workspace must pass the same checkout, `origin` and `HEAD` checks.

A mismatch or unverifiable identity is refused. The read does not change Git or GitHub state, emit a Trigger, or change settings or Ticket state. Read offset 0 first; later offsets page the same snapshot.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets. `session/<id>` belongs to the main Session: neither an Executor nor a planner Session may read it.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Legacy non-Plan relay: Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Legacy non-Plan relay: Ticket card carrying the question |
| `human-action` | Plan question or scoped credential action; see `plugin/docs/015-scoped-attention.md` |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no Session tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or verifying a Plan credential action. An Executor-owned human follow-up cannot be sent to Eval; `orchestrator_trigger_requeue` deliberately refuses it.

Built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Assessment instructions live in `prompts/admission.md`; [004 Prompts](004-prompts.md) indexes the fixed credential workflow text.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

The host writes `cordis.patch.yml` and updates volatile machine limits in place. dsh-superagent reads each limit when used, so limit changes apply without a restart. Set `stateDir`, `runtimeMode`, `credentialChecks`, `planVerification` and `planRelease` in the profile configuration. See [006 Deployment](006-deployment.md#machine-configuration).

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
