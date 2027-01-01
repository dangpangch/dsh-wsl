# ZCode 远程连接设计解析

> 源码位置：`D:/workspace/dsh/dsh-wsl/ZCode-main`
> 涉及包：`packages/rpc`、`packages/server/src/remote`、`packages/client`、`packages/desktop`、`packages/shared/src/zcode-protocol-v4`

## 0. 一句话结论

ZCode 的远程能力不是"把本地 RPC 直接架到 TCP 上"，而是**把远端当作一个需要先部署、再以 stdio 为传输通道拉起的独立 server 进程**：
`IRemoteBackend（SSH/WSL/Docker）→ 探测环境 → 部署 ~/.zcode/server → exec 启动 → 行协议握手 → stdio 包装成 ISocket → SocketProtocol → ChannelClient → 类型安全的服务代理`。
`packages/rpc` 里另有一套 VS Code 风格的 `RemoteAuthorityResolver / PersistentProtocol / URI 转换` 抽象，属于框架能力与教学示例，**当前生产远程链路并未使用 PersistentProtocol**（全仓 grep 只在 rpc 内部和注释里出现）。

---

## 1. 三层"远程"概念，先分清

| 层面 | 代码位置 | 作用 |
|---|---|---|
| A. RPC 框架的 Remote 层 | `packages/rpc/src/remote.ts`、`persistent-protocol.ts` | authority 解析、socket 工厂、URI 转换、ACK/重放/重连的可靠协议 |
| B. 生产远程工作区 | `packages/server/src/remote/*` + `packages/server/src/entry-stdio.ts` + 桌面 Host | SSH / WSL / Docker 连接远端机器，部署并拉起 `zcode-server`，把远端服务桥回本地 |
| C. 浏览器远程访问 | `packages/server/src/http.ts` + `packages/client/src/websocket.ts` | 浏览器通过 HTTP/WebSocket 连到某个 server（可以是本机，也可以是"由 server 再去连的第三台机器"） |

三者共用同一套 RPC 内核，但**连接建立方式、可靠性策略完全不同**。

---

## 2. RPC 内核：六层"腰部"设计

`packages/rpc/src/index.ts` 自己画了分层图，从底到顶：

1. **Layer 0 基础设施**：`Event / Emitter / DisposableStore / VSBuffer / CancellationToken`
2. **Layer 1 序列化**：VQL + 类型标签（`serialize` / `deserialize`）
3. **Layer 2 传输协议**：`IMessagePassingProtocol { send, onMessage, drain? }`、`ISocket`、`ChunkStream`、`SocketProtocol`、`MessagePortProtocol`
4. **Layer 3 通道 RPC**：`ChannelServer / ChannelClient` 的 `call / listen`
5. **Layer 4 连接管理**：`IPCServer(1:N)`、`IPCClient(1:1 双向)`
6. **Layer 5 服务代理**：`ProxyChannel.fromService / toService`
7. **Layer 6 Remote**：`RemoteAuthorityResolver → SocketFactory → PersistentProtocol → IPCClient`

关键抽象是 **`IMessagePassingProtocol`（腰部）**：上层 Channel RPC 完全不知道底层是 Electron IPC、MessagePort、WebSocket 还是 stdio；只要实现 `send / onMessage` 就能接入。

`ISocket` 进一步把"流式字节传输"统一成 `onData / onClose / onEnd / write / end / drain / dispose`，这也是后面 stdio、Node WebSocket、浏览器 WebSocket 三种传输能共用一个 `SocketProtocol` 的原因。

**帧与分片**：`SocketProtocol` / `PersistentProtocol` 在 payload 外加固定 13 字节帧头（type:1 + id:4 + ack:4 + length:4）。`ChunkStream` 先 `peek` 头部判断整帧到齐再消费，避免"头被吃掉、body 永远等不到"的经典粘包 bug。

**ProxyChannel**：约定 `on*` 为事件、`onDynamic*` 为动态事件、其余方法为 RPC；事件在服务端做 buffer，订阅晚到也不丢；客户端用 ES6 Proxy 拦截属性访问，像调本地方法一样调远端 service。新增服务只需在 `RemoteServiceAccess` 加一个 getter。

### 2.1 框架层 Remote 抽象（`rpc/src/remote.ts`）

