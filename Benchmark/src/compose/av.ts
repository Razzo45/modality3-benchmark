/**
 * Video and sound work the builder does with ffmpeg: cutting a video from clips, with
 * trims, crops, overlays, music and colour; joining and mixing sound; and writing a file
 * in the container its name says.
 *
 * Started from Autocook at commit 9d46a1b: buildJoinVideosFilter and the join_videos and
 * fit_video tools (src/autocook/mediaTools.ts), overlayLogoBug (src/pipeline/stitch.ts),
 * mixFilter and concatAudio (src/pipeline/composition.ts), and the encoder tables
 * (src/pipeline/mediaFormat.ts). The edit itself (editVideo) is written for this platform.
 *
 * The rule the code keeps: nothing is done to the picture or the sound that the
 * composition does not ask for. Where clips cannot be joined without a choice (their
 * frame sizes or frame rates differ, or a clip's shape is not the frame's), the
 * composition must make it, and the build says so when it does not. What an encoder
 * cannot run without is set here and listed in the README ("What the platform sets").
 */
import fs from "node:fs";
import path from "node:path";
import { ffmpeg, probe } from "@/media/ffmpeg";
import type { ColorAdjust, CompositionDeliverable } from "./composition";

export interface AvInfo {
  /** The frame as it is shown: a clip recorded turned on its side is given turned upright. */
  width: number;
  height: number;
  duration: number;
  fps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  sampleRate: number | null;
  channels: number | null;
}

function rate(text: string | undefined): number | null {
  if (!text) return null;
  const [num, den] = text.split("/").map(Number);
  const value = den ? num! / den : num!;
  return Number.isFinite(value) && value > 0 ? value : null;
}

export async function avInfo(file: string): Promise<AvInfo> {
  const data = await probe(file);
  if (!data) throw new Error(`"${path.basename(file)}" could not be read as video or sound`);
  const video = data.streams?.find((stream) => stream.codec_type === "video" && stream.width && stream.height);
  const audio = data.streams?.find((stream) => stream.codec_type === "audio");
  const duration = Number(data.format?.duration) || Number(video?.duration) || Number(audio?.duration) || 0;
  const turned = Math.abs(Number(video?.side_data_list?.find((row) => row.rotation !== undefined)?.rotation ?? video?.tags?.rotate ?? 0)) % 180 === 90;
  return {
    width: (turned ? video?.height : video?.width) ?? 0,
    height: (turned ? video?.width : video?.height) ?? 0,
    duration,
    fps: rate(video?.avg_frame_rate) ?? rate(video?.r_frame_rate),
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    sampleRate: Number(audio?.sample_rate) || null,
    channels: audio?.channels ?? null,
  };
}

type Fit = "contain" | "cover" | "stretch";

