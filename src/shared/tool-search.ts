/**
 * 工具按需加载（渐进式工具披露）—— 纯函数，供运行时与工具层共用。
 *
 * 背景（v2.31 调研结论）：内置工具已有 50+ 个，再加外部 MCP 工具后，全部 schema
 * 每轮随请求下发会带来两个问题 —— 工具定义挤占上下文，且工具数超过 30~50 后
 * 模型选错工具的概率明显上升（Claude Code / Anthropic 的 tool search 与
 * "defer_loading" 实践都指向同一结论）。
 *
 * 方案：只把最常用的**核心工具**直接给模型；其余工具放进目录，模型用
 * `tool_search` 按关键词检索、加载后再调用。目录元数据（分组 + 中英文关键词）
 * 放在本文件，外部 MCP 工具从名字与描述里自动派生 —— 工具层与运行时都不必
 * 关心检索细节。
 *
 * 约束：
 * - 本文件零依赖、纯函数，可进测试 harness；
 * - 工具总数不超过阈值（TOOL_SEARCH_THRESHOLD）时**不启用**按需加载 —— 小工具表
 *   直接全量下发更省一次往返，也让只挂几个桩工具的用例行为不变；
 * - 核心工具集合必须包含 `tool_search` 本身，否则模型无从加载其余工具。
 */

/** 目录条目：检索只依赖这些字段 */
export interface ToolCatalogEntry {
  name: string
  description: string
  /** 中英文别名/近义词，提升召回（如 "ping" / "连通性" / "icmp"） */
  keywords: readonly string[]
  /** 分组名（也参与检索，且用于结果里的归类展示） */
  group: string
}

export interface ToolMeta {
  group: string
  keywords: readonly string[]
}

export const TOOL_SEARCH_NAME = 'tool_search'
export const LOAD_SKILL_NAME = 'load_skill'

/** 工具数超过该阈值才启用按需加载（小工具表全量下发更快） */
export const TOOL_SEARCH_THRESHOLD = 20

export const TOOL_SEARCH_DEFAULT_LIMIT = 6
export const TOOL_SEARCH_MAX_LIMIT = 10

/**
 * 始终直接提供给模型的核心工具。
 *
 * 选取标准：**任何一类实验里都高频出现、且缺了会卡住第一步**的动作 ——
 * 发现/连接设备、看上下文、跑只读命令、切视图、存快照、下发配置、看拓扑、
 * ping 验证、向用户提问、维护清单。低频或专项能力（各种 verify_*、拓扑导入导出、
 * 模板任务、知识库、报告、注册、SSH、诊断、附件图片、VRP 查询…）走按需加载。
 */
export const CORE_TOOL_NAMES: readonly string[] = [
  'list_devices',
  'scan_devices',
  'connect_device',
  'get_device_context',
  'run_show_command',
  'change_view',
  'save_config_snapshot',
  'apply_config',
  'get_topology',
  'verify_ping',
  'ask_user_question',
  'todo_write',
  TOOL_SEARCH_NAME,
  LOAD_SKILL_NAME
]

const CORE_SET: ReadonlySet<string> = new Set(CORE_TOOL_NAMES)

export function isCoreTool(name: string): boolean {
  return CORE_SET.has(name)
}

/**
 * 当前工具表是否应启用按需加载。
 *
 * 三个条件缺一不可：工具数超过阈值（否则全量下发更划算）、目录里确实有
 * `tool_search`（否则模型无法加载被隐藏的工具）、存在至少一个非核心工具
 * （全是核心工具时没有可延迟的东西）。
 */
export function shouldDeferTools(specs: readonly { name: string }[]): boolean {
  if (specs.length <= TOOL_SEARCH_THRESHOLD) return false
  if (!specs.some((s) => s.name === TOOL_SEARCH_NAME)) return false
  return specs.some((s) => !isCoreTool(s.name))
}

/**
 * 内置工具的分组与检索别名。
 *
 * 关键词写得比工具描述更"口语"：模型搜的是「怎么 ping 通」「导入拓扑」，
 * 而描述用的是正式术语。中英文混排，覆盖常见说法即可 —— 描述本身也会参与检索，
 * 关键词只是提高召回，不必穷举。
 */
