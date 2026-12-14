# DramaGo SaaS V0.1 — Kinde 与 Edge 配置门禁

本文件是部署前配置清单，不代表已经创建账号、发送验证码或部署 Worker。

## 已选架构

- 浏览器中的作品、草稿、候选、版本和 Story Memory 继续保存在 IndexedDB。
- Kinde 使用服务端 Authorization Code Flow；同时使用 PKCE、`state` 和 OIDC `nonce`。
- 浏览器只接收带 `HttpOnly`、`Secure`、`SameSite=Lax` 的不透明会话 Cookie，不接收长期 Kinde Token。
- Kinde access / ID / refresh token 在 D1 中只以 AES-GCM 密文保存。`SESSION_ENCRYPTION_KEY` 只能作为 Cloudflare Secret 提供。
- DramaGo 会话最长 7 天。access token 过期后，Worker 使用 Kinde `offline` scope 获得的 refresh token轮换；本地会话过期或注销后即使 Kinde 暂时不可用，也会拒绝继续调用 AI。
- D1 只保存 OAuth 流程、会话、按次授权、请求尝试、速率桶和短期并发槽位，不保存作品、Prompt、模型输出或用户 API Key。

Kinde 官方说明手工集成应验证 RS256 签名以及 `iss`、`aud`、`exp`、`iat`，刷新令牌必须请求 `offline` 而不是 `offline_access`：

- https://docs.kinde.com/developer-tools/about/using-kinde-without-an-sdk/
- https://docs.kinde.com/build/tokens/refresh-tokens/

## Kinde 控制台（需要负责人亲自完成）

1. 在 Kinde 创建 Web / back-end application；使用 Development 环境先验证。
2. 在 Environment → Authentication 中仅开放 Email + code（OTP），关闭未计划的密码、社交或手机入口。
3. 为本地测试登记精确回调：`http://127.0.0.1:8791/auth/callback`。
4. 获得 Cloudflare 预览地址后，登记精确回调：`https://<worker-name>.<account-subdomain>.workers.dev/auth/callback`。
5. 登记对应的 allowed logout URL（Worker origin）。不要登记通配回调。
6. 创建 API audience，并将完全一致的值提供给 `KINDE_AUDIENCE`。
7. 检查生产环境邮件发件人与投递策略。Kinde 免费计划目前包含 email passwordless、一个生产和一个非生产环境；实际配额以启用时控制台为准。

`workers.dev` 是有效 HTTPS origin。Kinde 官方 Cloudflare Workers 指南要求把实际 Worker URL 作为回调；因此技术上不需要购买自定义域名。真实账号尚未配置，本结论目前是文档可行性，不是 `REAL_KINDE_VERIFIED`。

## Cloudflare 配置（本轮未执行）

复制 `wrangler.production.example.jsonc` 到不含凭据的本地部署配置，并替换真实 D1 binding。以下值不得写入 Git：

- `KINDE_CLIENT_SECRET`：Cloudflare Secret。
- `SESSION_ENCRYPTION_KEY`：32 随机字节的 base64url，无填充；Cloudflare Secret。
- `KINDE_ISSUER`：精确的 `https://<tenant>.kinde.com` origin。
- `KINDE_CLIENT_ID`：Kinde application client ID。
- `KINDE_AUDIENCE`：精确 API audience。
- `APP_ORIGIN`：精确 `https://<worker>.workers.dev` origin。
- `AUTH_MODE=kinde`。
- `AI_EXECUTION_MODE=preview_mock`：真实预览验收只运行受控替身，硬性拒绝 DeepSeek/GLM Key 与付费请求。只有未来另行批准真实烟雾测试时，才可在独立变更中改为 `paid`。
- `PREVIEW_ACCESS_REQUIRED=true`：真实 Kinde 身份仍需通过测试人员白名单，不能把“知道网址”当成访问保护。
- `PREVIEW_ALLOWED_SUBJECT_HASHES`：Cloudflare Secret，仅保存允许测试人员 Kinde subject 的域隔离 SHA-256；不保存邮箱或原始 subject。首次登录后可从 `/auth/access-fingerprint` 读取当前登录者自己的哈希，再由负责人安全加入 Secret。

本地真实 Kinde 验证时，可将变量放入未跟踪的 `browser-local/.dev.vars`；仓库只提供空白 `.dev.vars.example`。不得把 Secret 粘贴到聊天、报告、URL 或 Wrangler 普通变量文件。

## 临时模型 Key

- DeepSeek / GLM Key 仅存在当前页面 JavaScript 闭包。
- 刷新、关闭页面或注销后清除。
- Key 不进入 IndexedDB、Web Storage、D1、备份、URL、结构化日志或错误信息。
- Worker 只接受固定官方 HTTPS 上游，拒绝调用方提供 URL、Host、headers、messages 或重定向。
- DeepSeek 固定为 `https://api.deepseek.com/chat/completions`。
- GLM 固定为 `https://open.bigmodel.cn/api/paas/v4/chat/completions`。

DeepSeek 当前官方 Chat Completions 文档列出 `deepseek-v4-pro`、`deepseek-flash` 和 JSON Output。GLM 的 `glm-4.7` / `glm-4.7-flash` 当前未通过真实账号请求核验，不能宣称真实兼容。

## 上线前必须补齐

1. 使用真实 Kinde Development application 完成注册、OTP 登录、取消、刷新、注销和 7 天内恢复。
2. 使用真实 JWKS 验证签名、Issuer、Audience、Expiry，并实测密钥轮换。
3. 使用明确授权的测试 Key 各做一次 DeepSeek 与 GLM Writer/Validator 结构化响应 smoke test。
4. 在 Cloudflare 预览 Worker 实测 D1 多实例并发、CPU、D1 rows read / written、请求数和长 Provider wall time。
5. 确认生产构建没有 `AUTH_MODE=controlled`、QA 文件或测试故障入口。
6. 完成密钥轮换、会话清理、D1 备份与事故撤销流程后，才能建议公开预览。

## 回滚

- 先将 Worker 路由切回上一安全版本或暂停 AI 入口；本地 IndexedDB 作品不受影响。
- 撤销 Kinde application secret 与 `SESSION_ENCRYPTION_KEY` 后，所有现有 BFF 会话应视为失效。
- 保留 D1 审计元数据用于判断 `outcome_unknown`，不要自动重发可能已计费的请求。
- 不删除浏览器本地作品；用户仍可离线阅读、编辑和导出完整备份。
