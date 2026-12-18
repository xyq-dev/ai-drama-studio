import { FilmProductionWorkspace } from "../../../../components/film-production-workspace";

export default async function FilmProductionPage({ params, searchParams }: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ run?: string | string[]; writing?: string | string[]; view?: string | string[] }>;
}) {
  const { projectId } = await params;
  const query = await searchParams;
  const selectedRunId = typeof query.run === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(query.run) ? query.run : undefined;
  const initialView = typeof query.view === "string" && ["flow", "script", "shots", "videos", "delivery"].includes(query.view) ? query.view : "flow";
  const writingId = typeof query.writing === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(query.writing) ? query.writing : undefined;
  return <FilmProductionWorkspace key={`${projectId}:${selectedRunId ?? writingId ?? "latest"}`} writingId={writingId} projectId={projectId} selectedRunId={selectedRunId} initialView={initialView} />;
}
