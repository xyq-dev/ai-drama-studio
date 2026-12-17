# 管理后台 · 百炼云端配音

[设计画布](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-20280) · [双端可编辑组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=201-20220) · [运行与配置说明](../../BAILIAN_SPEECH.md)

在现有「AI 大模型」内分开管理凭据与配音功能。只向平台管理员开放，支持原站点管理员与在用的内置超级管理员。普通员工、创作者和未登录用户不可读取或操作。编剧的 FF API、DeepSeek 以及原停用渠道保持原状。沿用 [后台现有设计](../ffapi-deepseek-only/README.md) 及 [规范库 913eca13dcd7104e33b82ae71b1decdde699e1dc](https://github.com/xyq-dev/project-playbook/tree/913eca13dcd7104e33b82ae71b1decdde699e1dc)。桌面和手机共用 TailAdmin 配色、字体和网格，复用图标及导航组件。

## 设计节点

[桌面交互原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=202-20281&starting-point-node-id=202-20281) · [手机交互原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=202-21562&starting-point-node-id=202-21562)

原型用「检测连接」演示错误分支，点击密钥框返回输入。用「保存配置」演示从接入到功能配置的主流程，点击 AI 配音行的「配置」，确认试音后再点「启用配音」。原型只演示跳转，实际页面保存后提供「配置配音」链接，启用后保留弹窗供检查。

| 界面 | 桌面 1440 × 1000 | 手机 390 × 844 |
| --- | --- | --- |
| 渠道与密钥 | [202:20281](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-20281) | [202:21562](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21562) |
| 百炼接入设置 | [202:20723](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-20723) | [202:21667](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21667) |
| 密钥错误 | [202:20884](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-20884) | [202:21745](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21745) |
| 功能配置 | [202:20501](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-20501) | [202:21614](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21614) |
| AI 配音配置 | [202:21047](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21047) | [202:21825](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21825) |
| 收费试音确认 | [202:21224](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21224) | [202:21918](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21918) |
| 试音成功 | [202:21383](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21383) | [202:21993](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=202-21993) |
| 配音已启用 | [205:21812](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=205-21812) | [205:21949](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=205-21949) |

## 操作流程

1. 在 /admin/ai-models 的「渠道与密钥」表内选择阿里云百炼的「接入设置」。固定北京地域，支持填写业务空间、跳转至官方密钥页、添加或替换密钥。凭据只写不回显，已保存的密钥可留空保留。输入错误要明确指出字段。
2. 「检测连接」使用当前输入查询模型目录，不生成音频，不自动保存或启用。检测结果只对应这次输入。更换有效凭据将停用旧配置并重置试音状态。保存后进入 /admin/features?feature=bailian-tts。
3. 在「功能配置」的「AI 配音」行查看当前模型和状态。只展示已经接入的 qwen-audio-3.1-tts-plus。支持分别控制 AI 音色推荐和一键配音、设定每 24 小时调用上限（默认 100）。新请求读取最新保存结果。已生成的录音及导出不受开关影响。
4. 「模型试音」显示固定示范句、音色、预估费用和额度影响。取消不提交，单次确认仅提交一次。通过后可回放音频并单独「启用配音」。试音超时或结果未知时显示核账提示，禁止自动重试。已启用的服务可停用。切换开关不会自动调用模型。
5. 加载期间阻止重复提交，版本冲突时提示重读，配置缺失时提供接入入口，存储异常、生产授权缺失及身份过期时拒绝付费动作。移动端弹窗在小屏内滚动，键盘支持 Tab 与 Escape。

设计标注为 520 px 桌面弹窗、手机两侧各 16 px、16 px 弹窗圆角、8 px 输入框圆角、44 px 主操作、20 px 标题、14 px 表单正文和 13 px 帮助信息。表单示例中的业务空间仅用于设计，应用从服务器读取，用户可编辑。

## 双端对照验收

在本地生产构建上以 Chromium 运行 scripts/admin-models-browser-acceptance.mjs。通过真实站点登录和临时加密存储，服务端仅使用模拟模型目录、模拟语音流和隔离的额度预占。覆盖套餐密钥拦截、检测不保存、保存不启用、限额、取消试音、确认一次、播放、启用、刷新持久化及停用。未使用真实密钥，未验证云端音质、权限和实际计费。

对照检查涵盖两档视口的布局、字段、操作顺序和状态。页面保留既有编剧数据、导航和移动端行布局，状态位置与原型略有差别。浏览器保留键盘焦点描边和原生音频控件。错误由字段提示，测试使用独立业务空间示例、42 次上限和 1 秒合成测试音，设计示例为 100 次。未见横向溢出或弹窗截断。点击缩略图可查看原图。

### 桌面 1440 × 1000

| 页面 | Figma | 浏览器 |
| --- | --- | --- |
| 渠道与密钥 | [<img src="./figma-channels-desktop.png" width="435" alt="渠道与密钥设计" />](./figma-channels-desktop.png) | [<img src="./tts-channels-desktop.png" width="435" alt="渠道与密钥实现" />](./tts-channels-desktop.png) |
| 接入设置 | [<img src="./figma-key-desktop.png" width="435" alt="接入设置设计" />](./figma-key-desktop.png) | [<img src="./tts-key-desktop.png" width="435" alt="接入设置实现" />](./tts-key-desktop.png) |
| 密钥错误 | [<img src="./figma-error-desktop.png" width="435" alt="密钥错误设计" />](./figma-error-desktop.png) | [<img src="./tts-error-desktop.png" width="435" alt="密钥错误实现" />](./tts-error-desktop.png) |
| 功能配置 | [<img src="./figma-settings-desktop.png" width="435" alt="功能配置设计" />](./figma-settings-desktop.png) | [<img src="./tts-settings-desktop.png" width="435" alt="功能配置实现" />](./tts-settings-desktop.png) |
| AI 配音配置 | [<img src="./figma-feature-desktop.png" width="435" alt="AI 配音配置设计" />](./figma-feature-desktop.png) | [<img src="./tts-feature-desktop.png" width="435" alt="AI 配音配置实现" />](./tts-feature-desktop.png) |
| 试音确认 | [<img src="./figma-confirm-desktop.png" width="435" alt="试音确认设计" />](./figma-confirm-desktop.png) | [<img src="./tts-confirm-desktop.png" width="435" alt="试音确认实现" />](./tts-confirm-desktop.png) |
| 试音通过 | [<img src="./figma-success-desktop.png" width="435" alt="试音通过设计" />](./figma-success-desktop.png) | [<img src="./tts-success-desktop.png" width="435" alt="试音通过实现" />](./tts-success-desktop.png) |
| 启用后 | [<img src="./figma-enabled-desktop.png" width="435" alt="启用后设计" />](./figma-enabled-desktop.png) | [<img src="./tts-enabled-desktop.png" width="435" alt="启用后实现" />](./tts-enabled-desktop.png) |

### 手机 390 × 844

| 页面 | Figma | 浏览器 |
| --- | --- | --- |
| 渠道与密钥 | [<img src="./figma-channels-mobile.png" width="215" alt="渠道与密钥设计" />](./figma-channels-mobile.png) | [<img src="./tts-channels-mobile.png" width="215" alt="渠道与密钥实现" />](./tts-channels-mobile.png) |
| 接入设置 | [<img src="./figma-key-mobile.png" width="215" alt="接入设置设计" />](./figma-key-mobile.png) | [<img src="./tts-key-mobile.png" width="215" alt="接入设置实现" />](./tts-key-mobile.png) |
| 密钥错误 | [<img src="./figma-error-mobile.png" width="215" alt="密钥错误设计" />](./figma-error-mobile.png) | [<img src="./tts-error-mobile.png" width="215" alt="密钥错误实现" />](./tts-error-mobile.png) |
| 功能配置 | [<img src="./figma-settings-mobile.png" width="215" alt="功能配置设计" />](./figma-settings-mobile.png) | [<img src="./tts-settings-mobile.png" width="215" alt="功能配置实现" />](./tts-settings-mobile.png) |
| AI 配音配置 | [<img src="./figma-feature-mobile.png" width="215" alt="AI 配音配置设计" />](./figma-feature-mobile.png) | [<img src="./tts-feature-mobile.png" width="215" alt="AI 配音配置实现" />](./tts-feature-mobile.png) |
| 试音确认 | [<img src="./figma-confirm-mobile.png" width="215" alt="试音确认设计" />](./figma-confirm-mobile.png) | [<img src="./tts-confirm-mobile.png" width="215" alt="试音确认实现" />](./tts-confirm-mobile.png) |
| 试音通过 | [<img src="./figma-success-mobile.png" width="215" alt="试音通过设计" />](./figma-success-mobile.png) | [<img src="./tts-success-mobile.png" width="215" alt="试音通过实现" />](./tts-success-mobile.png) |
| 启用后 | [<img src="./figma-enabled-mobile.png" width="215" alt="启用后设计" />](./figma-enabled-mobile.png) | [<img src="./tts-enabled-mobile.png" width="215" alt="启用后实现" />](./tts-enabled-mobile.png) |