export const TOOL_META: Readonly<Record<string, ToolMeta>> = {
  // —— 设备连接与注册 ——
  scan_devices: {
    group: '设备连接',
    keywords: ['扫描设备', '发现设备', '端口', 'telnet', 'scan', 'port', '设备列表']
  },
  connect_device: {
    group: '设备连接',
    keywords: ['连接设备', '登录设备', '会话', 'connect', 'console', 'telnet']
  },
  list_devices: {
    group: '设备连接',
    keywords: ['设备列表', '已知设备', '在线设备', 'devices', 'list']
  },
  disconnect_device: {
    group: '设备连接',
    keywords: ['断开连接', '关闭会话', 'disconnect']
  },
  rename_device: {
    group: '设备连接',
    keywords: ['重命名', '设备别名', '改名', 'rename', 'alias']
  },
  ssh_connect: {
    group: '设备连接',
    keywords: ['ssh', '远程登录', '远程连接', '安全外壳']
  },
  ssh_list: {
    group: '设备连接',
    keywords: ['ssh', '已保存连接', '凭据', '远程']
  },
  register_device: {
    group: '设备连接',
    keywords: ['注册设备', '手动添加', '添加设备', 'register', '添加主机']
  },
  auto_discover_devices: {
    group: '设备连接',
    keywords: ['自动发现', '自动注册', '发现设备', 'discover', 'eraft', '批量添加']
  },
  unregister_device: {
    group: '设备连接',
    keywords: ['取消注册', '移除设备', '删除设备', 'unregister', 'remove']
  },

  // —— 设备查看与只读命令 ——
  get_device_context: {
    group: '设备查看',
    keywords: ['设备信息', '上下文', '型号', '版本', '接口', '概览', 'context', 'device info']
  },
  run_show_command: {
    group: '设备查看',
    keywords: ['display', 'show', '只读命令', '查看配置', '回显', '查询状态', '查看']
  },
  change_view: {
    group: '设备查看',
    keywords: ['切换视图', 'quit', 'return', 'system-view', 'interface', '用户视图', '系统视图', '进接口']
  },
  collect_device_diagnostics: {
    group: '设备查看',
    keywords: ['诊断', '体检', '排查', '巡检', '收集日志', 'diagnose', 'diagnostic', '版本信息']
  },

  // —— 配置与快照 ——
  save_config_snapshot: {
    group: '配置与快照',
    keywords: ['快照', '备份配置', '保存快照', 'snapshot', 'save snapshot', '回滚基准']
  },
  list_snapshots: {
    group: '配置与快照',
    keywords: ['快照列表', '历史快照', 'snapshots', 'list']
  },
  diff_with_snapshot: {
    group: '配置与快照',
    keywords: ['对比快照', '差异', '配置变更', '改了什么', 'diff', 'compare']
  },
  apply_config: {
    group: '配置与快照',
    keywords: ['下发配置', '修改配置', '配置命令', 'apply', 'config', '批量下发', '命令行']
  },
  verify_expectation: {
    group: '配置与快照',
    keywords: ['校验配置', '期望值', '断言', 'expect', 'verify config', '是否符合']
  },
  restore_snapshot: {
    group: '配置与快照',
    keywords: ['回滚', '恢复快照', '还原配置', 'restore', 'rollback', '撤销']
  },
  save_configuration: {
    group: '配置与快照',
    keywords: ['保存配置', 'write', 'save', '持久化配置', '保存启动配置']
  },
  reset_saved_configuration: {
    group: '配置与快照',
    keywords: ['清空配置', '恢复出厂', '清除启动配置', 'reset saved', 'reset', 'erase']
  },
  answer_device_prompt: {
    group: '配置与快照',
    keywords: ['确认提示', 'y/n', '应答', '交互提示', 'confirm', 'prompt', '是否继续']
  },
  rollback_task: {
    group: '配置与快照',
    keywords: ['任务回滚', '整体回滚', '批量回滚', 'rollback task', '撤销任务']
  },

  // —— 验证 ——
  verify_ping: {
    group: '验证',
    keywords: ['ping', '连通性', 'icmp', '通不通', '可达', 'reachability']
  },
  verify_connectivity: {
    group: '验证',
    keywords: ['接口状态', '连通性汇总', 'up down', '接口 up', 'connectivity', '链路状态']
  },
  verify_dhcp: {
    group: '验证',
    keywords: ['dhcp', '地址池', 'ip 地址分配', '获取地址', 'pool']
  },
  verify_route: {
    group: '验证',
    keywords: ['路由表', '路由', 'route', 'routing table', '路由可达']
  },
  verify_arp: {
    group: '验证',
    keywords: ['arp', 'mac 地址', '地址解析', 'mac']
  },
  verify_nat: {
    group: '验证',
    keywords: ['nat', '地址转换', 'easy ip', '公网访问']
  },
  verify_eth_trunk: {
    group: '验证',
    keywords: ['链路聚合', 'eth-trunk', '聚合口', 'lacp', 'trunk', 'bond']
  },
  check_experiment: {
    group: '验证',
    keywords: ['验收', '实验检查', '逐项核对', '清单检查', 'check', '验收清单', '打分']
  },
  plan_experiment: {
    group: '任务与模板',
    keywords: ['实验规划', '规划', '方案参数', 'plan', '地址规划', '任务规划']
  },

  // —— 拓扑 ——
  get_topology: {
    group: '拓扑',
    keywords: ['拓扑', 'topology', '连线', '节点', '画布', '设备关系']
  },
  refresh_topology: {
    group: '拓扑',
    keywords: ['刷新拓扑', 'lldp', '邻居发现', '采集邻居', '拓扑推导', 'neighbors']
  },
  find_topology_files: {
    group: '拓扑',
    keywords: ['查找拓扑', '拓扑文件', '.topo', '工程文件', 'find topology', '搜索文件']
  },
  import_topology_file: {
    group: '拓扑',
    keywords: ['导入拓扑', '打开工程', '.topo', 'import', 'load topology', '工程文件']
  },
  save_topo_file: {
    group: '拓扑',
    keywords: ['保存拓扑', '导出拓扑', '写回工程', '.topo', 'save topology', 'export']
  },

  // —— 任务与模板 ——
  execute_task: {
    group: '任务与模板',
    keywords: ['任务', '一键配置', '执行任务', '实验任务', 'execute', 'task', 'ospf', 'vlan', 'dhcp', 'rip', 'nat', 'static route']
  },
  batch_configure: {
    group: '任务与模板',
    keywords: ['批量配置', '多设备', '批量下发', 'batch', 'batch configure']
  },
  list_lab_templates: {
    group: '任务与模板',
    keywords: ['模板列表', '实验模板', '预览模板', '模板预览', '预览实验计划', 'templates', 'list templates', 'preview template']
  },
  run_lab_template: {
    group: '任务与模板',
    keywords: ['运行模板', '一键实验', '实验模板', 'run template', 'lab template', '静态路由', 'rip', 'nat', '链路聚合']
  },
  export_lab_guide: {
    group: '任务与模板',
    keywords: ['实验手册', '实验指导', '讲义', '备课', 'lab guide', '教程', '文档导出']
  },

  // —— 知识库与附件 ——
  lookup_vrp_command: {
    group: '知识与附件',
    keywords: ['vrp', '命令查询', '命令语法', '怎么配置', '命令手册', 'command', 'lookup', '华为命令']
  },
  analyze_reference_configs: {
    group: '知识与附件',
    keywords: ['参考配置', '样例配置', '范本', '照此配置', 'reference config', 'example']
  },
  read_attachment: {
    group: '知识与附件',
    keywords: ['附件', '读取文件', '分页读取', '文档内容', 'read file', 'attachment', '文本']
  },
  read_image: {
    group: '知识与附件',
    keywords: ['图片', '截图', '看图', 'image', 'screenshot', 'png', 'jpg']
  },

  // —— 会话与报告 ——
  list_sessions: {
    group: '会话与报告',
    keywords: ['历史会话', '会话列表', '对话记录', 'sessions', 'history']
  },
  export_session_report: {
    group: '会话与报告',
    keywords: ['导出报告', '会话报告', '实验报告', 'report', 'markdown', 'json']
  },
  export_change_report: {
    group: '会话与报告',
    keywords: ['变更报告', '配置变更记录', '改动清单', 'change report', '变更说明']
  },

  // —— 交互与工具 ——
  ask_user_question: {
    group: '交互与工具',
    keywords: ['提问', '询问用户', '让用户选', '确认', 'ask', 'question', '澄清']
  },
  todo_write: {
    group: '交互与工具',
    keywords: ['待办', '任务清单', '进度', '计划清单', 'todo', '计划']
  },
  tool_search: {
    group: '交互与工具',
    keywords: ['搜索工具', '加载工具', '工具列表', '工具目录', 'tool search', 'help']
  },
  load_skill: {
    group: '交互与工具',
    keywords: ['加载技能', '技能正文', '操作手册', '技能', 'skill', 'load skill', '手册']
  },
  delegate_investigation: {
    group: '交互与工具',
    keywords: ['子代理', '委派', '调查', '只读排查', '收集证据', '并行调查', 'subagent', 'delegate', 'investigate', '巡检', '汇总']
  }
}

