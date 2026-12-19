import { notFound } from "next/navigation";
import { TITLE_WRITING_MAX_EPISODES } from "@ai-drama/contracts";
import { StoryboardStudio } from "../../../../components/storyboard-studio";
import { isEntityId } from "../../../../lib/title-writing-client";

type Query = Partial<Record<"writing" | "episode" | "shot" | "character", string | string[]>>;

export default async function StoryboardPage({ params, searchParams }: {
  params: Promise<{ projectId: string }>; searchParams: Promise<Query>;
}) {
  const { projectId } = await params;
  const { writing, episode = "1", shot, character } = await searchParams;
  if (!isEntityId(projectId) || !isEntityId(writing) || typeof episode !== "string" ||
      !/^[1-9]\d?$/.test(episode) || Number(episode) > TITLE_WRITING_MAX_EPISODES ||
      (shot !== undefined && (typeof shot !== "string" || !/^(0?[1-9]|[1-9]\d)$/.test(shot))) ||
      (character !== undefined && (typeof character !== "string" || !/^C[1-8]$/.test(character)))) notFound();
  return <StoryboardStudio key={[projectId, writing, episode, shot, character].join(":")}
    projectId={projectId} writingId={writing} episode={Number(episode)}
    {...(shot ? { initialShot: Number(shot) } : {})}
    {...(character ? { initialCharacter: character } : {})} />;
}
