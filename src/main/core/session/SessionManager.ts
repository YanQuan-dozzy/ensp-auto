import net from 'node:net'
import type { Device, DeviceId, Encoding, Settings } from '@shared/types'
import {
  DEFAULT_TELNET_HOST,
  deviceIdForSsh,
  deviceIdForTelnet,
  parseDeviceId,
  type DeviceTarget
} from '@shared/transport'
import { AUTH_RE, CONFIRM_RE, DEFAULT_HOST } from '../telnet/patterns'
import { stripAnsi } from '../telnet/cleaner'
import { matchPromptTail } from '../telnet/prompt'
import { sysnameAlias } from './naming'
import { openChannel, type SshTarget } from '../transport'
import type { JsonStore } from '../store/store'
import { DeviceSession, deviceIdOf, type SessionDeps } from './DeviceSession'
import type { TelnetClientOptions } from '../telnet/TelnetClient'
import type { TerminalBufferSegment } from './TerminalBuffer'

export interface ScanProgress {
  scanned: number
  total: number
  found: number
  done: boolean
}

export interface ScanOptions {
  onProgress?: (p: ScanProgress) => void
  signal?: AbortSignal
  concurrency?: number
  timeoutMs?: number
}

/** 单端口探测。只连 127.0.0.1，主机地址不接受外部传入 */
export function probePort(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = net.createConnection({ host: DEFAULT_HOST, port })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      sock.removeAllListeners()
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

/**
 * 只读探测端口上的 VRP 提示符 host（真实 sysname），非 VRP 服务返回 null。
 * 必要时补一个 CR 唤醒；不发送任何配置命令。
 */
export function probeVrpSysname(port: number, timeoutMs = 1500, signal?: AbortSignal): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false
    let nudge: NodeJS.Timeout | null = null
    const finish = (v: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (nudge) clearTimeout(nudge)
      signal?.removeEventListener('abort', onAbort)
      sock.removeAllListeners('data')
      sock.on('error', () => {})
      sock.end()
      sock.destroy()
      resolve(v)
    }
    const onAbort = (): void => finish(null)
    const timer = setTimeout(() => finish(null), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })

    const sock = net.createConnection({ host: DEFAULT_HOST, port })
    sock.setNoDelay(true)
    let buf = ''
    sock.on('data', (chunk) => {
      buf = (buf + chunk.toString('utf8')).slice(-8192)
      const clean = stripAnsi(buf)
      if (CONFIRM_RE.test(clean) || AUTH_RE.test(clean)) return
      const m = matchPromptTail(clean)
      if (m && m.info.host) finish(m.info.host)
    })
    sock.once('connect', () => {
      nudge = setTimeout(() => {
        if (!settled) sock.write('\r')
      }, 300)
    })
    sock.once('timeout', () => finish(null))
    sock.once('error', () => finish(null))
    sock.setTimeout(timeoutMs)
  })
}

/**
 * 扫描端口区间。并发受限，避免 51 个端口同时发起连接把本机端口表打爆；
 * 每完成一个就回报进度，让 UI 能实时显示「已扫 12/51」。
 */
export async function scanPorts(
  start: number,
  end: number,
  opts: ScanOptions = {}
): Promise<number[]> {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 24, 64))
  const timeoutMs = opts.timeoutMs ?? 400
  const ports: number[] = []
  for (let p = start; p <= end; p++) ports.push(p)

  const total = ports.length
  const found: number[] = []
  let scanned = 0
  let cursor = 0

  const worker = async (): Promise<void> => {
    for (;;) {
      if (opts.signal?.aborted) return
      const index = cursor++
      if (index >= total) return
      const port = ports[index]!
      const ok = await probePort(port, timeoutMs)
      scanned++
      if (ok) found.push(port)
      opts.onProgress?.({ scanned, total, found: found.length, done: false })
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker))
  found.sort((a, b) => a - b)
  opts.onProgress?.({ scanned, total, found: found.length, done: true })
  return found
}

export interface SessionManagerHooks extends SessionDeps {
  getSettings: () => Settings
}

/** 设备任务锁的持有信息（用于 DEVICE_BUSY 报错文案与测试断言） */
export interface DeviceLockInfo {
  owner: string
  acquiredAt: number
  /** 已持有毫秒数 */
  heldMs: number
}

/**
 * 设备任务锁的持有上限（决策 P4 = 10 分钟，覆盖最长任务）。
 *
 * 超过即视为「异常路径把锁漏在这了」（进程内抛错、abort 都会走 finally，
 * 只有真正的 bug 才会漏），于是下一次争抢时强制释放并告警 ——
 * 宁可冒一次极小的并发风险，也不要把设备永久锁死到重启为止。
 */