/** 内建元数据缺失时的兜底：从名字与 MCP 前缀派生可检索的信息 */
function deriveMeta(name: string): ToolMeta {
  if (name.startsWith('mcp__')) {
    const server = name.split('__')[1] ?? ''
    const tail = name.replace(/^mcp__/, '').replace(/__/g, ' ')
    const extras: string[] = ['mcp', '外部工具', '外部服务']
    if (/wireshark|pcap|packet/i.test(name)) {
      extras.push('抓包', 'wireshark', 'pcap', '报文', 'packet', '分析')
    }
    return {
      group: server ? `外部 MCP（${server}）` : '外部 MCP',
      keywords: [...extras, server, ...tail.split(/[\s_]+/)].filter(Boolean)
    }
  }
  return { group: '其他', keywords: name.split(/[_-]+/).filter(Boolean) }
}

/** 把工具表（name + description）组装成检索目录；已登记的内置工具补上分组与关键词 */
export function buildToolCatalog(
  specs: readonly { name: string; description?: string }[]
): ToolCatalogEntry[] {
  return specs
    .filter((s) => s.name !== TOOL_SEARCH_NAME)
    .map((s) => {
      const meta = TOOL_META[s.name] ?? deriveMeta(s.name)
      return {
        name: s.name,
        description: (s.description ?? '').trim(),
        keywords: meta.keywords,
        group: meta.group
      }
    })
}

