# dsh-desktop-wsl

让 DSH Desktop 通过自带的远端工作区流程，把 **WSL2 发行版当作执行主机**。工作区入口、侧栏、标题、主题、Agent 模式、模型调用、凭据和会话历史都由 Windows 上的 DSH Desktop 提供；WSL 只执行支持远端主机的文件、搜索和命令工具，以及它们使用的沙箱。

> 本插件不内嵌 WSL 的 DSH 页面，不增加第二个侧栏，不提供自定义 Agent 预设。WSL 里已安装 DSH 的会话、工作区、模型登录、插件和模式不会被读取或调用。设计依据见 [ADR 0001](docs/adr/0001-reuse-dsh-exec-host.md)。

## 能力与数据边界

| Windows DSH | WSL2 执行主机 |
|---|---|
| 原生侧栏、主题、工作区标题、模式选择、Agent、模型调用与凭据、会话与工具结果、插件和设置 | 工作区文件、文件操作、命令进程及其环境、沙箱执行 |
| 为远端工作区创建的本机占位目录、执行主机选择和会话记录 | DSH 执行主机守护进程和仅含启动资料的缓存 |

- WSL 工作区登记在 **DSH Desktop 原生侧栏**中，使用主题、组件和语言与桌面端一致。
- 工作区的显示标题会从默认目录名改为 `WSL/<工作区名>`，不增加第二位侧栏。
- 标准、极简、PTC、创造等内置模式保持原样，直接由 Windows DSH 提供；插件不新增或替换模式。对 WSL 工作区的会话，插件按 Agent 挂载 DSH 自带的 Linux `bash` 工具，并只在该 Agent 作用域隐藏本地专用 `pwsh`，因此命令通过 WSL 默认用户的 Bash 环境执行。
- WSL 中安装的 DSH 及其数据不参与这套流程。工具从 WSL 读到的内容仍会进入 Windows DSH 的会话记录；Windows 的模型凭据不会交给 WSL。

## 前置条件

- Windows 上的 DSH Desktop。当前插件以 **`0.4.0-rc.2`** 为开发和验证基线；`engines.dsh` 声明为 `^0.4.0-rc.2`，不再要求与某个精确版本相等。
- 已启用 DSH 自带的远端工作区 bundle `@deepseek-ai/dsh-client-ui-exec-host`。它提供 `execHosts` 服务和 **“添加其他机器上的文件夹”** 入口。该实验 bundle 默认关闭，且没有独立的 Plugins 卡片，必须按官方说明把它加入 Desktop profile 的 `dsh.profile.bundles`，并排在本插件之前。
- 一个 WSL2 发行版，且默认用户可使用 `bash`；WSL1 不注册。
- 发行版默认用户的**登录环境 PATH** 中有 Linux 版 Node.js，版本满足 DSH 守护进程要求：`^24.22.3 || >=26.13.1`。不要把 Windows 的 `node.exe` 放到 WSL 的 PATH 前面；插件会拒绝报告 `platform=win32` 的互操作 Node.js。
- WSL 中安装 `bubblewrap`，使“工作区内修改”或“只读”权限下的受限命令可以执行；缺少时 DSH 会按既有策略拒绝命令，而不是解除限制。完全访问权限下可以直接执行。
- WSL 中安装 `ripgrep >= 14.0.0`，供 `glob`/`grep` 搜索工具使用。缺少时搜索工具会失败，但文件读写仍可用。
- 插件不自动安装 Node.js、ripgrep、bubblewrap 或项目工具。这些只需在 WSL 中安装一次。

在 WSL 中检查：

```bash
wsl.exe -d debian -- bash -lc 'type -P node; node --version; type -P rg; rg --version'
```

## 安装与启用

Desktop profile 的 bundle 列表应包含以下两项，`@deepseek-ai/dsh-client-ui-exec-host` 随 DSH 提供，不需要下载：

```json
"dsh": {
  "profile": {
    "bundles": [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "@deepseek-ai/dsh-desktop-host",
      "@deepseek-ai/dsh-client-ui-exec-host",
      "dsh-desktop-wsl"
    ]
  }
}
```

然后在 DSH Desktop 的 **Plugins** 页面使用本地添加插件入口，选择本目录或本目录打包出的插件包并启用。插件不新增侧栏入口、页面或自己的工作区按钮。

## 使用流程

