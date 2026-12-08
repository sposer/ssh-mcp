# 项目约定

## 项目与代码所有者

这是通过 stdio 提供 `exec`、`sudo-exec`、`upload`、`download` 和 `wait` 的 MCP 服务，使用 SSH 控制一个或多个远端 Linux 和 Windows 目标，并经 SFTP 传输单个文件。公开配置和恢复语义见 [README.md](README.md)。

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 启动配置解析、按目标的会话与 `wait` 路由、MCP 工具注册、命令校验和结果映射 |
| `src/connection.ts` | SSH 连接生命周期、控制通道、传输错误分类和重连 |
| `src/remote.ts` | 实例、命令与传输任务身份、提交与续查、等待窗口、结果保留、心跳和清理 |
| `src/transfer.ts` | SFTP 分块读写、断线续传、远端路径解析和 sudo 暂存复制 |
| `src/protocol.ts` | 平台间共享的控制请求、响应和编码辅助 |
| `src/linux.ts`、`src/linux/` | Linux 控制命令适配、原生 shell 控制器和独立任务进程 |
| `src/windows.ts` | Windows PowerShell 控制器、stdin 控制信封和独立 CIM 任务进程 |
| `test/` | 按配置、连接、平台协议、文件传输和工具行为组织的 Bun 测试及 SSH fixtures |
| `build/` | `bun run build` 生成的包入口，已忽略，不手工修改或提交 |

## 开发与验证

- 使用 Bun 1.4 或更新版本；工具链精确版本、依赖和脚本以 `package.json`、`bun.lock` 为准
- 安装依赖使用 `bun install --frozen-lockfile`
- TypeScript 启用严格检查，遵循相邻代码风格；项目没有配置格式化或 lint 脚本
- 默认 `bun test` 只运行进程内测试，不启动子进程或本机 shell；先运行行为所有者的测试，例如 `bun test ./test/config.test.ts ./test/results.test.ts`
- 交付代码变更前运行 `bun run typecheck`、`bun run build` 和 `bun test`；修改进程、控制器或真实执行链路时还须运行 `bun run test:native`，可附加测试文件路径限定范围
- `test:native` 启用真实 stdio、shell、CIM 和恢复测试，CI 两个平台均执行；原生 Windows 测试需要 Windows，Linux 控制器在 Linux 或显式选择的 Docker 测试容器内运行
- 真实 SSH、su/sudo 测试的准备步骤和环境变量由 [README 的 Testing 节](README.md#testing) 维护。只使用隔离测试目标，不把认证准备指向真实业务账户或生产容器
- `bunfig.toml` 加载 `test/setup.ts`，测试导入服务入口时不会直接启动 CLI；子进程 fixture 单独启用测试服务

## 行为边界

- 启动配置来源的优先级由 [README](README.md#target-file) 维护；旧单目标配置只在启动时转换为统一目标配置，不另建执行路径。目标名只通过工具的 `target` 枚举暴露，`wait` 按任务所属目标路由
- 远端默认目录和 `~/...` 展开属于平台控制器，使用远端 SSH 账户的主目录；不要在本机展开远端路径
- 跨平台共享行为同时更新 Linux、Windows、对应测试和 README，不新增平行实现或第二套配置语义
- 重连恢复同一实例和任务身份；不能因提交响应丢失而重放业务命令。完成状态不确定时保留已有语义，不自动创建替代任务
- 超时和取消只结束等待，不终止远端业务进程或进行中的传输；清理仍由任务生命周期负责，不能把清理失败改成业务执行失败
- 保留 stdout、stderr 和退出码，不裁剪、去重或概括命令输出；跨次续查按字节增量读取，保留 UTF-8 字符边界
- 等待窗口结束返回可供 `wait` 续查的任务句柄；实例标识保持内部使用，已领取或过期任务不能重放
- Linux 使用原生 shell 工具，Windows 使用原生 PowerShell 和 CIM；修改控制器时验证实际 shell 入口，不仅检查生成字符串
- 构建和打包沿用 `package.json` 的脚本，`prepack` 负责生成发布产物；不另建打包路径

## 提交

- 使用与现有历史一致的 Conventional Commits，例如 `fix(remote): ...` 或 `docs(project): ...`
- 仅暂存当前任务的源码、测试和文档，保留无关工作；提交前检查 staged diff 和验证结果
