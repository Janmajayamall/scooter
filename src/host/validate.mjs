// Host-side argument, path, git, and config validation for the `scooter` CLI.
//
// Every user-supplied identifier, flag value, path, and git argument is validated here before any
// argument reaches Docker or a container command, closing option injection, path traversal, and
// unintended mutations at their root.

import fs from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'
import { isAgentName } from '../common/runnerstatus.mjs'
import { isDate } from '../common/time.mjs'

export const SERVICES = ['bridge', 'runner']

// Thrown for invalid CLI arguments, paths, or preconditions. The CLI turns this into exit code 2.
export class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

const CONTROL_CHARS = /[\p{Cc}\p{Cf}\0]/u
const JOB_ID = /^\d{8}T\d{9}-\d{4,}$/
const SNAPSHOT_ID = /^[0-9a-f]{8,64}$/
const POSITIVE_INT = /^[1-9]\d*$/
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const PHONE_CHARS = /^\+?[0-9\s()-]+$/

// Validates zero, one, or two Compose service names (`bridge`, `runner`).
export function validateServices(services) {
  const seen = new Set()
  const out = []
  for (const name of services) {
    if (!SERVICES.includes(name)) {
      throw new UsageError(`unknown service "${name}": expected bridge or runner`)
    }
    if (seen.has(name)) {
      throw new UsageError(`service "${name}" was given twice`)
    }
    seen.add(name)
    out.push(name)
  }
  return out
}

// Validates an agent name (same rule as `agents.yaml` and `runnerstatus.mjs`).
export function validateAgent(name) {
  if (typeof name !== 'string' || !isAgentName(name)) {
    throw new UsageError(`invalid agent name "${name}": use lowercase letters, digits and hyphens, starting with a letter (and not bridge or runner)`)
  }
  return name
}

// Strictly validates a backfill job ID (`YYYYMMDDTHHmmssSSS-NNNN...`).
export function validateJobId(id) {
  if (typeof id !== 'string' || !JOB_ID.test(id)) {
    throw new UsageError(`invalid job ID "${id}": expected an ID such as 20261123T101500123-0001`)
  }
  return id
}

// Strictly validates a restic snapshot ID (8-64 lowercase hex digits, or `latest`).
export function validateSnapshotId(id) {
  if (typeof id !== 'string' || (id !== 'latest' && !SNAPSHOT_ID.test(id))) {
    throw new UsageError(`invalid snapshot ID "${id}": expected "latest" or 8 to 64 lowercase hexadecimal digits`)
  }
  return id
}

// Strictly validates `--phone` for `scooter pair`: rejects leading `-` (option injection) and
// requires an international phone number of 7 to 15 digits.
export function validatePhone(phone) {
  if (typeof phone !== 'string' || phone === '' || phone.startsWith('-') || CONTROL_CHARS.test(phone) || !PHONE_CHARS.test(phone)) {
    throw new UsageError('invalid --phone value: expected the bot\'s phone number in international format, such as +919812345678')
  }
  const digits = phone.replace(/[\s()-]/g, '').replace(/^\+/, '')
  if (!/^[1-9]\d{6,14}$/.test(digits)) {
    throw new UsageError('invalid --phone value: expected 7 to 15 digits in international format, such as +919812345678')
  }
  return phone
}

// Validates `--tail` for `scooter logs`: strictly `all` or a positive whole number.
export function validateTail(value) {
  if (typeof value !== 'string') throw new UsageError('invalid --tail value: expected a positive integer or "all"')
  if (value === 'all') return 'all'
  if (!POSITIVE_INT.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`invalid --tail value "${value}": expected a positive integer or "all"`)
  }
  return value
}

// Validates `--since` for `scooter logs`: non-empty, no leading `-` (option injection), no control chars.
export function validateSince(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.startsWith('-') || CONTROL_CHARS.test(value)) {
    throw new UsageError(`invalid --since value "${value}": expected a timestamp or relative duration such as 10m or 2026-11-09T00:00:00Z`)
  }
  return value
}

// Validates a UTC date `YYYY-MM-DD` (calendar-checked via `isDate`).
export function validateDate(value) {
  if (typeof value !== 'string' || !isDate(value)) {
    throw new UsageError(`invalid date "${value}": expected a UTC date as YYYY-MM-DD, such as 2026-11-09`)
  }
  return value
}

