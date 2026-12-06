# Scooter

Scooter keeps a log of your life from what you send it. You send receipts, run screenshots, food photos, tickets and short notes to a second WhatsApp number, the bot, or email them to a mailbox of Scooter's own. Scooter keeps every message for good. An AI agent turns them into spreadsheets, and asks you when it's unsure. Everything is backed up every night, encrypted.

This README is for installing and running it on Linux with Docker. `docs/ARCHITECTURE.md` maps the parts, with a document for each in `docs/architecture/`, and `AGENTS.md` says how to work on the code.

- [How it fits together](#how-it-fits-together)
- [What you need](#what-you-need)
- [Install with Docker](#install-with-docker)
- [KVM](#kvm)
- [The accounts and keys](#the-accounts-and-keys)
- [The env files](#the-env-files)
- [Daily use](#daily-use)
- [The agent's instructions](#the-agents-instructions)
- [Backups and restore](#backups-and-restore)
- [Backfills](#backfills)
- [When something goes wrong](#when-something-goes-wrong)
- [The security model](#the-security-model)
- [Reading the network log](#reading-the-network-log)
- [Known limits](#known-limits)
- [Upgrading](#upgrading)
- [Development](#development)
- [Check on the first real run](#check-on-the-first-real-run)

## How it fits together

```
you (WhatsApp, email) ──▶ bridge ──▶ datastore ──▶ runner ──▶ pi, in a VM ──▶ views, memory
         ▲                  │                        │
         └───── replies ────┘◀────── outbox ─────────┘
```

- **The bridge** runs as root. It runs [wacli](https://github.com/openclaw/wacli), a WhatsApp client linked to the bot's number, as the user `scooter-wacli`, and the email reader as `scooter-mail`. It writes every message from you to the **datastore**, a log that is only ever appended to. It sends the replies, and makes the backups.
- **The runner** runs as `scooter-runner`. It holds the OpenRouter key. When you have been quiet for 8 seconds it gives your new messages to the agent, [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), which runs in a fresh virtual machine for every batch, with no secrets and no network of its own. Everything pi sends goes through the runner's network policy, which allows OpenRouter's two chat endpoints and nothing else, and logs every request. pi writes the **views** (CSV files) and its **memory**; the runner checks what it wrote, commits it to git, and writes the replies to the outbox.

The two services share folders and never talk over the network. Nothing listens for connections from outside.

## What you need

- **A Linux machine**, amd64 or arm64, that stays on. Only amd64 has been tested. With KVM, pi's VMs boot in about 2 seconds; without it they run under emulation, about ten times slower (see [KVM](#kvm)). Each VM takes 2 GB of memory while it runs, and one runs at a time.
- **A second phone number for the bot**, registered in WhatsApp Business on a phone you open at least every two weeks, or WhatsApp logs the linked device out.
- **An OpenRouter account**, and a key of Scooter's own with a guardrail (see [below](#openrouter)).
- Optional: **a mailbox used only by Scooter**, at a provider that allows IMAP with an app password, such as Gmail, iCloud or Fastmail. Never your own mailbox.
- Optional, but you want it: **an S3-compatible bucket** for backups, at Cloudflare R2 or Backblaze B2.

## Install with Docker

One image, two services, `bridge` and `runner`, in `compose.yaml`, managed through the host `scooter` CLI (`src/host/cli.mjs`). The host needs Docker with Compose, git, and Node ≥ 22.19.

```sh
git clone <this repository> scooter && cd scooter
npm ci --omit=dev --ignore-scripts
ln -s "$PWD/src/host/cli.mjs" ~/.local/bin/scooter    # or `npm link --ignore-scripts`
scooter init                                          # creates bridge.env, runner.env (mode 0600), and .env for KVM
# fill in bridge.env and runner.env
scooter build
scooter build-image
scooter start
scooter doctor
scooter pair
```

- **Host CLI:** symlinking `src/host/cli.mjs` onto your `PATH` (such as `~/.local/bin/scooter`, or running `npm link --ignore-scripts`) lets you run `scooter` from any directory. Set `SCOOTER_DIR` to point it at another checkout. `scooter help` lists every command grouped by task.
- **`scooter init`** checks Docker and Compose, creates missing `bridge.env` and `runner.env` from their `.example` files (mode `0600`, never overwriting existing files), and detects `/dev/kvm` and rootful vs rootless Docker to write `.env`.
- **`scooter build-image`** builds the VM image into the data volume (about 15 seconds and 530 MB). Run it after installing and after each upgrade, with the runner stopped (`scooter build-image` refuses while `runner` is running, and tells you to run `scooter stop runner`). It runs in a container of its own, as root and privileged, because Gondolin's builder makes a chroot with `/proc` and `/dev` mounted in it: under rootful Docker that container has root access on the host.
- **Pairing** (`scooter pair`) shows a QR code to scan in WhatsApp Business → Linked devices; pass `--phone +919812345678` for a pairing code instead. `pair` does nothing while wacli is linked: to link it again, unlink it first on the phone.
- **The data** is one named volume, `scooter_data`, mounted at `/data` in every container. A new volume starts as a copy of the image's `/data`, whose folders have the right owners and modes, which keep each service out of the others' folders. Keep the named volume: a bind mount of a host folder in its place starts empty, and then its folders must first be made with their owners, as the `Dockerfile` makes them.
- **The config** is the repository's `./config`, mounted read-only at `/config` in the runner. Its files must be readable by other users of the host, as git leaves them under the usual umask.
- **Lifecycle & logs:** `scooter start [bridge|runner]`, `scooter stop [bridge|runner]`, `scooter restart [bridge|runner]` (recreates containers so edited env files and rebuilt images take effect), and `scooter logs [-f] [--tail <N>] [--since <time>] [bridge|runner]`.
- **Without KVM** pi's VMs run under emulation. To use KVM, see the next section.
- **Ubuntu 24.04 with rootless Docker** needs Docker's AppArmor profile for `rootlesskit`, which Docker's documentation on rootless mode gives, because Ubuntu restricts unprivileged user namespaces.

## KVM

pi's VMs run fast only if the runner can open `/dev/kvm`. `scooter init` detects `/dev/kvm` and rootful vs rootless Docker and writes `.env` beside `compose.yaml` automatically, and `scooter doctor` says which case applies and what to do. Without `/dev/kvm` on the host at all, turn on virtualization in the firmware, or nested virtualization if the machine is itself a VM, such as a cloud server.

What `scooter init` sets in `.env`:

- *Rootful Docker*, the usual install:
  ```sh
  COMPOSE_FILE=compose.yaml:compose.kvm.yaml
  KVM_GID=<the host's kvm group id>
  ```
  The runner gets `/dev/kvm` and the host's `kvm` group.
- *Rootless Docker*: the host's `kvm` group never reaches a rootless container, and Docker gives `scooter-runner` (container uid 10002) a uid of its own on the host, which needs access of its own. `scooter init` writes `COMPOSE_FILE=compose.yaml:compose.kvm-rootless.yaml` into `.env`, computes that host uid from `/etc/subuid`, and prints the one-time host root udev rule that grants access (and restores it each time Ubuntu's device rules reset ACLs):
  ```sh
  # As root on the host, with the <uid> printed by `scooter init`; setfacl and getfacl come with the acl package (apt install acl):
  echo 'SUBSYSTEM=="misc", KERNEL=="kvm", RUN+="/usr/bin/setfacl -m u:<uid>:rw $devnode"' > /etc/udev/rules.d/99-scooter-kvm.rules
  udevadm control --reload && udevadm trigger --action=change --name-match=kvm
  getfacl /dev/kvm     # lists user:<uid>:rw-
  ```
  On a desktop with a logged-in seat, Ubuntu's device rules reset the ACLs on `/dev/kvm` whenever any VM of the machine starts or stops, and the rule puts this one back: a VM of Scooter's that starts in that very moment could fail to start, which pauses runs for 30 minutes. `MODE="0666"` on `/dev/kvm` would avoid that, and give every user of the machine KVM, which Ubuntu chose not to; that choice is yours. A server has no seat session.

Then `scooter restart runner`, and `scooter doctor` reports KVM.

**Emulation**, where KVM isn't there, works everywhere: about 11 seconds more per run, and pi and its tools about ten times slower. With `AGENT_ACCEL=auto`, the default, the runner falls back to it and tells you once; `doctor` gives a warning, with the fix for your case.

## The accounts and keys

### The bot number

Register the bot's number in WhatsApp Business on a phone, link wacli to it with `scooter pair`, and open WhatsApp Business on that phone at least every two weeks. Put your own number in `OWNER_NUMBER` in `bridge.env`, in international format. Scooter takes messages from that number alone. WhatsApp sometimes delivers your messages from an ID such as `123456789012345@lid`: the bridge then logs that it dropped a message from it, with the hint to add it to `OWNER_JIDS`.

wacli is unofficial, so WhatsApp could ban the bot's number.

### The mailbox

Optional. Make a mailbox only Scooter uses, turn on IMAP and two-step verification, and make an app password. In `bridge.env`: `EMAIL_IMAP_HOST` (such as `imap.gmail.com`), `EMAIL_USER`, `EMAIL_PASSWORD` (the app password), and `EMAIL_OWNER_ADDRESSES`, your own addresses. Scooter keeps only mail from those addresses that passes DMARC, so your domain must publish a DMARC record (Gmail's and iCloud's do).

Then send an email to the mailbox from your own address, and run `scooter email-check`. It lists the newest 5 messages, with the server named in the topmost `Authentication-Results` header of each and whether it would be kept. Put that server's name in `EMAIL_AUTHSERV_ID`, such as `mx.google.com`: the bridge doesn't start with email on and without it.

Email only comes in. Replies about an email arrive on WhatsApp.

### OpenRouter

Make an OpenRouter key for Scooter alone, and give it a guardrail that:
- enforces zero data retention for every model group, and excludes Safety Retention ("ZDR only");
- allows only the configured model, `anthropic/claude-sonnet-5.5` by default;
- caps spending.

Keep the account's own prompt logging off. Put the key in `OPENROUTER_API_KEY` in `runner.env`. The runner also asks OpenRouter for zero data retention on every request (`OPENROUTER_ZDR=on`, the default), so a request can reach only endpoints that keep no prompts or responses; with the guardrail, even a request without it can't. `doctor` lists the model's endpoints that qualify. If none does, OpenRouter refuses every request, runs pause, and you get one notice with OpenRouter's reason.

### The backup bucket

Make a bucket at Cloudflare R2 or Backblaze B2, and a key for it. In `bridge.env`:

```sh
# R2:
RESTIC_REPOSITORY=s3:https://<account-id>.r2.cloudflarestorage.com/<bucket>/scooter
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
# Or B2:
# RESTIC_REPOSITORY=b2:<bucket>:scooter
# B2_ACCOUNT_ID=...
# B2_ACCOUNT_KEY=...
# Required for backups:
RESTIC_PASSWORD='a long random password'
```

Keep `RESTIC_PASSWORD` in a password manager too: the env files aren't backed up, and without the password no backup can be read. Then, once: `scooter backup-init`.

## The env files

Compose passes each service its own file, so neither sees the other's secrets: `bridge.env` for the bridge, `runner.env` for the runner, both beside `compose.yaml` (mode 0600). `bridge.env.example` and `runner.env.example` explain every variable.

- One `KEY=value` a line, no space before the `=`, comments on lines of their own.
- A value with `$`, `\`, `#` or a double quote in it goes in single quotes, the first right after the `=`: `RESTIC_PASSWORD='pa$$word'`. Nothing is expanded. A value can't hold a single quote.
- A variable left out takes its default. One already in the service's environment wins over the file.
- The host `scooter` CLI validates `bridge.env` and `runner.env` on the host before invoking Docker: regular file (not a symlink), mode `0600` (no group or other access), valid `KEY=value` syntax, and no unknown or wrong-side variable names (for example, `OPENROUTER_API_KEY` in `bridge.env`), without ever printing any value.

The ones you set: `OWNER_NUMBER` (bridge) and `OPENROUTER_API_KEY` (runner), always; the mailbox and the bucket, if you use them; `SCOOTER_TZ`, your time zone, the same in both (default `Asia/Kolkata`); and `HOME_CURRENCY` (default `INR`). The others have defaults you can leave: `AGENT_INTERNET=off`, `AGENT_ACCEL=auto`, `BACKUP_TIME=03:30`, `BATCH_SECONDS=8`, `SESSION_ROLLOVER_HOUR=4`, the backups' retention. Run `scooter restart` (or `scooter restart bridge` / `scooter restart runner`) after changing either file so the service is recreated with the new environment.

## Daily use

Send the bot what you want kept: a receipt photo, a screenshot of a run, a note such as "an hour with Sam, planning the Goa trip", a ticket, a voice note's announcement. Forward bookings and files to the mailbox. Scooter is quiet by default: it reacts ✅ to each message it has handled, and writes only when it has a question or you asked something. With `reply_mode: confirm` in `agents.yaml` it writes one short line per batch instead. A message that fits none of the views, such as a note about the day, or that holds nothing to keep, such as "thanks", is kept in the datastore as every message is, and filed in no view; in quiet mode it gets its ✅ all the same. A view for such notes is a skill you add ([The agent's instructions](#the-agents-instructions)). You can reply to its questions; edit or delete a message, and it changes or removes what it filed from it. Standing instructions ("start tracking coffee") go into its memory, `memory/preferences.md`, and apply from then on. The agent keeps one conversation a day, which ends at `SESSION_ROLLOVER_HOUR`, 04:00 by default.

Everything you send is a message to file: Scooter takes no commands on WhatsApp. **How it is doing** is on the machine:

```sh
scooter status
```

It prints a `Containers:` line showing whether `bridge` and `runner` are running, stopped, restarting, or not created; then the bridge's last status, the channels, the newest message, when the runner started and whether it waits after stopping on an error, the agent's last run, whether runs are paused and why, the messages pending, retrying and failed, each backfill and how far it has got, the VMs' accelerator, the image's age, zero data retention, internet access, the network log's last 24 hours, and the backups. It changes nothing and works with either service stopped. Nothing tells you on WhatsApp when a service is down; check `scooter status` and `scooter logs` ([When something goes wrong](#when-something-goes-wrong)).

**The views** are in the agent's folder, `agents/lifelog/` in the data folder: `views/expenses.csv`, `runs.csv`, `meals.csv`, `flights.csv`, `stays.csv` and `people.csv`. The folder is a git repository, with a commit for each batch. To export the views to a new or empty host folder, or inspect history with read-only git commands:

```sh
scooter views export ./scooter-views
scooter history                      # default: git log --stat
scooter history show HEAD            # any read-only git subcommand (log, show, diff, status, cat-file, tag, rev-parse, shortlog)
```

A guess is marked ❓ at the start of a row's `note`, and the open questions are in `memory/needs-review.md`.

**When a run fails** you get one notice ("⚠️ I couldn't process your last messages (…). I'll try again."), and nothing more until a run gets through. A message the agent couldn't handle after 4 attempts gets a notice too; send it again, or edit it, to bring it back. If OpenRouter refuses the key, has no credit, or has no endpoint that meets zero data retention, runs pause, and the notice says so: fix it, and the next try, every 30 minutes, or restarting the runner, goes on. Nothing is lost meanwhile: messages wait, and are handled once runs go again.

## The agent's instructions

They are your files, in `./config` (mounted read-only at `/config` in the runner): `agents.yaml`, the prompt `prompts/lifelog.md`, and a folder for each skill under `skills/`, each with a `SKILL.md`. The agent can't change them. The prompt tells the agent to read its memory and the runner's own skill, `scooter`, before anything else: the runner shows it neither, and the skill says how it marks each message and sends you one. Restart the runner after a change; it checks the files at its start, and refuses to start, naming the field, when something is wrong.

- **What the agent is told for each run** is the `prompt` of the entry under `run` that starts it, in `agents.yaml`. The runner fills in its variables, and adds nothing: a run for new messages is given their numbers, and the agent reads each with `show`. A message you deleted before the agent was given it isn't given: only its deletion is, and `show` prints the message with it, text and all, so deleting a message doesn't keep its words from the agent.

  | Variable | Holds |
  |---|---|
  | `$now$` | The run's time, in `SCOOTER_TZ`, such as `Monday 9 November 2026, 21:20`; in a backfill's batch, the time of its newest message |
  | `$user.timezone$`, `$user.currency$` | `SCOOTER_TZ` and `HOME_CURRENCY` |
  | `$reply_mode$`, `$internet$` | `quiet` or `confirm`; `on` or `off` |
  | `$agent.dir$`, `$datastore.dir$` | The agent's folder and the datastore, as the agent's VM has them |
  | `$seq.unread$` | The numbers of the new lines, your messages, edits and deletions, such as `1051 1054 1060`, or `none` |
  | `$seq.retry$` | The numbers of those given before and not finished, each with its attempt, such as `1047 (attempt 2 of 4)`, or `none` |
  | `$run.writes$` | What the run may change, as the agent's VM has it |

  Any other `$`, as in "$5", is your own text. A variable the runner doesn't know, such as `$nwo$`, a prompt that starts with `@`, which pi would take as a file, and one that could be too long once filled in, stop the runner's start, naming the field. The default prompt for new messages gives every variable, and `prompts/lifelog.md` and the runner's skill go by what it gives, such as the time, the home currency, the reply mode and the numbers: keep its lines, or change it and `prompts/lifelog.md` together.
- **The default `agents.yaml`** sends an evening check-in at 21:30 (`- at: "21:30"`), with its own prompt. Remove that entry for a quieter bot. Each entry with `at` has a `tag` of its own, lowercase letters, digits and hyphens, `check-in` for this one, which the logs and the notice of a failed run name it by: "⚠️ I couldn't run the scheduled task check-in (…)".
- **What the agent sees, changes and sends** is in `agents.yaml` too, as paths of the data folder, a folder ending in `/`: `reads`, by default the datastore and the agent's own folder; `writes`, by default `agents/lifelog/views/` and `agents/lifelog/memory/`, which is what the agent's git repository keeps; and `sends`, the channels its messages may go out on, by default `[whatsapp]`. The trigger `on: new-messages` names the `channels` whose messages it works on, by default `[whatsapp, email]`. The agent's VM can't change anything `writes` doesn't name. Nothing limits what they may name but what a file system can't take, a name longer than 255 bytes or a path longer than 4,095 bytes, the data folder's included, and, in `writes`, the runner's own files, in the agent's folder and in `agents/.discarded/` beside it, where a clean-up sets aside what it throws away: a path of the datastore, the outbox or the runner's folder in `writes` is yours to choose, with what it gives the agent. A path of `writes` outside the agent's folder isn't in git, a failed run's changes there aren't undone, and it is in a backup only when it lies in a folder a backup holds ([Backups and restore](#backups-and-restore)).
- **To add a skill**, for a new view:
  1. Make a folder `skills/<name>/` with a `SKILL.md` whose frontmatter gives the folder's name as `name` and a `description` that says when to use it, then the instructions:
     ```markdown
     ---
     name: books
     description: Books read or started. Use when the owner mentions a book, a chapter or reading.
     ---
     Keep views/books.csv with the header date,title,author,status,note,source …
     ```
     The name is lowercase letters, digits and single hyphens, and not `scooter`, which is the runner's own skill's. Without a matching name and a description the runner refuses to start.
  2. Add `skills/<name>` to the agent's `skills` in `agents.yaml`.
  3. Add a line for its view to the list in `prompts/lifelog.md`: `- books.csv: books read or started (skill: books)`.
  4. To file the messages from before the skill was added, run a backfill for it (see [A new skill's view](#a-new-skills-view)).
- **Upgrades:** the runner's own skill, `scooter`, which says how Scooter works with the agent, ships with the runner, and so do `show`, `send` and `mark`, the commands the agent reads a message with, sends you a message with and says what it did with each message with, and the time zone rules the agent's VM converts times with; they change with an upgrade. `./config` is the repository's own files: the `git pull` of an upgrade changes them, or meets your edits as a conflict to merge.

## Backups and restore

**Backups** run every night at `BACKUP_TIME`, in `SCOOTER_TZ`, encrypted by restic before they leave the machine. A backup holds the datastore, the agent's folder, wacli's session, the bridge's folder, the mail reader's folder, the network log and the runner's outbox; not the env files, and not the VM image, which `build-image` makes again. The bridge's folder holds its state, its own notices waiting to go out (`bridge/outbox/`), and its record of the runner's entries it is sending (`bridge/sending/`); not its status (`bridge/status/`), which says how the bridge is doing. While restic reads, a backup stops WhatsApp, email and the replies, and waits for a run of the agent to finish first; what arrives meanwhile is collected when the channels start again. The first backup, of everything, can take hours, up to 6 hours a step (`RESTIC_TIMEOUT`); what it uploaded is used again by the next. `restic check` runs on Sundays.

A failed backup sends you a notice, which says when the next one is; `scooter status` shows the last one and the next. To back up now:

```sh
scooter backup
```

`scooter snapshots` lists the backups, `scooter check` checks the repository.

**A restore** puts a backup back into the data folder. On a new machine, clone the repository, install the host CLI, run `scooter init`, fill in your env files, and run `scooter build` first, then:

```sh
scooter stop
scooter snapshots
scooter restore [snapshot] [--force]
scooter build-image                  # on a new machine
scooter start
```

`scooter restore` refuses while either service runs (telling you to run `scooter stop`), and refuses a data folder that isn't empty unless given `--force`. With `--force`, each folder the backup holds becomes the backup's: restic deletes what the backup doesn't hold inside those folders, and nothing outside them. A backfill under way when the backup was taken goes on, after the restore, from where the backup has it (see [Backfills](#backfills)).

To look at a backup without touching the live data, restore it into a new or empty host folder with `--to`; the services can keep running:

```sh
scooter restore [snapshot] --to ./look
```

## Backfills

A backfill runs the agent over your history again, as it usually runs, and sends you nothing while it works. It is a job: `scooter backfill` checks what you ask against `agents.yaml` and the datastore, writes the job's file into the agent's folder, `agents/<agent>/jobs/<ID>.json`, and exits. The running runner takes it at its next look, with no restart; a stopped runner takes it when it starts. Jobs run one at a time, in the order you wrote them, and a job goes on after a restart from where it got, before any that hasn't started. It spends on OpenRouter for every message it goes over.

```sh
scooter backfill lifelog …
```

It runs as the runner's user, `scooter-runner`, inside the runner container.

- **Where it starts and stops:** at your first message, or `--from 2026-11-09`, the UTC date a message was stored, or `--from 812`, a message's number; and at the last message the agent had handled when the job started. Live runs handle what comes after.
- **Live messages go first:** without `--hold-live`, the job works only while nothing live is waiting, so a new message is answered as usual, at most one batch later. If a batch of the job fails because OpenRouter refuses the key or is down, runs pause, live ones too, as after a live run's failure, without a notice: the job uses the agent's own model, so your messages would fail the same way, and their first failure tells you. A job of an agent of its own, given in a file, waits on its own instead, and your messages go on (see [Trying a prompt with an agent of its own](#trying-a-prompt-with-an-agent-of-its-own)).
- **Before it changes anything** it tags the agent's last commit `before-backfill-<ID>`. The tag keeps what you asked and the prompt the job used: `scooter history cat-file tag before-backfill-<ID>`. Each of its batches commits as `lifelog: backfill <ID> #812-#831`.
- **When it has finished** you get one message: "Backfill 20261123T101500123-0001 of lifelog finished: it was given 143 lines, and gave up on #1031 and #1207." `scooter status` shows each job until then, and how far it has got.

### A new skill's view

After adding a skill (see [The agent's instructions](#the-agents-instructions)), file the messages from before it for that skill alone, without touching the other views. Put a prompt for the job in the config folder, such as `config/prompts/books-backfill.md` (or any readable host file — `scooter backfill` maps paths inside `./config`, bind-mounts external host files read-only, and also accepts `/config/...` paths):

```text
Now: $now$ ($user.timezone$). Home currency: $user.currency$. Reply mode: $reply_mode$. Internet: $internet$.
Your folder: $agent.dir$
The datastore: $datastore.dir$
This run may change: $run.writes$
This is a backfill for the books skill: you go over old messages again, for the books view alone. File only what belongs in what this run may change. A message that holds nothing for it is done: mark it done, and change nothing.
Given before: $seq.retry$
New: $seq.unread$
```

Then:

```sh
scooter backfill lifelog --skills books --writes agents/lifelog/views/books.csv --prompt ./config/prompts/books-backfill.md
```

The job's runs get the `books` skill alone, can change only `views/books.csv`, and are given this prompt in place of the one for new messages. `prompts/lifelog.md`, the agent's own, is the same as for new messages, so the history is filed by today's rules, and since such a run may change a view but not `memory/`, it files its guesses with ❓ and asks nothing. The command reads the prompt when you run it, checks it as it checks a prompt in `agents.yaml`, and keeps it with the job. Without `--prompt`, the runs get the prompt for new messages.

### Everything again, from empty

After changing the instructions in a way the old views should follow, file your whole history again, in its order, as it was then: rules you sent as messages are learned again where you sent them.

```sh
scooter backfill lifelog --empty --hold-live
```

`--empty` empties what the agent's `writes` names in its folder, `views/` and `memory/` by default, and commits that before the first batch. `--hold-live` keeps new messages and the evening check-in waiting until the job has finished. Messages are stored, and handled after it, also across a restart. A check-in that came due meanwhile runs after it, unless the runner restarted during the job: a start drops one already past. It also has the job take your messages strictly in order: one it couldn't handle is tried again before the ones after it. To keep the memory as it is now, and file everything again by today's rules, add `--writes agents/lifelog/views/`.

### Trying a prompt with an agent of its own

To see what a changed prompt or skill would file, without touching lifelog's views, give an agent of its own in a file: an entry in the format of `agents.yaml`, under a name of its own, that writes only in its own folder and sends nothing. Copy `config/prompts/lifelog.md` to `config/prompts/lifelog-try.md`, change it, and put this in `config/lifelog-try.yaml` (or another readable host file):

```yaml
agents:
  lifelog-try:
    model: anthropic/claude-sonnet-5.5
    thinking: low
    prompt: prompts/lifelog-try.md        # paths are relative to the config folder, as in agents.yaml
    skills: [skills/expenses, skills/runs, skills/meals, skills/flights, skills/stays, skills/people]
    reads: [datastore/, agents/lifelog-try/]
    writes: [agents/lifelog-try/views/, agents/lifelog-try/memory/]
    sends: []
    session: daily
    reply_mode: quiet
    ack_reaction: "✅"
    timeout_minutes: 10
    run:
      - on: new-messages
        channels: [whatsapp, email]
        prompt: |
          Now: $now$ ($user.timezone$). Home currency: $user.currency$. Reply mode: $reply_mode$. Internet: $internet$.
          Your folder: $agent.dir$
          The datastore: $datastore.dir$
          This run may change: $run.writes$
          Given before: $seq.retry$
          New: $seq.unread$
```

Then:

```sh
scooter backfill --agent-file ./config/lifelog-try.yaml --from 2026-11-01
```

Export both agents' views to compare them:

```sh
scooter views export ./views-live --agent lifelog
scooter views export ./views-try --agent lifelog-try
diff -r ./views-live ./views-try
```

`--agent-file` takes `--from` and no other flag: the file gives its skills, writes and prompts.

Its folder stays when the job is over, in the backups too, and a later job under the same name goes on in it, with the views and the memory the earlier one left. To try again from empty, give the agent another name, or remove its folder with the runner stopped and no jobs remaining (`scooter backfill clean` refuses any agent listed in `config/agents.yaml`):

```sh
scooter stop runner
scooter backfill clean lifelog-try
scooter start runner
```

In a new folder its memory starts empty, and learns again the rules you sent as messages as it goes over them.

If its model fails, because OpenRouter refuses it, as a key whose guardrail allows only lifelog's model does, or is down, the job waits on its own, and tries again as runs do after such a failure: every 30 minutes for a refusal, and a restart of the runner doesn't bring the next try forward. You get one notice when it starts to wait, `scooter status` shows the wait and why, and your messages are handled as usual meanwhile; a job you queued after it waits for it. Fix the cause, or cancel it (see [Cancelling a job](#cancelling-a-job)).

### Cancelling a job

List and cancel jobs:

```sh
scooter backfill list                     # defaults to lifelog; pass an agent name for another
scooter backfill cancel 20261123T101500123-0001
```

The runner drops a cancelled job at its next look. What the job filed so far stays, committed. To go back to before it, with the runner stopped:

```sh
scooter stop runner
scooter backfill rollback 20261123T101500123-0001
scooter start runner
```

The runner's own record of your messages isn't changed by either. The rollback also takes away what the agent filed from messages that arrived since the job started, and those aren't filed again: send them again, or run a backfill `--from` the first of them.

## When something goes wrong

**`scooter doctor`** checks Docker, the host env files, and what the runner needs, and changes nothing: Docker and Compose availability, `bridge.env` and `runner.env` (syntax, permissions, known keys), `agents.yaml`, the zone rules that ship with the runner, the accelerator, QEMU, the VM image, that a VM boots from it and how long it took, the folders' owners and modes, that OpenRouter answers, and the model's endpoints that keep no data. It gives each problem with its fix, and exits with 1 when something must be fixed.

```sh
scooter doctor
```

- *`warn accelerator: emulation, since KVM can't be used`*: the runner runs, slowly. The fix says how to enable KVM in your case: `scooter init` for rootful Docker, `scooter init` plus its one-time rootless udev rule under rootless Docker, or virtualization in the firmware or nested virtualization when there is no `/dev/kvm`. See [KVM](#kvm).
- *`fail VM boot`*: KVM can open and still not boot a VM, as on a machine that is itself a VM without nested virtualization: enable it, or set `AGENT_ACCEL=emulation` in `runner.env` and run `scooter restart runner`. Otherwise build the image again (`scooter stop runner && scooter build-image && scooter start runner`).
- *`fail VM image`*: missing, or built for another pi version than `config/image/build.json` pins: run `scooter stop runner && scooter build-image && scooter start runner`.

**The runner's restarts.** The runner stops when something outside pi goes wrong, such as a damaged datastore or a full disk, and Docker starts it again (`restart: unless-stopped`). Because Docker restarts a container that ran longer than 10 seconds at once, the runner keeps its own waits so a fault that stays can't run the agent and spend on OpenRouter every few seconds: 1 minute after the first stop in a row, about 5½ after the second, then 30 minutes after each.

- The first wait sends you a notice ("⚠️ I stopped on an error (ENOSPC), so I wait until …"), and `scooter status` says until when and why. `scooter restart runner` ends the wait.
- A start that stops before it gets that far, such as on a mistake in `agents.yaml`, a missing VM image or a damaged datastore, runs nothing of pi's, keeps no wait and sends no notice. Docker starts it again by its own restart policy, whose waits are a minute at most, and `scooter status` shows `runner: restarting`.

The logs say what went wrong: `scooter logs runner` (or `scooter logs -f --tail 100 runner`). They hold IDs, kinds, sizes and timings, never the text of your messages.

**A backfill that stays "waiting to start"** in `scooter status`, while nothing else runs, may have been refused: the runner checks a job against the config as it is when it takes it, and logs `runner.job_refused` with the reason, such as a skill or a prompt that has left the config folder since, or an agent without a trigger for new messages. `scooter status` reads no config, so it can't say so. Put the config right and run `scooter restart runner`, and the job is taken at its next look; or cancel it (`scooter backfill cancel <job-id>`).

**The bridge** restarts wacli and the email reader after 5 seconds, doubling up to 5 minutes. While wacli isn't linked the bridge logs that you should run `pair`, and replies wait.

## The security model

What each part can reach, and what protects what ([The boundaries](docs/ARCHITECTURE.md#the-boundaries), [the sandbox](docs/architecture/sandbox.md) and [the network policy](docs/architecture/network-policy.md)):

- **Strangers** can't reach the agent: the bridge keeps WhatsApp messages only from your number and IDs, never from groups, and email only from your addresses when it passes DMARC. Replies have no recipient field: they always go to you.
- **The agent is sandboxed.** pi runs in a fresh VM for every batch, with no secrets: it sees a placeholder where the OpenRouter key would be, which the runner swaps for the key on the way out, and only on requests to OpenRouter. It sees what `reads` names, by default the datastore and its own folder, read-only, and can write only what `writes` names, by default its views and its memory, its copy of the current session, and the messages it asks to send and its marks, which the runner acts on only once the run has passed; it never sees its own other sessions. A folder of another agent that `reads` names is seen whole, that agent's sessions among it. Nothing it does inside the VM survives it. A run may write at most 1 GB and make at most 100,000 files, or it is stopped, so it can't fill the disk.
- **The network policy** lets pi's VM reach only OpenRouter's two chat endpoints, with the configured model. It refuses anything that would make OpenRouter fetch from the web for the agent: its web plugin and server tools, `:online` models, and images given by URL. DNS is answered inside the runner, and private addresses, UDP and raw TCP are refused. Every request is logged (see below). A request whose log line can't be written doesn't go out.
- **Internet access**, `AGENT_INTERNET=on` in `runner.env`, also lets pi reach public HTTPS websites, which the agent may use to look something up for a filing. A misled agent could then send your data to any public website, and even an ordinary lookup tells a website what was looked up. The log shows when, which host and path, and how much, never what. It is off by default.
- **Third-party code that faces the outside**, wacli and the email reader, runs as its own user, with only its own settings and folder. Neither can read the key, the datastore, the agent's folder, the exchange or the bridge's state.
- **The record:** the datastore is only ever appended to, and only the bridge writes it. What the agent changes is in git, where you can see and revert it. Backups are encrypted before they leave the machine.
- **Accepted risks:** OpenRouter and the model's provider see your messages while they process them, and keep nothing afterwards with zero data retention, except what OpenRouter's screening for child sexual abuse material flags. A malicious document can still mislead the agent into misfiling something, or telling you something wrong; git history shows what changed. A flaw in QEMU could let pi out of its VM and into the runner, which holds the OpenRouter key but none of the bridge's secrets. The bridge runs as root inside its container, and `build-image` runs in a privileged container of its own, which under rootful Docker has root access on the host.

## Reading the network log

Every request pi's VM makes is a line in `runner/log/<UTC date>.jsonl` in the data folder, written by the runner:

```sh
scooter netlog 2026-11-18            # defaults to today (UTC) when omitted
```

```jsonl
{"id":"20261109T155012041-0001","at":"2026-11-09T15:50:12Z","event":"request","host":"openrouter.ai","method":"POST","path":"/api/v1/messages"}
{"id":"20261109T155012041-0001","at":"2026-11-09T15:50:13Z","event":"response","status":200,"ms":812}
{"id":"20261109T155012041-0001","at":"2026-11-09T15:50:19Z","event":"end","sent":48211,"received":5340,"ms":7012}
{"at":"2026-11-09T15:51:02Z","event":"refused","host":"example.com","method":"GET","path":"/","reason":"host not allowed"}
```

| `event` | Means |
|---|---|
| `request` | A request the policy let out, written before it goes: when, which host, method and path, without its query string |
| `response` | Its status, when it arrived, and how long it took |
| `end` | The response is over: the bytes each way, headers included, and a `reason` when it was cut short |
| `error` | It got no answer: the host couldn't be reached, the connection broke, or the run ended first |
| `refused` | A request the policy refused, and why |
| `unlogged` | Refusals past the first 100 of a run, counted in one line |

Lines of one request share its `id`. No line holds a header, a body or a query string. `scooter status` counts the last 24 hours. With `jq`, the hosts of a day: `jq -r 'select(.event=="request") | .host' <file> | sort | uniq -c`. With internet access off, every `request` line names `openrouter.ai`.

## Known limits

- **A request the agent sends itself can decide why a run failed.** The policy lets out any request shaped like pi's that carries the key's placeholder, whoever sends it, and the VM's environment holds the placeholder. So a message that misleads the agent into sending one, with `curl`, can make a failed run look like an OpenRouter outage or setup error: its batch is then tried every 30 minutes, without using its attempts, for as long as that message, or its deletion, is in it, and `scooter status` shows runs paused or retried. Deleting the message on WhatsApp tells the agent that it was deleted, and the agent is still shown its text with the deletion, so deleting it is no way out; an email can't be deleted at all ([Failures](docs/architecture/run.md#failures)).
- **A WhatsApp message that reaches wacli long after messages sent later**, more than 2 minutes, and whose webhook to the bridge was also lost, may never be stored. Catch-up lists wacli's store by the messages' own times, from where it had got to, less 2 minutes; your messages normally reach wacli in their order. It stays in WhatsApp and in wacli's own store ([Catch-up](docs/architecture/whatsapp.md#catch-up)).
- **The image on arm64**, Docker Desktop, OrbStack, Colima and macOS have never been run.
- **The bridge container runs as root**, so that it can start wacli and the email reader as their own users and read every folder for backups: a flaw in it would expose the bridge container and its mounted `/data` volume.

## Upgrading

```sh
git pull                                   # changes ./config, or meets your edits there as a conflict to merge
npm ci --omit=dev --ignore-scripts
scooter build
scooter stop runner && scooter build-image
scooter restart
```

- **`scooter build-image` after each upgrade**, with the runner stopped: the image holds pi at its pinned version and Gondolin's own programs for the VM, and an upgrade can change either.

## Development

The code and its tests run directly as an ordinary user: Node ≥ 22.19, git and `npm ci`. Switching users and setting owners is then skipped, with one warning. The runner commits with git, and its tests fail without it, rather than skip. The tests of `show` give Node the zone rules that ship with the runner through `ICU_TIMEZONE_FILES_DIR`, which Node's own builds take (`test/tools/icu-tz.test.mjs`). `DATA_DIR` and `CONFIG_DIR` point the services at folders of your own. How the code and its tests are written, and what "done" means, is in [AGENTS.md](AGENTS.md).

**The suite** runs in three configurations. With wacli and restic installed, restic in the container too, every test runs in at least one of them, so only the three together check a change whole. A test that can't run where it is skips itself, and says why. Run one copy at a time: the test that runs `scooter bridge` as a process takes port 8787, and skips itself when the port is taken. The counts below were taken on 2026-12-06, on a machine with KVM, rootless Docker, and neither wacli nor restic installed.

- **Plain**, as an ordinary user:
  ```sh
  npm ci && npm test
  ```
  It needs nothing more, but the tests of real programs need them on the `PATH`: wacli, restic, `mke2fs`, and Docker. It skips the tests that need the VM image, root, or root with `SCOOTER_ROOT_TESTS=1`, and those of a program that isn't installed. Counted: 952 tests, 891 passed, 61 skipped: 43 for the image, 8 for root, 3 for root with `SCOOTER_ROOT_TESTS=1`, 4 for wacli and 3 for restic.
- **With the VM image and KVM**, for the tests that boot VMs and run pi in them. They need QEMU, with `qemu-img`, `debugfs`, and an image built from `config/image/build.json`, which the first command builds with Docker or Podman, from the network. `sg kvm` gives the run the `kvm` group, so the VMs use KVM:
  ```sh
  node test/support/build-test-image.mjs ~/scooter-test-image
  SCOOTER_TEST_IMAGE=~/scooter-test-image sg kvm -c 'npm test'
  ```
  It skips what the plain run skips but the image. Counted, with `GONDOLIN_CPU` as below: 954 tests, 936 passed, 18 skipped, the 8, 3, 4 and 3 above, in about 4 minutes. Without `sg kvm` the VMs run under emulation, many times slower.

  Where QEMU aborts as it starts a VM under KVM, with `PC_MACHINE: Object … is not an instance of type generic-pc-machine`, also set `GONDOLIN_CPU=max,sgx=off`:
  ```sh
  SCOOTER_TEST_IMAGE=~/scooter-test-image GONDOLIN_CPU=max,sgx=off sg kvm -c 'npm test'
  ```
  Ubuntu 24.04's QEMU 8.2.2 aborts so on a processor with SGX, such as an Intel i7-8665U, when it starts a `microvm` machine with `-cpu host` under KVM. That is what Gondolin 0.14.0 starts by default, and what the tests in `test/tools/vm.test.mjs` and `test/tools/pi.test.mjs` get: without the variable, all 23 of them fail. Gondolin takes QEMU's `-cpu` from `GONDOLIN_CPU`, and `max,sgx=off` starts under KVM and under emulation alike, where `host,sgx=off` fails the test that forces emulation. Scooter's own sandbox uses the `q35` machine ([The machine](docs/architecture/sandbox.md#the-machine)), and its tests passed with KVM without the variable.
- **As root, in a container**, for what only root does: giving files away and running programs as other users, and, with `SCOOTER_ROOT_TESTS=1`, creating temporary users in tests. It needs Docker:
  ```sh
  docker run --rm -e SCOOTER_ROOT_TESTS=1 -v "$PWD":/src -w /src node:24-trixie sh -c 'npm ci && npm test'
  ```
  It skips the tests that need the image, those of what a user can't read or write, which root can anyway, and those of programs the container doesn't have. Counted, under rootless Docker: 952 tests, 873 passed, 79 skipped: 43 for the image, 20 for what root can do anyway, 4 for wacli, 4 for `mke2fs`, 4 for restic, 2 for Scooter's users, which `scooter bridge` run as a process needs as root, and 2 for Docker.

**The zone rules** the agent's VM converts times with ship in `src/runner/vm/icu-tz/`, for one release of the tz database, which `release.txt` names. To update them to a newer one, replace the four files and `release.txt` as [Updating them](docs/architecture/agent.md#updating-them) says, and run the suite.

**The live checks** in `test/live/` are run by hand. `openrouter.mjs`, with the network, runs pi in a VM, through the runner and its policy, against the real OpenRouter with a dummy key, which must answer 401, while `https://example.com` is refused. `data-mounts.mjs`, in the runner's container, checks what a run sees and may change with the data under `/data`. Each file says how to run it. A test run in the runner's container that kills a QEMU needs tini as the container's first process, the image's entry point: `--entrypoint tini`, with `node …` as the command.

## Check on the first real run

Some things can only be checked with your phone, your accounts and your keys. Set up the bot's number with `scooter pair`, Scooter's own OpenRouter key with its guardrail, the mailbox with `scooter email-check`, and the bucket with `scooter backup-init`. Then check, and tell the code where reality differs:

- [ ] A receipt photo ends up in `expenses.csv`: the model reads photos through pi's `read` tool.
- [ ] A note that fits no view, such as "a slow Sunday at home", gets its ✅, and no view changes: the prompt has the agent file nothing for it.
- [ ] A real batch runs end to end in the sandbox, with your key.
- [ ] The agent reads its memory files and the `scooter` skill first, marks each message it was given with `mark`, and says what it says with `send`, as its instructions ask: nothing it prints decides anything, so a message it doesn't mark is given to it again, and is given up on after 4 attempts.
- [ ] Given only the numbers of its messages, the agent reads each with `show`, files what it holds, and, for an edit or a deletion you send, changes or removes the row it filed from the message: edit a filed expense's amount, and delete another, and look at `expenses.csv`. It takes the numbers lowest first, whichever of `Given before:` and `New:` gives them, so a message waiting to be tried again is filed before your edit of it changes it. A backfill's batch, which may change a view and not `memory/`, files its guesses with ❓ and asks nothing; given the prompt of [A new skill's view](#a-new-skills-view), it files only for that view, and marks done a message that holds nothing for it, changing nothing.
- [ ] OpenRouter's messages route accepts the `provider` fields Scooter adds for zero data retention; ZDR-only routing works for the model, and how much latency it adds.
- [ ] wacli: that its webhooks reach the bridge, signed, and a photo downloads while sync runs; how an edit and a deletion of yours arrive, `FromMe` and `Chat` included ([wacli's formats](docs/architecture/whatsapp.md#waclis-formats)); `send react --sender` in a one-to-one chat; that you are recognized when your messages come from an `@lid` ID; that a text with a link, sent with `--no-preview`, arrives without a preview and wacli fetches nothing for it (to tell, send a text with a link to a name that can't resolve, such as `https://scooter-check.invalid/`: without the flag wacli prints its `link preview skipped` warning, and with it none); how `send text` and `send react` fail while wacli can't reach WhatsApp, and whether 8 attempts, and dropping the quote from the fifth, fit those failures; and what the two return as `id`.
- [ ] WhatsApp after downtime: stop the bridge for a few minutes, send messages meanwhile, start it again, and check that each is stored once, in its order, and handled. This is catch-up with the real wacli ([Catch-up](docs/architecture/whatsapp.md#catch-up)): how wacli stores and lists your chat after downtime; that the bot's own rows carry the time they were sent; and, if your messages come from an `@lid` ID, that each chat is listed from its own place. Look at `wacli messages changes` then too, which could close the case catch-up leaves (see [Known limits](#known-limits)).
- [ ] Email: IDLE with the app password, over TLS; the `Authentication-Results` header and its `dmarc=` result, as `email-check` shows them; your own mail passes DMARC; a forwarded booking and an audio attachment are parsed.
- [ ] A backup to the real bucket, and a restore of it into an empty folder; and that the restore has no `bridge/status/`, which `--exclude` leaves out.
- [ ] `scooter status` on the installed machine, with the bridge running and with it stopped.
