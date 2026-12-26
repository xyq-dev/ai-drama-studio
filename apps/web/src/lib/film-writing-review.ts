import {
  autoStageRound, type AutoCreationRunView, type AutoEpisode, type AutoReviewDimension, type AutoReviewOutput,
} from "@ai-drama/contracts";
import type { FilmWritingEpisode } from "./film-writing-plan";

const labels: Record<AutoReviewDimension, string> = {
  characters: "人物", motivation: "人物动机", goalStakes: "目标与代价", conflictAction: "冲突",
  causality: "时间线", twistSetup: "反转铺垫", payoffEnding: "结局", dialogue: "台词", feasibility: "可拍性", originality: "原创性",
};

type Finding = {
  id: string; label: string; target: string; problem: string; suggestion?: string;
  evidence?: string; sceneNo?: number; dialogue: boolean; selectable: boolean;
};

function sceneFor(scenes: AutoEpisode["scenes"], evidence: string, text: string) {
  const direct = scenes.filter(scene => scene.action.includes(evidence) || scene.sound.includes(evidence)
    || scene.dialogue.some(line => line.line.includes(evidence)) || scene.shots.some(shot => shot.description.includes(evidence)));
  if (direct.length === 1) return direct[0]?.sceneNo;
  const mentioned = Number(/第\s*(\d+)\s*场/u.exec(text)?.[1]);
  return scenes.find(scene => scene.sceneNo === mentioned)?.sceneNo;
}

export function writingReview(run: AutoCreationRunView, plan: FilmWritingEpisode) {
  const scenes = [...new Set(plan.shots.map(item => item.scene))];
  const reviews = run.stages.filter(item => item.kind === "review" && item.state === "completed" && item.output)
    .sort((a, b) => (autoStageRound(b.stageKey) ?? 0) - (autoStageRound(a.stageKey) ?? 0));
  const latest = reviews[0];
  // Rejected changes keep their own findings for history. Editing must use the retained draft's evidence.
  const retained = (latest?.output as AutoReviewOutput | undefined)?.retainedReviewKey;
  const stage = retained ? reviews.find(item => item.stageKey === retained) : latest;
  const review = stage && !stage.upstreamChanged ? stage.output as AutoReviewOutput : null;
  const current = run.stages.find(item => item.stageKey === run.currentEpisodes[`episode:${plan.episodeNo}`])?.output;
  const changes = current && "changes" in current ? current.changes : [];
  const matches = (target: string) => !target.startsWith("episode:") || target === `episode:${plan.episodeNo}`;
  const selectable = (id: string, target: string) => !!run.selectableFindings?.some(item => item.id === id && item.target === target);
  // R1 can refer to a different issue after each review. Never join suggestions across review rounds.
  const findings: Finding[] = [];
  for (const issue of review?.issues ?? []) {
    if (!matches(issue.target) || !issue.evidenceVerified) continue;
    findings.push({
      id: issue.id, label: labels[issue.dimension], target: issue.target,
      problem: issue.problem, evidence: issue.evidence, suggestion: issue.suggestion,
      sceneNo: sceneFor(scenes, issue.evidence, issue.problem + issue.suggestion),
      dialogue: issue.dimension === "dialogue", selectable: selectable(issue.id, issue.target),
    });
  }
  for (const item of review?.deterministic ?? run.openIssues ?? []) {
    if (!matches(item.target)) continue;
    findings.push({
      id: item.id, label: "结构检查", target: item.target, problem: item.detail,
      dialogue: false, selectable: !!review && selectable(item.id, item.target),
    });
  }
  return { review, changes, reviewRound: stage ? autoStageRound(stage.stageKey) : null, scenes, findings };
}