- `RemoteConnectionType`: `WebSocket(0)` / `Managed(1)`，对应 `WebSocketRemoteConnection(host, port)`、`ManagedRemoteConnection(id)`（托管连接，如 tunnel）。
- `IRemoteAuthorityResolver.resolve(authority)` → `ResolvedAuthority { authority, connectTo, connectionToken }`；`RemoteAuthorityResolverService` 用 `authority` 中 `+` 前的类型（`ssh+myserver → ssh`）路由到对应 resolver。
- `ISocketFactory.supports / connect`，`RemoteSocketFactoryService` 按 `RemoteConnectionType` 注册多个策略工厂。
- `createURITransformer(authority)`：客户端 `vscode-remote://authority/path` ↔ 服务端 `file:///path`；本地 `file://` ↔ `vscode-local://`，防止两端路径语义混淆。
- `RemoteAgentConnection` 串起生命周期：解析 → 建 socket（query 带 `token=`）→ `PersistentProtocol` → `IPCClient`；socket 关闭后按 `[0,5,5,10,10,10,10,10,30]` 秒退避重连，`replaceSocket()` 重放未 ACK 消息。

### 2.2 PersistentProtocol：传输级可靠层（生产链路未启用）

- ACK 队列：每条消息带自增 id 与入队时间；**重放缓冲 8MiB / 宽限窗 45s**，越界即 `abandonSession()` 主动 Disconnect，不无界堆内存。
- 心跳 5s；20s 无 ACK 触发 `onSocketClose`。
- 拥塞信号：未 ACK 字节高水位 1MiB / 低水位 1/4，边沿触发 `onSaturated / onDrained`，供上层暂停 drain。
- **有界重放**是这套协议最值得注意的取舍：断线重连能补发，但补不了就放弃会话，交给上层语义恢复。

---

## 3. 生产远程链路：`IRemoteBackend` + `connectRemote`

### 3.1 统一抽象（`server/src/remote/backend.ts`）

```ts
interface IRemoteBackend {
  detect(): Promise<{ platform: string; arch: string }>;
  upload(localPath: string, remotePath: string, opts?): Promise<void>;
  exec(command: string): Promise<StdioStream>;   // { stdin, stdout, stderr, onClose }
  exists(remotePath: string): Promise<boolean>;
  readFile(remotePath: string): Promise<string>;
  // 可选能力（按 kind 差异补充，不污染主接口）
  resolveRuntimeProxy?(proxyUrl: string): Promise<string>;  // 仅 WSL
  disposeAndWait?(): Promise<void>;                          // 可等待的进程回收
  onDidDisconnect?: Event<RemoteDisconnectEvent>;             // 半开连接补偿
}
```

`createRemoteBackend(target)` 按 `RemoteTarget.kind`（`ssh | wsl | docker`，zod discriminated union 校验）动态 import 对应实现；SSH 的私钥文件在这里读取并做 `~` 展开。**后端只负责"怎么在远端执行命令/传文件"，不关心 RPC。**

### 3.2 `connectRemote()` 五步（`server/src/remote/connect.ts`）

1. `backend.detect()` → `uname -s` / `uname -m` / `/proc/sys/kernel/ostype` 兜底；`assertSupportedRemoteEnvironment` 集中拒绝 Windows 远端（当前只支持 POSIX shell）。
2. `resolveRemoteRuntimeNetwork`：只有 WSL backend 实现，把 loopback 代理经 WSL 网关探测改写成可达地址；失败回退原值，不阻断连接。
3. `deployServer()`（可 `skipDeploy`）：部署 Node 运行时、server bundle、node-pty、agent/tools 等。
4. `backend.exec(启动命令)`：`SERVICE_AUTHORITY_MODE="desktop-attached-remote" ZCODE_SERVER_RUNTIME_ROOT="$HOME/.zcode/server" <白名单 env> ~/.zcode/server/node ~/.zcode/server/zcode-server.cjs`；远端 stderr 全部转发到宿主 console（`[remote] ...`）。
5. 握手 → 包装通道：
   - `performHandshake(stream, clientId, 10s)`：逐行读 stdout，**跳过 SSH banner / motd**，直到解析出 `{"type":"zcode-hello", version, platform, arch, pid}` 的行，回写 `{"type":"zcode-hello-ack", version, clientId}`；握手后剩余字节 `unshift` 回 stdout 再交给 RPC。
   - 失败诊断会带 exitCode、stderr、stdout 尾部（各截断到 2048 字符），避免只报"握手关闭"。
   - `wrapStdioStream(stream)` → `ISocket` → `new SocketProtocol(socket)` → `new ChannelClient(protocol)` → `new RemoteServiceAccess(client)`。

