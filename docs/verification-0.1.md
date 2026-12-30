# InterAI 0.1 · Codex 双端会话验证记录

在同一台电脑上，两个独立客户端可以连接同一个 Codex App Server，加入正在执行的会话、收取增量文本、续聊、重连、拒绝权限请求和中断任务。第二个客户端模拟将来的手机端。这个版本没有手机网页，未开放网络端口。

## 本机实测

Windows、Node.js 24.21.0、Codex CLI 0.179.0、运行中的 App Server 0.180.0。命令行续聊使用后台服务配套的 Codex 可执行文件。

| 验证项 | 验证依据 |
| --- | --- |
| 识别当前工作会话 | 项目列表、已加载列表均匹配当前会话 ID，元数据状态为 `active`。没有在工作会话中发送测试消息 |
| 运行中加入 | 第一端收到 `turn/started` 后，第二端用 `thread/resume` 加入，返回 `active` |
| 实时输出与双向续聊 | 第一端发送随机字符串，第二端询问上一轮内容。两端增量文本拼接结果与最终回复相同，回复准确复述了随机字符串 |
| 断线重连 | 第二端重新建连，按每页一轮取回两轮历史并核对 ID 和内容 |
| 跨端中断 | 第二端中断第三轮，两端都收到状态为 `interrupted` 的完成通知 |
| 跨端拒绝审批 | 只读测试会话请求测试目录的单轮写入权限。第二端返回空授权，双方均收到同一请求的处理完成通知 |
| 命令行续聊 | `codex exec resume --remote unix://` 继续指定测试会话，第二端中途加入并核对命令行文本和增量文本 |

## 复测

从项目根目录运行。新环境需要先执行 `npm ci --ignore-scripts`。使用 Node.js 24 或更高版本，确保 Codex 已安装并能通过 `codex app-server daemon version` 查到运行中的本机服务。

以下命令不发起模型请求。

```powershell
npm run typecheck
npm test
npm run probe
```

在 Codex 为当前项目启动的终端环境中，`probe` 使用 `CODEX_THREAD_ID` 限定查询范围。普通终端没有该变量时只统计当前目录会话的第一页。输出不包含消息正文或会话 ID。

以下命令会使用本机 Codex 的模型额度。每个命令新建独立的只读测试会话，工作目录为 `.scratch/workspace`，结束后通过 Codex 归档该测试会话。归档记录仍保存在 Codex 中。

```powershell
npm run verify
npm run verify:cli
npm run verify:approval
```

- `verify` 验证双端续聊、重连和中断。
- `verify:cli` 使用同一后台服务的命令行客户端发起第二轮。沙箱和工作目录由新建会话设定。
- `verify:approval` 仅在本次测试会话启用实验功能 `features.request_permissions_tool`，只测试拒绝。测试不写文件、不批准权限、不修改全局配置。

## 接入边界

1. [本机代理](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cli/src/app_server_proxy.rs) 透传字节。InterAI 通过 `codex app-server proxy` 的标准输入和输出进行 WebSocket 握手。`ws://localhost/rpc` 只用于握手，底层传输走子进程管道。关闭客户端时只结束自己的代理进程。
2. 历史列表能找到某个会话，并不代表当前服务已加载它。应先检查 `thread/loaded/list`。本次验证覆盖同一服务管理的会话，独立运行且未连接该服务的终端进程仍需单独验证。
3. 实测中刚建会话就请求加入可能失败。收到 `turn/start` 响应后还要等 `turn/started`。中断同样需要等 `turn/completed` 确认。断线时应以历史记录补齐缺失内容，参见 [Codex 重连说明](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md#rejoining-a-running-thread)。
4. 当前脚本每条连接只关注一个测试会话。尚未验证手机真机、跨网络传输、用户主动批准操作或多个操作者同时发送指令。下一步可在电脑端增加有设备认证和会话范围限制的网页服务，先用同一局域网的手机验证，保持 Codex 控制接口仅供本机使用。
