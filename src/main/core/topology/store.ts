import fs from 'node:fs'
import { emptyTopology, linkKey, mergeLayers, type Topology, type TopologyLink, type TopologyNode } from './model'
import { linkIdentity } from '@shared/topology-link'
import { deriveTopology, type TopologyProbe } from './fromNeighbors'
import { atomicWriteJsonSync } from '../fs/atomic'

/**
 * TopologyStore —— 主进程持有的拓扑状态（v0.3+ 三层降级）。
 *
 * 三个独立层，snapshot() 出口即合并结果：
 * - file       来源一：eNSP 工程文件解析（最权威）
 * - discovered 来源二：LLDP 实采推导
 * - manual     来源三：画布手动补画（坐标/名称覆盖）
 *
 * applyManual 按节点或链路标识合并变更，未涉及的条目与删除墓碑保留。
 *
 * 职责：持有三层 → 变化持久化（JSON 文件）→ 变化通知（Services 转发 topology:updated）。
 * 不依赖 Electron 与网络，便于测试。
 */

export interface TopologyStoreOptions {
  file: string
  onChange?: (t: Topology) => void
}

interface PersistedProject {
  sourcePath: string
  manual: { nodes: TopologyNode[]; links: TopologyLink[] }
  updatedAt: number
}

interface Persisted {
  version: 2 | 3 | 4
  activeFilePath?: string | null
  file?: Topology | null
  discovered?: Topology
  manual?: { nodes: TopologyNode[]; links: TopologyLink[] }
  projects?: Record<string, PersistedProject>
}

export class TopologyStore {
  private pendingRefresh: AbortController | null = null
  private fileLayer: Topology | null = null
  private discoveredLayer: Topology = emptyTopology()
  private manualLayer: { nodes: TopologyNode[]; links: TopologyLink[] } = { nodes: [], links: [] }
  /** 当前活动 file 层的来源 .topo 绝对路径（落盘持久化；find_topology_files 用它标 is_active） */
  private fileSourcePathValue: string | null = null
  /** 按工程文件绝对路径隔离保存的手动层（防止跨工程污染，切回原工程时保留布局微调） */
  private projects: Record<string, PersistedProject> = {}
  /** 最后一次**成功落盘**的状态；写失败时用它回滚内存（R21） */
  private committed: {
    file: Topology | null
    discovered: Topology
    manual: { nodes: TopologyNode[]; links: TopologyLink[] }
    fileSourcePath: string | null
    projects: Record<string, PersistedProject>
  } | null = null

