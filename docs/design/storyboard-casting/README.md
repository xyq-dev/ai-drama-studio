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
