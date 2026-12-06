// How pi's VMs are accelerated: `AGENT_ACCEL`.
//
// - `auto`, the default, uses KVM when the runner can open `/dev/kvm` for reading and writing, and
//   emulation otherwise. The runner says which at startup, `scooter status` shows it, and falling
//   back to emulation tells the owner once (`src/runner/status.mjs`).
// - `kvm` and `emulation` force one. A forced KVM that can't be used stops the runner with an error
//   that says how to enable it, rather than quietly using emulation, about ten times slower.
// - `hvf`, Apple's hypervisor, is a value kept for macOS. On Linux it stops the runner
//   like any other forced accelerator that isn't there.
//
// Gondolin would pick by itself, and falls back to emulation without a word. So the sandbox always
// tells it which to use, from here.

import fs from 'node:fs'
import { SandboxSetupError } from './index.mjs'

export const KVM_DEVICE = '/dev/kvm'

// Thrown when the configured accelerator can't be used. The message is for the owner, and says how
// to fix it.
export class AccelError extends SandboxSetupError {
  constructor(message) {
    super(message)
    this.name = 'AccelError'
  }
}

// Why KVM can't be used here, as an error code (`ENOENT`, `EACCES`…), or null when it can. Opening
// the device is what QEMU does; a permission check alone would miss an ACL or a device that isn't one.
export function kvmProblem(device = KVM_DEVICE) {
  let fd
  try {
    fd = fs.openSync(device, fs.constants.O_RDWR | fs.constants.O_CLOEXEC)
  } catch (error) {
    return error.code ?? 'EIO'
  }
  try {
    if (!fs.fstatSync(fd).isCharacterDevice()) return 'ENODEV'
    return null
  } finally {
    fs.closeSync(fd)
  }
}

// How to make KVM usable, for an error code from `kvmProblem`.
export function kvmHelp(problem, device = KVM_DEVICE) {
  const access =
    problem === 'ENOENT'
      ? `${device} doesn't exist: this machine has no KVM, or the runner's container wasn't given ${device}. Turn on virtualization in the host's firmware (or nested virtualization if it is itself a VM), and pass ${device} to the runner with compose.kvm.yaml (rootful Docker) or compose.kvm-rootless.yaml (rootless Docker)`
      : `${device} can't be opened for reading and writing (${problem}). Pass the device to the runner with compose.kvm.yaml and KVM_GID (rootful Docker) or compose.kvm-rootless.yaml and the udev rule of the README (rootless Docker)`
  return `${access}. \`docker compose run --rm runner doctor\` says which case this is.`
}

// Picks the accelerator for `setting`, `AGENT_ACCEL`'s value. Returns `{ accel, qemu, fellBack }`:
// `accel` is what the runner reports, `kvm` or `emulation`; `qemu` what QEMU is given, `kvm` or
// `tcg`; and `fellBack` is true when `auto` had to use emulation, with `problem` saying why. Throws
// an `AccelError` for a forced accelerator that can't be used.
export function pickAccelerator(setting, { device = KVM_DEVICE } = {}) {
  if (setting === 'emulation') return { accel: 'emulation', qemu: 'tcg', fellBack: false, problem: null }
  if (setting === 'hvf') {
    throw new AccelError("AGENT_ACCEL=hvf is Apple's hypervisor, which only macOS has. On Linux, set AGENT_ACCEL to auto, kvm or emulation.")
  }
  const problem = kvmProblem(device)
  if (problem === null) return { accel: 'kvm', qemu: 'kvm', fellBack: false, problem: null }
  if (setting === 'kvm') throw new AccelError(`AGENT_ACCEL=kvm, but KVM can't be used: ${kvmHelp(problem, device)} Or set AGENT_ACCEL=auto to fall back to emulation.`)
  if (setting === 'auto') return { accel: 'emulation', qemu: 'tcg', fellBack: true, problem }
  throw new AccelError(`AGENT_ACCEL must be auto, kvm or emulation, not ${setting}`)
}
