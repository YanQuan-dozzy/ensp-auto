import { isAscii } from 'node:buffer'
import { CommandBuffer } from './CommandBuffer'
import { randomUUID } from 'node:crypto'
import type { TerminalWriteResult } from '@shared/api'
import type { CommandResult, Encoding, PromptInfo } from '@shared/types'
import { type ByteChannel, connectTcp } from '../transport/ByteChannel'
import {
  AUTH_RE,
  CONFIRM_RE,
  FILENAME_PROMPT_RE,
  DEFAULT_HOST,
  DEFAULT_TELNET_OPTIONS,
  PAGING_ADVANCE,
  PAGING_TAIL_RE,
  type TelnetOptions
} from './patterns'
import { cleanResponse, createIacStripper, stripAnsi, type IacStripper } from './cleaner'
import { decode, detectEncodingDetailed, encode, tailSlice } from './encoding'
import { detectError, hasWarning } from './errors'
import { matchPromptTail, splitTrailingPrompt } from './prompt'

/**
 * TelnetClient —— 只做一件事：发一串字节，收回一段可信的文本。
 *
 * 相对源项目的四处理性改动（见 TELNET-SPEC.md §2）：
 * 1. 提示符状态机替代固定 sleep(1.5)
 * 2. 累积缓冲循环读 + 512KB 上限替代单次 recv(8192)
 * 3. 分页双保险（主动关分页 + 自动续读）
 * 4. 错误结构化，绝不再把设备报错当成功返回
 *
 * 终止判定采用双条件（§4.1）：
 *   强判定 = 缓冲区尾部命中提示符
 *   弱判定 = 静默 quietMs 且缓冲区非空
 * 判定强度通过 CommandResult.settled 透传给代理。
 */

export interface TelnetClientOptions extends Partial<TelnetOptions> {
  encoding?: 'auto' | Encoding
  /**
   * 出站编码（N10）。缺省 `utf8` —— 与历史的 `Buffer.from(str)` 逐字节一致，行为不变。
   *
   * 只有上层**显式声明**设备字符集时才会传 `gbk`：设备回显是 GBK 并不等于它接受 GBK 命令，
   * 这条要先真机确认（CODE-REVIEW-2026-09-27 §7 #1），所以刻意不做自动切换。
   */
  outboundEncoding?: Encoding
}

export interface ConnectResult {
  banner: string
  prompt: PromptInfo
  encoding: Encoding
  pagingDisabled: boolean
  pagingSupport: boolean
}

interface QueueItem {
  id: string
  kind: 'program' | 'interactive' | 'handshake'
  command: string
  enqueuedAt: number
  timeoutMs: number
  resolve: (r: CommandResult) => void
  signal?: AbortSignal
}

interface ActiveState {
  item: QueueItem
  startedAt: number
  /** 最近一次收到数据的时刻，用于停顿兜底判定 */
  lastDataAt: number
  quietTimer: NodeJS.Timeout | null
  hardTimer: NodeJS.Timeout | null
  hops: number
  /** 上一次发送分页推进键时的缓冲区长度，用于避免重复推进 */
  advancedAtLen: number
}

interface ResolveOverrides {
  settled?: 'prompt' | 'quiet'
  prompt?: PromptInfo | null
  awaitingConfirm?: boolean
  confirmText?: string
  errorCode?: CommandResult['errorCode']
  error?: string
}

const MAX_QUEUE = 100
const MAX_INTERACTIVE_CHARS = 64 * 1024

/** 只编辑尚未交给设备的字符，避免把原始退格混入后续排队的命令。 */
function editPendingLine(line: string, data: string): string {
  if (!/[\x08\x7f\x15]/.test(data)) return line + data
  const chars = Array.from(line)
  for (const ch of data) {
    if (ch === '\b' || ch === '\x7f') chars.pop()
    else if (ch === '\x15') chars.length = 0
    else chars.push(ch)
  }
  return chars.join('')
}
const DETECT_WINDOW = 4096

/**
 * 取末尾可见行的内容。
 * 必须先剥掉尾部空白：设备通常在提示行后还带一个换行，
 * 直接 lastIndexOf('\n') 会取到空行，导致确认提示原文丢失。
 */
function lastVisibleLine(text: string): string {
  const trimmed = text.replace(/\s+$/, '')
  const idx = trimmed.lastIndexOf('\n')
  return (idx >= 0 ? trimmed.slice(idx + 1) : trimmed).trim()
}

export class TelnetClient {
  private channel: ByteChannel | null = null
  private opts: TelnetOptions
  private encodingPref: 'auto' | Encoding
  /** 出站编码（N10）：默认 utf8（与历史行为逐字节一致）；上层显式声明设备字符集时才切换 */
  private outboundEncoding: Encoding
  /** 有状态 IAC 剥离器（N28）：协商序列可能被 TCP 分片切开，需跨 chunk 承接 */
  private readonly iacStripper: IacStripper = createIacStripper()

