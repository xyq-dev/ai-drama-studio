# 创作台逐句配音接入阿里云百炼

> 历史版本说明。当前仅保留 [FF API 和 DeepSeek](design/ffapi-deepseek-only/README.md)。请勿按本页启用其他渠道、执行迁移或发起在线测试。

适用范围为创作台已审核的对白、角色选声、逐句报价、确认、生成和已有录音试听。首页的 `media.voiceProvider` 与音色目录、报价、入队共用同一套配置判断。它反映本机配置与数据库就绪情况，不能证明云账号有额度、Worker 连通或外部服务可用。视频与生图单独判断。

## 选用规则

- 没有已启用的配音绑定时，部署默认沿用 MiniMax。明确设置 `REAL_MEDIA_VOICE_PROVIDER=dashscope-media` 后，创作台逐句配音使用百炼北京 `qwen3-tts-flash` 专用配置。
- 后台已有生效的配音绑定时，供应商、模型、凭据都必须匹配当前运行配置。缺少凭据、模型不可用、绑定读取失败或版本不一致时停止报价。旧版明确启用的百炼绑定，仅当未选专用配置且旧媒体槽密钥与绑定完全匹配时，保留原接口。
- 未接通时仍可写剧本。选择专用配置后不借用生图、视频、写作密钥或 Token Plan。明确选择逐句供应商或启用后台绑定后，旧通用镜头配音入口不再接受新报价或新入队，避免借用旧密钥。保留已入队快照和原有影片制作配置。可在[阿里云百炼](design/bailian-model-studio/README.md)的「配音密钥」同时保存密钥与业务空间。已托管的配置优先于进程环境，服务端仍决定是否选择百炼。

## 部署前核对

沿用 [真实媒体运行手册](REAL_MEDIA_RUNBOOK.md) 里的站点认证、`APP_WORKSPACE_ID`、S3、`REAL_MEDIA_ENABLED=true`、`REAL_MEDIA_RECEIPT_KEY` 及版本。生产还须有进程级 `REAL_MEDIA_ALLOW_PRODUCTION=true`。API 和 Worker 进程须使用一致的参数和机密。不得把密钥写入 Git、浏览器持久存储、日志或命令行参数。

| 变量 | 取值 |
| --- | --- |
| `REAL_MEDIA_VOICE_PROVIDER` | `dashscope-media` 启用专用百炼路由。留空时请删除变量，或明确填 `minimax-tts` |
| `DASHSCOPE_TTS_WORKSPACE_ID` | 百炼北京业务空间 ID，仅单个 DNS 标签，不含协议或域名 |
| `DASHSCOPE_TTS_API_KEY` | 该空间拥有语音合成权限的按量密钥，可在后台加密托管或由进程注入 |
| `DASHSCOPE_TTS_CREDENTIAL_VERSION` | 默认 `v1`，轮换时更换版本。后台托管后自动更新 |
| `DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER` | 按管理员核对的人民币每计费字符单价填写正数，最多八位小数，沿用现有价格槽 |
| `REAL_MEDIA_PRICE_VERSION` | 已核实的价格快照版本，涉及其他媒体时一并核对 |
| `REAL_MEDIA_MAX_SINGLE_CNY` | 既有单次费用上限，默认 10 元，按实际限额调整 |

参考[千问语音合成接口](https://help.aliyun.com/zh/model-studio/qwen-tts-api)及[系统音色](https://help.aliyun.com/zh/model-studio/qwen-tts-voice-list)。本项目仅开放 Cherry、Ethan、Serena，普通语速、中性情绪，单句最多 600 个 Unicode 码点。系统按每个码点两个计费字符保守估算。费用确认仅授权本次操作，实际费用以对账为准。

## 不付费核验

1. 在已注入与运行进程相同配置的环境执行 `pnpm --filter @ai-drama/api real-media:provision`。默认仅输出计划，核对 `dashscope-media`、`audio.tts`、`qwen3-tts-flash`、北京、价格版本、`databaseWrites: 0` 和 `providerCalls: 0`。该计划不检查后台生效绑定、数据库和云端授权。
2. 只读检查已有角色声音与媒体存储表、工作空间的 `provider_configuration` 记录。记录 ID 须与计划一致，启用 `dashscope-media / audio.tts`，`max_attempts=1`，超时 180000 毫秒。若已有表缺失，按运行手册分别评审 `20261101000100_character_voice.sql`、`20261101000200_real_media.sql`，批量任务另需 `20261101000300_speech_batch.sql`。本次没有新增迁移，部署不自动执行草案或启用供应商。
3. 使用有权限的创作者账号查看首页配音配置、已批准镜头的音色目录。确认普通用户看不到密钥或完整云端返回。已有授权录音可直接试听。无录音时不提交付费确认。实际合成需另行授权，不能把模拟传输或本地就绪当作云端成功。
4. 验证无可用配置时仍可进入剧本和分镜页。价格、音色、凭据或配置版本变化后重新选声并报价。提交结果不确定时查原任务，不重复发送。

## 轮换与回退

暂停新配音提交并核对在途任务。轮换时把上一把语音密钥及版本分别保存在 `DASHSCOPE_TTS_PREVIOUS_API_KEY` 和 `DASHSCOPE_TTS_PREVIOUS_CREDENTIAL_VERSION`，新版本不得与旧版本相同。保留原收据解密密钥、历史音频和对象存储配置。

如需回退，恢复原来的进程变量和原有效绑定，确保 API 与 Worker 一致，再重新检查目录和报价。旧报价不得切换供应商继续发送。没有原生效绑定时移除 `REAL_MEDIA_VOICE_PROVIDER` 即恢复默认 MiniMax 路由，仍需原 MiniMax 配置有效。不要删除历史音频或通过清空密钥停止在途任务。
