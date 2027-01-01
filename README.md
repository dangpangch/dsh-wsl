# dsh-desktop-wsl

让 DSH Desktop 的现有远端工作区流程把 **WSL2 发行版当作执行主机**。用户选择 WSL 主机和 Linux 目录后，DSH 的文件与命令工具在该 WSL 中运行；Agent、会话和模型凭据仍由 Windows 上的 DSH 管理。使用插件提供的 **WSL Agent 预设**新建会话后，模型可通过远程 Bash 直接运行 WSL 里的命令。

> 本实现采用“复用 DSH 执行主机”的路线，不采用 [早期设计](dsh-desktop-wsl-design.md)中的自研 provider/协议。决策记录见 [ADR 0001](docs/adr/0001-reuse-dsh-exec-host.md)，[ZCode 分析](zcode-remote-connection-analysis.md)保留为背景资料。

## 数据边界

| Windows DSH | WSL2 执行主机 |
|---|---|
| Agent、模型调用与凭据、会话、工具结果记录、设置、插件和日志 | 工作区文件、文件操作、命令进程及其环境、沙箱执行 |
| 为远端工作区创建的本机占位目录、DSH 自己的主机选择记录 | DSH 执行主机守护进程和仅含启动资料的缓存 |

这不是“全部数据留在 WSL”的方案。工具从 WSL 读到的内容会进入 Windows 的会话记录，模型凭据不会交给 WSL。插件也不会调用 WSL 中另外安装的 DSH。

## 前置条件

- Windows 上的 DSH Desktop `0.4.0-rc.2`。执行主机接口仍属 DSH 的实验能力，因此本插件精确限定该版本；DSH 升级后需要重新验证并发布匹配版本。
- 已启用 DSH 自带的远端工作区 bundle `@deepseek-ai/dsh-client-ui-exec-host`。它提供本插件依赖的 `execHosts` 服务和“添加其他机器上的文件夹”入口。该实验 bundle 在发行配置中默认关闭，且没有独立的 Plugins 卡片，必须按官方说明把它加入 Desktop profile 的 `dsh.profile.bundles`，并排在本插件之前。未启用时本插件会停在“等待依赖：execHosts”。
- 一个 WSL2 发行版，且默认用户可使用 `bash`；WSL1 不注册。
- 发行版默认用户的**登录环境 PATH** 中有 Linux 版 Node.js，版本满足 DSH 守护进程要求：`^24.22.3 || >=26.13.1`。已在 WSL 中验证官方 Node.js `24.22.3` 和 `26.13.1`。
- WSL 中安装 `bubblewrap`，使会话在“工作区内修改”或“只读”权限下也能执行受限命令；缺少时 DSH 会拒绝命令而不是解除限制。完全访问权限下可以直接执行命令。
- WSL 中安装 `ripgrep >= 14.0.0`，供 `glob`/`grep` 搜索工具使用。缺少时搜索工具会失败，但文件读写和 Bash 命令仍可用。
- 插件不自动安装 Node.js、ripgrep、bubblewrap 或项目工具（例如 Hugo）。这些只需在 WSL 中安装一次，之后所有 WSL 会话共享。

在 WSL 中检查：

```bash
wsl.exe -d debian -- bash -lc 'type -P node; node --version; type -P rg; rg --version'
```

不要把 Windows 的 `node.exe` 放到 WSL 的 PATH 前面。插件会拒绝报告 `platform=win32` 的互操作 Node.js，因为 Linux 守护进程路径和文件语义必须由 Linux 进程处理。

## 安装与启用

Desktop profile 的 bundle 顺序应包含以下两项，`@deepseek-ai/dsh-client-ui-exec-host` 是随 DSH 提供的包，不需要下载：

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

然后在 DSH Desktop 的 **Plugins** 页面使用本地添加插件入口，选择本目录或由本目录打包出的插件包并启用。启用后不需要额外面板：

1. 打开 DSH 现有的“添加远端工作区”流程。可选择的执行主机中会出现 `WSL · <发行版名>`。
2. 选择主机，等待 DSH 打开它的执行主机连接并浏览 Linux 目录。
3. 选择目录后，DSH 会创建自己的本机占位目录并登记工作区。在该工作区新建会话时，把模式从“标准模式”切换为 **WSL**，再发送任务。该预设用可远程执行的 Bash 替代 Windows 本地的 PowerShell；文件与命令调用都会路由到 WSL。

连接的打开、复用、重连、取消与释放由 DSH 的 `execHosts` 和会话模型负责。插件不增加连接、断开或切换按钮，也不会自行终止 DSH 正在管理的连接。

Windows 的“标准模式”只提供 `pwsh`，而 `pwsh` 被 DSH 限定为本地工具，因此标准模式下的 WSL 会话不能执行命令。已经用标准模式创建的会话不会热切换到新预设，需要新建一个选择 **WSL** 的会话。

## 实现概览

