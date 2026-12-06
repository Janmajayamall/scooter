// `scooter init` and host-side env file validation.
//
// - Host-side validation checks `bridge.env` and `runner.env` before invoking Compose so the
//   operator gets clear syntax, permission, and unknown/misplaced-key errors (which Compose's
//   `env_file` otherwise ignores) — and NEVER prints any variable value.
// - `scooter init` atomically creates missing `bridge.env` and `runner.env` from their `.example`
//   files (mode 0600, refusing symlinks/non-files, never overwriting existing files), inspects
//   `/dev/kvm` and rootful vs rootless Docker to write `.env` atomically, and prints next steps
//   using only `scooter` commands.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeNewFile } from '../common/files.mjs'
import { parseEnvFile, variablesOf } from '../common/settings.mjs'

const RUNNER_CONTAINER_UID = 10002
const OCTAL = mode => `0${(mode & 0o7777).toString(8)}`

function otherSide(side) {
  return side === 'bridge' ? 'runner' : 'bridge'
}

// Validates `<scooterDir>/<side>.env` on the host.
// Returns `{ ok, exists, safeForCompose, mode, file, problems }`.
// Never includes any variable value in any message.
export function validateEnvFile(scooterDir, side) {
  const fileName = `${side}.env`
  const file = path.join(scooterDir, fileName)
  const problems = []

  let lstat
  try {
    lstat = fs.lstatSync(file)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        ok: false,
        exists: false,
        safeForCompose: false,
        mode: null,
        file,
        problems: [`${fileName} is missing: run \`scooter init\` to create it from ${fileName}.example`],
      }
    }
    return {
      ok: false,
      exists: false,
      safeForCompose: false,
      mode: null,
      file,
      problems: [`${fileName} can't be inspected (${error.code ?? error.name})`],
    }
  }

  if (lstat.isSymbolicLink()) {
    return {
      ok: false,
      exists: true,
      safeForCompose: false,
      mode: null,
      file,
      problems: [`${fileName} is a symbolic link; it must be a regular file (mode 0600)`],
    }
  }
  if (!lstat.isFile()) {
    return {
      ok: false,
      exists: true,
      safeForCompose: false,
      mode: null,
      file,
      problems: [`${fileName} isn't a regular file`],
    }
  }

  // Open without following a link and verify it is still a regular file.
  let fd
  let text
  let mode
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const fstat = fs.fstatSync(fd)
    if (!fstat.isFile()) {
      return {
        ok: false,
        exists: true,
        safeForCompose: false,
        mode: null,
        file,
        problems: [`${fileName} isn't a regular file`],
      }
    }
    mode = OCTAL(fstat.mode)
    if ((fstat.mode & 0o077) !== 0) {
      problems.push(`${fileName} has mode ${mode}; it must not be readable by group or other users (run: chmod 600 ${fileName})`)
    }
    text = fs.readFileSync(fd, 'utf8')
  } catch (error) {
    return {
      ok: false,
      exists: true,
      safeForCompose: false,
      mode: null,
      file,
      problems: [`${fileName} can't be read (${error.code ?? error.name})`],
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }

  const parsed = parseEnvFile(text)
  let syntaxErrors = 0
  for (const { line, message } of parsed.problems) {
    syntaxErrors++
    problems.push(`${fileName}, line ${line}: ${message}`)
  }

  const allowed = new Set(variablesOf(side))
  const other = otherSide(side)
  const otherAllowed = new Set(variablesOf(other))
  let unknownKeyErrors = 0
  for (const name of parsed.values.keys()) {
    if (allowed.has(name)) continue
    unknownKeyErrors++
    const elsewhere = otherAllowed.has(name) ? `; it belongs in ${other}.env` : ''
    problems.push(`${fileName}: ${name} isn't one of the ${side}'s settings${elsewhere}`)
  }

  return {
    ok: problems.length === 0,
    exists: true,
    safeForCompose: syntaxErrors === 0 && unknownKeyErrors === 0,
    mode,
    file,
    problems,
  }
}

