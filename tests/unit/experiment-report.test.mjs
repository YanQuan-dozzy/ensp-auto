import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildJson, buildMarkdown, cardMetaOf, checkExperiment, collectSessionReport, writeCompareReport,
  collectChangeReport, SessionTreeStore, TOOLS, CARD_META_MAX_CHARS
} from '../.build/harness.mjs'

const root = { id: 'root', title: '跨设备实验', nodeCount: 3, createdAt: 1, updatedAt: 3 }
const user = { id: 'root', role: 'user', content: '验证连通性', parentId: null, createdAt: 1 }
const tool = (id, name, fields) => ({
  id, parentId: 'root', role: 'tool', content: name, createdAt: 2,
  toolCall: { name, callId: id, ok: true, args: {}, ...fields }
})

test('报告逐分支区分工具执行与验收结论，保留未通过和无法判定的原因', () => {
  const cardMeta = {
    total: 3, passed: 1, failed: 1, errors: 1, allPassed: false, items: [
      { label: '地址 | 配置', deviceId: 'r1', status: 'fail', reason: '缺少网关\n请核对' },
      { label: 'ARP', deviceId: 'r2', status: 'error', reason: '<未连接>' }
    ]
  }
  const a = tool('a', 'check_experiment', { cardMeta, summary: '仅 1 项达成' })
  const b = tool('b', 'check_experiment', { cardMeta: {
    total: 1, passed: 1, failed: 0, errors: 0, allPassed: true,
    items: [{ label: '修复后', deviceId: 'r1', status: 'pass' }]
  } })
  const nodes = [user, a, b]
  const md = buildMarkdown(root, nodes)
  assert.match(md, /分支 1\/2[\s\S]*仅 1 项达成[\s\S]*实验验收 · 未通过/)
  assert.match(md, /地址 \\\| 配置 \| 未通过 \| 缺少网关 请核对/)
  assert.match(md, /ARP \| 无法判定 \| &lt;未连接&gt;/)
  assert.match(md, /仅保留 2\/3 项明细/)
  assert.match(md, /分支 2\/2[\s\S]*实验验收 · 全部通过/)
  const json = JSON.parse(buildJson(root, nodes))
  assert.deepEqual(json.summary.acceptance.map(r => r.verdict), ['未通过', '全部通过'])
  assert.equal(json.summary.succeeded, 2)
  assert.deepEqual(json.nodes, nodes)
})

test('旧记录、矛盾统计、未完成或失败的验收调用不能证明实验通过', () => {
  for (const extra of [
    {}, { cardMeta: { allPassed: true } },
    { cardMeta: { allPassed: true, total: 1, passed: 1, failed: 0, errors: 0, items: [{ status: 'fail' }] } },
    { ok: false, errorCode: 'ABORTED' }, { ok: undefined }
  ]) {
    const md = buildMarkdown(root, [user, tool('t', 'check_experiment', extra)])
    assert.doesNotMatch(md, /全部通过/)
    assert.match(md, /缺少可靠验收结果/)
    if (extra.errorCode) assert.match(md, /执行失败 · ABORTED/)
  }
})

test('超长验收原因按完整行缩减到卡片预算内，汇总不丢失', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({
    deviceId: 'r' + i, label: '路由', status: 'fail', kind: 'route', reason: '带有"引号"'.repeat(80)
  }))
  const meta = cardMetaOf(checkExperiment, {}, { ok: true, data: { total: 80, passed: 0, failed: 80, errors: 0, items } })
  assert.ok(meta.items.length > 0 && meta.items.length < 40)
  assert.equal(meta.failed, 80)
  assert.ok(JSON.stringify(meta).length <= CARD_META_MAX_CHARS)
  const md = buildMarkdown(root, [user, tool('t', 'check_experiment', { cardMeta: meta })])
  assert.match(md, /未达成 80 项/)
  assert.match(md, /仅保留 \d+\/80 项明细/)
})

test('诊断工具的真实投影能进入报告，截断或未连接设备不会呈现为已采集', async () => {
  const spec = TOOLS.find(t => t.name === 'collect_device_diagnostics')
  const result = await spec.handler({ deviceIds: ['r1', 'r2'] }, {
    settings: {},
    sessions: { get: id => id === 'r1' ? { name: 'AR1', exec: async () => ({ ok: true, clean: '设备原始日志', truncated: true }) } : undefined }
  })
  const node = tool('d', spec.name, {
    ok: result.ok, summary: spec.summarize({}, result), cardMeta: cardMetaOf(spec, {}, result)
  })
  const md = buildMarkdown(root, [user, node])
  assert.match(md, /故障诊断/)
  assert.match(md, /AR1（r1） \| 0 \| 0 \| 7 \| 0 \| 回显截断（TRUNCATED）/)
  assert.match(md, /r2 \| 0 \| 0 \| 0 \| 7 \| 设备未连接（NOT_CONNECTED）/)
  assert.doesNotMatch(md, /设备原始日志/)
})

test('导出隐藏结构化凭据及节点参数预览，保留原始会话，工具参数不能结束代码块', () => {
  const secret = 'example-secret-value'
  const node = tool('n', 'example', { args: { nested: { apiKey: secret }, data: '````' } })
  node.content = 'example(' + secret + ')'
  for (const format of [buildMarkdown, buildJson]) {
    const report = format(root, [user, node])
    assert.equal(report.includes(secret), false)
    assert.match(report, /已隐藏/)
    if (format === buildMarkdown) assert.match(report, /`````json/)
  }
  assert.equal(node.toolCall.args.nested.apiKey, secret)
  assert.ok(node.content.includes(secret))
})

test('深会话、断链和环形引用的记录均能导出且只显示一次', () => {
  const nodes = [user]
  for (let i = 1; i <= 12000; i++) {
    nodes.push({ ...user, id: String(i), parentId: nodes.at(-1).id, content: '步骤' + i })
  }
  nodes.push({ ...user, id: 'x', parentId: 'missing', content: '孤立文本' })
  nodes.push({ ...user, id: 'cycle', parentId: 'cycle', content: '循环文本' })
  const md = buildMarkdown({ ...root, integrity: 'damaged' }, nodes)
  assert.match(md, /会话记录可能不完整/)
  assert.match(md, /步骤12000/)
  assert.match(md, /未关联记录[\s\S]*孤立文本/)
  assert.equal(md.split('循环文本').length, 2)
})

test('连续导出会话、对比与配置报告分别保留完整文件，不覆盖前一次内容', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensp-report-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new SessionTreeStore({ dir: path.join(dir, 'history') })
  const n = store.createRoot('连通性实验')
  const paths = new Set()
  for (const step of ['首次', '复测']) {
    const a = collectSessionReport(store, dir, n.id, 'md')
    const b = collectSessionReport(store, dir, n.id, 'json')
    const c = writeCompareReport(dir, '对比', step)
    const d = collectChangeReport([], dir, {}, { title: '配置记录' })
    for (const file of [a, b, c, d]) paths.add(file.path)
    assert.equal(JSON.parse(fs.readFileSync(b.path, 'utf8')).root.id, n.id)
    assert.match(fs.readFileSync(a.path, 'utf8'), /实验概览/)
    assert.equal(fs.readFileSync(c.path, 'utf8'), step)
  }
  assert.equal(paths.size, 8)
  for (const file of paths) assert.ok(fs.statSync(file).size)
})
