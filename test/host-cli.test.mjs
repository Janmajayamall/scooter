// Host `scooter` CLI: commands, env validation, secret hygiene, argument/path/git guards,
// running-service refusals, temporary container cleanup (including on SIGINT/SIGTERM),
// symlink invocation, SCOOTER_DIR override, and real Docker Compose integration tests.

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { findProgram } from '../src/common/proc.mjs'
import { main, resolveScooterDir } from '../src/host/cli.mjs'
import { createDocker, formatContainerState, isActiveState, parseComposePs, parseRootless, safeDockerEnv } from '../src/host/docker.mjs'
import { hostUidFromSubuid, validateEnvFile } from '../src/host/init.mjs'
import {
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
} from '../src/host/validate.mjs'
import { isRoot } from './support/root.mjs'
import { atEnd, makeTestDir } from './support/tmp.mjs'

const exec = promisify(execFile)
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const HOST_CLI = fileURLToPath(new URL('../src/host/cli.mjs', import.meta.url))

// Writes a fake `docker` executable into `binDir` that records every invocation `{ args, cwd, env }`
// to `logFile` and responds according to the JSON config in `stateFile`.
function writeFakeDocker(binDir, logFile, stateFile) {
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, cwd: process.cwd(), env: process.env }) + '\\n');

function reply(spec = {}) {
  if (spec.stdout) process.stdout.write(spec.stdout);
  if (spec.stderr) process.stderr.write(spec.stderr);
  process.exit(spec.code ?? 0);
}

if (args[0] === '--version') {
  reply(state.version ?? { stdout: 'Docker version 29.10.0, build test\\n', code: 0 });
}
if (args[0] === 'info') {
  reply(state.info ?? { stdout: '["name=seccomp,profile=builtin"]\\n', code: 0 });
}
if (args[0] === 'cp') {
  const cpSpec = state.cp ?? { code: 0 };
  if ((cpSpec.code ?? 0) === 0 && !cpSpec.skipCreate) {
    const dest = args[2];
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, cpSpec.markerFile ?? 'copied.txt'), args[1] + '\\n');
  }
  reply(cpSpec);
}
if (args[0] === 'rm') {
  reply(state.rm ?? { code: 0 });
}
if (args[0] === 'compose') {
  // Strip leading --project-directory <dir>
  let idx = 1;
  while (idx < args.length && (args[idx] === '--project-directory' || args[idx] === '-f')) idx += 2;
  const sub = args[idx];
  if (sub === 'version') {
    reply(state.composeVersion ?? { stdout: 'Docker Compose version v5.8.0\\n', code: 0 });
  }
  if (sub === 'ps') {
    reply(state.ps ?? { stdout: '', code: 0 });
  }
  if (sub === 'run') {
    const spec = state.run ?? { code: 0 };
    if (spec.delayMs) {
      if (spec.readyFile) fs.writeFileSync(spec.readyFile, 'started\\n');
      process.on('SIGTERM', () => process.exit(143));
      process.on('SIGINT', () => process.exit(130));
      setTimeout(() => reply(spec), spec.delayMs);
      return;
    }
    reply(spec);
  }
  if (sub === 'up') reply(state.up ?? { code: 0 });
  if (sub === 'stop') reply(state.stop ?? { code: 0 });
  if (sub === 'build') reply(state.build ?? { code: 0 });
  if (sub === 'logs') reply(state.logs ?? { code: 0 });
  if (sub === 'kill') reply(state.kill ?? { code: 0 });
  reply({ code: 0 });
}
reply({ code: 0 });
`
  const file = path.join(binDir, 'docker')
  fs.writeFileSync(file, script, { mode: 0o755 })
  return file
}

// Writes a fake `getent` executable returning a fixed kvm GID.
function writeFakeGetent(binDir, gid = 109) {
  const file = path.join(binDir, 'getent')
  fs.writeFileSync(
    file,
    `#!/bin/sh\nif [ "$1" = "group" ] && [ "$2" = "--" ] && [ "$3" = "kvm" ]; then\n  echo "kvm:x:${gid}:"\n  exit 0\nfi\nexit 2\n`,
    { mode: 0o755 },
  )
}

