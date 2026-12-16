# 红果后台 · 阿里云百炼

2026-12-16 · 「AI 大模型 → 阿里云百炼」沿用 `/admin/ai-models/bailian`。侧栏和「渠道与密钥」中的供应商名也可进入。只对有相应权限的管理员开放，创作者无需接触密钥。

## 如何配置

| 功能 | 可用模型 | 操作及生效条件 |
| --- | --- | --- |
| 编剧 | `qwen-plus`、`qwen4-max`、`qwen3.6-flash` | 「编辑设置」保存按量密钥、北京业务空间与默认模型。「检测连接」查目录。「配置编剧」内选择模型，保存草稿、确认验证费用、验证通过后另行确认启用。已有草稿优先于默认值。 |
| 分镜生图 | `qwen-image-3.0` | 「媒体密钥」管理共享槽。「配置生图」沿用原草稿验证与启用。 |
| 镜头视频 | `wan2.6-i2v-flash` | 固定图生视频模型。和生图共用媒体密钥，可独立查权限。单价按秒，沿用现有正式视频开关和报价流程，不新增视频生成按钮。 |
| 角色配音 | `qwen3-tts-flash` | 「配音密钥」一起保存专用密钥与北京业务空间。「配置配音」验证并启用逐句配音。服务端须已选择 `REAL_MEDIA_VOICE_PROVIDER=dashscope-media`。 |

- 使用北京按量付费凭据，拒绝套餐密钥。保存不调用模型。编剧目录、媒体「查权限」均仅读取所选模型推理权限。未设媒体空间时，查询填写的业务空间仅用于本次查询。查到权限不保证额度、计价、路由或生成可用。
- 媒体换钥会触发 API 重载，Worker 提交前重读。换钥前先处理在途任务，换钥后核对绑定，重新保存和验证。配音不借用编剧或媒体密钥。图片、视频和配音分别检查价格版本与正单价。正式使用仍需 [媒体运行手册](../../REAL_MEDIA_RUNBOOK.md) 和 [逐句配音说明](../../BAILIAN_CREATOR_SPEECH.md) 中的运行条件及用户确认。
- 首页自动创作和按剧名编剧使用已启用的模型，缺少迁移或凭据时停止。已有任务继续使用冻结的配置。模型不匹配、未确认的续写及无效凭据均不自动重发。文本模型不能单独满足成片视觉检查。保留历史 `qwen` 标识与原有其他渠道。
- 参考[百炼概览](https://docs.bailian.console.aliyun.com/zh/model-studio/what-is-model-studio)、[结构化输出](https://docs.bailian.console.aliyun.com/zh/model-studio/qwen-structured-output)、[查询模型授权](https://help.aliyun.com/zh/model-studio/list-model-permissions)。本次验证使用模拟传输，未检查真实账号的授权、可用额度或出片效果。

## 数据和发布

- `GET /api/v1/admin/media-keys` 返回脱敏状态。生图与视频复用 `PUT /api/v1/admin/media-keys` 的 `DASHSCOPE_MEDIA_API_KEY` 槽。`PUT /api/v1/admin/media-keys/bailian-speech` 同时保存密钥、空间，`POST /api/v1/admin/models/bailian/permissions` 在服务端选取凭据、模型及固定主机。管理员写入和权限查询校验站点会话、操作权限、CSRF 与版本。旧版本请求冲突时重新读取，切勿盲目重试。
- 发布前暂停新任务与配置写入，排空队列。核实 API 与 Worker 指向同一私有目录及主密钥，备份并验证数据库、站点配置、模型库、媒体库、功能配置和用量文件的同一时点副本。媒体库 `media-keys.enc` 可读旧版本，写入新字段后旧服务可能不兼容。预检读取已初始化的托管配置，缺文件或解密异常时停止。
- 仅在明确授权后运行 `pnpm --filter @ai-drama/database migrate -- --only 20261216000100_bailian_writing`。必须先有七项基础迁移及 `20261016000100_writing_provider_anthropic`、`20261019000100_auto_creation`、`20261205000100_writing_provider_ff_api`。核对迁移账本和校验和。已执行且约束正确就跳过，缺依赖、漂移或拿不到锁则停止。不要执行旧草案、补跑其他迁移或运行全量迁移。
- 在一个事务内以 `ACCESS EXCLUSIVE NOWAIT` 锁定 `title_writing_run`、`title_writing_call`、`auto_creation_run`、`auto_creation_call`，仅扩展已验证的 `provider_key` 约束，不改业务行。兼容已有的百炼标题约束。迁移后检查四表行数不变、约束有效、旧渠道仍在且接受 `bailian`，确认迁移账本仅新增目标条目。
- 发布后保持原密钥、路由与开关。只读验收，不点击真实检测或生成。失败时先停写。未产生新配置或任务时可回退应用，保留扩展约束。有新写入时保存现场并核对旧版兼容性，不覆盖新配置、不删数据、不做反向迁移。

## 界面对照与验收

沿用[后台原设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=99-1920)、[桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=103-3273&starting-point-node-id=103-3273)和[手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=103-12500&starting-point-node-id=103-12500)的布局、颜色、图标和抽屉。局部扩展未新增 Figma 画板。中央设计仓库已更名为 [project-playbook](https://github.com/xyq-dev/project-playbook/tree/a4bda0a116ca9c524088953be8cd52942d464d4b)，本轮固定该版本。

旧界面与新界面均使用同一测试模型目录，空配置可对照。截图为完整页面，可点击原图。绑定态采用模拟验证，刻意保留未定价的视频和未就绪的媒体运行环境。

| 页面 | 桌面 1440 × 900 | 手机 390 × 844 |
| --- | --- | --- |
| 原有布局 | [![桌面原界面](before-1440.png)](before-1440.png) | [![手机原界面](before-390.png)](before-390.png) |
| 空配置 | [![桌面空配置](after-1440.png)](after-1440.png) | [![手机空配置](after-390.png)](after-390.png) |
| 测试绑定 | [![桌面绑定](bound-1440.png)](bound-1440.png) | [![手机绑定](bound-390.png)](bound-390.png) |

另查 [320 像素窄屏](bound-320.png)。测试覆盖导航、空状态、套餐密钥拦截、保存重读、四项权限查询、三项草稿的费用确认与手动启用、媒体分开计价、敏感信息不回显。检查无横向滚动，按钮不裁切，四个图标均留在对应功能行内。

复现时先构建 API 和 Web。使用独立临时目录、随机测试口令与临时主密钥，设置 `ADMIN_AI_MODELS_ISOLATED=local-temporary-storage`、`ADMIN_AI_MODELS_RUNTIME_DIR`、`ADMIN_MODELS_TEST_PASSWORD` 和 `MODEL_ADMIN_MASTER_KEY`。运行 `scripts/admin-ai-models-isolated-server.mjs`，将 `ADMIN_AI_MODELS_API_PORT` 对齐 Web 构建时的 API 端口。Web 仅监听 `127.0.0.1:3822`。用相同隔离环境运行 `node scripts/admin-bailian-browser.mjs`，按需传 `CHROMIUM_PATH` 及截图目录 `ADMIN_AI_MODELS_REVIEW_DIR`。隔离 API 禁止出站请求，浏览器脚本写入前检查隔离标记。退出后停止两端进程并移除本次临时配置。