**远端 server 侧对应实现（`entry-stdio.ts`）**：
- stdio 模式下 **stdout 只能承载 RPC 帧**，入口统一把 `console.log/info/warn/debug` 重定向到 stderr；
- 启动先写 `zcode-hello` 一行，再等 `hello-ack`（10s 超时）；
- 之后创建 `ServiceCollection`、`createStdioServer`、注册进程生命周期（退出前 `disposeServiceResourcesAndWait(services)`，并特意在信号监听之后才打印 "stdio mode ready"，防止 SIGHUP 绕过 Agent 清理）。

### 3.3 终止与取消语义

- `signal: AbortSignal` 贯穿 detect/deploy/upload：取消时 `disposeBackendOnce()`（幂等）并让等待方立刻失败；连接已建立但已 aborted 则 `connection.dispose()`。
- `RemoteConnection.disposeAndWait()`：同步关闭 stdin（让远端 stdio server 立刻收 EOF）→ 等远端子进程关闭（默认 5s）→ 再等 backend 回收。
- 半开连接补偿：`backend.onDidDisconnect` 与 `stream.onClose` 汇总到同一个 `reportRemoteClose(code)`，backend 断连固定上报 `-1`，避免 SSH keepalive 断了但 stdio 不 close 时 UI 一直挂起。

### 3.4 三个 Backend 的差异处理

| | SSH (`ssh-backend.ts`) | WSL (`wsl-backend.ts`) | Docker (`docker-backend.ts`) |
|---|---|---|---|
| 传输 | `ssh2`，exec 经 `/bin/sh -lc` 包装（避开 fish 等默认 shell） | `wsl.exe -d <distro> -u <user> -- bash -lc <cmd>` | `docker exec -i <container> sh -lc <cmd>` |
| 上传 | SFTP 为主；SFTP session/write 失败自动降级 `mkdir -p && cat > file` 的 exec pipe，并记住 `execUploadOnly` 后续直走 exec | 优先 `\\wsl.localhost\<distro>\...`（回退 `\\wsl$\...`）本地拷贝；有进度/取消需求或不支持 UNC 时走 exec pipe | 经 `cat > file` 流式写入 |
| 输出解码 | utf8 | 含 NUL 字节按 utf16le 解码并清 BOM/`\r` | utf8 |
| 进程回收 | `dispose()` 后保留 error sink 吸收迟到事件，避免 uncaughtException | 记录 `ownedChildren`：先关 stdin，宽限 300ms 后只 kill 自己 spawn 的 child，**绝不 terminate distro**（再等 250ms） | 同 WSL 模式 |
| 特有 | keyboard-interactive、keepalive 断连上报 | `resolveRuntimeProxy`：探测 loopback 代理 → 查询 WSL host gateway → 端口可达才替换 | container 检测与选择 |

三者都遵守同一纪律：**dispose 之后不得复活**（`assertNotDisposed` 在每次 await 之后重复校验），因为取消与 ready 可能交错。

---

## 4. 远端部署模型（`deploy.ts` 及 `remoteAsset*`）

- 安装根：`REMOTE_BASE = "~/.zcode/server"`。
- 组件化：Node 运行时、server bundle（`serverBundleDeployCheck` 校验必需 marker）、node-pty prebuild、zcode agent runtime、runtime tools、官方插件资源；按 `platform-arch` 选择。
- 资源来源：manifest（按版本 + platformArch），支持 mock CDN（开发）、CDN 基址候选回退、本地缓存目录；`remoteAssetCache.ts` 负责 release 目录物化与 sha256 身份。
- 两种安装模式（`RemoteAssetInstallMode`）：`local-download-upload`（默认，本机下载后上传）与 `remote-download`（让远端自己拉 CDN，省上传带宽）。
- 并发控制：`remoteDeployLock.ts` —— 远端用 `mkdir` 原子建锁目录，30s 心跳、600s 判定陈旧可抢占、默认 120s 获取超时；SSH 多窗口共享同一连接时由窗口级 registry 串行（`deployLockMode: "caller-serialized"`）。
- Shell 防御：`command mv -f` / `command chmod +x` 绕过远端 alias/function（例如 `mv -i` 会卡死非交互 SSH）；所有路径参数 POSIX 单引号转义。
- 环境白名单：`pickRemoteRuntimeEnv` 只透传 `ZCODE_ENV / ZCODE_BASE_URL / ZCODE_ENDPOINT_ORIGIN / ZAI_*` 等公开变量，凭据/token 不出本机。

