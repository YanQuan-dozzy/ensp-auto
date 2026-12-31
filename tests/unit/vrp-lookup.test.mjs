import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TOOLS, lookupVrpTopic, listVrpErrorCodes, explainVrpError, preflightCommands } from '../.build/harness.mjs'

const lookup = TOOLS.find(t => t.name === 'lookup_vrp_command')

test('知识库支持复制的提示符、进程号和目的地址，优先匹配完整命令', () => {
  for (const [text, id, syntax] of [
    ['<AR1> display ip routing-table 192.168.10.2', 'troubleshoot', 'display ip routing-table'],
    ['[AR2]display OSPF 10 peer brief', 'ospf', 'display ospf peer'],
    ['display ip interface brief | include up', 'interface', 'display ip interface brief'],
    ['port trunk allow-pass vlan 10 20', 'vlan', 'port trunk allow-pass vlan'],
    ['display eth-trunk 1', 'eth_trunk', 'display eth-trunk'],
    ['display ip routing-table protocol rip', 'rip', 'display ip routing-table protocol rip']
  ]) {
    const result = lookupVrpTopic(text)
    assert.equal(result.entry?.id, id, text)
    assert.ok(result.matchedCommands?.some(c => c.syntax.startsWith(syntax)), text)
  }
})

test('错误码全部可直接查到诊断依据，工具摘要使用真实命中主题', async () => {
  for (const code of listVrpErrorCodes()) {
    const args = { topic: code.toLowerCase() }
    const res = await lookup.handler(args, {})
    assert.equal(res.data.topic, 'error_ref', code)
    assert.equal(res.data.diagnosis.code, code)
    assert.ok(res.data.diagnosis.fixes.length)
    assert.ok(lookup.summarize(args, res).includes(res.data.title))
  }
  assert.equal(explainVrpError('constructor'), null)
  assert.equal((await lookup.handler({ topic: 42 }, {})).error.code, 'BAD_PARAM')
})

test('协议名不跨英文单词误命中，保留中文描述与全角关键词的检索', () => {
  for (const q of ['i', 'shipping', 'native', 'tripping', 'trip', '||']) {
    assert.equal(lookupVrpTopic(q).matched, false, q)
  }
  assert.equal(lookupVrpTopic('ＯＳＰＦ邻居起不来').entry.id, 'ospf')
  assert.equal(lookupVrpTopic('静态路由').entry.id, 'static_route')
})

test('VLAN 预检按区间核对混合范围，非法大上界不展开', () => {
  const rules = commands => preflightCommands(commands).map(p => p.rule)
  assert.ok(!rules(['vlan batch 10 to 20 30 40 to 45', 'interface Vlanif 12', 'interface Vlanif 43']).includes('vlanif-without-vlan'))
  const bad = rules(['vlan batch 1 to 50000', 'interface Vlanif 10'])
  assert.ok(bad.includes('vlan-id-range'))
  assert.ok(bad.includes('vlanif-without-vlan'))
})