/** 把查询切成检索词：英文按词/下划线拆，中文按整段 + 二元切分（无需分词库） */
export function queryTokens(query: string): string[] {
  const lower = query.toLowerCase().trim()
  if (!lower) return []
  const out = new Set<string>()
  const ascii = lower.match(/[a-z0-9][a-z0-9_.-]*/g) ?? []
  for (const word of ascii) {
    out.add(word)
    for (const part of word.split(/[_.-]+/)) {
      if (part.length >= 2) out.add(part)
    }
  }
  const cjkRuns = lower.match(/[\u3400-\u9fff]+/g) ?? []
  for (const run of cjkRuns) {
    if (run.length >= 2) out.add(run)
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
  }
  // 单字符噪声太大（如 "a"），只保留 >= 2 个字符的检索词；工具名精确匹配另走 whole query
  return [...out].filter((t) => t.length >= 2)
}

interface ScoredEntry {
  entry: ToolCatalogEntry
  score: number
  matched: number
}

function scoreEntry(entry: ToolCatalogEntry, tokens: readonly string[], whole: string): ScoredEntry {
  const name = entry.name.toLowerCase()
  const nameSpaced = name.replace(/[_.-]+/g, ' ')
  const keywords = entry.keywords.map((k) => k.toLowerCase())
  const description = entry.description.toLowerCase()
  const group = entry.group.toLowerCase()

  let score = 0
  let matched = 0
  for (const token of tokens) {
    let hit = 0
    if (token === name) hit = 70
    else if (token === nameSpaced) hit = 60
    else if (name.includes(token) || nameSpaced.includes(token)) hit = 9
    if (keywords.includes(token)) hit = Math.max(hit, 12)
    else if (keywords.some((k) => k.includes(token))) hit = Math.max(hit, 6)
    if (group.includes(token)) hit = Math.max(hit, 3)
    if (description.includes(token)) hit = Math.max(hit, 2)
    if (hit > 0) {
      matched += 1
      score += hit
    }
  }
  // 整句命中（如直接搜工具名 "verify_ping" 或搜 "链路聚合"）
  if (whole.length >= 2) {
    if (name === whole) score += 100
    else if (name.includes(whole) || nameSpaced.includes(whole)) score += 30
    else if (keywords.some((k) => k === whole || k.includes(whole))) score += 20
    else if (description.includes(whole)) score += 12
  }
  // 覆盖度奖励：命中词占比高说明更对题，避免长描述里偶然出现一个词就排前面
  if (matched > 0) score += Math.min(matched, tokens.length) * 1.5
  return { entry, score, matched }
}

export interface ToolSearchOptions {
  /** 返回条数，1..TOOL_SEARCH_MAX_LIMIT，默认 6 */
  limit?: number
}

/** 按相关度返回匹配的工具（不修改入参，稳定排序：分数降序 → 名称升序） */
export function rankTools(
  query: string,
  catalog: readonly ToolCatalogEntry[],
  opts: ToolSearchOptions = {}
): ToolCatalogEntry[] {
  const whole = query.trim().toLowerCase()
  if (!whole) return []
  const tokens = queryTokens(whole)
  const rawLimit = Number.isFinite(opts.limit) ? Math.floor(opts.limit as number) : TOOL_SEARCH_DEFAULT_LIMIT
  const limit = Math.min(TOOL_SEARCH_MAX_LIMIT, Math.max(1, rawLimit))
  const scored = catalog
    .map((entry) => scoreEntry(entry, tokens, whole))
    .filter((s) => s.score > 0)
  scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
  return scored.slice(0, limit).map((s) => s.entry)
}
