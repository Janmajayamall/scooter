#!/usr/bin/env node
// The host `scooter` CLI: wraps Docker Compose and every Scooter command so the operator never
// runs raw `docker` or `docker compose` commands.
//
// Exit codes:
//   0  success
//   1  command or runtime failure
//   2  usage, configuration, or precondition refusal

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Command, CommanderError } from 'commander'
import { createLog } from '../common/log.mjs'
import { createProc, findProgram } from '../common/proc.mjs'
import { systemClock, utcDate } from '../common/time.mjs'
import { DockerUnavailableError, createDocker, formatContainerState, isActiveState } from './docker.mjs'
import { runInit, validateEnvFile } from './init.mjs'
import {
  UsageError,
  configuredAgents,
  resolveContainerInputFile,
  validateAgent,
  validateDate,
  validateFrom,
  validateHistoryGitArgs,
  validateHostOutputDir,
  validateJobId,
  validatePhone,
  validateServices,
  validateSince,
  validateSkillNames,
  validateSnapshotId,
  validateTail,
  validateWritePaths,
} from './validate.mjs'

const EXIT_FAILED = 1
const EXIT_USAGE = 2

const SIGNAL_EXIT = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
}

// Constant Node scripts run inside one-off `runner` containers via `--entrypoint node -e`.
// User-validated arguments are passed strictly after `--` in `process.argv`, never interpolated
// into code or a shell.
const CONTAINER_BACKFILL_LIST_SCRIPT = [
  'const fs = require("node:fs");',
  'const agent = process.argv[1];',
  'const dir = `/data/agents/${agent}/jobs`;',
  'let names;',
  'try { names = fs.readdirSync(dir); } catch (e) {',
  '  if (e.code === "ENOENT") { process.stdout.write(`No backfill jobs for ${agent}.\\n`); process.exit(0); }',
  '  process.stderr.write(`scooter backfill list: ${e.message}\\n`); process.exit(1);',
  '}',
  'const jobs = names.filter(n => !n.startsWith(".")).sort();',
  'if (jobs.length === 0) { process.stdout.write(`No backfill jobs for ${agent}.\\n`); process.exit(0); }',
  'for (const name of jobs) process.stdout.write(`${name.endsWith(".json") ? name.slice(0, -5) : name}\\n`);',
].join(' ')

const CONTAINER_BACKFILL_CANCEL_SCRIPT = [
  'const fs = require("node:fs");',
  'const agent = process.argv[1];',
  'const id = process.argv[2];',
  'const file = `/data/agents/${agent}/jobs/${id}.json`;',
  'let stat;',
  'try { stat = fs.lstatSync(file); } catch (e) {',
  '  if (e.code === "ENOENT") { process.stderr.write(`scooter backfill cancel: no backfill job ${id} found for ${agent}\\n`); process.exit(1); }',
  '  process.stderr.write(`scooter backfill cancel: ${e.message}\\n`); process.exit(1);',
  '}',
  'if (!stat.isFile()) { process.stderr.write(`scooter backfill cancel: ${file} is not a regular file\\n`); process.exit(2); }',
  'fs.unlinkSync(file);',
  'process.stdout.write(`Cancelled backfill ${id} of ${agent}.\\n`);',
].join(' ')