// Builds an isolated host CLI test workspace with a fake `docker` binary and Scooter project files.
function makeHostEnv(t, { withEnvFiles = true, dockerState = {}, kvmGid = 109 } = {}) {
  const root = makeTestDir(t)
  const scooterDir = path.join(root, 'scooter')
  const binDir = path.join(root, 'bin')
  const callerCwd = path.join(root, 'work')
  const logFile = path.join(root, 'docker-calls.jsonl')
  const stateFile = path.join(root, 'docker-state.json')
  fs.mkdirSync(path.join(scooterDir, 'config', 'prompts'), { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(callerCwd, { recursive: true })

  fs.writeFileSync(path.join(scooterDir, 'compose.yaml'), 'name: scooter\nservices:\n  bridge: {}\n  runner: {}\n')
  fs.copyFileSync(path.join(REPO_ROOT, 'bridge.env.example'), path.join(scooterDir, 'bridge.env.example'))
  fs.copyFileSync(path.join(REPO_ROOT, 'runner.env.example'), path.join(scooterDir, 'runner.env.example'))
  fs.writeFileSync(
    path.join(scooterDir, 'config', 'agents.yaml'),
    'agents:\n  lifelog:\n    model: anthropic/claude-sonnet-5.5\n',
  )
  fs.writeFileSync(path.join(scooterDir, 'config', 'prompts', 'books-backfill.md'), 'Backfill books\n', { mode: 0o644 })
  fs.writeFileSync(path.join(scooterDir, 'config', 'lifelog-try.yaml'), 'agents:\n  lifelog-try: {}\n', { mode: 0o644 })

  if (withEnvFiles) {
    fs.writeFileSync(path.join(scooterDir, 'bridge.env'), 'OWNER_NUMBER=+919812345678\n', { mode: 0o600 })
    fs.writeFileSync(path.join(scooterDir, 'runner.env'), 'OPENROUTER_API_KEY=sk-or-v1-test\n', { mode: 0o600 })
  }

  fs.writeFileSync(stateFile, JSON.stringify(dockerState))
  writeFakeDocker(binDir, logFile, stateFile)
  writeFakeGetent(binDir, kvmGid)

  const setState = patch => {
    const current = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    fs.writeFileSync(stateFile, JSON.stringify({ ...current, ...patch }))
  }

  const calls = () => {
    if (!fs.existsSync(logFile)) return []
    return fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
  }

  const clearCalls = () => fs.rmSync(logFile, { force: true })

  const baseEnv = {
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: root,
    USER: 'tester',
    SCOOTER_DIR: scooterDir,
  }

  async function runCli(argv, opts = {}) {
    let out = ''
    let err = ''
    const code = await main(argv, {
      env: { ...baseEnv, ...(opts.env ?? {}) },
      cwd: opts.cwd ?? callerCwd,
      stdout: { write: chunk => (out += chunk) },
      stderr: { write: chunk => (err += chunk) },
      stdinIsTTY: opts.stdinIsTTY ?? false,
      signal: opts.signal ?? null,
      clock: opts.clock ?? { now: () => Date.UTC(2026, 10, 9, 15, 0, 0) },
      kvmDevice: opts.kvmDevice ?? '/dev/null',
      subuidPath: opts.subuidPath ?? path.join(root, 'subuid'),
    })
    return { code, out, err }
  }

  return { root, scooterDir, binDir, callerCwd, baseEnv, runCli, setState, calls, clearCalls, logFile, stateFile }
}

// ---------------------------------------------------------------------------------------------
// Unit tests: Docker helpers & env hygiene

test('host docker: safeDockerEnv strips COMPOSE_* and Scooter secrets while keeping safe host vars', () => {
  const clean = safeDockerEnv({
    PATH: '/usr/bin',
    HOME: '/home/owner',
    USER: 'owner',
    LOGNAME: 'owner',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DOCKER_HOST: 'unix:///run/user/1000/docker.sock',
    DOCKER_CONTEXT: 'rootless',
    DOCKER_CONFIG: '/home/owner/.docker',
    DOCKER_TLS_VERIFY: '1',
    DOCKER_CERT_PATH: '/certs',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C.UTF-8',
    NO_COLOR: '1',
    COLORTERM: 'truecolor',
    HTTP_PROXY: 'http://proxy:8080',
    https_proxy: 'http://proxy:8443',
    NO_PROXY: 'localhost',
    // Stripped:
    COMPOSE_FILE: '/evil/compose.yaml',
    COMPOSE_PROJECT_NAME: 'evil',
    COMPOSE_PROFILES: 'build-image',
    OPENROUTER_API_KEY: 'sk-secret',
    RESTIC_PASSWORD: 'secret-password',
    EMAIL_PASSWORD: 'mail-password',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    B2_ACCOUNT_KEY: 'b2-secret',
    SCOOTER_ENV_DIR: '/tmp/env',
    SCOOTER_DIR: '/tmp/scooter',
    RANDOM_UNRELATED: 'nope',
  })
  assert.equal(clean.PATH, '/usr/bin')
  assert.equal(clean.DOCKER_HOST, 'unix:///run/user/1000/docker.sock')
  assert.equal(clean.LC_ALL, 'C.UTF-8')
  assert.equal(clean.HTTP_PROXY, 'http://proxy:8080')
  assert.equal(clean.https_proxy, 'http://proxy:8443')
  for (const forbidden of [
    'COMPOSE_FILE',
    'COMPOSE_PROJECT_NAME',
    'COMPOSE_PROFILES',
    'OPENROUTER_API_KEY',
    'RESTIC_PASSWORD',
    'EMAIL_PASSWORD',
    'AWS_SECRET_ACCESS_KEY',
    'B2_ACCOUNT_KEY',
    'SCOOTER_ENV_DIR',
    'SCOOTER_DIR',
    'RANDOM_UNRELATED',
  ]) {
    assert.equal(Object.hasOwn(clean, forbidden), false, `${forbidden} must be stripped`)
  }
})

test('host docker: parseComposePs handles empty output, NDJSON, JSON array, and state helpers', () => {
  assert.equal(parseComposePs('').size, 0)
  assert.equal(parseComposePs('   \n').size, 0)

  const ndjson = parseComposePs(
    '{"Service":"bridge","State":"running","Status":"Up 2m","Health":""}\n' +
      '{"Service":"runner","State":"exited","Status":"Exited (0) 5s ago","Health":""}\n',
  )
  assert.equal(ndjson.get('bridge').state, 'running')
  assert.equal(ndjson.get('runner').state, 'exited')
  assert.equal(isActiveState(ndjson.get('bridge')), true)
  assert.equal(isActiveState(ndjson.get('runner')), false)
  assert.equal(isActiveState(undefined), false)
  assert.equal(isActiveState({ state: 'restarting' }), true)
  assert.equal(isActiveState({ state: 'paused' }), true)
  assert.equal(formatContainerState(undefined), 'not created')
  assert.equal(formatContainerState({ state: 'exited' }), 'stopped')
  assert.equal(formatContainerState({ state: 'running' }), 'running')
  assert.equal(formatContainerState({ state: 'restarting' }), 'restarting')

  const array = parseComposePs('[{"Service":"bridge","State":"restarting","Status":"Restarting"}]')
  assert.equal(array.get('bridge').state, 'restarting')
  assert.equal(isActiveState(array.get('bridge')), true)
})

test('host docker: parseRootless detects rootless mode in JSON array or comma-delimited entries', () => {
  assert.equal(parseRootless('["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]'), true)
  assert.equal(parseRootless('["name=seccomp,profile=builtin,name=rootless"]'), true)
  assert.equal(parseRootless('["name=seccomp,profile=builtin","name=apparmor"]'), false)
  assert.equal(parseRootless('null'), false)
  assert.equal(parseRootless(''), false)
})

// ---------------------------------------------------------------------------------------------
// Unit tests: strict validators (injection, traversal, read-only git)

test('host validate: strict validation rejects option injection, path traversal, and invalid inputs', t => {
  assert.deepEqual(validateServices([]), [])
  assert.deepEqual(validateServices(['bridge', 'runner']), ['bridge', 'runner'])
  assert.throws(() => validateServices(['build-image']), /unknown service/)
  assert.throws(() => validateServices(['--all']), /unknown service/)
  assert.throws(() => validateServices(['bridge', 'bridge']), /given twice/)

  assert.equal(validateAgent('lifelog'), 'lifelog')
  assert.equal(validateAgent('lifelog-try-2'), 'lifelog-try-2')
  for (const bad of ['../bridge', 'bridge', 'runner', '-lifelog', 'LifeLog', 'a/b', '']) {
    assert.throws(() => validateAgent(bad), /invalid agent name/, bad)
  }

  assert.equal(validateJobId('20261123T101500123-0001'), '20261123T101500123-0001')
  assert.equal(validateJobId('20261123T101500123-12345'), '20261123T101500123-12345')
  for (const bad of ['../../state.json', '20261123T101500123-0001.json', '-flag', '20261123T101500123-01', 'abc']) {
    assert.throws(() => validateJobId(bad), /invalid job ID/, bad)
  }

  assert.equal(validateSnapshotId('latest'), 'latest')
  assert.equal(validateSnapshotId('1a2b3c4d'), '1a2b3c4d')
  for (const bad of ['-flag', '--force', '1234567', '1A2B3C4D', '../etc', 'latest;id']) {
    assert.throws(() => validateSnapshotId(bad), /invalid snapshot ID/, bad)
  }

  assert.equal(validatePhone('+919812345678'), '+919812345678')
  assert.equal(validatePhone('91 98123 45678'), '91 98123 45678')
  for (const bad of ['-919812345678', '--help', '123', '+0123456789', 'abc', '+919812345678\n']) {
    assert.throws(() => validatePhone(bad), /invalid --phone/, bad)
  }

  assert.equal(validateTail('all'), 'all')
  assert.equal(validateTail('50'), '50')
  for (const bad of ['0', '-5', '1.5', 'abc', '']) {
    assert.throws(() => validateTail(bad), /invalid --tail/, bad)
  }

  assert.equal(validateSince('10m'), '10m')
  assert.equal(validateSince('2026-11-09T00:00:00Z'), '2026-11-09T00:00:00Z')
  for (const bad of ['', '   ', '-10m', '--follow', '10m\n']) {
    assert.throws(() => validateSince(bad), /invalid --since/, bad)
  }

  assert.equal(validateDate('2026-11-09'), '2026-11-09')
  for (const bad of ['../../bridge/state.json', '2026-02-30', '-2026-11-09', '2026/11/09']) {
    assert.throws(() => validateDate(bad), /invalid date/, bad)
  }

  assert.equal(validateFrom('2026-11-09'), '2026-11-09')
  assert.equal(validateFrom('812'), '812')
  for (const bad of ['0', '-5', '2026-02-30', '--empty', 'abc']) {
    assert.throws(() => validateFrom(bad), /invalid --from/, bad)
  }

  assert.deepEqual(validateSkillNames(['expenses', 'runs']), ['expenses', 'runs'])
  assert.throws(() => validateSkillNames(['-bad']), /invalid skill name/)
  assert.throws(() => validateSkillNames(['../etc']), /invalid skill name/)
  assert.throws(() => validateSkillNames(['runs', 'runs']), /twice/)

  assert.deepEqual(validateWritePaths(['agents/lifelog/views/books.csv']), ['agents/lifelog/views/books.csv'])
  for (const bad of [['-flag'], ['/abs/path'], ['agents/../bridge'], ['a\\b']]) {
    assert.throws(() => validateWritePaths(bad), /invalid --writes/, JSON.stringify(bad))
  }

  // Output directory checks
  const dir = makeTestDir(t)
  const fresh = path.join(dir, 'fresh')
  assert.equal(validateHostOutputDir(fresh, dir), fresh)
  const empty = path.join(dir, 'empty')
  fs.mkdirSync(empty)
  assert.equal(validateHostOutputDir(empty, dir), empty)
  const full = path.join(dir, 'full')
  fs.mkdirSync(full)
  fs.writeFileSync(path.join(full, 'a.txt'), 'x')
  assert.throws(() => validateHostOutputDir(full, dir), /not empty/)
  const file = path.join(dir, 'file.txt')
  fs.writeFileSync(file, 'x')
  assert.throws(() => validateHostOutputDir(file, dir), /not a directory/)
  assert.throws(() => validateHostOutputDir(path.join(file, 'sub'), dir), /is not a directory/)
  const link = path.join(dir, 'link')
  fs.symlinkSync(empty, link)
  assert.throws(() => validateHostOutputDir(link, dir), /symbolic link/)
})

test('host validate: history git validation allows read-only subcommands and blocks all mutations/flags', () => {
  assert.deepEqual(validateHistoryGitArgs([]), ['log', '--stat'])
  for (const ok of [
    ['log', '--stat'],
    ['log', '-n', '5', '--oneline'],
    ['show', 'HEAD'],
    ['diff', 'HEAD~1', 'HEAD'],
    ['status', '--short'],
    ['cat-file', 'tag', 'before-backfill-20261123T101500123-0001'],
    ['tag'],
    ['tag', '-l', 'before-backfill-*'],
    ['tag', '--list', '--sort=-creatordate'],
    ['rev-parse', 'HEAD'],
    ['shortlog', '-sn'],
  ]) {
    assert.deepEqual(validateHistoryGitArgs(ok), ok, JSON.stringify(ok))
  }

  for (const bad of [
    ['reset', '--hard', 'HEAD~1'],
    ['commit', '-m', 'x'],
    ['config', 'user.name', 'evil'],
    ['checkout', 'HEAD'],
    ['clean', '-fd'],
    ['-c', 'core.pager=sh', 'log'],
    ['--config-env=foo=bar', 'log'],
    ['-C', '/etc', 'status'],
    ['log', '-c', 'core.pager=sh'],
    ['log', '-ccore.pager=sh'],
    ['log', '--output=/tmp/evil'],
    ['diff', '--output', '/tmp/evil'],
    ['diff', '--ext-diff'],
    ['diff', '--no-index', '/etc/passwd', '/etc/hosts'],
    ['show', '--textconv', 'HEAD'],
    ['log', '--exec=sh'],
    ['cat-file', '--filters', 'HEAD:views/expenses.csv'],
    ['tag', 'new-tag'],
    ['tag', '-d', 'before-backfill-20261123T101500123-0001'],
    ['tag', '--delete', 'v1'],
    ['tag', '-a', 'v1', '-m', 'msg'],
    ['tag', '-f', 'v1'],
    ['tag', '-lf', 'v1'],
    ['tag', '-v', 'v1'],
  ]) {
    assert.throws(() => validateHistoryGitArgs(bad), /not allowed/, JSON.stringify(bad))
  }
})

// ---------------------------------------------------------------------------------------------
// Env file validation & zero secret leakage

test('host init: env file validation catches missing, symlink, bad mode, syntax, unknown/wrong-side keys without leaking values', t => {
  const dir = makeTestDir(t)
  const secret = 'TOP_SECRET_VALUE_XYZ_987654'

  // Missing
  const missing = validateEnvFile(dir, 'bridge')
  assert.equal(missing.ok, false)
  assert.match(missing.problems[0], /bridge\.env is missing.*scooter init/)

  // Symlink
  const realFile = path.join(dir, 'real.env')
  fs.writeFileSync(realFile, `OWNER_NUMBER=${secret}\n`, { mode: 0o600 })
  fs.symlinkSync(realFile, path.join(dir, 'bridge.env'))
  const sym = validateEnvFile(dir, 'bridge')
  assert.equal(sym.ok, false)
  assert.match(sym.problems[0], /symbolic link/)
  assert.ok(!sym.problems.join('\n').includes(secret))
  fs.unlinkSync(path.join(dir, 'bridge.env'))

  // Directory
  fs.mkdirSync(path.join(dir, 'bridge.env'))
  const notFile = validateEnvFile(dir, 'bridge')
  assert.equal(notFile.ok, false)
  assert.match(notFile.problems[0], /isn't a regular file/)
  fs.rmdirSync(path.join(dir, 'bridge.env'))

  // Mode 0644 + syntax error + unknown key + wrong-side key — NEVER leaks secret values!
  const bFile = path.join(dir, 'bridge.env')
  fs.writeFileSync(
    bFile,
    `OWNER_NUMBER=+919812345678\n` +
      `RESTIC_PASSWORD=pa$$${secret}\n` +
      `EMAIL_IMAP_HOTS=${secret}\n` +
      `OPENROUTER_API_KEY=${secret}\n`,
    { mode: 0o644 },
  )
  const bad = validateEnvFile(dir, 'bridge')
  assert.equal(bad.ok, false)
  const text = bad.problems.join('\n')
  assert.match(text, /mode 0644/)
  assert.match(text, /line 2: RESTIC_PASSWORD:.*single quotes/)
  assert.match(text, /EMAIL_IMAP_HOTS isn't one of the bridge's settings/)
  assert.match(text, /OPENROUTER_API_KEY isn't one of the bridge's settings; it belongs in runner\.env/)
  assert.equal(text.includes(secret), false, 'secret values must never be printed')

  // Valid mode 0600
  fs.writeFileSync(bFile, `OWNER_NUMBER=+919812345678\nRESTIC_PASSWORD='${secret}'\n`)
  fs.chmodSync(bFile, 0o600)
  const good = validateEnvFile(dir, 'bridge')
  assert.equal(good.ok, true)
  assert.deepEqual(good.problems, [])
})

// ---------------------------------------------------------------------------------------------
// Help, usage, symlink invocation, and SCOOTER_DIR override

test('host cli: help, usage, unknown commands, and views import absence', async t => {
  const { runCli, calls } = makeHostEnv(t)

  for (const argv of [['--help'], ['-h'], ['help'], ['help', 'backfill'], ['backfill', '--help']]) {
    const res = await runCli(argv)
    assert.equal(res.code, 0, JSON.stringify(argv))
    assert.equal(res.err, '')
    assert.ok(res.out.length > 0)
  }
  const helpOut = (await runCli(['help'])).out
  for (const heading of ['Setup & lifecycle:', 'Status, diagnostics & channels:', 'Backups & restore:', 'Backfills:', 'Data inspection:']) {
    assert.ok(helpOut.includes(heading), `missing heading ${heading}`)
  }
  assert.equal(helpOut.includes('views import'), false)

  // Empty argv -> usage on stderr, exit 2
  const empty = await runCli([])
  assert.equal(empty.code, 2)
  assert.equal(empty.out, '')
  assert.match(empty.err, /^Usage: scooter/)

  // Unknown command, views without subcommand, views import, help unknown -> exit 2
  for (const bad of [['frobnicate'], ['views'], ['views', 'import', './x'], ['help', 'frobnicate'], ['status', 'extra'], ['doctor', 'extra'], ['init', 'extra'], ['build', 'extra'], ['build-image', 'extra'], ['backup', 'extra']]) {
    const res = await runCli(bad)
    assert.equal(res.code, 2, `expected exit 2 for ${JSON.stringify(bad)}, got ${res.code}`)
  }
  assert.equal(calls().length, 0)
})

test('host cli: symlink invocation from another CWD and SCOOTER_DIR override', async t => {
  const { root, scooterDir, binDir, calls } = makeHostEnv(t)
  // Executable permission on src/host/cli.mjs
  assert.ok(fs.statSync(HOST_CLI).mode & 0o111, 'src/host/cli.mjs must be executable')

  // Symlink in an unrelated folder, invoked from a completely different working directory
  const linkDir = path.join(root, 'somewhere-bin')
  const otherCwd = path.join(root, 'elsewhere-cwd')
  fs.mkdirSync(linkDir)
  fs.mkdirSync(otherCwd)
  const link = path.join(linkDir, 'scooter')
  fs.symlinkSync(HOST_CLI, link)

  // 1. Without SCOOTER_DIR, resolves via realpath to REPO_ROOT and runs `docker compose stop`
  const viaSymlink = await exec(link, ['stop'], {
    cwd: otherCwd,
    env: {
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: root,
      COMPOSE_FILE: '/stray/bad.yaml',
      COMPOSE_PROJECT_NAME: 'stray-project',
      OPENROUTER_API_KEY: 'sk-caller-secret',
    },
  })
  assert.equal(viaSymlink.stderr, '')
  const recorded = calls()
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].cwd, fs.realpathSync(REPO_ROOT))
  assert.deepEqual(recorded[0].args, ['compose', '--project-directory', fs.realpathSync(REPO_ROOT), 'stop'])
  assert.equal(recorded[0].env.COMPOSE_FILE, undefined)
  assert.equal(recorded[0].env.COMPOSE_PROJECT_NAME, undefined)
  assert.equal(recorded[0].env.OPENROUTER_API_KEY, undefined)

  // 2. With SCOOTER_DIR pointing to our custom folder
  await exec(link, ['stop', 'runner'], {
    cwd: otherCwd,
    env: {
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: root,
      SCOOTER_DIR: scooterDir,
    },
  })
  assert.equal(calls().at(-1).cwd, scooterDir)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'stop', 'runner'])

  // 3. SCOOTER_DIR missing compose.yaml refuses with exit 2
  const emptyDir = path.join(root, 'not-scooter')
  fs.mkdirSync(emptyDir)
  await assert.rejects(
    exec(link, ['stop'], {
      cwd: otherCwd,
      env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, HOME: root, SCOOTER_DIR: emptyDir },
    }),
    error => error.code === 2 && /compose\.yaml not found/.test(error.stderr),
  )

  // Unit check of resolveScooterDir
  assert.equal(resolveScooterDir({ env: { SCOOTER_DIR: './rel' }, cwd: root }), path.join(root, 'rel'))
})

