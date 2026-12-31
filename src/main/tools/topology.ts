import fs from 'node:fs'
import path from 'node:path'
import type { Device } from '@shared/types'
import type { TopologyProbe } from '../core/topology/fromNeighbors'
import { readTopoFile, MAX_TOPO_FILE_BYTES } from '../core/topology/fromProjectFile'
import { readPaperFile } from '../core/topology/fromPaper'
import { findTopologyFiles, type FindTopologyResult } from '../core/topology/findFiles'
import { writeTopoFile } from '../core/topology/toProjectFile'
import { launchTopologyFile, resolveEnspExe } from '../core/ensp/launcher'
import { emptyTopology, type Topology } from '../core/topology/model'
import { assertInsideOrEqual } from '../core/storage/usage'
import type { SessionManager } from '../core/session/SessionManager'
import { fail, ok, Type, type ToolSpec } from './registry'

/**
 * 拓扑类工具（v0.3 / F-5.5：拓扑数据可被代理读取，作为推理上下文）。
 *
 * - get_topology：只读当前合并结果（实采 + 手动补画）
 * - refresh_topology：对已连接设备实采 `display lldp neighbor` 重新推导并写回 store
 *
 * 工程文件解析（F-5.2，P2）与实时链路状态（F-5.6，P2）暂未实现，见 README 已知限制。
 */

/** 从会话管理器收集「已连接、可探测」的设备探针（工具与 IPC 共用，避免两处实现） */
export function probesFromSessions(
  sessions: SessionManager
): TopologyProbe[] {
  return sessions
    .list()
    .filter((d: Device) => d.connected)
    .map((d) => sessions.get(d.id))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .map((s) => ({
      id: s.id,
      name: s.name,
      ...(s.model ? { model: s.model } : {}),
      exec: (cmd: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) =>
        s.exec(cmd, opts)
    }))
}

export const getTopology: ToolSpec<Record<string, never>> = {
  name: 'get_topology',
  description:
    '读取当前网络拓扑（结构化数据：设备节点、角色、链路与端口标签、活动文件路径及拓扑工程目录）。' +
    '拓扑来自当前导入工程或实采推导。需要了解设备间连接关系或当前拓扑文件时先用本工具。',
  risk: 'read',
  scope: 'device',
  schema: Type.Object({}),
  summarize: (_args, result) => {
    const t = result.data as (Topology & { activeFilePath?: string | null; topologyDir?: string }) | undefined
    return `拓扑：${t?.nodes?.length ?? 0} 节点 / ${t?.links?.length ?? 0} 链路${t?.activeFilePath ? `（来自 ${path.basename(t.activeFilePath)}）` : ''}`
  },
  handler: async (_args, ctx) => {
    const t0 = Date.now()
    const t = ctx.topology.snapshot()
    const activeFilePath = ctx.topology.fileSourcePath
    const topologyDir = ctx.settings.storage?.topologyDir || ''
    if (!t.nodes.length && !t.links.length) {
      return ok(
        {
          ...emptyTopology(),
          activeFilePath,
          topologyDir,
          hint: '拓扑为空，可用 refresh_topology 从已连接设备实采推导'
        },
        { ms: Date.now() - t0 }
      )
    }
    return ok({ ...t, activeFilePath, topologyDir }, { ms: Date.now() - t0 })
  }
}

export const refreshTopology: ToolSpec<Record<string, never>> = {
  name: 'refresh_topology',
  description:
    '对当前已连接的设备执行 display lldp neighbor 重新推导拓扑并保存。' +
    'LLDP 未开启的设备会自动跳过。适合设备连接情况变化后刷新。',
  risk: 'read',
  scope: 'device',
  schema: Type.Object({}),
  summarize: (_args, result) => {
    const t = result.data as Topology | undefined
    return `重推拓扑：${t?.nodes?.length ?? 0} 节点 / ${t?.links?.length ?? 0} 链路`
  },
  handler: async (_args, ctx) => {
    const t0 = Date.now()
    try {
      const t = await ctx.topology.refresh(probesFromSessions(ctx.sessions), ctx.signal)
      return ok(t, { ms: Date.now() - t0 })
    } catch (error) {
      return fail(ctx.signal?.aborted ? 'ABORTED' : 'FAILED',
        ctx.signal?.aborted ? '拓扑刷新已停止' : error instanceof Error ? error.message : String(error),
        { ms: Date.now() - t0 })
    }
  }
}

