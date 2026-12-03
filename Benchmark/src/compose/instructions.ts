/**
 * The text that tells a model how to write a composition.
 *
 * Reworded from Autocook, src/pipeline/composition.ts (composeInstructions,
 * composeTaskInstructions, sliceTurnText, generatorFacts) at commit 9d46a1b.
 * Changed for this platform: no model is named ("You are Argon" is gone), the
 * Gemini write_svg tool is gone, and only the kinds this version of the platform
 * can build are described. Each kind's text started as Autocook's wording. It is
 * rewritten where this platform's builder differs: the generate sources (this platform's
 * fixed generators: what each one takes and what it returns), the video edit, the frame
 * of a video and the print PDF.
 *
 * The text states what each field does and what the platform does when a field is left
 * out. It gives no default the platform would choose in the model's place, and it says
 * nothing about how large, how long or how many: the task says that.
 */
import { IMAGE_GENERATOR, SPEECH_GENERATOR, VIDEO_GENERATOR } from "@/generators/settings";
import { STAND_INS } from "@/media/fonts";
import { LOSSY_QUALITY } from "@/media/imageFormat";
import { ENCODER } from "./av";
import type { CompositionDeliverable } from "./composition";
import { DECK_SVG_PPI } from "./pptx";

export type Kind = CompositionDeliverable["kind"];

function standInLine(): string {
  const by = new Map<string, string[]>();
  for (const [asked, used] of Object.entries(STAND_INS)) by.set(used, [...(by.get(used) ?? []), asked.replace(/\b[a-z]/g, (ch) => ch.toUpperCase())]);
  return `${[...by].map(([used, asked]) => `${asked.join(" and ")} in ${used}`).join(", ")}: these commercial families are drawn in an open font with the same metrics.`;
}

/** The kinds this version builds. A kind is described to the model only when the platform can build it. */
export const BUILDABLE_KINDS: readonly Kind[] = ["pptx", "html", "svg", "image", "video", "audio", "pdf"];

const ASSET_LINE = `{"id":"<asset id>","filename":"<path in the package>","source":{"kind":"place","file":"<attached filename>"}}
{"id":"<asset id>","filename":"<path in the package>","source":{"kind":"generate","media":"image"|"video"|"audio","prompt":"<prompt>"}}`;

const IMAGE_SHAPES = IMAGE_GENERATOR.aspects.map((shape) => `"${shape}"`).join("|");
const VIDEO_SHAPES = VIDEO_GENERATOR.aspects.map((shape) => `"${shape}"`).join("|");
const VIDEO_SIZES = VIDEO_GENERATOR.resolutions.map((size) => `"${size}"`).join("|");
const SPEECH_FORMATS = SPEECH_GENERATOR.formats.map((format) => `"${format}"`).join("|");
const GENERATE_IMAGE = `{"kind":"generate","prompt":"<prompt>","aspect":${IMAGE_SHAPES},"references":["<attached picture>"],"background":"transparent"|"opaque"}`;
const GENERATE_VIDEO = `{"kind":"generate","prompt":"<prompt>","duration_sec":<${VIDEO_GENERATOR.minSeconds} to ${VIDEO_GENERATOR.maxSeconds}>,"aspect":${VIDEO_SHAPES},"resolution":${VIDEO_SIZES},"references":["<attached picture>"]}`;
const GENERATE_SPEECH = `{"kind":"generate","prompt":"<the words to speak>","voice":"<voice name>","format":${SPEECH_FORMATS}}`;
const FIT = `"fit":"contain"|"cover"|"stretch"`;
const COLOR = `{"temperature_k":<kelvin>,"brightness":<number>,"contrast":<number>,"saturation":<number>,"gamma":<number>}`;

