/**
 * 技能 → system prompt 片段（纯函数，可测）。
 *
 * 已启用技能按固定模板追加到代理基础提示词后面，让 AI 在自主完成任务时
 * 「优先遵循已启用技能中的指令」。模板与 Trae/Claude 的 skills 注入方式对齐：
 * 每个技能 = 名称 + 描述 + 正文，语义上是一段独立的操作手册。
 */

import path from 'node:path'

export interface SkillContent {
  id?: string
  name: string
  description: string
  content: string
  /** F12：绑定目录（空 / 缺省 = 全局技能，任何上下文都注入） */
  scope?: string[]
}

/** 已启用技能注入 system prompt 的总预算（超过即整体丢弃后续技能，见 D14） */
export const SKILL_PROMPT_MAX_CHARS = 60_000

/**
 * 目录归一化：统一分隔符、去尾部分隔符、转小写。
 *
 * 为什么要转小写：Windows 路径不区分大小写，用户写的 `D:\Lab` 与设置里存出来的
 * `d:\lab` 是同一个目录；不归一化就会出现「明明绑定了却不注入」这种无从排查的现象。
 */
export function normalizeDir(p: string): string {
  const raw = (p ?? '').trim()
  if (!raw) return ''
  const normalized = path.win32.normalize(raw).replace(/\\/g, '/').toLowerCase()
  return normalized === '/' ? normalized : normalized.replace(/\/+$/, '')
}

/**
 * F12：绑定目录是否命中当前上下文。
 *
 * 判据是**前缀包含**（含相等）：绑定 `D:/lab/ospf` 时，上下文是
 * `D:/lab/ospf/topo1` 也算命中 —— 实验目录常有子目录，要求精确相等会让绑定形同虚设。
 * 空 scope = 全局技能，恒命中。
 */
export function scopeMatches(
  scope: readonly string[] | undefined,
  contextDirs: readonly string[]
): boolean {
  const scopes = (scope ?? []).map(normalizeDir).filter(Boolean)
  if (scopes.length === 0) return true
  const dirs = contextDirs.map(normalizeDir).filter(Boolean)
  return scopes.some((s) => dirs.some((d) => d === s || d.startsWith(s === '/' ? '/' : `${s}/`)))
}

/** 按当前上下文过滤已启用技能：全局技能恒在，绑定技能仅命中时在 */
export function skillsForContext<T extends SkillContent>(
  skills: readonly T[],
  contextDirs: readonly string[]
): T[] {
  return skills.filter((s) => scopeMatches(s.scope, contextDirs))
}

/**
 * 从「设置里的拓扑目录」与「当前打开的工程文件」推导上下文目录（去空去重，保序）。
 *
 * 取工程文件所在目录而不是文件本身：绑定粒度是目录（一个实验一个目录）。
 */
export function contextDirsOf(
  topologyDir: string,
  projectFile: string | null | undefined
): string[] {
  const out: string[] = []
  const push = (p: string): void => {
    const t = (p ?? '').trim()
    if (t && !out.includes(t)) out.push(t)
  }
  push(topologyDir)
  if (projectFile) push(path.dirname(projectFile))
  return out
}

export interface BuildSkillPromptOptions {
  /** 注入总预算；默认 SKILL_PROMPT_MAX_CHARS。为 0 时不注入任何技能 */
  maxChars?: number
}

export function buildSkillPrompt(
  skills: readonly SkillContent[],
  opts: BuildSkillPromptOptions = {}
): string {
  const budget = opts.maxChars ?? SKILL_PROMPT_MAX_CHARS
  const enabled = skills.filter((s) => (s.name || '').trim() && (s.content || '').trim())
  if (enabled.length === 0) return ''

  const header = '\n\n# 已启用技能（以下技能是用户当前选中的操作手册，请优先遵循其中的指令）\n\n'
  // 预算闸（D14）：按启用顺序累加，超限的**整段**丢弃并在尾部说明。
  // 不做半截截断 —— 半截技能（开头完整、结尾被腰斩）比没有更危险：
  // 模型会照着一段不完整的操作手册去执行。
  let used = header.length
  const parts: string[] = []
  const skipped: string[] = []
  for (const s of enabled) {
    const block = buildSkillBlock(s)
    if (budget > 0 && used + block.length + 2 > budget) {
      skipped.push(s.name.trim())
      continue
    }
    parts.push(block)
    used += block.length + 2
  }

  if (parts.length === 0) return ''

  const body = parts.join('\n\n')
  const note =
    skipped.length > 0
      ? `\n\n（已按上下文预算跳过 ${skipped.length} 个技能：${skipped.join('、')}。若需要用到的操作未被覆盖，请减少启用技能或精简技能正文。）`
      : ''
  return header + body + note
}

function buildSkillBlock(s: SkillContent): string {
  const lines = [`## 技能：${s.name.trim()}`]
  if ((s.description || '').trim()) lines.push(s.description.trim())
  lines.push('', s.content.trim())
  return lines.join('\n')
}

/**
 * 技能目录（渐进披露，v2.31）—— 只列名称与描述，正文由 `load_skill` 按需读取。
 *
 * 为什么单独一条路径而不是改 buildSkillPrompt：用户启用的技能可能是几千字的
 * 操作手册，全部正文进 system prompt 会稀释注意力、并在每次技能变动时击穿缓存。
 * 同族 Agent（Claude Code Skills）的做法是「目录常驻、正文按需」：模型据描述判断
 * 命中哪个技能，再取正文。注意这里刻意用命令式措辞要求模型**先读正文再动手** ——
 * 措辞太软时模型会凭描述猜测手册内容。
 */
export function buildSkillIndex(skills: readonly SkillContent[]): string {
  const enabled = skills.filter((s) => (s.name || '').trim() && (s.content || '').trim())
  if (enabled.length === 0) return ''
  const lines = enabled.map((s) => {
    const desc = (s.description || '').replace(/\s+/g, ' ').trim()
    const name = s.name.replace(/\s+/g, ' ').trim()
    return `- ${name}${s.id ? `（id:${s.id}）` : ''}${desc ? `：${desc}` : '（无描述）'}`
  })
  return (
    '\n\n# 已启用技能（目录）\n\n' +
    '以下技能是用户当前启用的操作手册。为节省上下文，这里只列出名称与描述；' +
    '**当任务属于某项技能描述的范围、或用户点名要用某个技能时，必须先调用 load_skill 工具' +
    '（name 传技能名，重名时传目录中的 id:标识）读取正文**，不要凭描述猜测正文内容。\n\n' +
    lines.join('\n')
  )
}
