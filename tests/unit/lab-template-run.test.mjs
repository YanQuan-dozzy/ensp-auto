import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TOOLS, buildTemplateTaskSteps, findLabTemplate } from '../.build/harness.mjs'

const list = TOOLS.find(t => t.name === 'list_lab_templates')
const run = TOOLS.find(t => t.name === 'run_lab_template')
const template = 'static-route-basic'

function setup(onCommand, models = ['AR2220', 'AR2220']) {
  const sent = []
  const devices = models.map((model, i) => ({
    id: 'd' + (i + 1), model, connected: true, view: 'system',
    async exec(cmd) {
      sent.push([this.id, cmd])
      const clean = cmd.startsWith('ping ') ? '3 packet(s) transmitted, 3 packet(s) received, 0% packet loss'
        : cmd === 'display ip routing-table' ? '1.1.1.1/32\n2.2.2.2/32'
        : cmd === 'display current-configuration' ? 'sysname Huawei' : ''
      return { clean, ok: true, settled: 'prompt', ...(onCommand?.(cmd, this.id) ?? {}) }
    }
  }))
  const ctx = {
    sessions: { list: () => devices, get: id => devices.find(d => d.id === id) },
    snapshots: { save: id => ({ id: 's-' + id, complete: true }) },
    changes: { add() {} }, settings: {}
  }
  return { ctx, sent }
}

test('模板预览先保留后置的显式角色，返回计划与实际执行一致，不提前访问设备', async () => {
  const { ctx, sent } = setup()
  const preview = await list.handler({ template, deviceMap: { R2: ' d1 ' } }, ctx)
  assert.equal(preview.data.ready, true)
  assert.deepEqual(preview.data.plan.deviceMap, { r1: 'd2', r2: 'd1' })
  assert.equal(preview.data.devices[0].commands.length, 7)
  assert.equal(preview.data.plan.ipPlan.length, 4)
  assert.equal(sent.length, 0)
  const result = await run.handler({ template, deviceMap: preview.data.plan.deviceMap }, ctx)
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assert.equal(result.data.allConnected, true)
  assert.equal(sent[0][0], 'd2')
  assert.deepEqual(result.data.verifies.map(v => v.from), ['d2', 'd1'])
})

test('模板拒绝重复、空值、未知角色与离线设备，错误映射不能退回自动下发', async () => {
  const { ctx, sent } = setup()
  for (const deviceMap of [{ r1: 'd1', r2: 'd1' }, { r1: ' ' }, { r1: 'off' }, { router2: 'd2' },
    { r1: 'd1', R1: 'd2' }, { r2: 1 }, [], null, 'd1']) {
    assert.equal((await run.handler({ template, deviceMap }, ctx)).error.code, 'BAD_PARAM')
  }
  assert.deepEqual(sent, [])
})

test('缺设备时各角色仅列一次，模板命令不受预览副本改动影响，自动分配避开异类设备', async () => {
  const t = findLabTemplate(template)
  assert.deepEqual(buildTemplateTaskSteps(t, {}).missingRoles, ['r1', 'r2'])
  const { ctx, sent } = setup(undefined, ['S5700', 'AR2220'])
  const preview = await list.handler({ template }, ctx)
  assert.equal(preview.data.ready, false)
  assert.equal(preview.data.plan.deviceMap.r1, 'd2')
  preview.data.devices[0].commands.pop()
  assert.equal(t.devices[0].commands.length, 7)
  const result = await run.handler({ template }, ctx)
  assert.equal(result.error.code, 'UNMET')
  assert.deepEqual(result.data.plan.missingRoles, ['r2'])
  assert.equal(sent.length, 0)
})

test('配置失败时不再 ping，失败设备、快照和未执行的验证项仍可核对', async () => {
  const { ctx, sent } = setup((cmd, id) => id === 'd1' && cmd.startsWith('ip address') ? { ok: false, error: '配置失败' } : {})
  const result = await run.handler({ template }, ctx)
  assert.equal(result.error.code, 'PARTIAL_FAILED')
  assert.equal(sent.some(([,cmd]) => cmd.startsWith('ping ')), false)
  assert.equal(result.data.skippedChecks.length, 2)
  assert.equal(result.data.config.failed[0].deviceId, 'd1')
  assert.ok(result.data.config.snapshots.length)
})

