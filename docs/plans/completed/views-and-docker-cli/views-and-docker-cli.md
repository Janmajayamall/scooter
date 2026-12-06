# View updates, Docker-only deployment, and the host `scooter` CLI

Status: completed. Written 2026-12-06 from the owner's requirements and planning decisions of 2026-12-06. Pieces 1 to 3 were merged on 2026-12-06, as pull requests 46, 47 and 48, and the plan moved to this folder on 2026-12-06.

Every agent of this work is new, remembers nothing, and starts here. Read [`docs/plans/roles.md`](../../roles.md) first (both "For every role" and your own role), then this plan whole, then [`AGENTS.md`](../../../AGENTS.md) and what it tells you to read. Your prompt gives your role (implementer, reviewer, or fixer) and a piece's number. [How the work runs](#how-the-work-runs) says what applies to this plan, the piece's own heading says what the piece covers, and [This machine](#this-machine) says how to run things here.

## Why

Scooter's default lifelog skills need richer capture (itemized expense breakdowns, linked datastore evidence, start/end times and full names, dedicated views for flights and stays in place of a catch-all `travel` view), and Scooter's operator story is split across two installation modes (native systemd and Docker Compose) with raw `docker compose` commands throughout daily use. Consolidating onto Docker-only deployment and wrapping Docker and every Scooter command behind one host `scooter` CLI leaves a single deployment model and a single operator interface.

## What is built

- **Piece 1 — View skills, prompt, and `agents.yaml`:** Update `people`, `expenses`, `runs`, and `meals`; add `flights` and `stays`; remove `travel`. Add shared datastore-relative `evidence` linking rules. No existing columns are deleted (only added, plus `person` renamed to `people` in `people.csv`). Existing records in the owner's live views are left alone — the owner migrates existing CSV files manually later.
- **Piece 2 — Remove native installation (Docker-only):** Remove systemd units, native `scooter setup`, `SCOOTER_RESTART_WAITS=systemd`, and native-install branches/docs. Keep `USERS` and `dataFolders` in a small shared module for `doctor` and `test/docker.test.mjs`, keep `build-image`'s root-inside-container build path, and keep local Node `npm test` working in all three test modes.
- **Piece 3 — Host `scooter` CLI:** Add a Node.js ES-module host CLI (`src/host/`) using well-used pinned libraries (such as `commander` for CLI parsing and existing `yaml` for reading `agents.yaml`) that wraps Docker Compose and every Scooter command so the operator never runs `docker` or `docker compose`. Update the third-party dependency policy, container-side hints, and all documentation to name `scooter …` commands, and run full link and map verification checks.

### Owner's decisions for this plan

Settled with the owner on 2026-12-06. Record relevant decisions and this date in each piece's pull request description; in the documents, write them only as the rules they settle (no quotes, names, or dates in documents).

- `meals` (all entries in `views/meals.csv`): ask when start time or place cannot be inferred; link evidence (dish photos, etc.) when available.
- `travel` skill: removed from `agents.yaml`, `lifelog.md`, and `config/skills/`; replaced by `flights` and `stays`. Existing `views/travel.csv` on disk stays untouched.
- `people`: rename `person` header to `people`; add `end` column and keep `minutes`; single row per chat/interaction; ask for `date`, `start`, `end`, and full name(s) unless inferable (infer full name when a first name uniquely matches a full name already in `views/people.csv`); `topic` and `note` optional.
- `expenses`: add `breakdown` (itemized line items when available) and `evidence` (linked receipt/invoice photo, PDF, etc.).
- `runs`: add `end_time` and `place`; keep `time` (start time) and `duration`; ask for start time, end time, place, or distance if not inferable, skipping distance for non-distance workouts (`strength`, `yoga`, etc.).
- `flights` and `stays`: new skills with the exact headers specified in Piece 1, linking ticket/boarding pass/hotel/Airbnb evidence.
- Evidence link format: datastore-relative path (`datastore/YYYY/MM/DD/<file>`), space-separated when multiple; for emails, link PDF/image attachment(s) when present, or `.eml` when the receipt/booking is in the email body itself.
- Existing views migration: no deterministic migration command in code; the owner already runs Scooter in Docker and will migrate existing CSV files manually. Leave out `scooter views import`.
- Deployment: Docker-only (updates the `Deployment` fixed choice in `docs/ARCHITECTURE.md`).
- Third-party dependencies: well-used public third-party libraries that reduce code size are allowed across the entire stack — prefer off-loading generic functionality to a well-used library instead of hand-implementing it, keeping exact version pins in `package.json` and `ignore-scripts=true` in `.npmrc` (updates the `Code` fixed choice and layer rules in `docs/ARCHITECTURE.md`).
- Host `scooter` CLI: written in Node.js (`.mjs`), wrapping Docker Compose and all Scooter commands; `scooter build-image` and live `scooter restore` (and destructive backfill operations) refuse while conflicting services are running, with a hint naming the `scooter stop …` command to run.

## Rules for every piece

- Follow [`AGENTS.md`](../../../AGENTS.md) and [`docs/plans/roles.md`](../../roles.md): conventions, what "done" means, and no attribution lines (`Co-Authored-By`, "Generated with Claude Code", etc.) in commits or pull requests.
- **This plan carries the owner's decisions.** Where a piece updates the `Deployment` or `Code` (third-party dependencies) fixed choices in `docs/ARCHITECTURE.md`, update those rows without stopping to ask. Stop and ask before changing any other fixed choice that this plan does not name.
- **One piece, one pull request**, against `main`, on the piece's branch. A piece does what its heading says and no later piece's work. After each merge, `main` passes the suite and its documents say what its code does.
- **The documents move with the code**, in the same pull request, so after every merge they say what the code does: the component's document, `docs/ARCHITECTURE.md`, `README.md`, `AGENTS.md`, and example env/config files. Search the entire repository outside `docs/plans/completed/` by meaning and by counts (not only by symbol name) for everything removed or changed, and settle every hit.
- **Write decisions into documents as the rules they settle**, without quotes, names, or dates. Put the owner's decisions and their date (2026-12-06) in the pull request description.
- **State only what you ran.** Run every command a document gives, as written, and every sentence that states what the code does or what the owner sees, or state in the pull request why it couldn't run here.
- **Try an outside program before building on it.** Where a piece relies on Docker or Docker Compose behavior, try the exact copy installed on this machine over the specified inputs first, record what it did in the pull request, and add tests in `test/tools/` or `test/docker.test.mjs` where appropriate.
- **Close the kind of problem, not only the cases listed.** For each "What must never happen" rule, look for every other way it could happen, close the kind at its root, and list in the pull request the ways found, how each is closed, and any that couldn't be closed.
- **For every rule added, break it in the code and verify a test fails.**
- **Run timing- or multi-process-dependent tests 20 times alone**, and report the count and failures in the pull request description.
- **Leave `docs/plans/completed/` untouched.** Do not modify this plan; if something in this plan turns out to be wrong or contradicted by reality, stop and return it as a question for the owner.

## The pieces

In this order, each cut from the `main` left by the merge of the piece before it.

| # | Piece | Branch | PR title |
|---|---|---|---|
| 1 | View skills, prompt, and `agents.yaml` | `views-and-docker-cli-1` | `Views & Docker CLI, piece 1: view skills, prompt, and agents.yaml` |
| 2 | Remove native installation (Docker-only) | `views-and-docker-cli-2` | `Views & Docker CLI, piece 2: remove native installation (Docker-only)` |
| 3 | Host `scooter` CLI wrapping Docker and all commands | `views-and-docker-cli-3` | `Views & Docker CLI, piece 3: host scooter CLI wrapping Docker and all commands` |

---

## Piece 1: view skills, prompt, and `agents.yaml`

### Build

1. **`config/prompts/lifelog.md`:**
   - Update `Views (all under views/):` to list the six views in this order:
     ```markdown
     Views (all under views/):
     - expenses.csv: every expense (skill: expenses)
     - runs.csv: runs, walks and workouts (skill: runs)
     - meals.csv: meals and drinks (skill: meals)
     - flights.csv: flights and boarding passes (skill: flights)
     - stays.csv: hotels, Airbnbs and other travel stays (skill: stays)
     - people.csv: time spent with people, and what it was about (skill: people)
     ```
   - Update the cross-view example in `## Rules for every view` so it references flights and stays instead of `travel` (e.g. `a restaurant bill is an expense and a meal, and a flight ticket or hotel booking is an expense and a flight or stay`).
   - Add the shared `evidence` rule in `## Rules for every view` (or `## The CSV files`):
     - When a view has an `evidence` column and supporting attachment(s) exist in the datastore, store datastore-relative path(s) (`datastore/YYYY/MM/DD/<file>`, taking the path `show` prints after the data folder, e.g. `/data/datastore/2026/11/09/1042.jpg` becomes `datastore/2026/11/09/1042.jpg`).
     - Multiple evidence files are space-separated (matching `source`), e.g. `datastore/2026/11/09/1042.jpg datastore/2026/11/09/1042-2.jpg`.
     - For emails, link the PDF/image attachment(s) that hold the invoice, ticket, or booking when present; link the `.eml` file when the receipt or booking is in the email body itself with no separate attachment.
     - Never copy attachment files out of `datastore/` into `views/` or anywhere in the agent's folder.
     - Leave `evidence` empty when no file is available.
2. **`config/skills/people/SKILL.md`** (`views/people.csv`):
   - Header:
     ```csv
     date,start,end,minutes,people,topic,note,source
     ```
   - One row per chat/interaction (not one row per person). If multiple people were in the same chat/interaction, put all of them in `people`, comma-separated and quoted per RFC 4180 (e.g. `"Sam Patel, Priya Rao"`).
   - `date`, `start`, `end`: when the chat/interaction happened, started, and ended (`HH:MM`, or `YYYY-MM-DD HH:MM` if crossing midnight). Work them out from the message time when possible (e.g. "for the past 30 minutes", sent at 21:13 → `start` `20:43`, `end` `21:13`, `minutes` `30`).
   - `minutes`: whole minutes, computed from `start` and `end` (or given by the owner); kept so no column is deleted.
   - `people`: each person's full name, written consistently across rows. If the owner gives only a first/short name and it uniquely matches a full name already in `views/people.csv`, infer that full name. If it matches multiple people or has no full name in `views/people.csv`, file best guess with ❓, record in `memory/needs-review.md`, and ask for the full name.
   - `topic` and `note`: optional; leave empty if not given and do not ask.
   - Always ask for `date`, `start`, `end`, and full name(s) whenever any of them cannot be inferred from the message (following lifelog's never-wait rule: file what is known / best guess with missing fields empty, mark ❓ in `note`, record in `memory/needs-review.md`, and ask via `send --reply-to`).
   - Keep the rule: add rows only when the owner tells you about time spent with someone, not for a person mentioned in passing on a food photo or receipt.
3. **`config/skills/expenses/SKILL.md`** (`views/expenses.csv`):
   - Header:
     ```csv
     date,time,merchant,description,breakdown,amount,currency,category,payment,split,note,evidence,source
     ```
   - Keep all 10 existing categories unchanged (`Food & drink`, `Groceries`, `Transport`, `Travel`, `Shopping`, `Bills`, `Health`, `Entertainment`, `Work`, `Other`).
   - `breakdown`: itemized price breakdown whenever available (invoices, itemized receipts, bills), e.g. `Flat white: 250; Croissant: 200; GST: 22.50` (including quantities like `2x Flat white: 500` and taxes/service/discounts/tips when itemized). Leave empty when no breakdown is available.
   - `evidence`: datastore-relative path(s) to receipt photo, invoice PDF, payment screenshot, or `.eml`, following the shared evidence rule; empty if none.
   - Update cross-references from `travel` to `flights` or `stays` (`a flight ticket or stay booking is also a flight or stay: file each in its own view, with the same source`).
4. **`config/skills/runs/SKILL.md`** (`views/runs.csv`):
   - Header:
     ```csv
     date,time,end_time,activity,place,distance_km,duration,pace_per_km,avg_hr,elevation_m,note,source
     ```
   - `time`: start time (`HH:MM`). `end_time`: end time (`HH:MM`, or `YYYY-MM-DD HH:MM` if crossing midnight). Infer `end_time` from `time` + `duration` (or `duration` from `time` and `end_time`) when possible.
   - `place`: where the activity took place (park, trail, gym, neighbourhood, route name).
   - If `time` (start time), `end_time`, `place`, or `distance_km` cannot be inferred from the message or screenshot, file what is known with ❓ in `note`, add to `memory/needs-review.md`, and ask. Skip asking for `distance_km` for non-distance workouts (`strength`, `yoga`, etc.).
5. **`config/skills/meals/SKILL.md`** (`views/meals.csv`):
   - Header:
     ```csv
     date,time,meal,description,est_kcal,place,note,evidence,source
     ```
   - Apply to all entries in `views/meals.csv`: if start time (`time`) or `place` cannot be inferred from the message (a photo sent at the table still infers `time` from the message's time; a restaurant bill or caption can settle `place`), file what is known with ❓ in `note`, add to `memory/needs-review.md`, and ask.
   - `evidence`: datastore-relative path(s) to photos of the dish, menu, or receipt when available, following the shared evidence rule; empty if none.
6. **New `config/skills/flights/SKILL.md`** (`views/flights.csv`):
   - Frontmatter `name: flights` and `description:` naming `views/flights.csv` and containing `Use it` (matching `test/instructions.test.mjs`).
   - Header:
     ```csv
     date,depart_time,arrive_date,arrive_time,from,to,airline,flight_number,seat,cabin,booking_ref,note,evidence,source
     ```
   - Describe every column (`date`, `depart_time`, `arrive_date`, `arrive_time`, `from`, `to`, `airline`, `flight_number`, `seat`, `cabin`, `booking_ref`, `note`, `evidence`, `source`) using `- \`col\`:` lines matching `test/instructions.test.mjs`.
   - One row per flight leg (return = 2 rows; connection = 2 rows with same `booking_ref`). Local departure and arrival dates/times as printed on the ticket/boarding pass. IATA airport codes for `from`/`to` (`BLR`, `DEL`). Deduplicate by `booking_ref` + leg; later messages (boarding pass, seat or time change) update the existing row and append new path(s) to `evidence` and seq(s) to `source`; cancellations keep the row with `cancelled` in `note`. Price also goes in `views/expenses.csv` under `Travel`, dated when paid.
7. **New `config/skills/stays/SKILL.md`** (`views/stays.csv`):
   - Frontmatter `name: stays` and `description:` naming `views/stays.csv` and containing `Use it`.
   - Header:
     ```csv
     check_in,check_in_time,check_out,check_out_time,nights,name,type,location,booking_ref,note,evidence,source
     ```
   - Describe every column using `- \`col\`:` lines.
   - One row per stay when travelling (`hotel`, `airbnb`, `hostel`, `resort`, `homestay`, `other`). Sorted by `check_in` and `check_in_time`. `nights` is a whole number (derived from `check_in` and `check_out` when not stated). Deduplicate by `booking_ref` or same `check_in` + `name`; updates change the row and append to `evidence` and `source`; cancellations keep the row with `cancelled` in `note`. Price also goes in `views/expenses.csv` under `Travel`, dated when paid.
8. **Remove `config/skills/travel/`** (`SKILL.md` and folder).
9. **Update `config/agents.yaml`**, **`test/support/runner.mjs`** (`SKILLS` and `exampleYaml`), and **`test/instructions.test.mjs`** (and any other test referencing `skills/travel` or `travel.csv` or counting 5 skills).

### Documents

Mainly `docs/architecture/agent.md` (Files, The prompt, Skills table and bullets), `docs/ARCHITECTURE.md` (The map), `docs/architecture/run.md` (The agent's folder table), `docs/architecture/configuration.md` (default `agents.yaml` count of skills), and `README.md` (Daily use views list, Backfills example YAML). Search the whole repository outside `docs/plans/completed/` for `travel`, `five skills`, `person,topic`, and old CSV headers, and settle every hit.

### What must never happen

1. **The instructions, the design document, `agents.yaml`, and the tests drift apart.** Known ways: a column in a CSV header has no matching bullet in `SKILL.md` or differs from `docs/architecture/agent.md`; `lifelog.md`'s `Views (all under views/):` block differs by a character from `docs/architecture/agent.md`; `test/support/runner.mjs`'s `SKILLS` or `exampleYaml` still lists 5 skills or `travel`; a skill's folder holds extra files. Look for every other way.
2. **A skill deletes an existing column silently or instructs copying datastore files into `views/`.** Known ways: dropping `minutes` from `people.csv` or `duration` from `runs.csv`; telling the agent to copy photos/PDFs into `views/` or an `evidence/` folder inside git. Look for every other way.
3. **A required-ask rule conflicts with lifelog's never-wait rule or backfill behavior.** Verify along what can vary: live runs (where the agent files what it knows with ❓, records in `memory/needs-review.md`, asks, and marks done) vs backfills without `memory/` in `writes` (where `lifelog.md` instructs filing guesses with ❓ and asking nothing).
4. **Something is left of the `travel` skill or old skill counts.** Known ways: a count saying "five skills" in comments, test names, `configuration.md`, or `README.md`; `config/skills/travel` remaining empty; `expenses/SKILL.md` or `lifelog.md` still routing tickets to `travel.csv`; `README.md`'s example `lifelog-try.yaml` still naming `skills/travel`. Look for every other way.
5. **What the piece doesn't name changes.** Runner, bridge, sandbox, and Docker code stay unchanged in Piece 1.

### The review checks

- `npm test` (plain), VM-image run, and root-container run (if any test touches root/VM; verify counts).
- Search the whole repo outside `docs/plans/completed/` for `travel`, `five skills`, and every old CSV header.
- Break at least one new assertion in `test/instructions.test.mjs` (e.g. mismatching a new column in `SKILL.md` vs `agent.md`) and verify the test fails.
- Read every updated `SKILL.md`, `lifelog.md`, `agents.yaml`, and `docs/architecture/agent.md` end to end for internal consistency (RFC 4180 quoting, sorting, inference rules, evidence format, backfill interaction).

---

## Piece 2: remove native installation (Docker-only)

### Build

1. **Extract shared layout module (`src/ops/layout.mjs`):**
   - Move `USERS` (`{ wacli: 'scooter-wacli', runner: 'scooter-runner', mail: 'scooter-mail' }`) and `dataFolders(paths, ids)` out of `src/ops/setup.mjs` into `src/ops/layout.mjs`.
   - Import them in `src/ops/doctor.mjs` and `test/docker.test.mjs`.
   - Add `test/layout.test.mjs` (or expand `test/docker.test.mjs`) to preserve direct unit tests of `USERS` and `dataFolders`.
2. **Delete native installation files and commands:**
   - Remove `deploy/systemd/scooter-bridge.service`, `deploy/systemd/scooter-runner.service`, and empty `deploy/`.
   - Remove `src/ops/setup.mjs`, `test/setup.test.mjs`, and `test/units.test.mjs`.
   - Remove `setup` from `COMMANDS` in `src/cli.mjs` and update `test/cli.test.mjs` (also updating `nativeInstall` helper naming/assertions in `test/cli.test.mjs`).
   - Remove `SCOOTER_RESTART_WAITS=systemd` (`SERVICE_MANAGER_WAITS`, `keepsRestartWaits`) from `src/runner/restarts.mjs`, `src/cli.mjs`, and `test/restarts.test.mjs`. `src/cli.mjs` passes `restartWaits: true` to `runRunner` unconditionally; `openRunner`/`startRunner` keep their `restartWaits` parameter so unit tests stay fast and isolated.
3. **Remove native-only branches and hints across `src/` and `test/`:**
   - `src/ops/doctor.mjs` and `test/doctor.test.mjs`: remove `docker` vs native branching (`sudo scooter setup`, `SupplementaryGroups=kvm`, `sudo -u scooter-runner`, `/opt/scooter`, `sudo scooter build-image`). Keep `wrongUser` refusing non-`scooter-runner` users when `scooter-runner` exists (with Docker hint for Piece 2; Piece 3 will switch hints to the host `scooter` CLI). Keep `envFileCheck` only if relevant in dev/container, or simplify it cleanly for Docker (settings come from environment; no `/etc/scooter` native assumptions) — document the rule cleanly in `docs/architecture/install.md`.
   - `src/runner/enqueue.mjs`, `test/enqueue.test.mjs`, `test/cli.test.mjs`: remove native `sudo -u scooter-runner` branch in `wrongUser`.
   - `src/runner/sandbox/accel.mjs`, `test/accel.test.mjs`: remove native `scooter setup` / `kvm` group text in `kvmHelp`.
   - `src/runner/sandbox/image.mjs`, `test/image.test.mjs`: keep `buildMethod`'s `isRoot -> { native: true }` chroot build (used inside the privileged `build-image` Docker container!) and container fallback (used by `test/support/build-test-image.mjs`), while removing native-install wording (`natively, as root: sudo scooter build-image`, `run scooter setup first`) from errors and comments.
   - `src/bridge/backup.mjs`, `test/backup.test.mjs`: update the missing-user error message in `restoreSnapshot` (line 274) so it no longer tells the user to run `scooter setup`.
   - `src/common/proc.mjs`, `test/proc.test.mjs`: remove `inDocker()` if nothing imports it anymore.
   - `src/common/settings.mjs`, `src/common/paths.mjs`: clean up native `/etc/scooter` and `/var/lib/scooter` comments/docs (keep `SCOOTER_ENV_DIR` and `parseEnvFile` working for dev/tests and for Piece 3's host CLI).
   - `bridge.env.example`, `runner.env.example`: remove native `/etc/scooter` and `scooter setup` comments.
   - `test/imports.test.mjs`: update any test case mentioning `src/ops/setup.mjs` (line 136) to `src/ops/layout.mjs` or `src/ops/doctor.mjs`.
   - Keep `test/support/root.mjs` and all root container tests (`files`, `backup`, `proc`, `datastore`, `image`, `whatsapp`, `email`) working — the bridge container runs as root and relies on those exact behaviors.

### Documents

Update `docs/ARCHITECTURE.md` (update `Deployment` in "The owner's fixed choices" to Docker Compose only; update The map, Processes and users, Folders and their owners, Folders other users control, To change X, and Deferred/macOS notes), `docs/architecture/install.md` (rename heading/intro to Docker-only, remove `setup`, `The units`, and `Facts about systemd 255`), `docs/architecture/configuration.md` (remove `setup` from CLI table, update env file notes removing systemd), `docs/architecture/runner.md`, `docs/architecture/sandbox.md`, `docs/architecture/backups.md`, `docs/architecture/backfill.md`, `docs/architecture/bridge.md`, `docs/architecture/shared-code.md`, `README.md` (remove "Install natively" section and native branches everywhere; update Development counts), and `AGENTS.md`.

### What must never happen

1. **Something is left of native installation.** Known ways: systemd unit files or `deploy/` left behind; `setup` in `COMMANDS` or CLI help; `SCOOTER_RESTART_WAITS` in `restarts.mjs` or `limits.mjs` comments; `sudo scooter …`, `/var/lib/scooter`, `/etc/scooter`, `/opt/scooter`, `systemctl`, `journalctl`, or `systemd-analyze` still named in code, tests, example env files, `README.md`, `AGENTS.md`, or `docs/` (outside `docs/plans/completed/`). Search by meaning too (e.g. "two ways", "either way", "natively", "service manager", "three ways"). Look for every other way.
2. **Docker container build/runtime or local `npm test` breaks.** Known ways: removing `isRoot -> { native: true }` in `image.mjs` (which breaks the privileged `build-image` container!); losing `USERS` / `dataFolders` consistency checks between `Dockerfile`, `doctor.mjs`, and `test/docker.test.mjs`; breaking `SCOOTER_ENV_DIR` used by unit tests; breaking `npm test` in plain, VM-image, or root-container runs. Verify along what can vary: running as ordinary user (dev/tests), running as root in the test container (`SCOOTER_ROOT_TESTS=1`), and running inside Docker.
3. **What the piece doesn't name changes.** Do not build the host `scooter` CLI wrapper yet (that is Piece 3), and do not alter Piece 1's view skills.
4. **A link in docs leads nowhere, or a file in `src/` is missing from `docs/ARCHITECTURE.md`'s map.**

### The review checks

- All three suite runs on this machine: plain `npm test`, VM image + KVM, and root container (`SCOOTER_ROOT_TESTS=1`), confirming updated counts and zero failures.
- Full-repo search outside `docs/plans/completed/` for `systemd`, `systemctl`, `journalctl`, `setup.mjs`, `runSetup`, `SCOOTER_RESTART_WAITS`, `/var/lib/scooter`, `/etc/scooter`, `/opt/scooter`, `/usr/local/bin/scooter`, `natively`, `native install`, `inDocker`.
- Verify `docker compose config` via `test/docker.test.mjs` and inspect `Dockerfile` vs `src/ops/layout.mjs` consistency.
- Check that every document link resolves and every file under `src/` appears once in `docs/ARCHITECTURE.md`'s map.

---

## Piece 3: host `scooter` CLI wrapping Docker and all commands

### Facts to check first

Try these against the machine's actual **Docker 29.10.0** and **Docker Compose v5.8.0** (rootless Docker on this host) in a throwaway folder under `~/scooter-scratch/` BEFORE writing the CLI code that leans on them, and record every finding in the pull request:

1. **`compose.yaml` with missing env files:** run `docker compose -f compose.yaml config` and `docker compose -f compose.yaml run --rm build-image --help` when (a) `bridge.env` is missing, (b) `runner.env` is missing, (c) both exist as empty files. Confirm whether Compose fails before even starting `build-image` when another service's `env_file` is missing.
2. **`up -d --force-recreate` vs `restart`:** with a tiny throwaway compose service using an `env_file` (e.g. `node:24-trixie-slim` printing an env var and trapping `SIGTERM`), change the `env_file` and test both `restart` and `up -d --force-recreate`. Confirm whether `up -d --force-recreate` reloads the changed `env_file` AND delivers `SIGTERM` cleanly to the old container.
3. **`docker compose ps --all --format json` output format:** try when (a) no containers exist for the project, (b) one container exists stopped, (c) two containers exist (one running, one stopped). Confirm whether Compose v5.8.0 outputs NDJSON (one JSON object per line) or a JSON array, and what exact field names (`Service`, `State`, `Status`, `Health`) it prints.
4. **`docker compose run --rm` TTY behavior:** try with stdin closed (`/dev/null`), piped (`echo hi | ...`), and with `-T`, confirming whether `-T` is needed when `!process.stdin.isTTY` to avoid TTY warnings or errors.
5. **`docker info --format '{{json .SecurityOptions}}'`:** confirm exact JSON structure on rootless Docker (and handle both JSON array of strings and `name=rootless` entry cleanly).
6. **`docker cp` behavior:** copy a folder out of a stopped one-off container into (a) a non-existent host path, (b) an existing empty host directory, and (c) verify what happens when copying `/tmp/restore/.` vs `/tmp/restore/data` (for snapshots made under `/data` or another `DATA_DIR`).
7. **Stray caller environment variables:** run `COMPOSE_FILE=/nonexistent/foo.yaml docker compose --project-directory <dir> config` with and without clearing `COMPOSE_FILE` / `COMPOSE_PROJECT_NAME` in the child environment, confirming that clearing stray `COMPOSE_*` variables lets `<dir>/.env` govern cleanly.

### Build

1. **New `src/host/` layer (using well-used pinned libraries to minimize boilerplate):**
   - Add **`commander`** (exact pinned version in `package.json` + `package-lock.json`, installed with `ignore-scripts=true`) for subcommand/option parsing, validation, and help text in `src/host/cli.mjs` instead of hand-rolling argv parsing; allow `src/host/` to import existing `yaml` (`2.9.1`) when reading `config/agents.yaml` (e.g. for `scooter backfill clean`). Reuse `src/common/settings.mjs` (`parseEnvFile`, `variablesOf`) for Compose-compatible env validation and `src/common/proc.mjs` for running `docker` safely (`shell: false`).
   - `src/host/cli.mjs` (`#!/usr/bin/env node`, executable `0755`):
     - Entry point for the host `scooter` CLI. Point `"bin": { "scooter": "src/host/cli.mjs" }` in `package.json`.
     - Resolves the Scooter project folder (`SCOOTER_DIR` env var if set; otherwise the repository root found from `fs.realpathSync(fileURLToPath(import.meta.url))`, so symlinking `/usr/local/bin/scooter` or `~/.local/bin/scooter` to `src/host/cli.mjs` works from any working directory). Refuses with exit 2 if `compose.yaml` is missing there.
     - Keep `src/cli.mjs` as the **in-container** entrypoint (`Dockerfile`: `ENTRYPOINT ["tini", "--", "node", "/app/src/cli.mjs"]`).
   - `src/host/docker.mjs`:
     - The **only** module under `src/` that names `'docker'`, invoking it strictly through `src/common/proc.mjs` (`shell: false`, argument lists).
     - Builds an explicit, clean host environment for `docker` (preserving `PATH`, `HOME`, `USER`, `LOGNAME`, `XDG_RUNTIME_DIR`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `TERM`, `LANG`, `LC_*`, `NO_COLOR`, `COLORTERM`, `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` and lowercase equivalents; stripping stray `COMPOSE_*` and any Scooter secret variables from the caller's environment so `<scooterDir>/.env` and `bridge.env`/`runner.env` govern cleanly).
     - Passes `--project-directory <scooterDir>` (and `cwd: scooterDir`) on every `docker compose` call; adds `-T` to `docker compose run` when `!stdinIsTTY`.
     - Forwards `SIGINT`/`SIGTERM`/`SIGHUP` via an `AbortController` so interactive commands (`logs -f`, `pair`, `build-image`) and temporary-container cleanups (`restore --to`, `views export`) always shut down cleanly.
   - `src/host/init.mjs`:
     - Implements `scooter init` and host-side env file validation (using `parseEnvFile` and `variablesOf` from `src/common/settings.mjs`).
     - Env file validation checks: file exists, is a regular file (not a symlink), mode has no group/other access (`(mode & 0o077) === 0`, warning or failing clearly), valid env-file syntax, and no unknown or wrong-side variables (e.g. `OPENROUTER_API_KEY` in `bridge.env`), **never printing any variable value**.
   - Update `test/support/imports.mjs`, `test/imports.test.mjs`, `test/cli.test.mjs`, and `docs/ARCHITECTURE.md`:
     - Add `host: ['host', 'common']` to `MAY_IMPORT`.
     - Enforce that `'docker'` appears as a program string ONLY in `src/host/docker.mjs` (and `src/runner/sandbox/image.mjs` for Gondolin's dev container-build fallback).
     - Update the library allowlist (`commander` in `src/host/`, `yaml` in `src/runner/config.mjs` and `src/host/`) and update the `Code` fixed choice and layer rules in `docs/ARCHITECTURE.md` to reflect that well-used pinned public libraries are permitted across the stack when they reduce code size (while keeping boundary isolation between `bridge`, `runner`, `mail`, `ops`, and `host`, exact version pinning, and `ignore-scripts=true`).

2. **Host `scooter` CLI commands** (exit codes: `0` success, `1` failure, `2` usage / configuration / precondition refusal):
   - **Setup & lifecycle:**
     - `scooter init`: checks `docker` and `docker compose` are available; creates missing `bridge.env` and `runner.env` from `.example` atomically (`writeNewFile`, mode `0600`, refuses symlinks/non-files, never overwrites existing content); checks `/dev/kvm` and rootful vs rootless Docker to write `.env` (`COMPOSE_FILE=compose.yaml:compose.kvm.yaml` + `KVM_GID=<gid>` for rootful, or `COMPOSE_FILE=compose.yaml:compose.kvm-rootless.yaml` + exact rootless udev instructions for rootless, or emulation note without `/dev/kvm`); prints next steps using only `scooter` commands.
     - `scooter build`: checks env files exist (if needed by Compose, per Fact 1), runs `docker compose build`.
     - `scooter build-image`: checks running services via `docker compose ps`; **refuses with exit 2 and hint `scooter stop runner`** if `runner` is running; otherwise runs `docker compose run --rm build-image`.
     - `scooter start [bridge|runner]`: validates service name(s) (only `bridge` and/or `runner`), validates relevant env file(s), runs `docker compose up -d [service...]`.
     - `scooter stop [bridge|runner]`: validates service name(s), runs `docker compose stop [service...]`.
     - `scooter restart [bridge|runner]`: validates service name(s) and relevant env file(s), runs `docker compose up -d --force-recreate [service...]` (verified by Fact 2 so edited env files and rebuilt images take effect and `SIGTERM` resets runner restart waits).
     - `scooter logs [-f|--follow] [--tail <N>] [--since <time>] [bridge|runner]`: validates flags (`--tail` positive integer or `all`; `--since` non-empty without control chars; no unknown flags) and service names, runs `docker compose logs …`.
   - **Status, diagnostics & channels:**
     - `scooter status`: queries `docker compose ps --all --format json` and prints a concise `Containers:` line (`bridge: running, runner: stopped`, etc.), then validates `bridge.env` and runs `docker compose run --rm --no-deps bridge status`. Takes no arguments.
     - `scooter doctor`: runs host checks (Docker + Compose available; `bridge.env` and `runner.env` present, valid syntax, no unknown/misplaced keys, mode `0600`), then runs `docker compose run --rm --no-deps runner doctor`; exits 1 if any host or container check fails. Takes no arguments.
     - `scooter pair [--phone <number>]`: validates `bridge.env`, validates flags (`--phone <val>` only), runs `docker compose run --rm --no-deps bridge pair …` with interactive stdio.
     - `scooter email-check`: validates `bridge.env`, runs `docker compose run --rm --no-deps bridge email-check`. Takes no arguments.
   - **Backups & restore:**
     - `scooter backup-init`: validates `bridge.env`, runs `docker compose run --rm --no-deps bridge backup-init`.
     - `scooter backup`: checks `bridge` is running (refuses with exit 2 and hint `scooter start bridge` if not), runs `docker compose kill -s SIGUSR1 bridge`, prints confirmation. Takes no arguments.
     - `scooter snapshots` / `scooter check`: validates `bridge.env`, runs `docker compose run --rm --no-deps bridge snapshots|check`.
     - `scooter restore [snapshot] [--force] [--to <host-dir>]`: validates `bridge.env` and flags.
       - Without `--to`: checks `bridge` and `runner` are both stopped (**refuses with exit 2 and hint `scooter stop`** if either is running), runs `docker compose run --rm --no-deps bridge restore [snapshot] [--force]`.
       - With `--to <host-dir>`: refuses `--force` with `--to` if unclear or checks `<host-dir>` is missing or an empty directory (refuses non-empty host directory with exit 2); runs a uniquely named one-off container (`scooter-restore-<pid>-<rand>`) with `-e RESTORE_TARGET=/tmp/restore bridge restore [snapshot]`, copies restored contents out via `docker cp` to `<host-dir>`, and **always** removes the container (`docker rm -f`) in a `finally` block (including on error or signal). Services may keep running.
   - **Backfills:**
     - `scooter backfill list [agent]` (default `lifelog`): validates agent name, runs `runner` one-off listing `/data/agents/<agent>/jobs/`.
     - `scooter backfill cancel <job-id> [agent]` (default `lifelog`): strictly validates `<job-id>` (`^\d{8}T\d{9}-\d{4,}$`) and agent name, removes `/data/agents/<agent>/jobs/<job-id>.json` as `scooter-runner` (refuses with exit 1/2 if not found).
     - `scooter backfill rollback <job-id> [agent]` (default `lifelog`): **refuses if `runner` is running** (hint `scooter stop runner`), strictly validates `<job-id>` and agent name, runs `git -C /data/agents/<agent> reset --hard before-backfill-<job-id>` as `scooter-runner`.
     - `scooter backfill clean <agent>`: **refuses if `runner` is running** (hint `scooter stop runner`), validates agent name, refuses any agent configured in `config/agents.yaml` (e.g. `lifelog`), refuses if `jobs/` for that agent is non-empty, and removes `/data/agents/<agent>` as `scooter-runner`.
     - `scooter backfill <agent> [flags]` / `scooter backfill --agent-file <file> [--from …]`: validates `runner.env`; for `--prompt <file>` and `--agent-file <file>`, passes `/config/...` paths through as-is, maps host paths inside `<scooterDir>/config/` to `/config/<rel>`, and for external host files validates readability (regular file, warns/errors if mode lacks `o+r` so uid 10002 can read it) and bind-mounts read-only (`-v <real>:/tmp/scooter-input-<n>:ro`); runs `docker compose run --rm --no-deps runner backfill …`.
   - **Data inspection:**
     - `scooter views export <host-dir> [--agent <name>]`: default agent `lifelog`; validates agent name and `<host-dir>` (refuses overwriting non-empty directory); creates a uniquely named one-off `runner` container (`--entrypoint true`), copies `/data/agents/<agent>/views` out via `docker cp` to `<host-dir>`, and **always** removes the container in `finally`. (Do NOT add `scooter views import`.)
     - `scooter history [--agent <name>] [git args…]`: default `log --stat`; allows only read-only git subcommands (`log`, `show`, `diff`, `status`, `cat-file`, `tag`, `rev-parse`, `shortlog`) so it never mutates or races with a running `runner`; runs `git -C /data/agents/<agent> …` in a one-off `runner` container.
     - `scooter netlog [YYYY-MM-DD]`: default today in UTC; strictly validates date (`isDate`), prints `/data/runner/log/<date>.jsonl` via a one-off `runner` container (clean message if no log exists for that day).
     - `scooter help` / `-h` / `--help`: grouped usage on stdout, exit 0; no command or unknown command prints error + usage on stderr, exit 2.

3. **Update container-side hints & messages:**
   - Update every user-facing fix/hint in `src/ops/doctor.mjs`, `src/runner/enqueue.mjs`, `src/runner/sandbox/image.mjs`, `src/runner/sandbox/accel.mjs`, `src/bridge/backup.mjs`, and `src/cli.mjs` so they name `scooter …` commands (`scooter build-image`, `scooter doctor`, `scooter backfill …`, `scooter build`, `scooter init`, `scooter stop`, `scooter restart runner`) instead of `docker compose …`.

4. **Tests (`test/host-cli.test.mjs`):**
   - Test every host CLI command, flag parser, error exit code, and refusal using a fake `docker` stub on `PATH` (recording exact args, cwd, and env, and simulating running/stopped containers, rootful/rootless `docker info`, `docker cp`, failures, and signals).
   - Test symlink invocation (`ln -s src/host/cli.mjs …/scooter` run from a completely different `cwd`) and `SCOOTER_DIR` override.
   - Test env-file validation (missing, symlink, mode `0644`, syntax error, unknown key, wrong-side key, never leaking secret values in stdout/stderr).
   - Test path/ID/date/service/git-subcommand validation against traversal and injection attempts.
   - Test cleanup of one-off containers on failure and on `SIGTERM`/`SIGINT` (run multi-process/signal tests 20 times alone).
   - Add real `docker compose` tests (skipped when `docker` is unavailable) verifying the Facts Checked First.

### Documents

- Rewrite `README.md` so every installation, KVM, daily use, backup/restore, backfill, log, view export, and upgrade step uses `scooter` CLI commands (no raw `docker` or `docker compose` commands, except noting the one-time host root udev rule for rootless KVM). Update Development test counts and "Check on the first real run".
- Update `docs/ARCHITECTURE.md` (The map with `src/host/`, The code's layers diagram & rules, The contracts, Glossary, To change X).
- Update `docs/architecture/install.md`, `docs/architecture/configuration.md` (document both the host `scooter` CLI and the in-container entrypoint `src/cli.mjs`, plus host env validation), `docs/architecture/backups.md`, `docs/architecture/backfill.md`, `docs/architecture/bridge.md`, `docs/architecture/sandbox.md`, and `AGENTS.md`.
- **Final verification by script:** run a link-checker script across `README.md`, `AGENTS.md`, `docs/ARCHITECTURE.md`, and `docs/architecture/*.md` (confirming zero broken file links or heading anchors), and a map-checker script confirming every file under `src/` appears exactly once in `docs/ARCHITECTURE.md`'s map and in its component document. Include both scripts and their output in the pull request description.

### What must never happen

1. **A secret leaks or crosses a service boundary.** Known ways: printing a value from `bridge.env` or `runner.env` in an env validation error; passing env-file values on a `docker` command line; handing `bridge.env` to a `runner` container or `runner.env` to a `bridge` container; inheriting secret variables from the caller's shell into `docker`. Look for every other way.
2. **Shell injection, option injection, or path traversal through host CLI arguments.** Known ways: calling `docker` through a shell; passing unvalidated `<job-id>` (e.g. `../../state.json`), `<agent>` (`../bridge`), `<date>` (`../../bridge/state.json`), or git subcommand (`reset`, `commit`, `config`, `-c core.pager=...`) into container commands; a `--phone` or snapshot ID starting with `-` interpreted as a Docker/restic flag. Look for every other way.
3. **A destructive or conflicting operation runs while a service is running, or touches live data unexpectedly.** Known ways: `scooter build-image` while `runner` runs; live `scooter restore` while `bridge` or `runner` runs; `scooter backfill rollback` while `runner` runs; `scooter backfill clean` targeting `lifelog` (or any agent in `agents.yaml`), or running while `runner` runs or a job exists; `scooter views export` or `scooter restore --to` overwriting an existing non-empty host folder; `scooter init` overwriting existing `bridge.env`/`runner.env` or following a symlink. Look for every other way.
4. **A stop, crash, or failure leaks containers or corrupts files.** Known ways: `scooter restore --to` or `scooter views export` interrupted by `SIGINT`/`SIGTERM` or failing mid-copy leaves a named container behind; `scooter init` writing `.env` or `bridge.env`/`runner.env` non-atomically. Look for every other way.
5. **The CLI breaks when conditions vary.** Vary and test: invoked from another working directory via symlink; `SCOOTER_DIR` pointing elsewhere; caller shell already exporting a stray `COMPOSE_FILE` or `COMPOSE_PROJECT_NAME`; stdin is a pipe vs a TTY; rootful vs rootless Docker; host `--prompt`/`--agent-file` inside `./config` vs outside `./config` vs already `/config/...`; `bridge` or `runner` container never created yet vs stopped vs running vs restarting.
6. **A user-facing error, fix, or README instruction still tells the owner to run raw `docker` / `docker compose` or a removed native command.**
7. **A link in docs leads nowhere, or a file in `src/` is missing from `docs/ARCHITECTURE.md`'s map.**

### The review checks

- Repeat all 7 outside-program checks against Docker 29.10.0 / Docker Compose v5.8.0.
- Try to break every "What must never happen" rule in one more way (e.g. symlinked `bridge.env`, crafted git flags like `scooter history -c ...`, crafted job ID / agent name / date, stray `COMPOSE_FILE`, `SIGINT` mid-`restore --to`).
- Run every command listed in `README.md` that can run without real WhatsApp/OpenRouter/bucket credentials (`scooter help`, `scooter init` in a scratch clone, `scooter --help`, invalid args, etc.).
- Run both verification scripts (broken links + `src/` map coverage).
- Run all three test suites (plain, VM image + KVM, root container) and run timing/signal tests 20 times alone.

---

## How the work runs

Every role follows [`docs/plans/roles.md`](../../roles.md). For this plan:

- **Models:** Gemini 4 Neon (`xhigh`) for all roles (orchestrator, implementer, reviewer, and fixer), each implementer, reviewer, and fixer running as a fresh subagent.
- **Maximum reviews per piece:** 2.
- **Orchestrator stop conditions** (stop and report to the owner, with the exact text/code at fault, what would settle it, and the choices):
  1. Any agent returns a question for the owner.
  2. A review finds that every point to fix before merging is documentation (in a document or in the PR description) and nothing in code or tests — send no fixer; present each point to the owner.
  3. A review of fixes (review 2) finds a new member of a kind of fault already found in review 1 — send no fixer; ask the owner whether to fix at the root or document the cases as costs.
  4. A PR is not approved after 2 reviews, or a merge fails.
- **Implementer:** cuts `views-and-docker-cli-<n>` from `origin/main` in `~/scooter` (or continues an existing branch/PR), checks outside-program facts first, implements, breaks each new rule to confirm a test fails, runs the applicable test runs (and 20x for timing/multi-process tests), pushes, and opens a PR against `main` with the description below.
- **Reviewer:** clones the pushed PR branch cleanly into `~/scooter-scratch/<name>` (changing nothing in `~/scooter`, removing the scratch clone afterwards), runs review 1 across the whole piece (or review 2 across only the fixes and PR description delta, per `roles.md`), posts one PR comment listing blocking fixes (with file, line, whether it is one of a kind, and how the fix will be checked) and minor notes separately, ending with `Verdict: approve` or `Verdict: changes requested`.
- **Fixer:** reads PR description and review comments, fixes blocking points at their root (going through the whole kind where flagged), breaks each new behavior to see its test fail, re-runs affected suites, pushes, updates the PR description, and comments listing changes.

### The pull request's description

- What the piece built and removed.
- Relevant owner decisions (with date 2026-12-06) and any open choice settled (what, why, where documented).
- For each "What must never happen" rule: ways found, how each is closed, and any not closed.
- Outside-program facts tried first (what was tried, exact versions, what happened).
- Every test removed or changed (with reason) and tests added.
- Verification results: each suite run with counts (tests, passed, failed, skipped) and 20x counts for timing/multi-process tests.
- Every document changed, search results for removed/changed items, and link/map script results (Piece 3).
- Every command the documents now give and whether it was run as written, plus anything that could not be verified.

## This machine

Verified on 2026-12-06:

- Linux host, user `agentw` (uid 1001, groups include `kvm`), checkout at `/home/agentw/scooter`. Agents work one at a time. Never use `sudo`, and install nothing outside the home folder.
- Scratch clones go in `~/scooter-scratch/<name>`, outside the repository, and are removed afterwards from outside them.
- Node `v26.13.1`, Git `2.43.0`, Docker `29.10.0` (rootless: `[name=seccomp,profile=builtin name=rootless name=cgroupns]`), Docker Compose `v5.8.0`, `gh 2.81.0` (signed in as `Janmajayamall`), Python `3.12.3`.
- `/dev/kvm` is accessible (`kvm` group), `qemu-system-x86_64`, `qemu-img`, and `debugfs` are installed. Neither `wacli` nor `restic` is installed, so their live tool tests skip.
- Prebuilt VM test image is at `~/scooter-test-image`. No piece changes `config/image/build.json`.
- **The three test runs** (never run two copies of the suite at once — `test/bridge.test.mjs` binds port 8787):
  - **Plain:** `npm test`
  - **With VM image and KVM:** `SCOOTER_TEST_IMAGE="$HOME/scooter-test-image" GONDOLIN_CPU=max,sgx=off sg kvm -c 'npm test'`
  - **As root, in a container:** `docker run --rm -e SCOOTER_ROOT_TESTS=1 -v "$PWD":/src -w /src node:24-trixie sh -c 'npm ci && npm test'` (run `npm ci` again afterwards on the host if `node_modules` changed, or run it in a scratch clone).