export const DEVICE_LOCK_TTL_MS = 10 * 60 * 1000

/**
 * 会话注册表。
 *
 * 维护「已知设备」与「已连接会话」两张表：
 * - 已知设备来自扫描结果 + 持久化的别名，断开后依然保留（设备还在那儿）
 * - 已连接会话持有真实 socket，断开即销毁
 */
export class SessionManager {
  private sessions = new Map<DeviceId, DeviceSession>()
  private known = new Map<DeviceId, Device>()
  private readonly connecting = new Map<DeviceId, AbortController>()
  /**
   * 设备级任务锁（D6，2026-09-23）。
   *
   * 为什么「命令队列已串行」还不够：`apply_config` 这类工具是**多步事务**
   * （进系统视图 → 逐条下发 → 期望校验），而 TelnetClient 的队列粒度是**单条命令**。
   * 同一台物理设备上两个会话各跑一个事务时，命令会交错（A 的 system-view + B 的 dhcp enable
   * 相互插队），视图栈错乱，而且**两边都报成功**。
   *
   * 注意：owner 只是工具名（如 `apply_config`），**不做重入** ——
   * 两个并发 apply_config 的 owner 完全相同，重入语义会把互斥锁整个架空
   * （施工时实测踩过：加 depth 后第二个并发事务照样进来）。真正的嵌套调用
   * （execute_task → apply_config）是顺序复用而非并发嵌套，无需重入。
   */
  private deviceLocks = new Map<DeviceId, { owner: string; acquiredAt: number; token?: symbol }>()

  constructor(
    private readonly store: JsonStore,
    private readonly hooks: SessionManagerHooks
  ) {}

  /**
   * 由设置推出的通信选项。
   *
   * 解码：`auto` 交给探测，否则按用户声明。
   * 出站编码（N10）：**只在用户显式声明设备字符集时**才跟随 —— 设备「回显是 GBK」
   * 不等于「接受 GBK 命令」，后者需真机定性，所以默认仍是 utf8（行为不变）。
   */
  private clientOptions(): TelnetClientOptions {
    const decl = this.hooks.getSettings().deviceEncoding
    return {
      encoding: decl === 'auto' ? 'auto' : decl,
      ...(decl !== 'auto' ? { outboundEncoding: decl } : {})
    }
  }

  /**
   * 传给 DeviceSession 的钩子：在转发给上层之前，先做**远端断开**的清理（N30）。
   *
   * 为什么要在这里做：socket 断开 / 设备重启不会走 `disconnect()`，旧实现只在
   * `disconnect` / `forget` 里删 `sessions` 与 `deviceLocks` —— 于是已关闭的
   * `DeviceSession`（含最多 256KB 回放缓冲）与锁条目会一直常驻，直到手动断开或 TTL，
   * 而且设备列表也不会收到任何状态更新（界面继续显示「已连接」）。
   *
   * 注意：显式 `close()` 时 DeviceSession 会先摘掉自己的 close 监听再关客户端，
   * 所以这里只会在「远端真的断了」时触发，不会与 disconnect() 重复清理。
   */
  private sessionDeps(): SessionManagerHooks {
    return {
      getSettings: this.hooks.getSettings,
      onRaw: this.hooks.onRaw,
      onStateChanged: this.hooks.onStateChanged,
      onClosed: (deviceId, reason) => {
        this.sessions.delete(deviceId)
        this.deviceLocks.delete(deviceId)
        const known = this.known.get(deviceId)
        if (known) this.known.set(deviceId, { ...known, connected: false })
        this.hooks.onClosed(deviceId, reason)
        const device = this.known.get(deviceId)
        if (device) this.hooks.onStateChanged(device)
      }
    }
  }

  private baseDeviceForTarget(target: DeviceTarget): Device {
    const id =
      target.transport === 'ssh'
        ? deviceIdForSsh(target.host, target.port)
        : deviceIdForTelnet(target.port)
    const alias = this.store.getAlias(id)
    const existing = this.known.get(id)
    if (existing) {
      return { ...existing, name: alias ?? existing.name }
    }
    return {
      id,
      port: target.port,
      name: alias ?? String(target.port),
      transport: target.transport,
      connected: false,
      encoding: 'utf8',
      lastSeenAt: Date.now()
    }
  }

  private telnetTarget(port: number): DeviceTarget {
    return { transport: 'telnet', host: DEFAULT_TELNET_HOST, port }
  }