test('配置成功但不可达、回显不明或查询抛错时不误报模板成功', async () => {
  for (const [verdict, clean] of [['unreachable', '3 packet(s) transmitted, 0 packet(s) received, 100% packet loss'],
    ['unknown', 'no statistics'], ['error', 'throw']]) {
    const { ctx } = setup((cmd, id) => {
      if (!cmd.startsWith('ping ') || id !== 'd1') return
      if (clean === 'throw') throw Error('诊断中断')
      return { clean }
    })
    const r = await run.handler({ template }, ctx)
    assert.equal(r.error.code, 'VERIFY_FAILED')
    assert.equal(r.data.config.succeeded, 2)
    assert.deepEqual(r.data.verifies.map(v => v.verdict), [verdict, 'reachable'])
    assert.equal(r.data.allConnected, false)
  }
})

test('双链路聚合在两端配置完成后核对指定成员，单链路 up 不算通过', async () => {
  for (const second of ['GigabitEthernet0/0/10 Up 1', 'GE0/0/10 Down 1', 'GE0/0/11 Up 1']) {
    const reads = { d1: 0, d2: 0 }
    const { ctx, sent } = setup((cmd, id) => {
      if (cmd !== 'display eth-trunk 1') return
      reads[id]++
      const member = id === 'd1' ? second : 'GE0/0/10 Up 1'
      const state = reads[id] === 1 ? 'down' : 'up'
      return { clean: `Eth-Trunk1's state information is:\nOperate status: ${state}\nGE0/0/9 Up 1\n${member}` }
    }, ['S5700', 'S5700'])
    const args = { template: 'eth-trunk-double-link' }
    const preview = await list.handler(args, ctx)
    assert.equal(preview.data.plan.plannedChecks[0].kind, 'eth_trunk')
    const r = await run.handler(args, ctx)
    assert.deepEqual(reads, { d1: 2, d2: 2 })
    assert.equal(sent.some(([,cmd]) => cmd.startsWith('ping ')), false)
    assert.equal(r.data.allConnected, undefined)
    assert.equal(r.data.allChecksPassed, second.startsWith('Gigabit'))
    if (!r.data.allChecksPassed) {
      assert.equal(r.error.code, 'VERIFY_FAILED')
      assert.match(r.data.verifies[0].error, /GE0\/0\/10/)
    } else assert.equal(r.ok, true)
  }
})

test('NAT 模板只接受目标出口、ACL 和 Easy IP 类型出现在同一条记录', async () => {
  const exp = findLabTemplate('nat-easy-ip').devices[0].expectation
  const match = line => new RegExp(exp.expect, 'i').test(line)
  assert.equal(match('GigabitEthernet0/0/1   2000   current-interface  easyip'), true)
  assert.equal(match('GE0/0/1 2000 202.100.1.1 EasyIP'), true)
  assert.equal(match('GE0/0/10 2000 current-interface easyip'), false)
  assert.equal(match('GE0/0/1 20001 current-interface easyip'), false)
  assert.equal(match('GE0/0/1 2000 pool address-group'), false)
  const { ctx } = setup(cmd => cmd === 'display nat outbound'
    ? { clean: 'GE0/0/10 2000 current-interface easyip' } : undefined)
  const r = await run.handler({ template: 'nat-easy-ip' }, ctx)
  assert.equal(r.ok, false)
  assert.equal(r.data.config.succeeded, 0)
})

test('模板收尾验证中止，后续探测立即停止，已完成项保留', async () => {
  const ac = new AbortController()
  const { ctx, sent } = setup(cmd => { if (cmd.startsWith('ping ')) ac.abort() })
  const r = await run.handler({ template }, { ...ctx, signal: ac.signal })
  assert.equal(r.error.code, 'ABORTED')
  assert.equal(sent.filter(([,cmd]) => cmd.startsWith('ping ')).length, 1)
  assert.equal(r.data.verifies.length, 1)
  assert.equal(r.data.skippedChecks.length, 1)
})
