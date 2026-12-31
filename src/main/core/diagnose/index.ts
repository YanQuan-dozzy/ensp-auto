import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { DiagCheck, DiagReport, ModelProfile, Settings } from '@shared/types'
import { ENSP_SOURCE_LABEL } from '@shared/types'
import { activeProfile } from '@shared/profiles'
import type { ProfileTestResult } from '@shared/api'
import { locateEnsp } from '../ensp/launcher'
import { buildProbePlan, classifyModelReply, classifyNetworkError } from './probe'

/**
 * 环境体检。
 *
 * 存在的理由：这个应用依赖三件外部事物——eNSP 装没装对、模型端点通不通、
 * MCP 端口占没被占。而原来的反馈闭环是「等第一次跑任务炸掉才知道」。
 * 设置页是唯一天然的体检入口，所以把判断前置到这里。
 *
 * 设计约束：
 * - 检查项之间互不阻塞，任一项抛错只影响它自己（整体永远返回报告，不返回异常）。
 * - 前置条件不满足时用 skipped 而不是 fail——「没配密钥所以没探活」不等于「配置错了」。
 */

const PROBE_TIMEOUT_MS = 8000

export interface DiagDeps {
  settings: Settings
  /** 由主进程读出后传入：密钥不到渲染层，但体检需要它来判断「配置了没」和做探活 */
  apiKey: string | null
  userDataDir: string
  mcp: { running: boolean; url: string; error: string | null }
  /** 便于测试注入；默认用全局 fetch */
  fetchImpl?: typeof fetch
}

/**
 * 探测 127.0.0.1:port 是否可绑定。已运行的服务会占住端口，因此只在未运行时用。
 * 导出供测试（N31）：`runDiagnostics` 的宿主依赖面越小，体检结论越可信。
 */
export function probePort(port: number): Promise<{ bindable: boolean; code: string }> {
  return new Promise((resolve) => {
    const srv = net.createServer()
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const done = (bindable: boolean, code: string): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        srv.close()
      } catch {
        /* 未监听时 close 会报错，忽略 */
      }
      resolve({ bindable, code })
    }
    // N37：极端环境下 listen 可能既不 error 也不 listening（Promise 永不 settle），
    // 那样 runDiagnostics 的 Promise.all 会永久挂住、设置页体检一直 loading。
    // 补一个兜底超时：宁可报 TIMEOUT，也不要挂死。
    timer = setTimeout(() => done(false, 'TIMEOUT'), PROBE_TIMEOUT_MS)
    srv.once('error', (e: NodeJS.ErrnoException) => done(false, e.code ?? 'UNKNOWN'))
    srv.once('listening', () => done(true, ''))
    try {
      srv.listen(port, '127.0.0.1')
    } catch (e) {
      done(false, (e as NodeJS.ErrnoException).code ?? 'UNKNOWN')
    }
  })
}

async function checkApiKey(deps: DiagDeps): Promise<DiagCheck> {
  const key = deps.apiKey
  if (!key) {
    return {
      id: 'api-key',
      label: 'API Key',
      level: 'fail',
      detail: '未配置',
      hint: '在「模型」分区填入密钥。未配置时代理会自动回退到 mock 运行时，不会报错但也无法真实执行。'
    }
  }
  // 只显示末 4 位：既能确认「用的是不是我以为的那把」，又不完整暴露
  const tail = key.length >= 8 ? key.slice(-4) : ''
  return {
    id: 'api-key',
    label: 'API Key',
    level: 'ok',
    detail: tail ? `已配置 · 末尾 ${tail}` : '已配置'
  }
}

