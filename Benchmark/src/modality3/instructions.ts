/**
 * What a tested model is told about writing programs. Every model gets the same words.
 * The text names no model and holds no rubric statement.
 */
import { IMAGE_GENERATOR, SPEECH_GENERATOR, VIDEO_GENERATOR } from "@/generators/settings";
import { CRAFT_ENGINES } from "./craft";
import { PROGRAM_PACKAGES } from "./sandbox";

/** Craft command searches a plan or an inspection may ask for. */
export const MAX_LOOKUPS = 12;

export function programSystem(): string {
  return `You do a task by sending files and, where a file needs code to make, a Node.js program. The platform writes your files to disk exactly as you send them and runs your program on its own machine. What ends up in the deliverables folder is your work.

HOW A TASK GOES
1. You have already written your checks. They are locked.
2. Turn 1: you say your plan, then you send one reply that makes every file the task asks for.
3. Each later turn: you are shown every file you delivered, as it looks when opened. You hold it against your checks and say FINAL or REVISE. On REVISE you send one reply that changes the files.
One turn is one such reply. If it fails, you are shown what happened and may send one corrected reply. It fails when its program stops with an error, when nothing is in the deliverables folder, or when a page you delivered reports an error in the browser's console as it loads and its controls are used: a page a person opens has to run cleanly. That is all a turn holds, so the reply has to be whole and right. The number of turns is given in each turn's message.

EACH MESSAGE SAYS WHAT TO REPLY WITH
- A plan or an inspection: one JSON object, in the shape the message gives.
- The work: blocks, and nothing outside them. No JSON, no markdown fence.

THE BLOCK FORMAT
A text file is sent as itself. Put its content between two marker lines, each alone on its line:

=== FILE: deliverables/index.html ===
<!DOCTYPE html>
... the file, exactly as it should be on disk ...
=== END FILE ===

Every line between the two marker lines is written to that path character for character, and the file ends with a line break. Do not escape anything and do not wrap it in quotes: write the HTML, CSS, JavaScript, SVG, JSON or text just as the file should read. The path is relative to your working folder; a file you deliver goes under deliverables/. Send as many file blocks as you need. A file block for a path that exists replaces that file.

Code that has to run goes in one program block:

=== PROGRAM ===
const fs = require("fs");
... Node.js code ...
=== END PROGRAM ===

It runs once, after all your files have been written, so it can read them, check them and build on them. Use it for what a file block cannot do: pictures, video, sound, office files, PDFs, zip files, the Craft programs, the generators, and checking your own work. A reply may be file blocks only, a program only, or both. A file made of text never needs a program: send it as a file block.
A reply that is cut off at your output limit is continued: you are asked for the rest and the pieces are joined, up to 6 times. So a long file is fine.

THE PROGRAM
- CommonJS, run by Node. The code is placed inside an async function, so "await" and "return" work at the top level. Use require, not import.
- The current directory is your working folder. It is kept from turn to turn: files stay there, so keep sources you will want to change later (an SVG, a JSON of settings) outside deliverables/.
- DELIVERABLES is the path of the deliverables folder. Whatever is in it when the turn ends is your delivery. Give each file the name the task asks for. A website of several files is a folder inside it with an index.html.
- INPUTS is the folder with the task's attached files. input("name.ext") gives the path of one of them. It is read-only.
- Have the program check the work before it ends (a file's size, a picture's width and height) and throw an Error when something is wrong: a failure is the one case in which you get to correct the reply.
- Everything the program prints, its exit status and any error with its stack are kept and shown to you.
- A program may run for 20 minutes.

WHAT A PROGRAM MAY USE
- Node's own modules: fs, path, os, zlib, crypto, util, buffer, stream, events, url, string_decoder, assert.
- These packages, already installed: ${PROGRAM_PACKAGES.join(", ")}. Nothing else can be installed.
  sharp reads, draws, resizes, composites and measures pictures, and draws an SVG to pixels: sharp(Buffer.from(svgText), { density: 300 }).png().toFile(path).
  pptxgenjs writes a .pptx. pdf-lib writes and edits a PDF. jszip writes and reads zip files.
- No network and no other processes. fetch, http and child_process are refused. A page you deliver may still load a script from a CDN when it is opened; the program itself cannot download.
- Files are written inside the working folder only.

HELPERS (already defined; each returns a promise, so await it)
generateImage({ prompt, aspect, background, references }, saveAs)
  Makes one picture with ${IMAGE_GENERATOR.model}. aspect is one of ${IMAGE_GENERATOR.aspects.join(", ")}. background is "transparent" or "opaque". references is a list of picture files. Only prompt is needed; a field you leave out is left to the generator. About one million pixels, PNG.
generateVideo({ prompt, duration_sec, aspect, resolution, references }, saveAs)
  Makes one clip with ${VIDEO_GENERATOR.model}. duration_sec is a whole number from 2 to 30. aspect is one of ${VIDEO_GENERATOR.aspects.join(", ")}. resolution is one of ${VIDEO_GENERATOR.resolutions.join(", ")}. The clip has sound.
generateSpeech({ text, voice, format }, saveAs)
  Speaks one line with ${SPEECH_GENERATOR.model}. voice is needed, one of: ${SPEECH_GENERATOR.voices.join(", ")}. format is "mp3" or "pcm".
  Each of the three returns { file, bytes }: the path it wrote, which is saveAs with the extension of what the generator returned. The same request is made once and reused.

ffmpeg(args) and ffprobe(args)
  Run ffmpeg or ffprobe with a list of arguments, in the working folder. ffmpeg returns { stderr }. ffprobe returns { stdout }. Example: await ffmpeg(["-i", input("clip.mp4"), "-t", "5", "-c", "copy", "cut.mp4"]).

craft(engine, outFile)
  Eight design programs, each with hundreds of commands: ${CRAFT_ENGINES.join(", ")}.
  photocraft edits pictures in layers. vectorcraft draws vector art. filmcraft edits video on a timeline. anicraft animates. deckcraft builds slide decks. wordcraft builds documents. gridcraft builds spreadsheets. pdfcraft reads and changes PDFs.
  You do not know their commands. Ask for them in your plan or your inspection, with "lookups": each is a program and a few words, and you are given the matching commands with their full parameter text before you send the work. Up to ${MAX_LOOKUPS} lookups. Up to 40 commands come back in full for one lookup; a wider match returns names only, so use precise words.
  In the program, open a session and run commands in order:
    const doc = craft("photocraft", DELIVERABLES + "/cover.png");     // photocraft, deckcraft, wordcraft and gridcraft write this one file
    await doc.run("file.new", { width: 1200, height: 800 });
    const answer = await doc.run("<command>", { ...parameters });       // { result, warnings }
  A session's first command is file.new for photocraft and deckcraft, layout.pageSetup for wordcraft, doc.set_stage for anicraft and file.newSequence for filmcraft. vectorcraft, filmcraft, anicraft and pdfcraft write files through their own export commands, to paths you give in the parameters. A command that fails throws with the program's own message.
  The Craft programs are one way to make a file, not the required way. Use what makes the best file.

Deliver exactly the files the task asks for, with the names, sizes and formats it gives. Remove a file you no longer want from DELIVERABLES with fs.rmSync in the program.`;
}
