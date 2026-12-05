import type { ScriptWorkbenchPlan, ScriptWorkbenchScript } from "@ai-drama/contracts";

/** Canonical text projection of script-workbench.v1. Keep saved text and production readers on the same format. */
export function workbenchScriptText(script: ScriptWorkbenchScript, characters?: ScriptWorkbenchPlan["bible"]["characters"]): string {
  // Omitting characters reproduces the original v1 bytes, for validating immutable pre-name-projection revisions.
  const names = new Map(characters?.map(character => [character.id, character.name]));
  const name = (id: string) => names.get(id) ?? id;
  return [script.title, `开场3秒：${script.openingHook}`, `当集改变：${script.change}`,
    ...script.scenes.map((scene, index) => `${String(index + 1).padStart(2, "0")} ${scene.heading} ${scene.interiorExterior === "INT" ? "内景" : "外景"}·${scene.timeOfDay === "DAY" ? "日" : "夜"}\n出场：${scene.characterIds.map(name).join("、")}\n${scene.beats.map(b => b.kind === "dialogue" ? `${name(b.characterId ?? "")}：${b.text}` : `${({ action: "动作", sound: "声音", pause: "停顿" } as const)[b.kind]}：${b.text}（${b.seconds}秒）`).join("\n")}`),
    `集尾交接：${script.endingHandoff}`].join("\n\n");
}

/** Project the locked scene/beat data into the director's line-based format, without parsing the display text. */
export function workbenchStoryboardText(script: ScriptWorkbenchScript, characters: ScriptWorkbenchPlan["bible"]["characters"]): string | null {
  const names = new Map(characters.map(character => [character.id, character.name]));
  const lines: string[] = [];
  for (const scene of script.scenes) {
    // A heading must occupy exactly one line. A beat containing a line break must never introduce a new scene/speaker.
    if (!scene.heading.trim() || /[\r\n]/u.test(scene.heading)) return null;
    lines.push(`【场景】${scene.heading}`);
    lines.push(`【动作】${scene.interiorExterior === "INT" ? "内景" : "外景"}·${scene.timeOfDay === "DAY" ? "日" : "夜"}`);
    const cast = scene.characterIds.map(id => names.get(id)!);
    if (cast.some(name => /[\r\n]/u.test(name))) return null;
    if (cast.length) lines.push(`【动作】出场：${cast.join("、")}`);
    for (const beat of scene.beats) {
      const parts = beat.text.split(/\r\n?|\n/u);
      if (beat.kind === "dialogue") {
        const speaker = names.get(beat.characterId ?? "");
        if (!speaker || !/^[^：\r\n【】]{1,20}$/u.test(speaker)) return null;
        for (const part of parts) lines.push(part.trim() ? `${speaker}：${part}` : "");
      } else {
        const label = { action: "", sound: "声音：", pause: "停顿：" }[beat.kind];
        parts[parts.length - 1] += `（${beat.seconds}秒）`;
        for (const part of parts) lines.push(part.trim() ? `【动作】${label}${part}` : "");
      }
    }
  }
  return lines.join("\n");
}
