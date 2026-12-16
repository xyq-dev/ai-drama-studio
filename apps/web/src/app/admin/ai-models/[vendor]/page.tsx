import { redirect } from "next/navigation";
import { isActiveModelChannel } from "@ai-drama/contracts";
import { AI_MODELS_CATALOG_HREF } from "../../../../lib/ai-model-vendors";
import { AiModelVendorSettings } from "../../../../components/ai-model-vendors";

export const metadata = { title: "供应商设置 · 红果运营后台" };

export default async function AdminAiModelVendorPage({
  params,
}: {
  params: Promise<{ vendor: string }>;
}) {
  const { vendor } = await params;
  if (!isActiveModelChannel(vendor)) redirect(AI_MODELS_CATALOG_HREF);
  return <AiModelVendorSettings vendorId={vendor} />;
}
