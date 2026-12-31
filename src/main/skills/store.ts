import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import path from 'node:path'
import type { Skill, SkillSummary } from '@shared/types'
import { type SkillContent } from './prompt'
import {
  buildSkillMarkdown,
  deriveSkillMeta,
  fileNameToSkillName,
  isValidSkillId,
  parseSkillContent,
  skillIdBase,
  stripFrontmatter,
  uniqueSkillId
} from './parse'
import { BUILTIN_SKILLS } from './builtin'
import { atomicWriteFileSync, atomicWriteJsonSync } from '../core/fs/atomic'
import { structuredCloneSafe } from '@shared/clone'

/**
 * SkillStore —— 主进程技能状态的唯一真相。
 *
 * 存储布局（userData/skills/）：
 * - <id>.skill.md     每个技能一个 Markdown 文件（正文含 frontmatter 原文，可编辑）
 * - meta.json         元信息：seeded（是否已预置过内置技能）、enabled（启用的 id）、
 *                     builtin（内置技能台账：曾预置过的 id，删除后仍保留以防复活）、
 *                     createdAt 时间戳
 *
 * 内置技能按 id 增量预置（见 seedBuiltins）：新版本新增的内置技能会在老安装上补上，
 * 用户改过的正文不被覆盖，用户删过的内置技能也不会复活。
 *
 * 与 TopologyStore 相同的纪律：不依赖 Electron，便于 harness 单测；
 * 每次变更 persist + publish（onChange → EVENT.skillsUpdated）。
 */

export interface SkillStoreOptions {
  dir: string
  onChange?: (summaries: SkillSummary[]) => void
}

interface Meta {
  version: 1
  seeded: boolean
  enabled: string[]
  /** 内置技能台账：曾由 seedBuiltins 预置过的 id（用户删除后仍保留，防止下次启动复活） */
  builtin: string[]
  createdAt: Record<string, number>
}

const EMPTY_META: Meta = { version: 1, seeded: false, enabled: [], builtin: [], createdAt: {} }

export interface ImportSkillResult {
  created: SkillSummary[]
  /** 未导入原因：重复 id / 非 .md / readme */
  skipped: string[]
}

export interface SaveSkillInput {
  /** 为空表示新建（主进程生成 id）；否则必须是合法 id */
  id?: string
  name?: string
  description?: string
  content: string
  /** F12：绑定目录；缺省（undefined）表示「不改动现有绑定」，空数组表示设为全局技能 */
  scope?: string[]
}

export class SkillStore {
  private meta: Meta = structuredCloneSafe(EMPTY_META)
  /** 加载/写入期发现的问题（供上层提示与测试断言） */
  private loadWarnings: string[] = []
  /**
   * 列表缓存（T4.7）。
   *
   * `list()` 过去对每个技能做 3 次同步 IO（exists / readFile / stat），
   * 而它在每次写操作后（publish）与每次 IPC 列举时都会被调用 ——
   * 20 个技能就是 60 次同步读盘。技能是低频写入的数据，进程内缓存足够，
   * 写路径统一在 publish()/writeSkill() 里失效。
   */
  private listCache: SkillSummary[] | null = null

  constructor(private readonly opts: SkillStoreOptions) {
    this.loadMeta()
    this.seedBuiltins()
  }

  get warnings(): readonly string[] {
    return this.loadWarnings
  }

  // ———————————————— 内部持久化 ————————————————

  private metaFile(): string {
    return path.join(this.opts.dir, 'meta.json')
  }

  private skillFile(id: string): string {
    return path.join(this.opts.dir, `${id}.skill.md`)
  }

  private loadMeta(): void {
    try {
      if (!fs.existsSync(this.metaFile())) return
      const parsed = JSON.parse(fs.readFileSync(this.metaFile(), 'utf8')) as Partial<Meta>
      this.meta = {
        version: 1,
        seeded: !!parsed.seeded,
        enabled: cleanIds(parsed.enabled),
        builtin: cleanIds(parsed.builtin),
        createdAt: parsed.createdAt && typeof parsed.createdAt === 'object'
          ? { ...(parsed.createdAt as Record<string, number>) }
          : {}
      }
    } catch {
      this.meta = structuredCloneSafe(EMPTY_META)
    }
  }

