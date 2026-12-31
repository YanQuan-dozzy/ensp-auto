/**
 * 结构化验证解析器（v1.2，参照 ensp-mcp connectivity_analysis / dhcp_verification_service）。
 *
 * 把 VRP 回显解析成结构化判定：ping 统计、display interface brief 状态行、DHCP 池信息。
 * 全部纯函数，供 verify_* 工具与单测复用。
 */

export interface PingStats {
  transmitted: number
  received: number
  lossPercent: number
  minMs?: number
  avgMs?: number
  maxMs?: number
  unreachable: boolean
}

/** 解析 `ping -c N <ip>` 的 VRP 回显（英文统计行；乱码/未命中返回 null） */
export function parsePingOutput(text: string): PingStats | null {
  const stats = /(\d+)\s+packet(?:\(s\)|s)?\s+transmitted,?\s+(\d+)\s+packet(?:\(s\)|s)?\s+received,?\s+(\d+(?:\.\d+)?)%\s+packet\s+loss/i.exec(text)
  if (!stats) return null
  const transmitted = Number.parseInt(stats[1]!, 10)
  const received = Number.parseInt(stats[2]!, 10)
  const lossPercent = Number.parseFloat(stats[3]!)
  if (!Number.isSafeInteger(transmitted) || !Number.isSafeInteger(received) ||
      transmitted < 1 || received > transmitted || lossPercent > 100 ||
      Math.abs(100 * (transmitted - received) / transmitted - lossPercent) > 1) return null
  const rtt = /round-trip\s+min\/avg\/max\s*=\s*([\d.]+)\/([\d.]+)\/([\d.]+)\s*ms/i.exec(text)
  return {
    transmitted,
    received,
    lossPercent,
    ...(rtt ? { minMs: Number.parseFloat(rtt[1]!), avgMs: Number.parseFloat(rtt[2]!), maxMs: Number.parseFloat(rtt[3]!) } : {}),
    unreachable: received === 0
  }
}

export interface InterfaceStatusRow {
  name: string
  /** 物理层状态 up/down */
  phy: string
  /** 协议状态 up/down */
  protocol: string
  description?: string
}

/** 解析 `display interface brief` 表格（Interface | PHY | Protocol | …），描述列可选 */
export function parseInterfaceBrief(text: string): InterfaceStatusRow[] {
  const rows: InterfaceStatusRow[] = []
  // N39：只有表头**确实带 Description 列**时，才把行尾剩余内容当描述。
  // 默认 brief 表的剩余列是 InUti / OutUti / inErrors 这类数字，旧的 `(\S.*)` 会把它们
  // 统统塞进 description —— 一个没有任何消费方的假字段，还会误导人以为设备配了描述。
  const hasDescriptionColumn = /\bdescription\b/i.test(text)
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^Interface\s/i.test(line)) continue
    if (/^[-=+\s]+$/.test(line)) continue
    const m = /^(\S+)\s+(up|down)\s+(up|down)(?:\s+(\S.*))?$/i.exec(line)
    if (!m) continue
    const name = m[1]!
    if (!/^[A-Za-z]/.test(name)) continue
    rows.push({
      name,
      phy: m[2]!.toLowerCase(),
      protocol: m[3]!.toLowerCase(),
      ...(hasDescriptionColumn && m[4]?.trim() ? { description: m[4].trim() } : {})
    })
  }
  return rows
}

/** 当前配置文本里是否存在 DHCP 服务/池相关配置 */
export function hasDhcpConfig(text: string): boolean {
  return /dhcp\s+select\b|\bdhcp\s+server\b|\bip\s+pool\b|\bdhcp\s+relay\b|\bdhcp\s+enable\b/i.test(text)
}

export interface DhcpPool {
  name: string
  networkSection?: string
  startAddress?: string
  endAddress?: string
  totalAddresses?: number
  usedAddresses?: number
}