  /**
   * 真实设备扫描（UI「扫描设备」与 scan_devices 工具共用）。
   * 旧实现只探 TCP 端口，名字直接取持久化旧别名，且非 VRP 进程（如监听 2000 的壁纸服务）
   * 也会被当成空设备列出。现在对每个可达端口探测真实 sysname 并据此命名。
   */
  async scan(start: number, end: number, opts: ScanOptions = {}): Promise<Device[]> {
    const ports = await scanPorts(start, end, opts)
    const concurrency = Math.min(opts.concurrency ?? 16, ports.length || 1)
    const sysnames = new Map<number, string | null>()
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (opts.signal?.aborted) return
        const idx = cursor++
        if (idx >= ports.length) return
        const port = ports[idx]!
        const session = this.sessions.get(deviceIdOf(port))
        if (session && !session.isClosed && session.sysname) {
          sysnames.set(port, session.sysname)
          continue
        }
        sysnames.set(port, await probeVrpSysname(port, opts.timeoutMs ?? 1500, opts.signal))
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker))

    const result: Device[] = []
    for (const port of ports) {
      const id = deviceIdOf(port)
      const session = this.sessions.get(id)
      if (session && !session.isClosed) {
        this.refreshOneAlias(session)
        this.known.set(id, session.toDevice())
        result.push(this.known.get(id)!)
        continue
      }
      const sysname = sysnames.get(port) ?? null
      if (!sysname) {
        this.known.delete(id)
        if (this.store.getAliasSource(id) !== 'manual' && this.store.getAlias(id)) {
          this.store.removeAlias(id)
        }
        continue
      }
      const name =
        this.store.getAliasSource(id) === 'manual'
          ? (this.store.getAlias(id) ?? sysnameAlias(sysname, port, this.takenNames(id)))
          : sysnameAlias(sysname, port, this.takenNames(id))
      if (this.store.getAliasSource(id) !== 'manual' && this.store.getAlias(id) !== name) {
        this.store.setAlias(id, name, 'auto')
      }
      const prev = this.known.get(id)
      const dev: Device = {
        ...(prev ?? this.baseDeviceForTarget(this.telnetTarget(port))),
        id,
        port,
        name,
        sysname,
        connected: false
      }
      this.known.set(id, dev)
      result.push(dev)
    }
    return result
  }

  private takenNames(exceptId?: DeviceId): Set<string> {
    const taken = new Set<string>()
    for (const [id, d] of this.known) {
      if (id !== exceptId) taken.add(d.name.toLowerCase())
    }
    for (const id of Object.keys(this.store.getAliases())) {
      if (id !== exceptId) {
        const a = this.store.getAlias(id)
        if (a) taken.add(a.toLowerCase())
      }
    }
    return taken
  }

  private refreshOneAlias(session: DeviceSession): void {
    const id = session.id
    if (this.store.getAliasSource(id) === 'manual') {
      const current = this.store.getAlias(id)
      if (current) session.name = current
      return
    }
    if (!session.sysname) return
    const next = sysnameAlias(session.sysname, session.port, this.takenNames(id))
    if (next !== this.store.getAlias(id)) {
      try {
        this.store.setAlias(id, next, 'auto')
      } catch (e) {
        console.warn(`[session] ${id} 自动别名未保存`, e)
      }
    }
    session.name = next
  }

  connect(port: number, name?: string, signal?: AbortSignal): Promise<Device> {
    return this.establish(this.telnetTarget(port), name, signal, (alias, cancel) =>
      DeviceSession.open(port, alias, this.clientOptions(), this.sessionDeps(), cancel)
    )
  }

  connectSsh(
    target: SshTarget & { name?: string; credentialId?: string; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<Device> {
    const deviceTarget: DeviceTarget = { transport: 'ssh', host: target.host, port: target.port }
    return this.establish(deviceTarget, target.name, target.signal, async (alias, signal) => {
      const ch = await openChannel(deviceTarget, {
        timeoutMs: target.timeoutMs ?? 20000,
        ssh: target,
        signal
      })
      return DeviceSession.fromChannel(
        ch, deviceTarget, alias, this.clientOptions(), this.sessionDeps(), target.credentialId, signal
      )
    })
  }

  /** 同一设备的连接、握手和登记共用一次取消信号。失效的请求不能覆盖重连后的会话。 */
  private async establish(
    target: DeviceTarget,
    name: string | undefined,
    caller: AbortSignal | undefined,
    open: (alias: string, signal: AbortSignal) => ReturnType<typeof DeviceSession.open>
  ): Promise<Device> {
    if (caller?.aborted) throw new Error('已取消设备连接')
    const base = this.baseDeviceForTarget(target)
    const id = base.id
    const existing = this.get(id)
    if (existing) return existing.toDevice()
    if (this.connecting.has(id)) throw new Error('该设备正在连接中')

    const attempt = new AbortController()
    const signal = caller ? AbortSignal.any([caller, attempt.signal]) : attempt.signal
    this.connecting.set(id, attempt)
    try {
      const { session } = await open(name?.trim() || base.name, signal)
      if (signal.aborted || this.connecting.get(id) !== attempt || session.isClosed) {
        session.close()
        throw new Error(signal.aborted ? '已取消设备连接' : '连接已关闭')
      }
      // 连接期间用户可能改名。保存最近端口或默认别名失败不应让已建立的连接被报告为失败。
      const saved = this.store.getAlias(id)
      const savedSource = this.store.getAliasSource(id)
      const explicitRaw = name?.trim() && name.trim() !== String(target.port) ? name.trim() : undefined
      // 传入名与当前自动别名相同时（一键连接把扫描到的名字原样传回）不算显式命名：
      // 否则自动别名会被误标成 manual，之后扫描再也无法刷新为真实 sysname。
      const explicit =
        explicitRaw && !(savedSource === 'auto' && explicitRaw === saved) ? explicitRaw : undefined
      if (explicit) {
        // 调用方显式指定别名 → manual，不被自动命名覆盖
        session.name = explicit
      } else if (saved && this.store.getAliasSource(id) === 'manual') {
        session.name = saved
      } else {
        // 自动命名：以握手得到的真实 sysname 为准
        this.refreshOneAlias(session)
      }
      try {
        if (target.transport === 'telnet') this.store.rememberPort(target.port)
        if (explicit) this.store.setAlias(id, explicit, 'manual')
      } catch (e) {
        console.warn(`[session] ${id} 已连接，但最近端口或别名未保存`, e)
      }
      const device = session.toDevice()
      this.sessions.set(id, session)
      this.known.set(id, device)
      this.hooks.onStateChanged(device)
      return device
    } finally {
      if (this.connecting.get(id) === attempt) this.connecting.delete(id)
    }
  }

  private cancelConnection(deviceId: DeviceId): void {
    const attempt = this.connecting.get(deviceId)
    this.connecting.delete(deviceId)
    attempt?.abort()
  }

  /** 连接后异步补一次型号探测，不阻塞连接返回 */
  async probeDevice(deviceId: DeviceId, signal?: AbortSignal): Promise<Device | undefined> {
    const session = this.sessions.get(deviceId)
    if (!session) return undefined
    const info = await session.probeVersion(signal)
    if (this.get(deviceId) !== session || signal?.aborted) return undefined
    if (info.model) {
      // 型号仅作元数据展示；别名统一由真实 sysname 决定（避免生成 Huawei-2001 这类占位名）
      this.refreshOneAlias(session)
      this.hooks.onStateChanged(session.toDevice())
    }
    return session.toDevice()
  }

  disconnect(deviceId: DeviceId): void {
    this.cancelConnection(deviceId)
    const session = this.sessions.get(deviceId)
    if (session) {
      session.close()
      this.sessions.delete(deviceId)
    }
    // 断开即放弃该设备的任务锁：否则锁会挂在一台已不存在的会话上直到 TTL
    this.deviceLocks.delete(deviceId)
    const known = this.known.get(deviceId)
    if (known) this.known.set(deviceId, { ...known, connected: false })
    const device = this.known.get(deviceId)
    if (device) this.hooks.onStateChanged(device)
  }

  rename(deviceId: DeviceId, name: string): Device | undefined {
    const trimmed = name.trim()
    if (!trimmed) return undefined
    this.store.setAlias(deviceId, trimmed, 'manual')
    const session = this.sessions.get(deviceId)
    if (session) session.name = trimmed
    const target = parseDeviceId(deviceId)
    const known =
      this.known.get(deviceId) ?? (target ? this.baseDeviceForTarget(target) : undefined)
    if (!known) return undefined
    const next: Device = { ...known, name: trimmed, connected: !!session && !session.isClosed }
    this.known.set(deviceId, next)
    this.hooks.onStateChanged(next)
    return next
  }

  /**
   * 从设备列表中移除（右键删除）：断开会话 + 丢弃已知条目 + 清除持久化别名。
   * 不做任何广播 —— 设备从 list() 消失即视为删除，由渲染层自行刷新；
   * 若在这里发 state-changed，渲染层的合并逻辑会把设备加回去。
   * 下次扫描仍可能重新发现该端口（删除 ≠ 永久屏蔽）。
   */
  forget(deviceId: DeviceId): void {
    this.cancelConnection(deviceId)
    const session = this.sessions.get(deviceId)
    if (session) {
      session.close()
      this.sessions.delete(deviceId)
    }
    this.deviceLocks.delete(deviceId)
    this.known.delete(deviceId)
    this.store.removeAlias(deviceId)
  }

  list(): Device[] {
    return [...this.known.values()]
      .map((d) => {
        const s = this.sessions.get(d.id)
        return s && !s.isClosed ? s.toDevice() : { ...d, connected: false }
      })
      .sort((a, b) => {
        if (a.connected !== b.connected) return a.connected ? -1 : 1
        const pa = parseDeviceId(a.id)?.port ?? a.port
        const pb = parseDeviceId(b.id)?.port ?? b.port
        return pa - pb
      })
  }

  get(deviceId: DeviceId): DeviceSession | undefined {
    const s = this.sessions.get(deviceId)
    return s && !s.isClosed ? s : undefined
  }

  require(deviceId: DeviceId): DeviceSession {
    const s = this.get(deviceId)
    if (!s) throw new Error(`设备未连接：${deviceId}`)
    return s
  }

  /**
   * 终端回放快照。设备未连接（或已断开）返回空数组 ——
   * 断开时 DeviceSession 就销毁了，缓冲随之消失，重连看不到上一次会话的画面（符合预期）。
   *
   * `encoding` 随快照一起回传：终端要把这些原始字节解成文本，而字节本身不带编码信息。
   */
  terminalBuffer(deviceId: DeviceId): { segments: TerminalBufferSegment[]; encoding: Encoding; seq: number } {
    return this.get(deviceId)?.terminalBuffer() ?? { segments: [], encoding: 'utf8', seq: 0 }
  }

  /**
   * 把「设备回显编码」的新设置即时应用到**所有活动会话**（无需重连）。
   *
   * 为什么必须即时：用户改这一项时正盯着终端看中文是不是正常了。
   * 只在下次连接时生效的话，界面会「改了没反应」，用户只会以为设置项是坏的。
   * 返回受影响的会话数（供测试与日志）。
   */
  applyEncodingPref(pref: 'auto' | Encoding): number {
    let n = 0
    for (const s of this.sessions.values()) {
      if (s.isClosed) continue
      s.setEncodingPref(pref)
      n++
    }
    return n
  }

  /** 清空终端回放缓冲；返回 false 表示该设备当前没有活动会话 */
  clearTerminal(deviceId: DeviceId): boolean {
    const session = this.get(deviceId)
    if (!session) return false
    session.clearTerminalBuffer()
    return true
  }

  closeAll(): void {
    for (const id of this.connecting.keys()) this.cancelConnection(id)
    for (const s of this.sessions.values()) s.close()
    this.sessions.clear()
    this.deviceLocks.clear()
  }

  // ———————————————————————— 设备任务锁（D6） ————————————————————————

  /**
   * 抢占设备任务锁。已被持有（含被同一 owner 名）返回 false；持有超过
   * DEVICE_LOCK_TTL_MS 视为异常泄漏，强制释放并告警。
   */
  tryAcquireDevice(deviceId: DeviceId, owner: string, token?: symbol): boolean {
    const cur = this.deviceLocks.get(deviceId)
    if (cur) {
      const heldMs = Date.now() - cur.acquiredAt
      if (heldMs <= DEVICE_LOCK_TTL_MS) return false
      console.warn(
        `[session] 设备 ${deviceId} 的任务锁已被 ${cur.owner} 持有 ${Math.round(heldMs / 1000)}s，超过上限（${DEVICE_LOCK_TTL_MS / 1000}s），强制释放`
      )
      this.deviceLocks.delete(deviceId)
    }
    this.deviceLocks.set(deviceId, { owner, acquiredAt: Date.now(), token })
    return true
  }

  /** 释放自己持有的锁；不是持有者则忽略（避免误放别人的锁） */
  releaseDevice(deviceId: DeviceId, owner: string, token?: symbol): void {
    const cur = this.deviceLocks.get(deviceId)
    if (cur && cur.owner === owner && cur.token === token) this.deviceLocks.delete(deviceId)
  }

  /** 当前持有者信息（无锁返回 undefined），供 DEVICE_BUSY 文案与测试使用 */
  deviceLockHolder(deviceId: DeviceId): DeviceLockInfo | undefined {
    const cur = this.deviceLocks.get(deviceId)
    if (!cur) return undefined
    return { owner: cur.owner, acquiredAt: cur.acquiredAt, heldMs: Date.now() - cur.acquiredAt }
  }
}
