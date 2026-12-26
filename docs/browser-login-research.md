# Zenshi 插件协议研究记录

核对日期：2026-12-26。依据 [3.0 公告](https://zenshi.cc.cd/api/forum/announcements)、[论坛](https://zenshi.cc.cd/forum)公开页面及客户端资源更新。写入流程仅使用模拟服务验证，生产行为以实际返回为准。

## 登录与会话

- 登录页地址为 `https://zenshi.cc.cd/login`，支持 `next` 参数返回 `/forum/api-keys`。
- `GET /api/auth/session` 在未登录时返回 `{"user":null}`；插件只把非空 `user` 视为有效网页会话。
- 普通密码登录使用 `POST /api/auth/login`。如需 Turnstile、二次验证或邮箱验证，请在网页完成。
- 登录响应兼容 `requiresTwoFactor`、`requiresVerification` 和旧版 `requiresEmailVerification`。未领取时若签到状态包含 `linkError` 或 `checkin.errorMessage`，不会发起签到提交或回显站点原文。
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

## 每日论坛任务

登录后的论坛前端使用同源网页会话执行动态、图片上传和点数宝箱任务。插件当前依赖以下接口：

| 接口 | 用途 |
| --- | --- |
| `GET /api/forum/raffle` | 读取 `today` 任务状态、活动状态、免费机会、累计抽数和近期战报 |
| `POST /api/forum/raffle/draw` | 消耗一次免费机会。只有 `settlement` 而无有效 `draw` 时回读并停止，不认定奖励到账 |
| `POST /api/forum/media` | 以 multipart 字段 `file` 上传 PNG/JPEG/WebP/GIF，读取 `media.id` |
| `POST /api/forum/posts` | `board=feed`、`section=news`、`postType=news`、`contentFormat=markdown`、`minTrustLevel=0`，附 `content` 和 `mediaIds` |
| `GET /api/forum/posts/:id` | 回读帖子状态与内容元数据 |

`GET /api/forum/raffle` 是幂等状态读取；`POST /api/forum/raffle/draw` 与 `POST /api/forum/posts` 都会改变站点状态。插件在写入前分别用原子文件锁保存每日阶段和提交基线，避免 Magpie 调度重叠或容器重启后重复发帖/抽箱。

## 资讯与配图安全边界

- 资讯只从代码内固定的 IT之家、36氪、OpenAI News、Google AI、Hugging Face 五个公开 RSS 地址读取，不接受用户 URL。
- 只接受最近 72 小时内、带可靠发布日期且通过 AI 相关性筛选的文章；不会把旧闻改写为“今日新闻”。
- 正文保留真实标题、RSS 摘要、来源、发布日期和原文链接，并补足至少 100 个汉字。站点若另行调整“长帖”门槛，以实时 `today` 任务状态为准。
- 配图由插件本地生成，固定为 1200×630 PNG；不下载或转载来源网站图片，避免版权与 SSRF 风险。
- RSS 请求不携带 Zenshi Cookie 或 API Key。论坛 Cookie 只发送给 `https://zenshi.cc.cd` 的论坛网页接口。

## 自动化防重与未知结果

- 每个账户、每个北京时间自然日最多发布一条自动资讯；`APPROVED` 与 `PENDING` 都算已提交，当天不会重复发帖。
- 抽箱前先读取免费机会；每次 POST 后回读 `recentDraws`、`totalDraws` 与剩余机会。全站累计抽数变化不能单独作为本账户成功的凭据。
- POST 超时、连接中断或响应损坏时标记为未知结果。若帖子任务状态显示已提交，则按已提交处理；若抽箱战报未确认变化，则本时段停止后续抽取，等待下一次签到调度复核。
- 单次运行最多处理 20 次免费机会；不会购买机会、发送邀请、跨账户复用 Cookie 或自动创建/吊销 API Key。
- 自动化开关按账户独立保存，默认关闭。启用一个账户不会连带启用同安装下的其他 Zenshi 账户。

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
- 在生产账户中真实发布后的审核时长、图片展示和“长帖”奖励到账时间。
- 真实抽箱在冷却、活动结束和服务端限流时的全部错误文案。

模拟测试覆盖了上述协议分支，但不能替代真实账户联调。
