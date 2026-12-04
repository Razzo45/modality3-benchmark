/**
 * A colour profile for a program: colorProfile("cmyk") or colorProfile("srgb").
 *
 * A print file needs a profile file to name as its output intent and to convert pictures
 * with, and a program has no network to fetch one. So the platform gives one, the way it
 * gives a font: a profile attached to the task comes first, and otherwise the platform's
 * own. The platform's own is the one built into sharp (libvips), read out of sharp
 * itself, so it is the same file on every machine and nothing is added to the repository.
 *
 * The file is copied into the program's working folder, under profiles/.
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

export type ProfileSpace = "cmyk" | "srgb";

export interface ProfileAnswer {
  /** The .icc file, inside the working folder. */
  file: string;
  /** The profile's own description, as written inside it. */
  name: string;
  space: ProfileSpace;
  bytes: number;
  /** "the task's attached files" or "the platform". */
  from: string;
}

/** The colour space a profile is for ("CMYK", "RGB ") and its description, read from the file. Null when it is not a profile. */
export function profileFacts(icc: Buffer): { space: string; name: string } | null {
  if (icc.length < 132 || icc.toString("latin1", 36, 40) !== "acsp") return null;
  const space = icc.toString("latin1", 16, 20);
  let name = "";
  const tags = icc.readUInt32BE(128);
  for (let i = 0; i < tags && 132 + i * 12 + 12 <= icc.length; i += 1) {
    const at = 132 + i * 12;
    if (icc.toString("latin1", at, at + 4) !== "desc") continue;
    const from = icc.readUInt32BE(at + 4);
    const length = icc.readUInt32BE(at + 8);
    const tag = icc.subarray(from, Math.min(icc.length, from + length));
    // Version 2 writes the text as ASCII after a count; version 4 writes it as UTF-16 in a list of languages.
    if (tag.toString("latin1", 0, 4) === "desc") name = tag.subarray(12, 12 + Math.max(0, tag.readUInt32BE(8) - 1)).toString("latin1");
    else if (tag.toString("latin1", 0, 4) === "mluc" && tag.length >= 28) {
      const text = Buffer.from(tag.subarray(tag.readUInt32BE(24), tag.readUInt32BE(24) + tag.readUInt32BE(20)));
      name = text.length % 2 === 0 ? text.swap16().toString("utf16le") : "";
    }
  }
  return { space, name: name.replace(/\0/g, "").trim() };
}

const SPACE_IN_FILE: Record<ProfileSpace, string> = { cmyk: "CMYK", srgb: "RGB " };

/** The profile sharp carries for a colour space, read out of a picture sharp writes with it. */
async function builtIn(space: ProfileSpace): Promise<Buffer> {
  const dot = sharp({ create: { width: 2, height: 2, channels: 3, background: "#888888" } });
  const made = space === "cmyk" ? await dot.toColourspace("cmyk").withIccProfile("cmyk").jpeg().toBuffer() : await dot.withIccProfile("srgb").png().toBuffer();
  const icc = (await sharp(made).metadata()).icc;
  if (!icc || profileFacts(icc)?.space !== SPACE_IN_FILE[space]) throw new Error(`The platform has no ${space} colour profile: sharp did not give one.`);
  return icc;
}

export async function resolveProfile(space: unknown, ctx: { workDir: string; inputsDir: string }): Promise<ProfileAnswer> {
  const want = String(space ?? "").trim().toLowerCase();
  if (want !== "cmyk" && want !== "srgb") throw new Error('colorProfile(space): space is "cmyk" or "srgb".');
  let bytes: Buffer | null = null;
  let from = "the platform";
  // A profile attached to the task is the one the task means.
  if (ctx.inputsDir && fs.existsSync(ctx.inputsDir)) {
    for (const name of fs.readdirSync(ctx.inputsDir).sort()) {
      if (!/\.(icc|icm)$/i.test(name)) continue;
      const file = fs.readFileSync(path.join(ctx.inputsDir, name));
      if (profileFacts(file)?.space === SPACE_IN_FILE[want]) {
        bytes = file;
        from = "the task's attached files";
        break;
      }
    }
  }
  bytes ??= await builtIn(want);
  const target = path.join(ctx.workDir, "profiles", `${want}.icc`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return { file: target, name: profileFacts(bytes)?.name || want, space: want, bytes: bytes.length, from };
}