  constructor(private readonly opts: TopologyStoreOptions) {
    this.load()
    // 装载完成即视为「已落盘基线」，后续任何一次写失败都回滚到这里
    this.committed = {
      file: this.fileLayer,
      discovered: this.discoveredLayer,
      manual: this.manualLayer,
      fileSourcePath: this.fileSourcePathValue,
      projects: this.projects
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.opts.file)) return
      const parsed = JSON.parse(fs.readFileSync(this.opts.file, 'utf8')) as Partial<Persisted>
      if (parsed.version === 4 || parsed.version === 3 || parsed.version === 2) {
        this.fileSourcePathValue = typeof parsed.activeFilePath === 'string' ? parsed.activeFilePath : null
        this.fileLayer = parsed.file ? sanitizeTopology(parsed.file) : null
        this.discoveredLayer = parsed.discovered ? sanitizeTopology(parsed.discovered) : emptyTopology()
        this.manualLayer = parsed.manual
          ? { nodes: sanitizeNodes(parsed.manual.nodes), links: sanitizeLinks(parsed.manual.links) }
          : { nodes: [], links: [] }
        if (parsed.projects && typeof parsed.projects === 'object') {
          this.projects = sanitizeProjects(parsed.projects)
        }

        this.pruneManual()
      } else {
        // 兼容 v0.3 旧格式 {nodes, links, updatedAt}（当时是合并结果，视为 discovered 层）
        const legacy = sanitizeTopology(parsed as Topology)
        this.discoveredLayer = legacy
      }
    } catch {
      this.fileLayer = null
      this.discoveredLayer = emptyTopology()
      this.manualLayer = { nodes: [], links: [] }
      this.fileSourcePathValue = null
      this.projects = {}
    }
  }

  /** 重启、重导入和切换工程用同一套规则，避免已删除的设备留下孤立连线。 */
  private pruneManual(): void {
    if (!this.fileLayer) return
    const nodes = [...this.fileLayer.nodes, ...this.discoveredLayer.nodes]
    const ids = new Set(nodes.map((n) => n.id))
    const aliases = new Map<string, string | null>()
    for (const n of nodes) {
      for (const key of [n.id, n.name, n.deviceId]) {
        if (!key) continue
        const lower = key.toLowerCase()
        aliases.set(lower, aliases.has(lower) && aliases.get(lower) !== n.id ? null : n.id)
      }
    }
    const remap = new Map<string, string>()
    const manual = new Map<string, TopologyNode>()
    for (const n of this.manualLayer.nodes) {
      const id = n.id.startsWith('m-node-') || ids.has(n.id) ? n.id
        : aliases.get(n.id.toLowerCase()) ?? aliases.get(n.name.toLowerCase())
      if (!id) continue
      remap.set(n.id, id)
      manual.set(id, id === n.id ? n : { ...n, id })
    }
    const endpoint = (id: string): string | undefined =>
      remap.get(id) ?? (ids.has(id) ? id : aliases.get(id.toLowerCase()) ?? undefined)
    const links: TopologyLink[] = []
    for (const link of this.manualLayer.links) {
      const from = endpoint(link.from)
      const to = endpoint(link.to)
      if (from && to && from !== to) links.push({ ...link, from, to })
    }
    this.manualLayer = { nodes: [...manual.values()], links }
  }

  private persist(): void {
    // T2.5：统一原子写。T2.6：失败不再被吞 —— 拓扑写操作（拖动落位/编辑/导入）
    // 若没写进磁盘却对界面报成功，用户会以为图纸已保存，下次打开发现全没了。
    // T2.7：写失败要把内存三层回滚到「上次成功落盘」的状态，
    // 否则界面显示的图纸与磁盘上的永远不一致（下一次读到的是旧图，看起来像"随机丢失"）。
    const baseline = this.committed
    const data: Persisted = {
      version: 4,
      activeFilePath: this.fileSourcePathValue,
      file: this.fileLayer,
      discovered: this.discoveredLayer,
      manual: this.manualLayer,
      projects: this.projects
    }
    try {
      atomicWriteJsonSync(this.opts.file, data)
    } catch (e) {
      if (baseline) {
        this.fileLayer = baseline.file
        this.discoveredLayer = baseline.discovered
        this.manualLayer = baseline.manual
        this.fileSourcePathValue = baseline.fileSourcePath
        this.projects = baseline.projects
      }
      throw e
    }
    this.committed = {
      file: this.fileLayer,
      discovered: this.discoveredLayer,
      manual: this.manualLayer,
      fileSourcePath: this.fileSourcePathValue,
      projects: this.projects
    }
  }

  private publish(): Topology {
    const snapshot = this.snapshot()
    this.opts.onChange?.(snapshot)
    return snapshot
  }

  /** 当前三层合并结果（深拷贝，调用方自由修改不影响内部状态） */
  snapshot(): Topology {
    return structuredClone(mergeLayers(this.fileLayer, this.discoveredLayer, this.manualLayer)) as Topology
  }

  /** 整体替换 discovered 层（实采推导）；file/manual 层保留 */
  set(t: Topology): Topology {
    this.discoveredLayer = { ...t, updatedAt: Date.now() }
    this.persist()
    this.pendingRefresh?.abort()
    return this.publish()
  }

  /** 界面与代理共享一次刷新顺序。切换文件、清空或新刷新会让在途结果失效。 */
  async refresh(probes: readonly TopologyProbe[], caller?: AbortSignal): Promise<Topology> {
    caller?.throwIfAborted()
    this.pendingRefresh?.abort()
    const request = new AbortController()
    this.pendingRefresh = request
    const signal = caller ? AbortSignal.any([caller, request.signal]) : request.signal
    try {
      if (!probes.length) throw new Error('没有已连接设备，已保留原拓扑')
      const next = await deriveTopology(probes, { signal, requireComplete: true })
      signal.throwIfAborted()
      this.pendingRefresh = null
      return this.set(next)
    } catch (error) {
      if (request.signal.aborted) throw new Error('拓扑已切换或已有更新的刷新请求，已忽略旧结果')
      throw error
    } finally {
      if (this.pendingRefresh === request) this.pendingRefresh = null
    }
  }

  /**
   * 设置 file 层（工程文件解析结果，最权威）。
   * 若指定了 sourcePath：
   * - 切换新文件时暂存旧工程手动层，重置新工程手动层（或加载其既有缓存），
   *   防止旧工程节点泄漏到新工程画布上（单一文件持久化保存与导入更新）；
   * - 同文件更新时仅剔除新文件中已不存在的废弃手动节点。
   */
  setFile(t: Topology, sourcePath?: string | null): Topology {
    const nextPath = sourcePath !== undefined ? sourcePath : this.fileSourcePathValue
    const switchingProject = !!(nextPath && this.fileSourcePathValue && nextPath !== this.fileSourcePathValue)
    const isNewFile = !!(nextPath && (!this.fileSourcePathValue || switchingProject))

    if (this.fileSourcePathValue) {
      // 写时复制项目表，日常拖动节点无需深拷贝所有历史工程。
      this.projects = { ...this.projects }
      this.projects[this.fileSourcePathValue] = {
        sourcePath: this.fileSourcePathValue,
        manual: structuredClone(this.manualLayer),
        updatedAt: Date.now()
      }
    }

    this.fileSourcePathValue = nextPath
    this.fileLayer = { ...t, updatedAt: Date.now() }

    if (isNewFile) {
      const cached = nextPath ? this.projects[nextPath] : undefined
      this.manualLayer = cached?.manual ?? { nodes: [], links: [] }
      this.discoveredLayer = emptyTopology()
    }
    this.pruneManual()

    this.persist()
    this.pendingRefresh?.abort()
    return this.publish()
  }

  /** 记录 file 层来源 .topo 路径并持久化 */
  setFileSource(path: string | null): void {
    if (this.fileSourcePathValue === path) return
    this.fileSourcePathValue = path
    this.persist()
    this.pendingRefresh?.abort()
  }

  get fileSourcePath(): string | null {
    return this.fileSourcePathValue
  }

  /**
   * 手动补画：按 id/端点对与 manual 层**合并**（v0.6.1 修复「断开后无法重连」）。
   *
   * - 传入条目以 id（链路按端点对）为准替换同 id 的既有手动条目；未传入的既有
   *   条目**保留**——不再整体替换，避免连续快速保存（多次拖线/拖动）互相覆盖丢失
   * - 传入的**非删除**条目自动「复活」同 id/端点对的删除墓碑：用户重连/重排即恢复
   * - 删除仍只由 remove() 打墓碑；applyManual 不接受 deleted 条目（直接忽略）
   */
  applyManual(manual: { nodes: TopologyNode[]; links: TopologyLink[] }): Topology {
    const liveNodeIds = new Set(manual.nodes.filter((n) => !n.deleted).map((n) => n.id))
    /**
     * 手动层的链路身份分两级（见 @shared/topology-link）：
     * - 带 lineKey 的条目 → 按「设备对 + 线标识」复活同一条线的墓碑；
     * - 不带 lineKey 的历史条目 → 按设备对复活（旧语义）。
     * 混用同一把 key 会让「删掉第 2 条线」误复活第 1 条，或让并联的另一条被同 id 顶掉。
     */
    const liveLineKeys = new Set(manual.links.filter((l) => !l.deleted && l.lineKey).map(linkIdentity))
    const livePairs = new Set(
      manual.links.filter((l) => !l.deleted && !l.lineKey).map((l) => linkKey(l.from, l.to))
    )

    const nodes = new Map<string, TopologyNode>()
    for (const n of this.manualLayer.nodes) {
      // 同 id 已有复活条目（本次传入）→ 顶掉旧墓碑
      if (n.deleted && liveNodeIds.has(n.id)) continue
      if (!nodes.has(n.id)) nodes.set(n.id, n)
    }
    for (const n of manual.nodes) {
      if (n.deleted) continue
      nodes.set(n.id, n)
    }

    const links = new Map<string, TopologyLink>()
    const keyOf = (l: TopologyLink): string => (l.lineKey ? linkIdentity(l) : linkKey(l.from, l.to))
    for (const l of this.manualLayer.links) {
      const k = keyOf(l)
      const revived = l.lineKey ? liveLineKeys.has(k) : livePairs.has(k)
      if (l.deleted && revived) continue
      if (!links.has(k)) links.set(k, l)
    }
    for (const l of manual.links) {
      if (l.deleted) continue
      links.set(keyOf(l), l)
    }

    this.manualLayer = { nodes: [...nodes.values()], links: [...links.values()] }
    this.persist()
    return this.publish()
  }

  /**
   * 删除（v0.6 F-5.6）：节点 → 打墓碑并连带墓碑其全部链路；
   * 单条链路 → 只打链路墓碑。所有墓碑并入 manual 层，跨层（file/discovered）生效。
   *
   * `linkKeys` 同时接受两种粒度（见 @shared/topology-link）：
   * - **线标识** `设备对|线标识` → 只删这一条（画布上右键删除单条连线走这里）；
   * - **设备对** `A|B` → 删该设备对的**全部**线（断开设备、旧版渲染层调用走这里）。
   */
  remove(target: { nodeIds?: string[]; linkKeys?: string[] }): Topology {
    const nodeIds = new Set(target.nodeIds ?? [])
    const linkKeys = new Set(target.linkKeys ?? [])
    if (nodeIds.size === 0 && linkKeys.size === 0) return this.snapshot()

    /** 该链路是否命中删除目标（两种粒度都认） */
    const isTarget = (l: TopologyLink): boolean =>
      linkKeys.has(linkKey(l.from, l.to)) ||
      (l.lineKey !== undefined && linkKeys.has(linkIdentity(l)))

    // 删除节点时连带其全部链路（按设备对粒度，整对断开）
    const merged = this.snapshot()
    for (const l of merged.links) {
      if (nodeIds.has(l.from) || nodeIds.has(l.to)) linkKeys.add(linkKey(l.from, l.to))
    }

    const tombNodes: TopologyNode[] = []
    const tombLinks: TopologyLink[] = []
    const tombstonedNodes = new Set<string>()
    /** 墓碑去重按「条」：并联的两条线必须各留一枚墓碑，否则另一条会复活 */
    const tombstonedLines = new Set<string>()
    const tombKeyOf = (l: TopologyLink): string => (l.lineKey ? linkIdentity(l) : linkKey(l.from, l.to))

    const tombstoneNode = (n: TopologyNode): void => {
      if (tombstonedNodes.has(n.id)) return
      tombstonedNodes.add(n.id)
      tombNodes.push({ id: n.id, name: n.name, role: n.role, deleted: true, source: 'manual' })
    }
    const tombstoneLink = (l: TopologyLink): void => {
      const key = tombKeyOf(l)
      if (tombstonedLines.has(key)) return
      tombstonedLines.add(key)
      tombLinks.push({ ...l, deleted: true, source: 'manual' })
    }

    // 已在 manual 层的条目直接从层里移除（墓碑统一新增），避免同 id 双写
    const keepNodes: TopologyNode[] = []
    for (const n of this.manualLayer.nodes) {
      if (nodeIds.has(n.id) && !n.deleted) tombstoneNode(n)
      else keepNodes.push(n)
    }
    const keepLinks: TopologyLink[] = []
    const seenKeys = new Set<string>()
    for (const l of this.manualLayer.links) {
      const key = tombKeyOf(l)
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      // 手动层条目用「条」粒度判定：同设备对的另一条线不该被连坐删除
      if (isTarget(l) && !l.deleted) tombstoneLink(l)
      else keepLinks.push(l)
    }
    // 合并结果里非 manual 来源的节点/链路（file/discovered）也需要墓碑
    for (const n of merged.nodes) {
      if (nodeIds.has(n.id) && !n.deleted) tombstoneNode(n)
    }
    for (const l of merged.links) {
      if (isTarget(l) && !l.deleted) tombstoneLink(l)
    }

    this.manualLayer = { nodes: [...keepNodes, ...tombNodes], links: [...keepLinks, ...tombLinks] }
    this.persist()
    return this.publish()
  }

  clear(): Topology {
    if (this.fileSourcePathValue) {
      this.projects = { ...this.projects }
      delete this.projects[this.fileSourcePathValue]
    }
    this.fileLayer = null
    this.fileSourcePathValue = null
    this.discoveredLayer = emptyTopology()
    this.manualLayer = { nodes: [], links: [] }
    this.persist()
    this.pendingRefresh?.abort()
    return this.publish()
  }
}