function hexColor(value: string | undefined): string | null {
  const hex = String(value ?? "").trim().replace(/^#/, "");
  return /^[0-9A-Fa-f]{6}$/.test(hex) ? `0x${hex}` : null;
}

/**
 * What the encoders are given when the composition names nothing. An encoder cannot run
 * without a quality target; these are high enough that the encode is not what a viewer sees.
 */
export const ENCODER = {
  /** H.264 constant quality: 18 is commonly described as visually lossless. */
  x264Crf: 18,
  /** AAC, in kbit/s. */
  aacKbps: 192,
  /** A video's sound track is written at this rate and channel count unless the composition names others. */
  videoSampleRate: 48_000,
  videoChannels: 2,
} as const;

/** Write through a scratch file beside the destination, so a failed encode leaves nothing half-written. */
async function ffmpegOut(dest: string, args: string[], timeoutMs?: number): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = path.join(path.dirname(dest), `.${process.pid}.${path.basename(dest)}`);
  try {
    await ffmpeg([...args, tmp], timeoutMs);
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface ClipPlan {
  file: string;
  /** Words for this clip in a message to the model: "clip 3". */
  what: string;
  startSec?: number;
  endSec?: number;
  crop?: { x: number; y: number; width: number; height: number };
  fit?: Fit;
  padColor?: string;
  mute?: boolean;
  volumeDb?: number;
  color?: ColorAdjust;
}

export interface OverlayPlan {
  /** A picture file with or without transparency (png, jpg, webp). */
  file: string;
  what: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  startSec?: number;
  endSec?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  opacity?: number;
}

export interface MusicPlan {
  file: string;
  startSec?: number;
  atSec?: number;
  levelDb?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
}

export interface VideoPlan {
  clips: ClipPlan[];
  width?: number;
  height?: number;
  fps?: number;
  fit?: Fit;
  padColor?: string;
  mute?: boolean;
  color?: ColorAdjust;
  overlays?: OverlayPlan[];
  music?: MusicPlan;
  videoBitrateKbps?: number;
  audioBitrateKbps?: number;
  sampleRate?: number;
  channels?: number;
}

export interface VideoResult {
  /** The file to deliver: the one clip itself when nothing was asked of it, else the encoded file. */
  file: string;
  encoded: boolean;
  width: number;
  height: number;
  fps: number;
  frames: number;
  /** Where each clip starts in the finished video, in frames. */
  cuts: number[];
}

const sameShape = (aw: number, ah: number, bw: number, bh: number) => Math.abs(aw * bh - bw * ah) <= Math.max(bw, bh);
const num = (value: number) => (Math.round(value * 1000) / 1000).toString();

/** The ffmpeg filters for a colour change. Empty when nothing is asked. */
export function colorFilters(color: ColorAdjust | undefined): string[] {
  if (!color) return [];
  const out: string[] = [];
  if (color.temperature_k !== undefined) out.push(`colortemperature=temperature=${num(color.temperature_k)}`);
  const eq = [
    color.brightness !== undefined ? `brightness=${num(color.brightness)}` : "",
    color.contrast !== undefined ? `contrast=${num(color.contrast)}` : "",
    color.saturation !== undefined ? `saturation=${num(color.saturation)}` : "",
    color.gamma !== undefined ? `gamma=${num(color.gamma)}` : "",
  ].filter(Boolean);
  if (eq.length) out.push(`eq=${eq.join(":")}`);
  return out;
}

function checkColor(color: ColorAdjust | undefined, where: string): void {
  if (!color) return;
  const range = (name: string, value: number | undefined, low: number, high: number) => {
    if (value !== undefined && (value < low || value > high)) throw new Error(`${where}: "${name}" is ${value}; it runs from ${low} to ${high}`);
  };
  range("temperature_k", color.temperature_k, 1000, 40000);
  range("brightness", color.brightness, -1, 1);
  range("contrast", color.contrast, -1000, 1000);
  range("saturation", color.saturation, 0, 3);
  range("gamma", color.gamma, 0.1, 10);
}

/**
 * Cut one video from clips. Each clip is trimmed, cropped and fitted to the frame as the
 * plan says, the clips play one after another with no transition, overlays are laid on
 * top for the frames named, and music is mixed with the sound of the clips.
 *
 * Times are turned into whole frames of the finished video, so two videos cut with the
 * same clip times and the same frame rate have their cuts on the same frames.
 */
export async function editVideo(plan: VideoPlan, dest: string, notes: string[] = []): Promise<VideoResult> {
  if (!plan.clips.length) throw new Error("a video needs clips");
  const infos: AvInfo[] = [];
  for (const clip of plan.clips) {
    const info = await avInfo(clip.file);
    if (!info.hasVideo) throw new Error(`${clip.what}: "${path.basename(clip.file)}" has no picture track, so it cannot be a clip of a video`);
    infos.push(info);
  }

  // The part of each clip's own frame that is used.
  const regions = plan.clips.map((clip, index) => {
    const info = infos[index]!;
    if (!clip.crop) return { x: 0, y: 0, width: info.width, height: info.height, cropped: false };
    const { x, y, width, height } = clip.crop;
    if (x + width > info.width + 0.5 || y + height > info.height + 0.5) {
      throw new Error(`${clip.what}: "crop" (x ${x}, y ${y}, ${width} x ${height}) runs past the clip's frame, which is ${info.width} x ${info.height} pixels`);
    }
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height), cropped: true };
  });

  // The frame of the finished video: the one the plan names, or the clips' own when they all agree.
  if ((plan.width === undefined) !== (plan.height === undefined)) throw new Error('a video\'s frame needs both "width" and "height", or neither');
  let width = plan.width;
  let height = plan.height;
  if (width === undefined || height === undefined) {
    const sizes = [...new Set(regions.map((region) => `${region.width} x ${region.height}`))];
    if (sizes.length > 1) throw new Error(`the clips have different frame sizes (${sizes.join(", ")}), so the video needs "width" and "height"`);
    width = regions[0]!.width;
    height = regions[0]!.height;
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width % 2 || height % 2) {
    throw new Error(`the frame is ${width} x ${height} pixels; H.264 video needs a whole, even number of pixels each way`);
  }

  let fps = plan.fps;
  if (fps === undefined) {
    const rates = infos.map((info) => info.fps ?? 0);
    if (rates.some((value) => !value) || Math.max(...rates) - Math.min(...rates) > 0.01) {
      throw new Error(`the clips have different frame rates (${[...new Set(rates.map((value) => (value ? num(value) : "unknown")))].join(", ")} frames a second), so the video needs "fps"`);
    }
    fps = Math.round(rates[0]! * 1000) / 1000;
  }
  if (fps > 240) throw new Error(`"fps" is ${fps}; the encoder takes at most 240`);

  // The frames each clip gives, and how it is brought to the frame.
  const parts = plan.clips.map((clip, index) => {
    const info = infos[index]!;
    const region = regions[index]!;
    const start = clip.startSec ?? 0;
    const end = clip.endSec ?? info.duration;
    if (start >= info.duration) throw new Error(`${clip.what}: "start_sec" is ${num(start)} and the clip is ${num(info.duration)} seconds long`);
    if (end > info.duration + 0.05) throw new Error(`${clip.what}: "end_sec" is ${num(end)} and the clip is ${num(info.duration)} seconds long`);
    if (end <= start) throw new Error(`${clip.what}: "end_sec" (${num(end)}) must be after "start_sec" (${num(start)})`);
    const frames = Math.max(1, Math.round((end - start) * fps!));
    const fit = clip.fit ?? plan.fit;
    const fits = region.width === width && region.height === height;
    if (!fits && !sameShape(region.width, region.height, width!, height!) && !fit) {
      throw new Error(`${clip.what}: ${region.cropped ? "its crop" : "the clip"} is ${region.width} x ${region.height} pixels and the frame is ${width} x ${height}, a different shape. Name "fit" on the clip or on the video ("cover" fills the frame and cuts off what does not fit, "contain" shows it all with bars, "stretch" distorts it), or set "crop" to a part of the clip with the frame's shape`);
    }
    checkColor(clip.color, clip.what);
    const sounds = !(plan.mute || clip.mute) && info.hasAudio;
    return { clip, info, region, start, end, frames, fit: fits ? null : (fit ?? "stretch"), sounds };
  });
  checkColor(plan.color, "the video");
  const totalFrames = parts.reduce((sum, part) => sum + part.frames, 0);
  const total = totalFrames / fps;
  const cuts = parts.reduce<number[]>((list, part, index) => [...list, index === 0 ? 0 : list[index - 1]! + parts[index - 1]!.frames], []);

  const overlays = plan.overlays ?? [];
  const asked =
    plan.clips.length > 1 ||
    overlays.length > 0 ||
    Boolean(plan.music) ||
    Boolean(plan.color) ||
    plan.width !== undefined ||
    plan.fps !== undefined ||
    plan.mute === true ||
    plan.videoBitrateKbps !== undefined ||
    plan.audioBitrateKbps !== undefined ||
    plan.sampleRate !== undefined ||
    plan.channels !== undefined ||
    parts.some((part) => part.clip.startSec !== undefined || part.clip.endSec !== undefined || part.clip.crop || part.clip.color || part.clip.mute || part.clip.volumeDb !== undefined);
  // One clip with nothing asked of it is delivered as it is.
  if (!asked) return { file: plan.clips[0]!.file, encoded: false, width, height, fps, frames: totalFrames, cuts };

  const sampleRate = plan.sampleRate ?? ENCODER.videoSampleRate;
  const channels = plan.channels ?? ENCODER.videoChannels;
  const layout = channels === 1 ? "mono" : channels === 2 ? "stereo" : `${channels}c`;
  const withAudio = parts.some((part) => part.sounds) || Boolean(plan.music);
  const silent = parts.filter((part) => !part.sounds && !(plan.mute || part.clip.mute)).length;
  if (withAudio && silent && parts.some((part) => part.sounds)) notes.push(`${silent} of the ${parts.length} clips have no sound track; they play in silence.`);

  const inputs: string[] = [];
  const chains: string[] = [];
  const aformat = `aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=${layout}`;
  for (const [index, part] of parts.entries()) {
    // Half a second more than is used is read, so the last frame is always there to take.
    inputs.push("-ss", num(part.start), "-t", num(part.end - part.start + 0.5), "-i", part.clip.file);
    const steps: string[] = ["setpts=PTS-STARTPTS"];
    if (part.region.cropped) steps.push(`crop=${part.region.width}:${part.region.height}:${part.region.x}:${part.region.y}`);
    if (part.region.width !== width || part.region.height !== height) {
      if (part.fit === "cover") steps.push(`scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${width}:${height}`);
      else if (part.fit === "contain") steps.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos`, `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=${hexColor(part.clip.padColor ?? plan.padColor) ?? "0x000000"}`);
      else steps.push(`scale=${width}:${height}:flags=lanczos`);
    }
    steps.push("setsar=1", `fps=${num(fps)}`, ...colorFilters(part.clip.color), "tpad=stop_mode=clone:stop_duration=1", `trim=end_frame=${part.frames}`, "setpts=PTS-STARTPTS", "format=yuv420p");
    chains.push(`[${index}:v]${steps.join(",")}[v${index}]`);
    if (!withAudio) continue;
    const seconds = num(part.frames / fps);
    if (part.sounds) {
      const gain = part.clip.volumeDb !== undefined ? `,volume=${num(part.clip.volumeDb)}dB` : "";
      chains.push(`[${index}:a]asetpts=PTS-STARTPTS,${aformat}${gain},apad,atrim=end=${seconds},asetpts=PTS-STARTPTS[a${index}]`);
    } else {
      chains.push(`anullsrc=channel_layout=${layout}:sample_rate=${sampleRate},atrim=end=${seconds},aformat=sample_fmts=fltp[a${index}]`);
    }
  }
  const pads = parts.map((_, index) => (withAudio ? `[v${index}][a${index}]` : `[v${index}]`)).join("");
  chains.push(`${pads}concat=n=${parts.length}:v=1:a=${withAudio ? 1 : 0}[vcat]${withAudio ? "[acat]" : ""}`);

  let picture = "vcat";
  const whole = colorFilters(plan.color);
  if (whole.length) {
    chains.push(`[${picture}]${whole.join(",")}[vcol]`);
    picture = "vcol";
  }
  // Every frame is given its own number as its time, in units of one frame. Joining clips
  // leaves times a few millionths of a second off, and an overlay is matched to the video
  // by time: with whole frame numbers on both, it lands on the frame named.
  const frameClock = `settb=expr=1/${num(fps)}`;
  chains.push(`[${picture}]${frameClock},setpts=N[vtime]`);
  picture = "vtime";

  let next = parts.length;
  for (const [index, overlay] of overlays.entries()) {
    const from = Math.round((overlay.startSec ?? 0) * fps);
    const to = overlay.endSec === undefined ? totalFrames : Math.min(totalFrames, Math.round(overlay.endSec * fps));
    if (from >= totalFrames) throw new Error(`${overlay.what}: "start_sec" is ${num(overlay.startSec ?? 0)} and the video is ${num(total)} seconds long`);
    if (to <= from) throw new Error(`${overlay.what}: "end_sec" must be after "start_sec"`);
    // The picture is a stream of exactly the frames it is shown for, numbered from the
    // frame it starts on. Before its first frame and after its last the video passes
    // untouched, so the overlay is on the frames named and on no other. (An "enable"
    // expression on the overlay filter is not used: on real footage it left the last frame
    // of a video without its overlay.)
    const shown = to - from;
    inputs.push("-loop", "1", "-framerate", num(fps), "-t", num(shown / fps + 1), "-i", overlay.file);
    const steps: string[] = [`fps=${num(fps)}`, `trim=end_frame=${shown}`];
    if (overlay.width !== undefined || overlay.height !== undefined) steps.push(`scale=${overlay.width !== undefined ? Math.round(overlay.width) : -1}:${overlay.height !== undefined ? Math.round(overlay.height) : -1}:flags=lanczos`);
    steps.push("format=rgba");
    if (overlay.opacity !== undefined && overlay.opacity < 1) steps.push(`colorchannelmixer=aa=${num(overlay.opacity)}`);
    const fadeIn = Math.min(shown, Math.round((overlay.fadeInSec ?? 0) * fps));
    const fadeOut = Math.min(shown, Math.round((overlay.fadeOutSec ?? 0) * fps));
    if (fadeIn > 0) steps.push(`fade=t=in:s=0:n=${fadeIn}:alpha=1`);
    if (fadeOut > 0) steps.push(`fade=t=out:s=${shown - fadeOut}:n=${fadeOut}:alpha=1`);
    steps.push(frameClock, `setpts=N+${from}`);
    chains.push(`[${next}:v]${steps.join(",")}[o${index}]`);
    chains.push(`[${picture}][o${index}]overlay=x=${Math.round(overlay.x)}:y=${Math.round(overlay.y)}:eof_action=pass:repeatlast=0[vo${index}]`);
    picture = `vo${index}`;
    next += 1;
  }
  chains.push(`[${picture}]format=yuv420p[vout]`);

  let sound = "acat";
  if (plan.music) {
    const music = plan.music;
    const at = music.atSec ?? 0;
    if (at >= total) throw new Error(`"music": "at_sec" is ${num(at)} and the video is ${num(total)} seconds long`);
    const info = await avInfo(music.file);
    if (!info.hasAudio) throw new Error(`"music": "${path.basename(music.file)}" has no sound`);
    if ((music.startSec ?? 0) >= info.duration) throw new Error(`"music": "start_sec" is ${num(music.startSec ?? 0)} and the music is ${num(info.duration)} seconds long`);
    inputs.push(...(music.startSec ? ["-ss", num(music.startSec)] : []), "-i", music.file);
    const steps = ["asetpts=PTS-STARTPTS", aformat];
    if (music.levelDb !== undefined) steps.push(`volume=${num(music.levelDb)}dB`);
    if (music.fadeInSec) steps.push(`afade=t=in:st=0:d=${num(music.fadeInSec)}`);
    steps.push(`atrim=end=${num(total - at)}`);
    if (music.fadeOutSec) steps.push(`afade=t=out:st=${num(Math.max(0, total - at - music.fadeOutSec))}:d=${num(music.fadeOutSec)}`);
    if (at > 0) steps.push(`adelay=${Math.round(at * 1000)}:all=1`);
    steps.push("apad", `atrim=end=${num(total)}`);
    chains.push(`[${next}:a]${steps.join(",")}[amus]`);
    // Summed, not averaged: each plays at the level it has, or the level the plan names.
    chains.push(`[acat][amus]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amix]`);
    sound = "amix";
    next += 1;
  }

  const seconds = infos.reduce((sum, info) => sum + (info.duration > 0 ? info.duration : 10), 0) + total;
  const timeoutMs = Math.min(2 * 60 * 60_000, Math.max(10 * 60_000, Math.ceil(seconds * 8) * 1000));
  await ffmpegOut(
    dest,
    [
      ...inputs,
      "-filter_complex", chains.join(";"),
      "-map", "[vout]",
      ...(withAudio ? ["-map", `[${sound}]`, "-c:a", "aac", "-b:a", `${Math.round(plan.audioBitrateKbps ?? ENCODER.aacKbps)}k`, "-ar", String(sampleRate), "-ac", String(channels)] : ["-an"]),
      "-c:v", "libx264",
      ...(plan.videoBitrateKbps ? ["-b:v", `${Math.round(plan.videoBitrateKbps)}k`] : ["-crf", String(ENCODER.x264Crf)]),
      "-preset", "medium",
      "-pix_fmt", "yuv420p",
      "-r", num(fps),
      "-frames:v", String(totalFrames),
      "-t", num(total),
      "-movflags", "+faststart",
      "-f", "mp4",
    ],
    timeoutMs,
  );
  return { file: dest, encoded: true, width, height, fps, frames: totalFrames, cuts };
}

/**
 * One frame of a video as a PNG, exactly as the video holds it. The frame is counted
 * from 0. A frame past the end gives the last one, and `clamped` says so.
 */
export async function videoStill(source: string, dest: string, pick: { atSec?: number; frame?: number }): Promise<{ frame: number; frames: number; fps: number; clamped: boolean }> {
  const info = await avInfo(source);
  if (!info.hasVideo || !info.fps) throw new Error(`"${path.basename(source)}" has no picture track to take a frame from`);
  const data = await probe(source);
  const counted = Number(data?.streams?.find((stream) => stream.codec_type === "video")?.nb_frames);
  const frames = Number.isFinite(counted) && counted > 0 ? counted : Math.max(1, Math.round(info.duration * info.fps));
  let frame = pick.frame !== undefined ? (pick.frame < 0 ? frames + pick.frame : pick.frame) : Math.round((pick.atSec ?? 0) * info.fps);
  const clamped = frame > frames - 1 || frame < 0;
  frame = Math.min(frames - 1, Math.max(0, frame));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // Seeking lands on the keyframe before; the frame itself is then counted off, so the pick is exact.
  const seek = Math.max(0, frame / info.fps - 2);
  const skip = frame - Math.round(seek * info.fps);
  const take = async (from: number, count: number) => {
    fs.rmSync(dest, { force: true });
    await ffmpeg([...(from > 0 ? ["-ss", num(from)] : []), "-i", source, "-vf", `select='gte(n\\,${count})'`, "-frames:v", "1", "-fps_mode", "passthrough", "-f", "image2", "-c:v", "png", dest], 5 * 60_000).catch(() => undefined);
    return fs.existsSync(dest) && fs.statSync(dest).size > 0;
  };
  if (!(await take(seek, skip)) && !(await take(0, frame))) throw new Error(`frame ${frame} of "${path.basename(source)}" could not be read`);
  return { frame, frames, fps: info.fps, clamped };
}

/** Sound files one after another as a WAV, at the sample rate and channel count given. */
export async function concatAudio(files: string[], dest: string, format: { sampleRate: number; channels: number }): Promise<void> {
  const want = audioFormat(format);
  const chains = files.map((_, index) => `[${index}:a]${want}[a${index}]`);
  const labels = files.map((_, index) => `[a${index}]`).join("");
  await ffmpegOut(dest, [...files.flatMap((file) => ["-i", file]), "-filter_complex", `${chains.join(";")};${labels}concat=n=${files.length}:v=0:a=1[a]`, "-map", "[a]", "-c:a", "pcm_s16le", "-f", "wav"]);
}

function audioFormat(format: { sampleRate: number; channels: number }): string {
  const layout = format.channels === 1 ? "mono" : format.channels === 2 ? "stereo" : `${format.channels}c`;
  return `aformat=sample_fmts=s16:sample_rates=${format.sampleRate}:channel_layouts=${layout}`;
}

/**
 * Speech (input 0) with music (input 1). Each plays at the level it has, or at the level
 * in dB the composition names, and the two are summed. "until" is how long the mix
 * runs: the speech, the music, or whichever is longer.
 */
export function mixFilter(item: Pick<CompositionDeliverable, "speech_level_db" | "music">, format: { sampleRate: number; channels: number }): string {
  const want = audioFormat(format);
  const gain = (db: number | undefined) => (db !== undefined ? `,volume=${db.toFixed(2)}dB` : "");
  const until = item.music?.until;
  if (!until) throw new Error('"music" needs "until": "speech", "music" or "longest", to say how long the mix runs');
  const duration = until === "longest" ? "longest" : "first";
  // "first" ends with input 0, so for "music" the music goes first.
  const order = until === "music" ? "[a1][a0]" : "[a0][a1]";
  return `[0:a]${want}${gain(item.speech_level_db)}[a0];[1:a]${want}${gain(item.music?.level_db)}[a1];${order}amix=inputs=2:duration=${duration}:dropout_transition=0:normalize=0`;
}

export async function mixAudio(speech: string, music: string, dest: string, item: Pick<CompositionDeliverable, "speech_level_db" | "music">, format: { sampleRate: number; channels: number }): Promise<void> {
  await ffmpegOut(dest, ["-i", speech, "-i", music, "-filter_complex", mixFilter(item, format), "-c:a", "pcm_s16le", "-f", "wav"]);
}

export interface EncodeChoice {
  audioBitrateKbps?: number;
  videoBitrateKbps?: number;
}

/** Encoder arguments for a sound file whose name says this format. A lossy format needs a bitrate or a quality; the composition's is used when it names one. */
const AUDIO_ENCODE: Record<string, (choice: EncodeChoice) => string[]> = {
  ".wav": () => ["-vn", "-c:a", "pcm_s16le"],
  ".mp3": (choice) => ["-vn", "-c:a", "libmp3lame", ...(choice.audioBitrateKbps ? ["-b:a", `${Math.round(choice.audioBitrateKbps)}k`] : ["-q:a", "2"])],
  ".m4a": (choice) => ["-vn", "-c:a", "aac", "-b:a", `${Math.round(choice.audioBitrateKbps ?? ENCODER.aacKbps)}k`],
  ".aac": (choice) => ["-vn", "-c:a", "aac", "-b:a", `${Math.round(choice.audioBitrateKbps ?? ENCODER.aacKbps)}k`],
  ".ogg": (choice) => ["-vn", "-c:a", "libvorbis", ...(choice.audioBitrateKbps ? ["-b:a", `${Math.round(choice.audioBitrateKbps)}k`] : ["-q:a", "5"])],
  ".opus": (choice) => ["-vn", "-c:a", "libopus", "-b:a", `${Math.round(choice.audioBitrateKbps ?? 128)}k`],
  ".flac": () => ["-vn", "-c:a", "flac"],
};

/** Encoder arguments for a video file whose name says this container. */
const VIDEO_ENCODE: Record<string, (choice: EncodeChoice) => string[]> = {
  ".mp4": () => ["-c", "copy", "-movflags", "+faststart"],
  ".m4v": () => ["-c", "copy", "-movflags", "+faststart"],
  ".mov": () => ["-c", "copy"],
  ".mkv": () => ["-c", "copy"],
  ".webm": (choice) => ["-c:v", "libvpx-vp9", ...(choice.videoBitrateKbps ? ["-b:v", `${Math.round(choice.videoBitrateKbps)}k`] : ["-crf", "18", "-b:v", "0"]), "-row-mt", "1", "-c:a", "libopus", "-b:a", `${Math.round(choice.audioBitrateKbps ?? 128)}k`],
};

const FORMAT_FLAG: Record<string, string> = {
  ".wav": "wav", ".mp3": "mp3", ".m4a": "ipod", ".aac": "adts", ".ogg": "ogg", ".opus": "opus",
  ".flac": "flac", ".mp4": "mp4", ".m4v": "mp4", ".mov": "mov", ".mkv": "matroska", ".webm": "webm",
};

/** The file extensions a sound or video deliverable can be written in. */
export function mediaExtensions(kind: "audio" | "video"): string[] {
  return Object.keys(kind === "audio" ? AUDIO_ENCODE : VIDEO_ENCODE);
}

/**
 * Write a built sound or video file in the format its filename names (an mp3 named
 * .mp3, not WAV bytes under that name). Same extension: a plain copy. An extension
 * with no encoder here is copied as it is, and the caller records that.
 */
export async function encodeMediaTo(kind: "audio" | "video", src: string, dest: string, choice: EncodeChoice = {}): Promise<"copied" | "encoded" | "unsupported"> {
  const want = path.extname(dest).toLowerCase();
  const have = path.extname(src).toLowerCase();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const rewrite = kind === "audio" && choice.audioBitrateKbps !== undefined && want !== ".wav" && want !== ".flac";
  if (!want || (want === have && !rewrite)) {
    fs.copyFileSync(src, dest);
    return "copied";
  }
  const args = (kind === "audio" ? AUDIO_ENCODE : VIDEO_ENCODE)[want];
  if (!args) {
    fs.copyFileSync(src, dest);
    return "unsupported";
  }
  await ffmpegOut(dest, ["-i", src, ...args(choice), "-f", FORMAT_FLAG[want] ?? want.slice(1)]);
  return "encoded";
}
