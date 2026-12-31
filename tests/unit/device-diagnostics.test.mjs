import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TOOLS, cardMetaOf } from '../.build/harness.mjs'

const spec = TOOLS.find(t => t.name === 'collect_device_diagnostics')
const result = (clean, fields = {}) => ({ ok: true, settled: 'prompt', clean, ...fields })
function context(devices, signal) {
  return {
    settings: { concurrency: { maxParallel: 1 } }, signal,
    sessions: {
      get: id => devices[id],
      list: () => Object.keys(devices).map(id => ({ id, connected: true }))
    }
  }
}

test('诊断按首次出现顺序去重，指定的离线设备与空回显均保留，报告不保存日志原文', async () => {
  let calls = 0
  const ctx = context({ r1: { exec: async cmd => {
    calls++
    if (cmd === 'display arp') return result(cmd)
    if (cmd === 'display logbuffer') return result(cmd + '\r\ndisplay clock\n日志内容' + 'a'.repeat(800))
    return result('ok')
  } } })
  const res = await spec.handler({ deviceIds: [' r1 ', 'off', 'r1'] }, ctx)
  assert.equal(calls, 7)
  assert.equal(res.ok, true)
  assert.equal(res.data.complete, false)
  const [first, second] = res.data.devices
  assert.equal(first.deviceId, 'r1')
  assert.equal(first.collected, 6)
  assert.equal(first.empty, 1)
  assert.match(first.checks.at(-1).excerpt, /^display clock\n日志内容/)
  assert.equal(first.checks.at(-1).excerptClipped, true)
  assert.equal(second.skipped, 7)
  assert.equal(second.checks[0].errorCode, 'NOT_CONNECTED')
  const meta = cardMetaOf(spec, {}, res)
  assert.match(meta.devices[0].issues, /ARP 表 · 空回显（EMPTY）/)
  assert.equal(meta.devices[1].issues, '设备未连接（NOT_CONNECTED）')
  assert.doesNotMatch(JSON.stringify(meta), /日志内容/)
  assert.match(spec.summarize({}, res), /6\/14/)
})

test('诊断遇到设备异常与残缺证据时保留其他结果，等待应答时不再发送查询', async () => {
  let calls = 0
  const ctx = context({
    a: { exec: async () => {
      calls++
      if (calls === 1) throw Error('断流')
      if (calls === 2) return result('部分日志', { truncated: true })
      if (calls === 3) return result('损坏', { decodeIssues: true })
      return result('[Y/N]', { awaitingConfirm: true })
    } },
    b: { exec: async () => result('正常回显') }
  })
  const res = await spec.handler({}, ctx)
  const [a, b] = res.data.devices
  assert.deepEqual(a.checks.slice(0, 4).map(c => c.errorCode), ['FAILED', 'TRUNCATED', 'DECODE', 'BUSY'])
  assert.equal(a.skipped, 3)
  assert.equal(calls, 4)
  assert.equal(b.collected, 7)
  assert.equal(res.data.complete, false)
  assert.equal(res.ok, true)
})

test('诊断取消时保留已采集结果，后续命令和未启动设备不再访问', async () => {
  const ac = new AbortController()
  let calls = 0
  const device = { exec: async () => { calls++; ac.abort(); return result('已完成') } }
  const res = await spec.handler({}, context({ a: device, b: device }, ac.signal))
  assert.equal(res.error.code, 'ABORTED')
  assert.equal(calls, 1)
  assert.deepEqual(res.data.devices.map(d => d.skipped), [6, 7])
  assert.equal(res.data.devices[0].checks[0].excerpt, '已完成')
  assert.equal(res.data.devices[1].checks[0].errorCode, 'ABORTED')
})

test('错误的设备范围不会扩大成全设备采集，全部离线时附带缺失明细', async () => {
  let calls = 0
  const ctx = context({ a: { exec: async () => { calls++; return result('x') } } })
  for (const deviceIds of [[], [''], null, 'abc', [1]]) {
    assert.equal((await spec.handler({ deviceIds }, ctx)).error.code, 'BAD_PARAM')
  }
  assert.equal(calls, 0)
  const res = await spec.handler({ deviceIds: ['off'] }, ctx)
  assert.equal(res.error.code, 'NOT_CONNECTED')
  assert.equal(res.data.devices[0].skipped, 7)
})