---

## 5. 桌面端：Window Host 拓扑与会话/连接两级身份

### 5.1 进程拓扑（`packages/desktop/src/host/index.ts` 注释）

```
Main (Electron)
  └─ utilityProcess.fork() → Window Host（每窗口一个）
        ├─ local services
        └─ windowRemoteConnectionRegistry
Renderer / Mobile ← MessagePort(ScopedServicePort) → Window Host
```

- Main 的 `desktopRemoteSessions.ts` 是**薄转发契约**：只维护 request/session 关联、attachment 路由（`attachmentId`、`remoteSessionId`）和 MessagePort 转移，连接与任务事实归 Host。
- 远端 services 通过 `createRemoteWorkspaceServiceCollection` 包装：合并本地与远端服务，**按服务粒度覆盖**（`remoteWorkspaceSessionServices` 列出哪些必须走远端：file / git / terminal / fileWatcher / skills / mcpSync / plugins / hooks / modelSelection / providerSettings / promptAttachmentTransfer …；登录、分享 API 等仍留本地）。
- `assertLegacyRemoteWorkspaceRpcContract` 对必需 channel 做完整性断言，缺一个就 fail-fast，避免"半套服务"造成远端路径写回本机。

### 5.2 Registry 的两级身份（`windowRemoteConnectionRegistry.ts`）

- **ConnectionEntry**（物理连接）：`buildConnectionKey` —— SSH 按 host key、WSL 按 `distro + user`（缺省 `<default>`）**跨 workspace/会话复用**；Docker 保持"每 logical session 一条 dedicated 连接"。
- **LogicalSession**（逻辑会话）：`remoteSessionId`、`requestId`、`generation`、`workspacePath/workspaceIdentity`、状态机 `connecting → online → closing/failed/disconnected`、`sourceAvailability`、`workspaceGeneration`、cancellation promise。
- WSL 专属：
  - 空闲回收：无 session 且无运行中任务时启动 `wslIdleTtlMs`（默认 60s）定时器；
  - workspace 运行时引用计数与代际：`runningTaskCountByWorkspaceKey` 未归零则延迟 `releaseWorkspace`（`releaseWorkspacePreparation`），新 owner 接管时 `generation += 1` 使旧的未开始 release 失效；release 失败保留 rejecting promise 给下一代 fail-closed；
  - `disposeEntry` 幂等：置 closing、abort、退订 close、从 map 移除、等待 handle.dispose。
- 连接关闭收口（`handleConnectionClosed`）：entry 标记 disconnected 并移出 map，所有 session 置离线；Host 侧 `onSessionClosed` 会 `detachRemoteSessionAttachments`、`disconnectSource`、通知 Main `RemoteWorkspaceClosed`。
- Handle 能力面：`{ services, capabilities?, onDidClose, dispose }`；capabilities 携带 `browserRecordingUploader`（复用 backend.upload）与 `remoteMediaPreviewFactory`（远端媒体 Range 预览代理，带并发上限）。

---

## 6. 浏览器/Web 远程访问（`server/src/http.ts`）

Hono + `@hono/node-ws`，路由与鉴权：

| 路由 | 语义 |
|---|---|
| `GET /api/server-info` | 返回 serverInfo（serverId、version、protocolVersion、workspaces、capabilities、authRequired） |
| `POST /api/rpc-host-capability` | 签发一次性 host capability |
| `GET /ws` | 永远是 `web-remote-replayable` / `terminal-client`，普通客户端无法自封 trusted host |
| `GET /ws/host` | 需请求头带一次性 capability；`desktop-continuous` / `trusted-host-relay` |
| `POST /api/connect-remote` | server 侧 `createRemoteBackend + connectRemote`，返回随机 id（内存 Map 暂存） |
| `GET /ws/remote/:id` | 取出并删除 id（一次性），把远端 services 包装成 `ServiceCollection` 后复用同一 `exposeOnChannelServer` |

