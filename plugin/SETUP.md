# SETUP

Instructions for an agent that sets up dsh-superagent with its operator. If you are a person, ask your coding agent to read this file and follow it.

## How to run the setup

The setup follows [docs/000-philosophy.md](docs/000-philosophy.md): it takes as little of the operator's attention as possible.

- **Before the first question,** read only this file and `docs/000-philosophy.md`, and run the probe below once. Read nothing else until every answer is collected.
- **Ask one question per message,** about one thing. Wait for the answer before the next one. Skip a question the probe already answers.
- **Keep each message under 300 words,** unless the operator asks for more. Give each question a recommended answer the operator can accept with one word, and one sentence on why it matters.
- **Do not execute while asking.** Collect every answer, then send one message with the full plan, and execute only after the operator confirms it.
- **Never ask for a secret in the chat.** Steps that need the operator's hands, such as creating an account, signing a CLI in or entering an app secret, go into one message with the exact commands to run in their own terminal.
- **Teach the philosophy through the questions,** one sentence at a time, not as a lecture.

## 1. Probe

Run from this checkout, once, and keep the result to yourself:

```sh
node -v; pnpm -v; git --version; tmux -V; python3 --version; gh --version | head -1; dsh --version
gh api user --jq .login
command -v lark-cli
grep -l -E 'id: dsh-superagent\b' "${DSH_HOME:-$HOME/.dsh}"/profiles/*/cordis.patch.yml 2>/dev/null
```

- **Prerequisites:** Node.js 24.22.3+ (24.x) or 26.13.1+, pnpm, git 2.32+, tmux, Python 3.8+, GitHub CLI 2.48+, and DSH within the `engines.dsh` range of `package.json`. A missing one becomes an item of the plan, not a question. DSH also needs a model provider; if the operator has never run DSH with a model, configuring one is an operator step.
- **Operator login:** the `gh api user` result is the operator's own GitHub login, used as the recommendation in question 5.
- **Existing profile:** a profile with a `dsh-superagent` entry is an earlier setup: ask whether to continue it, keep its configuration, and read Upgrade in `docs/006-deployment.md`.

## 2. Questions

Ask in this order, one per message, following the flow of work in [docs/001-domain.md](docs/001-domain.md): first where Triggers come from, then who may ask for work there, then what the Executor does with a Ticket. Recommendations are in brackets.

**Sources: where requests come from.**

