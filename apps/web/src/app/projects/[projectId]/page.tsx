import { notFound, redirect } from "next/navigation";

// Legacy links carry editor-specific IDs. Never pass them to a different kind of run.
export default async function ProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(projectId)) notFound();
  redirect(`/projects/${projectId}/film`);
}
