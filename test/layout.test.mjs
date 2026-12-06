// Scooter's users and data folder layout (`src/ops/layout.mjs`), shared by `doctor`, `Dockerfile`,
// and `test/docker.test.mjs`.

import assert from 'node:assert/strict'
import test from 'node:test'
import { makePaths } from '../src/common/paths.mjs'
import { USERS, dataFolders } from '../src/ops/layout.mjs'

const ROOT = { uid: 0, gid: 0 }
const IDS = { wacli: { uid: 10001, gid: 10001 }, runner: { uid: 10002, gid: 10002 }, mail: { uid: 10003, gid: 10003 } }

test("layout: Scooter's service users and data folder layout have the expected owners, modes, and creation order", () => {
  assert.deepEqual(USERS, { wacli: 'scooter-wacli', runner: 'scooter-runner', mail: 'scooter-mail' })

  const paths = makePaths({ dataDir: '/data', configDir: '/config' })
  const table = dataFolders(paths, IDS).map(({ path: folder, owner, mode }) => [folder.replace('/data', 'DATA'), owner, `0${mode.toString(8)}`])
  assert.deepEqual(table, [
    ['DATA', ROOT, '0755'],
    // Root's, with the runner's group: the runner reads it; only the bridge writes it.
    ['DATA/datastore', { uid: 0, gid: 10002 }, '0750'],
    ['DATA/agents', IDS.runner, '0700'],
    ['DATA/exchange', IDS.runner, '0700'],
    ['DATA/exchange/outbox', IDS.runner, '0700'],
    ['DATA/exchange/locks', IDS.runner, '0700'],
    ['DATA/runner', IDS.runner, '0700'],
    ['DATA/bridge', ROOT, '0700'],
    ['DATA/wacli', IDS.wacli, '0700'],
    ...['store', 'staging', 'config', 'state', 'cache'].map(name => [`DATA/wacli/${name}`, IDS.wacli, '0700']),
    ['DATA/mail', IDS.mail, '0700'],
    ['DATA/mail/spool', IDS.mail, '0700'],
  ])
})

test('layout: dataFolders follows DATA_DIR and allows overriding root for unprivileged tests', () => {
  const paths = makePaths({ dataDir: '/srv/scooter/data', configDir: '/srv/scooter/config' })
  const me = { uid: 1001, gid: 1001 }
  const folders = dataFolders(paths, { wacli: me, runner: { uid: 2002, gid: 2002 }, mail: me, root: me })
  assert.equal(folders[0].path, '/srv/scooter/data')
  assert.deepEqual(folders[0].owner, me)
  assert.deepEqual(folders[1], { path: '/srv/scooter/data/datastore', owner: { uid: 1001, gid: 2002 }, mode: 0o750 })
  assert.deepEqual(folders.find(entry => entry.path === '/srv/scooter/data/bridge').owner, me)
  for (const entry of folders) {
    assert.ok(entry.path === paths.dataDir || entry.path.startsWith(`${paths.dataDir}/`), entry.path)
  }
})
