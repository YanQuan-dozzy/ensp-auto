import { readEvidence } from '../core/verify/evidence'
import { fitCardRows } from '../core/session-tree/card-data'
import { maxParallelOf, runGroupedBounded } from '@shared/concurrency'
import { fail, ok, Type, type ToolContext, type ToolSpec } from './registry'

/**
 * 设备运行状态一键采集（v2.0）。
 *
 * 与 core/diagnose（设置页的环境体检：eNSP 客户端/模型端点/MCP 端口）互补：
 * 这里做的是「对已连接设备的运行状态快照」——批量执行一组常用只读 display 命令，
 * 截断后汇总返回，供排障第一步取证（CPU/内存/接口/路由/ARP）。全部 risk=read。
 *
 * 输出刻意保持「采集」而非「判定」：解析交给 verify_* 工具按需做结构化判定，
 * 这里只保证一次调用把要看的都抓回来，回显截断上限避免吃爆 token。
 */

const DIAG_CHECKS: ReadonlyArray<{ key: string; label: string; command: string; limit: number }> = [
  { key: 'cpu', label: 'CPU 占用', command: 'display cpu-usage', limit: 400 },
  { key: 'memory', label: '内存占用', command: 'display memory-usage', limit: 300 },
  { key: 'ip-interfaces', label: '三层接口', command: 'display ip interface brief', limit: 600 },
  { key: 'interfaces', label: '接口状态', command: 'display interface brief', limit: 800 },
  { key: 'routing', label: '路由表', command: 'display ip routing-table', limit: 700 },
  { key: 'arp', label: 'ARP 表', command: 'display arp', limit: 500 },
  { key: 'logbuffer', label: '日志缓冲区', command: 'display logbuffer', limit: 600 }
]

type DiagnosticCheck = {
  key: string
  label: string
  command: string
  ok: boolean
  status: 'collected' | 'empty' | 'error' | 'skipped'
  excerpt?: string
  excerptClipped?: boolean
  error?: string
  errorCode?: string
}
type Stop = { code: string; message: string }
const aborted = { code: 'ABORTED', message: '采集已停止' }
const offline = { code: 'NOT_CONNECTED', message: '设备未连接' }

/** 同一原因只列一次，例如离线时无需在报告里重复七遍 NOT_CONNECTED。 */
function describeIssues(checks: DiagnosticCheck[]): string {
  const labels: Record<string, string> = {
    NOT_CONNECTED: '设备未连接', ABORTED: '已中止', EMPTY: '空回显', DECODE: '解码有损',
    TRUNCATED: '回显截断', BUSY: '设备忙或等待应答', TIMEOUT: '超时', CLOSED: '连接关闭',
    UNSETTLED: '未返回提示符', FAILED: '执行异常', UNRECOGNIZED: '设备不识别命令'
  }
  const groups = new Map<string, string[]>()
  for (const c of checks) {
    if (c.status === 'collected') continue
    const code = c.errorCode ?? 'EMPTY'
    const group = groups.get(code) ?? []
    group.push(c.label)
    groups.set(code, group)
  }
  return Array.from(groups, ([code, names]) => {
    const reason = labels[code] ? `${labels[code]}（${code}）` : code
    return names.length === checks.length ? reason : names.join('、') + ' · ' + reason
  }).join(' / ')
}