const KIND_TEXT: Partial<Record<Kind, string>> = {
  pptx: `kind "pptx" — "width_in" and "height_in" (the slide size in inches; both are needed), "font" (optional), "slides":[]. A slide has "notes" (the full speaker notes), "background":"<hex colour>" (optional), "font" (optional) and "elements":[].
Every element needs x, y, w, h: percentages of the slide; below 0 or above 100 sits past the edge.
{"type":"text","text":"<text>","x":<number>,"y":<number>,"w":<number>,"h":<number>,"size":<points>,"bold":<true|false>,"color":"<hex colour>","align":"left"|"center"|"right","font":"<family name>"}
"size", "bold", "color", "align" and "font" are each optional. A size, a weight or an alignment you leave out is not written into the file, and the program that opens the deck applies its own. A colour you leave out is written as black. A font on the slide or the deck applies where a text element does not name one; text with no font names no typeface. One text element has one size, weight, colour and font. Its text starts at the top of its box, wraps inside it and is not shrunk to fit.
{"type":"shape","x":<number>,"y":<number>,"w":<number>,"h":<number>,"fill":"<hex colour>"}
A shape is a rectangle. Elements are drawn in the order listed, later ones on top.
{"type":"image","x":<number>,"y":<number>,"w":<number>,"h":<number>,"source":{"kind":"place","file":"<attached filename>"}}
{"type":"image","x":<number>,"y":<number>,"w":<number>,"h":<number>,"source":{"kind":"svg","svg":"<svg markup>"}}
{"type":"image","x":<number>,"y":<number>,"w":<number>,"h":<number>,"source":${GENERATE_IMAGE}}
Place a file that is attached. svg is markup you write. generate is a picture the picture generator makes from your prompt (see Generated media below). A placed or generated picture fills its x, y, w, h box exactly, so a box of another shape stretches it. "width" and "height" on a place or generate source bring the picture to those exact pixels first: a picture of the same shape is scaled, and one of another shape needs ${FIT} on the source ("cover" fills the size and cuts off what does not fit, "contain" shows the whole picture and pads with "pad_color", or with transparency when none is named, "stretch" distorts). An svg source is drawn to a PNG, because a deck holds a picture as pixels: at "width" and "height" in pixels on its source when you give them, else at the size of its box at ${DECK_SVG_PPI} pixels per inch. Where the box and the SVG have different shapes, the SVG keeps its shape inside the box.
{"type":"video","x":<number>,"y":<number>,"w":<number>,"h":<number>,"source":{"kind":"place","file":"<attached filename>"}}
{"type":"video","x":<number>,"y":<number>,"w":<number>,"h":<number>,"source":${GENERATE_VIDEO}}
{"type":"audio","x":<number>,"y":<number>,"w":<number>,"h":<number>,"source":{"kind":"place","file":"<attached filename>"}}
{"type":"audio","x":<number>,"y":<number>,"w":<number>,"h":<number>,"source":${GENERATE_SPEECH}}
A video or audio element is that file inside the slide. Place uses the attached file. generate makes the clip, or speaks the words. Do not draw a picture of a player in its place.`,
  html: `kind "html" — "files" is every file of this deliverable. Each item is {"path":"<path>","content":"<the file>"}. "content" is that file's code. "entry" names the file that opens it, when you set one. To put an attached file or a generated one into the package as its own file, list it in "assets" and write {{asset:id}} in the file contents where its path should appear.
${ASSET_LINE}
A generate source in "assets" takes the same fields as on a slide (a picture: "aspect", "references", "background", "width", "height", "fit"; a clip: "duration_sec", "aspect", "resolution", "references"; speech: "voice", "format"). With no "media" it is what the asset's filename says: a video or sound extension, else a picture.
File contents are written as you wrote them, apart from those tokens. The planned id and filename stay on this deliverable. The paths in "files" are written in this reply.`,
  svg: `kind "svg" — "svg" is the full document.`,
  image: `kind "image" — "source" is place, svg, generate or frame. The file is written in the format its filename names (png, jpg, webp or gif).
{"id":"<string>","filename":"<name>.png","kind":"image","width":<pixels>,"height":<pixels>,"source":{"kind":"svg","svg":"<svg markup>"}}
{"id":"<string>","filename":"<name>.png","kind":"image","source":{"kind":"place","file":"<attached filename>"}}
{"id":"<string>","filename":"<name>.png","kind":"image","source":${GENERATE_IMAGE}}
{"id":"<string>","filename":"<name>.png","kind":"image","source":{"kind":"frame","from":"<a video file of this task, or an attached video>","at_sec":<seconds>}}
A frame source is one frame of a video, with the pixels the video holds. "from" names a kind "video" file of this task by its filename, or an attached video. "at_sec" is the time of the frame. "frame":<number> names it by count instead: 0 is the first frame, and a negative number counts back from the end (-1 is the last frame).
"width" and "height" on the deliverable are the exact pixels of the file. With neither, the file has the size its source has. An svg source is drawn at that size, keeping its shape as its own preserveAspectRatio says; with no size given it is drawn at the size its markup declares (width and height, else the viewBox, one unit to one pixel). Where the SVG paints nothing, a png or webp is transparent and a jpg is white. A placed, generated or frame picture of the same shape is scaled to that size. One of another shape needs ${FIT} beside the width and height: "cover" fills the size and cuts off what does not fit, "contain" shows the whole picture and pads with "pad_color", or with transparency when none is named (white in a jpg), "stretch" distorts. "width", "height" and "fit" may be given on the source instead.
"quality":<1 to 100> on the deliverable is the quality a jpg or webp is written at; a format of that kind cannot be written without one, and with none named it is ${LOSSY_QUALITY}.`,
  video: `kind "video" — "clips" in play order, one after another with no transition. The file is written in the container its filename names (mp4, m4v, mov, mkv or webm), as H.264 video with AAC sound (VP9 with Opus in a webm).
{"file":"<attached video>","start_sec":<seconds>,"end_sec":<seconds>,"crop":{"x":<pixels>,"y":<pixels>,"width":<pixels>,"height":<pixels>},${FIT},"pad_color":"<hex colour>","audio":"keep"|"mute","volume_db":<dB>,"color":${COLOR}}
{"prompt":"<prompt>","duration_sec":<${VIDEO_GENERATOR.minSeconds} to ${VIDEO_GENERATOR.maxSeconds}>,"aspect":${VIDEO_SHAPES},"resolution":${VIDEO_SIZES},"references":["<attached picture>"]} is a generated clip (see Generated media below). It takes "start_sec", "end_sec", "crop", "fit", "pad_color", "audio", "volume_db" and "color" too.
A clip needs only "file" or "prompt". "start_sec" and "end_sec" are times in the clip itself: the part between them plays (from the clip's start, and to its end, where one is left out). "crop" is the part of the clip's own frame that is used, in the clip's pixels, measured from its top-left corner.
The frame is "width" and "height" on the deliverable, in pixels, each an even number. They may be left out only when every clip, after its crop, has the same size; that size is then the frame. A clip of the frame's shape is scaled to it. A clip of another shape needs "fit", on the clip, or on the deliverable for every clip: "cover" fills the frame and cuts off equally at the two edges that do not fit, "contain" shows the whole clip with bars ("pad_color", black when none is named), "stretch" distorts.
"fps" on the deliverable is the frames a second of the file. It may be left out only when every clip has the same frame rate. A clip of another frame rate plays at its own speed; frames are repeated or dropped to match.
Times become whole frames of the finished video. A clip plays for (end_sec - start_sec) x fps frames, rounded to the nearest frame, and the video is as long as its clips together. Two videos given the same clips, times and fps cut on the same frames.
"color" on a clip changes that clip; on the deliverable it changes the whole video, before overlays are added. "temperature_k" is the colour temperature in kelvin (6500 leaves it unchanged, lower is warmer). "brightness" runs from -1 to 1 (0 unchanged). "contrast", "saturation" (0 to 3) and "gamma" leave the picture unchanged at 1. Each is optional.
"overlays":[{"file":"<attached picture>","x":<pixels>,"y":<pixels>,"width":<pixels>,"height":<pixels>,"start_sec":<seconds>,"end_sec":<seconds>,"fade_in_sec":<seconds>,"fade_out_sec":<seconds>,"opacity":<0 to 1>}] lays pictures over the video, in the order listed, later ones on top. "svg":"<svg markup>" may take the place of "file". "x" and "y" are needed: the picture's top-left corner, in pixels of the frame. With no "width" or "height" the picture keeps its own pixels (an SVG: the size its markup declares); with one of them it keeps its shape. "start_sec" and "end_sec" are times in the finished video (from its start, and to its end, where one is left out), and the fades happen inside that time. Transparency in the picture is kept.
Sound: the sound the clips have is kept, and a clip with no sound plays in silence. "audio":"mute" on a clip silences that clip; on the deliverable it removes the sound of every clip. "volume_db" on a clip changes its level. "music":{"file":"<attached sound file>","start_sec":<seconds>,"at_sec":<seconds>,"level_db":<dB>,"fade_in_sec":<seconds>,"fade_out_sec":<seconds>} adds an attached sound file to the sound of the clips: "start_sec" is where in the music file it begins, "at_sec" is the time in the video when it begins, and it ends when the video ends (a fade out ends there). Levels are added as they are; nothing is turned down to make room for something else.
Encoding: a video cannot be written without encoder settings. With none named they are constant quality (x264 CRF ${ENCODER.x264Crf}) for the picture and AAC at ${ENCODER.aacKbps} kbit/s, ${ENCODER.videoSampleRate / 1000} kHz, ${ENCODER.videoChannels} channels for the sound. "video_bitrate_kbps", "audio_bitrate_kbps", "sample_rate" and "channels" on the deliverable replace them. One placed clip with none of the fields above, in the container it already has, is delivered as the file it is.`,
  audio: `kind "audio" — attached files play first, in the order listed, then the speech, in the order listed. Attached music is mixed with that. The file is written in the format its filename names (wav, mp3, m4a, aac, ogg, opus or flac).
"places":["<attached filename>"]
"speech":[{"text":"<the words to speak>","voice":"<voice name>","format":${SPEECH_FORMATS}}]
"music":{"file":"<attached filename>","level_db":<dB>,"until":"speech"|"music"|"longest"}
"voice" is needed on every line of speech; "format" is optional. Where music is mixed with something spoken, "until" is needed: the file runs as long as the speech, as long as the music, or as long as the longer of the two. "speech_level_db" on the deliverable and "level_db" on the music change their levels. With neither, each plays at the level it has, and the two are added.
Pieces that are joined are brought to one sample rate and channel count: those of the first piece, or "sample_rate" and "channels" on the deliverable when you give them. "audio_bitrate_kbps" on the deliverable is the bitrate of an mp3, m4a, aac, ogg or opus file. A format of that kind cannot be written without a setting; with none named it is LAME quality 2 for mp3, ${ENCODER.aacKbps} kbit/s for m4a and aac, Vorbis quality 5 for ogg, 128 kbit/s for opus.`,
  pdf: `kind "pdf" — "html" is a complete HTML document. A Chromium browser prints it to a PDF: text stays text, with its fonts embedded, and vector drawing stays vector. Backgrounds are printed. The browser adds no margin of its own; a margin is what your CSS sets.
{"id":"<string>","filename":"<name>.pdf","kind":"pdf","width_in":<inches>,"height_in":<inches>,"html":"<the document>","assets":[<as in kind "html">],"print":{"bleed_in":<inches>,"color_space":"cmyk"|"gray","standard":"PDF/X-4","title":"<document title>"}}
The page size is needed: "width_in" and "height_in" on the deliverable, or, without them, an @page rule with a size in your CSS. The document runs to as many pages as its content takes.
"assets" are files put beside the document, as in kind "html": write {{asset:id}} where the file's path belongs (an img src, a CSS url()). A picture goes into the PDF with the pixels it has, stored without loss. {{inline:name}} works too.
Fonts: a family your CSS names is fetched by name from the Google Fonts collection and embedded. ${standInLine()} Another family is not available, and that text is set in the next family your CSS lists. Public web addresses load.
"print" is optional, and so is each field in it.
"bleed_in" adds that much paper on every side. The page becomes width_in + 2 x bleed_in wide and height_in + 2 x bleed_in tall, and your HTML is laid out on that larger page: the trim edge is bleed_in inside each edge of your layout. The PDF's TrimBox is the width_in by height_in area and its BleedBox includes the bleed. It needs "width_in" and "height_in".
"color_space":"cmyk" converts every colour in the file (text, drawing and pictures) to CMYK; "gray" converts them to grey. Colours in HTML and CSS are RGB. The conversion uses Ghostscript's own RGB and CMYK profiles, and by them RGB black (#000000) becomes a black made of all four inks (about C72 M68 Y67 K88), not black ink alone.
"standard":"PDF/X-4" writes the file as PDF/X-4, with an output intent that is Ghostscript's own CMYK profile (its grey profile with "gray"). It needs "color_space".
"title" is the document title in the PDF; without it the title is the HTML's <title>.
With no "print" the PDF is the one the browser writes: RGB, with no trim or bleed box.`,
};

