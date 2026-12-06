# Configuration and the CLI

How the owner configures Scooter, and how each of its CLI commands starts. The configuration is of three kinds, each with its own readers and one writer:

| What | Where | Read by | Changed by |
|---|---|---|---|
| The agents, their prompt and skills, and the VM image's build file | the config folder, `CONFIG_DIR` | the runner's side only: the runner, `doctor`, `backfill` and `build-image` | the owner |
| Settings and secrets | `bridge.env` and `runner.env` | each service its own ([Secrets](../ARCHITECTURE.md#secrets)) | the owner |
| Tuning constants | `src/common/limits.mjs` | the code | a change to the code |

This document covers the format of each and how it is checked. What a setting or a field does is in the document of the component that uses it, and where an install keeps the files, with their owners and modes, is in [install](install.md).

## Files

- `src/host/cli.mjs`: the host `scooter` CLI entry point (`package.json` `bin.scooter`), parsing commands and flags with `commander` and wrapping Docker Compose and every operator command.
- `src/host/docker.mjs`: the only host module that invokes `docker`, through `src/common/proc.mjs`, with an explicit safe host environment, `--project-directory`, TTY `-T` handling, `ps` parsing, and container cleanup.
- `src/host/init.mjs`: `scooter init` and host-side env file validation (`validateEnvFile`), checking syntax, permissions, and unknown/misplaced keys without printing values.
- `src/host/validate.mjs`: host-side strict validation of service names, agent names, job IDs, snapshot IDs, phone numbers, log flags, UTC dates, host output folders, read-only git arguments, host backfill file mappings, and configured agents (`agents.yaml`).
- `src/cli.mjs`: the in-container entry point (`tini -- node /app/src/cli.mjs`), loading one side per container command, with its exit codes.
- `src/common/settings.mjs`: the env files, read and checked for one side: `envDirOf`, `loadSettings`, `parseEnvFile`, `variablesOf` and `loadFolders`.
- `src/common/limits.mjs`: the tuning constants, and `overrideLimits`, for the tests.
- `src/runner/config.mjs`: `agents.yaml`, read and checked, with each skill's `SKILL.md`: `loadConfig`, `parseConfig` and `skillFileProblem`.
- `config/agents.yaml`: the default `agents.yaml`, which Docker mounts read-only.
- `bridge.env.example`: every variable of the bridge, explained, copied to `bridge.env` beside `compose.yaml`.
- `runner.env.example`: every variable of the runner, explained, copied to `runner.env` beside `compose.yaml`.

## The CLI

Scooter has two CLI entry points: the **host CLI** (`src/host/cli.mjs`, exposed as `scooter` via `package.json`), which the operator runs on the host and which wraps Docker Compose, and the **in-container entrypoint** (`src/cli.mjs`), which Docker runs inside each container.

### The host CLI (`src/host/`)

The operator runs every command through `scooter <command>` on the host rather than calling `docker` or `docker compose` directly:

- **Project folder discovery:** uses `SCOOTER_DIR` when set and non-empty; otherwise resolves the repository root via `fs.realpathSync(fileURLToPath(import.meta.url))` so symlinking `src/host/cli.mjs` onto `PATH` (such as `~/.local/bin/scooter`) works from any working directory. Refuses with exit 2 when `compose.yaml` is missing there.
- **Docker environment isolation (`src/host/docker.mjs`):** `src/host/docker.mjs` is the only module in `src/host/` that names `'docker'`, invoking it via `src/common/proc.mjs` (`shell: false`, argument lists). It passes an explicit safe host environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `XDG_RUNTIME_DIR`, `DOCKER_*`, terminal/locale/proxy variables) and strips all stray `COMPOSE_*` variables and Scooter secret variables so `<scooterDir>/.env`, `bridge.env` and `runner.env` govern cleanly. Every Compose invocation sets both `--project-directory <scooterDir>` and `cwd: scooterDir`, and adds `-T` to `run` whenever stdin is not a TTY or output is captured.
- **Commands:**
  - *Setup & lifecycle:* `init`, `build`, `build-image`, `start [bridge|runner]`, `stop [bridge|runner]`, `restart [bridge|runner]` (uses `up -d --force-recreate` so edited env files and rebuilt images take effect while delivering `SIGTERM`), `logs [-f|--follow] [--tail <N>] [--since <time>] [bridge|runner]`.
  - *Status, diagnostics & channels:* `status` (prints container states from Compose, then runs `bridge status`), `doctor` (checks Docker, `bridge.env` and `runner.env` on the host, then runs `runner doctor` only when Docker is reachable and `runner.env` is safe for Compose — regular file, valid syntax, and zero unknown or wrong-side keys), `pair [--phone <number>]`, `email-check`.
  - *Backups & restore:* `backup-init`, `backup` (sends `SIGUSR1` to a running `bridge`), `snapshots`, `check`, `restore [snapshot] [--force] [--to <host-dir>]`.
  - *Backfills:* `backfill <agent> [flags]`, `backfill --agent-file <file> [--from …]`, `backfill list [agent]`, `backfill cancel <job-id> [agent]`, `backfill rollback <job-id> [agent]`, `backfill clean <agent>`.
  - *Data inspection:* `views export <host-dir> [--agent <name>]`, `history [--agent <name>] [git args…]`, `netlog [YYYY-MM-DD]`.
  - *Help:* `help`, `-h`, `--help` print grouped usage on stdout and exit 0; no command or an unknown command prints usage/error on stderr and exits 2.
- **Preconditions and safety guards:**
  - *Running-service refusals (exit 2):* `build-image`, `backfill rollback` and `backfill clean` refuse while `runner` is active (`running`, `restarting` or `paused`), naming `scooter stop runner`; live `restore` (without `--to`) refuses while either `bridge` or `runner` is active, naming `scooter stop`; `backup` refuses unless `bridge` is `running`, naming `scooter start bridge`. `parseComposePs` ignores one-off `compose run` containers (`com.docker.compose.oneoff=True` in `Labels`) so service states track only the Compose services. If `docker compose ps` itself fails, commands fail closed rather than assuming services are stopped.
  - *Destructive-target refusals (exit 2):* `backfill clean` reads `config/agents.yaml` with `yaml` (failing closed if missing or malformed), refuses any configured agent, and refuses when `jobs/` is non-empty; `views export` and `restore --to` refuse symlinks, files, non-empty host directories, and paths under broken or non-directory symlink ancestors (keeping live directory symlinks working, and `restore --to` refuses `--force`); `init` pre-validates all three target paths (`bridge.env`, `runner.env`, `.env`) and needed `.example` templates for symlink or non-file hazards before creating any file, writes missing files atomically (`writeNewFile`, mode `0600`), and never overwrites existing files.
  - *Argument validation (exit 2):* strict host-side checks reject shell/option injection and path traversal on service names, agent names (`isAgentName`), job IDs (`^\d{8}T\d{9}-\d{4,}$`), snapshot IDs (`latest` or 8–64 lowercase hex digits), phone numbers (no leading `-`, 7–15 international digits), `--tail` (positive integer or `all`), `--since` (non-empty, no leading `-`, no control chars), dates (`isDate`), backfill `--prompt` / `--agent-file` paths (mapping `/config/...` while rejecting `/config/` trailing slashes and `..` escapes, mapping host files inside `./config` to `/config/<rel>`, and bind-mounting external host files read-only after verifying regular file, `o+r` for uid 10002, no control characters after `realpath`, and no `:`), parent enqueue flags (`--from`, `--skills`, `--writes`, `--empty`, `--hold-live`, `--prompt`, `--agent-file`) before backfill management subcommands (`list`, `cancel`, `rollback`, `clean`), and `history` git commands (strict allowlist of `log`, `show`, `diff`, `status`, `cat-file`, `tag`, `rev-parse`, `shortlog`, running with `--no-optional-locks`, blocking config/exec/output/file-read/escape flags including `parseopt` prefix abbreviations across all subcommands and any short flag on `diff`, `log`, `show`, or `shortlog` containing `O`, `c`, or `C` unless it begins with an inline-text flag `-S`, `-G`, `-I`, or `-L`, forcing `--list` with a strict listing-flag allowlist on `tag`, a strict read-only flag allowlist on `cat-file`, and rejecting absolute or `..` paths so `diff` cannot implicitly enter `--no-index`). *Cost:* `scooter history` is an operator guardrail rather than a sandbox against every future git flag — `tag` and `cat-file` carry strict read-only flag allowlists, while the other six read-only subcommands rely on the flag denylist and path boundary inside the `read_only: true` `runner` container running as unprivileged `scooter-runner` with `--no-optional-locks`, and a short flag outside `-S`/`-G`/`-I`/`-L` whose inline value contains `O`, `c`, or `C` (such as `-Xchanges` or clustered `-pSO…`) must be written in long or separate-flag form (`--dirstat=changes`, `-p -SO…`).
  - *Guaranteed cleanup:* `restore --to` and `views export` create uniquely named temporary containers (`scooter-restore-<pid>-<rand>` / `scooter-views-<pid>-<rand>`) and always remove them (`docker rm -f`) in `finally` with the abort signal detached so cleanup completes on errors as well as `SIGINT`, `SIGTERM` and `SIGHUP`.
- **Exit codes:** 0 on success, 1 on runtime failure (or failed checks in `doctor`), 2 on usage, configuration, env-file, or precondition refusal.

### The in-container entrypoint (`src/cli.mjs`)

`src/cli.mjs` is the container's entry point (`ENTRYPOINT ["tini", "--", "node", "/app/src/cli.mjs"]`). Each container command belongs to one side and loads only that side: its settings, from its own env file or container environment, and its code, which is imported only when the command runs. So the bridge's commands never hold the runner's key, and the runner's never hold the bridge's secrets: the other side's env file is never opened. `build-image` loads neither side's settings here, and reads only `DATA_DIR` and `CONFIG_DIR`.

| Container command | Side | Described in |
|---|---|---|
| `bridge` | bridge | [Starting up](bridge.md#starting-up) |
| `runner` | runner | [Starting up](runner.md#starting-up) |
| `doctor` | runner | [doctor](install.md#doctor) |
| `build-image` | `build-image` container (`scooter build-image`) | [build-image](sandbox.md#build-image), [The build-image container](install.md#the-build-image-container) |
| `pair [--phone +91…]` | bridge | [Pairing](whatsapp.md#pairing) |
| `email-check` | bridge | [email-check](email.md#email-check) |
| `status` | bridge | [scooter status](bridge.md#scooter-status) |
| `backup-init`, `snapshots`, `check`, `restore [snapshot] [--force]` | bridge; live `restore` into the data folder with both services stopped | [The CLI commands](backups.md#the-cli-commands), [Restore](backups.md#restore) |
| `backfill <agent> [flags]`, `backfill --agent-file <file> [--from …]` | runner, with its service running or not | [The command](backfill.md#the-command) |

- **Who runs one.** The host CLI runs each container command in a one-off container of its service, as that service's user (`bridge` as root, `runner` as `scooter-runner`), and `build-image` in its own privileged container. `doctor` and `backfill` run as the runner's user only, where `scooter-runner` is a user of the machine: `src/cli.mjs` asks who runs them first, before the settings are read, and refuses another user with exit 2 and the host command to run; without that user, as in development, they run as whoever runs them ([doctor](install.md#doctor), [The command](backfill.md#the-command)). *Why first:* another user gets the command to run rather than a settings error first.
- **Exit codes:** 0 when the command did its work; 1 when it failed; 2 when it couldn't start because of how it was called or how Scooter is configured. A fault in the side's settings is a 2, printed before the command's code is loaded, but for the code that says who may run `doctor` and `backfill`, which comes first ([The env files](#the-env-files)); so are no command and an unknown one, each with the list of commands on stderr. What else is a 2 is in each one's document.
- **`help`**, or `--help` or `-h`, prints every container command, with its arguments, what it does and where it runs, and exits with 0. The image runs it when it is given no command ([The image](install.md#the-image)).

## The env files

Each service gets its settings from its own env file beside `compose.yaml` (`bridge.env` or `runner.env`), which Compose passes into the container's environment (`env_file:`, [compose.yaml](install.md#composeyaml)), as [Secrets](../ARCHITECTURE.md#secrets) says. In development and tests, setting `SCOOTER_ENV_DIR` tells the loader to read `<side>.env` from that folder instead; when `SCOOTER_ENV_DIR` is unset, empty, or only spaces (`envDirOf`), as in Docker, settings come from the environment alone without opening any env file. Pointing `SCOOTER_ENV_DIR` at a non-directory (such as a regular file) fails with `ENOTDIR`.

- **A variable in the environment wins over the file.** A missing file or unset `SCOOTER_ENV_DIR` is no fault, and the environment alone is then enough, as in Docker, where Compose hands each service its file's values as its environment.
- **An empty value means the variable isn't set:** empty, or only spaces, takes the default, and for a required variable is the same as leaving it out. A variable set but empty in the environment still wins over the file. *Why:* Compose passes `KEY=` on as an empty variable, and the example files have such lines.
- **Loading** returns the checked values and never changes the environment, so a program a service starts gets only what it is handed ([Running programs](shared-code.md#running-programs)).
- **Every fault is reported at once,** each naming its variable, and the file and its line when the fault is in the file. No message repeats a value, because a value may be a secret.
- **A variable in a file that isn't one of its service's** is a fault that names it, and says which file it belongs in when it is the other service's. Unknown variables in the environment itself are ignored, as they have to be. *Why:* a misspelled name would otherwise be ignored without a word: `EMAIL_IMAP_HOTS` would leave email off. And the runner's key in `bridge.env` would sit where the bridge can read it. *Cost:* the env files hold Scooter's settings and nothing else. Because Compose's `env_file` passes variables into the container environment without rejecting unknown names, the host `scooter` CLI runs `validateEnvFile` (`src/host/init.mjs`) on `bridge.env` and/or `runner.env` before invoking Compose — checking existence, regular file (not symlink), no group/other access (such as mode `0600`), `parseEnvFile` syntax, and allowed variable names (`variablesOf`) without ever printing any value. `scooter doctor` likewise refuses to launch the `runner` container whenever `runner.env` has syntax errors or any unknown or misplaced variable. The same check also runs via `SCOOTER_ENV_DIR` in local development and tests.
- **The examples**, `bridge.env.example` and `runner.env.example`, explain every variable of their service, each default given as a comment, `# NAME=default`, and say that a value holding `$` goes in single quotes. `test/settings.test.mjs` holds them to the loader: every variable explained, in its format, with the loader's defaults.

**The format** is the strict subset that Scooter's loader and Compose's `env_file` both read the same way. Every other line is a fault that names the file, the line, and the variable when the line names one:

- a comment is a line of its own, starting with `#`, indented or not; blank lines are passed over;
- a setting is `NAME=value`: a name of letters, digits and `_`, not starting with a digit, with nothing before it and no space before the `=`;
- an unquoted value is trimmed, spaces after the `=` among them, and may not contain `$`, `\`, `#`, `'` or `"`;
- a quoted value is inside single quotes, the first right after the `=`, on one line, and is taken exactly as written, so a value can't contain a single quote at all;
- a name may be set once.

*Why:* Compose expands `$` and strips inline ` #` comments on unquoted lines, and treats bare names and `export` specially ([Facts about Compose's env files](#facts-about-composes-env-files)). One short rule, "anything unusual goes in single quotes right after `=`", prevents silent misreads.

**The settings both services read:**

| Variable | Default | Meaning |
|---|---|---|
| `SCOOTER_TZ` | `Asia/Kolkata` | The owner's IANA time zone, written as the tz database writes it ([Time](shared-code.md#time)), used where [The owner's fixed choices](../ARCHITECTURE.md#the-owners-fixed-choices) say. Each service reads its own, so the owner keeps the two the same |
| `DATA_DIR`, `CONFIG_DIR` | `/data`, `/config` | The data folder and the config folder, the roots of every path ([Paths](shared-code.md#paths)), each an absolute path. Docker uses the defaults, and development and the tests give their own. The runner refuses a `DATA_DIR` that holds a `:` or a control character, such as a line break: its VMs' `PATH` names a folder of it, which a `:` would split ([Environment](sandbox.md#environment)), and each line of a run's index file a path of it, which a line break would split ([The index file](run.md#the-index-file)) |

The other settings are in the documents of the components that read them: [WhatsApp](whatsapp.md#settings), [email](email.md#settings), [delivery](delivery.md#settings), [backups](backups.md#settings), [the runner](runner.md#settings), [the network policy](network-policy.md#settings) and [the sandbox](sandbox.md#settings). Those of email and of backups say when each is on, and what it then needs.

**A numeric setting** must be a whole number within its range, which `SETTING_RANGES` gives; one outside it is a fault, and the message gives the range. Its default is in `settings.mjs`, with its check. *Why:* the low ends are what protects: a batch can't start on every poll, the mailbox isn't asked without a pause between looks, and at least one daily backup is kept. The high ends only catch slips of the hand. A range is a fixed number that protects behaviour, so it is a constant ([Constants](#constants)); a default is the setting's own value, so it stays with the setting's check.

## Constants

The tuning numbers are in `src/common/limits.mjs` ([The code's layers](../ARCHITECTURE.md#the-codes-layers)), each with a comment beside it that says what it protects. A number's value is there only, and a rule that depends on one names the constant.

- **Constants aren't settings.** A value becomes a setting only when the owner has a reason to change it, and then it gets a valid range and a test. *Why:* a bad value can't then, for example, make Scooter retry in a tight loop or flood WhatsApp.
- **How code reads them:** as `limits.NAME`, at the moment it needs one, never repeating the number. Durations are in milliseconds and sizes in bytes. The object is sealed, so no name can be added or removed: a write to a misspelled name throws, but a read of one gives `undefined`.
- **How tests change them:** `overrideLimits` changes some and returns the function that puts them back, and refuses a name that isn't there. `test/limits.test.mjs` holds each constant to its value.
- **Not tuning numbers:** a limit of an outside program stays beside the code that relies on it, such as pi's on a skill's name and description ([agents.yaml](#agentsyaml)) and Gondolin's on a socket's path ([The runner's own folders](sandbox.md#the-runners-own-folders)), and so does a number that follows from what the system takes ([Files another program controls](shared-code.md#files-another-program-controls)).

## agents.yaml

`agents.yaml`, in the config folder, says which agent the runner runs, when, and what pi is given for each run. The runner reads it at its start ([Starting up](runner.md#starting-up)), with its settings, which fill in the prompts' variables, and `doctor` and `scooter backfill` read it as the runner does. The file of an agent given to `scooter backfill --agent-file` is in its format, one agent, with rules of its own besides ([The command](backfill.md#the-command)).

- **Every fault is reported at once,** each as `agents.yaml, line 14: agents.lifelog.run[1].at must be …`: the file, the line, and the field's path, with lists counted from 0.
- **Every field is required but `thinking` and `reads`,** and a key the format doesn't have, at any level, is a fault that names it, as an unknown variable in an env file is. *Why:* the format has no defaults, and a default the owner didn't write is a setting they can't see. A misspelled `reply_mod` would otherwise leave the default in force without a word. *Why `reads` may be left out:* issue 25 gives it one: the whole datastore and the agent's own folder.
- **It is read as YAML 1.2, with the core schema,** so `on:` is a key and not `true`, and `21:30` unquoted is a time and not 1,290 minutes, as YAML 1.1 would have them ([Facts about yaml 2.9.1](#facts-about-yaml-291)). Duplicate keys, and the parser's warnings, such as a YAML tag (`!name`) it doesn't know, are faults too.

**The default,** `config/agents.yaml`, is the format's example and the file the owner edits, with comments that say what each field takes: one agent, `lifelog`, with its six skills, reading the datastore and its own folder, writing its `views/` and `memory/`, sending on WhatsApp, with quiet replies and a daily session, run on every batch of new messages from WhatsApp and email and for an evening check-in at 21:30, tagged `check-in`, each with its prompt. Its prompt for new messages gives the time, the settings, the two folders, what the run may change, and the numbers of the lines, given before and then new, which [The prompt](runner.md#the-prompt) shows filled in; lifelog's prompt goes by what it gives ([The prompt](agent.md#the-prompt)). Its comment on the paths says "relative to this config folder", the folder's name being `/config` in Docker and configurable in development and tests. *Why the check-in is on:* it is the example the owner starts from. It is a message the bot sends on its own every evening, where the bot is otherwise quiet (principle 6 of [What Scooter does](../ARCHITECTURE.md#what-scooter-does)), so the README says how to remove it ([The agent's instructions](../../README.md#the-agents-instructions)).

**The fields:**

| Field | Takes | What it does |
|---|---|---|
| `agents` | a map of agents by name, which holds exactly one ([The owner's fixed choices](../ARCHITECTURE.md#the-owners-fixed-choices)); a name is lowercase letters, digits and hyphens, starting with a letter, and not `runner` or `bridge`, below | Each agent's fields, which follow |
| `model` | an OpenRouter model ID, below | The agent's model, which must accept images: the agent's prompt has it look at photos with pi's `read` tool, which sends each image to the model inline ([The prompt](agent.md#the-prompt), [Facts about pi 1.5.2](agent.md#facts-about-pi-152)) |
| `thinking` | optional: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` | The model's thinking level ([How pi is run](agent.md#how-pi-is-run)) |
| `prompt` | a file in the config folder, below | The agent's prompt, which pi appends to its system prompt ([The prompt](agent.md#the-prompt)). A trigger's `prompt`, in `run`, is another, below |
| `skills` | a list of skill folders in the config folder, below | The agent's skills ([Skills](agent.md#skills)) |
| `reads` | optional: a list of paths in the data folder, below; `[datastore/, agents/<name>/]` when left out | What the agent's VM sees ([What a run sees and may change](sandbox.md#what-a-run-sees-and-may-change)) |
| `writes` | a list of paths in the data folder, below, which may be empty | What the agent's VM may change, and what its repository keeps ([The agent's folder](run.md#the-agents-folder)) |
| `sends` | `whatsapp`, `email` or both, once each, or `[]` | The channels the agent's messages may go out on ([Choosing the channel](delivery.md#choosing-the-channel)) |
| `session` | `daily` or `none` | [Sessions](runner.md#sessions) |
| `reply_mode` | `quiet` or `confirm` | The reply mode ([show, and the runner's skill](agent.md#show-and-the-runners-skill), [What send and mark leave](run.md#what-send-and-mark-leave)) |
| `ack_reaction` | one emoji, such as `"✅"`, or `""` for none, below | The reaction of quiet mode ([What send and mark leave](run.md#what-send-and-mark-leave)) |
| `timeout_minutes` | a whole number of minutes, within `CONFIG_RANGES` | How long a run may take ([A run](run.md#a-run)) |
| `run` | a list of triggers, when the agent runs, which may be empty, below | [When the agent runs](runner.md#when-the-agent-runs) |

**`model`** matches `~?provider/name[:variant]`, in lowercase letters, digits, `.`, `_`, `-` and `:`, as all 403 models of pi's catalog do ([What pi sends](network-policy.md#what-pi-sends)). One that ends in `:online` is refused, with the reason. *Why:* the network policy refuses such a model ([Requests to OpenRouter](network-policy.md#requests-to-openrouter)), so every run would fail, and saying so at the start is cheaper.

**Paths.** `prompt` and each skill are relative to the config folder, cleaned, so `./`, `//` and a trailing `/` don't matter, and must name something inside the folder, other than the folder itself, after links are followed. A link out of it is a fault. The prompt is a file, and each skill a folder.

**Skills.**
- **A skill's name is its folder's name,** and two skills can't share one: `scooter backfill --skills` names a skill that way, and the skill's copy for a run, in `run/config/`, is a folder of that name. Nor can a skill be named `scooter`, the name of the skill that ships with the runner, which every run is given beside the agent's own ([show, and the runner's skill](agent.md#show-and-the-runners-skill)): pi offers the model a skill by its name, so the name must say which skill is meant.
- **A skill's folder holds only files and folders,** and a `SKILL.md` that is a file. A link inside one is a fault at the start; what a run does with one that appears later is in [A run](run.md#a-run).
- **No skill lies inside another's folder, and the prompt in none:** either way round it is a fault that names the field. *Why:* each is copied into `run/config/` at its own path, so the copies would overlap, and every run would fail.
- **Its `SKILL.md`** must give the folder's name and a description. The check reads its frontmatter as pi does, a first line `---` and YAML up to the next line that starts `---`, a byte-order mark and Windows line breaks allowed, and refuses, naming the skill's field (`agents.lifelog.skills[1] names skills/runs, whose SKILL.md has no description, …`):
  - a `SKILL.md` that can't be read;
  - no frontmatter, or frontmatter that isn't YAML or isn't a map;
  - no `name`, or one other than the folder's. A name YAML reads as a number, such as `42` for a folder named `42`, is taken as written, as pi does;
  - a name pi doesn't take: at most 64 lowercase letters, digits and single hyphens between them;
  - no `description`, or an empty one, and one longer than 1,024 characters, past what the Agent Skills format allows, which pi warns of;
  - `disable-model-invocation: true`, which keeps pi from offering the skill to the model. `false` is accepted.

  Other keys, such as `license`, are left alone. *Why:* pi 1.5.2 reads the frontmatter as YAML and offers the model each skill by its name and description, with the path of its file. It leaves out a skill whose description is missing or empty, whose frontmatter isn't YAML, or that sets `disable-model-invocation: true`, and it takes the name from the frontmatter, only warning when it isn't the folder's or isn't of the format's form (`dist/core/skills.js` in pi's package). The runner, the prompt's list of views and `scooter backfill --skills` name a skill by its folder. So without the check, an owner who adds a skill and forgets its description would have a runner that starts and an agent that never sees the skill, and nothing would say so; and a name other than the folder's would have pi offer the model `expense-tracking` where the prompt says `(skill: expenses)`. The two numbers are pi's, not tuning numbers, so they stay beside the check in `config.mjs`. *Cost:* a skill folder named as pi only warns about, such as `Receipts` or `receipts_old`, is refused.

**`reads` and `writes`** name files or folders, relative to the data folder: a folder ends in `/`, as `agents/lifelog/views/`, and a file doesn't, as `agents/lifelog/views/books.csv`. In `writes` the difference is what the VM may do ([What a run sees and may change](sandbox.md#what-a-run-sees-and-may-change)); in `reads` an entry shows whatever it holds, so the `/` changes nothing. A path is refused when it is absolute, empty, or holds a `\`, a `.` or `..` part, or an empty part, as a doubled `/` makes; when a list names it twice, as a file and as a folder among them; when it lies in a file the same list names, which holds nothing; and when a name in it is longer than 255 bytes, or the whole, after the data folder's path, longer than 4,095 bytes. *Why the lengths:* they are Linux's limits on a name and on a path, so such a path names nothing, and the runner, which makes the folders of `writes`, couldn't make one: the clean-up would fail at every start. One in a folder another entry names is allowed, and takes nothing away from it: the VM may change all a folder of `writes` holds, whatever `reads` says of a path in it, and sees all that either list names.
- **No list limits what they may name.** A user who gives write permission where it doesn't belong, to `datastore` for one, has made a mistake that is theirs to avoid, not the system's to prevent. So `writes` may name `exchange/` or `runner/`, which gives the agent's VM what the runner keeps there: the outbox, whose entries the bridge sends without asking `sends`, and the runner's own files, through which a run could stop the runner; or the datastore, whose files the runner's user can't write, so neither can its VM. And `reads` may name `runner/`, which holds the network policy's certificate authority key. Each is the owner's choice.
- **The runner's own, in the agent's folder, are the exception:** `writes` can't name the agent's folder itself, or one that holds it, such as `agents/`, as a folder or as a file; nor, in the agent's folder, `state.json`, `run/`, `sessions/`, `jobs/` or a name that starts with a dot, `.git` and `.gitignore` among them; nor `agents/.discarded/`, or a path in it, where the clean-up sets aside what it throws away ([The clean-up](run.md#the-clean-up)). *Why:* the runner keeps its state, its repository, `run/`, the sessions and the jobs of `scooter backfill` there, and a run that could change them could stop the runner, rewrite its record, or ask it for a job; a run that could put a link where the clean-up sets things aside would have it move them where the link leads, and leave them there, or fail at every start when that is another file system; the commit and the clean-up work on what `writes` names in the folder ([The agent's folder](run.md#the-agents-folder)), which can't be the folder that holds them; and the file check refuses a name that starts with a dot, so every run would fail. `reads` may name any of them, but the VM never sees the run's own agent's `sessions/` or `jobs/` ([What a run sees and may change](sandbox.md#what-a-run-sees-and-may-change)); another agent's folder that `reads` names is seen whole, as any path is.
- **What lies in the agent's folder is in its repository; a path outside it isn't.** It is shown to the VM, and the VM may change it, and the runner otherwise leaves it alone: it doesn't check it, commit it, put it back after a failed run, or make it when it isn't there. *Cost:* what the agent writes outside its folder has no history and no clean-up: a failed run's changes stay, and a link or a file of any size left there stays for the next run and for whatever else reads it. Nor is it in a backup, unless it lies in a folder a backup holds, such as `agents/` ([What a backup holds](backups.md#what-a-backup-holds)); and `scooter backfill --empty` leaves it as it is ([The start](backfill.md#the-start)).
- **A change of `writes`** can leave, in the agent's folder, what the last commit holds in another shape than an entry now has, or something on the way to one: [A change of writes](run.md#a-change-of-writes) says what the runner does with each.

**`sends`** lists the channels the agent's messages may go out on, the replies and the ✅ alike: each outbox entry of the agent's carries the list, and the bridge drops and logs one whose channel isn't among them ([Choosing the channel](delivery.md#choosing-the-channel)). With `[]` the runner writes none of the agent's. The runner's and the bridge's own messages, the notices and a backfill's message, go out whatever it says. A notice can quote what a run chose: the short reason of a failure names an unexpected file by its path, cut to `REASON_MAX_CHARS` ([Failures](run.md#failures)), so with `sends: []` a name the agent chose can still reach the owner, in the runner's words. *Why the bridge checks it:* the runner can't tell which channel an entry will go out on, which the bridge chooses: a reply about an email, a text that answers nothing and a reaction to an email go out on `DEFAULT_CHANNEL`. *Why `runner` and `bridge` can't name an agent:* they are the `by` of Scooter's own entries, which carry no channels.

**`ack_reaction`** is one grapheme that holds a pictograph, such as `✅`, `👍🏽` or `❤️`, a flag's two regional indicators, or a keycap, such as `1️⃣`, with no space or control character in it; or `""`. So `k` is refused. *Why:* a WhatsApp reaction is one emoji, and a word would fail on every quiet run.

**`timeout_minutes`** gets its range from `CONFIG_RANGES`, as the numeric settings get theirs from `SETTING_RANGES`. *Why:* the low end keeps a run from being cut off before pi starts; the high end is a slip of the hand, and also how long a backup can wait ([The locks](exchange.md#the-locks)).

**`run`.**
- Each trigger in it has exactly one of `on` and `at`, and only the keys that go with it: `on` its `channels` and its `prompt`, and `at` its `tag` and its `prompt`. A backfill is no trigger: it is a job of `scooter backfill` ([Backfill](backfill.md)). *Why:* issue 25: a backfill is a job, not a setting.
- A trigger's `prompt` is the message pi is given for the run it starts, as text, with variables the runner fills in, such as `$now$` and `$seq.unread$`: the variables, what each holds and how each is checked are in [The prompt](runner.md#the-prompt). It is refused, naming its field, when it is blank or not text; holds a variable the runner doesn't know, such as `$nwo$`; holds U+0000, or half of a pair of UTF-16 surrogates, which YAML's escapes can give; starts with `@`, which pi takes as a file to attach; or, filled in with the longest values its variables can take, would pass `PROMPT_MAX_BYTES`, which is held whatever else of its trigger is at fault, so that every fault is reported at once. Any other `$` is text. *Why:* a variable the runner doesn't know is a fault ([The prompt](runner.md#the-prompt)); pi would never be given any of the others, and every run of the trigger would fail.
- `on: new-messages` is the only `on`: the agent runs on every batch of new messages from the channels its `channels` names, `whatsapp`, `email` or both, once each. More than one such trigger may be given, and a channel is named by one at most. The lines of every channel the triggers name are the agent's work, and those of a channel none names aren't ([State](runner.md#state)). `status.json` gives them as the agent's `channels` ([status.json](runner.md#statusjson)). *Why one trigger for a channel:* the first trigger with a line pending from one of its channels starts the run, so a line must say which.
- `at` is `HH:MM`, daily, or a weekday from `Mon` to `Sun` and `HH:MM`, weekly, such as `"Sun 18:00"`, in `SCOOTER_TZ`. The values are unique: they are the keys of `scheduled` in the state ([State](runner.md#state)). Its prompt is given no lines: `$seq.unread$` and `$seq.retry$` read `none` there.
- An `at`'s `tag`, such as `check-in`, is lowercase letters, digits and hyphens, and unique among the agent's scheduled triggers. It names the task where its time doesn't: as `tag` in the log line that starts its run, `runner.run_started`, and in the notice of its failure, "run the scheduled task check-in" ([Notices](run.md#notices)). The state still keeps each task by its `at`. *Why:* the log keeps `at` for the time of its own line, and leaves out a caller's field of that name ([Logging](shared-code.md#logging)), so a scheduled run's line lost its task's time, and nothing told the runs of two scheduled triggers apart. `tag` isn't among the names of `agents.yaml` that issue 25 lists: each scheduled trigger gets a tag for this, rather than its time under another name in the log.
- A one-off instruction is a message to the agent: no trigger runs a single time. *Why:* the datastore is the record (principle 1 of [What Scooter does](../ARCHITECTURE.md#what-scooter-does)), and an instruction in the config isn't in it, so a backfill from empty, which files everything again from the datastore, would throw away what such a run had written and never run it again. So there is no `once`.
- `run` may be empty: an agent that runs on nothing is the owner's to configure.

**A job's runs** of `scooter backfill` are given the prompt of a trigger for new messages, as a live batch is, or the job's own, `--prompt`, with `$run.writes$` the job's writes; and the skills and writes the job names, of the agent's own ([The command](backfill.md#the-command)). The command and the runner check such a prompt as they check a trigger's, with the job's writes (`jobPromptProblems`), and a job's writes as `writes` are, each in the agent's own (`checkJobWrites`).

## Facts about yaml 2.9.1

`yaml` is pinned in `package.json`, and `src/runner/config.mjs` and `src/host/validate.mjs` import it ([The code's layers](../ARCHITECTURE.md#the-codes-layers)). With `version: '1.2'` and `schema: 'core'` it reads `09:05` as a string, `on` as a key, and `010` as 10. A duplicate key is an error, and a YAML tag it doesn't know a warning, which the check turns into a fault.

## Facts about commander 15.1.0

`commander` is pinned in `package.json` with zero transitive dependencies, and only `src/host/cli.mjs` imports it ([The code's layers](../ARCHITECTURE.md#the-codes-layers)). `enablePositionalOptions()` on the root command combined with `passThroughOptions()` on `history` parses `--agent` before the git subcommand while passing git flags after the subcommand verbatim; `hook('preSubcommand', …)` on `backfill` rejects parent enqueue options passed before management subcommands (`list`, `cancel`, `rollback`, `clean`); `commandsGroup()` groups subcommands in help output; and `exitOverride()` intercepts exits so explicit help (`commander.helpDisplayed`, or `commander.help` with `exitCode === 0`) returns 0 while parse errors and missing subcommands (`commander.help` with `exitCode !== 0`, such as bare `scooter views`) return exit code 2.

## Facts about Compose's env files

Checked by hand on 2026-11-16, with Docker Compose v5.3.1 (`env_file:`), running a script that prints its environment.

A file in the format above came out the same from Compose and from `parseEnvFile`: comments, indented ones too; an empty value; a value with spaces inside; spaces around a value, which Compose trims; a URL; and single-quoted values holding `$$`, `${HOME}`, `\`, `#`, double quotes and spaces at the ends, all kept as written.

Lines outside the format, each of which the loader refuses:

| Line | Compose |
|---|---|
| `A=pa$$word` | `pa$word` |
| `B=${HOME}/x` | the home folder, then `/x` |
| `C=back\slash` | `back\slash` |
| `D=value # comment` | `value` |
| `M='two' words` | `two` |
| `export I=1` | `I` is `1` |
| `; L=1` | the whole file is refused |
| `H`, a bare name | taken from Compose's own environment |
| `E=value#1`, `F="double"`, `G=it's`, `J = 1`, a space before the name | accepted by Compose, refused by the stricter format |
