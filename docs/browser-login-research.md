# Zenshi 插件协议研究记录

核对日期：2026-12-05。以下结论来自 Zenshi 当前网页 HTML、客户端 JavaScript 和未鉴权公开接口。站点实现可能变化，生产行为以实际返回为准。

## 登录与会话

- 登录页地址为 `https://zenshi.cc.cd/login`，支持 `next` 参数返回 `/forum/api-keys`。
- `GET /api/auth/session` 在未登录时返回 `{"user":null}`；插件只把非空 `user` 视为有效网页会话。
- 普通密码登录由前端向 `POST /api/auth/login` 提交邮箱、密码和 `turnstileToken`。当前前端只在注册和找回密码流程要求 Turnstile；普通登录仍携带空字符串字段。
- 登录响应可能包含 `requiresTwoFactor`/`challengeToken` 或 `requiresEmailVerification`。插件不会尝试绕过这两种流程。
- 会话 Cookie 名为 `zenshi_session`，观察到 `Secure; HttpOnly; SameSite=lax`。密码登录可以返回新的 `Set-Cookie`。
- 插件只从用户提供的 Cookie 头、单个 Cookie 值或 Cookie 导出 JSON 中保留 `zenshi_session`，不会保存其他站点 Cookie。

## 控制台数据

当前 API 密钥页面使用以下同源 JSON 接口：

| 接口                                                           | 用途                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------- |
| `GET /api/forum/platform/account`                              | `account.balanceCny`、`usedCny`、`requestCount`、`tokens[]`、状态等 |
| `GET /api/forum/platform/usage?period=today\|week\|month\|all` | `usage.models[]` 与 `subscriptionQuota.subscription`                |
| `GET /api/forum/daily-checkin`                                 | `checkin.claimed`、`pending`、`rewardCents`                         |
| `POST /api/forum/daily-checkin`                                | 空 JSON 触发签到                                                    |

前端实际读取的账户 Key 数组字段是 `account.tokens`。每一行包含 `id`、`name`、`status`、`maskedKey`、`createdAt`、`usedCny`。网页只展示掩码 Key，完整 Key 只在创建时出现一次。

用量行包含 `name`、`requests`、`inputTokens`、`outputTokens`、`quota`、`spendCny`。订阅对象包含 `planTitle`、`totalCny`、`remainingCny`、`endAt`。

## 推理网关

- [官方 API 文档](https://zenshi.cc.cd/forum/api-docs)在浏览器初始化后以当前站点 origin 加 `/v1` 作为接入地址。HTML 中的 `http://localhost:3001/v1` 是服务端渲染占位，并非公网接入地址。
- 主站 Base URL：`https://zenshi.cc.cd/v1`；文档另列中国移动直连备用入口 `https://zenshi-h8pm.go.altare.global/v1`。两处未鉴权 `GET /v1/models` 都曾返回 HTTP 401、类型为 `new_api_error`，也观察到临时 502。该探测只确认接口可达，不验证任何 Key 的模型权限。
- 模型广场在浏览器中读取 `/api/platform/models?pool=public` 的 `models` 字段；该公开池不用于替代 `GET /v1/models` 的 Key 专属目录。
- 当前选用的兼容面为 OpenAI Chat Completions：`POST /v1/chat/completions`。
- Magpie 使用 `@ai-sdk/openai-compatible` 将 Codex Responses 请求转换为 Chat Completions，并原样保留 SSE。
- 站点文档还声明 Anthropic Messages 兼容，但本插件不并行维护第二套协议适配，避免重复实现 Magpie 已提供的转换。

## 为什么网页会话与 API Key 分开

网页控制台能读取 Key 的公开元数据，但不会返回完整 `sk-...`。因此不存在仅凭网页 Cookie 恢复完整 Key 的可靠路径。

插件采用两个账号层：

1. 网页会话：余额、订阅、用量、签到和 Key 公开状态。
2. API Key 账户：每个完整 Key 单独导入 Magpie，用于 `/v1/models` 验证与推理路由。

这样可以由 Magpie 原生管理多 Key 的启停、命名、权重与路由，同时不自动创建或吊销站点 Key。站点 Key 写操作具有副作用，本插件不做未经用户明确授权的变更。

## 签到安全边界

网页按钮在 `claimed=false` 时允许 POST。当前展示逻辑还用 `rewardCents` 表示当日额度，并在 `claimed=true` 时显示 `pending`。

插件只在确认账户已连接、签到状态字段有效、当日未领、没有 pending、奖励大于零时提交。提交结果不明时只用 GET 回读一次；无论是否回读成功，本周期都保留原子防重文件，不重复 POST。周期按 `Asia/Shanghai` 自然日计算。

## 未验证项

本次没有使用真实 Zenshi 账户，因此以下行为仍需生产环境验收：

- 真实密码登录与 Set-Cookie 的具体返回体。
- 已启用二次验证或邮箱验证账户的错误表现。
- 真实签到成功、pending 和额度到账时间。
- 不同账户、分组和 API Key 的实际模型权限。

模拟测试覆盖了上述协议分支，但不能替代真实账户联调。
