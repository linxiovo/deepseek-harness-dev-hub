# 005 Panel

Open **Development Hub** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

The backend routes for the panel and conversation extensions are documented in `022-panel-api.md`.

## First run and projects

Until a project is registered, the entry shows a three-step guide instead of the tabs:

1. **Connect GitHub.** Enter the GitHub CLI command or absolute path that is already signed in on the host; the field takes no token. A refused check is shown on its step with the setup problem, and projects stay uncreatable until a check passes.
2. **Assign models.** The backend and frontend models are both required; the lightweight model is optional. Saving writes the whole Execution block, so fields the guide does not show keep their saved values, and a revision that moved under the guide asks for a refresh instead of resending the draft.
3. **Confirm presets.** The step states the effective concurrency and token budgets, where `null` reads as no cap, the stagnation rule and the runtime window: a desktop install pauses tasks and listening when the computer shuts down or the app closes, while a 24/7 server keeps them running. After confirming, the same step registers the first project from a GitHub repository, an absolute local checkout and a base ref.

Every page is then wrapped in a project rail. The mounted project shows how many Tickets wait for a person, how many run and whether its Sources listen. Another project reads **Not mounted**: the host polls and executes only the mounted project, so the panel neither guesses its numbers nor fills in zeros.

Overview adds delivery progress: delivered and total backend and frontend nodes summed from the stats of every registered plan, with the plans awaiting a person. A plan that cannot be read is reported as unread rather than zero, and a plan still in progress with people to answer is shown as running work, not as stopped.

A host that answers `installationUnavailable` has no project management; the panel keeps its original tabs and shows no rail.

## Native conversations and Workspace

**Talk to the Hub** uses the current project's native Hub. Its header shows the mounted repository and live stage, even before the first message, with shortcuts to the right-side Plan DAG and Doc Tree. The native input, model selector, permissions, `@` references and toolbars remain owned by Harness. Only related Hub and Worker rows are decorated in the original Workspace list; their hover cards use the host tooltip colors and lead to the matching Plan or node. Other projects, unrelated Sessions and Sessions outside operator access do not get project controls.

The latest completed Hub turn shows current credential and quota blockers. A credential card links to the controlled provider and checks the host verifier without a secret field. Failed verification keeps that work on hold. The quota card distinguishes exhausted, incomplete and reserved usage; project/default increases require a separate versioned proposal and approval. A limit configured separately for a node is not changed by approving the project default. See `015-scoped-attention.md`, `016-run-limits.md` and `019-confirmed-settings.md`. The handoff card and manual confirmation are described in `009-handoff.md#confirmation`.

Plan DAG in the right sidebar is the same canvas as the [Plan tab](#plan), compact: it starts in focus mode, can show the full graph or one role, keeps both roles' totals through the filters and opens a node's drawer below the canvas without changing the chat. An interface document opened there switches to the Doc Tree tab at that path. Doc Tree starts on mainline from the Hub, or on the selected Ticket's candidate from its Worker Plan tab. It labels the source and commit, and reopens the same scope's root if navigation detects a changed commit. A missing candidate document does not fall back to mainline. Use the native right-side tabs to keep both views available.

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Plan**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Plan appears only with project management, since plans are read in a mounted project's scope. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Plan | The current Plan as a dependency graph: where a person is needed, each role's delivered share, and every node's evidence |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions, Assignments, and the execution's worktree facts |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Plan

The page opens on the Hub's current Plan, or the first registered one, and keeps the Plan, filters and selected node in the route. It reads the graph through the host's `view` and `role` filters and the whole revision beside it, so a hidden prerequisite keeps its name and role.

- **Top:** the Plan's own status from `summary.status`. A node that waits never relabels a Plan in progress; only a whole-Plan pause or no progressable work shows the Plan as waiting. One ring per role states its ticket count and delivered share, with an arc per node state; counters give running, awaiting a person and delivered. **Needs you** lists the nodes waiting for an answer, an account or a failed input delivery, each opening its drawer.
- **Filters:** **Focus** (running and need-you nodes with their direct prerequisites) or **Full graph**, and one role. Each role option carries its delivered and total count. A filter hides nodes, never totals, and an empty view says which filter emptied it with the one step that shows nodes again.
- **Canvas:** a backend lane above a frontend lane, columns by dependency depth, one node per Ticket and one edge per visible prerequisite, each with its own port. A dependency that skips a column runs on a rail at the top of its target's lane rather than under other cards. Each card states its title, role, current action and wait in words, such as **等前置接口合入** with the prerequisite's name or **待配置账号** with the account. Color, glyph and outline repeat that state; the edge list under the canvas gives the dependencies as text. Hover or focus lights a node's lineage; arrow keys walk prerequisites and dependents; Ctrl or Cmd with the wheel zooms; **Fit** shows every node; **Full screen** keeps the filters at hand.
- **Node drawer:** prerequisites and dependents in the header open their own drawers. Tabs: **Acceptance** (the registered criteria and demonstration); **Execution** (Ticket stage, worktree, branch, base, preparation and writer, the claim and any formal receipt); **Reviews & checks** (delivery-check readiness and its gaps in words, both review lanes, per-criterion results, tests, Doc Tree check, CI and formal delivery); **Interface docs** (the node's own contract and each backend prerequisite's, read from that Ticket's candidate while it is undelivered and from mainline otherwise); **Usage** (attributed Ticket usage, with unreported values and unobserved calls named, and project overhead kept out of the total); **Artifact** (Plan delivery, saying plainly when no artifact exists yet). A node without a Ticket says it has no execution, review or usage evidence instead of reading any. A credential the node waits for shows the controlled provider and verifier, never a secret field.
- **Doc Tree:** an interface document opens in its own sheet beside the graph; dependency navigation and documents never merge into one tree. Escape closes the top layer first.

Motion follows the reduced-motion setting: entrances, flowing edges into running work, a pulse on nodes that need a person and the glide of a re-layout all stop when it is set.

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Its execution block names the Worker Session, the allocated directory plus the canonical repository and worktree paths, branch, preparation base (ref and commit), preparation state and, when present, the reason it was rejected, plus the active writer, shown as none when no writer holds the worktree. A legacy Ticket shows only the facts it stores; the panel never fills in a base, branch or owner, and reads its preparation as unverified. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report; a retry waits until the previous writer has stopped. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

The Ticket, Plan and project usage query contract is in `plugin/docs/014-project-metering.md`.

For a Plan Ticket, **Plan delivery** keeps the regression package, exact release target, actual deployment and verified environment result separate, and **Show in Plan graph** opens the node that claimed the Ticket. See `plugin/docs/017-plan-integration.md`.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** required backend and frontend models, optional general Executor and lightweight query models, concurrency, repository, base ref, worktree root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command. Model settings are project-scoped; see `012-project-runtime.md` for the save and readiness contract.
  For a registered project, the local repository and worktree root are read-only here. The repository comes from project registration. In an unregistered installation, editable paths accept the host's absolute path format, including Windows drive paths.
- **Prompts:** **Edit** changes team sections, built-in parts and Skills. **Full prompt** previews the text and can copy the JSON draft. **History** distinguishes active, previous, pending and stale versions. Saving requires a maintenance Ticket; see [Prompt versions](004-prompts.md#versions). Ticket details show the bound revision under **Identifiers**.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

Unsaved Source, Policy, Eval, Execution and Prompts edits are kept per project in this browser tab, including after a Hub Session rotation or page refresh. Selecting another project shows only its own drafts. Deployment settings are installation-wide.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
