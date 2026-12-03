/**
 * Stand-ins for the generators, for a machine with no OpenRouter key and for the tests.
 * They call nothing and cost nothing. What they make is a placeholder of the right
 * kind, shape and length (a flat picture, a test-pattern clip with a tone, a tone as
 * long as the line would take to say), and every record of it says so.
 */
import sharp from "sharp";
import { ffmpeg } from "@/media/ffmpeg";
import { sha256 } from "@/util";
import { GeneratorError, type Backend, type Made } from "./openrouter";
import { VIDEO_GENERATOR } from "./settings";

/**
 * What the real video generator returned when a request named no length, shape or
 * resolution (measured on 26 Nov 2026). The stand-in does the same, so a build with
 * stand-ins behaves like a live one.
 */
export const VIDEO_WHEN_LEFT_OUT = { seconds: 5, aspect: "16:9", resolution: "1080p" } as const;

/**
 * Words in a prompt that make a stand-in fail, for trying the two ways a generator can fail
 * without calling one: "[stand-in: refuse]" is a request the generator will not make,
 * "[stand-in: outage]" is the generator being down.
 */
function failOnRequest(what: string, prompt: string): void {
  if (prompt.includes("[stand-in: refuse]")) throw new GeneratorError("refused", `The ${what} generator would not make this: the request was refused (stand-in).`, 400);
  if (prompt.includes("[stand-in: outage]")) throw new GeneratorError("platform", `The ${what} generator returned HTTP 503 (stand-in).`, 503);
}

const FREE: Made = { costUsd: 0, costSource: "computed", generationId: null, latencyMs: 0 };

function even(value: number): number {
  const whole = Math.max(2, Math.round(value));
  return whole % 2 ? whole + 1 : whole;
}

function shape(aspect: string | null): { w: number; h: number } {
  const [w, h] = (aspect ?? "1:1").split(":").map(Number);
  return w && h ? { w, h } : { w: 1, h: 1 };
}

/** A colour that depends on the prompt, so two different requests give two different files. */
function colourOf(text: string): { r: number; g: number; b: number } {
  const hash = sha256(text);
  return { r: parseInt(hash.slice(0, 2), 16), g: parseInt(hash.slice(2, 4), 16), b: parseInt(hash.slice(4, 6), 16) };
}

export const standInBackend: Backend = {
  async image(ask, dest) {
    failOnRequest("picture", ask.prompt);
    const { w, h } = shape(ask.aspect);
    // About one megapixel, like the real generator.
    const height = Math.round(Math.sqrt((1024 * 1024 * h) / w));
    const width = Math.round((height * w) / h);
    const alpha = ask.background === "transparent" ? 0.5 : 1;
    await sharp({ create: { width, height, channels: 4, background: { ...colourOf(ask.prompt), alpha } } })
      .png()
      .toFile(`${dest}.png`);
    return { ...FREE, ext: ".png" };
  },

  async video(ask, dest) {
    failOnRequest("video", ask.prompt);
    const { w, h } = shape(ask.aspect ?? VIDEO_WHEN_LEFT_OUT.aspect);
    const short = Number((ask.resolution ?? VIDEO_WHEN_LEFT_OUT.resolution).replace(/p$/i, "")) || 720;
    const width = even(w >= h ? (short * w) / h : short);
    const height = even(w >= h ? short : (short * h) / w);
    const seconds = ask.durationSec ?? VIDEO_WHEN_LEFT_OUT.seconds;
    await ffmpeg([
      "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=${VIDEO_GENERATOR.fps}:duration=${seconds}`,
      "-f", "lavfi", "-i", `sine=frequency=330:sample_rate=44100:duration=${seconds}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-shortest", "-f", "mp4", dest,
    ]);
    return FREE;
  },

  async speech(ask, dest) {
    failOnRequest("speech", ask.text);
    // The one real line measured was 46 characters in 2.8 seconds: about sixteen characters a second.
    const seconds = Math.max(1, Math.round((ask.text.length / 16) * 10) / 10);
    // Like the real generator: an mp3 at 44.1 kHz when mp3 is asked for, else 24 kHz samples in a WAV file.
    if (ask.format === "mp3") {
      await ffmpeg(["-f", "lavfi", "-i", `sine=frequency=220:sample_rate=44100:duration=${seconds}`, "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3", `${dest}.mp3`]);
      return { ...FREE, ext: ".mp3" };
    }
    await ffmpeg(["-f", "lavfi", "-i", `sine=frequency=220:sample_rate=24000:duration=${seconds}`, "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav", `${dest}.wav`]);
    return { ...FREE, ext: ".wav" };
  },
};
