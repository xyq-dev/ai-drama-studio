# 红果创作 · 开始创作与角色试听

在创作中心可以留空灵感直接开始。首页先说明这次能得到什么。编剧可用时，未配置生图或配音也能写剧本。分镜就绪后可以复制场景与视频提示词，不自动生成视频。

## 设计与成品

[Figma 桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=253-5201) · [手机首屏](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=253-5337) · [手机提交前](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=253-5455) · [已配置示例](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=253-5572) · [状态组件](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=251-5201)

可编辑稿版本 `2432692987114161672`。本次补充静态状态稿。[上一版交互演示](../creator-voice-v2/README.md)保留分镜和对白播放演示，首页提示以这里和真实运行状态为准。下方是设计原图与浏览器截图，点击可看原尺寸。所有页面使用隔离测试数据。

| 页面 | 桌面 1440 | 手机 390 |
| --- | --- | --- |
| Figma 首页 | [<img src="figma-start-desktop.png" width="475" alt="figma-start-desktop">](figma-start-desktop.png) | [<img src="figma-start-mobile.png" width="167" alt="figma-start-mobile">](figma-start-mobile.png) |
| 浏览器首页 | [<img src="start-1440.png" width="475" alt="start-1440">](start-1440.png) | [<img src="start-390.png" width="167" alt="start-390">](start-390.png) |
| 受众假设已移除，剧本完成 | [<img src="notice-1440.png" width="475" alt="受众分析修复桌面">](notice-1440.png) | [<img src="notice-390.png" width="167" alt="受众分析修复手机">](notice-390.png) |
| 生图、配音都已配置 | [<img src="ready-1440.png" width="475" alt="ready-1440">](ready-1440.png) | [<img src="ready-390.png" width="167" alt="ready-390">](ready-390.png) |
| 分镜尚未就绪 | [<img src="empty-1440.png" width="475" alt="empty-1440">](empty-1440.png) | [<img src="empty-390.png" width="167" alt="empty-390">](empty-390.png) |
| 已有匹配录音 | [<img src="audition-1440.png" width="475" alt="audition-1440">](audition-1440.png) | [<img src="audition-390.png" width="167" alt="audition-390">](audition-390.png) |
| 所选音色没有录音 | [<img src="no-sample-1440.png" width="475" alt="no-sample-1440">](no-sample-1440.png) | [<img src="no-sample-390.png" width="167" alt="no-sample-390">](no-sample-390.png) |

| 手机提交前 · Figma | 手机提交前 · 浏览器 | 状态与条件 |
| --- | --- | --- |
| [<img src="figma-start-submit.png" width="170" alt="figma-start-submit">](figma-start-submit.png) | [<img src="submit-390.png" width="170" alt="submit-390">](submit-390.png) | [<img src="figma-states.png" width="425" alt="figma-states">](figma-states.png) |

[桌面已接通状态稿](figma-ready.png) · [手机完整页面](full-390.png)

## 按钮与边界

- **开始创作**　保留一个主入口，显示调用预计值和上限。点击后创建作品并提交编剧请求。没有勾选任何付费确认。桌面在右栏显示本次创作，手机以按钮上方的一行说明生图和配音。
- **题材和比例**　「AI 自选」与题材标题同一行。390px 的四个比例并排，窄屏允许换行。题材仍可取消，保留文字灵感、集数和时长。
- **出图**　已启用的后台绑定优先，模型和凭据要匹配。没有绑定时优先使用可用的进程默认模型，无明确偏好时优先可用的百炼。服务可用时默认勾选自动打开报价，可手动取消。自行上传不走生图报价。剧本仍须审核、写入分集、完成分镜。报价期间供应商配置、价格版本或币种变化时丢弃整批报价，重新报价后才能确认。
- **配音设置**　没有分镜时提供查看进度入口。有分镜时只试听本集内匹配当前音色和版本的录音。无匹配录音就停播并说明原因。记住试听偏好仅在本机生效。修改正式配音需进入配音页，选定声音并按报价确认。
- **校验**　新任务按 [checks.v21](../../AI_AUTO_CREATION.md) 处理资料不足时含无依据受众人数的可选假设，移除后重新完整校验。不会重发请求，也不会改写旧任务。

## 设计对照与验收边界

沿用 Studio 暖色变量、现有题材图和工作台。参考 [workflow-ui-library](https://github.com/xyq-dev/workflow-ui-library/tree/117efa3c9edd0fd3f0199677dff4d016412559e5) 的设计规范和检查表。上游锁定版本为 awesome-design-md `fcc7028`、UI UX Pro Max `dc79809`、Impeccable `f2baa41`。

浏览器对照 1440×940 与 390×844。实现使用原有流式边距，桌面主卡片比稿件略宽，中文字形与行距随系统字体变化。手机提交按钮在整页末尾，滚动后可见。首页检查 320、360、390、430、768、1024、1152、1440 宽度。分镜检查 320、390、430、1440，均无横向溢出。模拟媒体状态下点击开始只提交作品与编剧两个请求。浏览器实际解码演示 MP3，切换到无样本音色时没有请求合成。

受众分析复现场景使用本地 Next、Nest 和临时 PostgreSQL。模型替身在第 4 条假设返回无依据的受众人数，桌面与手机分别从首页启动一次 1 集、60 秒、9:16 的新任务。每次只发出 6 次模拟调用，其中研究 1 次。刷新并导出后，处理提示仍在，错误数字未被采纳。截图中的账号仅存在于测试库。

未使用真实云端模型、生产凭证或真机。服务状态依据配置与存储就绪度，不能证明上游可用或有额度。百炼语音启用及回退见[配音说明](../../BAILIAN_CREATOR_SPEECH.md)，图片配置见[媒体手册](../../REAL_MEDIA_RUNBOOK.md)。
