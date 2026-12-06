# Install and Docker

Scooter runs on Linux with Docker Compose: one image and two services, `bridge` and `runner`, with no published ports ([The owner's fixed choices](../ARCHITECTURE.md#the-owners-fixed-choices)). The code also runs directly as an ordinary user for development and tests. This document covers the shared user and folder layout, the image and Compose files, `doctor`, and the facts about Docker and the releases they rely on. The operator's steps are in the README: [Install with Docker](../../README.md#install-with-docker), [KVM](../../README.md#kvm) and [Upgrading](../../README.md#upgrading).

## Files

- `src/ops/layout.mjs`: `USERS` and `dataFolders`, the service users and the data folder's folders with their owners and modes, shared by `doctor`, `Dockerfile`, and `test/docker.test.mjs`.
- `src/ops/doctor.mjs`: `scooter doctor`.
- `Dockerfile`: the image.
- `.dockerignore`: what goes into the image's build.
- `compose.yaml`: the two services, the data volume, and the `build-image` container.
- `compose.kvm.yaml`: KVM under rootful Docker.
- `compose.kvm-rootless.yaml`: KVM under rootless Docker.

## Deployment and development

| | Docker Compose | Development |
|---|---|---|
| Set up by | `npm ci --omit=dev --ignore-scripts` for the host CLI, `scooter init`, and `scooter build`; the image's `/data` initializes the data volume's folders ([The image](#the-image)) | `npm ci` |
| Services | `bridge` and `runner`, from one image ([compose.yaml](#composeyaml)) | two processes, run by hand |
| Users | [Processes and users](../ARCHITECTURE.md#processes-and-users), at fixed uids | the developer's own ([Running programs](shared-code.md#running-programs)) |
| Data and settings | one named volume for `/data`; `./config` bind-mounted read-only at `/config`; `bridge.env` and `runner.env` via Compose `env_file` | `DATA_DIR`, `CONFIG_DIR`, and optional `SCOOTER_ENV_DIR` |
| KVM | `/dev/kvm` passed in: by group under rootful Docker, by a udev rule for the runner's host uid under rootless, each a Compose file of its own ([KVM](#kvm)) | the developer's `kvm` group |

The containers run with `TZ=UTC`, which the image sets; code never depends on it ([Time](shared-code.md#time)).

## What it needs

- **On the host:** Docker with Compose, git, and Node 22.19 or later (to run the host `scooter` CLI after `npm ci --omit=dev --ignore-scripts`). The image holds everything else (Node 24, git, restic 0.19.1, wacli 0.26.0, QEMU, and what `build-image` needs), and all service commands run inside its containers.
- **For development and tests:** Node 22.19 or later, because Gondolin and pi need it ([Facts about Gondolin 0.14.0](sandbox.md#facts-about-gondolin-0140), [Facts about pi 1.5.2](agent.md#facts-about-pi-152); `package.json` sets `>=22.19`), and git.
- **The libraries** are those of [The code's layers](../ARCHITECTURE.md#the-codes-layers), in `package.json` and `package-lock.json`, pinned to exact versions as [Why it is built this way](../ARCHITECTURE.md#why-it-is-built-this-way) says.
- **No install script of a dependency runs.** `.npmrc` sets `ignore-scripts=true` for everyone who installs from the repository, and the image installs with `npm ci --omit=dev --ignore-scripts`. *Why:* two of Gondolin's dependencies, `ssh2` and `cpu-features`, compile native add-ons in their install scripts. A plain install on a machine that has a compiler builds both, and the image has neither; with the setting, development runs what production runs.

## Restarts

- **Docker Compose** runs both services with `restart: unless-stopped`. By Docker's documentation, Docker restarts a container after a wait that doubles from 100 milliseconds up to a minute, and resets to 100 milliseconds once the container has run 10 seconds: a container that exited with an error after 12 seconds was started again 0.2 seconds later, every time.
- **The runner** keeps its own waits between starts after an error ([Restarts](runner.md#restarts)), because a runner that ran pi has always run longer than 10 seconds, so Docker alone would restart it at once and spend on OpenRouter at every start.
- **The bridge** supervises wacli and the email reader itself with `RESTART_BACKOFF` (5 seconds, doubling up to 5 minutes).

## doctor

`scooter doctor` checks Docker, the host env files, and what the runner needs, and changes nothing. The host CLI (`src/host/cli.mjs`) first checks that `docker` and `docker compose` are available and validates `bridge.env` and `runner.env` on the host (present, regular file, no group/other access such as mode `0600` — printing the actual octal mode, valid syntax, no unknown or misplaced keys, never printing values), then runs `src/ops/doctor.mjs` inside the runner's container as `scooter-runner` only when Docker is reachable and `runner.env` is safe for Compose (regular file, valid syntax, and zero unknown or misplaced keys, so bridge secrets never reach the runner container). Where `scooter-runner` is a user of the machine, `src/ops/doctor.mjs` refuses to run as another user before reading settings ([The CLI](configuration.md#the-cli)), with exit code 2, and tells the caller to run `scooter doctor`. Without that user, as in development, it runs as whoever runs it. *Why:* it checks what the runner's user can reach, the accelerator and the folders, and another user, root above all, sees those otherwise: as root it reported a fault that wasn't one. *Why before the settings:* another user gets the command to run instead of a settings error first, as with `scooter backfill` ([The command](backfill.md#the-command)).

It reports each check, in this order, as `ok`, `warn` or `fail`, with a fix for each that isn't `ok`:

1. `agents.yaml`, as the runner checks it ([agents.yaml](configuration.md#agentsyaml)).
2. The zone rules that ship with the runner, as the runner checks them at its start, and refuses to start without them ([The zone rules](agent.md#the-zone-rules)); the fix puts the code's `src/runner/vm/icu-tz/` back as the repository has it and rebuilds the Docker image. *Why:* a damaged copy stops the runner at its start, which the log says, and `doctor` is where the owner looks first.
3. The accelerator ([Acceleration](sandbox.md#acceleration)). Emulation under `AGENT_ACCEL=auto` is a warning: the runner runs. A forced accelerator that can't be used is a failure, and so is `hvf`.
4. QEMU: the system emulator for the machine, and `qemu-img`.
5. The VM image, as the runner checks it ([The VM image](sandbox.md#the-vm-image)), with the pi the build file pins.
6. That a VM boots from the image, when nothing above has failed but `agents.yaml` or the zone rules, which a boot doesn't use, and how long the boot took; or that none booted, with the fix: nested virtualization for a machine that is itself a VM, or `AGENT_ACCEL=emulation`, or building the image again. The runner's own code boots it ([The boot check](sandbox.md#the-boot-check)). *Why:* `/dev/kvm` can open where no VM boots, as in a VM without nested virtualization ([Acceleration](sandbox.md#acceleration)). *Cost:* `doctor` takes a VM's boot longer, a second or two with KVM and several under emulation ([A VM for each run](sandbox.md#a-vm-for-each-run)).
7. The folders of [Folders and their owners](../ARCHITECTURE.md#folders-and-their-owners), against `layout.mjs`'s `dataFolders`, those the runner's user can look at; or that Scooter's users aren't present.
8. The env files: in Docker, `SCOOTER_ENV_DIR` is unset (or empty/only spaces, resolved via `envDirOf` in `src/common/settings.mjs`) and settings come from the container's environment, which passes as `ok` (`settings come from the environment`). When `SCOOTER_ENV_DIR` is set to a path (as in local development or tests), `doctor` checks that `runner.env` is owned by the runner (mode `0600`) and `bridge.env` is out of its reach (and fails with `ENOTDIR` if `SCOOTER_ENV_DIR` is a regular file).
9. Whether `openrouter.ai` answers, and, with ZDR on, which of the configured model's endpoints are in OpenRouter's public list of the endpoints that keep no data, `GET /api/v1/endpoints/zdr`, those with safety retention marked. A model with none is a failure, since OpenRouter would refuse every run ([Zero data retention](network-policy.md#zero-data-retention)).

- **What it sends:** OpenRouter gets no key and nothing of the owner's. `doctor` reads at most `DOCTOR_RESPONSE_MAX_BYTES` of the list, within `DOCTOR_TIMEOUT`.
- **Its fixes** name host `scooter` commands: `scooter init` and `scooter restart runner` for KVM ([KVM](#kvm)), `scooter stop runner && scooter build-image && scooter start runner`, `scooter build`, `scooter doctor`, and `scooter restore` for damaged folder permissions. How to enable KVM: `scooter init` writes the KVM Compose file (`compose.kvm.yaml` with `KVM_GID` under rootful Docker, or `compose.kvm-rootless.yaml` plus the host udev rule under rootless Docker); and the firmware, or nested virtualization, where the host has no `/dev/kvm`.
- **A stop:** while it runs, it takes `SIGTERM`, `SIGINT` and `SIGHUP`, and gives the boot check a signal, which closes the VM it started; the wait for OpenRouter's answer ends too, the checks after are left, and `doctor` says what stopped it and exits with 1. *Why:* a `doctor` killed during the boot without closing its VM would leave a QEMU running, and a stop while it waited for OpenRouter had to wait up to `DOCTOR_TIMEOUT`.
- **It exits** with 1 when a check failed, and 0 otherwise.
- **How it reaches the runner's checks:** the checks of the config, the zone rules, the image, the accelerator and a VM's boot are the runner's own code, which `src/cli.mjs` hands to `doctor`, so `src/ops` still imports only `src/common` ([The code's layers](../ARCHITECTURE.md#the-codes-layers)).

## The image

The `Dockerfile` builds one image for both services, for the machine's own architecture, in two stages:

- **`golang:1.27-trixie`** builds wacli 0.26.0 from source, with the build command of [Facts about wacli's and restic's releases](#facts-about-waclis-and-restics-releases), so that it always matches the architecture.
- **`node:24-trixie-slim`** is the runtime. It installs, without their recommendations, `ca-certificates curl bzip2 git tini tzdata cpio lz4 e2fsprogs`, QEMU for the architecture (`qemu-system-x86` or `qemu-system-arm`), and `qemu-utils`, for `qemu-img`, which Gondolin runs and `doctor` checks. Then:
  - restic 0.19.1, from its GitHub release, checked against the checksum the release's `SHA256SUMS` gives, which the Dockerfile holds for each architecture. *Why held there:* a `SHA256SUMS` fetched beside the file would only say that the two came from the same place;
  - wacli, from the first stage;
  - Scooter's three users (`USERS` in `src/ops/layout.mjs`), system users without a login shell or home (`/nonexistent`, `/usr/sbin/nologin`), at the fixed uids of [Processes and users](../ARCHITECTURE.md#processes-and-users); *Why no home:* wacli's is given by the bridge, the email reader's by the bridge, and the runner's set by the runner ([Running wacli](whatsapp.md#running-wacli), [The email reader](email.md#the-email-reader), [The runner's own folders](sandbox.md#the-runners-own-folders));
  - the data folder, `/data`, with the folders, owners and modes of `dataFolders` in `src/ops/layout.mjs`, for the data volume to start from ([Folders and their owners](../ARCHITECTURE.md#folders-and-their-owners)), and `/config`, the config folder's mount point;
  - the app, in `/app`, root's, with its dependencies installed by `npm ci --omit=dev --ignore-scripts`, then `chmod -R a+rX,go-w /app` after everything is copied in: readable by every user, folders passable, and writable by root alone, whatever modes the checkout gave it. *Why:* an image built from a checkout made under umask 077 left the runner and the email reader unable to read it, and one made under umask 000 would let every user change it. `COPY --chmod` would need a newer Dockerfile syntax for symbolic modes, and an octal mode would make every file executable. *Cost:* one more layer holding `/app`, about 20 MB.
- **`TZ=UTC`, and the entry point `tini -- node /app/src/cli.mjs`,** with `help` when no CLI command is given. *Why tini:* it passes a signal on to Node, the service's main process, so `scooter backup` (which sends `SIGUSR1` to `bridge`) starts a backup ([When backups run](backups.md#when-backups-run)); and as the container's first process it takes every process of the container with it when it ends, so the runner's QEMU doesn't outlive the runner's container ([Supervision](sandbox.md#supervision)).
- **pi isn't in it:** it lives in the VM image ([The VM image](sandbox.md#the-vm-image)).
- **`.dockerignore`** lets only `package.json`, `package-lock.json` and `src/` into the build, so no env file or data folder is copied in.

`test/docker.test.mjs` holds the image's users and data folder to `src/ops/layout.mjs`, and restic's checksums to those taken from the release's `SHA256SUMS`.

**Both architectures.** The image builds for the machine's architecture, by `TARGETARCH`: QEMU's package, restic's file and checksum, whose files are named `linux_amd64` and `linux_arm64`, and wacli from source. An architecture other than amd64 or arm64 stops the build, saying so. Docker builds for the host's architecture by default, so an arm64 host builds `arm64`. The code chooses by Node's `process.arch` (`machineArch`, `qemuProgram`, `machineType`), and the VM image's build file names no architecture ([The VM image](sandbox.md#the-vm-image)). Only amd64 has been built ([Known limits](../../README.md#known-limits)): whether the arm64 image holds everything Gondolin's `virt` machine needs, without the packages' recommendations, is unknown until then.

## compose.yaml

`compose.yaml`, whose project is named `scooter`, runs the two services from the image it builds, `scooter:local`. Each has:

- `restart: unless-stopped` ([Restarts](#restarts)), `no-new-privileges`, `stop_grace_period: 30s`, and log rotation of 10 MB × 3 in Docker's `json-file` driver;
- `DATA_DIR=/data` and `CONFIG_DIR=/config`, and its own env file, `bridge.env` or `runner.env` beside `compose.yaml`, which no other service gets;
- the one named volume, `data`, so `scooter_data`, at `/data` ([Folders and their owners](../ARCHITECTURE.md#folders-and-their-owners));
- no added capabilities, `privileged` or seccomp changes ([Facts about Docker](#facts-about-docker)), and no `ports:`.

The services:

- **`bridge`:** `command: [bridge]`, as root, with `hostname: scooter`, which one-off containers inherit too, so restic's locks and snapshots name the same host in every one of them.
- **`runner`:** `command: [runner]`, with `user: scooter-runner` ([Processes and users](../ARCHITECTURE.md#processes-and-users)); `read_only: true`, a read-only root file system, with a `tmpfs` at `/tmp`; and `./config` read-only at `/config`. Alone, `compose.yaml` runs pi's VMs under emulation.
- **`build-image`,** a third, which only `scooter build-image` starts ([The build-image container](#the-build-image-container)).

`restore`, in a one-off container of the bridge's ([The CLI](configuration.md#the-cli)), gives each file its owner by name ([Restore](backups.md#restore)), which the image's users make the same uid in every container.

*Cost of the one volume:* a bind mount of a host folder in its place starts empty, not as a copy of the image's `/data`, and the runner can't make its folders in a `/data` of root's, so the README says to keep the named volume ([Install with Docker](../../README.md#install-with-docker)).

## The build-image container

`scooter build-image` checks that `runner` is stopped (refusing with exit 2 and `scooter stop runner` if `runner` is running, restarting or paused) and then starts the `build-image` container ([build-image](sandbox.md#build-image)). The service, from the same image, runs only when started explicitly (its profile), with `user: root`, `privileged: true`, the data volume, `./config` read-only, and no env file: it reads only `DATA_DIR` and `CONFIG_DIR`, which `compose.yaml` sets. Inside the container it runs Gondolin's chroot builder directly as root, writing into the one data volume.

- *Why:* the build doesn't work in the runner's container. As `scooter-runner` it needs root, or a container runtime, which that container doesn't have; as root there, Gondolin's chroot builder can't make its cache under the read-only root file system, and the mount of `/proc` its chroot needs is refused without `CAP_SYS_ADMIN` ([Facts about Docker](#facts-about-docker)). So the privileges Gondolin's builder takes, `--privileged`, go to a container that runs only the build, only when the owner starts it, and is removed afterwards; the runner's service keeps none of them. Fewer, such as `CAP_SYS_ADMIN` with Docker's masks of `/proc` and AppArmor's profile lifted, weren't tried: they differ between rootful and rootless Docker, for a container that runs nothing else.
- *Cost:* under rootful Docker a privileged container has root access on the host, with its devices ([build-image](sandbox.md#build-image)). Under rootless Docker it is the user that runs Docker, with no root on the host.

## KVM

pi's VMs run fast only when the runner can open the host's `/dev/kvm` ([Acceleration](sandbox.md#acceleration)). `compose.yaml` alone runs without KVM (emulation). Each KVM setup is an extra Compose file named in `COMPOSE_FILE` in a `.env` file beside `compose.yaml`, which `scooter init` writes automatically (when `.env` does not already exist) and which git ignores, as it does the env files. *Why files of their own:* the owner chooses one without editing a file git tracks, which an upgrade's `git pull` would otherwise meet as a conflict, and a test reads each. `scooter doctor` says which case applies ([doctor](#doctor)).

- **Rootful Docker,** the usual install, `compose.kvm.yaml`: it gives the runner `devices: ["/dev/kvm:/dev/kvm"]`, and `group_add` with the host's `kvm` group id, `KVM_GID` in `.env`, and stops, saying so, when that isn't set. Access goes through the host's `kvm` group, which Ubuntu's device rules leave alone ([Facts about Docker](#facts-about-docker)).
- **Rootless Docker,** `compose.kvm-rootless.yaml`: it gives the runner `devices: ["/dev/kvm:/dev/kvm"]`. The host's `kvm` group never reaches a rootless container, and rootless Docker gives `scooter-runner` a uid of its own on the host, from the range `/etc/subuid` gives the user that runs Docker ([Facts about Docker](#facts-about-docker)). A udev rule gives that uid read and write on `/dev/kvm` with an ACL, set again at each of the device's events. `scooter init` computes that host uid from `/etc/subuid` and prints the exact one-time host root udev rule, and the README ([KVM](../../README.md#kvm)) and `compose.kvm-rootless.yaml` hold it too.
  - *Why the runner isn't the container's root there:* the runner is its own unprivileged user everywhere ([Why it is built this way](../ARCHITECTURE.md#why-it-is-built-this-way)), and the bridge's checks hold as they are, with no setting and no second case: it takes the runner's entries only while the outbox is `scooter-runner`'s, by that name ([Folders other users control](../ARCHITECTURE.md#folders-other-users-control)). The container's root would be, on the host, the user that runs Docker and its daemon; it would make the runner's files root's, which a later switch to another case would leave the runner unable to write; and it would make one volume for the whole data folder unsafe, since the container's root reads every folder in it.
  - *Why a rule:* a one-off `setfacl` doesn't last, because Ubuntu's device rules reset per-user ACLs whenever a VM starts or stops. An ACL for one host uid is the narrowest grant there is.
  - *Cost:* the owner works out the uid and writes it in the rule, and a change of the Docker user's range needs the rule again. While someone is logged in at a seat, as on a desktop, Ubuntu's `uaccess` device rules set the users' ACLs afresh at the device's events, and the rule's `setfacl` then puts this one back, so a VM starting in that moment, milliseconds after another VM of the machine started or stopped, could fail to start: a setup error, which pauses runs ([Failures](run.md#failures)). A server has nobody logged in at a seat, and in a root VM the ACL stayed through every VM. `MODE="0666"` on `/dev/kvm`, udev's own default, would leave no such moment, and would give every user of the machine KVM, which Ubuntu chose not to; the owner may choose it.
- **A host without KVM, or a container that can't open it:** pi's VMs run under emulation, much slower, as `AGENT_ACCEL=auto` falls back to it ([Acceleration](sandbox.md#acceleration)).

## Facts about Docker

Found on Ubuntu 24.04, under rootless Docker on the machine Scooter was built on and under rootful and rootless Docker in a root VM, from 2026-11-15 to 2026-11-18.

- **User namespaces:** Docker's default seccomp profile blocks creating them, so sandboxes like bubblewrap don't work inside containers. Gondolin's VMs don't need them: a container with no added capabilities, no `--privileged` and no seccomp changes ran VMs, under emulation, and reached OpenRouter.
- **Rootless Docker** resets each container's supplementary groups, so the host's `kvm` group never reaches a container. It gives each uid of a container a uid of its own on the host, from the range `/etc/subuid` gives the user that runs Docker: container uid 10002 was host uid 175537 where that range starts at 165536. `/dev/kvm` in a container is the host's device, shown as `65534:65534`, and opens by the host's permissions for that uid.
- **Ubuntu's udev rules** (the `uaccess` tag) reset per-user ACLs on `/dev/kvm` whenever any VM is created or destroyed: a per-user ACL that let a rootless container's root, which is the host user, open it was gone as soon as a VM started. Access through the `kvm` group isn't affected by those resets.
- **The two KVM files work:** in a root VM with nested virtualization, the runner, uid 10002 with the `kvm` group under rootful Docker, and `scooter-runner` with the udev rule's ACL under rootless Docker, opened the sandbox with KVM, and a VM booted in 2.0 to 2.5 seconds.
- **A new named volume** mounted at `/data` starts as a copy of the image's `/data`, owners and modes kept, under rootless Docker too.
- **tini:** killing the runner's container while its VM booted left no QEMU, under rootful and rootless Docker.
- **One-off containers and `cp`:** one-off containers inherit a service's `hostname`, and `cp` copies a folder out of a named volume or writable layer from a stopped container. With a trailing `/.` (`<container>:<dir>/.`), `cp` produces identical directory contents whether the host destination does not exist yet or is an existing empty directory (without `/.`, an existing empty directory gets an extra nested folder), and requires the destination's parent directory to exist. `git reset --hard <tag>`, run as `scooter-runner` in a one-off runner container with `--entrypoint git`, resets the agent's repository in the volume.
- **Docker 29.10.0 and Docker Compose v5.8.0 (host CLI facts):**
  - `compose config` fails when any service's `env_file` is missing, whereas `compose build`, `compose ps --all --format json`, and `compose run` for `build-image` (which has no `env_file`) succeed even when `bridge.env` or `runner.env` is absent.
  - `compose restart` sends `SIGTERM` and restarts the same container with its old environment without reloading an edited `env_file`; `compose up -d --force-recreate <service>` delivers `SIGTERM` cleanly to the old container, recreates a new container with the reloaded `env_file`, and leaves other services untouched.
  - `compose ps --all --format json` outputs 0 bytes when no project containers exist and NDJSON (one JSON object per line, with `Service`, `State`, `Status`, `Health`, `Name`, and `Labels`) when containers exist, including one-off `compose run` containers tagged `com.docker.compose.oneoff=True` in `Labels` (which `parseComposePs` filters out so service-state checks track only the Compose services).
  - `compose run` auto-detects non-TTY stdin, and passing `-T` when `!stdin.isTTY` guarantees non-interactive execution without TTY allocation; omitting `-T` on a TTY preserves interactive `scooter pair`.
  - `info --format '{{json .SecurityOptions}}'` returns a JSON array of strings such as `["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]` on rootless Docker.
  - Stray `COMPOSE_FILE` or `COMPOSE_PROJECT_NAME` in the caller's environment overrides `<scooterDir>/.env`, and Compose resolves relative `COMPOSE_FILE` entries from `.env` against the process working directory rather than `--project-directory`; clearing `COMPOSE_*` and passing both `--project-directory <scooterDir>` and `cwd: scooterDir` lets `<scooterDir>/.env` govern cleanly from any caller directory.
- **Gondolin's chroot build in the runner's container,** as root: under the read-only root file system it can't make its cache, `ENOENT: … mkdir '/root/.cache/gondolin/sandbox-helpers'`, and `mount -t proc` there is refused, `permission denied`. As root in a privileged container, under rootless and rootful Docker, it builds.
- **Ubuntu 24.04** restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns = 1`), so rootless Docker there needs an AppArmor profile for `rootlesskit`, which Docker's documentation gives.

## Facts about wacli's and restic's releases

- **wacli 0.26.0** builds from source in the image's first stage with `CGO_ENABLED=1 CGO_CFLAGS="-Wno-error=missing-braces" go install -tags sqlite_fts5 -trimpath -ldflags="-s -w" github.com/openclaw/wacli/cmd/wacli@v0.26.0` on `golang:1.27-trixie`; its `go.mod` asks for Go 1.27.0 with toolchain go1.27.3. The rest of what is known of wacli is in [Facts about wacli 0.26.0](whatsapp.md#facts-about-wacli-0260).
- **restic 0.19.1** comes as `restic_0.19.1_linux_amd64.bz2` or `restic_0.19.1_linux_arm64.bz2` from `https://github.com/restic/restic/releases/download/v0.19.1/`, checked against the release's `SHA256SUMS`, whose checksums the Dockerfile holds. Unpacking it needs `bzip2`. The rest of what is known of restic is in [Facts about restic 0.19.1](backups.md#facts-about-restic-0191).
