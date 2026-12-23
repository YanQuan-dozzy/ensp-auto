<h1 align="center">
  <img src=".github/assets/header.svg" width="100%" alt="eNSPAuto">
</h1>

<p align="center"><strong>面向 eNSP 网络实验的 AI 工作台</strong><br>
用自然语言描述目标，让 AI 配置设备、验证连通性并生成实验报告。</p>

<p align="center">
  <a href="https://github.com/YanQuan-dozzy/ensp-auto/releases/latest"><strong>下载 Windows 版</strong></a> ·
  <a href="#第一个实验">入门实验</a> ·
  <a href="#常见问题">FAQ</a> ·
  <a href="#从源码运行">开发</a> ·
  <a href="LICENSE">MIT</a>
</p>

[![eNSPAuto 工作台，左侧为设备列表，中间为七节点拓扑，右侧为 AI 给出的 OSPF 地址规划与验证步骤](.github/assets/workbench.png)](.github/assets/workbench.png)

<p align="center"><sub>界面示例 · 使用演示数据规划 PC1 与 PC2 之间的 OSPF 路由</sub></p>

## 下载与准备

在 Windows x64 上先安装华为 eNSP 模拟器，再从 [GitHub Releases](https://github.com/YanQuan-dozzy/ensp-auto/releases/latest) 下载 eNSPAuto。两种版本均无需另装 Node.js 或 Python。

- **安装版** `*-x64-setup.exe` 适合日常使用，可选择安装目录并创建快捷方式。
- **便携版** `*-x64.exe` 适合临时实验，双击即可启动。

打开 **设置 → 模型**，选择或添加模型，填写 API 密钥并点击 **保存模型**。可在列表中测试连接，再从对话框下方选中该模型。支持 DeepSeek、智谱、通义千问、OpenAI、Anthropic、Google 及自定义 OpenAI 兼容端点。

> [!TIP]
> 没有 API 密钥也可以扫描本机设备、使用终端和查看拓扑。此时 AI 面板使用 `mock` 脚本演示，无法根据任意指令生成实验方案。

## 第一个实验

**让两台路由器互相访问对方的回环地址。** 这个实验使用内置的[静态路由互通模板](src/main/core/lab/templates.ts)，只需两台空白路由器和一条链路。

1. 在 eNSP 中添加两台 AR2220，将两端的 `GE0/0/0` 直连，启动设备并等待控制台就绪。
2. 在工作台左侧点击 **扫描设备**，按控制台端口核对并连接这两台路由器。记下它们在设备列表中的名称。
3. 在右侧输入框开启 **计划**，把下面的 AR1、AR2 换成实际设备名后发送。

```text
使用静态路由模板 static-route-basic。
AR1 对应 r1，AR2 对应 r2。
先检查两端 GE0/0/0 的状态和配置。
如果接口已有地址，停下来告诉我。
否则列出地址、下一跳和验证步骤。
执行后给出两端的路由和双向 ping 结果。
```

在 **方案评审** 中对照下表确认设备和地址，匹配后选择 **批准并执行**。如果只想看方案，选择 **不执行，结束**。

| 核对项 | r1 | r2 |
| --- | --- | --- |
| GE0/0/0 | `10.0.12.1/24` | `10.0.12.2/24` |
| LoopBack0 | `1.1.1.1/32` | `2.2.2.2/32` |
| 目标前缀 | `2.2.2.2/32` | `1.1.1.1/32` |
| 下一跳 | `10.0.12.2` | `10.0.12.1` |

**怎样算跑通？** 展开工具回显，确认两端路由表都有上表中的目标和下一跳，且 r1 能 ping 通 `2.2.2.2`、r2 能 ping 通 `1.1.1.1`。完成后，在 AI 面板的 **历史** 中导出 Markdown 或 JSON 报告。

## 还能做什么

在 **拓扑画布** 导入 `.topo` 工程文件，或让 AI 从 LLDP 邻居推导链路。你可以手动补齐缺失的节点，再使用自动布局整理画布。实验过程中可以随时中断代理，展开工具调用查看原始回显。

- **核对接线** · “对照导入的拓扑和 LLDP 邻居，列出两边不一致的端口。”
- **排查 OSPF** · “AR2 和 AR3 没有建立邻居。只读检查接口地址、区域和邻居状态，引用回显解释原因。”
- **复盘变更** · “对比本次实验前的快照，按设备列出新增和删除的配置行。”
- **准备实验课** · “根据当前拓扑生成实验手册，包含地址规划、操作步骤和验收清单。”

另有 **RIP 三路由互通、NAT Easy IP、双链路聚合** 三个内置模板。也可以按任务配置 VLAN、DHCP、ACL/NAT 等，或结合 Wireshark 抓包、截图和日志排查问题。

<details>
<summary><strong>扩展工作台 · 模型、技能与 MCP</strong></summary>

- 每个模型档案独立保存端点、密钥和参数。切换模型时，请确认当前档案已配置密钥。
- 在 **技能** 页管理内置技能，或导入本地技能，复用实验规范与操作步骤。
- 在 **设置 → 集成** 启用 MCP 服务后，本机客户端可通过 Streamable HTTP 访问内置工具。默认地址为 `http://127.0.0.1:49150/mcp`。服务默认关闭，开放的工具包含写操作。
- 工作台也能作为 MCP 客户端接入外部工具。可在 **设置 → 权限与审批** 要求每次调用都由人工确认。

</details>

## 变更与数据安全

- **先审阅再执行。** 开启「计划」后，代理在批准前只能调用只读工具。常规执行模式下，普通配置变更可以直接下发。建议保留 **设置 → 权限与审批 → 危险操作需人工确认** 的默认设置。
- **失败时先看差异。** [配置工具](src/main/tools/config.ts)默认先采集快照，再逐条下发。`apply_config` 遇到命令失败会停止，已生效的命令不会自动撤销。先对比变更前的完整快照，再决定修正或恢复，最后重新验证。
- **控制连接范围。** 设备扫描仅访问本机 `127.0.0.1`。SSH 连接使用手动指定的主机，请只连接获授权的实验设备。
- **保护实验数据。** 使用远程模型时，提示词、设备回显和选用的附件内容可能发往所选服务。请先脱敏。API 密钥与已保存的 SSH 凭据优先使用系统加密，系统加密不可用时会[退回可逆的 Base64 编码](src/main/settings/secretCodec.ts)。请勿公开应用数据目录。

## 常见问题

<details>
<summary><strong>设备已经启动，为什么列表还是空的？</strong></summary>

先确认 eNSP 中能打开目标设备的控制台。对照设备的 Telnet 端口调整左侧扫描范围（默认 `2000–2050`），再点 **扫描设备**。如果工作台找不到模拟器，打开 **设置 → 环境诊断** 指定 eNSP 路径。

</details>

<details>
<summary><strong>已填密钥，为什么仍在演示模式或模型请求失败？</strong></summary>

检查对话框下方选中的模型是否就是保存密钥的档案。在 **设置 → 模型** 中测试该档案，再核对端点和模型名称。测试会向所选服务发出一次真实请求。

</details>

<details>
<summary><strong>静态路由已经下发，为什么 ping 不通？</strong></summary>

先确认两端的直连接口都已启用、地址在同一网段，并能互相 ping 通对端的直连接口。再检查两端的回环地址和路由表，逐项核对目的前缀、掩码与下一跳。请同时检查回程路由。

</details>

## 从源码运行

在 Windows 上准备 Git、Node.js（推荐 24）和 npm。在 PowerShell 中运行以下命令。

```powershell
git clone https://github.com/YanQuan-dozzy/ensp-auto.git
Set-Location ensp-auto
.\start.cmd --visible
```

启动脚本会按需安装依赖，在构建产物缺失或源码更新时重新构建，然后启动应用。日常可直接双击 `start.cmd`。需要热更新时，使用 `.\start.cmd --dev --visible`。

- [开发与贡献指南](CONTRIBUTING.md) · 代码结构、测试、打包和提交说明
- [提交问题](https://github.com/YanQuan-dozzy/ensp-auto/issues) · 请附版本、复现步骤和脱敏后的关键回显

## 开源许可

eNSPAuto 采用 [MIT License](LICENSE)。分发本项目的副本或实质性部分时，请保留版权声明和许可声明。华为 eNSP 模拟器和第三方组件各自适用原有许可。

Copyright © 2026 ensp-auto team
