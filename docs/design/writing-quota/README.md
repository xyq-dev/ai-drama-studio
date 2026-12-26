# 红果后台 · 编剧调用额度

2026-12-25 · [Figma 设计分区](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=303-61667) · [组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=304-61667) · [桌面交互](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=305-61667&starting-point-node-id=305-61667) · [手机交互](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=305-62863&starting-point-node-id=305-62863)

在「管理后台 → AI 大模型 → 调用额度」管理同一工作区的编剧调用。保存后，下次准入和预占就会读取新规则，不必改密钥、切换模型或重启 API。旧的用量、单任务预算、会员权益和供应商限制继续有效。

## 界面与状态

| 状态 | 1440 桌面版 | 390 手机版 |
| --- | --- | --- |
| 自定义，27/30 已用 | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-61667) | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-62863) |
| 勾选无限次，尚未保存 | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-61980) | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-63069) |
| 无限次已生效 | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-62271) | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-63253) |
| 切回自定义，尚未保存 | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-62556) | [设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=305-63431) |

入口为 `/admin/ai-models/quota`，与「渠道与密钥」「功能配置」共用导航。桌面采用左侧设置、右侧当前用量与创作台预览的布局。手机按设置、用量、预览的顺序单列展示。用量卡始终显示已保存规则，创作台预览随草稿变化。示例时间、模型和用量只用于验收。

| 管理项 | 规则 |
| --- | --- |
| 自定义 | 输入 1–500 的整数，快捷值 30、100、300、500。已有工作区继承当前生效的限额，首次读取不写配置。 |
| 无限次 | 点击「保存并启用无限次」后，解除工作区滚动 24 小时调用数限制。继续统计用量和模型费用，保留原固定值和预警偏好。 |
| 并发 | 1–10 个。达到上限后阻止新增并发任务，调低上限不取消在途任务。 |
| 预警 | 默认 80%，可选 70%、80%、90%、95% 或关闭。限额页显示读取时的状态。无限次暂停百分比预警。 |
| 记录 | 「用量明细」按调用类型汇总，详情跳转至调用记录。「修改记录」显示最近 30 次保存的操作人、时间、前后设置。 |
| 异常 | 校验失败保留输入，版本冲突须重新读取。加载失败、无权限、无调用和未配置编剧各有独立提示。 |

## 创作台如何判断能否启动

1. 读取编剧选项时展示剩余次数、启动所需次数和可重试时间。单集至少需 6 次。剩余 3 次时，缺 3 次，按钮禁用，可点击「重新检查额度」。下一次释放 1 次不代表已经能启动。若设定上限本身小于 6，提示调整上限。
2. 启动前重新获取选项，额度或并发不足时保留输入，不发送创建作品请求。V24 单集首次审稿需要 6 次，默认最多三轮修订。每轮包含局部修改、一次可能的纠错及复审，三轮全部用上预计共 15 次。新任务调用次数默认不限，也可单独设定上限。单集最多 12 次，仍以本次明确同意的预算为限。
3. 以数据库锁内的准入结果为准。预检后若有其他任务抢占名额，服务端仍可返回 429。仅明确的 `AUTO_CREATION_DAILY_QUOTA_LOW`、`AUTO_CREATION_ACTIVE_RUN_CAP` 按拒绝处理，已创建的作品保留草稿和拒绝原因。通用 429、超时、断线或损坏回执仍保留原请求标识供核对。不会自动重发。
4. 若管理员在任务中途调低额度，已经发出的请求不受影响。后续预占重新校验，额度不足按原有流程暂停。不限次数不改变三轮修订规则、幂等、计费及其他独立校验。

## 接口和存储