/** 匹配时扫描全部池，展示条数在工具出口限制。 */
export function parseDhcpPools(text: string): DhcpPool[] {
  const out: DhcpPool[] = []
  // 按 Pool name 分块；无 `Pool name:` 头（自由格式）时整体视为一个未命名池
  const nameRe = /^[ \t]*Pool[ \t]+name[ \t]*[:：][ \t]*(\S+)/gim
  const matches = [...text.matchAll(nameRe)]
  const blocks: { name: string; block: string }[] = []
  for (let i = 0; i < matches.length; i++) {
    const name = matches[i]![1]!
    const start = matches[i]!.index + matches[i]![0].length
    const end = i + 1 < matches.length ? matches[i + 1]!.index : text.length
    blocks.push({ name, block: text.slice(start, end) })
  }
  if (blocks.length === 0 && text.trim()) blocks.push({ name: '', block: text })

  for (const part of blocks) {
    const num = (k: RegExp): number | undefined => {
      const m = k.exec(part.block)
      return m && m[1] ? Number.parseInt(m[1]!.replace(/[^\d]/g, ''), 10) : undefined
    }
    const pool: DhcpPool = { name: part.name || `pool${out.length + 1}` }
    const net = /Network\s+section\s*[:：]\s*([\d.]+)\s+.*?netmask\s*[:：]\s*([\d.]+)/i.exec(part.block)
    if (net) pool.networkSection = `${net[1]}/${maskToPrefix(net[2]!)}`
    const start = /Start-address\s*[:：]?[\s]*([\d.]+)/i.exec(part.block)
    if (start) pool.startAddress = start[1]
    const end = /End-address\s*[:：]?[\s]*([\d.]+)/i.exec(part.block)
    if (end) pool.endAddress = end[1]
    const total = num(/Total\s+addresses\s*[:：]\s*(\d+)/i)
    if (total !== undefined) pool.totalAddresses = total
    const used = num(/Used\s+addresses\s*[:：]\s*(\d+)/i)
    if (used !== undefined) pool.usedAddresses = used
    out.push(pool)
  }
  return out
}

function maskToPrefix(mask: string): number {
  let bits = 0
  let seenZero = false
  for (const raw of mask.split('.')) {
    const p = Number.parseInt(raw, 10)
    if (Number.isNaN(p) || p < 0 || p > 255) return 32
    for (let b = 7; b >= 0; b--) {
      if (((p >> b) & 1) === 1) {
        if (seenZero) return bits // 1 出现在 0 之后：非法掩码，按已计位数返回
        bits += 1
      } else {
        seenZero = true
      }
    }
  }
  return bits
}

// ———————————————————— v2：路由 / ARP / NAT / Eth-Trunk ————————————————————
// 与任务库新增（static_route / rip / acl_nat / eth_trunk）配套的结构化解析器，
// 供 verify_route / verify_arp / verify_nat / verify_eth_trunk 与单测复用。

const IPV4_TOKEN_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
// VRP 的 MAC 有三种形态：xx-xx-xx-xx-xx-xx、xxxx-xxxx-xxxx、xxxx.xxxx.xxxx
const MAC_TOKEN_RE =
  /^(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}$|^(?:[0-9a-fA-F]{4}[-.]){2}[0-9a-fA-F]{4}$/

export interface RoutingEntry {
  /** 目标网段，如 10.0.12.0/24 */
  network: string
  /** 协议：Direct / Static / OSPF / RIP / UNR 等 */
  protocol: string
  preference?: number
  cost?: number
  nextHop: string
  interface?: string
}