// ---------------------------------------------------------------------------------------------
// `scooter init`

test('host cli: init creates env files (0600) and .env for rootful KVM and never overwrites existing files', async t => {
  const { scooterDir, runCli } = makeHostEnv(t, { withEnvFiles: false, kvmGid: 109 })
  const res = await runCli(['init'], { kvmDevice: '/dev/null' })
  assert.equal(res.code, 0, res.err)
  assert.equal(fs.statSync(path.join(scooterDir, 'bridge.env')).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(scooterDir, 'runner.env')).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(path.join(scooterDir, '.env'), 'utf8'), 'COMPOSE_FILE=compose.yaml:compose.kvm.yaml\nKVM_GID=109\n')
  assert.match(res.out, /scooter build/)
  assert.doesNotMatch(res.out, /docker compose/)

  // Re-running init NEVER overwrites customized env files or .env
  fs.writeFileSync(path.join(scooterDir, 'bridge.env'), 'OWNER_NUMBER=+919999999999\n', { mode: 0o600 })
  fs.writeFileSync(path.join(scooterDir, '.env'), 'COMPOSE_FILE=compose.yaml\n', { mode: 0o600 })
  const rerun = await runCli(['init'], { kvmDevice: '/dev/null' })
  assert.equal(rerun.code, 0, rerun.err)
  assert.equal(fs.readFileSync(path.join(scooterDir, 'bridge.env'), 'utf8'), 'OWNER_NUMBER=+919999999999\n')
  assert.equal(fs.readFileSync(path.join(scooterDir, '.env'), 'utf8'), 'COMPOSE_FILE=compose.yaml\n')
  assert.match(rerun.out, /Kept existing bridge\.env/)
  assert.match(rerun.out, /kept existing \.env/i)
})

