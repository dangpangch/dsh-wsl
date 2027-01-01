# ADR 0001：复用 DSH 执行主机，而不是自研 WSL 数据面

- 状态：已采用
- 日期：2027-01-01
- 适用版本：DSH `0.4.0-rc.2`

## 背景

最初的目标是“打开 WSL 工作区、调用 WSL 中安装的 DSH，并将数据留在 WSL”。仓库中的早期设计选择在 Windows Harness 内自研 WSL 的 `fs`、`subprocess`、`sandbox` provider、helper 协议、工作区注册表和跨目标切换事务；ZCode 分析则展示了另一种完整方案：在远端部署并启动完整 server，再把服务桥回桌面。

对当前 DSH 的检查表明：

- `execHosts` 已经提供远端执行主机注册、连接打开与复用、断连后重连、调用不重放、取消、文件操作、进程执行和沙箱约束。
- `execHostOption` 已经提供选择执行主机、浏览远端目录、创建本机占位目录并登记工作区的产品流程。
- 工作区与会话模型已经保存主机选择；不同的 DSH 版本继续维护这些语义时，不应由第三方插件再建一份。
- DSH 暂时没有让插件把另一个 DSH 地址加载为本机页面的稳定接缝；完整 WSL DSH 只能作为外部浏览器界面，不能获得相同的 Windows 桌面整合。

## 决策

选择“Windows DSH + 复用执行主机”：

1. 插件是一个 Host-only DSH bundle，只做 WSL2 发行版发现、`execHosts.register` 和执行主机传输。
2. 传输只通过 `wsl.exe --exec` 启动 DSH 现有守护进程并返回 stdio 字节通道。守护进程文件、协议、文件与进程语义、取消、沙箱和连接生命周期均由 DSH 提供。
3. 不实现自己的 provider、RPC 帧协议、活跃目标或代际、切换事务、会话归属、UNC 投影路径或工作区数据库。
4. 会话、模型调用、模型凭据和工具结果记录留在 Windows；权威工作区文件、进程和沙箱在 WSL。这个数据边界与最初“全部数据留在 WSL”不同，是有意接受的取舍。
5. 首版要求 WSL 默认用户的登录 PATH 提供满足守护进程要求的 Linux 官方 Node.js。插件不部署第二套运行时或 ripgrep。
6. 守护进程产物固定为与 DSH 同版本的 `@deepseek-ai/dsh-exec-host`，在 WSL 用户主目录的 `~/.dsh_desktop_wsl/exec-host/<sha256>/` 中按内容摘要放置；兼容预加载模块也位于同一目录树。插件在 WSL 中不写入该目录树之外的位置，不修改 DSH 安装或 WSL DSH profile。
7. 安装时须先启用 DSH 随附的实验 bundle `@deepseek-ai/dsh-client-ui-exec-host`。它提供 `execHosts`、`execHostPolicy` 与 `execHostOption` 服务以及远端工作区界面；该 bundle 默认关闭且无 Plugins 卡片，需要在 Desktop profile 的 `dsh.profile.bundles` 中显式列出。本插件不重复定义这些服务。
8. Windows 的标准 Agent 预设只提供本地专用的 `pwsh`，不能执行 WSL 命令。插件在自己的 bundle 中增加独立的 `WSL` 预设，用 DSH 自带、支持执行主机的 `dsh-tool-bash` 替换 `pwsh`，不修改标准预设。创建 WSL 工作区会话时需选择此预设；已存在的标准预设会话不会热切换。
9. WSL 守护进程继承默认用户登录环境的 `PATH`，不仅继承基础 PATH，使 `~/bin`、`~/.local/bin`、nvm 等用户级命令可直接由远程 Bash 使用。每次命令仍是非交互的一击式 Bash，不加载 alias 或 shell 函数；首次使用前须在 WSL 安装兼容的 Node.js、bubblewrap 与 ripgrep。

## 实现中确认的兼容性事实

DSH Desktop 的 Host 运行在 Electron 中，其 `node:v8` 值序列化版本为 `16`。官方 Linux Node.js `24.22.3` 和 `26.13.1` 的版本为 `15`；两者的基本值序列化只有格式头的一个字节不同，DSH 的协议载荷在该版本差下可互相读取。新版 Electron 能读旧版 Node 的帧，旧版 Node 不能读 Electron 的帧。

传输因此只对“Host 比 WSL Node 新一个版本”的帧头做转换，生成独立的预加载模块并放到内容寻址缓存中。它不修改 DSH 守护进程产物或 DSH 协议。版本相同时不加载；差值大于 1 时明确拒绝连接。该行为已用真实 DSH `execHosts` 与真实 WSL2 进程做端到端验证。

## 后果

优点：

- 核心语义由 DSH 维护，插件没有会话、工作区或工具输出的第二份持久状态。
- 用户仍使用 DSH 现有界面和远端工作区流程；不需要浏览器切换或第二套 DSH。
- 失败恢复、取消和沙箱按 DSH 的统一策略处理；插件不自动重放调用。
- 没有新增网络监听，也没有自己实现进程间协议。

代价与限制：

- 依赖 DSH 当前仍是实验性的执行主机接口；`engines.dsh` 因此固定为已验证版本，升级必须重新测试。
- 无法提供 ZCode 那样把完整服务、插件和 Agent 全部放到远端的能力；工具结果仍写入 Windows 会话。
- 需要 WSL 中已安装兼容 Node.js。首版不像 ZCode 那样自动部署运行时，也没有自动部署 ripgrep。
- 插件不拥有连接与空闲回收策略，无法提供 ZCode 式的自定义空闲 TTL、代际回收或显式切换事务；这些要么由 DSH 提供，要么不在范围内。
- Electron V8 与官方 Node.js 的值序列化版本差是当前上游组合的真实风险；兼容层不能替更大的版本差异兜底。

## 被否决的备选方案

- **在 WSL 运行完整 DSH，由 Windows 浏览器访问**：能满足数据全部留在 WSL，但缺少当前桌面内的原生整合，且引入第二个完整 DSH 实例和浏览器界面。这是原目标更接近的路线，但没有采用。
- **按早期设计自研完整 WSL 数据面**：重复实现 DSH 已经提供的文件、进程、沙箱、协议和生命周期，范围与维护风险显著更大。
- **直接搬用 ZCode**：ZCode 的完整 server、服务覆盖、连接注册和语义恢复模型针对其产品结构；在 DSH 上复制会造成两套状态与重叠职责，只能借鉴其进程所有权、失败不重放和部署校验经验。