1. **Sources.** Should the agent take requests from GitHub only, or also from Feishu chats? [GitHub only, unless the team works in Feishu.]
2. **Repository.** Which github.com repository should the agent work on, as `owner/name`?
3. **Agent account.** Which GitHub user account will the agent act as? [A dedicated account, never the operator's own: everything the agent writes appears under this name.] It may not exist yet; creating it is an operator step.
4. With Feishu: **which chats,** by name? The agent looks up their ids after the bot is configured.

**Policy: who may ask for work.**

5. **On GitHub.** Which GitHub logins may ask the agent for work? [Only `<operator login>`: the agent acts only for people on this list, and a short list keeps the team's noise low while the operator learns how the agent behaves.]
6. With Feishu: **who may ask in Feishu?** [Everyone in the first chat, kept in sync with its members.]

**Execution: what the agent does with a Ticket.**

7. **Local clone.** Which local clone of that repository should each Ticket's worktree come from? [A new clone at `~/src/<name>`, or an existing clone you name.] It must be the clone's main checkout, not a linked worktree or a subdirectory, and its single `origin` URL must name the repository of question 2 over direct github.com HTTPS, SSH or Git; its absolute path becomes `executor.repository`.
8. **Base ref.** Which ref should a new worktree start from? [The repository's default branch, such as `refs/heads/main`.] The Executor resolves it to a fixed commit before preparing the worktree; it becomes `executor.baseRef`.
9. **Prepare command.** Does a new worktree need a custom prepare command, such as copying untracked local configuration? If so, which command? [No: the Executor creates each worktree and its branch itself.] A custom command replaces that creation, so it must create the linked worktree from the pinned variables and may add repository-specific content; [003 Execution](docs/003-execution.md) describes the variables and the verification. It becomes `executor.prepare`.
10. **Commit identity.** Who should the agent's commits name as author? [The agent account, so its work is visibly its own.] Another identity, such as the operator's, goes into the Delivery requirements prompt section.
11. **Auto-merge.** Should the agent enable auto-merge on its own pull requests once they are ready and approved? [No: people merge until the agent's pull requests have been right for a while.] The agent never enables it as the agent account, so with yes it needs the GitHub CLI of another account that may merge: ask the operator to sign one in among the operator steps, and name it in Delivery requirements. With no, remove the auto-merge paragraph from Delivery requirements.

If the operator has no model preference, propose the installed DSH default for both required development routes. Use the provider and model IDs from the catalog; the two routes are still saved explicitly.

Do not ask about values with a good default; list them in the plan instead:

- profile `superagent`, a copy of DSH's Web profile kept apart from the profile the operator works in, so it restarts without closing their Sessions; port `3082`; state directory `<home>/.dsh/state/superagent` as an absolute path; Ticket worktrees default to its `work/` subdirectory, outside the clone and its registered worktrees;
- an hourly check from the operator's own profile, which repairs dsh-superagent when it is not running;
- branch prefix `agent/`;
- accept mode `observe`, which records proactive work without doing it, and the default rules and prompt sections;
- with Feishu: the bot reads only mentions, and direct messages are on.

## 3. Plan

Send one message, under 300 words: what will be installed, the accounts and CLIs, the settings to save, the operator steps, and the defaults. Ask for one confirmation.

## 4. Execute

1. **Operator steps first.** Read the Accounts section of `docs/006-deployment.md`, write the CLI wrappers yourself, then send one message with what only the operator can do: create the agent account and, with auto-merge, sign a CLI in as the account that enables it, accept the repository invitation as the agent account, run `auth login` for each wrapper, and for Feishu create and publish the bot app and run the `config init` command with its secret. Wait until the operator says it is done, then check each login with `<wrapper> api user --jq .login`.
2. **Install and start.** Follow the Install, Machine configuration, and Start and stop sections of `docs/006-deployment.md`. Skip the `git clone` of this repository: you are in its checkout. Create the clone of question 2 at the path from question 7 if it is new; confirm the path is the clone's main checkout, that its single `origin` URL names the repository of question 2 (`git -C <clone> remote get-url origin`), and that the base ref of question 8 resolves there with `git -C <clone> rev-parse <baseRef>`. With an existing profile, skip the `dsh superagent --from-default-profile` command, which would replace the profile and delete its `cordis.patch.yml`, and edit that file instead of replacing it.
3. **Verify GitHub, configure models, and register the project.** Verify the dedicated wrapper with `POST onboarding/github/verify` and confirm the expected account. Use [Development model configuration](docs/012-project-runtime.md#development-model-configuration) to save the required backend and frontend selections. Leave the lightweight route unset unless the operator names one. Wait for any remount and confirm `GET onboarding` reports `ready`, then call `POST projects` with the repository, absolute checkout path and base ref. For an existing deployment, follow the adoption requirements and keep its original policy. Check the mounted ID and status from `GET runtime` before sending project writes.
4. **Settings.** Use the [Management API](docs/006-deployment.md#management-api) with the mounted project scope to configure intake on the `github` Source, the `feishu` Source if used, the `policy` block with the allowed lists, and the `executor` block with the optional prepare command. For Feishu, look up the chat IDs with the bot CLI first. Keep worktrees outside all checkouts. Save the prompts with the commit identity and auto-merge decision. After a save returns `restarting: true`, wait for the mounted project and read its current settings revisions again before writing.
5. **Failures.** Use the returned error and setup status to find the problem in [Troubleshooting](docs/006-deployment.md#troubleshooting), fix it and continue. Ask the operator only for what you cannot fix yourself.

## 5. Verify and hand over

`scripts/dsh-superagent status` exits 0 with no setup problem. If you run in the operator's own DSH profile, create the hourly check of the Hourly check section of `docs/006-deployment.md` with your schedule tool; otherwise give the operator its prompt to schedule there. Then send one message, under 300 words:

- The panel URL, and that the **Development Hub** entry in the sidebar is where to look.
- How to try it: from an account on the allowed list, comment `@<agent login> <request>` on an issue in the repository. A Ticket appears on the overview within about a minute.
- Three rules for the operator, from the Responsibility section of `docs/000-philosophy.md`: start narrow, tune for less noise, own what the agent says.
- Where to read more: the numbered documents in `docs/`, in order.
