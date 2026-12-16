import { BAILIAN_TTS_MODEL, isBailianPlanKey, isBailianWorkspaceId } from "@ai-drama/contracts";
import { z } from "zod";

type Config = { workspaceId: string; apiKey: string };
type VoiceInput = { voiceId: string; text: string; speed: number; instruction?: string };

const RATE = 24_000;
const MAX_PCM = RATE * 2 * 96;
const MAX_STREAM = 8 * 1024 * 1024; // PCM plus base64 and SSE metadata.

export function isBailianTtsConfig(config: Partial<Config>): config is Config {
  const { workspaceId, apiKey } = config;
  return typeof workspaceId === "string" && isBailianWorkspaceId(workspaceId) && !workspaceId.startsWith("sk-")
    && typeof apiKey === "string" && /^[!-~]{8,512}$/.test(apiKey) && !isBailianPlanKey(apiKey.toLowerCase())
    && !workspaceId.includes(apiKey.toLowerCase());
}

// Only consume in-band PCM. Neither the final signed URL nor an error payload may reach the client.
const result = z.object({
  code: z.never().optional(),
  error: z.never().optional(),
  output: z.object({
    type: z.enum(["sentence-begin", "sentence-synthesis", "sentence-end"]).optional(),
    finish_reason: z.enum(["null", "stop"]).nullish(),
    audio: z.object({ data: z.string().optional() }).optional(),
  }),
});

async function* events(response: Response, signal: AbortSignal) {
  if (response.status !== 200 || response.redirected || !response.body
    || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
    void response.body?.cancel().catch(() => {});
    throw new Error();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let total = 0, partial = "", data = "";
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      total += value.byteLength;
      if (total > MAX_STREAM) throw new Error();
      // Split only the new chunk. A UTF-8 character, CRLF or JSON record may span multiple reads.
      const chunk = decoder.decode(value, { stream: true });
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        const line = (partial + chunk.slice(start, end)).replace(/\r$/, "");
        start = end + 1;
        partial = "";
        if (!line) {
          if (data) yield result.parse(JSON.parse(data)).output;
          data = "";
        } else if (line.startsWith("data:")) {
          data += line.slice(5) + "\n";
        } else if (line.startsWith("event:") && line.slice(6).trim() !== "result") {
          throw new Error();
        }
      }
      partial += chunk.slice(start);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function wav(chunks: Buffer[], size: number) {
  if (!size || size % 2) throw new Error();
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(size + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(size, 40);
  const audio = Buffer.concat([header, ...chunks]);
  if (audio.toString("ascii", 44, 48) === "RIFF" || !audio.subarray(44).some(byte => byte !== 0)) throw new Error();
  return audio;
}

export class BailianTtsRejected extends Error {}

/** One paid request. A timeout or broken stream does not establish that the provider did not charge. */
export async function renderBailianTts(config: Config, input: VoiceInput, signal?: AbortSignal,
  request: typeof fetch = fetch): Promise<Buffer> {
  try {
    if (!isBailianTtsConfig(config)) throw new Error();
    const timeout = AbortSignal.timeout(60_000);
    const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
    deadline.throwIfAborted();
    const url = `https://${config.workspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer`;
    const response = await request(url, {
      method: "POST", redirect: "error", signal: deadline,
      headers: { Authorization: "Bearer " + config.apiKey, "Content-Type": "application/json", "X-DashScope-SSE": "enable" },
      body: JSON.stringify({
        model: BAILIAN_TTS_MODEL,
        input: { voice: input.voiceId, text: input.text, rate: input.speed, format: "pcm", sample_rate: RATE,
          ...(input.instruction ? { instruction: input.instruction } : {}) },
      }),
    });
    if (!response.redirected && [400, 401, 403, 404, 413, 422, 429].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw new BailianTtsRejected("BAILIAN_TTS_FAILED");
    }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const event of events(response, deadline)) {
      const data = event.audio?.data;
      if (event.type === "sentence-synthesis") {
        if (!data || data.length > 4 * Math.ceil((MAX_PCM - size) / 3)) throw new Error();
        const pcm = Buffer.from(data, "base64");
        size += pcm.length;
        // Node's base64 decoder otherwise accepts malformed, URL-safe and truncated input.
        if (pcm.toString("base64") !== data || size > MAX_PCM) throw new Error();
        chunks.push(pcm);
      } else if (data || (!event.type && event.finish_reason !== "stop")) {
        throw new Error();
      }
      if (event.finish_reason === "stop") return wav(chunks, size);
    }
    throw new Error(); // A sentence-end event alone does not complete synthesis.
  } catch (error) {
    if (error instanceof BailianTtsRejected) throw error;
  }
  // Deliberately discard upstream error details, including URLs and request bodies.
  throw new Error("BAILIAN_TTS_FAILED");
}
