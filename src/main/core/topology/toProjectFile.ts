import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Topology, TopologyLink, TopologyNode } from './model'
import { guessRole } from './model'
import { interfaceKey } from '@shared/interface-name'
import { lineKeyOfPorts } from '@shared/topology-link'
import { MAX_DEVICE_INTERFACES, MAX_TOPO_FILE_BYTES, parseTopoXml, resolveInterfaceName } from './fromProjectFile'
import { parseDeviceId } from '@shared/transport'
import { atomicWriteFileSync } from '../fs/atomic'

/**
 * 工程文件写回（v1.1 / F-5.7 反向）：Topology → eNSP .topo 明文 XML。
 *
 * 与 fromProjectFile 成对：解析器能读的字段，这里原样写回（<dev> / <line> / 自闭合
 * interfacePair / cx/cy / com_port），保证 round-trip 自洽。写法贴近真机新版：
 * - <dev id=UUID>（uuid 由 name+model 确定性哈希生成，同拓扑多次保存不抖动）
 * - com_port：先保留已有端口和工程中无控制台的节点，再从 startPort 起递增分配
 * - 坐标：有 x/y 用之，无则网格布局
 * - 接口序号：先保留已有连线两端的接口，再为未指定接口的连线分配空闲位置
 * - 编码默认 UTF-16LE + BOM（真机 encoding="UNICODE" 形态），解析器自动识别
 *
 * 已知边界（防过度工程，留注释）：
 * - 没有接口表的网络设备默认生成 32 个 GE 口，不推断真实型号的板卡容量；
 * - 不写 srcBoundRectX/Y 等布线坐标，交给 eNSP 打开后自动布线；
 * - eNSP 加载生成工程的稳定性属真机联调事项（与 README 已知限制同类）。
 */

export interface TopoWriteOptions {
  /** 起始 console 端口（默认 2000；分配时跳过拓扑内已占用端口） */
  startPort?: number
  /** 输出编码：utf16le（BOM，贴近真机）或 utf8（便于 diff），默认 utf16le */
  encoding?: 'utf16le' | 'utf8'
  /** 无坐标节点的网格布局间距（默认 180，横向隔 1.5 倍、4 列换行） */
  gridSpacing?: number
}

export interface TopoWriteReport {
  devices: number
  links: number
  encoding: 'utf16le' | 'utf8'
  /** 设备 name → com_port 分配表（含沿用已有与本次新分配） */
  ports: Record<string, number>
  /** 生成过程提示（如端口冲突重分配） */
  warnings: string[]
}