// Validates `--from` for `scooter backfill`: either a UTC date `YYYY-MM-DD` or a positive integer seq.
export function validateFrom(value) {
  if (typeof value !== 'string' || value === '' || value.startsWith('-')) {
    throw new UsageError(`invalid --from value "${value}": expected a UTC date such as 2026-11-09 or a message number such as 812`)
  }
  if (POSITIVE_INT.test(value) && Number.isSafeInteger(Number(value))) return value
  if (isDate(value)) return value
  throw new UsageError(`invalid --from value "${value}": expected a UTC date such as 2026-11-09 or a message number such as 812`)
}

// Validates `--skills` values for `scooter backfill`: lowercase skill folder names, no leading `-` or paths.
export function validateSkillNames(names) {
  if (!Array.isArray(names) || names.length === 0) throw new UsageError('--skills requires at least one skill name')
  const seen = new Set()
  for (const name of names) {
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) {
      throw new UsageError(`invalid skill name "${name}" in --skills`)
    }
    if (seen.has(name)) throw new UsageError(`--skills names "${name}" twice`)
    seen.add(name)
  }
  return names
}

// Validates `--writes` values for `scooter backfill`: relative data paths, no leading `-`, no `..`, no control chars.
export function validateWritePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) throw new UsageError('--writes requires at least one path')
  for (const entry of paths) {
    if (
      typeof entry !== 'string' ||
      entry === '' ||
      entry.startsWith('-') ||
      entry.startsWith('/') ||
      entry.includes('\\') ||
      CONTROL_CHARS.test(entry)
    ) {
      throw new UsageError(`invalid --writes path "${entry}": expected a path relative to the data folder, such as agents/lifelog/views/books.csv`)
    }
    const parts = entry.endsWith('/') ? entry.slice(0, -1).split('/') : entry.split('/')
    if (parts.length === 0 || parts.some(part => part === '' || part === '.' || part === '..')) {
      throw new UsageError(`invalid --writes path "${entry}": expected a clean relative path without "." or ".."`)
    }
  }
  return paths
}

// Validates a host destination directory for `views export` or `restore --to`.
// Refuses symlinks, regular files, non-empty directories, and paths whose existing ancestor isn't a directory.
export function validateHostOutputDir(targetPath, callerCwd) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '' || CONTROL_CHARS.test(targetPath)) {
    throw new UsageError('target directory must be a non-empty path without control characters')
  }
  const resolved = path.resolve(callerCwd, targetPath)
  let stat
  try {
    stat = fs.lstatSync(resolved)
  } catch (error) {
    if (error.code === 'ENOTDIR') {
      throw new UsageError(`cannot create ${resolved}: a parent component is not a directory`)
    }
    if (error.code !== 'ENOENT') {
      throw new UsageError(`cannot inspect target directory ${resolved} (${error.code ?? error.name})`)
    }
    // Walk up to the nearest existing ancestor and verify it is (or resolves to) a directory.
    // Inspect with lstat first so broken symlinks aren't mistaken for non-existent directories.
    let ancestor = path.dirname(resolved)
    while (true) {
      let ancLstat
      try {
        ancLstat = fs.lstatSync(ancestor)
      } catch (ancError) {
        if (ancError.code === 'ENOTDIR') {
          throw new UsageError(`cannot create ${resolved}: a parent component of ${ancestor} is not a directory`)
        }
        if (ancError.code !== 'ENOENT') {
          throw new UsageError(`cannot inspect parent directory ${ancestor} (${ancError.code ?? ancError.name})`)
        }
        const parent = path.dirname(ancestor)
        if (parent === ancestor) break
        ancestor = parent
        continue
      }
      if (ancLstat.isSymbolicLink()) {
        let ancStat
        try {
          ancStat = fs.statSync(ancestor)
        } catch (statError) {
          throw new UsageError(`cannot create ${resolved}: ${ancestor} is a broken symbolic link (${statError.code ?? statError.name})`)
        }
        if (!ancStat.isDirectory()) {
          throw new UsageError(`cannot create ${resolved}: ${ancestor} does not resolve to a directory`)
        }
        break
      }
      if (!ancLstat.isDirectory()) {
        throw new UsageError(`cannot create ${resolved}: ${ancestor} is not a directory`)
      }
      break
    }
    return resolved
  }
  if (stat.isSymbolicLink()) {
    throw new UsageError(`refusing to write to symbolic link: ${resolved}`)
  }
  if (!stat.isDirectory()) {
    throw new UsageError(`target path exists and is not a directory: ${resolved}`)
  }
  if (fs.readdirSync(resolved).length > 0) {
    throw new UsageError(`target directory is not empty: ${resolved} (choose a new or empty directory)`)
  }
  return resolved
}

// Allowed read-only git subcommands for `scooter history`.
export const ALLOWED_GIT_SUBCOMMANDS = new Set(['log', 'show', 'diff', 'status', 'cat-file', 'tag', 'rev-parse', 'shortlog'])