async function checkLlmEndpoint(deps: DiagDeps): Promise<DiagCheck> {
  const base = { id: 'llm-endpoint' as const, label: '模型端点' }

  // v1.5：探活的对象是「当前活跃档案」，与代理实际发请求用的一致
  const a = activeProfile(deps.settings.agent)
  const r = await probeModelEndpoint({ profile: a, apiKey: deps.apiKey, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
  return {
    ...base,
    level: r.level,
    detail: r.detail,
    ...(r.hint ? { hint: r.hint } : {}),
    ...(r.ms !== undefined ? { ms: r.ms } : {})
  }
}

/**
 * 对「一档模型配置」做一次真实探活（端点 + 密钥 + 模型名三件事一起验）。
 *
 * 抽成独立函数是因为它有两个调用方：环境体检（活跃档案）与设置 → 模型管理页
 * 每行右侧的「测试」按钮（任意一档）。两处必须是同一次探测、同一套结论文案，
 * 否则用户会以为「体检通过但测试失败」是应用在自相矛盾。
 */
export async function probeModelEndpoint(input: {
  profile: ModelProfile
  apiKey: string | null
  fetchImpl?: typeof fetch
}): Promise<ProfileTestResult> {
  const { profile, apiKey } = input
  if (!apiKey) {
    return {
      level: 'skipped',
      detail: '未配置密钥，跳过网络探活',
      hint: '填入 API Key 后可自动验证端点与模型名。'
    }
  }

  const plan = buildProbePlan({
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiKey
  })
  if (!plan.ok) return { level: 'fail', detail: plan.detail, hint: plan.hint }

  const doFetch = input.fetchImpl ?? fetch
  const redact = (text: string) => text.replaceAll(apiKey.trim(), '[已隐藏]')
  const t0 = Date.now()
  try {
    const res = await doFetch(plan.url, {
      method: 'POST',
      headers: plan.headers,
      body: plan.body,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    const body = await res.text()
    const success = res.status >= 200 && res.status < 300
    const verdict = classifyModelReply(profile.provider, res.status, success ? body : redact(body))
    const ms = Date.now() - t0
    return {
      level: verdict.level,
      detail: verdict.level === 'ok' ? `通过 ${ms}ms · ${profile.model}` : verdict.detail,
      ...(verdict.hint ? { hint: verdict.hint } : {}),
      ms
    }
  } catch (e) {
    const err = e as { name?: string; code?: string; cause?: unknown; message?: string }
    const verdict = classifyNetworkError({
      code: err?.code, cause: err?.cause, name: err?.name, message: redact(String(err?.message ?? e))
    })
    return { ...verdict, ms: Date.now() - t0 }
  }
}

async function checkEnsp(deps: DiagDeps): Promise<DiagCheck> {
  const base = { id: 'ensp-client' as const, label: 'eNSP 客户端' }
  try {
    const r = locateEnsp(deps.settings.ensp.exePath)
    if (r.found) {
      return {
        ...base,
        level: 'ok',
        detail: `${r.found}（来源：${ENSP_SOURCE_LABEL[r.source]}）`
      }
    }
    return {
      ...base,
      level: 'fail',
      detail: `未找到 eNSP_Client.exe（已探测 ${r.candidates.length} 个候选路径）`,
      hint: '在「集成 → eNSP 客户端」指定安装路径。未指定时无法把 AI 生成或修改的拓扑交给 eNSP 打开。',
      action: 'pick-ensp'
    }
  } catch (e) {
    return { ...base, level: 'fail', detail: `探测失败：${e instanceof Error ? e.message : String(e)}` }
  }
}

async function checkMcpPort(deps: DiagDeps): Promise<DiagCheck> {
  const base = { id: 'mcp-port' as const, label: 'MCP 对外服务' }
  const mcp = deps.settings.mcp

  if (!mcp.enabled) {
    return { ...base, level: 'skipped', detail: '未开启，无需检查端口' }
  }
  if (deps.mcp.running) {
    return { ...base, level: 'ok', detail: `运行中 · ${deps.mcp.url}` }
  }
  if (deps.mcp.error) {
    return {
      ...base,
      level: 'fail',
      detail: `启动失败：${deps.mcp.error}`,
      hint: `若为端口占用，换一个端口（当前 ${mcp.port}）后保存即可即时重启。`
    }
  }

  const { bindable, code } = await probePort(mcp.port)
  if (bindable) return { ...base, level: 'ok', detail: `端口 ${mcp.port} 可用` }
  return {
    ...base,
    level: 'warn',
    detail: `端口 ${mcp.port} 已被占用（${code}）`,
    hint: '换一个端口再保存，MCP 服务会即时重启。'
  }
}

async function checkDataDir(deps: DiagDeps): Promise<DiagCheck> {
  const base = { id: 'data-dir' as const, label: '数据目录' }
  const dir = deps.userDataDir
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, '.write-probe')
    fs.writeFileSync(probe, String(Date.now()), 'utf8')
    fs.rmSync(probe, { force: true })
    return { ...base, level: 'ok', detail: dir }
  } catch (e) {
    return {
      ...base,
      level: 'fail',
      detail: `不可写：${e instanceof Error ? e.message : String(e)}`,
      hint: '设置、快照与会话历史都写在这里。检查目录权限或磁盘空间。'
    }
  }
}

export async function runDiagnostics(deps: DiagDeps): Promise<DiagReport> {
  const checks = await Promise.all([
    checkApiKey(deps),
    checkLlmEndpoint(deps),
    checkEnsp(deps),
    checkMcpPort(deps),
    checkDataDir(deps)
  ])
  return { ranAt: Date.now(), checks }
}