1. 打开 DSH 自带的 **“添加其他机器上的文件夹”** 流程。
2. 在已有的执行主机列表中选择 `WSL · <发行版名>`，等待 DSH 打开连接并浏览该 WSL 的 Linux 目录。
3. 选择目录并打开。DSH 自带的流程会创建本机占位目录，并把工作区登记到 **DSH Desktop 原生侧栏**。
4. 插件随后只把该 WSL 工作区的默认标题改成 `WSL/<工作区名>`。如果用户已经改成其他标题，或标题已经以 `WSL/` 开头，插件不会改写。
5. 在该工作区新建会话时，直接使用 DSH Desktop 的 **标准、极简、PTC、创造** 等内置模式。会话的模型调用、模式、凭据、插件和日志仍在 Windows DSH；文件、搜索、命令和沙箱由选定执行主机完成。会话会自动获得可用的 Linux `bash` 工具，不再暴露必然失败的本地 `pwsh`。

连接的打开、复用、重连、取消与释放由 DSH 的 `execHosts` 和会话模型负责。由于 DSH 会为每个工作区创建本机占位目录，**文件树、终端面板、差异面板和本机打开方式看到的仍是空的占位目录**；只有 Agent 的工具调用根据会话记录的执行主机路由到 WSL。

### 内置模式的执行语义

插件不修改 Windows 的四种内置模式，也不新增模式，因此模式仍然原样可用。每个模式里只有声明支持执行主机的工具会在 WSL 工作区运行：

- 文件、搜索等支持执行主机的工具以及 PTC 的嵌套工具调用，会路由到会话选定的 WSL 主机。
- 对目标为 WSL 执行主机的 Agent，插件按 Agent 挂载 DSH 自带的 `@deepseek-ai/dsh-tool-bash`，并在该 Agent 作用域隐藏本地专用的 `pwsh`。因此标准、极简、PTC、创造模式里的 shell 命令会使用 WSL 默认用户的 Linux Bash，而不是 Windows PowerShell。
- 本地 Windows 会话不受影响：它们仍使用原有的 `pwsh`，没有新增的 Linux Bash 工具。
- PTC 的 `run_code` 程序本身运行在 Windows，只有程序发出的、支持执行主机的工具调用继承 WSL 目标。
- 创造模式中的插件管理等能力仍作用于 Windows DSH。
- `bash` 每次是一段独立、非交互的命令，通过 WSL 默认用户登录环境的 `PATH` 启动。它复用 Linux Bash 和用户 PATH 中的可执行文件，但不加载交互式 shell 的 alias、函数或完整 `.bashrc` 状态。

### 标题同步

`cordis.patch.yml` 除执行主机插件行外，还插入一个只做标题装饰的 Host 行 `dsh-desktop-wsl/titles`：

- 它订阅 DSH 原生工作区投影，不向内置侧栏注册第二份数据。
- 它只读取 DSH 自带执行主机工作区存储中已有的 `<id>.json` 标记；只有标记中的 `host` 以本插件的句柄前缀 `dsh-desktop-wsl:` 开头时才处理。
- 只在工作区标题仍等于默认目录名时设置一次 `WSL/<目录名>`；同一工作区在一次插件生命周期内只处理一次，用户之后改名不会被覆盖。
- 工作区本身及标题仍只保存在 DSH 原生工作区注册表中，插件没有自己的工作区列表或会话数据库。

另有一个 Host 行 `dsh-desktop-wsl/bash`：

- 监听 Agent 创建事件，并对已有 Agent 做一次补挂载；仅在会话的工作目录主机句柄以 `dsh-desktop-wsl:` 开头时处理。
- 从运行中的 DSH 安装通过 Loader 加载 `@deepseek-ai/dsh-tool-bash`，将该工具和隐藏 `pwsh` 的限制都注册在该 Agent 自己的作用域，Agent 销毁或插件卸载时释放。
- 不修改内置模式或预设、模型、会话或任何 WSL 中已安装的 DSH 配置。

## 实现概览

