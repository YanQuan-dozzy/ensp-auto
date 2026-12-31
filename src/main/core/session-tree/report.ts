import type { SessionNode, SessionNodeMeta } from '@shared/types'

type Row = Record<string, unknown>
const record = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(record) : []
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0

/** 标题、工具名及表格来自不同设备和用户输入。避免换行、竖线、标签改变表格结构。 */
function cell(value: unknown): string {
  return String(value ?? '—').trim().replace(/\s+/g, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/([\\|`*[\]])/g, '\\$1') || '—'
}
// 仅处理导出副本。工具节点的 content 也可能携带原始参数预览。
function exportNode(node: SessionNode): SessionNode {
  const tc = node.toolCall
  if (!tc) return node
  let masked = false
  const serialized = JSON.stringify(tc.args, (key, value) => {
    if (/^(?:password|passwd|passphrase|secret|token|access[_-]?token|api[_-]?key|private[_-]?key|authorization)$/i.test(key)) {
      masked = true
      return '[已隐藏]'
    }
    return value
  })
  return masked ? { ...node, content: tc.name, toolCall: { ...tc, args: JSON.parse(serialized) } } : node
}

/** 工具执行结果和实验达标情况是两个维度。分支里的每次验收独立呈现。 */
function acceptance(node: SessionNode) {
  const meta = record(node.toolCall?.cardMeta)
  const total = count(meta.total)
  const passed = count(meta.passed)
  const failed = count(meta.failed)
  const errors = count(meta.errors)
  const detailed = rows(meta.items)
  const valid = node.toolCall?.ok === true && total > 0 && total === passed + failed + errors &&
    [meta.passed, meta.failed, meta.errors].every(n => typeof n === 'number' && n === count(n)) &&
    detailed.length <= total &&
    detailed.filter(i => i.status === 'pass').length <= passed &&
    detailed.filter(i => i.status === 'fail').length <= failed &&
    detailed.filter(i => i.status === 'error').length <= errors &&
    detailed.every(i => ['pass', 'fail', 'error'].includes(String(i.status)))
  const verdict = !valid ? '缺少可靠验收结果' : failed ? '未通过' : errors ? '无法判定'
    : meta.allPassed === true ? '全部通过' : '无法判定'
  return { nodeId: node.id, verdict, total, passed, failed, errors, recorded: detailed.length }
}

function summarize(nodes: SessionNode[]) {
  const tools = nodes.filter(n => n.role === 'tool')
  const succeeded = tools.filter(n => n.toolCall?.ok === true).length
  const failed = tools.filter(n => n.toolCall?.ok === false).length
  return {
    messages: nodes.length, tools: tools.length, succeeded, failed, unfinished: tools.length - succeeded - failed,
    diagnostics: tools.filter(n => n.toolCall?.name === 'collect_device_diagnostics').length,
    acceptance: tools.filter(n => n.toolCall?.name === 'check_experiment').map(acceptance)
  }
}

export function buildJson(root: SessionNodeMeta, nodes: SessionNode[]): string {
  return JSON.stringify({ root, summary: summarize(nodes), nodes: nodes.map(exportNode) }, null, 2)
}

function acceptanceTable(lines: string[], node: SessionNode): void {
  const run = acceptance(node)
  const items = rows(record(node.toolCall?.cardMeta).items)
  lines.push(`### 实验验收 · ${run.verdict}`, '')
  if (run.verdict === '缺少可靠验收结果') {
    lines.push('本次记录缺少可核对的验收统计，请查看工具摘要或重新验收。', '')
    return
  }
  lines.push(`共 ${run.total} 项，达成 ${run.passed} 项，未达成 ${run.failed} 项，无法判定 ${run.errors} 项。`, '')
  if (items.length) {
    lines.push('| 设备 | 检查项 | 结果 | 原因 |', '| --- | --- | --- | --- |')
    for (const i of items) {
      const status = i.status === 'pass' ? '通过' : i.status === 'fail' ? '未通过' : '无法判定'
      lines.push(`| ${cell(i.deviceId)} | ${cell(i.label ?? i.kind)} | ${status} | ${cell(i.reason)} |`)
    }
    lines.push('')
  }
  if (items.length < run.total) lines.push(`历史中仅保留 ${items.length}/${run.total} 项明细，统计包含全部检查项。`, '')
}

function diagnosticTable(lines: string[], meta: Row): void {
  const devices = rows(meta.devices)
  lines.push('### 故障诊断', '')
  if (!devices.length) {
    lines.push('历史中未保存分设备采集明细。', '')
    return
  }
  lines.push('| 设备 | 有回显 | 空回显 | 失败 | 跳过 | 缺失项与原因 |', '| --- | ---: | ---: | ---: | ---: | --- |')
  for (const d of devices) {
    const name = d.name && d.name !== d.deviceId ? `${cell(d.name)}（${cell(d.deviceId)}）` : cell(d.deviceId)
    lines.push(`| ${name} | ${cell(d.collected)} | ${cell(d.empty)} | ${cell(d.failed)} | ${cell(d.skipped)} | ${cell(d.issues)} |`)
  }
  lines.push('')
  if (devices.length < count(meta.total)) lines.push(`历史中仅保留 ${devices.length}/${meta.total} 台设备的明细。`, '')
}

function emitTool(lines: string[], node: SessionNode): void {
  const tc = node.toolCall
  const status = tc?.ok === false ? '执行失败' : tc?.ok === true ? '执行完成' : '未完成'
  const ms = tc?.ms !== undefined ? ` · ${tc.ms} ms` : ''
  const code = tc?.errorCode ? ` · ${cell(tc.errorCode)}` : ''
  lines.push(`> 工具 **${cell(tc?.name ?? node.content)}** · ${status}${ms}${code}`)
  if (tc?.summary) lines.push(`> ${cell(tc.summary)}`)
  lines.push('')
  if (tc?.name === 'check_experiment') acceptanceTable(lines, node)
  if (tc?.name === 'collect_device_diagnostics') diagnosticTable(lines, record(tc.cardMeta))
  if (tc?.name === 'diff_with_snapshot' && tc.ok) {
    const meta = record(tc.cardMeta)
    if (meta.snapshotId) lines.push(`快照 ${cell(meta.snapshotId)} · 新增 ${count(meta.addedTotal)} 行 · 移除 ${count(meta.removedTotal)} 行`, '')
  }
  if (tc?.args !== undefined) {
    const body = JSON.stringify(tc.args, null, 2)
    // 参数中允许 Markdown，代码围栏必须比内容中的最长连续反引号长。
    const fence = '`'.repeat((body.match(/`{3,}/g) ?? []).reduce((n, m) => Math.max(n, m.length + 1), 3))
    lines.push('<details>', '<summary>工具参数</summary>', '', fence + 'json', body, fence, '', '</details>', '')
  }
}

/** 迭代遍历，长实验不依赖 JS 调用栈。损坏日志中的孤立记录仍应可见。 */
export function buildMarkdown(root: SessionNodeMeta, nodes: SessionNode[]): string {
  const byParent = new Map<string | null, SessionNode[]>()
  for (const n of nodes) {
    const list = byParent.get(n.parentId) ?? []
    list.push(n)
    byParent.set(n.parentId, list)
  }
  for (const list of byParent.values()) list.sort((a, b) => a.createdAt - b.createdAt)

  const stats = summarize(nodes)
  const lines = [
    `# ${cell(root.title)}`, '',
    `> 会话 ${cell(root.id)} · ${nodes.length} 条消息 · 生成于 ${new Date().toLocaleString('zh-CN')}`, '',
    '## 实验概览', '',
    `工具调用 ${stats.tools} 次，执行完成 ${stats.succeeded} 次，失败 ${stats.failed} 次，未完成 ${stats.unfinished} 次。`,
    `诊断采集 ${stats.diagnostics} 次，实验验收 ${stats.acceptance.length} 次。`, ''
  ]
  if (root.integrity === 'damaged' || nodes.length !== root.nodeCount) {
    lines.push('> 会话记录可能不完整，统计仅包含实际读取到的消息。', '')
  }
  if (stats.acceptance.length) {
    lines.push('各次验收按所在分支分别列出。工具执行完成仅表示调用结束，达标情况以验收结果为准。', '')
  } else lines.push('未记录实验验收，请核对实际验证结果。', '')

  const seen = new Set<string>()
  const visit = (start: SessionNode): void => {
    const stack = [{ node: start, branch: '' }]
    while (stack.length) {
      const { node, branch } = stack.pop()!
      if (seen.has(node.id)) continue
      seen.add(node.id)
      if (branch) lines.push(`## 分支 ${branch} · ${cell(node.id)}`, '')
      if (node.bookmarked) lines.push('> 阶段书签', '')
      if (node.role === 'tool') emitTool(lines, exportNode(node))
      else if (node.role === 'thinking') {
        lines.push('## 思考', node.content.split('\n').map(l => '> ' + l).join('\n'), '')
      } else {
        lines.push(node.role === 'assistant' ? '## 代理' : node.parentId === null ? '## 实验任务' : '## 用户', '', node.content, '')
      }
      const children = byParent.get(node.id) ?? []
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i]!, branch: children.length > 1 ? `${i + 1}/${children.length}` : '' })
      }
    }
  }
  for (const rootNode of byParent.get(null) ?? []) visit(rootNode)
  for (const n of nodes) {
    if (seen.has(n.id)) continue
    lines.push('## 未关联记录', '', '> 上级消息缺失或引用异常，以下内容无法归入原分支。', '')
    visit(n)
  }
  return lines.join('\n').trimEnd() + '\n'
}