/** What the generators make. The same for every tested model. */
function generatorFacts(): string {
  return `- Generated media. A generate source, a generated clip of a video and a line of "speech" are made by fixed generators, the same for every model that takes this test: pictures by ${IMAGE_GENERATOR.name}, video clips by ${VIDEO_GENERATOR.name}, speech by ${SPEECH_GENERATOR.name}. There is no music or sound-effect generator. A prompt is sent to the generator as you wrote it. A field you leave out is not sent, and the generator decides it; what each one was seen to decide is stated below. An item is made once: while its prompt and its fields stay the same in later turns it is the same file. Changing its prompt or a field makes a new item.
- Generated pictures: "aspect" is one of ${IMAGE_GENERATOR.aspects.join(", ")}. The generator chooses the pixel size, about one million pixels (1024 by 1024 at 1:1, 1365 by 768 at 16:9), as a PNG. With no "aspect" the generator chooses the shape. "background":"transparent" asks for nothing behind the subject. "references" are attached pictures.
- Generated video clips: "duration_sec" is a whole number of seconds from ${VIDEO_GENERATOR.minSeconds} to ${VIDEO_GENERATOR.maxSeconds}, "aspect" is one of ${VIDEO_GENERATOR.aspects.join(", ")}, "resolution" is one of ${VIDEO_GENERATOR.resolutions.join(", ")} (the length of the frame's shorter side: 1080p at 9:16 is 1080 by 1920 pixels). A clip is an mp4 at ${VIDEO_GENERATOR.fps} frames a second, and it always has a sound track that the generator makes to fit the prompt. A request that named none of the three came back 5 seconds long, 16:9, at 1080p. "references" are attached pictures; an attached video cannot be a reference.
- Generated speech: "voice" is needed, one of ${SPEECH_GENERATOR.voices.join(", ")}. The text is spoken as written; there is no separate style setting. "format":"mp3" is an MP3 at 44.1 kHz, one channel, 128 kbit/s. "format":"pcm", and a line that names no format, is uncompressed sound at 24 kHz, one channel, 16 bits.`;
}

