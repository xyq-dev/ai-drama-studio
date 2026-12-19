import { proxyImageRequest, type FrameRequestRoute } from "../../../../../../../../../../lib/image-request-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<FrameRequestRoute> }): Promise<Response> {
  return proxyImageRequest(request, await context.params);
}