  private encoding: Encoding = 'utf8'
  private encodingLocked = false
  private hostname: string | null = null

  private queue: QueueItem[] = []
  private active: ActiveState | null = null
  private closed = false
  private closeReason = ''
  /** 握手唤醒定时器（连接后无数据则补发回车） */
  private nudgeTimer: NodeJS.Timeout | null = null

  private readonly response: CommandBuffer
  /** 同一任务排队的命令共用一个监听器，未下发的命令也可以立即取消。 */
  private readonly abortHandlers = new Map<AbortSignal, () => void>()

  // 交互通道按行累积（**只放设备还没收到的字符**）
  private interactiveLine = ''
  /**
   * 设备行编辑缓冲里是否已有「用户直写进去、但还没提交」的内容。
   *
   * 空闲时逐字符直写，那些字符已经在设备上了；用户按回车时**只能补一个回车**，
   * 若把整行再入队发一遍，设备收到的是 `disp` + `disp\r\n` = `dispdisp`（错位/重复执行）。
   */
  private deviceHasUncommittedInput = false

  /** 中断（Ctrl+C）发出后的排空窗口：此期间 pump 停止推进，避免设备迟到输出污染下一条命令缓冲（D11） */
  private drainTimer: NodeJS.Timeout | null = null
  private drainDeadline = 0

  private rawSubs = new Set<(chunk: Uint8Array) => void>()
  private closeSubs = new Set<(reason: string) => void>()

  /**
   * 设备停在 [Y/N]（或认证）提示上时挂起队列推进。
   *
   * 为什么需要：resolveActive 结尾会无条件 pump()，于是队列里的下一条命令
   * 会被立刻写进设备 —— 而设备此时把它当成确认应答吃掉（R6）。
   * 挂起后必须由「上层显式应答」来解除：见 exec() / writeInteractive() 的说明。
   */
  private confirmPaused = false
  /** 最近一次命中的确认提示原文（仅在 confirmPaused 期间有效，供应答工具回显） */
  private confirmPromptText = ''

  constructor(options: TelnetClientOptions = {}) {
    this.opts = { ...DEFAULT_TELNET_OPTIONS, ...options }
    this.response = new CommandBuffer(this.opts.maxBytes)
    this.encodingPref = options.encoding ?? 'auto'
    this.outboundEncoding = options.outboundEncoding ?? 'utf8'
    // 显式声明时立刻生效：终端在连接成功那一刻就要按它解码（ConnectResult.encoding
    // 与界面状态栏都取 currentEncoding），不必等第一片回显到了才改口
    if (this.encodingPref !== 'auto') this.encoding = this.encodingPref
  }

  /**
   * 出站字节的唯一出口（N10）。
   *
   * 默认 utf8 与旧的 `Buffer.from(str)` 完全一致；显式声明 gbk 时才按反查表编码。
   * 编码失败（GBK 下遇到无法映射的字符）**抛错**而不是替换成 `?`：
   * 静默替换会让设备存下一串看不出问题的错误配置。
   */
  private outbound(text: string): Buffer {
    return encode(text, this.outboundEncoding)
  }

  // ———————————————————————————— 对外接口 ————————————————————————————

  get isClosed(): boolean {
    return this.closed
  }

  get queueLength(): number {
    return this.queue.length + (this.active ? 1 : 0)
  }

  /** 设备是否正停在 [Y/N] / 认证提示上（队列已挂起） */
  get isAwaitingConfirm(): boolean {
    return this.confirmPaused
  }

  /** 挂起中的确认提示原文；无挂起时为空串 */
  get awaitingConfirmText(): string {
    return this.confirmPaused ? this.confirmPromptText : ''
  }

  /**
   * 当前生效的回显编码。
   *
   * 这是**唯一事实源**：代理的业务解码、终端显示的解码、界面状态栏都取它。
   * 过去终端那条线不取它（xterm 硬按 UTF-8 解），于是设备切中文后
   * 只有代理看得见中文，屏幕上全是拉丁扩展字母乱码。
   */
  get currentEncoding(): Encoding {
    return this.encoding
  }

  /**
   * 运行时改「设备回显编码」偏好（用户在设置里切换时即时生效，不必重连）。
   *
   * - 显式 utf8/gbk：立刻按它解码并**锁定**（不再被自动探测覆盖）；
   * - auto：解锁，交回自动探测（保留当前判定值，等新证据再改）。
   *
   * 出站编码与 clientOptions() 的口径保持一致：只有显式声明才跟随，
   * auto 时回到默认 utf8（设备「回显是 GBK」不等于「接受 GBK 命令」）。
   */
  setEncodingPref(pref: 'auto' | Encoding): void {
    if (pref === this.encodingPref) return
    this.encodingPref = pref
    if (pref === 'auto') {
      this.encodingLocked = false
      this.outboundEncoding = 'utf8'
      return
    }
    this.encoding = pref
    this.encodingLocked = true
    this.outboundEncoding = pref
  }