/** 解析 `display ip routing-table` 回显（IPv4 路由行；表头/汇总/分隔线跳过） */
export function parseRoutingTable(text: string): RoutingEntry[] {
  const rows: RoutingEntry[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^Destinations\s*:/i.test(line)) continue
    if (/^Routes\s*:/i.test(line)) continue
    if (/^Routing\s+Table/i.test(line)) continue
    if (/^Route\s+Flags/i.test(line)) continue
    if (/^Destination\/Mask/i.test(line)) continue
    if (/^Huawei|^Total|^---+/i.test(line)) continue
    const m = /^(\S+\/\d+)\s+(\S+)\s+(\d+)\s+(\d+)\s+\S+\s+(\S+)(?:\s+(\S.*))?$/.exec(line)
    if (!m) continue
    const extra = m[6]?.trim() ?? ''
    const entry: RoutingEntry = {
      network: m[1]!,
      protocol: m[2]!,
      preference: Number.parseInt(m[3]!, 10),
      cost: Number.parseInt(m[4]!, 10),
      nextHop: m[5]!
    }
    if (extra && !IPV4_TOKEN_RE.test(extra)) entry.interface = extra
    rows.push(entry)
  }
  return rows
}

export interface ArpEntry {
  ip: string
  mac: string
  /** I（接口学习）/ O / S / D 等 */
  type?: string
  interface?: string
}

/** 解析 `display arp` 回显：兼容带 VLAN 列与路由器 EXPIRE 列的两种表格 */
export function parseArpTable(text: string): ArpEntry[] {
  const out: ArpEntry[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const tokens = line.split(/\s+/)
    if (!IPV4_TOKEN_RE.test(tokens[0] ?? '')) continue
    const macIdx = tokens.findIndex((t, i) => i > 0 && MAC_TOKEN_RE.test(t))
    if (macIdx < 0) continue
    const mac = tokens[macIdx]!
    const after = tokens.slice(macIdx + 1)
    const typeRe = /^[IOSD]$/i
    const type = after.find((t) => typeRe.test(t))
    // 接口列排除：表格里的 VLAN/EXPIRE 数字、分隔线
    const iface = after.find((t) => !typeRe.test(t) && !/^-+$/.test(t) && !/^\d+$/.test(t))
    out.push({
      ip: tokens[0]!,
      mac,
      ...(type ? { type: type.toUpperCase() } : {}),
      ...(iface ? { interface: iface } : {})
    })
  }
  return out
}

export interface NatOutboundEntry {
  interface: string
  acl: number
  /** 地址/接口：current-interface / 地址池名等 */
  address: string
  /** easyip / address-group 等 */
  type: string
}

/** 解析 `display nat outbound` 的表格部分 */
export function parseNatOutbound(text: string): NatOutboundEntry[] {
  const out: NatOutboundEntry[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const m = /^(\S+)\s+(\d+)\s+(\S+)\s+(\S+)/.exec(line)
    if (!m) continue
    if (/Interface|------/.test(line)) continue
    out.push({ interface: m[1]!, acl: Number.parseInt(m[2]!, 10), address: m[3]!, type: m[4]! })
    if (out.length >= 50) break
  }
  return out
}

export interface NatServerEntry {
  iface: string
  /** 如 current-interface/8080 */
  global: string
  /** 如 192.168.1.100/80 */
  inside: string
  protocol?: string
}

/** 解析 `display nat server` 回显（按 Interface 分块） */
export function parseNatServer(text: string): NatServerEntry[] {
  const out: NatServerEntry[] = []
  let cur: NatServerEntry | null = null
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const ifaceM = /^Interface\s*:\s*(\S+)/i.exec(line)
    if (ifaceM) {
      cur = { iface: ifaceM[1]!, global: '', inside: '' }
      out.push(cur)
      continue
    }
    if (!cur) continue
    const g = /Global\s+IP\/Port\s*:\s*(\S+)/i.exec(line)
    if (g) cur.global = g[1]!
    const i = /Inside\s+IP\/Port\s*:\s*(\S+)/i.exec(line)
    if (i) cur.inside = i[1]!
    const p = /Protocol\s*:\s*(\S+)/i.exec(line)
    if (p) cur.protocol = p[1]!.toLowerCase()
  }
  return out.filter((e) => e.global || e.inside)
}

