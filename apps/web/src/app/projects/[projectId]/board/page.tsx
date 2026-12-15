import { CreatorShotBoard } from "../../../../components/creator-shot-board";

export default async function ProjectBoardPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(projectId)) {
    return <main><p>没有找到这个作品。</p></main>;
  }
  return <CreatorShotBoard key={projectId} projectId={projectId} />;
}
