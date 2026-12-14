# DramaGo 独立 Web 工作台部署包

这是为 180 秒单次 Provider 执行准备的独立 Node HTTP 服务，复用当前 CloudBase 身份、CSRF、授权、幂等与脱敏 attempt。它与 EdgeOne Makers 普通函数是不同的部署运行时；EdgeOne 原通道仍限制 110 秒。

## 当前能力与边界

- Node.js 20.19+，原生 HTTP 服务。邮件组件 Nodemailer 10.5.0 按原始文件和哈希固定随包分发，不需要在服务器在线安装依赖。
- Provider 执行窗口 180 秒，网页等待与 Node HTTP 接收/空闲连接上限 330 秒，留出鉴权、幂等和收尾开销。Node 接收/空闲限制不等于全链路硬截止；云函数与网关应配置至少 360 秒并单独实测。
- 默认 `preview_mock`，不会调用收费模型。普通用户自带 Key 模式须明确配置 `DRAMAGO_PROVIDER_EXECUTION_MODE=byok`、`DRAMAGO_BYOK_ENABLED=approved`，匹配控制函数须配置 `DRAMAGO_PUBLIC_BYOK_ENABLED=approved`。此模式不会使用服务器烟雾测试凭据。
- 自定义兼容接口另须 Web 的 `DRAMAGO_CUSTOM_PROVIDER_ENABLED=approved` 与控制函数的 `DRAMAGO_PUBLIC_CUSTOM_BYOK_ENABLED=approved`。只接受公网域名 HTTPS 443，解析后固定连接 IP、校验证书、拒绝内网与特殊地址、重定向、代理及调用方覆盖连接设置；授权绑定账号、阶段、模型与接口哈希。
- 静态文件按固定清单提供，后端、配置文件、日志与包清单不作为网页资源暴露。
- 应用不输出请求、正文、Prompt、响应、凭据或原始异常。平台自动日志及异常采样仍需独立核查。
- 工作台默认显示合成预览。隔离验收时，已启用真实烟雾模式的进程可再设置 `DRAMAGO_PAID_WORKBENCH_ENABLED=approved`，让获准账号在原有创作按钮中确认并调用已配置的测试模型。测试进程须限制访问、费用和有效期，并在验收结束后关闭。
- 本包需要既有 CloudBase 环境和控制函数的匹配部署；不创建新环境或自动更改云端配置。

## 用户数据与临时 Key

作品、候选、草稿和版本保存在当前浏览器，并按服务端验证的账号标识隔离。退出与换号立即锁定，旧请求不能继续向其他账号写入；升级前未归属账号的旧数据库保留，但不会自动展示给新账号。这不是跨设备云同步，也不是抵御设备管理员查看浏览器文件的加密方案。清理站点数据会删除本机作品，请下载完整备份。下载的备份是明文，需由作者妥善保管。

模型 Key 只在当前页面内存保留，输入后最多 30 分钟，刷新、关闭或退出时清除。请求经 HTTPS 发送到本站，使用经过账号、来源、CSRF 和本次费用授权检查的临时请求头，再转发到已确认模型；不写入控制数据库、作品、备份或应用日志。自定义 Key 还绑定输入时的具体接口，更换接口需要重新填写。JavaScript 字符串不提供物理内存擦除保证，模型服务商与基础设施的数据政策需分别确认，不能据此声称平台零留存。

CloudBase 控制函数只接收授权与尝试元数据、哈希及数字用量，不接收作品正文或模型 Key。两张控制集合必须保持 `ADMINONLY`，普通客户端不可直接读写。CloudBase SDK 的登录会话与临时模型 Key 分开管理。SDK 已固定版本和 SHA-256 并随站点提供；CSP 仅允许固定配置脚本哈希与必要 CloudBase 连接地址，保留 JavaScript 字符串求值禁用，仅允许 SDK 算术模块所需的 WebAssembly 编译。

生成候选在审核前保存。失败与不确定结果不会自动重发；审核失败保留候选，可由作者确认后重新审核。页面关闭前需等待生成完成，尚未收到的结果不能承诺恢复。作品没有公开分享接口；版本和采用记录可用于追溯修改，不构成作品绝不被复制或绝不侵权的保证。

生产进程应设置 `LimitCORE=0`、关闭请求日志与诊断转储，保留已验证的禁代理重试和长任务窗口。部署包支持这些保护不等于云端已经启用；以实际部署与外部验收记录为准。

## 站内反馈邮件