test('host cli: init configures rootless KVM with udev instructions, emulation without /dev/kvm, and refuses symlinks or missing Docker', async t => {
  // 1. Rootless Docker + /dev/kvm + /etc/subuid lookup
  await t.test('rootless KVM', async st => {
    const { root, scooterDir, runCli } = makeHostEnv(st, {
      withEnvFiles: false,
      dockerState: { info: { stdout: '["name=seccomp,profile=builtin","name=rootless"]\n', code: 0 } },
    })
    const subuid = path.join(root, 'subuid')
    fs.writeFileSync(subuid, 'other:100000:65536\ntester:165536:65536\n')
    assert.equal(hostUidFromSubuid(10002, { user: 'tester', subuidPath: subuid }), 175537)

    const res = await runCli(['init'], { kvmDevice: '/dev/null', subuidPath: subuid })
    assert.equal(res.code, 0, res.err)
    assert.equal(fs.readFileSync(path.join(scooterDir, '.env'), 'utf8'), 'COMPOSE_FILE=compose.yaml:compose.kvm-rootless.yaml\n')
    assert.match(res.out, /setfacl -m u:175537:rw \$devnode/)
    assert.match(res.out, /99-scooter-kvm\.rules/)
    assert.doesNotMatch(res.out, /docker compose/)
  })

  // 2. No /dev/kvm -> emulation note, no .env written
  await t.test('no /dev/kvm emulation note', async st => {
    const { root, scooterDir, runCli } = makeHostEnv(st, { withEnvFiles: false })
    const res = await runCli(['init'], { kvmDevice: path.join(root, 'no-kvm') })
    assert.equal(res.code, 0, res.err)
    assert.equal(fs.existsSync(path.join(scooterDir, '.env')), false)
    assert.match(res.out, /emulation/)
  })

  // 3. Symlink at bridge.env -> refused, target untouched
  await t.test('refuses symlink at env file', async st => {
    const { root, scooterDir, runCli } = makeHostEnv(st, { withEnvFiles: false })
    const victim = path.join(root, 'victim.txt')
    fs.writeFileSync(victim, 'untouched\n')
    fs.symlinkSync(victim, path.join(scooterDir, 'bridge.env'))
    const res = await runCli(['init'])
    assert.equal(res.code, 2)
    assert.match(res.err, /symbolic link/)
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched\n')
  })

  // 4. Missing Docker -> exit 2
  await t.test('refuses when Docker is missing', async st => {
    const { root, runCli } = makeHostEnv(st, { withEnvFiles: false })
    const emptyBin = path.join(root, 'empty-bin')
    fs.mkdirSync(emptyBin)
    const res = await runCli(['init'], { env: { PATH: emptyBin } })
    assert.equal(res.code, 2)
    assert.match(res.err, /Docker isn't installed/)
  })
})

// ---------------------------------------------------------------------------------------------
// Lifecycle commands: build, build-image, start, stop, restart, logs

test('host cli: build, build-image refusal while runner is active, start, stop, restart, logs', async t => {
  const { scooterDir, runCli, setState, calls, clearCalls } = makeHostEnv(t)

  // build works even when env files are absent (per Fact 1)
  fs.rmSync(path.join(scooterDir, 'bridge.env'))
  assert.equal((await runCli(['build'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'build'])
  fs.writeFileSync(path.join(scooterDir, 'bridge.env'), 'OWNER_NUMBER=+919812345678\n', { mode: 0o600 })

  // build-image refuses while runner is running, restarting, or paused
  for (const state of ['running', 'restarting', 'paused']) {
    clearCalls()
    setState({ ps: { stdout: JSON.stringify({ Service: 'runner', State: state }) + '\n', code: 0 } })
    const res = await runCli(['build-image'])
    assert.equal(res.code, 2, state)
    assert.match(res.err, /scooter stop runner/)
    assert.equal(calls().length, 1, 'must not call compose run when refused')
  }

  // build-image fails closed when docker compose ps fails
  clearCalls()
  setState({ ps: { stdout: '', stderr: 'daemon down\n', code: 1 } })
  assert.equal((await runCli(['build-image'])).code, 1)
  assert.equal(calls().length, 1)

  // build-image succeeds when runner is stopped (even while bridge is running)
  clearCalls()
  setState({
    ps: {
      stdout: '{"Service":"bridge","State":"running"}\n{"Service":"runner","State":"exited"}\n',
      code: 0,
    },
  })
  assert.equal((await runCli(['build-image'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '-T', '--rm', 'build-image'])

  // start & restart validate env files; restart uses `up -d --force-recreate`
  clearCalls()
  assert.equal((await runCli(['start'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'up', '-d'])
  assert.equal((await runCli(['start', 'bridge'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'up', '-d', 'bridge'])
  assert.equal((await runCli(['restart', 'runner'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'up', '-d', '--force-recreate', 'runner'])

  // start/restart refuse invalid env file; stop still works with broken env file
  fs.writeFileSync(path.join(scooterDir, 'runner.env'), 'OPENROUTER_API_KEY=bad$secret\n', { mode: 0o600 })
  clearCalls()
  const badStart = await runCli(['start', 'runner'])
  assert.equal(badStart.code, 2)
  assert.equal(badStart.err.includes('bad$secret'), false)
  assert.equal(calls().length, 0)
  // Bridge-only start still succeeds when only runner.env is broken!
  assert.equal((await runCli(['start', 'bridge'])).code, 0)
  assert.equal((await runCli(['stop', 'runner'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'stop', 'runner'])
  fs.writeFileSync(path.join(scooterDir, 'runner.env'), 'OPENROUTER_API_KEY=sk-ok\n', { mode: 0o600 })

  // logs
  clearCalls()
  assert.equal((await runCli(['logs', '-f', '--tail', '50', '--since', '10m', 'bridge'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'logs', '-f', '--tail', '50', '--since', '10m', 'bridge'])
  assert.equal((await runCli(['logs', '--tail', 'all'])).code, 0)
  assert.equal((await runCli(['logs', '--tail', '0'])).code, 2)
  assert.equal((await runCli(['logs', '--tail', '-1'])).code, 2)
  assert.equal((await runCli(['logs', '--since', '-bad'])).code, 2)
  assert.equal((await runCli(['logs', 'unknown'])).code, 2)
})

// ---------------------------------------------------------------------------------------------
// Status, doctor, pair, email-check

test('host cli: status, doctor, pair (TTY vs non-TTY), and email-check', async t => {
  const { scooterDir, runCli, setState, calls, clearCalls } = makeHostEnv(t)

  // status: not created, then mixed running/restarting
  setState({ ps: { stdout: '', code: 0 }, run: { stdout: 'Bridge: never started\n', code: 0 } })
  const st0 = await runCli(['status'])
  assert.equal(st0.code, 0)
  assert.match(st0.out, /^Containers: bridge: not created, runner: not created\n/)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '-T', '--rm', '--no-deps', 'bridge', 'status'])

  setState({ ps: { stdout: '{"Service":"bridge","State":"running"}\n{"Service":"runner","State":"restarting"}\n', code: 0 } })
  const st1 = await runCli(['status'])
  assert.equal(st1.code, 0)
  assert.match(st1.out, /^Containers: bridge: running, runner: restarting\n/)

  // doctor: all ok -> exit 0
  clearCalls()
  setState({ run: { stdout: 'ok    config: valid\n', code: 0 } })
  const docOk = await runCli(['doctor'])
  assert.equal(docOk.code, 0)
  assert.match(docOk.out, /ok    Docker:/)
  assert.match(docOk.out, /ok    bridge\.env:/)
  assert.match(docOk.out, /ok    runner\.env:/)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '-T', '--rm', '--no-deps', 'runner', 'doctor'])

  // doctor: host bridge.env fails mode 0644 -> still exits 1 even when runner doctor exits 0
  fs.chmodSync(path.join(scooterDir, 'bridge.env'), 0o644)
  const docBadMode = await runCli(['doctor'])
  assert.equal(docBadMode.code, 1)
  assert.match(docBadMode.out, /fail  bridge\.env:.*mode 0644/)
  fs.chmodSync(path.join(scooterDir, 'bridge.env'), 0o600)

  // doctor: runner.env missing -> skips container call, exits 1
  fs.rmSync(path.join(scooterDir, 'runner.env'))
  clearCalls()
  const docNoRunner = await runCli(['doctor'])
  assert.equal(docNoRunner.code, 1)
  assert.match(docNoRunner.out, /fail  runner\.env:.*missing/)
  assert.equal(calls().some(c => c.args.includes('run')), false)
  fs.writeFileSync(path.join(scooterDir, 'runner.env'), 'OPENROUTER_API_KEY=sk-ok\n', { mode: 0o600 })

  // pair: TTY omits -T, non-TTY adds -T; validates --phone
  clearCalls()
  assert.equal((await runCli(['pair'], { stdinIsTTY: true })).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '--rm', '--no-deps', 'bridge', 'pair'])
  assert.equal((await runCli(['pair', '--phone', '+919812345678'], { stdinIsTTY: false })).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '-T', '--rm', '--no-deps', 'bridge', 'pair', '--phone', '+919812345678'])
  assert.equal((await runCli(['pair', '--phone', '-919812345678'])).code, 2)
  assert.equal((await runCli(['pair', '--unknown'])).code, 2)

  // email-check
  clearCalls()
  assert.equal((await runCli(['email-check'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '-T', '--rm', '--no-deps', 'bridge', 'email-check'])
})

// ---------------------------------------------------------------------------------------------
// Backups & restore (including --to cleanup on success, failure, and SIGINT/SIGTERM)

test('host cli: backup-init, backup, snapshots, check, live restore refusal, and restore --to with cleanup', async t => {
  const { root, scooterDir, runCli, setState, calls, clearCalls } = makeHostEnv(t)

  for (const cmd of ['backup-init', 'snapshots', 'check']) {
    clearCalls()
    assert.equal((await runCli([cmd])).code, 0, cmd)
    assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '-T', '--rm', '--no-deps', 'bridge', cmd])
  }

  // backup refuses unless bridge is running
  for (const psOut of ['', '{"Service":"bridge","State":"exited"}\n', '{"Service":"bridge","State":"restarting"}\n']) {
    setState({ ps: { stdout: psOut, code: 0 } })
    const res = await runCli(['backup'])
    assert.equal(res.code, 2)
    assert.match(res.err, /scooter start bridge/)
  }
  setState({ ps: { stdout: '{"Service":"bridge","State":"running"}\n', code: 0 } })
  clearCalls()
  const bk = await runCli(['backup'])
  assert.equal(bk.code, 0)
  assert.match(bk.out, /Signalled bridge/)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'kill', '-s', 'SIGUSR1', 'bridge'])

  // live restore refuses while bridge or runner is active
  for (const psOut of [
    '{"Service":"bridge","State":"running"}\n',
    '{"Service":"runner","State":"running"}\n',
    '{"Service":"runner","State":"restarting"}\n',
    '{"Service":"bridge","State":"running"}\n{"Service":"runner","State":"running"}\n',
  ]) {
    clearCalls()
    setState({ ps: { stdout: psOut, code: 0 } })
    const res = await runCli(['restore'])
    assert.equal(res.code, 2)
    assert.match(res.err, /scooter stop/)
    assert.equal(calls().length, 1)
  }

  // live restore works when both stopped
  setState({ ps: { stdout: '{"Service":"bridge","State":"exited"}\n{"Service":"runner","State":"exited"}\n', code: 0 } })
  clearCalls()
  assert.equal((await runCli(['restore', '1a2b3c4d', '--force'])).code, 0)
  assert.deepEqual(calls().at(-1).args, ['compose', '--project-directory', scooterDir, 'run', '-T', '--rm', '--no-deps', 'bridge', 'restore', '1a2b3c4d', '--force'])
  assert.equal((await runCli(['restore', '-evil'])).code, 2)

  // restore --to: allowed while BOTH services are running; refuses --force and non-empty dir
  setState({ ps: { stdout: '{"Service":"bridge","State":"running"}\n{"Service":"runner","State":"running"}\n', code: 0 } })
  assert.equal((await runCli(['restore', '--to', path.join(root, 'out'), '--force'])).code, 2)

  const nonEmpty = path.join(root, 'nonempty')
  fs.mkdirSync(nonEmpty)
  fs.writeFileSync(path.join(nonEmpty, 'keep.txt'), 'data')
  assert.equal((await runCli(['restore', '--to', nonEmpty])).code, 2)

  // restore --to succeeds into non-existent dir AND always removes container
  clearCalls()
  const dest = path.join(root, 'restored-out')
  const rTo = await runCli(['restore', '1a2b3c4d', '--to', dest])
  assert.equal(rTo.code, 0, rTo.err)
  assert.ok(fs.existsSync(path.join(dest, 'copied.txt')))
  const rCalls = calls()
  const runCall = rCalls.find(c => c.args.includes('run'))
  const cpCall = rCalls.find(c => c.args[0] === 'cp')
  const rmCall = rCalls.find(c => c.args[0] === 'rm')
  assert.ok(runCall && cpCall && rmCall)
  const nameIdx = runCall.args.indexOf('--name')
  const cname = runCall.args[nameIdx + 1]
  assert.match(cname, /^scooter-restore-\d+-[0-9a-f]{8}$/)
  assert.ok(runCall.args.includes('RESTORE_TARGET=/tmp/restore'))
  assert.equal(cpCall.args[1], `${cname}:/tmp/restore/.`)
  assert.equal(cpCall.args[2], dest)
  assert.deepEqual(rmCall.args, ['rm', '-f', cname])

  // restore --to removes container even when restore fails or docker cp fails
  clearCalls()
  setState({ run: { code: 1, stderr: 'restic failed\n' } })
  const destFail1 = path.join(root, 'restored-fail-1')
  assert.equal((await runCli(['restore', '--to', destFail1])).code, 1)
  assert.equal(calls().some(c => c.args[0] === 'rm' && c.args[1] === '-f'), true, 'container must be removed on run failure')

  clearCalls()
  setState({ run: { code: 0 }, cp: { code: 1, stderr: 'cp error\n' } })
  const destFail2 = path.join(root, 'restored-fail-2')
  assert.equal((await runCli(['restore', '--to', destFail2])).code, 1)
  assert.equal(calls().some(c => c.args[0] === 'rm' && c.args[1] === '-f'), true, 'container must be removed on cp failure')
})

// ---------------------------------------------------------------------------------------------
// Backfill: enqueue (with transparent host file mapping), list, cancel, rollback, clean

test('host cli: backfill enqueue maps /config, host inside ./config, and external host files safely', async t => {
  const { root, scooterDir, callerCwd, runCli, calls, clearCalls } = makeHostEnv(t)

  // 1. In-container /config/... passes through with no -v
  assert.equal(
    (await runCli(['backfill', 'lifelog', '--skills', 'expenses', '--writes', 'agents/lifelog/views/expenses.csv', '--prompt', '/config/prompts/books-backfill.md', '--from', '2026-11-01'])).code,
    0,
  )
  let last = calls().at(-1).args
  assert.equal(last.includes('-v'), false)
  assert.deepEqual(last.slice(last.indexOf('runner')), [
    'runner',
    'backfill',
    'lifelog',
    '--from',
    '2026-11-01',
    '--skills',
    'expenses',
    '--writes',
    'agents/lifelog/views/expenses.csv',
    '--prompt',
    '/config/prompts/books-backfill.md',
  ])

  // Refuses /config traversal
  assert.equal((await runCli(['backfill', 'lifelog', '--prompt', '/config/../etc/passwd'])).code, 2)

  // 2. Host path inside <scooterDir>/config maps to /config/<rel> with no -v
  clearCalls()
  const insideRel = path.relative(callerCwd, path.join(scooterDir, 'config', 'prompts', 'books-backfill.md'))
  assert.equal((await runCli(['backfill', 'lifelog', '--prompt', insideRel])).code, 0)
  last = calls().at(-1).args
  assert.equal(last.includes('-v'), false)
  assert.equal(last.at(-1), '/config/prompts/books-backfill.md')

  // 3. External host file outside ./config is validated for o+r and bind-mounted :ro
  const extPrompt = path.join(root, 'external-prompt.md')
  fs.writeFileSync(extPrompt, 'External prompt\n', { mode: 0o600 })
  assert.equal((await runCli(['backfill', 'lifelog', '--prompt', extPrompt])).code, 2, 'must refuse missing o+r')
  fs.chmodSync(extPrompt, 0o644)
  clearCalls()
  assert.equal((await runCli(['backfill', 'lifelog', '--prompt', extPrompt, '--empty', '--hold-live'])).code, 0)
  last = calls().at(-1).args
  const vIdx = last.indexOf('-v')
  assert.notEqual(vIdx, -1)
  assert.equal(last[vIdx + 1], `${fs.realpathSync(extPrompt)}:/tmp/scooter-input-1:ro`)
  assert.equal(last.at(-1), '/tmp/scooter-input-1')

  // External host file with ':' in path refused (prevents Docker -v option injection)
  const colonFile = path.join(root, 'bad:name.md')
  fs.writeFileSync(colonFile, 'x\n', { mode: 0o644 })
  assert.equal((await runCli(['backfill', 'lifelog', '--prompt', colonFile])).code, 2)

  // 4. --agent-file: host inside ./config vs external; refuses conflicting flags
  const extAgent = path.join(root, 'try-agent.yaml')
  fs.writeFileSync(extAgent, 'agents:\n  lifelog-try: {}\n', { mode: 0o644 })
  clearCalls()
  assert.equal((await runCli(['backfill', '--agent-file', extAgent, '--from', '100'])).code, 0)
  last = calls().at(-1).args
  assert.equal(last[last.indexOf('-v') + 1], `${fs.realpathSync(extAgent)}:/tmp/scooter-input-1:ro`)
  assert.deepEqual(last.slice(last.indexOf('runner')), ['runner', 'backfill', '--agent-file', '/tmp/scooter-input-1', '--from', '100'])

  assert.equal((await runCli(['backfill', 'lifelog', '--agent-file', extAgent])).code, 2)
  assert.equal((await runCli(['backfill', '--agent-file', extAgent, '--empty'])).code, 2)
  assert.equal((await runCli(['backfill'])).code, 2)
})

test('host cli: backfill list, cancel, rollback, and clean safeguards', async t => {
  const { scooterDir, runCli, setState, calls, clearCalls } = makeHostEnv(t)

  // list
  assert.equal((await runCli(['backfill', 'list'])).code, 0)
  assert.equal(calls().at(-1).args.at(-1), 'lifelog')
  assert.equal((await runCli(['backfill', 'list', 'lifelog-try'])).code, 0)
  assert.equal(calls().at(-1).args.at(-1), 'lifelog-try')
  assert.equal((await runCli(['backfill', 'list', '../bridge'])).code, 2)

  // cancel
  clearCalls()
  assert.equal((await runCli(['backfill', 'cancel', '20261123T101500123-0001'])).code, 0)
  assert.deepEqual(calls().at(-1).args.slice(-3), ['--', 'lifelog', '20261123T101500123-0001'])
  assert.equal((await runCli(['backfill', 'cancel', '../../state.json'])).code, 2)
  assert.equal((await runCli(['backfill', 'cancel', '20261123T101500123-0001', '../bridge'])).code, 2)

  // rollback refuses while runner runs or restarts
  for (const state of ['running', 'restarting']) {
    clearCalls()
    setState({ ps: { stdout: JSON.stringify({ Service: 'runner', State: state }) + '\n', code: 0 } })
    const res = await runCli(['backfill', 'rollback', '20261123T101500123-0001'])
    assert.equal(res.code, 2)
    assert.match(res.err, /scooter stop runner/)
    assert.equal(calls().length, 1)
  }
  setState({ ps: { stdout: '{"Service":"runner","State":"exited"}\n', code: 0 } })
  clearCalls()
  assert.equal((await runCli(['backfill', 'rollback', '20261123T101500123-0001', 'lifelog-try'])).code, 0)
  assert.deepEqual(calls().at(-1).args, [
    'compose',
    '--project-directory',
    scooterDir,
    'run',
    '-T',
    '--rm',
    '--no-deps',
    '--entrypoint',
    'git',
    'runner',
    '-C',
    '/data/agents/lifelog-try',
    'reset',
    '--hard',
    'before-backfill-20261123T101500123-0001',
  ])

  // clean refuses configured agent (from config/agents.yaml), refuses when agents.yaml unreadable, refuses when runner active
  const cleanConfigured = await runCli(['backfill', 'clean', 'lifelog'])
  assert.equal(cleanConfigured.code, 2)
  assert.match(cleanConfigured.err, /configured agent "lifelog"/)

  setState({ ps: { stdout: '{"Service":"runner","State":"running"}\n', code: 0 } })
  const cleanRunning = await runCli(['backfill', 'clean', 'lifelog-try'])
  assert.equal(cleanRunning.code, 2)
  assert.match(cleanRunning.err, /scooter stop runner/)

  setState({ ps: { stdout: '{"Service":"runner","State":"exited"}\n', code: 0 } })
  clearCalls()
  assert.equal((await runCli(['backfill', 'clean', 'lifelog-try'])).code, 0)
  assert.equal(calls().at(-1).args.at(-1), 'lifelog-try')

  // Fail closed if agents.yaml is broken or missing
  fs.writeFileSync(path.join(scooterDir, 'config', 'agents.yaml'), 'not: [valid: yaml')
  assert.equal((await runCli(['backfill', 'clean', 'lifelog-try'])).code, 2)
  fs.rmSync(path.join(scooterDir, 'config', 'agents.yaml'))
  assert.equal((await runCli(['backfill', 'clean', 'lifelog-try'])).code, 2)
})

// ---------------------------------------------------------------------------------------------
// Data inspection: views export, history, netlog

test('host cli: views export, history (read-only), and netlog', async t => {
  const { root, scooterDir, runCli, setState, calls, clearCalls } = makeHostEnv(t)

  // views export: success + cleanup, and cleanup on cp failure
  const outDir = path.join(root, 'exported-views')
  const exp = await runCli(['views', 'export', outDir, '--agent', 'lifelog-try'])
  assert.equal(exp.code, 0, exp.err)
  assert.ok(fs.existsSync(path.join(outDir, 'copied.txt')))
  const expCalls = calls()
  const cname = expCalls[0].args[expCalls[0].args.indexOf('--name') + 1]
  assert.match(cname, /^scooter-views-\d+-[0-9a-f]{8}$/)
  assert.equal(expCalls[1].args[0], 'cp')
  assert.equal(expCalls[1].args[1], `${cname}:/data/agents/lifelog-try/views/.`)
  assert.deepEqual(expCalls[2].args, ['rm', '-f', cname])

  // refuses overwriting non-empty dir, symlink, or invalid agent
  assert.equal((await runCli(['views', 'export', outDir])).code, 2)
  assert.equal((await runCli(['views', 'export', path.join(root, 'v2'), '--agent', '../bridge'])).code, 2)

  // cleans up on cp failure
  clearCalls()
  setState({ cp: { code: 1, stderr: 'No such container path\n' } })
  assert.equal((await runCli(['views', 'export', path.join(root, 'v3')])).code, 1)
  assert.equal(calls().some(c => c.args[0] === 'rm' && c.args[1] === '-f'), true)

  // history: default & explicit read-only args, refuses mutations/flags
  clearCalls()
  assert.equal((await runCli(['history'])).code, 0)
  assert.deepEqual(calls().at(-1).args, [
    'compose',
    '--project-directory',
    scooterDir,
    'run',
    '-T',
    '--rm',
    '--no-deps',
    '--entrypoint',
    'git',
    'runner',
    '--no-optional-locks',
    '-C',
    '/data/agents/lifelog',
    'log',
    '--stat',
  ])
  assert.equal((await runCli(['history', '--agent', 'lifelog-try', 'cat-file', 'tag', 'before-backfill-20261123T101500123-0001'])).code, 0)
  for (const bad of [
    ['history', 'reset', '--hard', 'HEAD~1'],
    ['history', '-c', 'core.pager=sh', 'log'],
    ['history', '--', '-c', 'core.pager=sh', 'log'],
    ['history', 'tag', 'evil'],
    ['history', 'tag', '-d', 'v1'],
    ['history', 'diff', '--output=/tmp/x'],
  ]) {
    assert.equal((await runCli(bad)).code, 2, JSON.stringify(bad))
  }

  // netlog: default today UTC (via fake clock 2026-11-09) & explicit date; rejects bad dates
  clearCalls()
  assert.equal((await runCli(['netlog'])).code, 0)
  assert.equal(calls().at(-1).args.at(-1), '2026-11-09')
  assert.equal((await runCli(['netlog', '2026-11-18'])).code, 0)
  assert.equal(calls().at(-1).args.at(-1), '2026-11-18')
  assert.equal((await runCli(['netlog', '../../bridge/state.json'])).code, 2)
  assert.equal((await runCli(['netlog', '2026-02-30'])).code, 2)
})

// ---------------------------------------------------------------------------------------------
// Signal / multi-process cleanup tests (run 20x alone for stability verification)

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`host cli signal: ${sig} mid restore --to always removes temporary container`, async t => {
    const { root, baseEnv, calls, setState } = makeHostEnv(t)
    const readyFile = path.join(root, `ready-restore-${sig}`)
    setState({ run: { delayMs: 30_000, readyFile, code: 0 } })
    const dest = path.join(root, `dest-${sig}`)

    const child = spawn(process.execPath, [HOST_CLI, 'restore', '--to', dest], {
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    atEnd(t, async () => {
      if (child.exitCode === null) child.kill('SIGKILL')
      await exited
    })

    // Wait deterministically until fake docker `run` has started before sending signal.
    const deadline = Date.now() + 10_000
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(fs.existsSync(readyFile), true, 'fake docker run did not start in time')

    child.kill(sig)
    const result = await exited
    assert.notEqual(result.code, 0, `${sig} must exit non-zero`)

    const recorded = calls()
    const runCall = recorded.find(c => c.args.includes('run'))
    const rmCall = recorded.find(c => c.args[0] === 'rm' && c.args[1] === '-f')
    assert.ok(runCall, 'expected compose run call')
    assert.ok(rmCall, `expected docker rm -f cleanup after ${sig}, got calls: ${JSON.stringify(recorded.map(c => c.args))}`)
    const cname = runCall.args[runCall.args.indexOf('--name') + 1]
    assert.equal(rmCall.args[2], cname)
  })

  test(`host cli signal: ${sig} mid views export always removes temporary container`, async t => {
    const { root, baseEnv, calls, setState } = makeHostEnv(t)
    const readyFile = path.join(root, `ready-views-${sig}`)
    setState({ run: { delayMs: 30_000, readyFile, code: 0 } })
    const dest = path.join(root, `views-${sig}`)

    const child = spawn(process.execPath, [HOST_CLI, 'views', 'export', dest], {
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    atEnd(t, async () => {
      if (child.exitCode === null) child.kill('SIGKILL')
      await exited
    })

    const deadline = Date.now() + 10_000
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(fs.existsSync(readyFile), true, 'fake docker run did not start in time')

    child.kill(sig)
    const result = await exited
    assert.notEqual(result.code, 0)

    const recorded = calls()
    const runCall = recorded.find(c => c.args.includes('run'))
    const rmCall = recorded.find(c => c.args[0] === 'rm' && c.args[1] === '-f')
    assert.ok(runCall && rmCall, `expected docker rm -f cleanup after ${sig}`)
    assert.equal(rmCall.args[2], runCall.args[runCall.args.indexOf('--name') + 1])
  })
}

// ---------------------------------------------------------------------------------------------
// Real Docker Compose integration tests (skipped when Docker or cached node image unavailable)

async function realDockerReady() {
  if (isRoot) return 'skip real Docker Compose host test inside root test container'
  if (findProgram('docker') === null) return 'docker is not installed'
  try {
    await exec('docker', ['compose', 'version'])
    await exec('docker', ['image', 'inspect', 'node:24-trixie'])
    return false
  } catch {
    return 'docker daemon or node:24-trixie image is not available'
  }
}

const skipRealDocker = await realDockerReady()

test('host cli real docker: stray COMPOSE_* cleared, .env governs from another CWD, ps parsing, and container helper commands', { skip: skipRealDocker }, async t => {
  const root = makeTestDir(t)
  const project = `scooter-hosttest-${process.pid}-${Date.now().toString(36)}`
  const scooterDir = path.join(root, 'proj')
  const otherCwd = path.join(root, 'other')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(scooterDir, 'config'), { recursive: true })
  fs.mkdirSync(otherCwd, { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'agents', 'lifelog', 'views'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'agents', 'lifelog', 'jobs'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'agents', 'lifelog-try', 'jobs'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'runner', 'log'), { recursive: true })

  fs.writeFileSync(path.join(dataDir, 'agents', 'lifelog', 'views', 'expenses.csv'), 'date,amount\n2026-11-09,100\n')
  fs.writeFileSync(path.join(dataDir, 'agents', 'lifelog', 'jobs', '20261123T101500123-0001.json'), '{"id":"20261123T101500123-0001"}\n')
  fs.writeFileSync(path.join(dataDir, 'agents', 'lifelog-try', 'jobs', '20261123T101500123-0002.json'), '{"id":"20261123T101500123-0002"}\n')
  fs.writeFileSync(path.join(dataDir, 'runner', 'log', '2026-11-09.jsonl'), '{"event":"request","host":"openrouter.ai"}\n')

  fs.writeFileSync(path.join(scooterDir, 'config', 'agents.yaml'), 'agents:\n  lifelog:\n    model: anthropic/claude-sonnet-5.5\n')
  fs.writeFileSync(path.join(scooterDir, 'bridge.env'), 'OWNER_NUMBER=+919812345678\n', { mode: 0o600 })
  fs.writeFileSync(path.join(scooterDir, 'runner.env'), 'OPENROUTER_API_KEY=sk-test\n', { mode: 0o600 })
  fs.writeFileSync(
    path.join(scooterDir, 'compose.yaml'),
    `name: ${project}\nservices:\n  bridge:\n    image: node:24-trixie\n    env_file: bridge.env\n    volumes:\n      - ${dataDir}:/data\n    command: ["node", "-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"]\n  runner:\n    image: node:24-trixie\n    env_file: runner.env\n    volumes:\n      - ${dataDir}:/data\n    command: ["node", "-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"]\n`,
  )
  fs.writeFileSync(
    path.join(scooterDir, 'compose.extra.yaml'),
    'services:\n  runner:\n    environment:\n      SCOOTER_EXTRA_FILE: "loaded"\n',
  )
  fs.writeFileSync(path.join(scooterDir, '.env'), 'COMPOSE_FILE=compose.yaml:compose.extra.yaml\n', { mode: 0o600 })

  const docker = createDocker({
    scooterDir,
    env: {
      ...process.env,
      COMPOSE_FILE: '/nonexistent/stray.yaml',
      COMPOSE_PROJECT_NAME: 'stray-name',
    },
    stdinIsTTY: false,
  })
  atEnd(t, async () => {
    await docker.compose(['down', '-v', '--remove-orphans'], { output: 'capture', useSignal: false })
  })

  // Fact 7: stray COMPOSE_* cleared, .env governs from another CWD
  const cfg = await docker.compose(['config'], { output: 'capture' })
  assert.equal(cfg.code, 0, cfg.stderr)
  assert.match(cfg.stdout, /SCOOTER_EXTRA_FILE: loaded/)

  // Fact 3: real ps with 0 containers, then 1 running + 1 stopped container, and Fact 2: restart reloads env file.
  assert.equal((await docker.ps()).size, 0)
  const rl = await docker.detectRootless()
  assert.equal(rl.ok, true)
  assert.equal(typeof rl.rootless, 'boolean')

  // Run real host CLI commands as a real subprocess against real Docker Compose!
  const runReal = async argv => {
    try {
      const { stdout: out, stderr: err } = await exec(process.execPath, [HOST_CLI, ...argv], {
        env: { ...process.env, SCOOTER_DIR: scooterDir, COMPOSE_FILE: '/nonexistent/stray.yaml' },
        cwd: otherCwd,
      })
      return { code: 0, out, err }
    } catch (error) {
      return { code: error.code ?? 1, out: error.stdout ?? '', err: error.stderr ?? '' }
    }
  }

  // Start both services, stop bridge -> verify ps sees runner running + bridge stopped, and build-image refuses!
  assert.equal((await runReal(['start'])).code, 0)
  assert.equal((await runReal(['stop', 'bridge'])).code, 0)
  const psMixed = await docker.ps()
  assert.equal(psMixed.get('runner')?.state, 'running')
  assert.equal(psMixed.get('bridge')?.state, 'exited')
  const refusedBi = await runReal(['build-image'])
  assert.equal(refusedBi.code, 2)
  assert.match(refusedBi.err, /scooter stop runner/)

  // Fact 2: change runner.env and run `scooter restart runner` -> reloaded env in new container
  fs.writeFileSync(path.join(scooterDir, 'runner.env'), 'OPENROUTER_API_KEY=sk-reloaded\n')
  fs.chmodSync(path.join(scooterDir, 'runner.env'), 0o600)
  assert.equal((await runReal(['restart', 'runner'])).code, 0)
  const envCheck = await docker.compose(['exec', '-T', 'runner', 'node', '-e', 'process.stdout.write(process.env.OPENROUTER_API_KEY || "")'], { output: 'capture' })
  assert.equal(envCheck.stdout, 'sk-reloaded')

  // Stop runner before testing clean
  assert.equal((await runReal(['stop', 'runner'])).code, 0)

  // backfill list & cancel against real container
  const listRes = await runReal(['backfill', 'list'])
  assert.equal(listRes.code, 0, listRes.err)
  assert.equal(listRes.out, '20261123T101500123-0001\n')

  const cancelRes = await runReal(['backfill', 'cancel', '20261123T101500123-0001'])
  assert.equal(cancelRes.code, 0, cancelRes.err)
  assert.match(cancelRes.out, /Cancelled backfill 20261123T101500123-0001/)
  assert.equal((await runReal(['backfill', 'list'])).out, 'No backfill jobs for lifelog.\n')
  assert.equal((await runReal(['backfill', 'cancel', '20261123T101500123-0001'])).code, 1)

  // backfill clean refuses non-empty jobs/, succeeds once cancelled
  assert.equal((await runReal(['backfill', 'clean', 'lifelog-try'])).code, 2)
  assert.equal((await runReal(['backfill', 'cancel', '20261123T101500123-0002', 'lifelog-try'])).code, 0)
  const cleanOk = await runReal(['backfill', 'clean', 'lifelog-try'])
  assert.equal(cleanOk.code, 0, cleanOk.err)
  assert.equal(fs.existsSync(path.join(dataDir, 'agents', 'lifelog-try')), false)

  // netlog: existing day and missing day
  const nl1 = await runReal(['netlog', '2026-11-09'])
  assert.equal(nl1.code, 0, nl1.err)
  assert.match(nl1.out, /openrouter\.ai/)
  const nl2 = await runReal(['netlog', '2026-11-10'])
  assert.equal(nl2.code, 0, nl2.err)
  assert.equal(nl2.out, 'No network log for 2026-11-10.\n')

  // views export: both non-existent host dir AND existing empty host dir yield identical layout,
  // and no temporary container is left behind.
  const viewsNew = path.join(root, 'views-new')
  const viewsEmpty = path.join(root, 'views-empty')
  fs.mkdirSync(viewsEmpty)
  for (const dest of [viewsNew, viewsEmpty]) {
    const exp = await runReal(['views', 'export', dest])
    assert.equal(exp.code, 0, exp.err)
    assert.equal(fs.readFileSync(path.join(dest, 'expenses.csv'), 'utf8'), 'date,amount\n2026-11-09,100\n')
  }
  const leftover = await exec('docker', ['ps', '-a', '--filter', 'name=scooter-views-', '--format', '{{.Names}}'])
  assert.equal(leftover.stdout.trim(), '', 'no temporary views container may remain')
})