const CONTAINER_BACKFILL_CLEAN_SCRIPT = [
  'const fs = require("node:fs");',
  'const agent = process.argv[1];',
  'const dir = `/data/agents/${agent}`;',
  'let stat;',
  'try { stat = fs.lstatSync(dir); } catch (e) {',
  '  if (e.code === "ENOENT") { process.stderr.write(`scooter backfill clean: no folder found for agent ${agent}\\n`); process.exit(1); }',
  '  process.stderr.write(`scooter backfill clean: ${e.message}\\n`); process.exit(1);',
  '}',
  'if (!stat.isDirectory()) { process.stderr.write(`scooter backfill clean: ${dir} is not a directory\\n`); process.exit(2); }',
  'const jobsDir = `${dir}/jobs`;',
  'try {',
  '  const jstat = fs.lstatSync(jobsDir);',
  '  if (!jstat.isDirectory()) { process.stderr.write(`scooter backfill clean: ${jobsDir} is not a directory\\n`); process.exit(2); }',
  '  const entries = fs.readdirSync(jobsDir);',
  '  if (entries.length > 0) {',
  '    process.stderr.write(`scooter backfill clean: ${jobsDir} is not empty; cancel pending jobs first\\n`);',
  '    process.exit(2);',
  '  }',
  '} catch (e) {',
  '  if (e.code !== "ENOENT") { process.stderr.write(`scooter backfill clean: ${e.message}\\n`); process.exit(1); }',
  '}',
  'fs.rmSync(dir, { recursive: true });',
  'process.stdout.write(`Removed agent folder for ${agent}.\\n`);',
].join(' ')

const CONTAINER_NETLOG_SCRIPT = [
  'const fs = require("node:fs");',
  'const date = process.argv[1];',
  'const file = `/data/runner/log/${date}.jsonl`;',
  'let fd;',
  'try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch (e) {',
  '  if (e.code === "ENOENT") { process.stdout.write(`No network log for ${date}.\\n`); process.exit(0); }',
  '  process.stderr.write(`scooter netlog: cannot read ${file} (${e.code || e.name})\\n`); process.exit(1);',
  '}',
  'try {',
  '  if (!fs.fstatSync(fd).isFile()) { process.stderr.write(`scooter netlog: ${file} is not a regular file\\n`); process.exit(1); }',
  '  const buf = Buffer.alloc(65536);',
  '  for (;;) {',
  '    const n = fs.readSync(fd, buf, 0, buf.length, null);',
  '    if (n === 0) break;',
  '    process.stdout.write(buf.subarray(0, n));',
  '  }',
  '} finally { fs.closeSync(fd); }',
].join(' ')

// Resolves the Scooter project folder (containing `compose.yaml`):
// `SCOOTER_DIR` when set and non-empty; otherwise the repository root found from the real path of
// this file, so symlink invocations from any working directory find the project folder.
export function resolveScooterDir({ env = process.env, cwd = process.cwd(), moduleUrl = import.meta.url } = {}) {
  const override = env.SCOOTER_DIR
  if (override !== undefined && override.trim() !== '') {
    return path.resolve(cwd, override)
  }
  const realSelf = fs.realpathSync(fileURLToPath(moduleUrl))
  return path.resolve(path.dirname(realSelf), '../..')
}

// Verifies `compose.yaml` exists in `scooterDir`, or throws `UsageError`.
function requireScooterDir(scooterDir) {
  const composeFile = path.join(scooterDir, 'compose.yaml')
  let stat
  try {
    stat = fs.statSync(composeFile)
  } catch {
    throw new UsageError(`compose.yaml not found in ${scooterDir} (set SCOOTER_DIR to your Scooter folder)`)
  }
  if (!stat.isFile()) {
    throw new UsageError(`${composeFile} is not a regular file (set SCOOTER_DIR to your Scooter folder)`)
  }
  return scooterDir
}