// Best-effort lookup of the host uid mapped to `containerUid` under rootless Docker, from
// `/etc/subuid`. Returns the numeric host uid if one unambiguous range covers `containerUid`,
// or null otherwise.
export function hostUidFromSubuid(
  containerUid = RUNNER_CONTAINER_UID,
  { user = os.userInfo().username, uid = process.getuid?.(), subuidPath = '/etc/subuid' } = {},
) {
  let text
  try {
    text = fs.readFileSync(subuidPath, 'utf8')
  } catch {
    return null
  }
  const matches = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(':')
    if (parts.length !== 3) continue
    const [owner, startText, countText] = parts
    if (owner !== user && (uid === undefined || owner !== String(uid))) continue
    const start = Number(startText)
    const count = Number(countText)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count <= 0) continue
    // In a rootless user namespace, container uid 0 maps to the host user and container uids
    // 1..count map to start..(start + count - 1).
    if (containerUid >= 1 && containerUid <= count) {
      matches.push(start + containerUid - 1)
    }
  }
  return matches.length === 1 ? matches[0] : null
}

// Checks whether a device path (default `/dev/kvm`) exists as a character device on the host.
export function hasKvmDevice(kvmDevice = '/dev/kvm') {
  try {
    return fs.statSync(kvmDevice).isCharacterDevice()
  } catch {
    return false
  }
}

// Ensures `<file>` doesn't already exist as a symlink or non-regular file.
// Returns `{ exists: boolean, stat: fs.Stats | null }` or throws an error message string.
function inspectTarget(file, label) {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) return { refused: `${label} is a symbolic link; refusing to overwrite or follow it` }
    if (!stat.isFile()) return { refused: `${label} exists and is not a regular file; refusing to touch it` }
    return { exists: true, stat }
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, stat: null }
    return { refused: `${label} can't be inspected (${error.code ?? error.name})` }
  }
}

