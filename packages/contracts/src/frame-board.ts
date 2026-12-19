/** Project-private, versioned stills from one completed automatic writing run. */
export interface FrameImage {
  id: string;
  url: string;
  createdAt: string;
  source: "upload" | "generated";
}
interface FrameTarget {
  id: string;
  description: string;
  images: FrameImage[];
  adoptedId: string | null;
}
export interface FrameAsset extends FrameTarget {
  kind: "character" | "location" | "prop";
  name: string;
  locked: boolean;
  shotIds: string[];
}
export interface FrameShot extends FrameTarget {
  number: string;
  sceneNo: number;
  framing: string;
  angle: string;
  seconds: number;
  action: string;
  location: string;
  dialogue: string[];
  assetIds: string[];
  imagePrompt: string;
  videoPrompt: string;
}
export interface FrameBoard {
  version: string;
  projectTitle: string;
  episodeNumbers: number[];
  episodeNo: number;
  title: string;
  shots: FrameShot[];
  assets: FrameAsset[];
  pending: string[];
  issues: Array<{ targetId: string; message: string }>;
  blocker: string | null;
}
export interface FramePlan {
  version: string;
  targetIds: string[];
  mode: "missing" | "single" | "vision";
  prompt?: string;
  authorApproved: true;
}
export interface FrameQuote {
  hash: string;
  amount: string;
  unitPrice: string;
  count: number;
  model: string;
  provider: "dashscope-media" | "ff-api";
  items: Array<{
    targetId: string;
    price: string;
    referenceCount: number;
    actorBindings?: Array<{ characterId: string; grantId: string }>;
  }>;
}
