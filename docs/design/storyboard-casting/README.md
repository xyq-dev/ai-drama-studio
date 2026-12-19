# 分镜图、私有演员库与肖像授权

2026-12-19。以 [#203](https://github.com/xyq-dev/ai-drama-studio/pull/203) 的当前编剧结果为起点，沿用[红果全站界面规范](../../UI_SYSTEM.md)、[统一设计库](https://github.com/xyq-dev/project-playbook/tree/2470d64bcbc4d1d637ecac7a1747d74b82777616) 和[现有工作台画布](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=163-1958)。演示剧本《雨停之前》、演员、价格、审核状态均为示例。

## 设计与交互

| 功能 | 已确认效果图 | 可编辑设计 |
| --- | --- | --- |
| 分镜图 | [![分镜图](board-desktop.webp)](board-desktop.webp) | [桌面](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=233-5322) |
| 本集素材 | [![本集素材](assets-desktop.webp)](assets-desktop.webp) | [桌面](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=233-5479) |
| 私有演员库 | [![私有演员库](actor-desktop.webp)](actor-desktop.webp) | [指定演员](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=234-5326) |
| 手机分镜 | [![手机分镜](board-mobile.webp)](board-mobile.webp) | [本集素材](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=235-5328) · [逐镜编辑](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=235-5393) |
| 手机授权 | [![手机授权](actor-mobile.webp)](actor-mobile.webp) | [上传照片](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=235-5446) · [授权登记](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=235-5478) |

桌面 1440×960，手机 390×844。底色 #f6f5f2，正文 #242824，主操作 #c94438，白色面板，边框 #e6e3dd。系统中文无衬线字体，控件至少 44px 高。桌面保留顶栏、参考图、9∶16 大图、提示词和候选区，手机可横向选镜、纵向查看内容。选中和采用分别标识，授权受限同时给出文字与下一步。

1. 在「我的作品」打开完成的编剧稿，从本集文本制作包打开分镜。只读当前有效的角色设定、场次和分集版本，保留原作品、编剧任务、集号和镜头位置。原稿和手动修改稿不混用。查看、切换和刷新不会提交付费任务。
2. 「本集素材」汇总角色、场景和道具，查看关联镜头，确认外观和参考图。分镜可以调整引用，先试一镜再批量补缺。只重做选定范围，已采用画面须显式替换。
3. 「指定演员」在本作品的角色下选择演员或上传。默认私有，正面主图必填，另可提供两张其他角度的照片。角色文字、照片和演员授权分别保存。严禁在通用画面上传中绕过真人授权。
4. 上传前说明用途、处理方和范围。肖像授权与照片使用许可分别留存，检查作品、截止日、分镜、视频与商用范围。凭证上传只代表已提交，审核通过才可绑定。「管理后台 → 肖像授权」由具备作品审核权限的人员处理，不向生图模型发送任何凭证。复用演员须单独核对新作品授权。
5. 生成确认前显示实际范围、张数、参考图、价格及上限。未经配置、未定价、会员不足、参考图过多或授权受限时说明原因，不切换渠道或移除指定照片。报价与提交之间来源变化需要重新核对。结果未知时不重复扣费重发。
6. 选择版本后可基于实际首帧生成视频提示词，替换画面后要重新核对。授权失效时禁止继续使用、下载或导出受限成果，旧图保留自己的来源记录。自动成片的角色标识与编剧角色没有可靠映射时不按姓名或镜号拼接，不允许带着指定演员无提示重绘。
7. 空白、加载中、缺图、失败、授权待审核、已驳回、到期、已撤销、缺少配置及版本冲突要分别呈现。报价确认与实际成功分开，受限操作在服务端再次判断。

## 验收范围

以测试照片和模拟供应商走通上传、审核、绑定、逐镜试图、批量缺图、候选采用、替换、授权撤销和越权拒绝。测试数据不得出现在生产界面。对照同尺寸截图并检查手机宽度、键盘操作与费用提示。部署、生产迁移、真实模型计费和真人权属核实均另行记录。

## 设计交付与对应入口

[原画布中的交互目录、状态与规范](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=239-6518) 整理了 32 个界面及状态，含 122 个跳转。[素材组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=232-5322) 共 14 个，示意头像、凭证与价格仅供设计对照。

| 使用者 | 入口与行为 | 设计节点 |
| --- | --- | --- |
| 创作者 | 编剧结果 → 制作分镜图，保留当前集与镜号。切换预览不会改变已采用版本。 | [试图](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=237-5536) · [确认报价](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=237-5350) |
| 创作者 | 为角色指定演员 → 上传或复用 → 登记用途与到期日 → 提交审核。审核通过后手动绑定。 | [登记授权](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=236-5405) · [授权受限](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=237-5717) |
| 审核人员 | 管理后台 → 肖像授权，核对适用作品、照片与两类凭证，填写意见后通过、驳回或撤销。 | [授权审核](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=236-5336) |

分镜路由为 `/projects/{projectId}/storyboard?writing={runId}&episode={n}&shot={n}`，可追加 `character=C1` 直达角色，后台入口为 `/admin/casting`。同一个编剧任务内按角色标识复用绑定。修订稿按有效的分集版本读取，角色设定改变后须再核对。只给分镜用途的授权不会自动获得视频或商业用途。作品所有者和具备 `review_works` 权限的审核人员可在各自范围查看材料，保留审核人、意见和时间，单管理员模式未强制双人复核。

### 范围与数据处理

- 支持同一个人 1–3 张 JPEG / PNG 照片，单文件最大 4 MiB。演员照片与授权文件按账号、用途分开私存，上传前确认单独同意。生成仅使用正面主图，其他角度用于人工核对。只有获准的百炼北京渠道可处理相关输入，外发前重新编码以剥离元数据。自备场景、道具或成图需确认使用权，单张最大 8 MiB，镜头图为 9∶16。普通上传禁止作为角色照片入口，按当前账号已知文件的精确摘要拦截演员原图、凭证及不具备相应授权的衍生图。不能识别所有真人、裁改后的图片或确认凭证真实性。
- 每次补图最多 12 镜，单镜最多 3 张参考图。参考数超限须调整镜头引用，不自动丢弃已指定的主图。分镜生图使用图片额度，基于首帧的提示词使用编剧额度。报价金额为配置估算，提交时逐项核算价格、范围、版本和授权，失败后区分未发送与回执未知。未知状态保留预占和锁定，先人工对账，禁止盲目重试。
- 撤销或到期会阻断受限图的后续读取、采用和生成。解绑不能解除原图限制。补充授权生成新记录，重新绑定后影响后续生成，旧图保留原授权。显式下载还检查商用范围，浏览器已获取的副本无法追回。旧自动成片流程不能可靠映射指定演员时会阻止继续生成。旧视频与导出按项目检查当前绑定和曾采用图的授权，可能影响同一作品内其他集的导出。
- 分镜图、提示词和候选版本保存在原编剧稿关联的独立工作区。可生成视频提示词，不自动发起视频生成，也不替换已有成片任务中的素材。

### 上线条件

从 #203 升级新增两项只增表迁移。应先核实账本和备份，取得生产迁移授权后按下列顺序执行。禁止空参数全量迁移。验收库覆盖前置依赖、重复执行、操作幂等、审核范围和撤销后的历史来源。数据库备份包含私有照片和凭证，须按敏感材料限制访问。

```sh
pnpm --filter @ai-drama/database migrate -- --only 20261219000100_casting_rights
pnpm --filter @ai-drama/database migrate -- --only 20261219000200_frame_board
```

分别新增四张 `casting_*`、四张 `frame_*` 表。核对迁移校验和、数据库空间、私有对象存储读写、FFmpeg / ffprobe、站点登录与权限。旧版不识别新增授权，回退时保持相关外发和导出入口受限，勿回滚数据库，勿公开对象存储。用户已上传的数据不得用于部署测试。

| 能力 | API 进程条件 |
| --- | --- |
| 登记、审核、绑定、手动上传 | 已完成迁移、站点登录，账号拥有作品。审核另需作品审核权限。手动上传候选使用项目私有对象存储。 |
| 独立生成 | 默认关闭。FF API 文生图可由平台管理员在[生图设置](../../FF_API_MODEL_SETTINGS.md#分镜生图)单独授权和限价。首次保存前及其他原有生成路径仍需在生产单独批准 `FRAME_GENERATION_ENABLED`、`FRAME_GENERATION_ALLOW_PRODUCTION` 和 `REAL_MEDIA_ENABLED`、`REAL_MEDIA_ALLOW_PRODUCTION`，核对 `REAL_MEDIA_RECEIPT_KEY`、`REAL_MEDIA_PRICE_VERSION`、`REAL_MEDIA_MAX_SINGLE_CNY`。不要求打开成片或自动视频开关。 |
| FF API 文生图 | [后台配置](../admin-model-channels/README.md)正式启用后使用专用或通用图片凭据。按模型 ID 核价，仅文字生图。输入参考图或演员照片时拦截。 |
| 未启用 FF API 时的独立生图 | 百炼北京 `qwen-image-3.0`，720×1280。使用 `DASHSCOPE_MEDIA_API_KEY`、`DASHSCOPE_MEDIA_CREDENTIAL_VERSION`，按需配置 `DASHSCOPE_IMAGE_WORKSPACE_ID`。输出单价 `DASHSCOPE_MEDIA_PRICE_IMAGE` 加参考图数乘 `FRAME_REFERENCE_PRICE_CNY`。编剧密钥不可替代媒体密钥。 |
| 生成视频提示词 | 对有演员授权的画面，`FILM_VISION_MODELS` 首项需要为 `dashscope-media:qwen3-vl-plus`，配置 `FILM_VISION_MAX_CNY`。无演员的画面另支持已绑定的 FF API 视觉模型，不自动切换。 |

部署与启用计费独立。缺少配置时可以验证界面与权限拦截，不能据此认定供应商计费、生图质量或真人一致性通过实测。

### 浏览器对照

使用《雨停之前》的离线测试素材与接口数据渲染实际组件。下图为浏览器截图，审核组件未包含外层管理后台导航。桌面、手机保留设计的分镜布局、候选选择与演员主图位置。手机工具栏增加本集素材和下载入口，登记页展示可编辑姓名、凭证文件名和显式同意，日期外观跟随设备。审核意见及生成价格均为示例。

| 界面 | 1440 × 960 | 390 × 844 |
| --- | --- | --- |
| 分镜和候选 | [![桌面分镜](verification/shots-1440.webp)](verification/shots-1440.webp) | [![手机分镜](verification/shots-390.webp)](verification/shots-390.webp) |
| 本集素材 | [![桌面素材](verification/assets-1440.webp)](verification/assets-1440.webp) | [![手机素材](verification/assets-390.webp)](verification/assets-390.webp) |
| 生成报价 | [![桌面报价](verification/quote-1440.webp)](verification/quote-1440.webp) | [![手机报价](verification/quote-390.webp)](verification/quote-390.webp) |
| 私有演员库 | [![桌面演员](verification/library-1440.webp)](verification/library-1440.webp) | [![手机演员](verification/library-390.webp)](verification/library-390.webp) |
| [上传照片](verification/photo-390.webp)与登记 | [![桌面授权](verification/register-1440.webp)](verification/register-1440.webp) | [![手机授权](verification/register-390.webp)](verification/register-390.webp) |
| 后台审核 | [![桌面审核](verification/review-1440.webp)](verification/review-1440.webp) | [![手机审核](verification/review-390.webp)](verification/review-390.webp) |