匹配控制函数使用现有 `ai_authorizations` 管理员专用集合。上线时须核实普通非唯一单字段 `purge_after ASC` 索引。授权申请收据最短保留2天，反馈收据最短保留30天；有流量时每5分钟最多处理8条过期收据，事务重读后才删除。清理失败不改变业务提交结果；空闲时不保证按时物理删除，保留期结束并实际删除后也不保证旧请求编号永久去重。配额记录与其他类型不由该清理删除。

登录用户可提交问题、内容意见或改进建议。请在服务进程和管理员运行配置助手的终端中，将 `DRAMAGO_FEEDBACK_SMTP_USER` 设为同一个 QQ 邮箱。系统只向这个账号自身投递，表单上的可选邮箱仅用于回复。反馈文字仅用于邮件投递，控制库只保留账号哈希、内容哈希、反馈编号及投递状态等元数据。每账号每天最多 3 次，全站每天最多 100 次，同一提交编号不会自动重复发信。

邮件功能默认关闭。上线后，由管理员在腾讯云交互终端运行部署包内 `operations/configure-feedback-mail.py`，并指定已核实的发布目录与完整清单 SHA。它会在隐藏输入框读取 QQ 邮箱的 SMTP 授权码，先验证发信服务，再安装仅供应用读取的系统凭据。不要使用 QQ 登录密码，也不要把授权码放进聊天、环境变量、源码、命令行或工单。未完成配置时网站仍能启动，反馈入口明确提示暂不可用。

成功提示表示邮件服务器已接受投递；不代表收件箱已确认收到。投递结果不确定时页面保留提交编号，不自动重发。实际邮箱收件、垃圾邮件分类及云端凭据加载仍须单独验收。

## 构建与启动

从项目根目录运行 `node scripts/package-tencent-web-function.mjs`，输出独立的 `artifacts/tencent-web-function-*` 目录及 SHA-256 清单。构建不读取真实凭据，不复制 `.env`、数据库或用户作品。

为已备案网站打包时可传入 `--icp-number=辽ICP备2026026971号-1`。使用备案控制台中与该域名对应的完整网站备案号，生成带工信部链接的首页页脚，并将备案号写入包清单。

在打包目录中设置 `.env.example` 列出的环境变量，再运行 `node server.mjs`。仅把变量配置进操作系统或云函数环境，示例文件不会被自动加载。服务默认监听 `127.0.0.1:9000`。

SCF Web 函数需选 Node.js 20.19 或兼容运行时，监听 `0.0.0.0:9000`。从项目根目录运行 `py -3 scripts/archive-tencent-web-function.py artifacts/tencent-web-function-实际后缀`，按 SHA-256 清单校验并生成 ZIP，自动保存 `scf_bootstrap` 的 Unix 0755 权限。该命令拒绝覆盖已有 ZIP。

部署前核对函数及 HTTP 网关均能容纳 Provider 执行和鉴权/收尾开销；若网关无法提供所需窗口，本方案不得用于长任务。包里没有自动部署脚本或平台访问密钥。打包时仅为 Web 产物注入 `transportProfile:'web_function'`，既有 EdgeOne 浏览器仍保留 120 秒限制。

部署目标的用户访问入口必须是配置的精确 HTTPS Origin。域名、CloudBase 允许来源、TLS 和访问范围需匹配。`DRAMAGO_PUBLIC_ORIGIN` 只是应用校验设置，不会自行绑定或验证域名。

## 验收

快速回归：`node --test test/tencent-web-function.test.mjs`（项目根目录）。

慢速本地验证：`node scripts/qa-tencent-web-long.mjs`。请求经过两个真实的本地 HTTP 服务；延迟 175 秒后返回合成内容，并核对同一 ID 不会再次调用 Provider。身份和授权使用受控替身，没有真实腾讯认证或收费模型请求；不能替代云端网关验收。

## 云端准入条件

先核对资源和预算、平台数据边界、域名备案、函数及网关超时、日志配置、访问控制与回滚方案，再部署隔离预览。云端合成长任务通过后才评估真实模型验收；真实模型阶段须有明确预算和单次授权。

## 独立 HTTPS 入口准备

`https-entry-config.mjs` 生成独立 Caddy 配置候选：仅 IPv4 `0.0.0.0:443`，根域名代理至 `127.0.0.1:9000`，www 以 308 跳到根域名，严格检查 SNI/Host。证书方案使用 ACME TLS-ALPN，关闭独立进程的 HTTP 自动跳转与 HTTP 验证，保留已有 80 服务。330/360 秒窗口、禁止代理重试、关闭访问/错误日志及独立证书存储与现有应用隔离。

