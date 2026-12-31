/**
 * 拓扑核心测试（v0.3）：
 * - parseLldpNeighbors：VRP 邻居表格解析（4 列 / 3 列两种版面）
 * - deriveTopology：Mock 探针上推导出结构化拓扑（去重、占位节点、跳过失败设备）
 * - mergeTopology / guessRole / emptyTopology：降级合并与角色推断
 * - toMcpTools：TypeBox schema 输出含 required/properties，danger 工具不外露
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseLldpNeighbors,
  deriveTopology,
  mergeTopology,
  guessRole,
  emptyTopology,
  toMcpTools,
  TOOLS,
  linkPairKey,
  linkIdentity,
  normalizeLineType,
  isDashedLineType
} from '../.build/harness.mjs'

function probe(id, name, model, neighbors) {
  return {
    id,
    name,
    ...(model ? { model } : {}),
    exec: async (cmd) => {
      assert.equal(cmd, 'display lldp neighbor')
      if (neighbors === null) return { ok: false, clean: '', error: 'LLDP is not enabled' }
      return { ok: true, clean: neighbors }
    }
  }
}

const LLDP_4COL = [
  'Local Intf   Neighbor Dev    Neighbor Intf   Exptime(s)',
  'GE0/0/1      SW1             GE0/0/1         120',
  'GE0/0/2      PC-1            GE0/0/24        121',
  ''
].join('\n')

const LLDP_AR1 = ['GE0/0/1  SW1  GE0/0/1  120', ''].join('\n')
const LLDP_SW1 = [
  'GE0/0/1  AR1  GE0/0/1  120',
  'GE0/0/2  PC-1  GE0/0/24  121',
  ''
].join('\n')

test('parseLldpNeighbors 解析 4 列版面', () => {
  const rows = parseLldpNeighbors(LLDP_4COL)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], {
    localIntf: 'GE0/0/1',
    neighborName: 'SW1',
    neighborIntf: 'GE0/0/1'
  })
  assert.deepEqual(rows[1], {
    localIntf: 'GE0/0/2',
    neighborName: 'PC-1',
    neighborIntf: 'GE0/0/24'
  })
})

test('parseLldpNeighbors 跳过表头与噪声行', () => {
  const rows = parseLldpNeighbors('System name  Local Intf\n------------\nGE0/0/1  AR1  GE0/0/1  120\n')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].neighborName, 'AR1')
})

test('deriveTopology：两端相互上报只留一条链路，未知邻居生成占位节点', async () => {
  const probes = [
    probe('127.0.0.1:2001', 'AR1', 'AR2220', LLDP_AR1),
    probe('127.0.0.1:2002', 'SW1', 'S5700', LLDP_SW1)
  ]
  const t = await deriveTopology(probes)
  // AR1 → SW1、SW1 → AR1 两条上报去重为一条；SW1 → PC-1 一条
  assert.equal(t.links.length, 2)
  const ar1sw1 = t.links.filter(
    (l) =>
      (l.from === '127.0.0.1:2001' && l.to === '127.0.0.1:2002') ||
      (l.from === '127.0.0.1:2002' && l.to === '127.0.0.1:2001')
  )
  assert.equal(ar1sw1.length, 1)
  // PC-1 未匹配到已知设备 → 占位节点
  assert.ok(t.nodes.some((n) => n.id === 'neighbor:PC-1'))
  assert.ok(
    t.nodes.some(
      (n) => n.name === 'AR1' && n.role === 'router' && n.deviceId === '127.0.0.1:2001'
    )
  )
})

test('两端反向上报同一链路且端口写法不同，交叉并联线仍能独立保留', async () => {
  const a = probe('A', 'A', '', 'GE0/0/1  B  GE0/0/2  120\nGE0/0/2  B  GE0/0/1  120')
  const b = probe('B', 'B', '', 'GigabitEthernet0/0/2  A  GE0/0/1  120\nGE0/0/1  A  GE0/0/2  120')
  for (const probes of [[a, b], [b, a]]) {
    const result = await deriveTopology(probes)
    assert.deepEqual(result.links.map(linkIdentity).sort(), ['A|B|GE0/0/1->GE0/0/2', 'A|B|GE0/0/2->GE0/0/1'])
  }
})

test('重名设备不随遍历顺序误连，未知邻居的大小写变体复用一个节点', async () => {
  const result = await deriveTopology([
    probe('a', 'A', '', 'GE0/0/1  SW1  GE0/0/1  120\nGE0/0/2  PC1  GE0/0/1  120\nGE0/0/3  pc1  GE0/0/2  120'),
    probe('b', 'SW1', '', ''), probe('c', 'sw1', '', '')
  ])
  assert.deepEqual(result.links.map((l) => l.to), ['neighbor:PC1', 'neighbor:PC1'])
  assert.equal(result.nodes.length, 4)
})

test('deriveTopology：同一对设备两条并接链路各自成条（按端口对去重，不再按设备对吞掉）', async () => {
  const lldp = ['GE0/0/1  SW1  GE0/0/1  120', 'GE0/0/2  SW1  GE0/0/2  120', ''].join('\n')
  const t = await deriveTopology([probe('127.0.0.1:2001', 'AR1', 'AR2220', lldp)])
  assert.equal(t.links.length, 2)
  assert.deepEqual(
    t.links.map((l) => l.lineKey).sort(),
    ['GE0/0/1->GE0/0/1', 'GE0/0/2->GE0/0/2']
  )
  assert.deepEqual(
    t.links.map((l) => l.label).sort(),
    ['GE0/0/1 ↔ GE0/0/1', 'GE0/0/2 ↔ GE0/0/2']
  )
})

test('链路身份与线型：设备对 / 一条线 / 虚线类型映射（多线并接与串口虚线的口径）', () => {
  assert.equal(linkPairKey('C2', 'C1'), 'C1|C2')
  assert.equal(
    linkIdentity({ from: 'C1', to: 'C2', lineKey: 'GE0/0/1->GE0/0/1' }),
    'C1|C2|GE0/0/1->GE0/0/1'
  )
  // 同设备对的两条线必须得到不同身份（否则手动层会互相顶掉、删除会连坐）
  assert.notEqual(
    linkIdentity({ from: 'C1', to: 'C2', lineKey: 'GE0/0/1->GE0/0/1' }),
    linkIdentity({ from: 'C1', to: 'C2', lineKey: 'GE0/0/2->GE0/0/2' })
  )
  // 无 lineKey（历史数据）→ 末段为空，上层据此退回「按设备对」的旧语义
  assert.equal(linkIdentity({ from: 'C1', to: 'C2' }), 'C1|C2|')
  // lineName 归一化（大小写容错、空值不落字段、未知类型原样保留）
  assert.equal(normalizeLineType(' copper '), 'Copper')
  assert.equal(normalizeLineType('serial'), 'Serial')
  assert.equal(normalizeLineType('POS'), 'POS')
  assert.equal(normalizeLineType('ATM'), 'ATM')
  assert.equal(normalizeLineType('Custom'), 'Custom')
  assert.equal(normalizeLineType(''), undefined)
  assert.equal(normalizeLineType(undefined), undefined)
  // 线型映射：串口族虚线，铜缆/未知实线
  assert.ok(isDashedLineType('Serial'))
  assert.ok(isDashedLineType('e1'))
  assert.ok(isDashedLineType('POS'))
  assert.ok(!isDashedLineType('Copper'))
  assert.ok(!isDashedLineType('Auto'))
  assert.ok(!isDashedLineType(undefined))
})

test('deriveTopology：LLDP 未开启的设备被跳过，不产出节点错误', async () => {
  const probes = [
    probe('127.0.0.1:2001', 'AR1', 'AR2220', LLDP_AR1),
    probe('127.0.0.1:2002', 'SW1', 'S5700', null)
  ]
  const t = await deriveTopology(probes)
  // SW1 的 LLDP 失败只影响它自己那一端；AR1 仍能报出 AR1↔SW1 链路
  assert.equal(t.links.length, 1)
  assert.equal(t.nodes.length, 2)
})

test('guessRole 按型号/名字推断角色', () => {
  assert.equal(guessRole('AR1', 'AR2220'), 'router')
  assert.equal(guessRole('Core-SW1', 'S5735'), 'switch')
  assert.equal(guessRole('FW1', 'USG6000V'), 'firewall')
  assert.equal(guessRole('USG5500'), 'firewall')
  assert.equal(guessRole('AC1', 'AC6005'), 'wlan')
  assert.equal(guessRole('AP-1', 'AP4050DN'), 'wlan')
  assert.equal(guessRole('Server-1', 'Server'), 'server')
  assert.equal(guessRole('Cloud-1', 'Cloud'), 'cloud')
  assert.equal(guessRole('Hub-1', 'Hub'), 'cloud')
  assert.equal(guessRole('PC-1'), 'pc')
  assert.equal(guessRole('某设备'), 'unknown')
})

test('mergeTopology：手动节点覆盖、链路去重、source 标记', () => {
  const discovered = {
    nodes: [
      { id: 'n1', name: 'AR1', role: 'router', deviceId: '127.0.0.1:2001' },
      { id: 'n2', name: 'SW1', role: 'switch', deviceId: '127.0.0.1:2002' }
    ],
    links: [
      { id: 'l1', from: 'n1', to: 'n2', source: 'discovered' },
      { id: 'l2', from: 'n2', to: 'n3', source: 'discovered' }
    ],
    updatedAt: 0
  }
  const manual = {
    nodes: [{ id: 'n1', name: 'AR1-改', role: 'router', x: 10, y: 20 }],
    links: [{ id: 'l2', from: 'n2', to: 'n3', source: 'manual', label: '手动' }]
  }
  const merged = mergeTopology(discovered, manual)
  const n1 = merged.nodes.find((n) => n.id === 'n1')
  assert.equal(n1.name, 'AR1-改')
  assert.equal(n1.source, 'manual')
  assert.equal(n1.deviceId, '127.0.0.1:2001') // 手动节点缺 deviceId 时从发现结果补齐
  const l2 = merged.links.find((l) => l.id === 'l2')
  assert.equal(l2.label, '手动') // 手动链路优先
  assert.equal(merged.links.length, 2) // l1 保留、l2 去重后剩一条
})

test('emptyTopology 返回空结构', () => {
  const t = emptyTopology()
  assert.deepEqual(t.nodes, [])
  assert.deepEqual(t.links, [])
  assert.equal(typeof t.updatedAt, 'number')
})

test('TypeBox 迁移回归：toMcpTools 输出 required/properties，danger 工具不外露', () => {
  const mcp = toMcpTools(TOOLS)
  const names = mcp.map((t) => t.name)
  assert.ok(names.includes('run_show_command'))
  assert.ok(!names.includes('save_configuration'), 'danger 工具不应出现在 MCP 出口')
  const show = mcp.find((t) => t.name === 'run_show_command')
  assert.equal(show.inputSchema.type, 'object')
  assert.deepEqual(show.inputSchema.required, ['deviceId', 'command'])
  assert.equal(typeof show.inputSchema.properties.deviceId, 'object')
  // apply_config 的嵌套 expectation 含枚举约束
  const apply = mcp.find((t) => t.name === 'apply_config')
  assert.deepEqual(apply.inputSchema.required, ['deviceId', 'commands', 'description'])
  assert.equal(
    apply.inputSchema.properties.expectation.properties.mode.anyOf[0].const,
    'contains'
  )
})
