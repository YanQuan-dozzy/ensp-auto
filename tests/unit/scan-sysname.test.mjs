import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { SessionManager, JsonStore, sysnameAlias } from '../.build/harness.mjs'
import { MockVrp } from '../mock-device/MockVrp.mjs'

function makeStore(dir) {
  return new JsonStore(path.join(dir, 'ensp-auto.json'))
}
function makeMgr(store) {
  return new SessionManager(store, {
    getSettings: () => store.getSettings(),
    onRaw() {}, onClosed() {}, onStateChanged() {}
  })
}
async function startMock(host) {
  const mock = new MockVrp({ host })
  const port = await mock.listen()
  return { mock, port }
}

test('sysnameAlias：真实 sysname 优先，默认名/重名追加端口后缀', () => {
  assert.equal(sysnameAlias('AR2', 2002), 'AR2')
  assert.equal(sysnameAlias('Huawei', 2001), 'Huawei-2001')
  assert.equal(sysnameAlias('AR2', 2003, new Set(['AR2'])), 'AR2-2003')
  assert.equal(sysnameAlias('', 2005), 'Device-2005')
})

test('scan：排除非 VRP 空壳端口并清理残留，旧别名刷新为真实 sysname', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-sys-'))
  const store = makeStore(dir)
  const mgr = makeMgr(store)
  const dummy = net.createServer(() => {})
  await new Promise((r) => dummy.listen(0, '127.0.0.1', r))
  const dummyPort = dummy.address().port
  const dummyId = `127.0.0.1:${dummyPort}`
  store.setAlias(dummyId, 'LastTopoName')
  mgr.known.set(dummyId, {
    id: dummyId, port: dummyPort, name: 'LastTopoName', transport: 'telnet',
    connected: false, encoding: 'utf8', lastSeenAt: Date.now()
  })
  const { mock, port } = await startMock('AR2')
  const realId = `127.0.0.1:${port}`
  store.setAlias(realId, 'ConverOld')
  try {
    const dl = await mgr.scan(dummyPort, dummyPort, { timeoutMs: 800 })
    assert.equal(dl.length, 0, '非 VRP 端口不应出现在扫描结果')
    assert.ok(!mgr.list().some((d) => d.id === dummyId), '不应残留空设备条目')

    const rl = await mgr.scan(port, port, { timeoutMs: 800 })
    assert.equal(rl[0].name, 'AR2', '旧别名应刷新为真实 sysname')
    assert.equal(rl[0].sysname, 'AR2')
    assert.equal(store.getAlias(realId), 'AR2')
  } finally {
    mgr.closeAll()
    await mock.close()
    dummy.closeAllConnections?.()
    dummy.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('手动命名（rename / manual）在扫描与重启后均不被覆盖', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-man-'))
  const store = makeStore(dir)
  const mgr = makeMgr(store)
  const { mock, port } = await startMock('AR2')
  try {
    const dev = await mgr.connect(port)
    mgr.rename(dev.id, '我的手动名')
    const scanned = await mgr.scan(port, port, { timeoutMs: 800 })
    assert.equal(scanned[0].name, '我的手动名')
    // 模拟重启：新 JsonStore 读同一文件
    const store2 = makeStore(dir)
    const mgr2 = makeMgr(store2)
    try {
      const s2 = await mgr2.scan(port, port, { timeoutMs: 800 })
      assert.equal(s2[0].name, '我的手动名', '重启后 manual 标记不应丢失')
    } finally {
      mgr2.closeAll()
    }
  } finally {
    mgr.closeAll()
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('传入名与当前自动别名相同（一键连接）不升级为 manual', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-auto-'))
  const store = makeStore(dir)
  const mgr = makeMgr(store)
  const { mock, port } = await startMock('AR2')
  const id = `127.0.0.1:${port}`
  try {
    const scanned = await mgr.scan(port, port, { timeoutMs: 800 })
    assert.equal(scanned[0].name, 'AR2')
    assert.equal(store.getAliasSource(id), 'auto')
    // 模拟一键连接：deviceActions.connectAll 把扫描到的 d.name 原样传给 connect
    const dev = await mgr.connect(port, scanned[0].name)
    assert.equal(dev.name, 'AR2')
    assert.equal(store.getAliasSource(id), 'auto', '沿用自动别名不得升级为 manual')
    mgr.rename(id, '我的手动名')
    assert.equal(store.getAliasSource(id), 'manual', '显式改名仍应标为 manual')
  } finally {
    mgr.closeAll()
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('probeDevice：不再用型号+端口覆盖别名', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-pd-'))
  const store = makeStore(dir)
  const mgr = makeMgr(store)
  const { mock, port } = await startMock('Huawei')
  try {
    const dev = await mgr.connect(port)
    assert.equal(dev.name, `Huawei-${port}`, '默认 sysname 加端口消歧')
    await mgr.probeDevice(dev.id)
    const after = mgr.get(dev.id).toDevice()
    assert.equal(after.model, 'AR2220')
    assert.equal(after.name, `Huawei-${port}`, '别名不被型号覆盖')
  } finally {
    mgr.closeAll()
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