// Git flags that can execute code, write files, read arbitrary files, override config, or escape
// `/data/agents/<agent>`. Long flags are matched by prefix (>= 2 chars) so git's `parseopt`
// prefix abbreviations cannot slip past any blocked flag.
const FORBIDDEN_GIT_LONG_FLAGS = [
  '--config',
  '--config-env',
  '--exec',
  '--exec-path',
  '--ext-diff',
  '--textconv',
  '--filters',
  '--output',
  '--no-index',
  '--git-dir',
  '--git-common-dir',
  '--git-path',
  '--resolve-git-dir',
  '--work-tree',
  '--upload-pack',
  '--receive-pack',
  '--paginate',
  '--pathspec-from-file',
]

// Short flags that override config, change directory, or read arbitrary host/container files
// (such as `-O<orderfile>` in `diff`/`log`/`show`).
const FORBIDDEN_GIT_SHORT_FLAGS = ['-c', '-C', '-O']

// Short flags on `diff`/`log`/`show`/`shortlog` whose remainder of the token is arbitrary inline
// text (pickaxe string/regex, ignore-lines regex, or line-range spec), verified against git 2.43.0
// to consume the rest of the token as their argument and never chain into `-O`/`-c`/`-C`.
const INLINE_TEXT_GIT_SHORT_FLAGS = /^-[SGIL]/

// Strict allowlist of pure read-only listing flags on `git tag`.
const TAG_BOOL_FLAGS = new Set([
  '-l',
  '--list',
  '-i',
  '--ignore-case',
  '--no-ignore-case',
  '--omit-empty',
  '--no-omit-empty',
  '--no-column',
  '--no-color',
  '--no-sort',
  '--no-points-at',
  '--no-format',
])

// Optional-value flags on `git tag`: git requires `=` or attached digits (`-n5`), never a
// separate argv element. Never skip the next argument for these.
const TAG_OPTARG_LONG_FLAGS = new Set(['--color', '--column'])

// Listing filter/format flags on `git tag` that accept `--flag=value` or `--flag <non-flag>`.
const TAG_VALUE_FLAGS = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
])

// Strict allowlist of pure read-only flags on `git cat-file` (never `--filters`, `--textconv`, or `--path`).
const CAT_FILE_BOOL_FLAGS = new Set([
  '-e',
  '-p',
  '-t',
  '-s',
  '-z',
  '-Z',
  '--allow-unknown-type',
  '--no-allow-unknown-type',
  '--use-mailmap',
  '--no-use-mailmap',
  '--mailmap',
  '--no-mailmap',
  '--batch-all-objects',
  '--buffer',
  '--no-buffer',
  '--follow-symlinks',
  '--no-follow-symlinks',
  '--unordered',
  '--no-unordered',
])

const CAT_FILE_OPTARG_LONG_FLAGS = new Set(['--batch', '--batch-check'])

// Non-path flags on `log`/`show`/`shortlog` whose next separate argument is a search pattern,
// format, date, or ref filter rather than a filesystem path.
const NON_PATH_VALUE_FLAGS = new Set([
  '--grep',
  '--author',
  '--committer',
  '--format',
  '--pretty',
  '--since',
  '--after',
  '--until',
  '--before',
  '--date',
  '--decorate-refs',
  '--decorate-refs-exclude',
  '--glob',
  '--exclude',
  '-S',
  '-G',
  '-n',
  '--max-count',
  '--skip',
  '--group',
])

function matchesForbiddenGitFlag(arg, sub) {
  if (!arg.startsWith('-') || arg === '-' || arg === '--') return null
  if (!arg.startsWith('--')) {
    for (const flag of FORBIDDEN_GIT_SHORT_FLAGS) {
      if (arg === flag || arg.startsWith(flag)) return flag
    }
    if (
      (sub === 'diff' || sub === 'log' || sub === 'show' || sub === 'shortlog') &&
      !INLINE_TEXT_GIT_SHORT_FLAGS.test(arg) &&
      /[OcC]/.test(arg.slice(1))
    ) {
      return arg
    }
    return null
  }
  const eqIdx = arg.indexOf('=')
  const flagPart = eqIdx === -1 ? arg : arg.slice(0, eqIdx)
  const name = flagPart.slice(2)
  // Exact `--text` is a legitimate diff/log/show option, not an abbreviation of `--textconv`.
  // (`cat-file` has its own strict allowlist and rejects `--text` anyway.)
  if (arg === '--text' && sub !== 'cat-file') return null
  if (name.length >= 2) {
    for (const forbidden of FORBIDDEN_GIT_LONG_FLAGS) {
      if (forbidden.slice(2).startsWith(name)) return forbidden
    }
  }
  return null
}

