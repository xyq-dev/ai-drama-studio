import { redirect } from "next/navigation";
import { AI_MODELS_CATALOG_HREF } from "../../../lib/ai-model-vendors";

export default function AdminMediaKeysPage() {
  redirect(AI_MODELS_CATALOG_HREF);
}
