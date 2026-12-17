# 本地 Kokoro 配音

管理入口是「AI 大模型 → AI 配音导演」。合成仍由 API 进程调用本机 Python，不开放新的公网端口。

进程环境（不要写进仓库里的 `.env` 来启用）：

```bash
LOCAL_SPEECH_ENABLED=true
LOCAL_SPEECH_PYTHON=/opt/hongguo/local-speech-v1_1/venv/bin/python
LOCAL_SPEECH_MODEL_DIR=/opt/hongguo/local-speech-v1_1/kokoro-multi-lang-v1_1
```

脚本是 `apps/api/scripts/local-speech.py`。路径只从上面的环境变量读取。同一台机器通过锁文件保证同时只有一个合成，默认两个线程。已核对的六种音色是 `kokoro:zf_005`、`kokoro:zf_045`、`kokoro:zf_003`、`kokoro:zm_064`、`kokoro:zm_080`、`kokoro:zm_072`。本地失败不会改调阿里云百炼。

已有百炼配置保持为默认引擎，直到管理员在后台保存新的默认项。导演策略写在模型配置目录旁的 `dubbing-director.json`，不含密钥。修改策略或音色资料不改变默认引擎。

## 配音归档

配音导演需要现有对象存储，以及 `packages/database/prisma/migrations/20261217000100_dubbing_archive/migration.sql`。此迁移扩展 `asset_source_kind_check`，增加四张配音业务表和一张未完成归档的对象记录表。语音生成仍在 API 进程内执行，服务切换前先确认没有活跃的配音任务。

仅在获得目标环境授权、验证版本和备份后，从仓库根目录执行以下单条迁移。命令读取当前进程的数据库连接。已应用且校验一致时跳过。

```bash
pnpm --filter @ai-drama/database exec node --require tsx/cjs src/migrate-cli.ts --only 20261217000100_dubbing_archive
```

校验迁移账本只多了本项，确认 `dubbing_task_line.instruction`、输入冻结触发器、已采用录音唯一索引和对象存储可用。遇到校验不符立即停止。回退应用时保留已写入的表和对象，不自动运行 `rollback.sql`。不要在生产环境运行会重置隔离库的验收脚本。
