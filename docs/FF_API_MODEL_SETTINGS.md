# 红果后台模型与密钥

[本次后台实测与入口](design/admin-simplify/README.md) · [原版 Figma 设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=99-1920) · [UI 规范](https://github.com/xyq-dev/workflow-ui-library/tree/ce8c649ab7e40a8b722ecb3f62f50b2925f1b158) · [FF API 接口基线](https://github.com/xyq-dev/ff-api/tree/0a52486f1f68652477ee5c5af1c4c23cbc413d5d)
[桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=103-3273&starting-point-node-id=103-3273) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=103-12500&starting-point-node-id=103-12500)

## 管理员操作

1. 从「AI 大模型 → 渠道与密钥」进入 FF API 行的「接入设置」，首次点击「添加密钥」，后续用「管理密钥」更换。服务地址固定为 `https://api.playhubs.cn/v1`。保存只写入加密配置。
2. 点击「同步模型」。服务端读取一次 `GET /v1/models`，按当前密钥可见的模型 ID 生成目录。只有明确同步才刷新目录。没有可选项时检查 FF API 的模型权限。
3. 从目录搜索模型，点击「用于编剧」，或从「AI 大模型 → 功能配置 → 编剧 → 配置」依次选择渠道和模型，然后保存草稿。切换渠道会清空未保存的模型。若历史 ID 已下架，请手动选择新模型。
4. 验证草稿可能计费。确认后红果仅发送一次 `POST /v1/chat/completions` 检查中文标题及模型 ID。结果未知时先在 FF API 核对调用记录。成功后还需「确认启用」，其间原配置继续生效。FF API 内部的转发与结算以其自身记录为准。

更换通用密钥后，重新同步目录、保存草稿、验证并启用后，新任务才改用新密钥。已提交任务继续使用原凭据。停用旧密钥前应先检查是否还有未完成的任务。FF API 管理模型价格，红果继续按会员额度计次。

## 适用功能

| 入口 | 本次行为 |
| --- | --- |
| 从剧名启动的「AI 一键创作」 | 使用已启用的编剧渠道，任务记录 FF API 和原始模型 ID |
| AI 自动创作、系列编剧、候选剧本、拆解 | 沿用各自现有配置 |
| 生图、配音 | 直连渠道的密钥可供草稿显式绑定。原有媒体服务及定价开关不变。未接入草稿验证的渠道会显示原因并禁止验证 |
| 视频 | FF API 不提供视频配置。[百炼入口](design/bailian-model-studio/README.md)可管理固定视频模型的共享媒体密钥和查询权限 |

原有 DeepSeek、OpenAI、百炼、Claude 各自的设置仍可访问。新保存的 MiniMax 密钥供配音草稿使用。百炼媒体密钥由 API 和 Worker 重载，轮换前须先处理在途任务。红果无须导入 FF API 的分时价格，也无须保存其上游供应商密钥。

## 部署与回退

新增单项迁移 `20261205000100_writing_provider_ff_api`，仅扩展 `title_writing_run` 和 `title_writing_call` 的供应商约束。保留原有百炼支持状态。未执行时可以发布应用并保存配置，FF API 编剧无法启用。启用前请运维核对迁移账本和两条有效约束。迁移需独立授权，在备份后按单项执行，不连带历史待执行项，不运行 drafts。旧百炼草稿不能直接接在本迁移之后执行。

上线前备份数据库和同一时点的模型、功能、用量及媒体配置。旧服务可能无法读取新增字段或 FF API 任务。没有新增配置或任务时可按原发布手册回退应用。若已有新写入，先暂停相关操作、核对任务与备份差异，保全现有数据并评估兼容性，勿覆盖线上文件或删除任务。

## 本地验收

`pnpm verify` 运行常规检查。浏览器验收与 Admin model settings CI 共用脚本，依赖本机已安装的 Chromium。以下命令使用临时加密文件、隔离登录与内存中的 FF API 响应。

```sh
NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:3841 pnpm exec turbo run build --filter=@ai-drama/api --filter=@ai-drama/web
ADMIN_MODELS_BROWSER_ACCEPTANCE=local-temporary-storage ADMIN_MODELS_EVIDENCE_DIR="$(mktemp -d)" node scripts/admin-models-browser-acceptance.mjs
```

截图和浏览器验收摘要见该次 CI 的 `admin-model-settings-evidence`。保存与浏览产生零次模型请求，模拟验证与模型目录分别计数。正式额度、真实回复和费用仍需单独授权验收。
