// The one module of the host CLI that invokes Docker (`docker` and `docker compose`).
//
// - Runs `docker` strictly through `src/common/proc.mjs` (`shell: false`, argument lists).
// - Gives `docker` an explicit, safe host environment: only the variables Docker and the terminal
//   need, stripping stray `COMPOSE_*` variables and every Scooter secret variable so
//   `<scooterDir>/.env`, `bridge.env` and `runner.env` govern cleanly.
// - Passes `--project-directory <scooterDir>` and `cwd: scooterDir` on every `docker compose` call:
//   Compose v5.8.0 resolves relative paths in `.env`'s `COMPOSE_FILE` against the process's working
//   directory, so both are needed when `scooter` is invoked via symlink from another directory.
// - Adds `-T` to `docker compose run` whenever stdin is not a TTY or output is captured.

import { createLog } from '../common/log.mjs'
import { createProc, findProgram } from '../common/proc.mjs'

const DOCKER = 'docker'

// The host environment variables safe to pass through to `docker`.
// Everything else — including `COMPOSE_*` and all Scooter settings/secrets — is stripped.
const SAFE_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'TERM',
  'LANG',
  'NO_COLOR',
  'COLORTERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
])

const LC_VAR = /^LC_[A-Z0-9_]+$/

// Builds the explicit clean environment passed to `docker`.
export function safeDockerEnv(env = process.env) {
  const clean = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (SAFE_ENV_EXACT.has(key) || LC_VAR.test(key)) clean[key] = value
  }
  return clean
}

// Container states that mean a service is NOT active (not running, restarting, paused, or removing).
const INACTIVE_STATES = new Set(['exited', 'created', 'dead'])

// Whether a container entry from `compose ps` represents an active / conflicting service.
export function isActiveState(info) {
  if (!info || typeof info.state !== 'string' || info.state === '') return false
  return !INACTIVE_STATES.has(info.state.toLowerCase())
}

// Human-readable container state for `scooter status`.
export function formatContainerState(info) {
  if (!info || typeof info.state !== 'string' || info.state === '') return 'not created'
  const lower = info.state.toLowerCase()
  if (INACTIVE_STATES.has(lower)) return 'stopped'
  return lower
}

// True when a `docker compose ps --format json` record is a one-off `docker compose run` container
// (`com.docker.compose.oneoff=True` in `Labels`), which should not affect Compose service state.
function isOneOffContainer(raw) {
  const labels = raw.Labels ?? raw.labels
  if (typeof labels === 'string') {
    for (const part of labels.split(',')) {
      const eq = part.indexOf('=')
      if (eq === -1) continue
      const key = part.slice(0, eq).trim()
      const value = part.slice(eq + 1).trim().toLowerCase()
      if (key === 'com.docker.compose.oneoff' && value === 'true') return true
    }
    return false
  }
  if (labels && typeof labels === 'object' && !Array.isArray(labels)) {
    const value = labels['com.docker.compose.oneoff']
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') return value.trim().toLowerCase() === 'true'
  }
  return false
}

// Parses `docker compose ps --all --format json` output.
// Compose v5.8.0 outputs 0 bytes when no containers exist, and NDJSON (one JSON object per line)
// otherwise; older versions can output a JSON array. Handles all three forms and ignores one-off
// `compose run` containers (`com.docker.compose.oneoff=True`).
// Returns a Map from service name to `{ service, state, status, health, name }`.
export function parseComposePs(stdout) {
  const text = stdout.trim()
  const records = []
  if (text === '') return new Map()
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text)
    if (!Array.isArray(parsed)) throw new Error('unexpected JSON from docker compose ps')
    records.push(...parsed)
  } else {
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      records.push(JSON.parse(trimmed))
    }
  }
  const byService = new Map()
  for (const raw of records) {
    if (!raw || typeof raw !== 'object') continue
    if (isOneOffContainer(raw)) continue
    const service = raw.Service ?? raw.service
    if (typeof service !== 'string' || service === '') continue
    const entry = {
      service,
      state: String(raw.State ?? raw.state ?? '').toLowerCase(),
      status: String(raw.Status ?? raw.status ?? ''),
      health: String(raw.Health ?? raw.health ?? ''),
      name: String(raw.Name ?? raw.name ?? ''),
    }
    const existing = byService.get(service)
    // Prefer an active container if multiple entries exist for the same service.
    if (!existing || (!isActiveState(existing) && isActiveState(entry))) {
      byService.set(service, entry)
    }
  }
  return byService
}

// Parses `docker info --format '{{json .SecurityOptions}}'`, returning true when rootless mode
// is active (`name=rootless` in any SecurityOptions entry).
export function parseRootless(stdout) {
  const text = stdout.trim()
  if (text === '' || text === 'null') return false
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return /(?:^|[\s,"\[])name=rootless(?:$|[\s,"\]])/.test(text)
  }
  if (!Array.isArray(parsed)) return false
  return parsed.some(entry => typeof entry === 'string' && entry.split(',').map(part => part.trim()).includes('name=rootless'))
}