- `src/discovery.js` 只调用 `wsl.exe --list --quiet` 和 `--list --verbose`，支持 UTF-8/UTF-16LE 输出。它不启动发行版；WSL2 过滤与稳定句柄在纯函数中完成。
- `src/registry.js` 把 WSL2 发行版注册为执行主机，每分钟刷新一次，并在发行版消失或插件卸载时只释放自己持有的注册。
- `src/transport.js` 实现 DSH 的 `ExecHostTransport.open`。Node、ripgrep 和登录环境的 `PATH` 由 WSL 默认用户的登录 shell 解析；守护进程通过 `/usr/bin/env PATH=<登录 PATH>` 启动，因此会话中的 Bash 能直接找到 `~/bin`、`~/.local/bin`、nvm 等用户环境安装的 Linux 命令。命令不把发行版名、路径或脚本拼进 shell 字符串。
- 守护进程来自固定版本的 `@deepseek-ai/dsh-exec-host`，文件、进程、沙箱、取消与帧协议全部复用 DSH。插件只负责把守护进程放进 WSL 的 `~/.dsh_desktop_wsl/exec-host/<sha256>/`、确认摘要并以 stdio 启动。这是插件在 WSL 中唯一会写入的目录树；兼容预加载模块也放在同一摘要目录中。
- bundle 的 `cordis.patch.yml` 还声明 Agent 预设 **WSL**（`preset-wsl` / `id: wsl`）：它沿用标准模式的文件、搜索、计划、子代理、网页等工具，但提供可绑定执行主机的 `dsh-tool-bash`，不提供只能本地运行的 `pwsh`。本地“标准模式”保持不变。
- 不新增监听端口，不传 Windows 模型密钥，不调用 `wsl --terminate` 或 `wsl --shutdown`，不删除工作区文件。关闭通道时先结束标准输入，宽限期后才终止插件自己启动的 `wsl.exe`。
- 插件没有自己的数据库、设置文件、工作区列表或会话归属记录。DSH 的注册表、会话和占位目录仍是唯一持久来源。

### Electron 与官方 Node.js 的序列化兼容

DSH Desktop 的 Host 运行在 Electron 中，当前其 V8 值序列化版本为 `16`；WSL 中官方 Node.js `24.22.3` 和 `26.13.1` 的版本为 `15`。DSH 守护进程协议使用 `node:v8`；当版本不同时，旧 Node.js 无法反序列化新版请求，即使协议载荷本身相同。

插件因此额外放置一个内容寻址的启动预加载模块，只在版本恰好相差 1 时，把 DSH 帧开头的版本字节朝旧解码器可读的方向转换。DSH 守护进程文件、DSH 协议与帧结构均不修改。版本相同则不加载；差异大于 1 时在启动前以 `EXEC_HOST_WSL_SERIALIZATION_INCOMPATIBLE` 拒绝，不尝试猜测兼容。

## 开发与测试

```powershell
npm install
npm run test:unit
npm pack --dry-run
```

单元测试覆盖 WSL 输出解析、注册协调、启动前检查、登录 PATH 传递、守护进程放置、V8 序列化兼容生成、命令参数与子进程关闭。真实 WSL 集成测试从 DSH 的 Electron 运行时启动，使用真实的 DSH `execHosts` 服务、真实守护进程和真实 WSL2，验证注册、握手、守护进程环境能找到 Linux 命令、bubblewrap 与 ripgrep 可用、在 WSL 写读文件、执行命令及释放资源：

```powershell
npm run test:integration
```

该命令需要从已设置 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR` 的 DSH 环境中运行。它默认使用 `debian` 发行版，可用 `DSH_WSL_TEST_DISTRO` 指定。测试只创建并删除自己位于 Linux `/tmp` 的临时目录，不修改 Windows 工作区。

本次开发在真实 Debian WSL2 上分别用官方 Node.js `24.22.3` 和 `26.13.1` 跑通了集成测试；实现时发现并处理了上述 V8 序列化版本差异。插件也已在 DSH Desktop `0.4.0-rc.2` 中通过 Plugins 页面安装并启用，桌面端显示“运行中”；在“添加其他机器上的文件夹”中实际列出了 `WSL · debian` 与 `WSL · fedora`。`fedora` 当时没有可用的 Node.js，因此会出现在主机列表中，但连接时会按前面的前置条件报告 Node.js 缺失。

在 Debian 的 `ferro` 工作区中，通过选择 **WSL** 预设新建会话后，远程 Agent 的 Bash 调用已实际返回 Linux 路径 `/home/pang/ws/hugo/ferro`，以及该 WSL 中的 Node `24.22.3`、npm `11.19.1`、Hugo `0.168.0 extended`、ripgrep `14.1.1` 和 git `2.47.3`。

## 已知边界

- 仅 Windows + WSL2；不连接 SSH、Docker 或远端 WSL。
- 只注册发行版默认用户，不支持在同一发行版内选择多个 Linux 用户。
- 远程 Bash 每次是一段独立、非交互的一击式命令，不提供持久 shell、PTY、即时流式输出或交互式初始化。它继承登录环境的 `PATH`，但不加载 alias 和 shell 函数；应使用实际可执行文件或通过 `bash -lc` 显式启动登录 shell。修改 PATH 的配置后重连 WSL 主机可刷新守护进程环境。
- 不自动部署 Node.js、ripgrep 或 bubblewrap，也不维护其升级。系统缺少可用沙箱运行器时，DSH 的受限执行策略会按既有语义拒绝，插件不降级为不受约束执行。
- 新建会话时必须选择 **WSL** 预设；本地“标准模式”有意保持不变，以免在 Windows 本地会话中暴露不合适的 Bash 工具。已存在的标准模式会话需要重新创建。
- 插件不管理 WSL 发行版的安装、升级或终止，也不清理他人的缓存。移除本插件不会自动删除 WSL 的 `~/.dsh_desktop_wsl/`，可自行删除；下次使用时插件会按内容摘要重新放置。旧版本曾使用的 `~/.cache/dsh/exec-host/wsl/` 已不再写入。
- 不在本地 provider 与 WSL provider 之间做切换事务，不迁移会话，也不执行 Windows/WSL 数据同步。会话和主机选择遵循当前 DSH 自身的行为。
