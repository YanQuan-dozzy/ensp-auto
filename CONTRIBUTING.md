# 参与 eNSPAuto 开发

如果只想使用工作台，请从 [README](README.md#下载与准备) 下载 Windows 版本。欢迎提交可复现的设备兼容性问题、补充实验模板或改进文档。

## 本地开发

在 Windows x64 上准备 Git、Node.js（推荐 24）、npm 和 Python 3。Python 用于校验文档路径。克隆仓库后，在根目录打开 PowerShell。

```powershell
npm ci
npm run dev
```

`npm ci` 按锁文件安装依赖，`npm run dev` 启动支持热更新的开发环境。开发脚本还会设置本地应用图标与快捷方式。若 Electron 二进制下载失败，可使用[启动脚本](start.ps1)中同样的镜像。

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm ci
```

## 从哪里开始读代码

| 想改进的部分 | 从这里开始 |
| --- | --- |
| 工作台界面 | [页面与面板](src/renderer/features) 使用 React、React Flow 和 xterm.js，[状态与操作](src/renderer/stores) 由 Zustand 管理。重面板在 [App](src/renderer/App.tsx) 里按需动态加载、首次访问后保活；纯布局模块不要引用 React Flow 渲染组件，否则会被拖进入口 chunk |
| 桌面端通信 | [preload](src/preload/index.ts) 暴露允许调用的接口，[主进程 IPC](src/main/ipc) 处理请求。渲染进程启用了沙箱与上下文隔离 |
| 模型与工具 | [ReAct 运行时](src/main/agent/react.runtime.ts) 负责工具调度、按需加载、只读子代理与审批，[工具注册表](src/main/tools/index.ts) 汇集内置工具，[工具目录元数据](src/shared/tool-search.ts) 登记分组与检索关键词，[子代理白名单](src/shared/subagent.ts) 与[不可信内容策略](src/shared/untrusted.ts) 定义安全边界，[MCP 服务](src/main/mcp/server.ts) 筛选可对外提供的工具 |
| 设备与拓扑 | [设备会话](src/main/core/session) 处理命令和回显，[传输层](src/main/core/transport) 支持 Telnet 与 SSH，[拓扑模块](src/main/core/topology) 合并工程文件、邻居信息与手动编辑 |
| 实验与验证 | [实验模板](src/main/core/lab/templates.ts) 定义设备角色、地址与检查项，[任务计划](src/main/core/tasks/plans.ts) 生成配置步骤，[验证工具](src/main/tools/verify.ts) 解析结果 |

例如，添加实验模板时，先写明哪些接口需要接线，再为每个角色列出地址、命令和预期回显。用[单元测试](tests/unit)检查角色缺失、配置顺序和连通性目标，避免把某次实验的本机端口写死在模板里。

## 提交前验证

| 命令 | 检查内容 |
| --- | --- |
| `python tools/check-doc-paths.py --verbose` | 校验 README 引用的源码路径。图片、标题锚点和下载链接需另行检查 |
| `npm test` | 构建测试入口并运行单元测试，无需启动 eNSP 或 Electron |
| `npm run test:smoke` | 生产构建后，在隔离的 Electron 隐藏窗口中使用离线数据验证首屏、流式对话、Markdown、终端和拓扑。无需启动 eNSP 或配置模型 |
| `npm run verify` | 依次执行类型检查、文档路径检查和生产构建，不包含单元测试 |
| `npm run dist` | 构建 Windows x64 安装版和便携版，输出到 `dist/`，不会发布到 GitHub |

推送与 Pull Request 会在 GitHub Actions 的 `windows-latest` 上自动执行类型检查、文档路径校验、单元测试与生产构建（见 `.github/workflows/ci.yml`），提交前可在本地按同样顺序自检。

只改文档时，请检查 GitHub 预览中的图片、表格、链接和示例。修改执行逻辑时，请同时运行 `npm test` 与 `npm run verify`。涉及设备交互的改动，请在自己的实验拓扑上验证，并在 PR 中区分已验证和未验证的场景。

## 反馈问题与提交改动

- **报告问题** · 在 [Issues](https://github.com/YanQuan-dozzy/ensp-auto/issues) 中写明工作台版本、安装方式、设备型号、接线方式、最小复现步骤，以及预期和实际结果。
- **提交改动** · 从 `main` 新建分支，在 PR 中说明解决的问题、改动范围和验证结果。界面改动可附前后截图。
- **分享实验材料** · 请移除 API 密钥、设备口令、私钥和个人路径，检查抓包、配置文件与会话报告中是否含有敏感信息。只提交有权公开的材料。
