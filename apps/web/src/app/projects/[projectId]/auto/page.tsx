import { notFound, redirect } from "next/navigation";
import { isEntityId } from "../../../../lib/title-writing-client";

export default async function LegacyAutoPage({ params, searchParams }: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ run?: string | string[] }>;
}) {
  const { projectId } = await params;
  const { run } = await searchParams;
  if (!isEntityId(projectId)) notFound();
  redirect(`/projects/${projectId}/film${isEntityId(run) ? `?view=script&writing=${run}` : ""}`);
}
