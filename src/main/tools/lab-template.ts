import { guessRole } from '../core/topology/model'
import { fail, ok, Type, type ToolContext, type ToolSpec } from './registry'
import { batchConfigure } from './tasks'
import { verifyEthTrunk, verifyPing } from './verify'
import { interfaceKey } from '@shared/interface-name'
import type { PcPair } from '../core/tasks/plans'
import { buildTemplateTaskSteps, findLabTemplate, LAB_TEMPLATES, type LabTemplate } from '../core/lab/templates'

type TemplateArgs = { template: string; deviceMap?: Record<string, string> }
type TrunkCheck = PcPair & { trunkId: number; members: string[] }
const templateId = Type.String({ description: '模板 id，例如 static-route-basic 或 rip-three-routers' })
const mapping = Type.Optional(Type.Record(Type.String(), Type.String(), {
  description: '角色 → 设备 ID，同一设备只分配一次，例如 { r2: "127.0.0.1:2002" }'
}))

/** 预览和实际执行使用同一套映射规则。先保留所有显式选择，再按连接顺序补齐。 */
function prepare(t: LabTemplate, supplied: TemplateArgs['deviceMap'], ctx: ToolContext) {
  if (supplied !== undefined && (!supplied || typeof supplied !== 'object' || Array.isArray(supplied))) {
    return { error: 'deviceMap 必须是角色到设备 ID 的映射' }
  }
  const devices = ctx.sessions.list().filter(d => d.connected && ctx.sessions.get(d.id))
  const reserved = new Set<string>()
  const deviceMap: Record<string, string> = {}
  for (const [key, value] of Object.entries(supplied ?? {})) {
    const role = key.trim().toLowerCase()
    const id = typeof value === 'string' ? value.trim() : ''
    if (!t.roles.some(r => r.role === role)) return { error: `模板没有角色「${key}」` }
    if (deviceMap[role]) return { error: `角色 ${role} 重复指定` }
    if (!id || !devices.some(d => d.id === id)) return { error: `角色 ${role} 未指定已连接的设备：${id}` }
    if (reserved.has(id)) return { error: `同一设备 ${id} 不能同时承担多个模板角色` }
    deviceMap[role] = id
    reserved.add(id)
  }
  const explicit = new Set(Object.keys(deviceMap))
  for (const { role } of t.roles) {
    if (deviceMap[role]) continue
    const next = devices.find(d => {
      if (reserved.has(d.id)) return false
      // 未辨明型号时兼容手工登记设备；明确的异类设备只接受显式映射。
      const kind = guessRole('', d.model)
      return kind === 'unknown' || kind === (role.startsWith('sw') ? 'switch' : 'router')
    })
    if (next) {
      deviceMap[role] = next.id
      reserved.add(next.id)
    }
  }
  const { steps, checks, missingRoles } = buildTemplateTaskSteps(t, deviceMap)
  const plan = {
    roles: t.roles.map(({ role, hint }) => ({
      role, hint, deviceId: deviceMap[role] ?? null,
      source: explicit.has(role) ? 'explicit' : deviceMap[role] ? 'auto' : 'missing'
    })),
    ipPlan: t.ipPlan?.map(row => ({ ...row })) ?? [],
    note: t.note,
    deviceMap,
    missingRoles,
    plannedChecks: [
      ...(t.checks ?? []).map(c => ({ ...c, kind: 'ping', deviceId: deviceMap[c.from] ?? null })),
      ...(t.trunkChecks ?? []).map(c => ({
        ...c, kind: 'eth_trunk', members: [...c.members], deviceId: deviceMap[c.from] ?? null
      }))
    ]
  }
  const inspections = (t.trunkChecks ?? []).map(c => ({
    from: deviceMap[c.from]!, target: `Eth-Trunk${c.trunkId}`, trunkId: c.trunkId, members: [...c.members]
  }))
  const finalChecks: Array<PcPair | TrunkCheck> = [...checks, ...inspections]
  return { plan, steps, checks: finalChecks }
}

export const listLabTemplates: ToolSpec<Partial<TemplateArgs>> = {
  name: 'list_lab_templates',
  description: '只读列出内置实验模板。传 template 可在不发送命令的情况下预览角色分配、缺失设备、IP 规划、全部命令和验证项。运行时可传回 plan.deviceMap 固定映射。',
  risk: 'read',
  scope: 'local',
  concurrencySafe: true,
  schema: Type.Object({ template: Type.Optional(templateId), deviceMap: mapping }, { additionalProperties: false }),
  summarize: (args, result) => !result.ok ? '模板预览失败' : args.template ? `预览模板 ${args.template}` : `列出 ${LAB_TEMPLATES.length} 个实验模板`,
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const elapsed = () => ({ ms: Date.now() - t0 })
    if (args.template !== undefined || args.deviceMap !== undefined) {
      const t = args.template && findLabTemplate(args.template)
      if (!t) return fail('BAD_PARAM', '请指定有效的模板 id，留空参数可查看清单', elapsed())
      const prepared = prepare(t, args.deviceMap, ctx)
      if (prepared.error !== undefined) return fail('BAD_PARAM', prepared.error, elapsed())
      const { plan } = prepared
      return ok({
        template: t.id, name: t.name, plan, ready: plan.missingRoles.length === 0,
        devices: t.devices.map(d => ({
          ...d, deviceId: plan.deviceMap[d.role] ?? null, commands: [...d.commands],
          ...(d.expectation ? { expectation: { ...d.expectation } } : {})
        }))
      }, elapsed())
    }
    return ok({
      templates: LAB_TEMPLATES.map(t => ({
        id: t.id, name: t.name, description: t.description, note: t.note,
        roles: t.roles.map(r => `${r.role}（${r.hint}）`),
        deviceCount: t.devices.length, hasChecks: !!(t.checks?.length || t.trunkChecks?.length)
      }))
    }, elapsed())
  }
}

