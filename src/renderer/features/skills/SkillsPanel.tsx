import { useMemo, useRef, useState, type ReactNode } from 'react'
import { useApp } from '@/stores/app'
import {
  DismissibleBanner,
  IconAlertTriangle,
  IconCheck,
  IconFolder,
  IconPlus,
  IconSparkles,
  IconTrash,
  IconUpload,
  AdaptiveToolbar,
  AdaptiveButton
} from '@/components/ui'

/**
 * 技能面板（v1.3）。
 *
 * 左列：技能列表（启用勾选、删除、选中）。
 * 右列：编辑器 —— 名称 / 描述 / 正文（Markdown，不含 frontmatter）。
 * 保存时主进程统一组装成「frontmatter(name/description) + 正文」落盘，
 * 保证显示名称/描述与文件一致。
 *
 * 导入：系统文件多选（.md）或目录（递归收集 .md，覆盖 SKILL.md / *.skill.md）。
 * 启用含义：已启用技能的内容会注入代理每次运行的 system prompt。
 */

interface Notice {
  tone: 'info' | 'error' | 'ok'
  text: string
}

const NEW_SKILL_TEMPLATE = `# 技能说明

在这里写这个技能的用途、触发场景与操作手册（Markdown）。

## 用法
- 步骤一：…
- 步骤二：…

> 启用后，本内容会作为「已启用技能」注入代理的提示词。
`

/** 与主进程剥离 frontmatter 保持一致的本地小实现（渲染层不引入 main 代码） */
function stripFrontmatter(raw: string): string {
  const m = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(raw.replace(/^\uFEFF/, ''))
  return m ? (m[1] ?? '').trim() : raw.trim()
}

/**
 * F12：把「绑定目录」输入框的文本解析成数组。
 *
 * 与主进程 `skills/parse.ts#parseScopeValue` 同口径（换行 / 分号 / 中文分号都认），
 * 渲染层不 import main，所以这里留一份最小实现 —— 只做拆分去重，不做路径归一化
 * （归一化在注入层按前缀匹配时做）。
 */
function parseScopeInput(text: string): string[] {
  const parts = text
    .split(/[\n;；]/)
    .map((s) => s.trim())
    .filter(Boolean)
  return [...new Set(parts)]
}

