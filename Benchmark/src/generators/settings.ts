/**
 * The media generators: which model makes pictures, video clips and speech, and what
 * each one offers.
 *
 * The three models are fixed in the platform and paid for with the platform's OpenRouter
 * key, so every tested model gets the same generators. The platform sets nothing else:
 * what a generator is asked for (shape, length, resolution, voice, format) is what the
 * tested model wrote, and a field it left out is not sent. There is no limit on how much
 * a task may ask for.
 *
 * The lists below are the generators' own: OpenRouter's records of the models, read on
 * 26 Nov 2026, and what live calls made that day accepted and returned.
 */
import { loadEnvLocal } from "@/config";

export const IMAGE_GENERATOR = {
  model: "microsoft/mai-image-2.7",
  name: "Microsoft MAI-Image-2.7",
  /** The shapes the generator accepts (its own error text lists them). Measured: 1024 x 1024 at 1:1 and 1365 x 768 at 16:9; the generator picks the pixels. */
  aspects: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
} as const;

export const VIDEO_GENERATOR = {
  model: "alibaba/wan-3.0",
  name: "Alibaba WAN 3.0",
  /** From the model's record: supported_resolutions, supported_aspect_ratios, supported_durations (every whole second from 2 to 30). */
  resolutions: ["480p", "720p", "1080p"],
  aspects: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
  minSeconds: 2,
  maxSeconds: 30,
  /** Measured: 30 frames a second, H.264, and a stereo AAC sound track whether or not one is asked for. */
  fps: 30,
} as const;

export const SPEECH_GENERATOR = {
  model: "elevenlabs/eleven-v4",
  name: "ElevenLabs Eleven v4",
  /** The generator refuses a request with no voice ("An explicit voice is required"). */
  voices: ["george", "sarah", "adam", "alice", "bella", "bill", "brian", "callum", "charlie", "chris", "daniel", "eric", "harry", "jessica", "laura", "liam", "lily", "matilda", "river", "roger", "will"],
  /** Measured: "mp3" is 44.1 kHz, one channel, 128 kbit/s. "pcm", and a request that names no format, is 24 kHz, one channel, 16-bit samples with no file header. */
  formats: ["mp3", "pcm"],
  /** OpenRouter's listed price, and what a 46-character line was billed. */
  usdPerChar: 0.00008,
} as const;

export interface GeneratorSettings {
  /** True when no generator is called: no OpenRouter key, or the stand-ins were asked for. The media is then a placeholder. */
  standIn: boolean;
  image: { model: string };
  video: { model: string };
  speech: { model: string };
}

export function generatorSettings(): GeneratorSettings {
  loadEnvLocal();
  const forced = /^(1|true|yes)$/i.test(process.env.BENCH_GENERATORS_MOCK?.trim() ?? "");
  const hasKey = Boolean(process.env.OPENROUTER_API_KEY?.trim());
  return {
    standIn: forced || !hasKey,
    image: { model: IMAGE_GENERATOR.model },
    video: { model: VIDEO_GENERATOR.model },
    speech: { model: SPEECH_GENERATOR.model },
  };
}

/** "16x9", "16/9" and "16:9" are the same shape. Null when the text is not a shape. */
export function readAspect(value: string | undefined): string | null {
  const match = value?.trim().match(/^(\d+(?:\.\d+)?)\s*[:x/×]\s*(\d+(?:\.\d+)?)$/i);
  return match ? `${Number(match[1])}:${Number(match[2])}` : null;
}