/** What the platform does with the files, stated as facts. The same for every tested model. */
export function platformFacts(): string {
  return `Platform facts:
${generatorFacts()}
- An HTML deliverable is opened from disk in a Chromium browser, once 1440 pixels wide and once 390 pixels wide. Public web addresses load. Nothing else on the machine does.
- SVG and HTML files you deliver are drawn by the viewer, with whatever fonts the viewer has.
- Where the platform draws SVG markup to pixels (kind "image", an svg picture on a slide, an svg overlay on a video), it does so in a Chromium browser. Nothing is loaded from the web or from the machine while it draws: a picture the markup uses must be inside it ({{inline:…}} or a data: URI). Fonts: any family the markup names is fetched by name from the Google Fonts collection before drawing. ${standInLine()} Any other family is not available: that text is drawn in the next family the markup lists, and the substitution is recorded with the file. A generic name (sans-serif, serif) is drawn in a default the platform does not control.
- Decks: fonts are not embedded; a viewer without the named family installed substitutes another. A slide video or audio element embeds that file. mp4, mov, m4v, mpg, mp3, wav, and m4a are placed as they are. Another container is rewritten so PowerPoint can play it, and the rewrite is recorded with the file.
- A video or sound file you deliver is shown back to you as its measured facts (length, size, frame rate, sound levels) and, for a video, as frames with their times. Its sound is not played back to you.`;
}

