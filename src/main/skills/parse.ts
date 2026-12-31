/**
 * 技能 Markdown 解析（纯函数，可测）。
 *
 * 参考 Claude Code / Trae skills 与 ensp-skills 仓库的约定：
 * - 技能文件可以是 `*.skill.md` 或任意 `.md`（如 SKILL.md）
 * - 支持前导 `---` frontmatter：`name` / `description` 两个键（宽松解析，值可带引号）
 * - 无 frontmatter 时退化为「文件名作名称 + 首个标题/首行作描述」
 */

import { safeFileName } from '@shared/naming'

export interface ParsedSkillMeta {
  name: string
  description: string
  /** F12：绑定目录（frontmatter 的 `scope` 键，`;` 分隔；空 = 全局技能） */
  scope: string[]
  /** 剥离 frontmatter 后的正文（用于描述兜底） */
  body: string
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/

function scalar(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    // 老文件的 Windows 目录可能含未转义的反斜杠（如 D:\network）。
    if (!/^"[a-z]:\\(?!\\)/i.test(value)) {
      try { return JSON.parse(value) as string } catch { /* 兼容手写的引号 */ }
    }
    return value.slice(1, -1).replace(/\\"/g, '"')
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'")
  return value
}

/**
 * 解析 `scope` 的值：以 `;` 分隔（也接受换行/中文分号，容错用户手写）。
 * 去空去重，保持书写顺序。
 */
export function parseScopeValue(raw: string): string[] {
  const parts = (raw ?? '')
    .split(/[;\n；]/)
    .map((s) => s.trim())
    .filter(Boolean)
  return [...new Set(parts)]
}

/** 序列化 `scope`：`;` 分隔；空数组返回空串（调用方据此不写该键） */
export function formatScopeValue(scope: readonly string[] | undefined): string {
  const list = (scope ?? []).map((s) => s.trim()).filter(Boolean)
  return [...new Set(list)].join(';')
}

/** 宽松解析 frontmatter 键值：`name: xxx` 或 `description: "xxx"`，其余键忽略 */
export function parseSkillContent(raw: string): ParsedSkillMeta {
  const m = FRONTMATTER_RE.exec(raw.replace(/^\uFEFF/, ''))
  if (!m) return { name: '', description: '', scope: [], body: raw.trim() }

  let name = ''
  let description = ''
  let scope: string[] = []
  const lines = m[1]!.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    // 只读顶层字段。metadata 等嵌套对象的 name、scope 不属于技能本身。
    const kv = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(lines[i]!)
    if (!kv) continue
    const key = kv[1]!.toLowerCase()
    const rawValue = kv[2]!.trim()
    const isScope = key === 'scope' || key === 'paths'
    if (/^[>|][+-]?$/.test(rawValue) || (isScope && !rawValue)) {
      const block: string[] = []
      while (i + 1 < lines.length && /^(?:\s|$)/.test(lines[i + 1]!)) block.push(lines[++i]!.trim())
      if (isScope) scope = parseScopeValue(block.map(s => scalar(s.replace(/^-\s+/, ''))).join(';'))
      else if (key === 'description' || key === 'desc') {
        description = block.join(rawValue.startsWith('>') ? ' ' : '\n').trim()
      }
      continue
    }
    const val = scalar(rawValue)
    if (!val) continue
    if (key === 'name') name = val
    else if (key === 'description' || key === 'desc') description = val
    else if (isScope) scope = parseScopeValue(val)
  }
  return { name, description, scope, body: (m[2] ?? '').trim() }
}

/** 从 Markdown 正文里提取首个标题行（# / ## 级别）作为候选描述 */
export function firstHeading(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const h = /^\s*#{1,2}\s+(.+?)\s*$/.exec(line)
    if (h) return h[1]!.trim()
  }
  return ''
}

/** 从正文首段非空行提取描述（截断到 maxLen） */
export function firstLine(body: string, maxLen = 120): string {
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    return t.length > maxLen ? `${t.slice(0, maxLen)}…` : t
  }
  return ''
}

/** 生成技能元信息：frontmatter 优先，缺省回退文件名 / 标题 / 首行 */
export function deriveSkillMeta(raw: string, fallbackName: string): ParsedSkillMeta {
  const parsed = parseSkillContent(raw)
  const name = parsed.name || fallbackName || '未命名技能'
  const description =
    parsed.description || firstHeading(parsed.body) || firstLine(parsed.body, 120) || ''
  return { name, description, scope: parsed.scope, body: parsed.body }
}