export interface EthTrunkMember {
  port: string
  status: string
}

export interface EthTrunkInfo {
  /** 如 Eth-Trunk1 */
  trunk: string
  /** NORMAL / STATIC 等 */
  workingMode?: string
  /** up / down */
  operateStatus?: string
  upPorts?: number
  members: EthTrunkMember[]
}

/** 按编号选取聚合组块。没有指定时保留取首组的行为。 */
export function parseEthTrunk(text: string, trunkId?: number): EthTrunkInfo | null {
  const headers = text.matchAll(/^\s*(Eth-Trunk\d+)'s\s+state\s+information/gim)
  let first: RegExpMatchArray | undefined
  for (const header of headers) {
    if (trunkId === undefined || header[1]?.toLowerCase() === `eth-trunk${trunkId}`) {
      first = header
      break
    }
  }
  if (!first) return null
  const block = text.slice((first.index ?? 0) + first[0].length)
  const next = /^\s*Eth-Trunk\d+'s\s+state\s+information/im.exec(block)
  const body = next ? block.slice(0, next.index) : block
  const info: EthTrunkInfo = { trunk: first[1]!, members: [] }
  const wm = /WorkingMode\s*:\s*(\S+)/i.exec(body)
  if (wm) info.workingMode = wm[1]!.toUpperCase()
  const os = /Operate\s+status\s*:\s*(\S+)/i.exec(body)
  if (os) info.operateStatus = os[1]!.toLowerCase()
  const up = /Number\s+Of\s+Up\s+Port\s+In\s+Trunk\s*:\s*(\d+)/i.exec(body)
  if (up) info.upPorts = Number.parseInt(up[1]!, 10)
  for (const raw of body.split('\n')) {
    const m = /^(\S+)\s+(up|down)\s+(\d+)/i.exec(raw.trim())
    if (!m) continue
    if (/^Eth-Trunk/.test(m[1]!)) continue
    info.members.push({ port: m[1]!, status: m[2]!.toLowerCase() })
  }
  return info
}

export interface IpNetwork {
  base: number
  prefix: number
}

/** 把 IPv4 点分十进制转 32 位整数 */
export function ipToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

/**
 * 严格 IPv4 地址判定（N12）。
 *
 * 比 `ipToInt(x) !== null` 更严：`ipToInt` 对 `' 1.2.3.4'`（前导空格）也返回数字，
 * 而工具层要用它决定「能不能把这个字符串拼进设备命令」，必须完全干净。
 */
export function isIpv4Address(ip: string): boolean {
  const t = ip.trim()
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(t) && ipToInt(t) !== null
}

/**
 * ping 命令「整体失败但回显仍可用」的判据（N26）。
 *
 * VRP 在 ping 不通时可能把整条命令算作失败，但回显里仍有统计行（含 "packet"）。
 * 这条规则原本在 `verify_ping` 与 `check_experiment` 各写一份（`!r.ok && !clean.includes('packet')`
 * 与 `kind === 'ping' && clean.includes('packet')`）—— 改一处忘一处就会漂移，
 * 故上提到这里做单一事实源。**只对 ping 生效**，别拿去放宽其它命令的失败判定。
 */
export function isTolerablePingFailure(r: { clean: string; errorCode?: string }): boolean {
  // 仅容忍设备返回的失败。中断、超时、回显不完整时不能凭半段统计行报成功。
  return (!r.errorCode || r.errorCode === 'FAILED') && r.clean.includes('packet')
}

/** 把 "10.0.12.0/24" 解析成 { base, prefix }；非法返回 null。
 *  默认路由 0.0.0.0/0（prefix=0）必须是合法输入（D10）：
 *  旧实现 `prefix < 1` 把它当非法，导致路由表里的默认路由永远匹配不上任何目标，
 *  走默认路由可达的目的地被 verify_route 误报 absent。 */
export function parseNetwork(network: string): IpNetwork | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(network.trim())
  if (!m) return null
  const base = ipToInt(m[1]!)
  const prefix = Number.parseInt(m[2]!, 10)
  if (base === null || prefix < 0 || prefix > 32) return null
  // prefix===0 时归一化为 0（覆盖全部地址）；JS 移位以 32 为模，直接 shift 会得到原值。
  // N38：`>>`/`<<` 产出**有符号** 32 位整数，而 ipToInt 返回无符号 —— 末位为 1 的网段
  // （如 128.0.0.0/1）会变成负数。routeMatches 目前因两侧同补码比较而侥幸正确，
  // 但那是隐式依赖；这里 `>>> 0` 显式归一，不再依赖巧合。
  const masked = prefix === 0 ? 0 : ((base >> (32 - prefix)) << (32 - prefix)) >>> 0
  return { base: masked, prefix }
}