- 管理端 `GET /api/v1/admin/models/writing-quota` 返回版本、策略、用量、历史和可展示的编剧标识。读写均要求操作员和 `enable_models` 权限。写入使用同地址的 PUT、站点会话、同源校验、CSRF 和 JSON。操作者取自会话。
- [契约](../../../packages/contracts/src/writing-quota.ts)对 `expectedRevision`、`mode`、`maxCallsPerDay`、`maxActiveRuns`、`warningPercent` 做严格校验。无限次使用独立模式，禁止用零、负数或极大数表达。冲突返回 409。
- [配置](../../../apps/api/src/admin/writing-quota.ts)在 `models.enc` 同目录使用按工作区隔离的 `writing-quota-<工作区摘要>.enc` 与同名 `.initialized` 标记。备份和恢复该目录时包含两者及原有主密钥管理机制。独立加密、文件锁、版本校验、原子替换，历史和设置同写。标记存在但配置丢失时拒绝读取。原百炼语音配置复用相同文件读写实现，文件名和加密格式保持不变。
- 新规则首次保存后优先于旧版 `models/limits` 的限额。旧写入口返回 409，避免保存后不生效。模型草稿与启用流程保持独立。撤销未保存的修改不会写入文件。回退到旧版应用时旧版只理解原配置，需先核对原限额。
- [统计实现](../../../packages/database/src/writing-quota.ts)共用标题编剧及拆解、候选及短续写、自动创作、连载、ViMax 规划的原计数口径。按数据库记录的创建时间滚动计算，排除原规则中确认未发出的连载请求。用量并非扣费单据。统计读取使用一致性快照，准入及预占使用原有事务锁。无新增表，**无需数据库迁移**。
- [创作台](../../../apps/web/src/lib/writing-quota.ts)只通过 `GET /api/v1/writing/auto-runs/options` 的 `writingAvailability` 获取必要的汇总状态。无限次时 `remainingCalls` 为 null。旧版省略预检字段时保持原流程，新版读取失败时返回 null 并阻止新提交。其他作品的名称、密钥与修改历史不会随选项下发。

## 原型与实现对照

以下为已确认原型及隔离环境的实际浏览器截图，点击可查看原图。浏览器桌面视口为 1440 × 940，手机为 390 × 900，长页保留完整高度。

### 1440 像素宽

| 状态 | 原型 | 实现 |
| --- | --- | --- |
| 自定义 | [![自定义](design-1440-custom.png)](design-1440-custom.png) | [![自定义](desk-fixed.png)](desk-fixed.png) |
| 选择无限次 | [![选择无限次](design-1440-unlimited.png)](design-1440-unlimited.png) | [![选择无限次](desk-unlimited.png)](desk-unlimited.png) |
| 已保存 | [![已保存](design-1440-saved.png)](design-1440-saved.png) | [![已保存](desk-saved.png)](desk-saved.png) |

### 390 像素宽

| 状态 | 原型 | 实现 |
| --- | --- | --- |
| 自定义 | [![自定义](design-390-custom.png)](design-390-custom.png) | [![自定义](phone-fixed.png)](phone-fixed.png) |
| 选择无限次 | [![选择无限次](design-390-unlimited.png)](design-390-unlimited.png) | [![选择无限次](phone-unlimited.png)](phone-unlimited.png) |
| 已保存 | [![已保存](design-390-saved.png)](design-390-saved.png) | [![已保存](phone-saved.png)](phone-saved.png) |

### 创作台联动

| 剩余不足，禁止启动 | 取消工作区次数限制，单集仍受限 |
| --- | --- |
| [![剩余不足](create-fixed.png)](create-fixed.png) | [![工作区无限次](create-saved.png)](create-saved.png) |

实际页面沿用当前后台外框和间距，侧栏宽度、顶部留白与原型略有差异。演示操作替换为真实保存和冲突处理，时间统一为北京时间。基于已确认的红果原型、现有组件和仓库规范验收。当前环境未能读取私有统一设计库的 main 和检查清单，未将其记作已核验。

## 本地验收范围

- 在独立 PostgreSQL 临时表中覆盖 27/30、分批释放、五类调用统计、动态切换、单任务预算、并发、幂等和缺少可选表。未执行数据库迁移。
- 用本地站点登录、真实管理端控制器、独立加密文件、临时数据和编剧选项服务验证自定义 30 → 无限次 → 100。模型绑定和制作能力为测试数据。保存后刷新、恢复次数、用量明细和历史弹层正常。桌面与手机已截图，320–1920 范围内 10 个宽度无页面横向溢出。
- 9 个构建任务通过。契约 232 项、数据库单元 427 项、隔离数据库 4 项、API 相关 290 项、Web 相关 303 项通过。未调用真实供应商，未运行远程 CI，未上线。