  onRawData(cb: (chunk: Uint8Array) => void): () => void {
    this.rawSubs.add(cb)
    return () => this.rawSubs.delete(cb)
  }

  onClose(cb: (reason: string) => void): () => void {
    this.closeSubs.add(cb)
    return () => this.closeSubs.delete(cb)
  }

  /**
   * telnet 便捷入口：按默认主机（127.0.0.1）建 TCP 管道后走 connectChannel。
   * 保留此签名以兼容既有调用（含 telnet.test.mjs）。
   */
  async connect(port: number, signal?: AbortSignal): Promise<ConnectResult> {
    const ch = await connectTcp(DEFAULT_HOST, port, this.opts.connectTimeoutMs, signal)
    return this.connectChannel(ch, signal)
  }

  /**
   * 通用入口：接收任何已就绪的字节管道（telnet 或 SSH）完成握手。
   * 握手、关分页、编码锁定等状态机逻辑与此处共用的状态无关，只换字节来源。
   */
  async connectChannel(ch: ByteChannel, signal?: AbortSignal): Promise<ConnectResult> {
    if (this.channel || this.closed || signal?.aborted) {
      ch.destroy()
      throw new Error(signal?.aborted ? '已取消设备连接' : this.closed ? '连接已关闭' : '已经连接')
    }
    this.channel = ch
    const cancel = (): void => this.shutdown('已取消设备连接')
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.handshake(ch)
      if (this.closed || !ch.writable) throw new Error(this.closeReason || '连接已关闭')
      return result
    } catch (error) {
      this.close()
      throw error
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }

  private async handshake(ch: ByteChannel): Promise<ConnectResult> {
    ch.onData((chunk) => this.handleData(Buffer.from(chunk)))
    ch.onError((e) => this.shutdown(`连接错误：${e.message}`))
    ch.onClose(() => this.shutdown('连接已关闭'))

    // 握手唤醒：部分 eNSP 设备连接后不主动推 banner/提示符，必须收到输入才回话。
    // 短窗口（connectNudgeMs，默认 200ms）内握手还没拿到首个提示符就补发一个回车；
    // 正常首发 banner 的设备此时已结束握手，不受影响。
    // 参照参考实现的 connect() 里 send(b'\r\n')。
    this.nudgeTimer = setTimeout(() => {
      const handshakePending = this.active?.item.kind === 'handshake'
      if (!this.closed && handshakePending && this.channel && this.channel.writable) {
        this.send(this.outbound('\r'))
      }
      this.nudgeTimer = null
    }, this.opts.connectNudgeMs)

    // 握手：先静候提示符；唤醒窗口过了仍无声则已由上面的定时器补发回车
    const hs = await this.enqueue({
      kind: 'handshake',
      command: '',
      timeoutMs: this.opts.connectTimeoutMs
    })
    this.clearNudge()

    if (this.closed) throw new Error(this.closeReason || '连接已关闭')
    const m = matchPromptTail(stripAnsi(decode(this.response.snapshot(), this.encoding).text))
    if (!m) {
      this.close()
      const reason = hs.awaitingConfirm ? '设备要求认证（Username/Password）' : '未能在超时内读到提示符'
      throw new Error(reason)
    }

    // 锁定宿主名用于提示符防误判；编码不在这里锁定 ——
    // 握手阶段通常只有 ASCII，此时锁定会让后续的 GBK 中文描述被误解。
    this.hostname = m.info.host

    let pagingDisabled = false
    if (this.opts.disablePagingOnConnect) {
      try {
        const r = await this.exec('screen-length 0 temporary', { timeoutMs: 5000 })
        pagingDisabled = r.ok && !r.errorCode && !r.awaitingConfirm && r.settled === 'prompt'
      } catch {
        pagingDisabled = false
      }
    }

    return {
      banner: cleanResponse(hs.clean, ''),
      prompt: m.info,
      encoding: this.encoding,
      pagingDisabled,
      // 关分页失败不代表分页不可用，只是需要走自动续读兜底
      pagingSupport: pagingDisabled
    }
  }