// True when a non-flag argument names an absolute path or contains a `..` path component
// (including after git `:(...)` pathspec magic or `<rev>:`), while still allowing revision
// ranges like `HEAD~1..HEAD`, `origin/main..HEAD`, `..HEAD`, or `HEAD..`.
function isOutsideRepoPath(arg) {
  const stripped = arg.replace(/^:\([^)]*\)/, '')
  return stripped.startsWith('/') || /(?:^|[:/])\.\.(?:\/|$)/.test(stripped)
}

// Validates git arguments for `scooter history`.
// Enforces a strict read-only subcommand allowlist, blocks config/exec/output/file-read/escape
// flags (including `parseopt` prefix abbreviations across all subcommands and any short flag
// containing `O`/`c`/`C` on `diff`/`log`/`show`/`shortlog` outside `-S`/`-G`/`-I`/`-L`), enforces
// strict read-only flag allowlists on `tag` (with forced `--list`) and `cat-file`, and rejects
// out-of-repo paths so `git diff` cannot implicitly activate `--no-index`.
export function validateHistoryGitArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return ['log', '--stat']
  for (const arg of args) {
    if (typeof arg !== 'string' || CONTROL_CHARS.test(arg)) {
      throw new UsageError('git arguments may not contain control characters')
    }
  }
  const [sub, ...rest] = args
  if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
    throw new UsageError(
      `git subcommand "${sub}" is not allowed in scooter history; allowed read-only subcommands: ${[...ALLOWED_GIT_SUBCOMMANDS].join(', ')}`,
    )
  }

  let afterDoubleDash = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      const bad = matchesForbiddenGitFlag(arg, sub)
      if (bad !== null) {
        throw new UsageError(`git flag "${arg}" is not allowed in scooter history`)
      }
      continue
    }
    if (sub === 'diff' || sub === 'status') {
      if (isOutsideRepoPath(arg)) {
        throw new UsageError(`path "${arg}" is not allowed in scooter history: paths must stay inside the agent repository`)
      }
    } else if (sub === 'log' || sub === 'show' || sub === 'shortlog') {
      const prev = i > 0 ? rest[i - 1] : null
      const precededByValueFlag = !afterDoubleDash && prev !== null && NON_PATH_VALUE_FLAGS.has(prev)
      if (!precededByValueFlag && isOutsideRepoPath(arg)) {
        throw new UsageError(`path "${arg}" is not allowed in scooter history: paths must stay inside the agent repository`)
      }
    }
  }

  if (sub === 'tag') {
    let explicitList = false
    let positional = 0
    let tagAfterDash = false
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]
      if (!tagAfterDash && arg === '--') {
        tagAfterDash = true
        continue
      }
      if (tagAfterDash || !arg.startsWith('-') || arg === '-') {
        positional++
        continue
      }
      if (TAG_BOOL_FLAGS.has(arg)) {
        if (arg === '-l' || arg === '--list') explicitList = true
        continue
      }
      if (arg === '-n' || /^-n\d+$/.test(arg)) {
        // Optional numeric argument must be attached (`-n5`); never skip the next argv element.
        continue
      }
      const eqIdx = arg.indexOf('=')
      const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx)
      if (TAG_OPTARG_LONG_FLAGS.has(flagName)) {
        // Optional value (`--color=<when>`, `--column=<style>`); never skip the next argv element.
        continue
      }
      if (TAG_VALUE_FLAGS.has(flagName)) {
        if (eqIdx === -1) {
          if (i + 1 < rest.length && !rest[i + 1].startsWith('-')) {
            i++
          } else if (flagName === '--sort' || flagName === '--format') {
            throw new UsageError(`"git tag ${arg}" requires a value (use ${flagName}=<value> if it starts with "-")`)
          }
        }
        continue
      }
      throw new UsageError(`"git tag ${arg}" is not allowed in scooter history: only listing tags is permitted`)
    }
    if (positional > 0 && !explicitList) {
      throw new UsageError('creating tags is not allowed in scooter history; use "scooter history tag -l <pattern>" to filter tags')
    }
    // Unconditionally force list mode so git itself rejects any non-listing behavior.
    if (rest[0] !== '-l' && rest[0] !== '--list') {
      return ['tag', '--list', ...rest]
    }
    return args
  }

  if (sub === 'cat-file') {
    let catAfterDash = false
    for (const arg of rest) {
      if (!catAfterDash && arg === '--') {
        catAfterDash = true
        continue
      }
      if (catAfterDash || !arg.startsWith('-') || arg === '-') continue
      if (CAT_FILE_BOOL_FLAGS.has(arg)) continue
      const eqIdx = arg.indexOf('=')
      const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx)
      if (CAT_FILE_OPTARG_LONG_FLAGS.has(flagName)) continue
      throw new UsageError(`git flag "${arg}" is not allowed in scooter history`)
    }
  }

  return args
}