/**
 * 拓扑发现（v1.2，参照 ensp-mcp find_topology_files）：在本机常用目录或指定目录
 * 递归寻找 *.topo，返回结构化候选列表（路径/来源/修改时间/是否活动/是否目录同名），
 * 用于「目录混乱时先定位环境」与 UI 快捷导入。只读元数据，不读文件内容。
 */
export const findTopologyFilesTool: ToolSpec<{
  directory?: string
  maxDepth?: number
  maxResults?: number
}> = {
  name: 'find_topology_files',
  description:
    '在本机查找 eNSP 工程文件（.topo）与实验包（.paper）：若配置了拓扑工程目录则首选该目录，缺省亦扫描桌面/文档/下载，也可指定 directory 扫描特定路径。' +
    '返回结构化候选列表（路径、来源、修改时间、是否当前活动拓扑）。' +
    '仅在用户明确要求查找/查看拓扑文件或协助定位时使用，严禁自主盲目自动导入！',
  risk: 'read',
  scope: 'local',
  concurrencySafe: true,
  schema: Type.Object(
    {
      directory: Type.Optional(
        Type.String({ description: '限定搜索的目录；缺省优先搜索配置的拓扑工程目录及桌面/文档/下载' })
      ),
      maxDepth: Type.Optional(
        Type.Integer({
          description: '递归深度（1-10，默认 3）。模型可能被诱导扫大型目录树，深度要主动收敛',
          default: 3
        })
      ),
      maxResults: Type.Optional(
        Type.Integer({ description: '返回数量上限，默认 20', default: 20 })
      )
    },
    { additionalProperties: false }
  ),
  summarize: (_args, result) => {
    const d = result.data as FindTopologyResult | undefined
    return `发现拓扑文件 ${d?.count ?? 0} 个${d?.truncated ? '（已截断）' : ''}`
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const directory = (args.directory ?? '').trim()
    const configuredDir = ctx.settings.storage?.topologyDir?.trim() || undefined
    if (directory && (path.extname(directory) || !fs.existsSync(directory) || !fs.statSync(directory).isDirectory())) {
      return fail('BAD_PARAM', `目录不存在或不是目录：${directory}`, { ms: Date.now() - t0 })
    }
    const result = findTopologyFiles({
      ...(directory ? { directory } : {}),
      topologyDir: configuredDir,
      activePath: ctx.topology.fileSourcePath,
      // v1.8：maxDepth 显式收敛（原实现默认 4 层，指定目录扫描大型目录树仍可能很慢）
      ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : { maxDepth: 3 }),
      ...(args.maxResults ? { maxResults: args.maxResults } : {})
    })
    return ok(result, { ms: Date.now() - t0 })
  }
}

/**
 * 工程文件解析（F-5.2，来源一）：导入 eNSP .topo 工程或 .paper 实验包作为拓扑第一来源。
 * 白名单：仅 .topo / .paper 扩展、resolve 后不逃逸出任意目录、文件存在。
 * .paper 取包内 .topo 成员解析（实验说明与设备配置暂不消费）。
 */
