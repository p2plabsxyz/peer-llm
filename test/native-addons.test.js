// The native addons the core loads, on the Node running the tests. udx-native
// 1.22.3 crashed Node 20 as it loaded, a segfault with no error to catch, so
// package.json holds udx-native at a version that loads. A crash shows here
// as a signal, on each Node the CI runs.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

for (const name of ['sodium-native', 'udx-native']) {
  test(`${name} loads on Node ${process.versions.node}`, () => {
    const run = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(require.resolve(name))})`], { encoding: 'utf8', timeout: 60_000 })
    assert.equal(run.signal, null, `${name} stopped Node with ${run.signal}`)
    assert.equal(run.status, 0, run.stderr)
  })
}

test('the DHT loads the udx-native package.json holds', () => {
  const fromDht = createRequire(require.resolve('dht-rpc'))
  assert.equal(fromDht('udx-native/package.json').version, pkg.dependencies['udx-native'])
})