`lighthouse-https-prepare.mjs --prepare` 先校验候选配置，再用临时证书与本机随机端口检查实际已部署服务的路由、后端文件不暴露、匿名 401、www 跳转及 SNI 不匹配 421。通过后只将配置、未安装的 systemd unit 和停止独立 HTTPS 服务的回滚脚本保存到 `/opt/dramago/prepared/https-<配置哈希前12位>`。不启用 443、不申请公众证书、不改原 Caddy，也不改应用监听或运行模式。相同内容可复核，已有文件不同则停止。

打包运行 `node scripts/package-lighthouse-https-preparation.mjs`；生成 shell 包还会以同一候选配置的私有变体，调用已部署哈希匹配模块再做 175 秒合成长任务。`Caddyfile.https-prepared` 是本地可审阅候选，不等于已部署。

正式启用前仍需核实发布条件、配置哈希、443 防火墙及证书、CloudBase 来源与版本、实际登录/创作等验收。unit 自身要求 `/etc/dramago/https-release-approved` 标记；准备工具不创建该标记、不安装或启动 unit。独立进程不接管已有 80；正式 HTTP 跳转仍需在核对原站点后单独集成。真实模型调用和浏览器 BYOK 不由该工具解锁。

腾讯官方参考：

- [Web 函数与 9000 端口](https://cloud.tencent.com/document/product/583/56124)
- [SCF 执行配额](https://cloud.tencent.com/document/product/583/11637)
- [CloudBase 普通函数与 HTTP 函数配置](https://docs.cloudbase.net/cloud-function/function-configuration/config)
- [Web 函数测试及响应 Body 日志说明](https://cloud.tencent.com/document/product/583/56125)
- [平台日志与用户日志](https://cloud.tencent.cn/document/product/583/60336)

上述日志文档只支持其明确描述的范围，不证明请求正文、敏感头或所有诊断设施都不留存。

## 可灵制作台

本机开发从仓库根目录运行 `node scripts/build-browser-local.mjs`。已登录官方可灵 CLI 的开发者可使用 `node scripts/preview-production-workbench.mjs 8796 --desktop-owner` 打开控制台打印的本机私人入口，验证本人余额。普通预览保持离线。浏览器报价只读价目表，查询余额只请求供应商账户信息。

腾讯云部署采用常驻 Node.js 22.13 或更新版本、支持 H.264/AAC 的 FFmpeg 及持久磁盘。将以下配置置于服务端，目录放在静态站点目录以外，使用专属系统用户和私有权限。

- `DRAMAGO_PUBLIC_ORIGIN` 填站点 HTTPS 来源。`DRAMAGO_PRODUCTION_DIR` 填作品数据库、参考图、成片和物料包的绝对目录。`DRAMAGO_FFMPEG` 可指定 FFmpeg 位置。
- `DRAMAGO_KLING_MODE=web_oauth` 启用逐用户授权。`DRAMAGO_KLING_DATA_DIR` 是保存加密授权记录的私有绝对目录。`DRAMAGO_KLING_SEAL_KEY` 使用密钥管理器提供的 32 字节随机密钥（base64），备份时配套保管，避免直接覆盖正在使用的密钥。
- 为本站注册一个可灵 OAuth 客户端，回调地址为 `https://站点域名/api/production/kling/callback`。可使用既有的专属 `DRAMAGO_KLING_CLIENT_ID`，或在部署包目录由管理员运行 `node kling-account-oauth.mjs --register-site-client`。普通访问和打包不会发起注册。
- `DRAMAGO_PRODUCTION_GENERATION=approved` 仅用于启用收费任务处理，用户逐次确认费用和整项预算后才会创建相应任务。需要附加图片时，可灵网页 MCP 的官方上传和静态素材主机按实际票据配置 `DRAMAGO_KLING_REFERENCE_UPLOAD_HOSTS` 和 `DRAMAGO_KLING_REFERENCE_MEDIA_HOSTS`。成片交付可另行补充 `DRAMAGO_KLING_MEDIA_HOSTS`。
- 反向代理须允许本站回调查询和媒体流，并避免记录回调参数、认证头与正文。保留该数据库和媒体目录才能在服务重启后接续任务。开发期间可单独启用余额查询，无需打开收费任务。

可灵官网公布的是面向用户的灵感值定价。这里不把开放平台 API 资源包单位或未经核验的模型价格当作灵感值。公开费率的日期及出处维护于 `browser-local/production-pricing.mjs`。用户页面上的可选人民币金额依据其填写的购买价格换算。