// Generates a unique temporary container name (`<prefix>-<pid>-<hex>`).
function uniqueContainerName(prefix) {
  return `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
}

// Prints env-file validation problems for `sides` (`['bridge']`, `['runner']`, or both).
// Returns true if valid, false if any problem was written to `stderr`.
function requireValidEnvFiles(scooterDir, sides, commandName, stderr) {
  let ok = true
  for (const side of sides) {
    const check = validateEnvFile(scooterDir, side)
    if (!check.ok) {
      ok = false
      for (const problem of check.problems) stderr.write(`scooter ${commandName}: ${problem}\n`)
    }
  }
  return ok
}

// Runs the host `scooter` CLI. `argv` is the command line after `scooter`.
export async function main(
  argv,
  {
    env = process.env,
    cwd = process.cwd(),
    stdout = process.stdout,
    stderr = process.stderr,
    stdinIsTTY = Boolean(process.stdin.isTTY),
    signal = null,
    clock = systemClock,
    kvmDevice = '/dev/kvm',
    subuidPath = '/etc/subuid',
    moduleUrl = import.meta.url,
    proc: givenProc = null,
    docker: givenDocker = null,
    findGroup: givenFindGroup = null,
  } = {},
) {
  let exitCode = 0
  let ranAction = false

  function getContext() {
    const scooterDir = requireScooterDir(resolveScooterDir({ env, cwd, moduleUrl }))
    const proc = givenProc ?? createProc({ log: createLog({ component: 'host', clock }), clock })
    const docker = givenDocker ?? createDocker({ scooterDir, env, stdinIsTTY, signal, proc })
    return { scooterDir, proc, docker }
  }

  function wrap(commandName, fn) {
    return async (...actionArgs) => {
      ranAction = true
      try {
        exitCode = (await fn(...actionArgs)) ?? 0
      } catch (error) {
        if (error instanceof UsageError) {
          stderr.write(`scooter ${commandName}: ${error.message}\n`)
          exitCode = EXIT_USAGE
        } else if (error instanceof DockerUnavailableError) {
          stderr.write(`scooter ${commandName}: ${error.message}\n`)
          exitCode = error.code === 'ENOENT' ? EXIT_USAGE : EXIT_FAILED
        } else {
          throw error
        }
      }
    }
  }

  const program = new Command()
  program
    .name('scooter')
    .usage('<command> [options]')
    .description('Manage Scooter on Docker Compose')
    .enablePositionalOptions()
    .helpCommand('help [command]', 'Display help for a command')
    .showHelpAfterError(false)
    .exitOverride()
    .configureOutput({
      writeOut: text => stdout.write(text),
      writeErr: text => stderr.write(text),
    })

  // -------------------------------------------------------------------------------------------
  // Setup & lifecycle
  program.commandsGroup('Setup & lifecycle:')

  program
    .command('init')
    .description('Create bridge.env, runner.env, and KVM .env settings')
    .action(
      wrap('init', async () => {
        const { scooterDir, proc, docker } = getContext()
        const findGroup =
          givenFindGroup ??
          (async name => {
            const getent = findProgram('getent', env.PATH ?? process.env.PATH ?? '')
            if (getent === null) return proc.findGroup(name)
            const result = await proc.run(getent, ['group', '--', name], { env: docker.env })
            const gid = /^[^:\n]*:[^:\n]*:(\d+):/.exec(result.stdout)?.[1]
            return result.code === 0 && gid !== undefined ? Number(gid) : null
          })
        return runInit({
          scooterDir,
          docker,
          findGroup,
          stdout,
          stderr,
          kvmDevice,
          subuidPath,
          env,
        })
      }),
    )

  program
    .command('build')
    .description('Build the Scooter Docker image')
    .action(
      wrap('build', async () => {
        const { docker } = getContext()
        const result = await docker.compose(['build'])
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('build-image')
    .description('Build the VM image that pi runs in (requires runner stopped)')
    .action(
      wrap('build-image', async () => {
        const { docker } = getContext()
        const containers = await docker.ps()
        const runner = containers.get('runner')
        if (isActiveState(runner)) {
          stderr.write(`scooter build-image: runner is ${runner.state}; stop it first: scooter stop runner\n`)
          return EXIT_USAGE
        }
        const result = await docker.composeRun({ service: 'build-image', noDeps: false })
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('start [services...]')
    .description('Start bridge and/or runner in the background')
    .action(
      wrap('start', async services => {
        const validated = validateServices(services)
        const targets = validated.length > 0 ? validated : ['bridge', 'runner']
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, targets, 'start', stderr)) return EXIT_USAGE
        const result = await docker.compose(['up', '-d', ...validated])
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('stop [services...]')
    .description('Stop bridge and/or runner')
    .action(
      wrap('stop', async services => {
        const validated = validateServices(services)
        const { docker } = getContext()
        const result = await docker.compose(['stop', ...validated])
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('restart [services...]')
    .description('Recreate and restart bridge and/or runner (reloads env files and image)')
    .action(
      wrap('restart', async services => {
        const validated = validateServices(services)
        const targets = validated.length > 0 ? validated : ['bridge', 'runner']
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, targets, 'restart', stderr)) return EXIT_USAGE
        const result = await docker.compose(['up', '-d', '--force-recreate', ...validated])
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('logs [services...]')
    .description('Show logs for bridge and/or runner')
    .option('-f, --follow', 'Follow log output')
    .option('--tail <N>', 'Number of lines to show from the end, or "all"')
    .option('--since <time>', 'Show logs since timestamp or relative duration (e.g. 10m)')
    .action(
      wrap('logs', async (services, opts) => {
        const validated = validateServices(services)
        const logArgs = ['logs']
        if (opts.follow) logArgs.push('-f')
        if (opts.tail !== undefined) logArgs.push('--tail', validateTail(opts.tail))
        if (opts.since !== undefined) logArgs.push('--since', validateSince(opts.since))
        logArgs.push(...validated)
        const { docker } = getContext()
        const result = await docker.compose(logArgs)
        return result.code ?? EXIT_FAILED
      }),
    )

  // -------------------------------------------------------------------------------------------
  // Status, diagnostics & channels
  program.commandsGroup('Status, diagnostics & channels:')

  program
    .command('status')
    .description('Show container states, channels, runner, agent, backfills, and backups')
    .action(
      wrap('status', async () => {
        const { scooterDir, docker } = getContext()
        const containers = await docker.ps()
        stdout.write(
          `Containers: bridge: ${formatContainerState(containers.get('bridge'))}, runner: ${formatContainerState(containers.get('runner'))}\n`,
        )
        if (!requireValidEnvFiles(scooterDir, ['bridge'], 'status', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({ service: 'bridge', args: ['status'] })
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('doctor')
    .description('Check Docker, env files, and what the runner needs (changes nothing)')
    .action(
      wrap('doctor', async () => {
        const { scooterDir, docker } = getContext()
        let hostFailed = false

        const avail = await docker.checkAvailable()
        if (avail.ok) {
          stdout.write(`ok    Docker: ${avail.dockerVersion} (${avail.composeVersion})\n`)
        } else {
          hostFailed = true
          stdout.write(`fail  Docker: ${avail.error}\n`)
          stdout.write('      fix: install Docker with the Compose plugin and ensure the daemon is reachable\n')
        }

        const envChecks = {}
        for (const side of ['bridge', 'runner']) {
          const check = validateEnvFile(scooterDir, side)
          envChecks[side] = check
          if (check.ok) {
            stdout.write(`ok    ${side}.env: valid, mode ${check.mode} (no group or other access)\n`)
          } else {
            hostFailed = true
            stdout.write(`fail  ${side}.env: ${check.problems.join('; ')}\n`)
            stdout.write(`      fix: fix ${side}.env (mode 0600, valid KEY=value syntax, only ${side} variables) or run scooter init\n`)
          }
        }

        if (!avail.ok || !envChecks.runner.safeForCompose) {
          stdout.write('\nHost checks failed; skipped runner container checks.\n')
          return EXIT_FAILED
        }

        const result = await docker.composeRun({ service: 'runner', args: ['doctor'] })
        if (result.code !== 0 || hostFailed) return EXIT_FAILED
        return 0
      }),
    )

  program
    .command('pair')
    .description("Link wacli to the bot's WhatsApp number (QR code or --phone pairing code)")
    .option('--phone <number>', "Bot's phone number in international format, e.g. +919812345678")
    .action(
      wrap('pair', async opts => {
        const args = ['pair']
        if (opts.phone !== undefined) args.push('--phone', validatePhone(opts.phone))
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['bridge'], 'pair', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({ service: 'bridge', args })
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('email-check')
    .description('List the mailbox newest 5 messages and whether each passes the sender check')
    .action(
      wrap('email-check', async () => {
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['bridge'], 'email-check', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({ service: 'bridge', args: ['email-check'] })
        return result.code ?? EXIT_FAILED
      }),
    )

  // -------------------------------------------------------------------------------------------
  // Backups & restore
  program.commandsGroup('Backups & restore:')

  program
    .command('backup-init')
    .description('Create the backup repository')
    .action(
      wrap('backup-init', async () => {
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['bridge'], 'backup-init', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({ service: 'bridge', args: ['backup-init'] })
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('backup')
    .description('Trigger an immediate backup on the running bridge')
    .action(
      wrap('backup', async () => {
        const { docker } = getContext()
        const containers = await docker.ps()
        const bridge = containers.get('bridge')
        if (!bridge || bridge.state !== 'running') {
          stderr.write(
            `scooter backup: bridge isn't running (${formatContainerState(bridge)}). Start it first: scooter start bridge\n`,
          )
          return EXIT_USAGE
        }
        const result = await docker.compose(['kill', '-s', 'SIGUSR1', 'bridge'], { output: 'capture' })
        if (result.code !== 0) {
          if (result.stderr) stderr.write(result.stderr)
          else stderr.write(`scooter backup: failed to signal bridge (exit code ${result.code})\n`)
          return EXIT_FAILED
        }
        stdout.write('Signalled bridge to start a backup. Check progress with `scooter status` or `scooter logs bridge`.\n')
        return 0
      }),
    )

  program
    .command('snapshots')
    .description('List backup snapshots')
    .action(
      wrap('snapshots', async () => {
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['bridge'], 'snapshots', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({ service: 'bridge', args: ['snapshots'] })
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('check')
    .description('Check the backup repository')
    .action(
      wrap('check', async () => {
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['bridge'], 'check', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({ service: 'bridge', args: ['check'] })
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('restore [snapshot]')
    .description('Restore a backup into the data volume (services stopped), or into --to <host-dir>')
    .option('--force', 'Replace existing contents in the data volume with the snapshot')
    .option('--to <host-dir>', 'Restore into a new or empty host directory without touching live data')
    .action(
      wrap('restore', async (snapshot, opts) => {
        const snap = snapshot !== undefined ? validateSnapshotId(snapshot) : null
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['bridge'], 'restore', stderr)) return EXIT_USAGE

        if (opts.to !== undefined) {
          if (opts.force) {
            throw new UsageError('--force cannot be used with --to; choose a new or empty host directory instead')
          }
          const dest = validateHostOutputDir(opts.to, cwd)
          const containerName = uniqueContainerName('scooter-restore')
          const restoreArgs = ['restore', ...(snap !== null ? [snap] : [])]
          try {
            const runRes = await docker.composeRun({
              service: 'bridge',
              args: restoreArgs,
              rm: false,
              name: containerName,
              envVars: [['RESTORE_TARGET', '/tmp/restore']],
              forceNoTty: true,
            })
            if (signal?.aborted) return EXIT_FAILED
            if (runRes.code !== 0) return runRes.code ?? EXIT_FAILED
            // Re-check destination before copying in case something appeared while restic ran.
            validateHostOutputDir(dest, cwd)
            fs.mkdirSync(path.dirname(dest), { recursive: true })
            const cpRes = await docker.copyFromContainer(containerName, '/tmp/restore/.', dest)
            if (signal?.aborted) return EXIT_FAILED
            if (cpRes.code !== 0) {
              stderr.write(`scooter restore: failed to copy restored files to ${dest}: ${cpRes.stderr.trim() || `exit code ${cpRes.code}`}\n`)
              return EXIT_FAILED
            }
            stdout.write(`Restored files copied to ${dest}.\n`)
            return 0
          } finally {
            await docker.removeContainer(containerName)
          }
        }

        // Live restore into /data requires both bridge and runner stopped.
        const containers = await docker.ps()
        const running = ['bridge', 'runner'].filter(svc => isActiveState(containers.get(svc)))
        if (running.length > 0) {
          stderr.write(`scooter restore: ${running.join(' and ')} ${running.length === 1 ? 'is' : 'are'} running; stop both first: scooter stop\n`)
          return EXIT_USAGE
        }
        const restoreArgs = ['restore', ...(snap !== null ? [snap] : []), ...(opts.force ? ['--force'] : [])]
        const result = await docker.composeRun({ service: 'bridge', args: restoreArgs })
        return result.code ?? EXIT_FAILED
      }),
    )

  // -------------------------------------------------------------------------------------------
  // Backfills
  program.commandsGroup('Backfills:')

  const backfill = program
    .command('backfill [agent]')
    .description('Queue or manage backfill jobs (subcommands: list, cancel, rollback, clean)')
    .option('--from <dateOrSeq>', 'Start from a UTC date (YYYY-MM-DD) or message seq')
    .option('--skills <names...>', 'Run only the named skills')
    .option('--writes <paths...>', 'Limit writes to the named paths within the agent writes')
    .option('--empty', 'Empty the job writes in the agent folder before the first batch')
    .option('--hold-live', 'Hold live runs and scheduled tasks until the job finishes')
    .option('--prompt <file>', 'Prompt file (host path or /config/...)')
    .option('--agent-file <file>', 'Agent definition YAML file (host path or /config/...)')
    .hook('preSubcommand', (thisCommand, subcommand) => {
      const parentOpts = thisCommand.opts()
      for (const [key, flag] of [
        ['from', '--from'],
        ['skills', '--skills'],
        ['writes', '--writes'],
        ['empty', '--empty'],
        ['holdLive', '--hold-live'],
        ['prompt', '--prompt'],
        ['agentFile', '--agent-file'],
      ]) {
        if (parentOpts[key] !== undefined && parentOpts[key] !== false) {
          throw new UsageError(`backfill ${subcommand.name()}: ${flag} cannot be used with "scooter backfill ${subcommand.name()}"`)
        }
      }
    })
    .action(
      wrap('backfill', async (agent, opts) => {
        if (opts.agentFile === undefined && agent === undefined) {
          throw new UsageError('name an agent (e.g. lifelog), pass --agent-file <file>, or use a subcommand (list, cancel, rollback, clean)')
        }
        if (opts.agentFile !== undefined) {
          if (agent !== undefined) {
            throw new UsageError(`with --agent-file, the agent comes from the file: do not also pass "${agent}"`)
          }
          for (const [key, flag] of [
            ['skills', '--skills'],
            ['writes', '--writes'],
            ['empty', '--empty'],
            ['holdLive', '--hold-live'],
            ['prompt', '--prompt'],
          ]) {
            if (opts[key] !== undefined && opts[key] !== false) {
              throw new UsageError(`${flag} cannot be used with --agent-file`)
            }
          }
        } else {
          validateAgent(agent)
        }

        const from = opts.from !== undefined ? validateFrom(opts.from) : null
        const skills = opts.skills !== undefined ? validateSkillNames(opts.skills) : null
        const writes = opts.writes !== undefined ? validateWritePaths(opts.writes) : null

        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'backfill', stderr)) return EXIT_USAGE

        const volumes = []
        let mountIndex = 1
        const forward = ['backfill']
        if (opts.agentFile !== undefined) {
          const mapped = resolveContainerInputFile(opts.agentFile, { flag: '--agent-file', scooterDir, callerCwd: cwd, mountIndex: mountIndex++ })
          if (mapped.volume !== null) volumes.push(mapped.volume)
          forward.push('--agent-file', mapped.containerPath)
          if (from !== null) forward.push('--from', from)
        } else {
          forward.push(agent)
          if (from !== null) forward.push('--from', from)
          if (skills !== null) forward.push('--skills', ...skills)
          if (writes !== null) forward.push('--writes', ...writes)
          if (opts.empty) forward.push('--empty')
          if (opts.holdLive) forward.push('--hold-live')
          if (opts.prompt !== undefined) {
            const mapped = resolveContainerInputFile(opts.prompt, { flag: '--prompt', scooterDir, callerCwd: cwd, mountIndex: mountIndex++ })
            if (mapped.volume !== null) volumes.push(mapped.volume)
            forward.push('--prompt', mapped.containerPath)
          }
        }

        const result = await docker.composeRun({ service: 'runner', args: forward, volumes })
        return result.code ?? EXIT_FAILED
      }),
    )

  backfill
    .command('list [agent]')
    .description('List queued and active backfill jobs for an agent (default: lifelog)')
    .action(
      wrap('backfill list', async agentArg => {
        const agent = validateAgent(agentArg ?? 'lifelog')
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'backfill list', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({
          service: 'runner',
          entrypoint: 'node',
          args: ['-e', CONTAINER_BACKFILL_LIST_SCRIPT, '--', agent],
          forceNoTty: true,
        })
        return result.code ?? EXIT_FAILED
      }),
    )

  backfill
    .command('cancel <job-id> [agent]')
    .description('Cancel a backfill job by removing its job file (default agent: lifelog)')
    .action(
      wrap('backfill cancel', async (jobIdArg, agentArg) => {
        const jobId = validateJobId(jobIdArg)
        const agent = validateAgent(agentArg ?? 'lifelog')
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'backfill cancel', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({
          service: 'runner',
          entrypoint: 'node',
          args: ['-e', CONTAINER_BACKFILL_CANCEL_SCRIPT, '--', agent, jobId],
          forceNoTty: true,
        })
        return result.code ?? EXIT_FAILED
      }),
    )

  backfill
    .command('rollback <job-id> [agent]')
    .description('Reset an agent repository to before-backfill-<job-id> (requires runner stopped)')
    .action(
      wrap('backfill rollback', async (jobIdArg, agentArg) => {
        const jobId = validateJobId(jobIdArg)
        const agent = validateAgent(agentArg ?? 'lifelog')
        const { scooterDir, docker } = getContext()
        const containers = await docker.ps()
        const runner = containers.get('runner')
        if (isActiveState(runner)) {
          stderr.write(`scooter backfill rollback: runner is ${runner.state}; stop it first: scooter stop runner\n`)
          return EXIT_USAGE
        }
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'backfill rollback', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({
          service: 'runner',
          entrypoint: 'git',
          args: ['-C', `/data/agents/${agent}`, 'reset', '--hard', `before-backfill-${jobId}`],
          forceNoTty: true,
        })
        return result.code ?? EXIT_FAILED
      }),
    )

  backfill
    .command('clean <agent>')
    .description('Remove an experimental backfill agent folder (requires runner stopped and no jobs)')
    .action(
      wrap('backfill clean', async agentArg => {
        const agent = validateAgent(agentArg)
        const { scooterDir, docker } = getContext()
        const configured = configuredAgents(scooterDir)
        if (configured.has(agent)) {
          stderr.write(`scooter backfill clean: refusing to remove configured agent "${agent}" (listed in config/agents.yaml)\n`)
          return EXIT_USAGE
        }
        const containers = await docker.ps()
        const runner = containers.get('runner')
        if (isActiveState(runner)) {
          stderr.write(`scooter backfill clean: runner is ${runner.state}; stop it first: scooter stop runner\n`)
          return EXIT_USAGE
        }
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'backfill clean', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({
          service: 'runner',
          entrypoint: 'node',
          args: ['-e', CONTAINER_BACKFILL_CLEAN_SCRIPT, '--', agent],
          forceNoTty: true,
        })
        return result.code ?? EXIT_FAILED
      }),
    )

  // -------------------------------------------------------------------------------------------
  // Data inspection
  program.commandsGroup('Data inspection:')

  const views = program.command('views').description('Export agent views from the data volume')

  views
    .command('export <host-dir>')
    .description('Copy an agent views folder out to a new or empty host directory')
    .option('--agent <name>', 'Agent name', 'lifelog')
    .action(
      wrap('views export', async (hostDir, opts) => {
        const agent = validateAgent(opts.agent)
        const dest = validateHostOutputDir(hostDir, cwd)
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'views export', stderr)) return EXIT_USAGE
        const containerName = uniqueContainerName('scooter-views')
        try {
          const runRes = await docker.composeRun({
            service: 'runner',
            entrypoint: 'true',
            rm: false,
            name: containerName,
            output: 'capture',
            forceNoTty: true,
          })
          if (signal?.aborted) return EXIT_FAILED
          if (runRes.code !== 0) {
            stderr.write(`scooter views export: failed to start container: ${runRes.stderr.trim() || `exit code ${runRes.code}`}\n`)
            return EXIT_FAILED
          }
          // Re-check destination before copying in case something appeared while container started.
          validateHostOutputDir(dest, cwd)
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          const cpRes = await docker.copyFromContainer(containerName, `/data/agents/${agent}/views/.`, dest)
          if (signal?.aborted) return EXIT_FAILED
          if (cpRes.code !== 0) {
            stderr.write(`scooter views export: failed to copy /data/agents/${agent}/views to ${dest}: ${cpRes.stderr.trim() || `exit code ${cpRes.code}`}\n`)
            return EXIT_FAILED
          }
          stdout.write(`Exported ${agent} views to ${dest}.\n`)
          return 0
        } finally {
          await docker.removeContainer(containerName)
        }
      }),
    )

  program
    .command('history [git-args...]')
    .description('Inspect an agent git repository with read-only git commands (default: log --stat)')
    .passThroughOptions()
    .option('--agent <name>', 'Agent name', 'lifelog')
    .action(
      wrap('history', async (gitArgs, opts) => {
        const agent = validateAgent(opts.agent)
        const safeArgs = validateHistoryGitArgs(gitArgs)
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'history', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({
          service: 'runner',
          entrypoint: 'git',
          args: ['--no-optional-locks', '-C', `/data/agents/${agent}`, ...safeArgs],
          forceNoTty: true,
        })
        return result.code ?? EXIT_FAILED
      }),
    )

  program
    .command('netlog [date]')
    .description('Print the runner network log for a UTC date (YYYY-MM-DD, default: today UTC)')
    .action(
      wrap('netlog', async dateArg => {
        const date = dateArg !== undefined ? validateDate(dateArg) : utcDate(clock.now())
        const { scooterDir, docker } = getContext()
        if (!requireValidEnvFiles(scooterDir, ['runner'], 'netlog', stderr)) return EXIT_USAGE
        const result = await docker.composeRun({
          service: 'runner',
          entrypoint: 'node',
          args: ['-e', CONTAINER_NETLOG_SCRIPT, '--', date],
          forceNoTty: true,
        })
        return result.code ?? EXIT_FAILED
      }),
    )

  // Empty invocation prints usage to stderr and exits with 2.
  if (argv.length === 0) {
    stderr.write(program.helpInformation())
    return EXIT_USAGE
  }

  try {
    await program.parseAsync(argv, { from: 'user' })
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`scooter ${error.message}\n`)
      return EXIT_USAGE
    }
    if (error instanceof CommanderError) {
      if (error.code === 'commander.helpDisplayed' || (error.code === 'commander.help' && error.exitCode === 0)) return 0
      if (error.code === 'commander.unknownCommand') {
        stderr.write(`\n${program.helpInformation()}`)
      }
      return EXIT_USAGE
    }
    throw error
  }

  if (!ranAction) {
    // Subcommand container invoked without a subcommand (e.g. `scooter views`).
    return EXIT_USAGE
  }
  return exitCode
}

// True when this file is what Node was started with, also through a symlink to it.
function startedDirectly() {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (startedDirectly()) {
  const stopping = new AbortController()
  let stoppedBy = null
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(name => {
    const handler = () => {
      stoppedBy ??= name
      stopping.abort()
    }
    process.on(name, handler)
    return [name, handler]
  })
  try {
    const code = await main(process.argv.slice(2), { signal: stopping.signal })
    process.exitCode = stoppedBy !== null ? (SIGNAL_EXIT[stoppedBy] ?? EXIT_FAILED) : code
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler)
  }
}