  /**
   * 落盘元信息。
   *
   * T2.6：不再吞异常。旧实现 `catch { /* 不阻塞 *\/ }` 的后果是「点了启用/删了技能，
   * 界面立即变了、磁盘没变」，重启后全部回弹，用户只会以为软件坏了。
   * 构造期（seedBuiltins）单独兜住，见那里的注释。
   */
  private persistMeta(): void {
    atomicWriteJsonSync(this.metaFile(), this.meta)
  }

  /**
   * 元信息「改内存 + 写盘」的事务封装：写失败回滚内存。
   * R21：不回滚的话，界面与磁盘的不一致会一直挂着，直到下次重启才暴露。
   */
  private commitMeta<T>(mutate: (undo: Map<string, string | null>) => T): T {
    const before = structuredCloneSafe(this.meta)
    // 每个成功修改的文件登记旧正文。null 表示本次新建，失败时只移除本次创建的文件。
    const undo = new Map<string, string | null>()
    try {
      const result = mutate(undo)
      this.persistMeta()
      return result
    } catch (e) {
      this.meta = before
      this.invalidateListCache()
      const failed: string[] = []
      for (const [id, content] of undo) {
        try {
          if (content === null) fs.rmSync(this.skillFile(id), { force: true })
          else this.writeSkill(id, content)
        } catch {
          failed.push(id)
        }
      }
      if (failed.length) throw new Error(`技能保存失败，以下文件未能恢复：${failed.join('、')}`, { cause: e })
      throw e
    }
  }

  private publish(): void {
    // 写路径的收敛点：先失效缓存，再对外广播最新列表（T4.7）
    this.invalidateListCache()
    this.opts.onChange?.(this.list())
  }

  /**
   * 预置内置技能 —— 按 id **增量预置**，不是「一次性」。
   *
   * 每次启动都比对内置清单，把**从未预置过**的补上，这样后续版本新增的内置技能
   * 在已有安装上也会出现（旧的 `if (meta.seeded) return` 会让新技能永远不落地）。
   * 两条不覆盖规则：
   * - 磁盘上已有同 id 文件 → 跳过（用户可能改过正文，不覆盖）；
   * - `meta.builtin` 台账里有该 id → 跳过（用户手动删过的内置技能不被复活）。
   * 因此 `builtin` 的语义是「曾经预置过的内置技能台账」，`remove()` 不再从中摘除。
   */
  private seedBuiltins(): void {
    const existing = new Set(this.listIds())
    const seeded: string[] = []
    const createdAt: Record<string, number> = { ...this.meta.createdAt }
    const now = Date.now()
    for (const def of BUILTIN_SKILLS) {
      if (existing.has(def.id) || this.meta.builtin.includes(def.id)) continue
      this.writeSkill(def.id, def.content)
      seeded.push(def.id)
      if (!(def.id in createdAt)) createdAt[def.id] = now
    }
    // 无新增且此前已预置过 → 不动内存、不写盘（启动路径零磁盘写入）
    if (seeded.length === 0 && this.meta.seeded) return
    this.meta.builtin = [...new Set([...this.meta.builtin, ...seeded])]
    this.meta.createdAt = createdAt
    this.meta.seeded = true
    // 构造期不因落盘失败让整个应用起不来：降级为「本次会话内有效」并留下告警
    try {
      this.persistMeta()
    } catch (e) {
      const msg = `内置技能元信息写入失败：${e instanceof Error ? e.message : String(e)}`
      this.loadWarnings.push(msg)
      console.warn(`[skills] ${msg}`)
    }
  }

  // ———————————————— 读取 ————————————————

  private listIds(): string[] {
    try {
      if (!fs.existsSync(this.opts.dir)) return []
      return fs
        .readdirSync(this.opts.dir)
        .filter((f) => f.endsWith('.skill.md'))
        .map((f) => f.slice(0, -'.skill.md'.length))
        .filter(isValidSkillId)
        .sort()
    } catch {
      return []
    }
  }

  private readSkill(id: string): Skill | null {
    const file = this.skillFile(id)
    try {
      if (!fs.existsSync(file)) return null
      const raw = fs.readFileSync(file, 'utf8')
      const meta = deriveSkillMeta(raw, fileNameToSkillName(id))
      const stat = fs.statSync(file)
      return {
        id,
        name: meta.name,
        description: meta.description,
        content: raw,
        enabled: this.meta.enabled.includes(id),
        builtin: this.meta.builtin.includes(id),
        scope: meta.scope,
        createdAt: this.meta.createdAt[id] ?? stat.birthtimeMs ?? Date.now(),
        updatedAt: stat.mtimeMs
      }
    } catch {
      return null
    }
  }