/** 从文件名（如 ensp-config.skill.md / SKILL.md）整理出可读名称 */
export function fileNameToSkillName(fileName: string): string {
  const base = fileName.replace(/\.skill\.md$/i, '').replace(/\.md$/i, '')
  if (!base) return 'SKILL'
  return base.replace(/[-_]+/g, ' ')
}

/** 生成安全的文件名 slug（技能 id）。
 * 只保留小写字母/数字/连字符；纯中文或空串回退 fallback。
 */
export function slugify(name: string, fallback = 'skill'): string {
  const s = slugifyRaw(name)
  return /^[a-z0-9]/.test(s) ? s : fallback
}

/** slugify 的「不兜底」版本：中文/符号名会得到空串，调用方自己决定怎么退 */
export function slugifyRaw(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export function isValidSkillId(id: string): boolean {
  return typeof id === 'string' && ID_RE.test(id) && safeFileName(id, { maxLen: 64 }) === id
}

/**
 * 由名称生成稳定的技能 id 基名。
 *
 * R46：这里必须用**不兜底**的 slug。旧实现调 `slugify(name)`，而 slugify 在
 * slug 为空时会自己返回字面量 `'skill'`（长度 5 ≥ 3），于是第二个参数
 * （文件名基名）永远走不到 —— 一批中文名技能全部挤在 `skill` 上，
 * 导入结果只剩第一个，其余被当成「已存在同名技能」静默丢掉。
 */
export function skillIdBase(name: string, fallback: string): string {
  const s = slugifyRaw(name)
  if (s.length >= 3) return s
  const f = slugifyRaw(fallback)
  if (f.length >= 3) return f
  // 两边都太短（纯中文名 + 纯中文文件名）：给一个合法基名，
  // 具体落成什么 id 由 uniqueSkillId 在同批次内去重决定，绝不返回空串。
  if (s) return s
  if (f) return f
  return 'skill'
}

/** 在已有 id 集合里去重（追加 -2/-3… 后缀） */
export function uniqueSkillId(base: string, existing: ReadonlySet<string>): string {
  // 后缀也计入 64 字符上限，否则写入成功的文件会被 listIds 过滤。
  const short = (slugifyRaw(base) || 'skill').slice(0, 64).replace(/-+$/, '')
  const stem = isValidSkillId(short) ? short : 'skill-' + short
  if (!existing.has(stem)) return stem
  for (let i = 2; ; i++) {
    const suffix = '-' + i
    const next = stem.slice(0, 64 - suffix.length).replace(/-+$/, '') + suffix
    if (!existing.has(next)) return next
  }
}

/** 剥离前导 frontmatter，返回正文（无 frontmatter 时原样返回） */
export function stripFrontmatter(raw: string): string {
  const m = FRONTMATTER_RE.exec(raw.replace(/^\uFEFF/, ''))
  return m ? (m[2] ?? '').trim() : raw.trim()
}

/** 把「正文 + 元信息」组装成带 frontmatter 的完整技能 Markdown */
export function buildSkillMarkdown(
  name: string,
  description: string,
  body: string,
  scope?: readonly string[],
  original?: string
): string {
  const meta = [`name: ${quoteValue(name || '未命名技能')}`]
  if ((description || '').trim()) meta.push(`description: ${quoteValue(description.trim())}`)
  // F12：绑定目录写在 frontmatter（空数组不写该键 —— 保持老文件的形状不变，diff 干净）
  const scopeValue = formatScopeValue(scope)
  if (scopeValue) meta.push(`scope: ${quoteValue(scopeValue)}`)
  // 编辑器只管理上面的几个字段。保留导入包的 license、metadata 和其他扩展字段及缩进。
  const previous = original && FRONTMATTER_RE.exec(original.replace(/^\uFEFF/, ''))?.[1]
  if (previous) {
    let keep = false
    for (const line of previous.split(/\r?\n/)) {
      if (/^\S/.test(line)) keep = !/^(?:name|desc|description|scope|paths)\s*:/i.test(line)
      if (keep) meta.push(line)
    }
  }
  const normalizedBody = (body ?? '').replace(/^\uFEFF?/, '').trim()
  return `---\n${meta.join('\n')}\n---\n${normalizedBody ? `\n${normalizedBody}\n` : ''}`
}

function quoteValue(v: string): string {
  // JSON 字符串同时是合法的 YAML 双引号标量，换行不会被读成额外元数据。
  return /[:#[\]"'\\\r\n\t]/.test(v) ? JSON.stringify(v) : v
}
