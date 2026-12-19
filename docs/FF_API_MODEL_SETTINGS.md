# 红果后台模型与密钥

[当前设计、截图及生产前提](design/admin-model-channels/README.md) · [Figma 交互说明](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=263-61667) · [桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=262-23242&starting-point-node-id=262-23242) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=262-48520&starting-point-node-id=262-48520)

## 分镜生图

从「AI 大模型 → 渠道与密钥」选择「FF API · 图片」，填入专用 Key、检测连接、保存密钥。若选择共用原有 FF API 通用密钥，先同步模型。只读目录不生成图片。到「功能配置 → 分镜生图」选定渠道和模型，核对单价、确认试生成。测试通过后另行保存并启用。更换密钥、模型或报价需要重新验证。缺少价格或生产授权时按[上线前检查](design/admin-model-channels/README.md#接口与上线前检查)处理。

## 编剧

1. 从「AI 大模型 → 渠道与密钥」进入「FF API · 通用」行右侧的编剧接入设置，首次点击「添加密钥」，后续用「管理密钥」更换。服务地址固定为 `https://api.playhubs.cn/v1`。保存只写入加密配置。
2. 点击「同步模型」。服务端读取一次 `GET /v1/models`，按当前密钥可见的模型 ID 生成目录。只有明确同步才刷新目录。没有可选项时检查 FF API 的模型权限。
3. 从目录搜索模型，点击「用于编剧」，或从「AI 大模型 → 功能配置 → 编剧 → 配置」依次选择渠道和模型，然后保存草稿。切换渠道会清空未保存的模型。若历史 ID 已下架，请手动选择新模型。
4. 验证草稿可能计费。确认后红果仅发送一次 `POST /v1/chat/completions` 检查中文标题及模型 ID。结果未知时先在 FF API 核对调用记录。成功后还需「确认启用」，其间原配置继续生效。FF API 内部的转发与结算以其自身记录为准。

更换通用密钥后，重新同步目录、保存草稿、验证并启用后，新任务才改用新密钥。已提交任务继续使用原凭据。停用旧密钥前应先检查是否还有未完成的任务。FF API 管理模型价格，红果继续按会员额度计次。

## 适用功能

| 入口 | 本次行为 |
| --- | --- |
| 从剧名启动的「AI 一键创作」 | 使用已启用的编剧渠道，任务记录 FF API 和原始模型 ID |
| 首页自动创作 | 仅 DeepSeek，绑定 FF API 时提示当前入口不可用，不自动改用其他渠道 |
| 系列编剧、候选剧本、拆解 | 保留各自原有的 DeepSeek 支持 |
| 配音工作台 | 独立使用[百炼后台配置](design/bailian-voice-admin/README.md)，不使用编剧渠道和密钥 |
| 独立分镜 | 已启用 FF API 图片或通用渠道时可按文字生成单张竖版候选，保留手动上传与采用 |
| 图片编辑、图生视频和音乐 | 本次不接入，保留历史资产、上传、演示和本地处理 |

FF API 目录中的模型 ID 由中转服务返回，模型名不代表启用了相同品牌的直连渠道。旧密钥仍保存在原加密文件内。已停用的渠道不能新建、重试或转发，历史记录继续可读。

## 部署与回退

本次新增图片凭据与功能绑定无需数据库迁移。此前已执行的 FF API 和百炼迁移原样保留。切换前必须排空任务，包括等待外部结果和待核对的提交回执。无法确认时停止切换。

上线前备份数据库和同一时点的模型、功能、用量及媒体配置。旧服务可能无法读取新增字段或 FF API 任务。没有新增配置或任务时可按原发布手册回退应用。若已有新写入，先暂停相关操作、核对任务与备份差异，保全现有数据并评估兼容性，勿覆盖线上文件或删除任务。

## 本地验收

`pnpm verify` 运行常规检查。浏览器验收与 Admin model settings CI 共用脚本，依赖本机已安装的 Chromium、FFmpeg 和 FFprobe。以下命令使用临时加密文件、隔离登录与内存中的 FF API 响应。

```sh
NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:3841 pnpm exec turbo run build --filter=@ai-drama/api --filter=@ai-drama/web
ADMIN_MODELS_BROWSER_ACCEPTANCE=local-temporary-storage ADMIN_MODELS_EVIDENCE_DIR="$(mktemp -d)" node scripts/admin-models-browser-acceptance.mjs
```

截图和浏览器验收摘要见该次 CI 的 `admin-model-settings-evidence`。保存与浏览产生零次模型请求，模拟验证与模型目录分别计数。正式额度、真实回复和费用仍需单独授权验收。