async function collectOne(deviceId: string, ctx: ToolContext, stopped?: Stop) {
  const session = stopped ? undefined : ctx.sessions.get(deviceId)
  const checks: DiagnosticCheck[] = []
  for (const { key, label, command, limit } of DIAG_CHECKS) {
    const base = { key, label, command }
    if (ctx.signal?.aborted) stopped = aborted
    if (!session || session.isClosed || stopped) {
      const reason = stopped ?? offline
      checks.push({ ...base, ok: false, status: 'skipped', errorCode: reason.code, error: reason.message })
      continue
    }
    try {
      const r = await readEvidence(session, command, 10000, ctx.signal)
      if (!r.ok) {
        const code = r.errorCode ?? 'FAILED'
        const message = r.error ?? '命令执行失败'
        checks.push({ ...base, ok: false, status: 'error', errorCode: code, error: message })
        // 等待应答、命令被中断或连接失效时，不能继续往设备输入。
        if (['ABORTED', 'BUSY', 'CLOSED', 'NOT_CONNECTED', 'UNSETTLED', 'TIMEOUT'].includes(code)) {
          stopped = { code, message }
        }
        continue
      }
      // 只去掉开头完全相同的命令回显，日志中的 display 行也是排障证据。
      const text = r.clean.trim()
      const first = text.split('\n', 1)[0]!
      const body = first.trim().toLowerCase() === command ? text.slice(first.length).trim() : text
      checks.push({
        ...base, ok: true, status: body ? 'collected' : 'empty', excerpt: body.slice(0, limit),
        ...(body.length > limit ? { excerptClipped: true } : {})
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : '采集异常'
      checks.push({ ...base, ok: false, status: 'error', errorCode: ctx.signal?.aborted ? 'ABORTED' : 'FAILED', error: message })
    }
  }
  const collected = checks.filter(c => c.status === 'collected').length
  const empty = checks.filter(c => c.status === 'empty').length
  const failed = checks.filter(c => c.status === 'error').length
  const skipped = checks.length - collected - empty - failed
  return { deviceId, name: session?.name ?? deviceId, collected, empty, failed, skipped, checks }
}

type Row = Awaited<ReturnType<typeof collectOne>>
type DiagnosticReport = { devices: Row[]; summary: string; complete: boolean }

export const collectDeviceDiagnostics: ToolSpec<{ deviceIds?: string[] }> = {
  name: 'collect_device_diagnostics',
  description:
    '设备运行状态一键采集：对一台或多台设备批量执行常用只读 `display` 命令' +
    '（cpu-usage / memory-usage / ip interface brief / interface brief / ip routing-table / arp / logbuffer），' +
    '按设备列出已采集、空回显、失败和跳过项。excerptClipped 表示只展示节选。用于排障取证，不改配置。',
  risk: 'read',
  scope: 'device',
  schema: Type.Object(
    {
      deviceIds: Type.Optional(
        Type.Array(Type.String({ description: '设备 ID 列表；缺省为所有已连接设备' }))
      )
    },
    { additionalProperties: false }
  ),
  summarize: (_args, result) => {
    const d = result.data as DiagnosticReport | undefined
    return d?.summary ?? result.error?.message ?? '未取得诊断数据'
  },
  // 报告保留每台设备的计数和缺失原因，不在历史中复制设备日志。
  presentationMeta: (_args, result) => {
    const d = result.data as DiagnosticReport | undefined
    if (!d) return undefined
    const rows = d.devices.slice(0, 12).map(({ checks, ...row }) => ({ ...row, issues: describeIssues(checks) }))
    return fitCardRows(rows, (devices) => ({
      complete: d.complete, total: d.devices.length, summary: d.summary,
      devices
    }))
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const elapsed = () => ({ ms: Date.now() - t0 })
    if (args.deviceIds !== undefined && (!Array.isArray(args.deviceIds) || !args.deviceIds.length ||
      args.deviceIds.some(id => typeof id !== 'string' || !id.trim()))) {
      return fail('BAD_PARAM', 'deviceIds 需要至少一个有效的设备 ID，省略该字段才会采集所有已连接设备', elapsed())
    }
    const requested = args.deviceIds?.map(id => id.trim()) ??
      ctx.sessions.list().filter(d => d.connected).map(d => d.id)
    const ids = [...new Set(requested)]
    if (!ids.length) return fail('NOT_CONNECTED', '没有可采集的已连接设备', elapsed())
    const rows = await runGroupedBounded(
      ids, id => id, maxParallelOf(ctx.settings), id => collectOne(id, ctx), ctx.signal
    )
    // 取消时调度器仅返回已启动的任务。其余设备仍须在报告里明确列为跳过。
    const devices = await Promise.all(ids.map((id, i) => rows[i] ?? collectOne(id, ctx, aborted)))
    const sum = (field: 'collected' | 'empty' | 'failed' | 'skipped') =>
      devices.reduce((n, row) => n + row[field], 0)
    const collected = sum('collected')
    const empty = sum('empty')
    const failed = sum('failed')
    const skipped = sum('skipped')
    const total = ids.length * DIAG_CHECKS.length
    const summary = `诊断采集 ${ids.length} 台，取得回显 ${collected}/${total} 项，空回显 ${empty} 项，失败 ${failed} 项，跳过 ${skipped} 项`
    const data = { devices, summary, complete: collected === total, checkKeys: DIAG_CHECKS.map(c => c.key) }
    const cancelled = ctx.signal?.aborted || devices.some(d => d.checks.some(c => c.errorCode === 'ABORTED'))
    if (cancelled || collected + empty === 0) {
      const code = cancelled ? 'ABORTED' : failed ? 'FAILED' : 'NOT_CONNECTED'
      return { ...fail(code, (cancelled ? '采集已停止。' : '') + summary, elapsed()), data }
    }
    return ok(data, elapsed())
  }
}