export const importTopologyFile: ToolSpec<{ path: string }> = {
  name: 'import_topology_file',
  description:
    '导入并替换当前拓扑画布为指定的 eNSP 工程文件（.topo）或实验包（.paper）：设备（name/model/坐标/com_port）与接口链路。' +
    '.paper 为 eNSP 实验包，自动取其中的 .topo 成员解析。' +
    '会更新当前拓扑并隔离重置上一工程数据。' +
    '仅在用户明确指定路径或明确指示导入时调用，严禁未经用户许可擅自导入任何文件！',
  risk: 'write',
  scope: 'local',
  schema: Type.Object(
    { path: Type.String({ description: '.topo 或 .paper 文件的绝对路径' }) },
    { additionalProperties: false }
  ),
  summarize: (args, result) => {
    const d = result.data as { report?: { devices?: number; links?: number; warnings?: string[] } } | undefined
    return `导入 ${path.basename(args.path)}（${d?.report?.devices ?? 0} 设备 / ${d?.report?.links ?? 0} 链路${d?.report?.warnings?.length ? `，${d.report.warnings.length} 条警告` : ''}）`
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const filePath = args.path?.trim() ?? ''
    // —— 白名单校验（防目录穿越/伪造扩展）——
    const ext = path.extname(filePath).toLowerCase()
    if (ext !== '.topo' && ext !== '.paper') {
      return fail('BAD_PARAM', '只支持 .topo / .paper 文件', { ms: Date.now() - t0 })
    }
    const resolved = path.resolve(filePath)
    // v1.8：path.resolve 已把 `..` 归一化，旧检查恒为 false（徒增安心感）。
    // 唯一有效的防线是下方扩展名白名单 + 存在性检查
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return fail('BAD_PARAM', `文件不存在：${resolved}`, { ms: Date.now() - t0 })
    }
    // v2.13：工程文件是明文 XML / 小体积 gzip / 实验包，超大文件只可能是误选/攻击载荷；
    // 不加这道门就是整份 readFileSync + 可能的 gunzip，主进程会被直接撑爆
    if (fs.statSync(resolved).size > MAX_TOPO_FILE_BYTES) {
      return fail('BAD_PARAM', `工程文件超过 ${MAX_TOPO_FILE_BYTES / 1024 / 1024} MB 上限，请确认选对了 .topo / .paper 文件`, {
        ms: Date.now() - t0
      })
    }

    try {
      const { topology, report } =
        ext === '.paper' ? readPaperFile(resolved) : readTopoFile(resolved)
      if (report.devices === 0) {
        return fail('UNKNOWN', `未能从 ${ext} 中识别设备（${report.warnings[0] ?? '格式未知'}）`, { ms: Date.now() - t0 })
      }
      ctx.topology.setFile(topology, resolved)
      return ok({ topology, report, path: resolved }, { ms: Date.now() - t0 })
    } catch (e) {
      return fail('UNKNOWN', `解析 ${path.basename(resolved)} 失败：${e instanceof Error ? e.message : String(e)}`, { ms: Date.now() - t0 })
    }
  }
}

/**
 * 工程文件写回（F-5.7）：把当前合并拓扑（工程文件 / LLDP 实采 / 画布手补）保存为
 * eNSP .topo 工程文件，可选调用 eNSP 打开 —— 让 AI 生成/修改的拓扑落到 eNSP 可见。
 */