// Resolves a `--prompt` or `--agent-file` path for `scooter backfill`:
// - `/config/...`: verified not to escape `/config/` and passed through unchanged.
// - Host path inside `<scooterDir>/config/`: verified regular file & other-readable (o+r for uid
//   10002), mapped to `/config/<rel>` without an extra bind mount.
// - External host path: verified regular file, other-readable (o+r for uid 10002), and free of `:`
//   (which splits Docker `-v`), bind-mounted read-only at `/tmp/scooter-input-<mountIndex>`.
export function resolveContainerInputFile(givenPath, { flag, scooterDir, callerCwd, mountIndex }) {
  if (typeof givenPath !== 'string' || givenPath.trim() === '' || CONTROL_CHARS.test(givenPath)) {
    throw new UsageError(`${flag} requires a valid file path`)
  }
  if (givenPath === '/config' || givenPath.startsWith('/config/')) {
    const normalized = path.posix.normalize(givenPath)
    const trimmed = normalized.replace(/\/+$/, '')
    if (trimmed === '/config' || !trimmed.startsWith('/config/') || normalized.endsWith('/')) {
      throw new UsageError(`${flag} "${givenPath}" must name a file inside /config/`)
    }
    return { containerPath: normalized, volume: null }
  }

  const resolved = path.resolve(callerCwd, givenPath)
  let realFile
  let stat
  try {
    realFile = fs.realpathSync(resolved)
    stat = fs.statSync(realFile)
  } catch (error) {
    throw new UsageError(`${flag} ${givenPath} can't be read (${error.code ?? error.name})`)
  }
  if (CONTROL_CHARS.test(realFile)) {
    throw new UsageError(`${flag} ${givenPath} resolves to a path containing control characters`)
  }
  if (!stat.isFile()) {
    throw new UsageError(`${flag} ${givenPath} isn't a regular file`)
  }
  if ((stat.mode & 0o004) === 0) {
    const octal = `0${(stat.mode & 0o7777).toString(8)}`
    throw new UsageError(
      `${flag} ${givenPath} (mode ${octal}) isn't readable by other users (o+r), so scooter-runner (uid 10002) in the container can't read it. Run: chmod a+r ${givenPath}`,
    )
  }

  // Check if the resolved host file lives inside `<scooterDir>/config`.
  const configDir = path.join(scooterDir, 'config')
  try {
    const realConfig = fs.realpathSync(configDir)
    const rel = path.relative(realConfig, realFile)
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return { containerPath: `/config/${rel.split(path.sep).join('/')}`, volume: null }
    }
  } catch {
    // No `<scooterDir>/config` folder or not resolvable; fall through to read-only bind mount.
  }

  if (realFile.includes(':')) {
    throw new UsageError(`${flag} ${givenPath} resolves to a path containing ":", which cannot be bind-mounted into Docker`)
  }
  const containerPath = `/tmp/scooter-input-${mountIndex}`
  return { containerPath, volume: `${realFile}:${containerPath}:ro` }
}

// Reads `<scooterDir>/config/agents.yaml` using `yaml` (YAML 1.2 core schema) and returns the set
// of configured agent names. Fails closed (throws UsageError) if `agents.yaml` is missing,
// unreadable, or malformed so destructive commands like `backfill clean` never proceed blindly.
export function configuredAgents(scooterDir) {
  const file = path.join(scooterDir, 'config', 'agents.yaml')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new UsageError(`cannot read ${file} (${error.code ?? error.name}): refusing to continue without knowing configured agents`)
  }
  const doc = parseDocument(text, { version: '1.2', schema: 'core', uniqueKeys: true })
  if (doc.errors.length > 0) {
    throw new UsageError(`cannot parse ${file} (${doc.errors[0].message}): refusing to continue without knowing configured agents`)
  }
  const data = doc.toJS()
  if (!data || typeof data !== 'object' || !data.agents || typeof data.agents !== 'object' || Array.isArray(data.agents)) {
    throw new UsageError(`${file} has no valid "agents" map: refusing to continue without knowing configured agents`)
  }
  return new Set(Object.keys(data.agents))
}