function sanitizeProjects(raw: Record<string, unknown>): Record<string, PersistedProject> {
  const out: Record<string, PersistedProject> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue
    const p = v as Partial<PersistedProject>
    out[k] = {
      sourcePath: typeof p.sourcePath === 'string' ? p.sourcePath : k,
      manual: p.manual
        ? { nodes: sanitizeNodes(p.manual.nodes), links: sanitizeLinks(p.manual.links) }
        : { nodes: [], links: [] },
      updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now()
    }
  }
  return out
}

function sanitizeTopology(t: Partial<Topology>): Topology {
  return {
    nodes: sanitizeNodes(t.nodes),
    links: sanitizeLinks(t.links),
    updatedAt: t.updatedAt ?? Date.now()
  }
}

function sanitizeNodes(list: unknown): TopologyNode[] {
  if (!Array.isArray(list)) return []
  return list.filter((n): n is TopologyNode => !!n && typeof n === 'object' && typeof (n as TopologyNode).id === 'string')
}

function sanitizeLinks(list: unknown): TopologyLink[] {
  if (!Array.isArray(list)) return []
  return list.filter(
    (l): l is TopologyLink =>
      !!l && typeof l === 'object' && typeof (l as TopologyLink).from === 'string' && typeof (l as TopologyLink).to === 'string'
  )
}