// Thrown when Docker itself isn't installed or can't be queried.
export class DockerUnavailableError extends Error {
  constructor(message, { code = null } = {}) {
    super(message)
    this.name = 'DockerUnavailableError'
    this.code = code
  }
}

// Creates the Docker runner bound to `scooterDir`.
export function createDocker({
  scooterDir,
  env = process.env,
  stdinIsTTY = Boolean(process.stdin.isTTY),
  signal = null,
  proc = createProc({ log: createLog({ component: 'host' }) }),
} = {}) {
  const cleanEnv = safeDockerEnv(env)

  function resolveDockerBinary() {
    const found = findProgram(DOCKER, cleanEnv.PATH ?? '')
    if (found === null) {
      throw new DockerUnavailableError("Docker isn't installed or isn't on PATH. Install Docker with the Compose plugin first.", { code: 'ENOENT' })
    }
    return found
  }

  async function runDocker(args, { output = 'inherit', useSignal = true, timeout = null } = {}) {
    const binary = resolveDockerBinary()
    try {
      return await proc.run(binary, args, {
        env: cleanEnv,
        cwd: scooterDir,
        output,
        signal: useSignal ? signal : null,
        timeout,
      })
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new DockerUnavailableError("Docker isn't installed or isn't on PATH. Install Docker with the Compose plugin first.", { code: 'ENOENT' })
      }
      throw error
    }
  }

  async function compose(args, options = {}) {
    return runDocker(['compose', '--project-directory', scooterDir, ...args], options)
  }

  async function composeRun({
    service,
    args = [],
    runFlags = [],
    output = 'inherit',
    noDeps = true,
    rm = true,
    name = null,
    envVars = [],
    volumes = [],
    entrypoint = null,
    forceNoTty = false,
  }) {
    const cmd = ['run']
    if (!stdinIsTTY || output === 'capture' || forceNoTty) cmd.push('-T')
    if (rm) cmd.push('--rm')
    if (noDeps) cmd.push('--no-deps')
    if (name !== null) cmd.push('--name', name)
    for (const [key, value] of envVars) cmd.push('-e', `${key}=${value}`)
    for (const vol of volumes) cmd.push('-v', vol)
    if (entrypoint !== null) cmd.push('--entrypoint', entrypoint)
    cmd.push(...runFlags, service, ...args)
    return compose(cmd, { output })
  }

  // Lists Compose containers for this project. Throws on error so callers fail closed instead of
  // assuming services are stopped when Docker can't be reached.
  async function ps() {
    const result = await compose(['ps', '--all', '--format', 'json'], { output: 'capture' })
    if (result.code !== 0) {
      const detail = result.stderr.trim() || `exit code ${result.code}`
      throw new DockerUnavailableError(`couldn't check running containers (docker compose ps failed: ${detail})`)
    }
    try {
      return parseComposePs(result.stdout)
    } catch (error) {
      throw new DockerUnavailableError(`couldn't parse container list from docker compose ps (${error.message})`)
    }
  }

  // Checks that both `docker` and `docker compose` are installed and runnable.
  async function checkAvailable() {
    let dockerVersion
    try {
      dockerVersion = await runDocker(['--version'], { output: 'capture' })
    } catch (error) {
      if (error instanceof DockerUnavailableError) return { ok: false, error: error.message }
      throw error
    }
    if (dockerVersion.code !== 0) {
      return { ok: false, error: `docker --version failed: ${dockerVersion.stderr.trim() || `exit code ${dockerVersion.code}`}` }
    }
    const composeVersion = await runDocker(['compose', 'version'], { output: 'capture' })
    if (composeVersion.code !== 0) {
      return { ok: false, error: `docker compose plugin isn't available: ${composeVersion.stderr.trim() || `exit code ${composeVersion.code}`}` }
    }
    return {
      ok: true,
      dockerVersion: dockerVersion.stdout.trim(),
      composeVersion: composeVersion.stdout.trim(),
    }
  }

  // Detects whether Docker is running in rootless mode.
  async function detectRootless() {
    const result = await runDocker(['info', '--format', '{{json .SecurityOptions}}'], { output: 'capture' })
    if (result.code !== 0) {
      return { ok: false, rootless: false, error: result.stderr.trim() || `docker info exited with code ${result.code}` }
    }
    return { ok: true, rootless: parseRootless(result.stdout) }
  }

  // Copies a path out of a container to a host destination.
  async function copyFromContainer(containerName, containerPath, hostDest) {
    return runDocker(['cp', `${containerName}:${containerPath}`, hostDest], { output: 'capture' })
  }

  // Force-removes a one-off container. Runs without the caller's abort signal so cleanup always
  // completes in `finally` blocks even after SIGINT/SIGTERM.
  async function removeContainer(containerName) {
    try {
      return await runDocker(['rm', '-f', containerName], { output: 'capture', useSignal: false })
    } catch {
      return { code: 1, signal: null, stdout: '', stderr: '' }
    }
  }

  return {
    env: cleanEnv,
    runDocker,
    compose,
    composeRun,
    ps,
    checkAvailable,
    detectRootless,
    copyFromContainer,
    removeContainer,
  }
}