export function composeInstructions(planned: unknown[], attachedNames: string[], otherPlannedFilenames: string[] = [], shared?: string): string {
  const plan = planned.length ? JSON.stringify(planned) : "(none — the task message names the files)";
  const attached = attachedNames.length ? attachedNames.join(", ") : "(none)";
  const others = otherPlannedFilenames.map((name) => name.trim()).filter(Boolean);
  const onlyThis = planned.length === 1 ? `\nThis turn is only the planned file above. Reply with one deliverable for that file. Do not add another deliverable.\n` : "";
  const otherBlock = others.length ? `\nOther files named in this task. Do not rewrite those files in this reply.\n${others.join("\n")}\n` : "";
  const sharedBlock = shared?.trim() ? `\nDecisions shared by every file of this task (from your plan):\n${shared.trim()}\n` : "";
  return `The task message and the attached files are the whole job.
Reply with one JSON object and nothing else. This reply is the deliverable. Write the copy, the layout, the HTML, the SVG, and the prompts here.
${onlyThis}
${formatReference()}

Produce the planned files under the planned filenames. One object per file.

Planned files:
${plan}
${sharedBlock}${otherBlock}
Attached filenames you can place:
${attached}`;
}

/** The composition format on its own: the entry shape, each kind, inline files, platform facts. */
export function formatReference(): string {
  const kinds = BUILDABLE_KINDS.map((kind) => `"${kind}"`).join("|");
  const sections = BUILDABLE_KINDS.map((kind) => KIND_TEXT[kind]).filter(Boolean).join("\n\n");
  return `{"deliverables":[{"id":"<string>","filename":"<string>","kind":${kinds}}]}

<…> marks a value you choose. Each kind's text says which fields are needed. The platform fills in no other field: what you leave out is not done, or is left to the program or the generator the text names.

${sections}

Attached files inside your markup — write {{inline:exact-name.svg}} where the file should go, in any HTML or SVG you write. The platform pastes the file there, unchanged. An SVG is pasted as its markup, so your CSS can still size and recolour it. Its ids are prefixed, so the same token may be used several times and two marks never collide. A png or jpg becomes a data: URI for src or url(), and so does an SVG when the token sits inside src="…" or url(…). Do not retype the contents of an attached file. Name it.

${platformFacts()}`;
}