/** 从 "10.0.12.0/24" 这类条目里抽出前缀长度（用于最长前缀排序）；解析失败按 0 处理 */
export function networkPrefix(network: string): number {
  const m = /^\S+\/(\d+)$/.exec(network.trim())
  return m ? Number.parseInt(m[1]!, 10) : 0
}

export interface OspfPeer {
  areaId: string
  interface: string
  /** 邻居 Router ID */
  neighborId: string
  /** 规范化后的邻居状态：Down / Init / 2-Way / ExStart / Exchange / Loading / Full */
  state: string
}

const OSPF_PEER_STATE_RE = /^(?:Down|Attempt|Init|2-?Way|ExStart|Exchange|Loading|Full)$/i

/** 把 VRP 回显里的邻居状态统一成规范写法（2way → 2-Way 等），便于判定与展示 */
function canonicalOspfState(s: string): string {
  const x = s.toLowerCase().replace(/[-\s]/g, '')
  switch (x) {
    case 'down':
      return 'Down'
    case 'attempt':
      return 'Attempt'
    case 'init':
      return 'Init'
    case '2way':
      return '2-Way'
    case 'exstart':
      return 'ExStart'
    case 'exchange':
      return 'Exchange'
    case 'loading':
      return 'Loading'
    case 'full':
      return 'Full'
    default:
      return s
  }
}

/**
 * 解析 `display ospf peer brief` 的邻居表行（`Area Id | Interface | Neighbor id | State`）。
 *
 * 只认「首列是 IPv4 且末列是合法邻居状态」的四列行 —— 表头
 * （`Area Id  Interface  Neighbor id  State`）与分隔线都会因首列非 IPv4 被跳过，
 * 因此不需要额外的表头/分隔线判断，回显排版变化也不会误吞行。
 */
export function parseOspfPeers(text: string): OspfPeer[] {
  const out: OspfPeer[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const tok = line.split(/\s+/)
    if (tok.length !== 4) continue
    if (!IPV4_TOKEN_RE.test(tok[0]!)) continue
    if (!OSPF_PEER_STATE_RE.test(tok[3]!)) continue
    out.push({
      areaId: tok[0]!,
      interface: tok[1]!,
      neighborId: tok[2]!,
      state: canonicalOspfState(tok[3]!)
    })
  }
  return out
}

/** 判断路由表条目是否匹配目标：支持网段（含掩码）或裸 IP（按最长前缀） */
export function routeMatches(entry: RoutingEntry, target: string): boolean {
  const net = parseNetwork(entry.network)
  if (!net) return false
  if (target.includes('/')) {
    const want = parseNetwork(target)
    return want !== null && want.base === net.base && want.prefix === net.prefix
  }
  const ip = ipToInt(target)
  if (ip === null) return false
  const mask = net.prefix === 0 ? 0 : (0xffffffff << (32 - net.prefix)) >>> 0
  return ((ip & mask) >>> 0) === net.base
}