- 鉴权：配置 `authToken` 时，`/ws*` 与 `/api/*` 必须带 `?token=`（成功后写 `HttpOnly; SameSite=Lax` 的 `zcode_lite_token` cookie）或已有 cookie；静态资源不拦截，SPA fallback 也不拦截受保护路径。
- 每个 WS 建 `ChannelServer`（`LoggingChannelServer` 包装）+ `createZCodeAgentConnectionScope({ connectionId, clientMode, role })`；**服务覆写做能力收敛**：非 `desktop-continuous` 客户端调用 `providerProvisioningTargetService` 直接抛错（该服务携带跨 Environment 凭据）。
- 浏览器侧 `packages/client/src/websocket.ts`：`wrapBrowserWebSocket` 把浏览器 WebSocket 适配为 `ISocket`，`SocketProtocol → ChannelClient → RemoteServiceAccess`；`web/src/main.tsx` 拼接 `ws(s)://.../ws` 或 `/ws/remote/:id`。

---

## 7. 可靠性的另一手：语义层恢复（`shared/src/zcode-protocol-v4`）

传输层 `SocketProtocol` 本身是"无状态"的，长断线不靠帧级重放，而靠上层协议 v4 语义恢复：

- 连接握手 `hello`：`{ protocolVersion, connectionId, clientMode: desktop-continuous | web-remote-replayable, deliveryProfile: continuous | replayable, serverTime, capabilities }`；
- 订阅/快照/增量：topic 帧带 `seq`、base/epoch，客户端以 `subscribe(base)` 语义对齐快照 + delta；`coalesce` 做事件合并、`delta` 做键级增量；
- 与 `PersistentProtocol` 注释里"重放缓冲越界 → 放弃会话，客户端走 `subscribe(base)`"正好对应：**帧级有界重放是补充，最终一致性落在语义层**。
- 帧有 logical / physical 两级预算，超限在 UTF-8 字节层分片（`wire-codec` 按 Channel + 13B 帧头精确计量，含 mobile relay 再 base64 的膨胀），避免"按 JSON 字符串长度算预算"在 relay 链路上翻车。

---

## 8. 设计评价

**做得好的**
1. **腰部抽象干净**：`IMessagePassingProtocol` / `ISocket` 两个接口把传输彻底隔离，stdio、Node ws、浏览器 ws 共用同一 `SocketProtocol` 和全部上层代码。
2. **差异收敛在 optional 成员**：`resolveRuntimeProxy` 只给 WSL、`disposeAndWait` 谁需要谁实现，主接口保持 5 个方法。
3. **连接与部署解耦**：backend 只做 detect/exec/upload，deploy 是独立编排；`skipDeploy`、锁、资源缓存、两种安装模式都可独立演进。
4. **生命周期工程化**：dispose 幂等、abort 屏障、半开连接补偿、stdout 轮转保护、诊断信息（banner 跳过 + stderr/stdout 尾部），都是踩坑后沉淀的硬约束。
5. **身份与权限分层**：物理连接（ConnectionEntry）/逻辑会话（LogicalSession）/workspace 代际三级，配合 Host capability、trusted-host 专属服务覆写、env 白名单，边界清楚。

**代价与潜在问题**
1. **两套 Remote 模型并存**：`rpc/remote.ts` 的 authority/resolver/URI/PersistentProtocol 在生产链路没有接线，读者容易误以为断线靠 PersistentProtocol；实际靠"连接重建 + v4 语义重放"。
2. **依赖远端 POSIX shell 与 `~/.zcode/server` 布局**，Windows 远端明确不支持；fish/csh 等通过 `/bin/sh -lc` 规避但仍是假设。
3. **`ssh2` 事件时序复杂**（exit/close/error、ready 与 dispose 交错），源码里大量"再校验 / 迟到事件 sink"注释说明这类竞态是长期维护负担。
4. **部署器体量大**（`remoteAssetCache` 单文件 1900+ 行、`deploy.ts` 760 行），CDN/本地/mock 三种来源与组件选择组合出较高复杂度。
5. Web 侧 `/ws` 默认无强认证（仅在配置 token 时启用），更适合本机或受信内网。

**对 dsh-wsl 这类"把 Harness 接进 WSL"的项目可直接借鉴的点**
- `IRemoteBackend` 五方法 + optional 能力的最小接口划分；
- stdout 行协议握手（跳过 shell banner、余量 unshift 回传、带 stdout/stderr 尾部的失败诊断）；
- stdio 模式强制日志走 stderr（否则污染 RPC 帧，表现为调用永远 pending）；
- `cat > file` exec pipe 作为上传兜底，SFTP/UNC 不可用时不至于整条链路失效；
- 远端部署锁（mkdir + 心跳 + 陈旧抢占）解决多窗口并发部署；
- 会话/连接两级身份 + 空闲 TTL + workspace 代际释放，防 WSL 常驻资源泄漏。
