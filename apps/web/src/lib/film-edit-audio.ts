import type { FilmEditShot } from "@ai-drama/contracts";
import type { episodeCuts } from "./film-auto-workbench";

export type EditAudioFile = { name: string; pcm: string };
export type EditAudio = { music?: EditAudioFile; sfx?: EditAudioFile };
export const importSeconds = { music: 120, sfx: 30 };
const rate = 16_000;

// The server receives only little-endian mono PCM. Keep file names and encoded originals local.
function encode(samples: Float32Array) {
  const raw = new Uint8Array(samples.length * 2);
  const view = new DataView(raw.buffer);
  samples.forEach((sample, i) => view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true));
  const chunks: string[] = [];
  for (let i = 0; i < raw.length; i += 16_384) chunks.push(String.fromCharCode(...raw.subarray(i, i + 16_384)));
  return btoa(chunks.join(""));
}

export async function readEditAudio(file: File, kind: keyof EditAudio, rights: boolean): Promise<EditAudioFile> {
  if (!rights) throw new Error("请先确认音频使用权。");
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error("请选择不超过 20 MB 的非空文件。");
  if (!/\.(wav|mp3|m4a|ogg)$/i.test(file.name)) throw new Error("请选择 WAV、MP3、M4A 或 OGG 文件。");
  if (!globalThis.OfflineAudioContext) throw new Error("此浏览器不支持音频处理，请更换浏览器。");

  // decodeAudioData resamples to the context sample rate. Downmix at that same rate.
  const decoder = new OfflineAudioContext(1, 1, rate);
  const decoded = await decoder.decodeAudioData(await file.arrayBuffer()).catch(() => {
    throw new Error("无法读取音频，请转换为 WAV 后重试。");
  });
  if (decoded.length < rate / 10 || decoded.length > rate * importSeconds[kind])
    throw new Error(`音频时长须在 0.1 到 ${importSeconds[kind]} 秒之间。`);
  const mono = new OfflineAudioContext(1, decoded.length, rate);
  const source = mono.createBufferSource();
  source.buffer = decoded;
  source.connect(mono.destination);
  source.start();
  const samples = (await mono.startRendering()).getChannelData(0);
  return { name: file.name, pcm: encode(samples) };
}

export function autoMusic(cuts: ReturnType<typeof episodeCuts>) {
  return cuts.some(({ item: { shot } }) => /雨|夜|暗|悬疑|悲|night|rain/i.test(shot.environment + " " + shot.action)) ? "night" : "day";
}

// Two opening bars of the local score from film_soundtrack.py, auditioned without dialogue or ducking.
function musicSample(night: boolean) {
  const samples = new Float32Array(6 * rate);
  function note(start: number, midi: number, gain: number, pad = false) {
    const step = 2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) / rate;
    const length = rate * (pad ? 3.5 : 2);
    for (let i = 0; i < length && start + i < samples.length; i++) {
      const phase = i * step;
      const envelope = pad ? Math.min(1, 3 * i / rate, (length - i) * 2 / rate)
        : Math.min(1, 100 * i / rate) * Math.exp(-3 * i / rate);
      const sound = Math.sin(phase) + (pad ? 0.33 * Math.sin(phase * 1.004) : 0.2 * Math.sin(phase * 2.003));
      samples[start + i] = samples[start + i]! + gain * envelope * sound / 6000;
    }
  }
  const bars = night ? [[45, 52, 72, 71], [41, 48, 69, 64]] as const : [[48, 55, 64, 67], [43, 50, 71, 67]] as const;
  bars.forEach(([bass, fifth, lead, answer], i) => {
    const start = i * rate * 3;
    note(start, bass, 570, true);
    note(start, fifth, 330, true);
    note(start + rate * 3 / 8, lead, 950);
    note(start + rate * 3 * (4 + i) / 8, answer, 680);
  });
  return samples;
}

function imported(file?: EditAudioFile) {
  if (!file) throw new Error("请重新导入音频。");
  const raw = atob(file.pcm.slice(0, rate * 6 * 2 / 3 * 4));
  const samples = new Float32Array(raw.length / 2);
  for (let i = 0; i < samples.length; i++) {
    const value = raw.charCodeAt(i * 2) | raw.charCodeAt(i * 2 + 1) << 8;
    samples[i] = (value >= 32768 ? value - 65536 : value) / 32768;
  }
  return samples;
}

let active: AudioContext | undefined;
let voice: HTMLAudioElement | undefined;
export function stopAudio() {
  if (active) void active.close().catch(() => {});
  if (voice && !voice.paused) voice.pause();
  active = undefined;
  voice = undefined;
}

export function auditionVoice(element: HTMLAudioElement) {
  if (voice === element) return;
  stopAudio();
  voice = element;
  const release = () => { if (voice === element) voice = undefined; };
  element.addEventListener("pause", release, { once: true });
}

async function play(samples: Float32Array<ArrayBuffer>) {
  stopAudio();
  const context = new AudioContext();
  active = context;
  try {
    const source = context.createBufferSource();
    source.buffer = context.createBuffer(1, samples.length, rate);
    source.buffer.copyToChannel(samples, 0);
    const gain = context.createGain();
    source.connect(gain).connect(context.destination);
    await context.resume();
    if (active !== context) return;
    const now = context.currentTime, end = now + source.buffer.duration;
    gain.gain.setValueAtTime(0.75, end - 0.05);
    gain.gain.linearRampToValueAtTime(0, end);
    source.onended = () => { if (active === context) stopAudio(); };
    source.start(now);
  } catch {
    if (active === context) stopAudio();
    throw new Error("无法试听，请检查浏览器音频权限。");
  }
}

export async function listenMusic(value: FilmEditShot["music"], audio: EditAudio) {
  if (value === "auto") throw new Error("请先选择要试听的曲目。");
  await play(value === "import" ? imported(audio.music) : musicSample(value === "night"));
}

// Local sketches for the effects picker. The rendered mix uses the worker's full FFmpeg filters.
export async function listenSfx(value: FilmEditShot["sfx"], audio: EditAudio) {
  if (value === "import") return play(imported(audio.sfx));
  if (value === "auto") throw new Error("请先选择要试听的音效。");
  const samples = new Float32Array(rate * (value === "knock" ? 0.62 : value === "brake" ? 0.85 : 2));
  let filtered = 0;
  const mix = { rain: 0.64, traffic: 0.025, wind: 0.07, water: 0.26, room: 0.12, steps: 0.14, brake: 0.33, knock: 0.4 }[value];
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    filtered += (Math.random() * 2 - 1 - filtered) * mix;
    let sample = filtered * (value === "room" ? 0.09 : 0.2);
    if (value === "water" || value === "wind") sample *= 0.65 + 0.35 * Math.cos(t * 5);
    const phase = 2 * Math.PI * t;
    if (value === "steps") sample = filtered * (Math.exp(-20 * (t % 0.5)) + 0.3 * Math.exp(-34 * ((t + 0.41) % 0.5)));
    if (value === "knock") sample = 0.12 * Math.exp(-40 * (t % 0.21)) * (Math.sin(phase * 210) + 0.5 * Math.sin(phase * 470));
    if (value === "brake") sample = 0.065 * Math.exp(-3 * t) * (Math.sin(phase * (1700 - 740 * t)) + 0.5 * Math.sin(phase * (2200 - 900 * t)));
    samples[i] = sample;
  }
  await play(samples);
}
