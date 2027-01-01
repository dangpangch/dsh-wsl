# ADR 0001：复用 DSH 执行主机，把 WSL 作为原生工作区的执行目标

- 状态：已采用
- 日期：2027-01-01
- 开发基线：DSH `0.4.0-rc.2`

## 背景

目标是让 DSH Desktop 用户在现有界面中打开并处理 WSL 工作区，同时保留 DSH 自己的 Agent 模式、模型登录、会话和插件。曾评估过在桌面主面板内嵌 WSL 已安装 DSH 的 `dsh web` 界面、由回环代理隔离来源与 Cookie 的方案；该方案会出现第二套侧栏、使用 WSL 自己的主题，并且需要实例常驻、令牌保存和页面嵌入兼容层。还评估过让 Windows 原生界面直接消费另一套完整 WSL DSH Host 的会话；DSH 当前没有供第三方插件使用的多 Host 原生客户端接缝，做到这一点需要修改 Desktop/核心。

当前版本的 DSH 已提供执行主机能力：`execHosts` 注册远端执行主机，`exec-host-policy` 为会话记录选定的主机，`@deepseek-ai/dsh-client-ui-exec-host` 提供“添加其他机器上的文件夹”流程和原生侧栏工作区。该路线不需要第二套界面或数据源。

## 决策

1. 插件是一个 DSH Host bundle，只发现 WSL2 发行版、通过 `execHosts` 注册执行主机，并实现把 DSH 执行守护进程放入 WSL 的传输。
2. 继续使用 DSH 自带的 `@deepseek-ai/dsh-client-ui-exec-host` 作为唯一工作区入口：用户选择 WSL 主机和 Linux 目录，DSH 将工作区登记到原生侧栏。插件不新增侧栏、页面、工作区按钮或工作区存储。
3. 执行守护进程来自本插件固定依赖版本 `@deepseek-ai/dsh-exec-host` 的产物，按内容摘要放在 WSL 的 `~/.dsh_desktop_wsl/exec-host/<sha256>/`，通过 stdio 启动。文件、命令、沙箱、取消和帧协议复用 DSH；插件不修改 DSH 守护进程。
4. 不新增或替换 Agent 模式。Windows DSH 的标准、极简、PTC、创造等内置模式原样使用；对会话记录选定 WSL 执行主机的 Agent，插件按 Agent 作用域挂载 DSH 自带的 Linux `bash` 工具（`@deepseek-ai/dsh-tool-bash`），并只在该 Agent 作用域隐藏本地专用 `pwsh`。命令通过 WSL 默认用户的 Linux Bash 和执行守护进程环境运行；Windows 本地会话保留原有 `pwsh`。PTC 的程序代码仍在 Windows 运行，只有支持执行主机的嵌套工具调用继承 WSL 目标。
5. 不内嵌 WSL 的 `dsh web`，不实现回环反向代理、实例常驻、实例归属文件或登录链接保存，也不启动、停止或调用 WSL 中已安装的 DSH。WSL 中的 DSH 数据不参与 Windows 的会话和设置。
6. 工作区显示标题由独立的 Host 行 `dsh-desktop-wsl/titles` 装饰：读取 DSH 自带执行主机工作区存储中已有的 `<id>.json` 标记，仅对标记主机句柄以 `dsh-desktop-wsl:` 开头、且标题仍为默认目录名的工作区设置一次 `WSL/<目录名>`。标题仍存储在 DSH 原生工作区注册表中；用户自定义标题不被覆盖。
7. 当前以 DSH `0.4.0-rc.2` 为开发和验证基线。`engines.dsh` 使用兼容范围 `^0.4.0-rc.2`，不把版本相等作为硬拒绝条件；运行时依赖 `@deepseek-ai/dsh-exec-host` 固定为已打包并验证的构建，执行主机握手负责判断守护进程协议是否兼容。
8. 首版只支持 Windows 与 WSL2 默认用户；WSL 默认用户的登录环境需提供满足守护进程要求的 Linux Node.js、ripgrep 和 bubblewrap。插件不自动部署这些运行时。
9. Bash 工具实现从运行中的 DSH 安装解析，不在插件内复制一份 `dsh-tool-bash`。挂载以 Agent 的所有权为边界：Agent 销毁或插件卸载时撤销工具和 `pwsh` 限制；已有 WSL Agent 在插件加载时补挂载，使已停止的会话在下一轮也能使用 Linux Bash。

## 后果

优点：

- 界面、主题、组件和侧栏全部来自 Windows DSH；没有第二套网页界面或第二份数据。
- 工作区和会话仍由 DSH 原生模型管理；插件不新增持久状态。
- 连接、复用、重连、取消和沙箱策略沿用 DSH 的统一实现。
- 没有新增监听端口，也不向 WSL 暴露 Windows 模型凭据。

代价和限制：

- WSL DSH 的会话、模式、插件登录和历史不可用。这不是实现细节，而是纯插件执行主机路线的产品边界；要使用这些数据需要 DSH 核心提供原生跨 Host 会话能力。
- 只有支持执行主机的工具在 WSL 工作区运行；插件只补挂载 Linux Bash 并隐藏 `pwsh`，不添加自定义 WSL 预设。PTC 程序代码本身仍在 Windows 运行。
- 原生文件树、终端、差异面板与本机打开方式仍指向空的占位目录；只有 Agent 的工具调用走 WSL。
- 执行主机接口在 DSH 中仍是实验能力，升级后需要重新做兼容验证；声明范围不代表所有该范围内版本都已实测。
- 执行通道依赖 Node.js 的 V8 序列化格式；遇到一个版本的格式差异时由内容寻址预加载模块桥接，更大差异明确拒绝。

## 已否决的备选方案

- **桌面内嵌 WSL DSH 官方网页**：会出现两套导航与主题，需要隔离代理与 Cookie 处理，不是 DSH 原生侧栏体验，也被本次产品要求否决。
- **Windows 原生界面直接聚合 Windows 与 WSL 两套 DSH Host 的会话**：最接近“UI 全在 Windows、会话由 WSL 提供”，但当前插件接缝不支持替换会话数据来源，需要修改 Desktop/核心；在“坚持纯插件”的约束下不可行。
- **自研 WSL fs/子进程/沙箱 provider 与独立 helper 协议**：重复实现 DSH 执行主机已有能力，维护和兼容风险更高。
- **在 `dsh web` 外再包一个常驻管理器并复用页面**：需要记录进程身份和敏感令牌，无法保证无第二侧栏，已否决。