- `src/core.js`：WSL 输出解码、发行版解析、稳定的执行主机句柄和 `WSL/` 标题规则。
- `src/discovery.js`：只调用 `wsl.exe --list --quiet` 和 `--list --verbose`，支持 UTF-8/UTF-16LE 输出，不启动发行版。
- `src/registry.js`：把 WSL2 发行版注册为执行主机，每分钟复核一次，并在发行版消失、变为 WSL1 或插件卸载时只释放自己持有的注册。
- `src/agent-shell.js`、`src/bash.js`：为 WSL 工作区的 Agent 挂载 DSH 自带的 Linux Bash 工具，并隐藏本地专用 `pwsh`；不修改内置模式。
- `src/transport.js`：实现 DSH 的 `ExecHostTransport.open`。Node、ripgrep 和登录环境的 `PATH` 由 WSL 默认用户的登录 shell 解析；守护进程以 `/usr/bin/env PATH=<登录 PATH>` 启动。WSL 中不拼接 shell 字符串来执行命令。
- `src/daemon-artifact.js`：从本插件固定依赖版本的 `@deepseek-ai/dsh-exec-host` 读取并校验守护进程产物，协议兼容由 DSH 的执行主机握手判断，不把 DSH Desktop 版本相等作为门槛。
- `src/workspace-titles.js`、`src/titles.js`：读取原生执行主机工作区标记，在原生工作区创建后设置一次 `WSL/` 显示标题。
- 守护进程只放在 WSL 的 `~/.dsh_desktop_wsl/exec-host/<sha256>/`，包括内容寻址的兼容预加载模块。它是插件在 WSL 中唯一会写入的目录树。
- 不新增监听端口，不启动或调用 WSL 中已安装的 DSH，不传 Windows 模型密钥，不调用 `wsl --terminate` 或 `wsl --shutdown`，不删除工作区文件。关闭通道时先结束标准输入，宽限期后才终止插件自己启动的 `wsl.exe`。
- 插件没有自己的数据库、设置文件或工作区归属记录。DSH 的注册表、会话和占位目录是唯一持久来源。

### Electron 与官方 Node.js 的序列化兼容

DSH Desktop 的 Host 运行在 Electron 中，当前其 V8 值序列化版本为 `16`；WSL 中官方 Node.js `24.22.3` 和 `26.13.1` 的版本为 `15`。DSH 守护进程协议使用 `node:v8`；版本不同时，旧 Node.js 不能反序列化新版请求，即使协议载荷相同。

插件因此额外放置一个内容寻址的启动预加载模块，只在版本恰好相差 1 时，把 DSH 帧开头的版本字节朝旧解码器可读的方向转换。DSH 守护进程文件、DSH 协议和帧结构均不修改。版本相同则不加载；差异大于 1 时在启动前以 `EXEC_HOST_WSL_SERIALIZATION_INCOMPATIBLE` 拒绝，不猜测兼容。

## 开发与测试

```powershell
npm install
npm run test:unit
npm pack --dry-run
```

单元测试覆盖 WSL 输出解析、原生工作区标题同步、按 Agent 的 Linux Bash 挂载与回退、注册协调、启动前检查、登录 PATH 传递、守护进程放置、V8 序列化兼容、命令参数与子进程关闭。

真实 WSL 集成测试使用 DSH 的 Electron 运行时、真实 `execHosts`、真实守护进程和真实 WSL2，验证注册、握手、守护进程环境能找到 Linux 命令、bubblewrap 与 ripgrep 可用、在 WSL 写读文件、执行命令及释放资源：

```powershell
npm run test:integration
```

该命令需要从已设置 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR` 的 DSH 环境中运行。它默认使用 `debian` 发行版，可用 `DSH_WSL_TEST_DISTRO` 指定。测试只创建并删除自己位于 Linux `/tmp` 的临时目录，不修改 Windows 工作区。

## 已知边界

- 仅 Windows + WSL2；不连接 SSH、Docker 或远端 WSL。
- 只注册发行版默认用户，不支持在同一发行版内选择多个 Linux 用户。
- **WSL DSH 数据不参与**：WSL 中已安装 DSH 的会话历史、工作区列表、模型登录、插件和 Agent 模式不会出现在 Windows 桌面端。需要该能力时不能靠纯插件直接实现，必须由 DSH 自身提供跨 Host 的原生会话接入。
- 工作区标题只自动添加一次 `WSL/` 前缀，不覆盖用户自定义标题；由于工作区只是本机占位目录，原生文件树、终端和差异面板不会显示 WSL 文件。
- 不新增模式：插件只在 WSL 会话的 Agent 作用域挂载 Linux Bash 并隐藏 `pwsh`。PTC 的程序代码本身仍在 Windows 运行，只有嵌套工具调用走 WSL；其他本地专用工具若出现在自定义组合中仍需由组合自行适配。
- 远程 Bash 若由组合提供，每次是一段独立、非交互的一击式命令，不提供持久 shell、PTY、即时流式输出或交互式初始化；它继承登录环境 PATH，但不加载 alias 和 shell 函数。
- 不自动部署 Node.js、ripgrep 或 bubblewrap，也不维护其升级。缺少沙箱运行器时，受限执行会按 DSH 既有语义拒绝。
- 插件不管理 WSL 发行版的安装、升级或终止，也不清理他人的缓存。移除本插件不会删除 WSL 的 `~/.dsh_desktop_wsl/`；下次使用时插件会按内容摘要重新放置。
