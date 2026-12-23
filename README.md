# wb2api

> 自托管的 WorkBuddy 模型网关：统一管理账号池与模型，向 OpenAI 和 Anthropic 兼容客户端提供本地接口。

[![Node.js >= 22](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies: none](https://img.shields.io/badge/dependencies-none-success.svg)](package.json)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)

wb2api 把你有权使用的 WorkBuddy 账号接入自己的主机，提供 **OpenAI Chat Completions**、**OpenAI Responses** 和 **Anthropic Messages** 三个兼容入口，并附带一个克制、实用的中文管理控制台。项目只有一个 Node.js 进程，没有运行时依赖，也没有前端构建步骤。

> **免责声明**：本项目是独立的非官方开源项目，与 WorkBuddy、腾讯、OpenAI 或 Anthropic 没有关联，也不提供任何官方兼容性担保。它使用 WorkBuddy 的登录流程和非公开接口，上游变更可能导致部分功能失效。请只使用你获授权的账号，并自行评估上游服务条款与账号风险。

## 特性

- **三协议兼容**：OpenAI Chat Completions、OpenAI Responses、Anthropic Messages，支持流式 SSE 与非流式响应，以及模型发现。
- **账号池**：通过 WorkBuddy 官方授权页添加多个账号；按账号拉取并启用模型、选择默认账号、异常重试与账号冷却。
- **模型路由**：为客户端暴露已选模型，支持模型别名，以及 `auto` / `default` 自动选择默认模型。
- **中文管理台**：账号、模型、密钥、别名、用量、签到、搜索与媒体权限、系统诊断和密码修改都在同一个页面。原生 JavaScript，无第三方前端库。
- **可选增强能力**：带来源的联网搜索、可选的智能综述、图像生成与编辑、视频任务提交与轮询，均默认保守处理，用户显式开启后才会使用。
- **本地优先**：网关 API 密钥、用量和设置保存在本机数据目录，账号令牌使用本地主密钥封装加密。
- **易于部署**：Node.js 22+，零依赖；支持自定义监听地址、端口与子路径前缀，适合放在 HTTPS 反向代理后自用。

## 支持的接口

所有 `/v1/*` 模型接口都使用**网关 API 密钥**，而不是 WorkBuddy 账号令牌或管理密码。原生 OpenAI / Anthropic 客户端使用的认证头均可识别（`Authorization: Bearer …` 或 `x-api-key`）。如果设置了前缀（例如 `/wb2api`），请在下列路径前加上该前缀。

| 功能 | 方法与路径 |
| --- | --- |
| OpenAI Chat Completions | `POST /v1/chat/completions` |
| OpenAI Responses | `POST /v1/responses` |
| Anthropic Messages | `POST /v1/messages` |
| 模型目录 | `GET /v1/models` |
| 协议发现（需鉴权） | `GET /v1` |
| 存活检查（无需密钥） | `GET /healthz` |

示例：网关监听 `127.0.0.1:8787`、前缀为空时，Anthropic 客户端的 Base URL 填 `http://127.0.0.1:8787`；OpenAI SDK 的 Base URL 填 `http://127.0.0.1:8787/v1`。使用前缀 `/wb2api` 时对应为 `http://127.0.0.1:8787/wb2api` 与 `…/wb2api/v1`，最终请求路径为 `/wb2api/v1/messages` 等。

请求只能使用在控制台中为账号启用的模型；未列出的模型返回 `model_not_found`，未启用的模型返回 `model_disabled`。响应转换支持常见文本、图片输入、工具调用与推理字段，但兼容层不是对官方协议的逐项实现，客户端特有扩展字段可能被忽略或不支持。

### 扩展接口

以下接口同样使用网关 API 密钥：

- **联网搜索**：`POST /v1/web/search`，请求体 `{ "query": "…", "max_results": 5 }`（1–50）。返回 `sources`；开启智能综述后还会生成带来源的回答，可能消耗模型额度。搜索需要先开启 `searchAgent` 权限，智能综述还需要单独的 `agentic` 权限。
- **媒体模型**：`GET /v1/media/models` 查询可用的图像 / 视频能力。
- **图像**：`POST /v1/images/generations`（生成）与 `POST /v1/images/edits`（参考图编辑）。
- **视频**：`POST /v1/videos/generations` 提交异步任务并返回任务 ID；用 `POST /v1/videos/tasks` 和 `{ "task_id": "…" }` 轮询状态或结果。接口不会在单次 HTTP 请求中等待视频生成完毕，也不会自动下载结果到本地。
- **账号权益**：`GET /v1/media/benefits` 查询当前账号权益；`POST /v1/media/benefits/claim` 尝试领取权益（需要媒体权限，可能扣除积分或受账号等级限制）。
- **安全诊断**：`POST /plugins/diagnostics`，只接受白名单内的诊断配置或动作；不会执行本地 CLI 命令，也不返回凭据。

媒体模型目录、图像 / 视频生成与任务查询、权益领取默认关闭；需先在管理控制台显式开启 `media` 权限并确认可能消耗上游积分。搜索需要 `searchAgent` 权限，智能综述由单独的 `agentic` 权限控制。搜索、媒体、签到与权益领取依赖账号权限和上游可用性，本项目不声称所有这些能力都已在真实付费账号上验证。

## 快速开始

### 环境要求

- Node.js **22 或更高版本**
- 可运行现代浏览器的终端，用于首次配置和授权 WorkBuddy 账号
- 建议只在可信内网使用；若要跨网络访问，请在前面加 HTTPS 反向代理

项目没有 npm 依赖，克隆后无需 `npm install`。

```sh
git clone https://github.com/56dz/workbuddy2api.git
cd workbuddy2api
```

### 首次启动

Linux / macOS：

```sh
export WB2API_ADMIN_PASSWORD='请替换为足够长的随机管理密码'
npm start
```

Windows PowerShell：

```powershell
$env:WB2API_ADMIN_PASSWORD = '请替换为足够长的随机管理密码'
npm start
```

默认访问地址是 <http://127.0.0.1:8787/>。如果设置了 `WB2API_BASE_PATH=/wb2api`，管理台位于 `http://127.0.0.1:8787/wb2api/`。

1. 用环境变量中的初始管理密码登录控制台，然后在控制台里修改管理密码。首次成功登录会结束引导模式；此后只使用本地保存的密码哈希，环境变量中的引导密码不再能登录。初始密码至少需要 8 个字符。
2. 如果没有任何启用的 API 密钥，启动时会生成一个引导密钥，并把明文写入 `data/first-key.txt`（在支持 POSIX 权限的平台上为 `0600`）。它是敏感凭据；登录后建议为每个客户端单独创建密钥，并禁用或删除引导密钥。设置 `WB2API_PRINT_KEY=0` 可阻止把新生成的引导密钥写到这个文件。
3. 打开「账号与模型」，点击「添加 WorkBuddy 账号」，在 WorkBuddy 官方授权页面完成登录。支持国内与国际区域入口；授权成功后可刷新账号的模型目录。
4. 启用要对外提供的模型，必要时选择默认账号，并在「设置与路由」中配置模型别名、自动重试、冷却或自动签到。
5. 在「API 密钥」中创建客户端密钥。把网关地址、密钥和已启用模型填入客户端后发起一次非流式或流式对话进行验证。

### 配置

命令行参数优先于环境变量。没有在命令行中显式指定 `--port` 等选项时使用下列配置：

| 环境变量 | 命令行参数 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `WB2API_HOST` | `--host` | `127.0.0.1` | 监听地址。 |
| `WB2API_PORT`（也兼容 `PORT`） | `--port` | `8787` | 监听端口。 |
| `WB2API_BASE_PATH` | `--prefix` | 空 | 子路径前缀，例如 `/wb2api`；只能是简单的绝对路径段。 |
| `WB2API_DATA` | `--data` | `./data` | 私有运行数据目录。 |
| `WB2API_ADMIN_PASSWORD` | — | 无 | 首次登录的引导管理密码，至少 8 字符；设置正式密码后可从环境中移除。 |
| `WB2API_PRINT_KEY` | — | 启用 | 设为 `0` 时不把首次生成的引导密钥写入 `first-key.txt`。 |

例如在局域网监听 `0.0.0.0:32768` 并提供 `/wb2api` 子路径：

```sh
WB2API_BASE_PATH=/wb2api npm start -- --host 0.0.0.0 --port 32768
```

PowerShell 中没有内置的 `FOO=bar command` 语法，先设置 `$env:WB2API_BASE_PATH = '/wb2api'`，再运行 `npm start -- --host 0.0.0.0 --port 32768`。

### 反向代理

默认是明文 HTTP。不要把管理台直接暴露在不可信公网上；请使用 HTTPS、访问控制，必要时通过防火墙限制来源。反向代理需要保留子路径并关闭流式响应缓冲。以网关本身通过 `--prefix /wb2api` 启动为例：

```nginx
server {
    listen 443 ssl;
    server_name gateway.example.com;
    ssl_certificate     /etc/letsencrypt/live/gateway.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/gateway.example.com/privkey.pem;

    client_max_body_size 40m;

    location /wb2api/ {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 700s;
    }
}
```

此时客户端 Base URL 是 `https://gateway.example.com/wb2api`（OpenAI SDK 再加 `/v1`）。管理会话 Cookie 限定在配置的子路径，设计为同源管理，不依赖跨源后台访问。

## 数据与安全

数据目录（默认项目下的 `data/`）应当作为**单个敏感整体**备份和保护：

| 路径 | 用途 |
| --- | --- |
| `state.json` | 设置、账号元数据、模型目录、用量统计、网关密钥等运行状态。 |
| `.master` | 解密账号令牌所需的本地主密钥材料。 |
| `accounts/*.json` | 各账号的元数据和加密封装的访问 / 刷新令牌。 |
| `first-key.txt` | 首次引导生成的网关 API 密钥；若 `WB2API_PRINT_KEY=0` 则不创建。 |

- 不要提交 `data/`、`env/`、`.env`、令牌或真实用户数据；仓库的 `.gitignore` 已忽略这些常见路径。Issue 和讨论中不要把任何真实密钥贴出来。
- 丢失或损坏 `.master` 后，已保存的 WorkBuddy 登录会话将无法解密，只能重新授权账号。升级、迁移或重装前请先备份完整数据目录，并限制文件系统访问权限。
- 网关 API 密钥、管理密码和 WorkBuddy 账号令牌互相独立。停用或删除网关密钥不会退出上游账号；移除账号前需要先在控制台禁用它并确认不会再被路由。
- 管理会话使用 `HttpOnly`、`SameSite=Strict` Cookie；修改管理密码后会清除现有会话并退出当前登录。它不是多用户权限系统，不要将控制台共享给不受信任的人。
- 提示词、图片和生成请求会转发到 WorkBuddy 上游，请按任何云端模型服务同等对待，不要发送不允许离开主机的敏感数据。
- 可选搜索、生成内容和权益操作会产生访问记录；开启前请确认上游额度、计费规则和账号授权范围。

## 项目结构

```text
.
├── src/
│   ├── main.mjs          HTTP 入口、子路径挂载、生命周期与健康检查
│   ├── admin.mjs         管理 API、鉴权、密码和静态文件服务
│   ├── upstream.mjs      WorkBuddy OAuth、模型、计费与签到适配
│   ├── transport.mjs     协议入口与兼容转换层
│   ├── gateway.mjs       账号池、模型选择、重试冷却与维护任务
│   ├── api.mjs           OpenAI / Anthropic / Responses 请求调度
│   ├── respond.mjs       三种协议的响应与流式事件转换
│   ├── stream.mjs        SSE 流、推理内容与用量统计
│   ├── relay.mjs         上游流式响应转发
│   ├── features.mjs      搜索、智能综述、媒体和安全诊断
│   ├── store.mjs         原子 JSON 持久化、凭据加解密与状态投影
│   ├── auth.mjs          网关密钥生成与校验
│   ├── crypto.mjs        本地加密封装工具
│   └── sse.mjs           SSE 编解码工具
├── public/
│   ├── index.html        中文管理页面
│   ├── app.js            原生前端逻辑
│   ├── style.css         单色样式
│   └── base.js           子路径运行时配置
├── vendor/
│   ├── request-transforms.mjs      社区参考实现转换（MIT）
│   └── request-transforms.LICENSE  第三方许可声明
├── test/
│   ├── all.mjs           依次执行全部离线回归
│   └── *.mjs             协议、安全、登录、调度与客户端兼容测试
├── LICENSE               GPL-3.0 全文
├── package.json
└── README.md
```

## 开发与测试

运行全部离线测试：

```sh
npm test
```

也可以单独运行回归：

```sh
node test/smoke.mjs
node test/account-session-check.mjs
node test/ui-login-check.mjs
```

测试会在临时目录和本机回环地址上启动独立的 HTTP 服务与模拟上游，不读取真实账号文件，不连接生产网关，也不调用付费接口。覆盖范围包括：管理鉴权与子路径挂载、密钥及模型开通、OpenAI / Anthropic / Responses 客户端流式与非流式转换、推理与工具调用、登录 UI 及弹窗回退、加密凭据下的会话保持、搜索/媒体权限门槛、签到重试、凭据隔离和私有文件拒绝访问等。

这些都是离线集成回归，**不等同于真实 WorkBuddy 账号的上游端到端验收**；上游协议、账号等级、真实搜索、付费媒体和签到可用性可能随官方调整而变化。首次部署后请用自己的测试账号验证所需模型与功能路径。

参与贡献时请保持以下约定：

1. 保持零运行时 npm 依赖、原生 ESM 和无需构建的管理台。
2. 协议或安全相关改动需补充对应测试，并保证 `npm test` 全部通过。
3. 不要提交真实令牌、Cookie、账号 UID、内网地址或生产数据；发现漏洞时优先私下联系维护者，并在公开 Issue 中先做去敏处理。
4. 第三方代码需保留其原始许可与署名；本项目主体以 GPL-3.0 发布。

## 已知限制

- 非官方项目，无 SLA、无付费支持，也不保证和所有 OpenAI / Anthropic SDK 或客户端完全兼容。
- WorkBuddy 上游接口并非稳定的公开契约，字段、模型名称、URL、风控与账号权限可能随时变化；上游失败无法由网关可靠绕过。
- 媒体生成、智能综述、签到、权益领取和部分账号操作依赖特定账号资格；真实账号在线行为没有纳入本仓库的匿名自动化验证。
- 仅面向单进程、本地 JSON 持久化的个人或小团队场景，不包含多租户、RBAC、集中式数据库、队列或高可用方案。
- 不会执行桌面客户端的本地 CLI、自动化脚本或设备桥接；只提供自托管 HTTP API 与管理界面。

## 致谢与许可

- 登录流程、请求安全与渠道兼容转换参考了 [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)。相关 MIT 许可见 [vendor/request-transforms.LICENSE](vendor/request-transforms.LICENSE)，感谢原作者 LaoDing 的工作。
- wb2api 主体以 **GNU General Public License v3.0** 发布，完整条款见 [LICENSE](LICENSE)。

使用本项目即表示你理解上述非官方集成、账号安全、服务条款及数据合规风险，并自行承担部署与使用责任。