// Implements `scooter init`.
export async function runInit({
  scooterDir,
  docker,
  findGroup,
  stdout,
  stderr,
  kvmDevice = '/dev/kvm',
  subuidPath = '/etc/subuid',
  env = process.env,
}) {
  const avail = await docker.checkAvailable()
  if (!avail.ok) {
    stderr.write(`scooter init: ${avail.error}\n`)
    return 2
  }
  stdout.write(`Docker: ${avail.dockerVersion} (${avail.composeVersion})\n`)

  // Pre-validate all three target paths (`bridge.env`, `runner.env`, `.env`) and any needed
  // `.example` templates before creating any file so a symlink/non-file hazard on one target
  // never leaves an earlier file partially created.
  const envTargets = ['bridge', 'runner'].map(side => {
    const fileName = `${side}.env`
    const exampleName = `${side}.env.example`
    const target = path.join(scooterDir, fileName)
    const example = path.join(scooterDir, exampleName)
    return { side, fileName, exampleName, target, example, state: inspectTarget(target, fileName), template: null }
  })
  const dotEnvPath = path.join(scooterDir, '.env')
  const dotEnvState = inspectTarget(dotEnvPath, '.env')

  for (const entry of envTargets) {
    if (entry.state.refused) {
      stderr.write(`scooter init: ${entry.state.refused}\n`)
      return 2
    }
  }
  if (dotEnvState.refused) {
    stderr.write(`scooter init: ${dotEnvState.refused}\n`)
    return 2
  }
  for (const entry of envTargets) {
    if (entry.state.exists) continue
    try {
      const exStat = fs.lstatSync(entry.example)
      if (!exStat.isFile()) {
        stderr.write(`scooter init: ${entry.exampleName} is not a regular file\n`)
        return 2
      }
      entry.template = fs.readFileSync(entry.example)
    } catch (error) {
      stderr.write(`scooter init: cannot read ${entry.exampleName} (${error.code ?? error.name})\n`)
      return 2
    }
  }

  // Create missing bridge.env and runner.env atomically, mode 0600.
  for (const { fileName, exampleName, target, state, template } of envTargets) {
    if (state.exists) {
      stdout.write(`Kept existing ${fileName}.\n`)
      if ((state.stat.mode & 0o077) !== 0) {
        stdout.write(`  Warning: ${fileName} has mode ${OCTAL(state.stat.mode)}; tighten it with: chmod 600 ${fileName}\n`)
      }
      continue
    }

    try {
      writeNewFile(target, template, { mode: 0o600 })
      stdout.write(`Created ${fileName} from ${exampleName} (mode 0600).\n`)
    } catch (error) {
      if (error.code === 'EEXIST') {
        stdout.write(`Kept existing ${fileName}.\n`)
      } else {
        stderr.write(`scooter init: cannot write ${fileName} (${error.code ?? error.name})\n`)
        return 1
      }
    }
  }

  let rootlessKvm = false
  let rootlessHostUid = null
  const kvmPresent = hasKvmDevice(kvmDevice)

  if (!kvmPresent) {
    stdout.write(`KVM: ${kvmDevice} not found on this host; pi's VMs will run under emulation (slower). Enable virtualization or nested virtualization to use KVM.\n`)
    if (dotEnvState.exists) stdout.write('Kept existing .env.\n')
  } else {
    const info = await docker.detectRootless()
    if (!info.ok) {
      stdout.write(`KVM: ${kvmDevice} is present, but couldn't check whether Docker is rootless (${info.error}); left .env unchanged.\n`)
    } else if (info.rootless) {
      rootlessKvm = true
      rootlessHostUid = hostUidFromSubuid(RUNNER_CONTAINER_UID, {
        user: env.USER || os.userInfo().username,
        uid: process.getuid?.(),
        subuidPath,
      })
      if (dotEnvState.exists) {
        stdout.write('KVM: rootless Docker detected; kept existing .env.\n')
      } else {
        const content = 'COMPOSE_FILE=compose.yaml:compose.kvm-rootless.yaml\n'
        try {
          writeNewFile(dotEnvPath, content, { mode: 0o600 })
          stdout.write('Created .env for rootless Docker KVM (COMPOSE_FILE=compose.yaml:compose.kvm-rootless.yaml).\n')
        } catch (error) {
          if (error.code === 'EEXIST') {
            stdout.write('Kept existing .env.\n')
          } else {
            stderr.write(`scooter init: cannot write .env (${error.code ?? error.name})\n`)
            return 1
          }
        }
      }
      const uidDisplay = rootlessHostUid !== null ? String(rootlessHostUid) : '<uid>'
      stdout.write(
        '\nRootless Docker KVM requires a one-time udev rule as root on the host so scooter-runner can open /dev/kvm:\n' +
          `  echo 'SUBSYSTEM=="misc", KERNEL=="kvm", RUN+="/usr/bin/setfacl -m u:${uidDisplay}:rw $devnode"' > /etc/udev/rules.d/99-scooter-kvm.rules\n` +
          '  udevadm control --reload && udevadm trigger --action=change --name-match=kvm\n' +
          `  getfacl /dev/kvm   # should list user:${uidDisplay}:rw-\n`,
      )
      if (rootlessHostUid === null) {
        stdout.write('  (Replace <uid> with the host UID mapped to container UID 10002 in /etc/subuid.)\n')
      }
    } else {
      const kvmGid = await findGroup('kvm')
      if (dotEnvState.exists) {
        stdout.write('KVM: rootful Docker detected; kept existing .env.\n')
      } else if (kvmGid === null) {
        stdout.write('KVM: /dev/kvm exists and Docker is rootful, but no "kvm" group was found on this host; left .env unchanged.\n')
      } else {
        const content = `COMPOSE_FILE=compose.yaml:compose.kvm.yaml\nKVM_GID=${kvmGid}\n`
        try {
          writeNewFile(dotEnvPath, content, { mode: 0o600 })
          stdout.write(`Created .env for rootful Docker KVM (COMPOSE_FILE=compose.yaml:compose.kvm.yaml, KVM_GID=${kvmGid}).\n`)
        } catch (error) {
          if (error.code === 'EEXIST') {
            stdout.write('Kept existing .env.\n')
          } else {
            stderr.write(`scooter init: cannot write .env (${error.code ?? error.name})\n`)
            return 1
          }
        }
      }
    }
  }

  stdout.write(
    '\nNext steps:\n' +
      '  1. Fill in bridge.env and runner.env\n' +
      (rootlessKvm ? '  2. Apply the one-time rootless KVM udev rule above as root (optional; without it, VMs use emulation)\n' : '') +
      `  ${rootlessKvm ? '3' : '2'}. scooter build\n` +
      `  ${rootlessKvm ? '4' : '3'}. scooter build-image\n` +
      `  ${rootlessKvm ? '5' : '4'}. scooter start\n` +
      `  ${rootlessKvm ? '6' : '5'}. scooter doctor\n` +
      `  ${rootlessKvm ? '7' : '6'}. scooter pair\n`,
  )
  return 0
}