type Verification = { from: string; target: string; verdict: string; error?: string; errorCode?: string }

async function inspectTrunk(check: TrunkCheck, ctx: ToolContext): Promise<Verification> {
  const { from, target, trunkId, members } = check
  const v = await verifyEthTrunk.handler({ deviceId: from, trunkId }, ctx)
  if (!v.ok) return { from, target, verdict: 'error', errorCode: v.error?.code, error: v.error?.message }
  const data = v.data as { verdict: string; upPorts?: number; members: Array<{ port: string; status: string }> }
  const up = new Set(data.members.filter(m => m.status === 'up').map(m => interfaceKey(m.port)))
  const missing = members.filter(m => !up.has(interfaceKey(m)))
  if (data.verdict !== 'up' || missing.length || (data.upPorts ?? 0) < members.length) {
    return {
      from, target, verdict: data.verdict === 'up' ? 'degraded' : data.verdict,
      error: missing.length ? `未确认以下成员已启用：${missing.join('、')}` : '聚合口状态或活动成员数量不符合计划'
    }
  }
  return { from, target, verdict: 'up' }
}

export const runLabTemplate: ToolSpec<TemplateArgs> = {
  name: 'run_lab_template',
  description:
    '运行内置实验模板。先用 list_lab_templates 传 template 预览，可将 plan.deviceMap 传回以固定设备。' +
    '先保留显式映射，空缺角色按已连接设备顺序分配。逐台经 batch_configure 快照、下发和期望校验。' +
    '配置全部成功才执行模板的连通性检查。检查失败时保留已下发的配置与快照。',
  risk: 'write',
  scope: 'device',
  schema: Type.Object({ template: templateId, deviceMap: mapping }, { additionalProperties: false }),
  summarize: (args, result) => {
    const d = result.data as { allChecksPassed?: boolean; config?: { succeeded?: number; total?: number } } | undefined
    const label = `模板 ${args.template}`
    if (!d?.config) return `${label} 未执行`
    const config = `配置 ${d.config.succeeded ?? 0}/${d.config.total ?? 0} 台成功`
    const status = result.ok ? d.allChecksPassed ? '收尾验证通过' : '未设置连通性检查' :
      result.error?.code === 'VERIFY_FAILED' ? '收尾验证未通过' : result.error?.code === 'ABORTED' ? '已停止' : '配置未全部完成'
    return `${label}，${config}，${status}`
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const elapsed = () => ({ ms: Date.now() - t0 })
    const t = findLabTemplate(args.template)
    if (!t) return fail('BAD_PARAM', '未知模板，可用 list_lab_templates 查看模板清单', elapsed())
    if (ctx.signal?.aborted) return fail('ABORTED', '模板任务已停止', elapsed())
    const prepared = prepare(t, args.deviceMap, ctx)
    if (prepared.error !== undefined) return fail('BAD_PARAM', prepared.error, elapsed())
    const { plan, steps, checks } = prepared
    if (plan.missingRoles.length) {
      return {
        ...fail('UNMET', `缺少可用设备的角色：${plan.missingRoles.join('、')}。请连接设备或显式指定 deviceMap`, elapsed()),
        data: { template: t.id, plan }
      }
    }
    const cfg = await batchConfigure.handler({ devices: steps }, ctx)
    const verifies: Verification[] = []
    const report = () => ({
      template: t.id, name: t.name,
      plan: { ...plan, checks: verifies.map(v => `${v.from} → ${v.target} = ${v.verdict}`) },
      config: cfg.data ?? null, verifies, skippedChecks: checks.slice(verifies.length)
    })
    const stop = () => ({ ...fail('ABORTED', '模板任务已停止，请核对已执行步骤和快照', elapsed()), data: report() })
    if (ctx.signal?.aborted || cfg.error?.code === 'ABORTED') return stop()
    if (!cfg.ok) {
      return {
        ...fail(cfg.error?.code ?? 'TASK_FAILED', `模板「${t.name}」配置失败：${cfg.error?.message ?? '未知错误'}`, elapsed()),
        data: report()
      }
    }

    for (const c of checks) {
      if (ctx.signal?.aborted) return stop()
      try {
        if ('trunkId' in c) {
          const inspection = await inspectTrunk(c, ctx)
          verifies.push(inspection)
          if (inspection.errorCode === 'ABORTED') return stop()
          continue
        }
        const v = await verifyPing.handler(c, ctx)
        const verdict = (v.data as { verdict?: string } | undefined)?.verdict
        verifies.push(v.ok ? { ...c, verdict: verdict ?? 'unknown' } :
          { ...c, verdict: 'error', errorCode: v.error?.code, error: v.error?.message })
        if (v.error?.code === 'ABORTED') return stop()
      } catch (e) {
        verifies.push({ ...c, verdict: 'error', error: e instanceof Error ? e.message : '验证异常' })
      }
    }
    if (ctx.signal?.aborted) return stop()
    const passed = verifies.every((v, i) => v.verdict === ('trunkId' in checks[i]! ? 'up' : 'reachable'))
    const result = {
      ...report(),
      ...(checks.length ? { allChecksPassed: passed } : {}),
      ...(t.checks?.length ? { allConnected: verifies.slice(0, t.checks.length).every(v => v.verdict === 'reachable') } : {})
    }
    if (!passed) {
      return {
        ...fail('VERIFY_FAILED', '配置已下发，收尾检查未全部通过。请先核对未达标的接口或链路，勿重复下发整套配置', elapsed()),
        data: result
      }
    }
    return ok(result, elapsed())
  }
}
