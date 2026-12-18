import { BeginnerShell } from "./beginner-shell";

const ITEMS: ReadonlyArray<{ q: string; a: string }> = [
  { q: "怎样开始创作？", a: "选「一句话创作」，写下故事想法，设置集数、时长和风格。确认本次范围和费用后再启动。浏览页面和填写内容不会启动任务。" },
  { q: "已经有剧本或制作成果怎么办？", a: "完整原稿可选「已有完整剧本」。接着原任务制作或只修改一部分，请先从「我的作品」打开原作品，选择「继续已有成果」或「局部优化」。可用范围以当前服务为准。" },
  { q: "为什么只能生成剧本？", a: "整套制作未开通时，一句话创作可使用已开通的自动编剧服务，支持 1–6 集、每集 60 或 90 秒、竖屏 9:16。其他模式不会自动改用编剧服务。配音、视频和合成也不会随编剧启动。" },
  { q: "怎样控制费用？", a: "选择金额上限时，无法确认单价就暂停。按调用次数执行时，实际金额未知，只有同意这种方式并确认上限后才能启动。" },
  { q: "在哪里查看剧本？", a: "在「我的作品」打开对应作品，选择顶部的「剧本」。如果没有收到启动回执，先核对作品进度，避免重复提交。" },
];

export function BeginnerHelp() {
  return (
    <BeginnerShell active="/help">
      <main className="creator-page secondary-page">
        <header className="creator-page-heading secondary-page-heading">
          <div>
            <p className="secondary-eyebrow">陪你完成第一部作品</p>
            <h1>帮助</h1>
            <p className="secondary-description">第一次做短剧？从一句想法开始，每一步都有清楚的下一步。</p>
          </div>
          <a className="ui-button ui-button-primary" href="/create">开始创作</a>
        </header>
        <div className="secondary-help-grid">
          <section aria-labelledby="help-questions-title">
            <h2 id="help-questions-title" className="secondary-section-title">常见问题</h2>
            <div className="secondary-faq-list">
              {ITEMS.map((item) => (
                <details key={item.q} className="ui-card secondary-faq">
                  <summary>{item.q}</summary>
                  <p>{item.a}</p>
                </details>
              ))}
            </div>
          </section>
          <aside className="ui-card secondary-help-aside">
            <span className="secondary-item-number" aria-hidden="true">?</span>
            <h2>不知道下一步做什么？</h2>
            <p>回到「我的作品」，继续上次的进度。</p>
            <a className="ui-button ui-button-secondary" href="/studio">我的作品</a>
            <div className="secondary-help-service">
              <h3>页面没有正常加载？</h3>
              <p>先检查网络，再查看服务是否在线。</p>
              <a className="secondary-text-link" href="/status">服务状态 →</a>
            </div>
          </aside>
        </div>
      </main>
    </BeginnerShell>
  );
}