  /**
   * 程序通道：给代理 / 工具层用，返回清洗后的结构化结果。
   *
   * 停在 [Y/N] 时只接受显式应答，普通命令不能被设备当成回答。
   */
  exec(command: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CommandResult> {
    if (this.closed) {
      return Promise.resolve(this.synthetic('CLOSED', '连接已关闭'))
    }
    if (opts.signal?.aborted) return Promise.resolve(this.synthetic('ABORTED', '命令已取消，未下发'))
    if (this.deviceHasUncommittedInput || this.interactiveLine.trim()) {
      return Promise.resolve(this.synthetic('BUSY', '终端已有未提交的输入，请先完成或清空当前行'))
    }
    if (this.confirmPaused && (!/^[yn]?$/i.test(command) || AUTH_RE.test(this.confirmPromptText))) {
      return Promise.resolve(this.synthetic('BUSY', '设备正在等待确认或认证，请先处理终端提示，命令未下发'))
    }
    if (!this.confirmPaused && this.queue.length >= MAX_QUEUE) {
      return Promise.resolve(this.synthetic('UNKNOWN', `命令队列已满（${MAX_QUEUE}），拒绝入队`))
    }
    const isConfirmAnswer = this.confirmPaused
    this.confirmPaused = false
    return this.enqueue(
      {
        kind: 'program',
        command,
        timeoutMs: opts.timeoutMs ?? this.opts.timeoutMs,
        signal: opts.signal
      },
      isConfirmAnswer
    )
  }

  /**
   * 交互通道：给 xterm 终端用。
   *
   * 行为规则（TELNET-SPEC.md §11，2026-09-25 修订）：
   * - **设备空闲**：逐字符直写 socket，手感与真实 telnet 一致（Tab 补全、退格、`?`
   *   都由设备行编辑负责）。此时 `interactiveLine` 保持为空 —— 它只登记「设备还没收到的字符」。
   * - **设备被占用**（停在 [Y/N]、程序命令在跑、或队列里还排着命令）：只做本地缓冲，
   *   一个字节都不发 —— 否则用户按键会插到代理命令前面，与队列顺序错位。
   * - 按下回车：整行作为一条交互命令入队（含 `deviceHasUncommittedInput` 时只补一个回车，
   *   见该字段说明），与代理命令共用同一条串行队列。
   *
   * 旧实现的两个坑（本次修复）：
   * 1. 直写分支也把字符累加进 `interactiveLine`，回车时 `interactiveLine + '\r'`
   *    把**已经发出去的整行**又入队发了一遍 → 命令重复执行；
   * 2. 占用期间积压的 `interactiveLine` 在占用结束后从不补发，
   *    此后直写的字符与缓冲内容错位（缓冲里有 'dis'，直写的 'p' 却先到设备）。
   */
  writeInteractive(data: string): TerminalWriteResult {
    if (this.closed) return { accepted: false, queued: false }
    if (!data) return { accepted: true, queued: false }
    const busy = this.isBusyForInteractive()
    const isAnswer = this.confirmPaused
    const suppressEcho = isAnswer && AUTH_RE.test(this.confirmPromptText)
    if (data === '\x03' && busy && !isAnswer) {
      this.interactiveLine = ''
      if (this.active?.item.kind === 'interactive') this.interrupt('ABORTED', '手动中断')
      return { accepted: true, queued: false }
    }
    if (data.length + this.interactiveLine.length > MAX_INTERACTIVE_CHARS) {
      return { accepted: false, queued: false, error: '终端输入过长，本次输入未发送，请分段粘贴' }
    }

    // 空闲时逐字符直写，仍由设备处理光标、补全和退格。
    if (!/[\r\n]/.test(data) && !busy) {
      if (this.interactiveLine) this.flushInteractiveBacklog()
      const payload = this.outbound(data)
      this.deviceHasUncommittedInput = !data.endsWith('\x03')
      return { accepted: this.send(payload), queued: false }
    }
    // 提交前检查整批字符编码和队列余量。被拒绝时不得清空输入、解除确认或先发前几行。
    if (this.outboundEncoding !== 'utf8') {
      try { this.outbound(data) } catch {
        return { accepted: false, queued: false, error: '终端输入无法按设备编码发送，请检查字符' }
      }
    }
    if (!/[\r\n]/.test(data)) {
      this.interactiveLine = editPendingLine(this.interactiveLine, data)
      return { accepted: true, queued: true, suppressEcho }
    }

    // 只把明确按了回车的行提交。设备上已有半行时，开头的回车必须单独补发。
    const parts = data.split(/\r\n|[\r\n]/)
    const tail = editPendingLine('', parts.pop()!)
    const direct = this.deviceHasUncommittedInput
    const lines: string[] = []
    for (const [i, part] of parts.entries()) {
      const line = editPendingLine(i === 0 ? this.interactiveLine.replace(/^\r/, '') : '', part)
      if ((i === 0 && (direct || isAnswer)) || line.trim()) lines.push(line)
    }
    if (!lines.length && busy && !tail) {
      this.interactiveLine = '\r'
      return { accepted: true, queued: true }
    }
    if (!lines.length) lines.push('')
    const room = Math.max(isAnswer ? 1 : 0, MAX_QUEUE - this.queueLength)
    if (lines.length > room) {
      return { accepted: false, queued: false, error: '终端队列容量不足，本次输入未发送，请分批提交' }
    }
    this.interactiveLine = tail
    this.deviceHasUncommittedInput = false
    this.confirmPaused = false
    this.enqueueInteractive(lines, isAnswer)
    return { accepted: !this.closed, queued: busy, suppressEcho, pendingLine: !!tail }
  }

  /**
   * 设备侧是否正被占用：停在 [Y/N] 上、有程序命令在跑、或队列里还排着命令。
   *
   * 占用期间用户按键只能本地缓冲 —— 直写会让这些字节插到代理命令前面，
   * 队列顺序与设备实际收到的顺序就此错位。
   */
  private isBusyForInteractive(): boolean {
    if (this.confirmPaused || this.drainTimer) return true
    return !!this.active || this.queue.length > 0
  }

  /**
   * active 结算、队列跑空后，把占用期间用户敲下的按键补发出去。
   *
   * 不补发的话这些字符会一直压在本地：用户看到的是「代理跑完了、我先前打的字没了」，
   * 更糟的是下一次直写会越过缓冲内容先到设备（'dis' 还在本地、'p' 已到设备）。
   */
  private flushInteractiveBacklog(): void {
    if (!this.interactiveLine) return
    if (this.active || this.queue.length || this.confirmPaused || this.drainTimer) return
    const backlog = this.interactiveLine
    this.interactiveLine = ''
    // 补发的是普通字符 → 设备行缓冲从此有未提交内容；补发的是回车 → 正好提交掉。
    // N35：判据是「**以**换行结尾」而不是「**含**换行」—— 占用期先按 Enter 再打字会得到
    // '\rdisp'，含换行但并未提交，旧判据会错置 false，此后一次粘贴型输入就会整行重发，
    // 与设备行缓冲拼成 'dispdisplay ip int'。
    this.deviceHasUncommittedInput = !/[\r\n]$/.test(backlog)
    this.send(this.outbound(backlog))
  }

  close(): void {
    if (this.closed) return
    this.shutdown('主动断开')
  }

  // ———————————————————————————— 队列 ————————————————————————————

  private enqueue(
    partial: {
      kind: QueueItem['kind']
      command: string
      timeoutMs: number
      signal?: AbortSignal
    },
    /** 插队：仅用于「对设备确认提示的显式应答」，见 exec() 的说明 */
    toFront = false
  ): Promise<CommandResult> {
    return new Promise<CommandResult>((resolve) => {
      const item: QueueItem = {
        id: randomUUID(),
        kind: partial.kind,
        command: partial.command,
        enqueuedAt: Date.now(),
        timeoutMs: partial.timeoutMs,
        resolve,
        signal: partial.signal
      }
      if (item.signal) this.listenForAbort(item.signal)
      if (toFront && !this.active) this.queue.unshift(item)
      else this.queue.push(item)
      this.pump()
    })
  }

  /**
   * 交互通道多行批量入队（D13）。
   *
   * 旧实现是逐行 enqueue：只有第一行能 unshift 到队首（此时 active 为空），
   * 第二行起 conn 已非空 → push 到队尾 —— 粘贴顺序与执行顺序被反转。
   * 这里一次性构造并整体前插/追加，且**每一行都占 MAX_QUEUE 预算**（与 exec() 同口径，
   * 交互通道不得绕过队列上限——D12 修法 3 要的不变量）。
   * 交互项的结果无人消费（fire-and-forget），但 `resolve` 必须挂接 ——
   * 否则 pump→resolveActive 结算时会因 undefined 崩溃。
   * 返回值忽略：交互通道不向调用方回传命令结果。
   */
  private enqueueInteractive(lines: string[], toFront: boolean): void {
    const items: QueueItem[] = lines.map((command) => ({
      id: randomUUID(),
      kind: 'interactive',
      command,
      enqueuedAt: Date.now(),
      timeoutMs: this.opts.timeoutMs,
      resolve: () => {}
    }))
    if (toFront && !this.active) this.queue.unshift(...items)
    else this.queue.push(...items)
    this.pump()
  }

  private listenForAbort(signal: AbortSignal): void {
    if (this.abortHandlers.has(signal)) return
    const cancel = (): void => {
      this.abortHandlers.delete(signal)
      this.queue = this.queue.filter((item) => {
        if (item.signal !== signal) return true
        item.resolve(this.synthetic('ABORTED', '命令已取消，未下发'))
        return false
      })
      // 只打断该任务自己已写出的命令。取消排队项不能干扰其他任务和人工确认。
      if (this.active?.item.signal === signal) this.interrupt('ABORTED', '命令被中断')
      else this.flushInteractiveBacklog()
    }
    this.abortHandlers.set(signal, cancel)
    signal.addEventListener('abort', cancel, { once: true })
  }

  private interrupt(code: 'ABORTED' | 'TIMEOUT' | 'UNSETTLED', error: string): void {
    this.confirmPaused = false
    this.confirmPromptText = ''
    this.drainDeadline = Date.now() + Math.max(this.opts.stallMs, this.opts.quietMs * 2)
    this.waitForQuiet()
    this.resolveActive({ errorCode: code, error })
    this.send(this.outbound('\x03'))
  }

  /** 命令已中止，迟到的回显仅送往终端，等到连续静默后再允许下一条命令。 */
  private waitForQuiet(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer)
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null
      this.flushInteractiveBacklog()
      this.pump()
    }, this.opts.quietMs)
  }

  private pump(): void {
    if (this.closed || this.active || !this.channel || this.drainTimer || this.confirmPaused) return
    const item = this.queue.shift()
    if (!item) return

    this.response.reset()

    const state: ActiveState = {
      item,
      startedAt: Date.now(),
      lastDataAt: Date.now(),
      quietTimer: null,
      hardTimer: null,
      hops: 0,
      advancedAtLen: -1
    }
    this.active = state

    state.hardTimer = setTimeout(() => {
      if (this.active !== state) return
      const error = `命令超时（${item.timeoutMs}ms）`
      if (item.kind === 'handshake') this.resolveActive({ errorCode: 'TIMEOUT', error })
      else this.interrupt('TIMEOUT', error)
    }, item.timeoutMs)

    // 握手项（command 为空）只等数据，不下发任何字节；
    // 其余项目（含空命令的 [Y/N] 回车应答）一律走 writeCommand ——
    // 空 command 会写出裸 \r\n（≈ 用户在设备提示上按了一次回车，D12）。
    // 只用 kind 分流而不是 `command 非空` 判断：否则「空命令应答」会被跳过永不下发。
    if (item.kind !== 'handshake') {
      const w = this.writeCommand(item.command)
      if (!w.ok) {
        this.resolveActive({ errorCode: 'INVALID_INPUT', error: w.error })
        return
      }
    }
  }

  /** write 返回 false 只表示背压。失去写权限或同步抛错才关闭并结算全部等待项。 */
  private send(bytes: Uint8Array): boolean {
    try {
      if (!this.channel?.writable) throw new Error('通道已不可写')
      this.channel.write(bytes)
      return !this.closed
    } catch (e) {
      this.shutdown(`发送失败：${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  /**
   * 下发一条命令行。
   *
   * 返回 `ok:false` 表示载荷被拒（含 \r / \n，或出站编码失败）。
   * 换行检查是「命令不得跨行」的最后一道防线：上层（风险判定 / 白名单）已经会拦多行命令，
   * 这里兜住任何漏判的调用方。
   */
  private writeCommand(command: string): { ok: true } | { ok: false; error: string } {
    if (!this.channel) return { ok: false, error: '连接已关闭' }
    if (/[\r\n]/.test(command)) {
      return {
        ok: false,
        error:
          '命令包含换行符（\\r / \\n），已拒绝下发：设备会把一行之内的多段内容当成多条命令依次执行'
      }
    }
    let payload: Buffer
    try {
      // 行结束只发 CR（\r），不发 CRLF —— VRP 把 \r 当命令提交，
      // 紧随的 \n 会被当成对随后 [Y/N] 确认提示的空应答（默认 n，取消保存/操作）。
      payload = this.outbound(`${command}\r`)
    } catch (e) {
      // N10：出站编码失败（如声明了 GBK 却遇到无法映射的字符）必须可见，绝不静默替换
      return { ok: false, error: `命令无法按 ${this.outboundEncoding} 编码：${e instanceof Error ? e.message : String(e)}` }
    }
    if (this.opts.charDelayMs > 0) {
      // N29：逐字节定时器绑定「本次下发所属的 active 状态」。旧实现只判 channel/closed，
      // 于是命令超时或 Ctrl+C 中断后，旧 payload 的剩余字节会继续往设备灌，
      // 与新命令（或 \x03）交错，拼出错乱的命令行。active 一换人/清空就立刻停。
      const state = this.active
      let i = 0
      const tick = (): void => {
        if (!this.channel || this.closed || i >= payload.length) return
        if (state !== null && this.active !== state) return
        if (!this.send(payload.subarray(i, i + 1))) return
        i++
        setTimeout(tick, this.opts.charDelayMs)
      }
      tick()
      return { ok: true }
    }
    this.send(payload)
    return { ok: true }
  }

  // ———————————————————————————— 数据流入 ————————————————————————————

  private handleData(chunk: Buffer): void {
    if (this.closed) return
    // N28：同一个剥离器实例跨 chunk 复用，协商序列被 TCP 分片切开时不会泄漏成正文
    const clean = this.iacStripper.push(chunk)

    if (!clean.length) return
    if (!this.active) {
      if (this.drainTimer) {
        if (Date.now() >= this.drainDeadline) {
          this.shutdown('命令中断后持续收到回显，无法确认下一条命令的边界，请重新连接')
          return
        }
        this.waitForQuiet()
      }
      // 交互通道始终拿到原始字节（只剥 IAC），保证终端与代理看到同一条流
      this.emitRaw(clean)
      return
    }

    this.active.lastDataAt = Date.now()
    this.response.append(clean)

    if (!this.encodingLocked) {
      if (this.encodingPref !== 'auto') {
        this.encoding = this.encodingPref
        this.encodingLocked = true
      } else if (!isAscii(clean)) {
        // 只在出现非 ASCII 证据时才锁定编码。
        // 若在纯 ASCII 的握手阶段就锁定，后面出现的 GBK 中文描述会被按 UTF-8 误解。
        // 取样窗口可能从汉字中间开始，跳过残留的 UTF-8 续字节再决定编码。
        const sample = tailSlice(this.response.recent(65536 + 4), 65536)
        const verdict = detectEncodingDetailed(sample)
        this.encoding = verdict.encoding
        if (verdict.confident) this.encodingLocked = true
      }
    }

    this.armQuietTimer()
    this.evaluate()
    // ★ 广播必须排在编码判定**之后**：终端要按下面这个编码去解码显示，
    // 而「触发判定的那一片」恰好就是第一段中文（`language-mode chinese` 的
    // 「是否更改当前语言环境…[Y/N]」）所在的那一片 —— 先广播就会被按旧编码解，
    // 屏幕上第一句中文永远乱码，直到下一次编码变更把整屏重画。
    this.emitRaw(clean)
  }

  /** 把（已剥 IAC 的）原始字节广播给交互通道订阅者 */
  private emitRaw(clean: Buffer): void {
    if (!this.rawSubs.size) return
    const bytes = new Uint8Array(clean)
    for (const cb of this.rawSubs) cb(bytes)
  }

  private armQuietTimer(): void {
    const state = this.active
    if (!state) return
    if (state.quietTimer) clearTimeout(state.quietTimer)
    state.quietTimer = setTimeout(() => {
      if (this.active !== state) return
      this.onQuiet()
    }, this.opts.quietMs)
  }

  /** 静默兜底：弱判定 */
  private onQuiet(): void {
    const state = this.active
    if (!state) return
    if (state.item.kind === 'handshake') return // banner 到达不代表握手成功，必须看到提示符
    if (this.response.length === 0) return // 还没收到任何字节，交给硬超时

    this.evaluate()

    // evaluate 若已处理（推进分页 / 命中强判定）则 active 会变化或已结束
    if (this.active !== state || state.advancedAtLen === this.response.length) return

    /*
     * 弱判定的触发条件刻意收紧：
     * 必须「已有内容」且「以换行收尾」。
     *
     * 反例是设备回显命令后停顿一下才吐输出 —— 此时缓冲区只有回显行，
     * 没有内容也没有提示符。若仅凭 quietMs 就收尾，会把慢命令判成提前结束，
     * 代理拿到的是残缺回显却以为是完整结果。
     */
    const stalled = Date.now() - state.lastDataAt >= this.opts.stallMs
    // 截断后的换行可能只是一页的结尾，等到真正停滞；期间也不反复拼接头尾。
    if (this.response.truncated && !stalled) {
      this.armQuietTimer()
      return
    }
    const text = stalled ? '' : decode(this.response.snapshot(), this.encoding).text
    if (stalled || (/[\r\n]$/.test(text) && cleanResponse(text, state.item.command).trim())) {
      this.resolveActive({ settled: 'quiet' })
      return
    }

    // 还不到收尾时机：重新武装，继续等，由硬超时兜底上限
    this.armQuietTimer()
  }

  // ———————————————————————————— 判定 ————————————————————————————

  private evaluate(): void {
    const state = this.active
    if (!state) return

    const bytes = this.response.recent(DETECT_WINDOW + 4)
    const tailText = stripAnsi(decode(tailSlice(bytes, DETECT_WINDOW), this.encoding).text)

    // 1) 分页：缓冲区尾部是分页标记 → 发空格续读（同一处标记只推进一次）
    if (PAGING_TAIL_RE.test(tailText)) {
      if (state.advancedAtLen === this.response.length) return
      if (state.hops >= this.opts.maxPagingHops) {
        this.interrupt('UNSETTLED', '分页次数达到上限，命令输出不完整')
      } else {
        state.hops++
        state.advancedAtLen = this.response.length
        if (this.send(this.outbound(PAGING_ADVANCE))) this.armQuietTimer()
      }
      return
    }

    // 2) 交互确认提示：绝不被自动应答，交由上层裁决；同时挂起队列（R6）
    if (CONFIRM_RE.test(tailText)) {
      this.confirmPaused = true
      this.confirmPromptText = lastVisibleLine(tailText)
      this.resolveActive({
        awaitingConfirm: true,
        confirmText: this.confirmPromptText,
        settled: 'quiet'
      })
      return
    }

    // 3) 文件名输入提示（save 的第二段交互）：同样挂起队列，不静默收尾
    if (FILENAME_PROMPT_RE.test(tailText)) {
      this.confirmPaused = true
      this.confirmPromptText = lastVisibleLine(tailText)
      this.resolveActive({
        awaitingConfirm: true,
        confirmText: this.confirmPromptText,
        settled: 'quiet'
      })
      return
    }

    // 4) 认证提示
    if (AUTH_RE.test(tailText)) {
      this.confirmPaused = true
      this.confirmPromptText = lastVisibleLine(tailText)
      this.resolveActive({
        awaitingConfirm: true,
        confirmText: this.confirmPromptText,
        settled: 'quiet'
      })
      return
    }

    // 4) 强判定：尾部命中提示符
    const m = matchPromptTail(tailText, this.hostname ?? undefined)
    if (m) {
      this.resolveActive({ settled: 'prompt', prompt: m.info })
      return
    }

    // 缓冲超限只影响保留内容，仍要等到命令真正结束，避免尾部污染下一条结果。
  }

  private resolveActive(over: ResolveOverrides): void {
    const state = this.active
    if (!state) return
    this.active = null

    if (state.quietTimer) clearTimeout(state.quietTimer)
    if (state.hardTimer) clearTimeout(state.hardTimer)
    const signal = state.item.signal
    if (signal && !this.queue.some((item) => item.signal === signal)) {
      const listener = this.abortHandlers.get(signal)
      if (listener) signal.removeEventListener('abort', listener)
      this.abortHandlers.delete(signal)
    }

    const result = this.buildResult(state, over)
    state.item.resolve(result)
    // 设备已回到提示符且没人排队 → 把占用期间用户敲下的按键补发出去（必须早于 pump）
    this.flushInteractiveBacklog()
    // 让出一次事件循环，避免同步递归过深
    setImmediate(() => this.pump())
  }

  private buildResult(state: ActiveState, over: ResolveOverrides): CommandResult {
    const ms = Date.now() - state.startedAt
    const bytes = this.response.snapshot()
    const decoded = decode(bytes, this.encoding)
    const rawText = decoded.text

    const { body, prompt } = splitTrailingPrompt(rawText, this.hostname ?? undefined)
    const clean = cleanResponse(body, state.item.kind === 'handshake' ? '' : state.item.command)

    const errInfo = detectError(clean)
    const finalPrompt = over.prompt ?? prompt

    let errorCode = over.errorCode
    let error = over.error
    let ok = true

    if (errorCode) {
      ok = false
    } else if (errInfo) {
      ok = false
      errorCode = errInfo.code as CommandResult['errorCode']
      error = errInfo.message
    }

    if (this.response.truncated && ok) {
      // 截断不算失败，但必须让上层知道内容不完整
      errorCode = errorCode ?? 'TRUNCATED'
    }

    return {
      ok,
      clean,
      raw: rawText,
      prompt: finalPrompt?.raw ?? '',
      view: finalPrompt?.view ?? 'other',
      settled: over.settled ?? 'quiet',
      awaitingConfirm: over.awaitingConfirm ?? false,
      ...(over.confirmText ? { confirmText: over.confirmText } : {}),
      ...(error ? { error } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(hasWarning(clean) ? { hasWarning: true } : {}),
      ...(this.response.truncated ? { truncated: true } : {}),
      ...(decoded.issues ? { decodeIssues: true } : {}),
      ms
    }
  }

  private synthetic(code: CommandResult['errorCode'], message: string): CommandResult {
    return {
      ok: false,
      clean: '',
      raw: '',
      prompt: '',
      view: 'other',
      settled: 'quiet',
      awaitingConfirm: false,
      error: message,
      errorCode: code,
      ms: 0
    }
  }

  // ———————————————————————————— 生命周期 ————————————————————————————

  private clearNudge(): void {
    if (this.nudgeTimer) {
      clearTimeout(this.nudgeTimer)
      this.nudgeTimer = null
    }
  }

  private shutdown(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    this.confirmPaused = false
    this.confirmPromptText = ''
    this.clearNudge()
    if (this.drainTimer) clearTimeout(this.drainTimer)
    this.drainTimer = null
    for (const [signal, listener] of this.abortHandlers) signal.removeEventListener('abort', listener)
    this.abortHandlers.clear()

    const state = this.active
    this.active = null
    if (state) {
      if (state.quietTimer) clearTimeout(state.quietTimer)
      if (state.hardTimer) clearTimeout(state.hardTimer)
      const result = this.buildResult(state, { errorCode: 'CLOSED', error: reason })
      state.item.resolve({ ...result, ok: false })
    }

    // 队列剩余项全部 reject —— 不留悬挂的 Promise
    const pending = this.queue.splice(0, this.queue.length)
    for (const item of pending) {
      item.resolve(this.synthetic('CLOSED', reason))
    }

    try {
      this.channel?.destroy()
    } catch {
      /* 忽略 */
    }
    this.channel = null

    for (const cb of this.closeSubs) cb(reason)
    this.rawSubs.clear()
    // N34-4：closeSubs 也要清 —— 只清 rawSubs 会让订阅者在连接已死后继续被持有
    this.closeSubs.clear()
  }

  get reason(): string {
    return this.closeReason
  }
}
