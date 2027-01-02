# DSH Copilot ACP

将 GitHub Copilot CLI 接入 DeepSeek Harness（DSH），可在主对话和原生子代理中使用，支持流式回答、图片输入、DSH 工具调用、多会话并发和独立 Web 设置面板。

## 来源与致谢

**本插件基于 [AGY ACP（Antigravity ACP）](https://github.com/AlaIchhe/dsh-antigravity-acp) 开发**，参考版本为 [v3.0.4 · f0f120b](https://github.com/AlaIchhe/dsh-antigravity-acp/tree/f0f120bb61080d70fccff61a8bb91c5d2e60dd91)。感谢 AlaIchhe 和上游贡献者。

`vendor/` 中的有界 NDJSON 传输、相关错误类型和请求取消逻辑来自上游，保留原始版权声明和 [MIT 许可](LICENSE)。Copilot 的启动、会话调度、工具桥接、额度查询和设置面板由本项目适配。构建与运行均不需要安装 AGY ACP，可与之并存。

## 快速开始

1. 安装 Node.js 24+、DSH 和 GitHub Copilot CLI，在 DSH 宿主终端执行 `copilot login`。
2. 按下方命令构建。在 DSH 插件管理器中使用 `file:` 加生成的 `.tgz` 绝对路径安装并启用，保留安装包供后续重新安装。
3. 刷新 Web，在模型选择器选择 **Copilot CLI (ACP)**。如需子代理，在子代理设置中允许 `copilot-acp/default`。

```sh
git clone https://github.com/Glacierelk/dsh-copilot-acp.git
cd dsh-copilot-acp
npm ci --ignore-scripts
npm test
npm pack --pack-destination dist
```

## 订阅与模型

选中 `copilot-acp` 后，聊天页模型选择器左边会显示 Copilot 剩余百分比和迷你进度条。点击展开即刷新，可查看估算余量、重置倒计时和上次更新时间。这里复用了 AGY ACP 使用的 `dsh-provider-ui` 额度组件（MIT），数据来自 Copilot，不推算未提供的周或 5 小时额度。

徽标可见时每 5 分钟自动更新，隐藏页面或切换到其他提供商时暂停，恢复可见时补查过期数据。多个会话和设置面板共享同一页面内的在途查询。失败时标记上次结果，不把查询错误显示为 0%。

设置面板宽度为内容区的 90%。每次打开 Copilot ACP 面板时通过本机 CLI 的 account.getQuota 查询一次套餐余量和重置时间，也可手动刷新。剩余数量由总额与剩余百分比估算，非现金余额。查询不发送推理请求，不随运行监控轮询。

单一模型 `copilot-acp/default`。沿用本机 Copilot CLI 登录和默认模型，不探测其他 CLI。安装包在本目录下的 dist。升级前请保留旧版本 tarball 以便回退。

## 可选集成测试

以下命令假设 DSH 通过 npm 全局安装：

```sh
node smoke.mjs "$(npm root -g)/@deepseek-ai/dsh"
# 可选：使用本机 Copilot 登录态，发一次真实短请求，可能消耗额度
node smoke.mjs "$(npm root -g)/@deepseek-ai/dsh" --live
# 双会话并行工具实测，也会消耗额度
node live.mjs "$(npm root -g)/@deepseek-ai/dsh"
```

验证环境：Linux/WSL，Node 26.14，DSH 0.4.0-rc.1，Copilot CLI 1.0.129。smoke 只启动独立 Cordis 容器及本机 DSH 的 LLM 和 subprocess 服务；不加载用户 Profile，不启动 Web，也没有测试正式环境的子代理授权。安装后需要在子代理设置中单独允许 `copilot-acp/default`，不替换主模型。

## 工具权限与数据范围

普通会话将 DSH 当轮已加载的工具（包括 edit、bash 和上游 MCP 工具）通过 127.0.0.1 随机端口、每个会话独立鉴权的 Streamable HTTP MCP 服务器提供给 Copilot。支持工具目录和调用，不代理 MCP resources/prompts。模型工具请求转回 DSH 执行和审批，结果按调用 ID 回传，不从回复文本解析命令。辅助请求不开放工具。Copilot 使用临时目录、限定工具清单，拒绝本地 ACP 权限请求；CLI 参数不是 OS 沙箱。系统提示、文本历史、工具描述、工具结果和输入图片会发送给 Copilot，请注意数据边界。

图片通过 DSH 附件服务读取，支持 PNG、JPEG、WebP、GIF；单次最多 8 张、12 MiB、4800 万像素，实际识别取决于上游模型。已卸载到文件的图片不自动上传。

刷新 Web，进入设置 → Copilot ACP。默认同时处理 4 个请求（1–8），保留 8 个会话（1–16，实际并发还受此上限约束），空闲 300 秒回收，启动超时 30 秒，每次请求含排队限时 600 秒。工具等待单独使用请求超时，等待时释放执行位。常规队列 32 位，工具回传优先。保存配置和重启仅在无活动、排队及挂起工具时允许，关闭现有空闲会话，下次按需启动。配置保存在 DSH 存储中。

相同 CLI 工具白名单的会话共享进程；白名单不同会分开启动。每个会话单独绑定 MCP 端点、令牌和消息队列。同一对话串行，满额时优先回收最久未使用的空闲会话。进程退出未确认时停止启动。重建使用有界 DSH 历史，不是原生 session/load；不自动重试未完成的工具调用。调试输出仅含计数。

面板每 5 秒更新。RSS 是 Linux 当前用户全部 Copilot CLI 的估算，可能包含其他终端。手动诊断只做握手和空白会话测试，不验证套餐、推理额度或具体账号。登录请在宿主终端运行 copilot login。模型目录、设置页刷新均不触发诊断。