export const saveTopoFile: ToolSpec<{ path?: string; openInEnsp?: boolean }> = {
  name: 'save_topo_file',
  description:
    '把当前拓扑（工程文件/实采/手补的合并结果）保存为 eNSP 工程文件（.topo）：设备、端口分配、坐标与链路。' +
    'openInEnsp=true 时保存后调用本机 eNSP 打开该工程（画布一次性加载，不会热更新）。' +
    '适用于需要把修改后的拓扑落到 eNSP 中打开的场景。返回文件路径、设备/链路数与端口分配表。' +
    'path 必须位于导出目录（设置 → 通用 → 报告导出目录）内且目标文件不存在 —— 越界或同名一律拒绝，避免覆盖用户已有工程。',
  risk: 'write',
  scope: 'local',
  schema: Type.Object(
    {
      path: Type.Optional(
        Type.String({
          description:
            '输出 .topo 的路径，必须位于导出目录内且以 .topo 结尾；缺省自动生成到导出目录'
        })
      ),
      openInEnsp: Type.Optional(
        Type.Boolean({ description: '保存后调用 eNSP 打开该工程（默认 false）。仅本机已安装 eNSP 时有效' })
      )
    },
    { additionalProperties: false }
  ),
  summarize: (_args, result) => {
    const d = result.data as
      | { path?: string; devices?: number; links?: number; opened?: boolean }
      | undefined
    return `保存拓扑 → ${d?.path ? path.basename(d.path) : '?'}（${d?.devices ?? 0} 设备 / ${d?.links ?? 0} 链路${d?.opened ? '，已打开 eNSP' : ''}）`
  },
  handler: async (args, ctx) => {
    const t0 = Date.now()
    const topo = ctx.topology.snapshot()
    if (!topo.nodes.length) {
      return fail('UNKNOWN', '拓扑为空，无内容可保存（可先用 import_topology_file 或 refresh_topology 生成拓扑）', {
        ms: Date.now() - t0
      })
    }

    // —— 输出路径：必须落在导出目录内（D5，2026-09-23）——
    //
    // v1.8 删掉了「限制在 exportsDir 内」的检查，理由是 path.resolve 已归一化 `..`。
    // 但 path.resolve **不是边界校验**，它只把相对路径拼成绝对路径 ——
    // 于是 path 参数实际可以指向磁盘任意位置，而该工具 risk 是 write、handler 里
    // 也不请求闸门，落盘走 renameSync 且目标存在时静默覆盖：
    // 一条 `save_topo_file({path:'D:\\实验\\旧工程.topo'})` 就能无声覆盖用户攒的工程文件。
    let outPath = (args.path ?? '').trim()
    if (outPath) {
      if (path.extname(outPath).toLowerCase() !== '.topo') {
        return fail('BAD_PARAM', '输出路径必须以 .topo 结尾', { ms: Date.now() - t0 })
      }
      const resolved = path.resolve(outPath)
      try {
        assertInsideOrEqual(ctx.exportsDir, resolved)
      } catch {
        return fail(
          'BAD_PARAM',
          `输出路径必须位于导出目录内：${ctx.exportsDir}（收到 ${resolved}）`,
          { ms: Date.now() - t0 }
        )
      }
      if (fs.existsSync(resolved)) {
        return fail(
          'BAD_PARAM',
          `目标文件已存在，为避免覆盖请换一个文件名或先删除：${resolved}`,
          { ms: Date.now() - t0 }
        )
      }
      outPath = resolved
    } else {
      outPath = path.join(ctx.exportsDir, `topo-${Date.now()}.topo`)
    }

    try {
      const { report } = writeTopoFile(outPath, topo, { startPort: ctx.settings.scanStart })
      const data: { path: string; devices: number; links: number; ports: Record<string, number>; opened: boolean; warnings: string[] } = {
        path: outPath,
        devices: report.devices,
        links: report.links,
        ports: report.ports,
        opened: false,
        warnings: report.warnings
      }
      if (args.openInEnsp) {
        // v1.4：优先用设置里指定的 eNSP 路径，未指定时走自动探测（注册表关联 → 常见路径）
        const exeRes = resolveEnspExe(ctx.settings.ensp.exePath)
        if (!exeRes.ok) {
          data.warnings.push(exeRes.error)
        } else {
          const launch = launchTopologyFile(exeRes.exe, outPath)
          if (!launch.ok) data.warnings.push(`打开 eNSP 失败：${launch.error ?? '未知错误'}`)
          else data.opened = true
        }
      }
      return ok(data, { ms: Date.now() - t0 })
    } catch (e) {
      return fail('UNKNOWN', `保存 .topo 失败：${e instanceof Error ? e.message : String(e)}`, { ms: Date.now() - t0 })
    }
  }
}
