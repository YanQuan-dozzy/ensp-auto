import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  FILENAME_PROMPT_RE,
  CONFIRM_RE,
  DeviceSession,
  SnapshotStore,
  ChangeStore,
  saveConfiguration
} from '../.build/harness.mjs'
import { MockVrp } from '../mock-device/MockVrp.mjs'

/**
 * save 保存失败的两处根因回归：
 * 1) 出站 CRLF 中紧随的 \n 被真机 VRP 当作 [Y/N] 空应答（默认 n），提前取消确认 —— 出站须为纯 CR；
 * 2) 交换机 save 的第二段文件名提示（Please input the file name(*.cfg)[...]:）未被识别，
 *    导致 y 误填文件名或保存假成功。
 */

test('FILENAME_PROMPT_RE：识别文件名提示，不与 [Y/N] 混淆', () => {
  for (const p of [
    'Please input the file name(*.cfg)[flash:/vrpcfg.cfg]:',
    '请输入文件名(*.cfg)[flash:/vrpcfg.cfg]:'
  ]) {
    assert.equal(FILENAME_PROMPT_RE.test(p), true)
    assert.equal(CONFIRM_RE.test(p), false)
  }
  for (const p of ['Are you sure to continue? (y/n)[n]:', 'Are you sure to continue? [Y/N]:']) {
    assert.equal(FILENAME_PROMPT_RE.test(p), false)
  }
})

async function setup(handlers) {
  const mock = new MockVrp({
    handlers: [{ match: /^return$/i, respond: () => ({ text: '', prompt: '<Huawei>' }) }, ...handlers]
  })
  const port = await mock.listen()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensp-save-pr-'))
  const snapshots = new SnapshotStore(path.join(dir, 'snaps'))
  const changes = new ChangeStore(path.join(dir, 'changes'))
  const { session } = await DeviceSession.open(port, 'IT', {}, {
    onRaw() {}, onClosed() {}, onStateChanged() {}
  })
  const deviceId = session.id
  const ctx = {
    sessions: {
      get: (id) => (id === deviceId ? session : undefined),
      require: (id) => {
        if (id !== deviceId) throw new Error('设备未连接')
        return session
      },
      tryAcquireDevice: () => true,
      releaseDevice: () => {},
      deviceLockHolder: () => undefined
    },
    settings: { permission: { confirmDanger: false } },
    snapshots,
    changes,
    requestGate: async () => true
  }
  const teardown = async () => {
    session.close()
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { mock, deviceId, changes, ctx, teardown }
}

test('save_configuration：出站纯 CR，[Y/N] 不被提前应答，答 y 后真实完成', async () => {
  const { mock, deviceId, changes, ctx, teardown } = await setup([
    { match: /^save$/i, respond: () => ({ text: 'Are you sure to continue? (y/n)[n]:', noPrompt: true }) },
    { match: /^y$/i, respond: () => ({ text: 'It will take several minutes to save configuration file, please wait...' }) }
  ])
  try {
    const res = await saveConfiguration.handler({ deviceId }, ctx)
    assert.equal(res.ok, true, JSON.stringify(res.error))
    assert.ok(mock.receivedCommands.includes('y'))
    assert.equal(changes.latest(deviceId).result, 'ok')
  } finally {
    await teardown()
  }
})

test('save_configuration：交换机两段交互（[Y/N] + 文件名提示答空行）', async () => {
  const { mock, deviceId, changes, ctx, teardown } = await setup([
    {
      match: /^save$/i,
      respond: () => ({ text: 'The current configuration will be written to the device.\r\nAre you sure to continue?[Y/N]:', noPrompt: true })
    },
    {
      match: /^y$/i,
      respond: () => ({ text: 'Please input the file name(*.cfg)[flash:/vrpcfg.cfg]:', noPrompt: true })
    },
    { match: /^$/, respond: () => ({ text: 'Save the configuration successfully.' }) }
  ])
  try {
    const res = await saveConfiguration.handler({ deviceId }, ctx)
    assert.equal(res.ok, true, JSON.stringify(res.error))
    assert.ok(mock.receivedCommands.includes('y'))
    assert.ok(mock.receivedCommands.includes(''), '文件名提示应代答空行接受默认文件名')
    assert.equal(changes.latest(deviceId).result, 'ok')
  } finally {
    await teardown()
  }
})