  list(): SkillSummary[] {
    if (this.listCache) return this.listCache.map((s) => ({ ...s, scope: [...s.scope] }))
    const computed = this.listIds()
      .map((id) => this.readSkill(id))
      .filter((s): s is Skill => !!s)
      .sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
        return b.updatedAt - a.updatedAt
      })
      .map(toSummary)
    this.listCache = computed
    return computed.map((s) => ({ ...s, scope: [...s.scope] }))
  }

  /** 让列表缓存失效（任何落盘变更后都要调） */
  private invalidateListCache(): void {
    this.listCache = null
  }

  get(id: string): Skill | null {
    return isValidSkillId(id) ? this.readSkill(id) : null
  }

  /** 已启用技能的注入内容（system prompt 用）；带 scope 供注入层按上下文过滤（F12） */
  enabledContents(): SkillContent[] {
    return [...new Set(this.meta.enabled)]
      .map((id) => this.readSkill(id))
      .filter((s): s is Skill => !!s)
      .map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        content: s.content,
        scope: s.scope
      }))
  }

  // ———————————————— 写操作 ————————————————

  private writeSkill(id: string, content: string): void {
    // T2.5：统一原子写（技能正文是纯文本，用文本版）
    atomicWriteFileSync(this.skillFile(id), content)
    // 文件变了，进程内列表缓存必然过期（seedBuiltins 走的就是这条路径）
    this.invalidateListCache()
  }

  /** 新建或更新技能。id 为空 → 由 name 生成唯一 id。
   * input.content 是编辑器正文（不含 frontmatter）；保存时统一组装成
   * 「frontmatter(name/description) + 正文」，保证名称/描述与文件一致。 */
  save(input: SaveSkillInput): Skill {
    const body = stripFrontmatter(input.content ?? '')
    if (!body.trim()) throw new Error('技能内容不能为空')

    if (input.id && !isValidSkillId(input.id)) throw new Error('非法技能 ID')
    const existing = input.id ? this.readSkill(input.id) : null
    const name = (input.name ?? '').trim() || (existing?.name ?? '未命名技能')
    const description = (input.description ?? existing?.description ?? '').trim()
    // F12：scope 未传 = 不改动现有绑定（否则在编辑器里改个描述就会把绑定抹掉）
    const scope = input.scope === undefined ? (existing?.scope ?? []) : cleanScope(input.scope)

    let id = input.id ?? ''
    if (!id || !isValidSkillId(id)) {
      id = uniqueSkillId(skillIdBase(name, 'skill'), new Set(this.listIds()))
    } else {
      // 显式 id 但文件不存在 → 视为新建；已存在 → 更新（内容仍以传入为准）
      if (!existing) {
        const ids = new Set(this.listIds())
        if (ids.has(id)) throw new Error(`技能 ID 已存在：${id}`)
      }
    }

    this.commitMeta((undo) => {
      this.writeSkill(id, buildSkillMarkdown(name, description, body, scope, existing?.content))
      undo.set(id, existing?.content ?? null)
      if (!(id in this.meta.createdAt)) this.meta.createdAt[id] = Date.now()
      if (existing?.builtin && !this.meta.builtin.includes(id)) this.meta.builtin.push(id)
    })
    this.publish()
    const saved = this.readSkill(id)
    if (!saved) throw new Error('技能保存后读取失败')
    return saved
  }

  remove(id: string): boolean {
    const previous = this.get(id)
    if (!previous) return false
    this.commitMeta((undo) => {
      fs.rmSync(this.skillFile(id))
      undo.set(id, previous.content)
      this.meta.enabled = this.meta.enabled.filter((x) => x !== id)
      // 刻意不摘 builtin 台账：它记录「曾预置过」，增量预置靠它做到「删了不复活」
      delete this.meta.createdAt[id]
    })
    this.publish()
    return true
  }

  /** 整体替换启用集合（渲染层勾选后整表提交，原子持久化） */
  setEnabled(ids: string[]): SkillSummary[] {
    const valid = new Set(this.listIds())
    this.commitMeta(() => {
      this.meta.enabled = [...new Set(cleanIds(ids).filter((id) => valid.has(id)))]
    })
    this.publish()
    return this.list()
  }

  /** 单次勾选在主进程合并到最新集合，避免连续操作拿同一份旧列表互相覆盖。 */
  setOneEnabled(id: string, enabled: boolean): SkillSummary[] {
    if (!this.get(id)) throw new Error('技能不存在，无法更新启用状态')
    const next = new Set(this.meta.enabled)
    if (enabled) next.add(id)
    else next.delete(id)
    return this.setEnabled([...next])
  }

  /** 文件和文件夹共用导入逻辑。先按内容去重，避免重名技能删除中间编号后再次导入。 */
  importFromPaths(filePaths: string[]): ImportSkillResult {
    const existing = new Set(this.listIds())
    const created: SkillSummary[] = []
    const skipped: string[] = []
    const files: string[] = []
    for (const p of filePaths) {
      try {
        if (fs.statSync(p).isDirectory()) files.push(...walkMarkdown(p))
        else files.push(p)
      } catch {
        skipped.push(path.basename(p) + '（路径不可读）')
      }
    }
    const contents = new Map<string, string>()
    for (const id of existing) {
      const skill = this.readSkill(id)
      if (skill) contents.set(contentKey(skill.content), id)
    }
    this.commitMeta(undo => {
      for (const file of files) {
        const base = path.basename(file)
        if (!/\.md$/i.test(base) || /^readme\.md$/i.test(base)) {
          skipped.push(base + '（非技能文档）')
          continue
        }
        let raw: string
        try {
          const stat = fs.statSync(file)
          if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
            skipped.push(base + '（不是普通文件或超过 2 MiB）')
            continue
          }
          const bytes = fs.readFileSync(file)
          if (!isUtf8(bytes) || bytes.includes(0)) {
            skipped.push(base + '（需要 UTF-8 文本）')
            continue
          }
          raw = bytes.toString('utf8')
        } catch {
          skipped.push(base + '（读取失败）')
          continue
        }
        const fallback = fileNameToSkillName(base)
        const meta = deriveSkillMeta(raw, fallback)
        if (!meta.body) {
          skipped.push(base + '（技能正文为空）')
          continue
        }
        const content = parseSkillContent(raw).name
          ? raw
          : buildSkillMarkdown(meta.name, meta.description, meta.body, meta.scope, raw)
        const key = contentKey(content)
        const identical = contents.get(key)
        if (identical) {
          skipped.push(`${base}（已存在：${identical}）`)
          continue
        }
        const id = uniqueSkillId(skillIdBase(meta.name, fallback), existing)
        this.writeSkill(id, content)
        undo.set(id, null)
        existing.add(id)
        contents.set(key, id)
        this.meta.createdAt[id] = Date.now()
        const skill = this.readSkill(id)
        if (!skill) throw new Error(`技能导入后读取失败：${base}`)
        created.push(toSummary(skill))
      }
    })
    if (created.length) this.publish()
    return { created, skipped }
  }
}

function contentKey(content: string): string {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
  return createHash('sha256').update(text).digest('hex')
}

// ———————————————— helpers ————————————————

function toSummary(s: Skill): SkillSummary {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    enabled: s.enabled,
    builtin: s.builtin,
    scope: s.scope,
    updatedAt: s.updatedAt
  }
}

/** F12：绑定目录清洗（去空、去重、只留字符串）。空数组 = 全局技能 */
function cleanScope(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))]
}

function cleanIds(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list.filter((v): v is string => typeof v === 'string' && isValidSkillId(v))
}

/** 递归收集目录下所有 .md 文件（按名称排序，结果确定） */
export function walkMarkdown(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    try {
      const entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      // 标准技能包只有一个入口。references 中的说明文档不能被另行注册成技能。
      const main = entries.find(e => e.isFile() && /^skill\.md$/i.test(e.name))
      if (main) {
        out.push(path.join(d, main.name))
        return
      }
      for (const entry of entries) {
        const p = path.join(d, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(p)
      }
    } catch {
      /* 子目录不可读则跳过 */
    }
  }
  walk(dir)
  return out
}