export function SkillsPanel(): ReactNode {
  const skills = useApp((s) => s.skills)
  const saveSkill = useApp((s) => s.saveSkill)
  const removeSkill = useApp((s) => s.removeSkill)
  const toggleSkill = useApp((s) => s.toggleSkill)
  const importSkillFiles = useApp((s) => s.importSkillFiles)
  const importSkillDir = useApp((s) => s.importSkillDir)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [body, setBody] = useState('')
  /** F12：绑定目录（文本框原文，一行一个）；空 = 全局技能 */
  const [scope, setScope] = useState('')
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  const enabledCount = useMemo(() => skills.filter((s) => s.enabled).length, [skills])

  // 快速切换、新建或删除时，迟到的旧请求不能覆盖当前编辑器。
  const revision = useRef(0)

  const flash = (tone: Notice['tone'], text: string): void => {
    setNotice({ tone, text })
  }

  const openSkill = async (id: string): Promise<void> => {
    const current = ++revision.current
    setLoading(true)
    setNotice(null)
    try {
      const skill = await window.api.skill.get(id)
      if (current !== revision.current) return
      if (!skill) {
        flash('error', '技能不存在或已被删除')
        return
      }
      setSelectedId(id)
      setName(skill.name)
      setDescription(skill.description)
      setBody(stripFrontmatter(skill.content))
      setScope(skill.scope.join('\n'))
    } catch (e) {
      if (current === revision.current) flash('error', e instanceof Error ? e.message : String(e))
    } finally {
      if (current === revision.current) setLoading(false)
    }
  }

  const createNew = (): void => {
    revision.current++
    setNotice(null)
    setLoading(false)
    setSelectedId(null)
    setName('')
    setDescription('')
    setBody(NEW_SKILL_TEMPLATE)
    setScope('')
  }

  const save = async (): Promise<void> => {
    if (!body.trim()) {
      flash('error', '技能内容不能为空')
      return
    }
    const current = ++revision.current
    setLoading(true)
    try {
      const r = await saveSkill({
        ...(selectedId ? { id: selectedId } : {}),
        name,
        description,
        content: body,
        scope: parseScopeInput(scope)
      })
      if (current !== revision.current) return
      flash('ok', selectedId ? '已保存' : '已创建')
      if (r) setSelectedId(r.id)
    } catch (e) {
      if (current === revision.current) flash('error', e instanceof Error ? e.message : String(e))
    } finally {
      if (current === revision.current) setLoading(false)
    }
  }

  const onToggle = (id: string, enabled: boolean): void => {
    void toggleSkill(id, enabled)
      .catch((e: unknown) => flash('error', e instanceof Error ? e.message : String(e)))
  }

  const onRemove = async (id: string, skillName: string): Promise<void> => {
    if (!window.confirm(`删除技能「${skillName}」？此操作不可撤销。`)) return
    const current = ++revision.current
    setLoading(true)
    try {
      const ok = await removeSkill(id)
      if (current !== revision.current) return
      if (ok && selectedId === id) {
        setSelectedId(null)
        setName('')
        setDescription('')
        setBody('')
        setScope('')
      }
      flash(ok ? 'ok' : 'error', ok ? '已删除' : '删除失败')
    } catch (e) {
      if (current === revision.current) flash('error', e instanceof Error ? e.message : String(e))
    } finally {
      if (current === revision.current) setLoading(false)
    }
  }

  const onImport = async (directory: boolean): Promise<void> => {
    try {
      const r = await (directory ? importSkillDir() : importSkillFiles())
      if (!r) return
      const details = r.skipped.length
        ? `，跳过 ${r.skipped.length} 项。\n${r.skipped.slice(0, 3).join('、')}${r.skipped.length > 3 ? '…' : ''}`
        : ''
      flash(r.created.length ? 'ok' : 'info', `已导入 ${r.created.length} 个技能${details}`)
    } catch (e) {
      flash('error', e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="skills-panel">
      <AdaptiveToolbar
        left={
          <div className="skills-toolbar-title">
            <IconSparkles size={15} style={{ color: 'var(--accent)' }} />
            技能库
            <span className="chip" style={{ marginLeft: 8 }}>
              已启用 {enabledCount}/{skills.length}
            </span>
          </div>
        }
        right={
          <>
            <AdaptiveButton
              icon={<IconUpload size={14} />}
              label="导入文件"
              priority="medium"
              onClick={() => void onImport(false)}
              tooltip="从 .md 文件导入技能"
            />
            <AdaptiveButton
              icon={<IconFolder size={14} />}
              label="导入文件夹"
              priority="medium"
              onClick={() => void onImport(true)}
              tooltip="识别 SKILL.md 入口或递归导入独立 Markdown 文件"
            />
            <AdaptiveButton
              icon={<IconPlus size={14} />}
              label="新建技能"
              variant="primary"
              priority="high"
              onClick={createNew}
              tooltip="新建空白技能"
            />
          </>
        }
      />

      <div className="skills-hint">
        启用后，代理会在绑定目录内按需读取技能正文。导入技能包时只读取 SKILL.md，参考文件和脚本不会一并导入。
      </div>

      {notice ? (
        <DismissibleBanner
          tone={notice.tone === 'error' ? 'danger' : notice.tone === 'ok' ? 'success' : 'info'}
          onDismiss={() => setNotice(null)}
        >
          {notice.tone === 'error' ? <IconAlertTriangle size={14} /> : <IconCheck size={14} />}
          {notice.text}
        </DismissibleBanner>
      ) : null}

      <div className="skills-body">
        <div className="skills-list">
          {skills.length === 0 ? (
            <div className="empty" style={{ padding: 24 }}>
              <div className="empty-content">
                还没有技能。点击「导入文件 / 导入文件夹」从本机 Markdown 导入，
                或「新建技能」从零编写。
              </div>
            </div>
          ) : (
            skills.map((s) => (
              <div
                key={s.id}
                className={`skill-item${selectedId === s.id ? ' active' : ''}`}
                onClick={() => void openSkill(s.id)}
              >
                <div className="skill-item-main">
                  <div className="skill-item-title" title={`${s.name}（id:${s.id}）`}>
                    {s.builtin ? <span className="chip" style={{ fontSize: 10 }}>内置</span> : null}
                    {/* F12：绑定目录数 —— 全局技能不显示该标记，一眼看出「哪些是按实验激活的」 */}
                    {s.scope.length > 0 ? (
                      <span
                        className="chip"
                        style={{ fontSize: 10 }}
                        title={`仅在命中这些目录时注入：\n${s.scope.join('\n')}`}
                      >
                        绑定 {s.scope.length}
                      </span>
                    ) : null}
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.name}</span>
                  </div>
                  {s.description ? (
                    <div className="skill-item-desc">{s.description}</div>
                  ) : null}
                </div>
                <div className="skill-item-actions" onClick={(e) => e.stopPropagation()}>
                  <label className="skill-toggle" title={s.enabled ? '停用：不再注入提示词' : '启用：注入提示词'}>
                    <input
                      type="checkbox"
                      aria-label={`启用 ${s.name}（${s.id}）`}
                      checked={s.enabled}
                      onChange={(e) => void onToggle(s.id, e.target.checked)}
                    />
                    <span className="skill-toggle-track" />
                  </label>
                  <button
                    className="btn ghost icon sm danger-hover"
                    disabled={loading}
                    title="删除技能"
                    onClick={() => void onRemove(s.id, s.name)}
                  >
                    <IconTrash size={13} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="skills-editor">
          {selectedId === null && body === '' && name === '' ? (
            <div className="empty" style={{ alignSelf: 'center', maxWidth: 360 }}>
              <div className="empty-icon-wrap">
                <IconSparkles size={22} />
              </div>
              <div className="empty-content">
                选择左侧技能进行编辑，或新建/导入一个技能。
              </div>
            </div>
          ) : (
            <>
              <div className="skills-editor-fields">
                <div className="field" style={{ flex: 2 }}>
                  <label>名称</label>
                  <input disabled={loading} value={name} onChange={(e) => setName(e.target.value)} placeholder="技能名称" />
                </div>
                <div className="field" style={{ flex: 3 }}>
                  <label>描述</label>
                  <input
                    disabled={loading}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="一句话说明用途（可选）"
                  />
                </div>
              </div>
              <div className="field skills-editor-scope">
                <label>绑定目录（留空 = 全局技能，任何实验都注入；一行一个）</label>
                <textarea
                  disabled={loading}
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                  placeholder={'D:\\Lab\\OSPF\nD:\\Lab\\VLAN'}
                  spellCheck={false}
                />
              </div>
              <div className="field skills-editor-content">
                <label>内容（Markdown）</label>
                <textarea
                  disabled={loading}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="# 技能说明&#10;&#10;在这里写操作手册…"
                  spellCheck={false}
                />
              </div>
              <div className="skills-editor-actions">
                <span className="hint">保存后 frontmatter 会自动与「名称/描述」同步。</span>
                <button className="btn primary" onClick={() => void save()} disabled={loading}>
                  <IconCheck size={14} />
                  {loading ? '保存中…' : selectedId ? '保存修改' : '创建技能'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