/**
 * The instruction shared by every file call of one task. It lists the whole plan and
 * is the same for every file, so a provider's prompt cache can reuse it with the task files.
 */
export function composeTaskInstructions(planned: unknown[], attachedNames: string[], shared?: string): string {
  // Each file's own brief goes in its turn, not here, so this text is the same for every call.
  const list = planned.map((item) => {
    if (!item || typeof item !== "object") return item;
    const { brief: _brief, ...rest } = item as Record<string, unknown>;
    return rest;
  });
  return `${composeInstructions(list, attachedNames, [], shared)}
Each turn names the planned file or files to write in that reply. Write only those.`;
}

/** The short turn after the shared instruction and files: which planned file to write now. */
export function sliceTurnText(slice: unknown[], otherPlannedFilenames: string[] = []): string {
  const others = otherPlannedFilenames.map((name) => name.trim()).filter(Boolean);
  const otherBlock = others.length ? `\nOther files named in this task. Do not rewrite those files in this reply.\n${others.join("\n")}\n` : "";
  const one = slice.length === 1;
  return `Write ${one ? "this planned file" : "these planned files"} now. Reply with one JSON object holding ${one ? "one deliverable for it" : "one deliverable per file listed"}. Do not add another deliverable.
${JSON.stringify(slice)}
${otherBlock}`;
}
