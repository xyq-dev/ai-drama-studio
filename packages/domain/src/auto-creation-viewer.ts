import {
  AUTO_VIEWER_CHECK_MAX_CHARS, type AutoCreationStageKind, type AutoEpisode,
} from "@ai-drama/contracts";

/** Editorial prompts share existing calls. Keep the evidence-only research and the ten scores unchanged. */
export function viewerNotes(kind: AutoCreationStageKind): string[] {
  switch (kind) {
    case "directions":
      return ["每个方向写出观众起初可能怎样理解、什么让他想继续看、哪个动作能改变这种理解。只作创作判断。"];
    case "bible":
    case "outline":
      return [
        "让人物在压力下改变做法，交代每个转折增加了什么信息或代价。核对主线目标的达成条件、人物原本的打算和真正采取的行动，改变主意要有可见原因。",
        "设计结尾时，先想观众会如何重新理解开场的一个细节。服从指定结局，温情、喜剧等可用关系变化或笑点兑现，不强加反转。",
      ];
    case "episode":
      return [
        "逐场检查观众为何还想看下一镜。长镜头中安排可见的选择、关系或信息变化，保留能积累压力的停顿。合理分配时长，避免反复展示同一动作。",
        "按人物身份、关系和当下目的试读每句对白。让异常措辞有具体动机和反应，能用动作说清的别让角色解释。结尾用可见的后果回应开场。",
      ];
    case "revise":
      return ["对已点名的观赏性问题，优先改现有镜头内的动作、台词或反应。调整时长须在本集调配，守住总时长和末镜落点。保留刻意的沉默、伏笔与人物口吻。"];
    case "review":
      return [
        `另填 viewerChecks 对象，以下五项各用不超过 ${AUTO_VIEWER_CHECK_MAX_CHARS} 字写当前稿的具体场面与观看感受。结合题材和节奏逐集核对，注明关键集、场或动作。只做文本判断，不编造留存率或播放数据。`,
        "hook 开场吸引力：前三秒看见什么，留下哪个想知道答案的问题？",
        "emotion 情绪张力：受压前后谁改变了选择，代价有没有加深？",
        "dialogue 对白自然度：按人物关系试读，谁为什么此时这样说？反常措辞有无动机？无对白时评动作能否传意。",
        "retention 观众留存风险：最容易失去兴趣的时段在哪里？核对长镜内有无新信息、情绪递进或有效留白。时长本身不算问题。",
        "payoff 反转与结尾冲击力：结尾怎样改变对先前细节的理解？无反转时核对情绪、笑点或关系的兑现，不强加反转。",
        "最后比对 story.goal、道具用途与角色实际选择，区分主动改意和设定矛盾。复审须重看修改处和受影响的前后镜。",
        "五项短评不计分。确需修改时另列入 issues，对应 conflictAction、payoffEnding、dialogue、originality 或 twistSetup 等已有维度，逐字引用被改字段并给出可拍的改法。不要仅凭镜头长、偏好或假设的流失率要求修订。",
      ];
    default:
      return [];
  }
}

/** Calculate from the merged shot list on each pass. Timings are cues for inspection, never blockers. */
export function viewerTiming(episode: AutoEpisode) {
  let second = 0;
  const shots = episode.scenes.flatMap(scene => scene.shots.map(shot => {
    const start = second;
    second += shot.seconds;
    return { at: `${scene.sceneNo}场${shot.shotNo}镜`, start, end: second, seconds: shot.seconds };
  }));
  // Limit context per episode. Always show the longest shot, even in a fast cut.
  const longest = shots.sort((a, b) => b.seconds - a.seconds || a.start - b.start).slice(0, 2);
  return { episode: episode.episodeNo, total: second, longest };
}

export function vagueViewerAdvice(suggestion: string): boolean {
  return /^(?:让|使|增加|加强|提升|提高|增强|优化|改善|调整|缩短|加快|突出|强化)?(?:开场|开头|钩子|悬念|更|有|点|些|一点|一下|吸引力|吸引人|抓人|冲击力|情绪|情感|张力|紧张感|反转|结尾|力度|观众|用户|完播率|留存率?|对白|台词|节奏|长镜头|镜头|时长|自然|口语化|真实|紧凑|流畅|精彩|戏剧性|代入感)+$/u.test(suggestion);
}