/** 确定性 UUID（seed 相同则结果相同），供 <dev id> 使用 */
export function stableGuid(seed: string): string {
  const h = createHash('md5').update(seed).digest()
  h[6] = (h[6]! & 0x0f) | 0x50
  h[8] = (h[8]! & 0x3f) | 0x80
  const hex = h.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`.toUpperCase()
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 仅沿用本机控制台端口，远程 SSH 端口不能直接当作 eNSP 的 com_port。 */
function portFromDeviceId(deviceId: string | undefined): number {
  if (!deviceId) return Number.NaN
  const t = parseDeviceId(deviceId)
  if (!t || t.transport !== 'telnet' || t.port < 1 || t.port > 65535) return Number.NaN
  return t.port
}

/** 每个节点分配唯一的 console 端口：已有 deviceId 沿用，新节点从 startPort 递增跳过已用 */
function assignPorts(
  nodes: TopologyNode[],
  startPort: number
): { ports: Map<string, number>; warnings: string[] } {
  const ports = new Map<string, number>()
  const used = new Set<number>()
  const warnings: string[] = []
  // 先登记所有已有端口，自动分配的节点即使排在最前面也不会挤走后面的设备。
  for (const n of nodes) {
    const existing = portFromDeviceId(n.deviceId)
    if (Number.isFinite(existing) && !used.has(existing)) {
      used.add(existing)
      ports.set(n.id, existing)
      continue
    }
    if (Number.isFinite(existing)) {
      warnings.push(`节点 ${n.name} 端口 ${existing} 与其它设备冲突，重新分配`)
    } else if (n.consoleDisabled) {
      ports.set(n.id, 0)
    }
  }
  let next = startPort
  for (const n of nodes) {
    if (ports.has(n.id)) continue
    while (used.has(next)) next++
    if (next > 65535) throw new Error(`从 ${startPort} 开始的可用控制台端口不足，请调低起始端口`)
    ports.set(n.id, next++)
  }
  return { ports, warnings }
}

/** 端口索引按设备独立分配。分两遍处理，避免画布中排在前面的手绘线占用工程端口。 */
function planInterfaces(nodes: TopologyNode[], links: TopologyLink[], warnings: string[]) {
  const devices = new Map(nodes.map((node) => {
    const role = guessRole(node.name, node.model)
    const isSwitch = role === 'switch'
    const names = node.interfaces?.slice() ?? []
    const indices = new Map(names.map((name, i) => [interfaceKey(name), i]))
    return [node.id, { node, role, isSwitch, names, indices, taken: new Set<number>(), cursor: 0, highest: -1 }]
  }))
  function assign(id: string, port?: string): number | undefined {
    const d = devices.get(id)!
    let index: number
    if (port) {
      const key = interfaceKey(port)
      const ge = /^GE0\/0\/(\d+)$/.exec(key)
      const fallback = !d.names.length && ge ? Number(ge[1]) - Number(d.isSwitch) : -1
      index = d.indices.get(key) ?? fallback
      if (index < 0 || index >= MAX_DEVICE_INTERFACES || d.taken.has(index)) {
        warnings.push(`${d.node.name} 的接口 ${port} 无法匹配或已被占用，已改用空闲接口`)
        return undefined
      }
    } else {
      while (d.taken.has(d.cursor)) d.cursor++
      index = d.cursor++
      if (index >= MAX_DEVICE_INTERFACES) throw new Error(`${d.node.name} 的接口数量超过导出上限`)
      if (d.names.length && index >= d.names.length) {
        throw new Error(`${d.node.name} 的接口已用完，请检查连线和接口表`)
      }
    }
    d.taken.add(index)
    d.highest = Math.max(d.highest, index)
    return index
  }
  const pairs = links.map((link) => {
    const ports = link.lineKey?.includes('->') ? link.lineKey.split('->') : link.label?.split('↔')
    const [from, to] = ports?.length === 2 ? ports : []
    return { link, src: from ? assign(link.from, from.trim()) : undefined, dst: to ? assign(link.to, to.trim()) : undefined }
  })
  const edges = pairs.map(({ link, src, dst }) => ({
    link, srcIndex: src ?? assign(link.from)!, tarIndex: dst ?? assign(link.to)!
  }))
  return { devices, edges }
}

/** 标准接口组用 count 保持紧凑，非连续或跨槽位的表按有序三元组写出。 */
function interfaceXml(names: string[], isSwitch: boolean, defaultCount: number): string[] {
  if (!names.length || names.every((name, i) => name === resolveInterfaceName([], i, isSwitch))) {
    const count = names.length || defaultCount
    return [`<interface sztype="Ethernet" interfacename="GE" count="${count}" />`]
  }
  return names.map((name) => {
    const match = /^([\w.-]+?)(\d+)\/(\d+)\/(\d+)$/.exec(name)
    if (!match) throw new Error(`接口 ${name} 无法转换为工程中的槽位编号`)
    const [, type, slot, card, port] = match
    return `<interface type="${type}" slotIndex="${slot}" cardIndex="${card}" interfaceIndex="${port}" />`
  })
}

/** 坐标：有 x/y 用之；无则网格布局（产能稳定性优先，同一拓扑顺序确定不变） */
function assignPositions(nodes: TopologyNode[], gridSpacing: number): Map<string, { x: number; y: number }> {
  const pos = new Map<string, { x: number; y: number }>()
  const hasCoord = (n: TopologyNode): boolean =>
    n.x !== undefined && n.y !== undefined && Number.isFinite(n.x) && Number.isFinite(n.y)
  let col = 0
  let row = 0
  for (const n of nodes) {
    if (hasCoord(n)) {
      pos.set(n.id, { x: n.x!, y: n.y! })
      continue
    }
    const x = 100 + col * (gridSpacing * 1.5)
    const y = 100 + row * gridSpacing
    col += 1
    if (col >= 4) {
      col = 0
      row += 1
    }
    pos.set(n.id, { x, y })
  }
  return pos
}

/** Topology → 明文 XML（无文件副作用） */
export function topologyToXml(topo: Topology, opts?: TopoWriteOptions): { xml: string; report: TopoWriteReport } {
  const { xml, report } = buildProject(topo, opts)
  return { xml, report }
}

function buildProject(topo: Topology, opts?: TopoWriteOptions) {
  const startPort = opts?.startPort ?? 2000
  if (!Number.isInteger(startPort) || startPort < 1 || startPort > 65535) {
    throw new Error('控制台起始端口必须是 1 到 65535 的整数')
  }
  const gridSpacing = opts?.gridSpacing && opts.gridSpacing > 0 ? opts.gridSpacing : 180

  // 过滤删除墓碑（合并结果已过滤，再做一次兜底）
  const nodes = topo.nodes.filter((n) => !n.deleted)
  const links = topo.links.filter((l) => !l.deleted)

  const { ports, warnings } = assignPorts(nodes, startPort)
  const pos = assignPositions(nodes, gridSpacing)
  const nodeIds = new Set(nodes.map((n) => n.id))
  const names = new Set(nodes.map((n) => n.name.trim().toLowerCase()))
  if (nodeIds.size !== nodes.length || names.has('') || names.size !== nodes.length) {
    throw new Error('工程设备 ID 或名称重复、名称为空，请先核对设备列表')
  }
  const visibleLinks = links.filter((l) => l.from !== l.to && nodeIds.has(l.from) && nodeIds.has(l.to))
  if (visibleLinks.length !== links.length) warnings.push(`已跳过 ${links.length - visibleLinks.length} 条端点无效的连线`)
  const { devices, edges } = planInterfaces(nodes, visibleLinks, warnings)

  const charset = opts?.encoding === 'utf8' ? 'UTF-8' : 'UNICODE'
  const out: string[] = [`<?xml version="1.0" encoding="${charset}" ?>`, '<topo version="1.3.00.100">']
  out.push('    <devices>')
  for (const n of nodes) {
    const id = stableGuid(`ensp-auto:${n.id}`)
    const p = pos.get(n.id) ?? { x: 100, y: 100 }
    const port = ports.get(n.id) ?? 0
    out.push(
      `        <dev id="${id}" name="${escapeXml(n.name)}" model="${escapeXml(n.model ?? '')}" com_port="${port}" bootmode="0" cx="${p.x.toFixed(6)}" cy="${p.y.toFixed(6)}">`
    )
    // 终端类设备（PC/Cloud/Server）真机样例无 slot 声明；网络设备给足 GE 数量
    const device = devices.get(n.id)!
    if (device.names.length || !['pc', 'server', 'cloud'].includes(device.role)) {
      out.push('            <slot number="slot17" isMainBoard="1">')
      for (const declaration of interfaceXml(device.names, device.isSwitch, Math.max(32, device.highest + 1))) {
        out.push('                ' + declaration)
      }
      out.push('            </slot>')
    }
    out.push('        </dev>')
  }
  out.push('    </devices>')
  out.push('    <lines>')
  for (const { link: l, srcIndex, tarIndex } of edges) {
    const srcId = stableGuid(`ensp-auto:${l.from}`)
    const dstId = stableGuid(`ensp-auto:${l.to}`)
    out.push(
      `        <line srcDeviceID="${srcId}" destDeviceID="${dstId}">` +
        `<interfacePair lineName="${escapeXml(l.lineType ?? 'Copper')}" srcIndex="${srcIndex}" srcBoundRectIsMoved="1" tarIndex="${tarIndex}" tarBoundRectIsMoved="1" /></line>`
    )
  }
  out.push('    </lines>')
  out.push('    <shapes />')
  out.push('    <txttips />')
  out.push('</topo>')

  const portsByName = Object.fromEntries(nodes.map((n) => [n.name, ports.get(n.id)!]))

  return {
    devices,
    edges,
    xml: out.join('\n'),
    report: {
      devices: nodes.length,
      links: visibleLinks.length,
      encoding: opts?.encoding ?? 'utf16le',
      ports: portsByName,
      warnings
    }
  }
}

/** 编码 output：UTF-16LE 时追加 BOM + utf16le 字节；UTF-8 直写 */
function encodeXml(xml: string, encoding: 'utf16le' | 'utf8'): Buffer {
  if (encoding === 'utf8') return Buffer.from(xml, 'utf8')
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')])
}

/** 写 .topo 到磁盘（tmp + rename 原子写），并返回解析回读自检通过的结果 */
export function writeTopoFile(
  filePath: string,
  topo: Topology,
  opts?: TopoWriteOptions
): { report: TopoWriteReport; xml: string } {
  const encoding = opts?.encoding ?? 'utf16le'
  const { xml, report, devices, edges } = buildProject(topo, { ...opts, encoding })
  const bytes = encodeXml(xml, encoding)
  if (bytes.length > MAX_TOPO_FILE_BYTES) throw new Error('生成的工程超过本应用可重新读取的文件大小上限')
  const parsed = parseTopoXml(xml).topology
  if (parsed.nodes.length !== report.devices || parsed.links.length !== report.links) {
    throw new Error('工程回读的设备或链路数量不一致，未写入文件')
  }
  const byName = new Map(parsed.nodes.map((node) => [node.name, node]))
  for (const { node } of devices.values()) {
    const actual = byName.get(node.name.trim())
    const port = report.ports[node.name]
    if (!actual || (port ? actual.deviceId !== `127.0.0.1:${port}` : !actual.consoleDisabled)) {
      throw new Error(`工程回读时设备 ${node.name} 或控制台端口不一致，未写入文件`)
    }
  }
  for (const [i, { link, srcIndex, tarIndex }] of edges.entries()) {
    const src = devices.get(link.from)!
    const dst = devices.get(link.to)!
    const key = lineKeyOfPorts(
      resolveInterfaceName(src.names, srcIndex, src.isSwitch),
      resolveInterfaceName(dst.names, tarIndex, dst.isSwitch)
    )
    const actual = parsed.links[i]!
    if (actual.from !== src.node.name.trim() || actual.to !== dst.node.name.trim() || actual.lineKey !== key) {
      throw new Error(`工程回读时第 ${i + 1} 条连线的设备或接口不一致，未写入文件`)
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  // T2.5：统一原子写。.topo 是 utf16le，因此走字节版（不做 UTF-8 转码）
  atomicWriteFileSync(filePath, bytes)
  return { report, xml }
}
