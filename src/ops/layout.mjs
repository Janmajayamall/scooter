// Scooter's users and data folder layout, shared by `doctor`, the Docker image, and its tests.

// Scooter's service users, by their role.
export const USERS = { wacli: 'scooter-wacli', runner: 'scooter-runner', mail: 'scooter-mail' }

const ROOT = { uid: 0, gid: 0 }

// Scooter's folders in the data folder, each `{ path, owner, mode }`, in creation order, for the
// users' `{ uid, gid }`, `ids.wacli`, `ids.runner`, `ids.mail`, and root's `ids.root` (which tests
// may override with their own user). The Docker image creates `/data` with these owners and modes
// so a new data volume starts with them, and `doctor` checks the data folder against this list.
export function dataFolders(paths, ids) {
  const { runner, wacli, mail, root = ROOT } = ids
  const of = (folder, owner, mode) => ({ path: folder, owner, mode })
  return [
    // Every service user passes through it to reach its own; only root writes it, which
    // `build-image` checks.
    of(paths.dataDir, root, 0o755),
    // Root's, with the runner's group, so the runner reads it and only the bridge writes it.
    of(paths.datastore, { uid: root.uid, gid: runner.gid }, 0o750),
    of(paths.agents, runner, 0o700),
    of(paths.exchange, runner, 0o700),
    // The runner's, so that neither the runner nor the bridge finds one the other made.
    of(paths.outbox, runner, 0o700),
    of(paths.locks, runner, 0o700),
    of(paths.runner, runner, 0o700),
    of(paths.bridge, root, 0o700),
    of(paths.wacli, wacli, 0o700),
    // wacli's home, store, staging and XDG folders, which the bridge otherwise makes.
    ...[paths.wacliStore, paths.wacliStaging, paths.wacliConfig, paths.wacliState, paths.wacliCache].map(folder => of(folder, wacli, 0o700)),
    of(paths.mail, mail, 0o700),
    of(paths.mailSpool, mail, 0o700),
  ]
}
