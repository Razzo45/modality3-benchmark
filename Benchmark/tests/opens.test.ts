// Does a delivered file open as what its name says it is? A fact about the file, not a view on it.
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";
import PptxGenJS from "pptxgenjs";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { bytesAre, canProbe, opensAs } from "@/modality3/opens";

const dir = path.join(process.cwd(), ".test-tmp", "opens");
const put = (name: string, bytes: Uint8Array | string) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
};
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(64)]);
let png: Buffer;
let jpg: Buffer;

beforeAll(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  png = await sharp({ create: { width: 8, height: 8, channels: 4, background: "#00604D" } }).png().toBuffer();
  jpg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#00604D" } }).jpeg().toBuffer();
});

describe("a delivered file opens as what its name says", () => {
  it("reads what a file is from its first bytes", () => {
    expect([png, jpg, MP4, Buffer.from("%PDF-1.7"), Buffer.from("PK\u0003\u0004"), Buffer.from("<!DOCTYPE html><html>"), Buffer.from("hello")].map(bytesAre)).toEqual([
      "a PNG picture", "a JPEG picture", "an MP4 video", "a PDF", "a zip archive (which is also what an office file is)", "an HTML page", null,
    ]);
  });

  it("passes a real picture and names what is wrong with one that is not", async () => {
    expect(await opensAs(put("ok.png", png), "ok.png")).toBeNull();
    expect(await opensAs(put("ok.jpg", jpg), "ok.jpg")).toBeNull();
    // An MP4 delivered under a .png name.
    expect(await opensAs(put("clip.png", MP4), "clip.png")).toMatch(/clip\.png is named as a PNG picture, but its bytes are an MP4 video/);
    // A JPEG under a .png name is a picture, but not the one the name says.
    expect(await opensAs(put("photo.png", jpg), "photo.png")).toMatch(/named as a PNG picture, but its bytes are a JPEG picture/);
    expect(await opensAs(put("cut.png", png.subarray(0, 30)), "cut.png")).toMatch(/cannot be read as a picture/);
    expect(await opensAs(put("empty.png", ""), "empty.png")).toMatch(/is empty/);
  });

  it("checks a PDF, an office file and an archive by opening them", async () => {
    const pdf = await (await PDFDocument.create().then((doc) => (doc.addPage([200, 200]), doc))).save();
    expect(await opensAs(put("ok.pdf", pdf), "ok.pdf")).toBeNull();
    expect(await opensAs(put("cut.pdf", pdf.subarray(0, 60)), "cut.pdf")).toMatch(/cut short/);
    expect(await opensAs(put("page.pdf", "<html></html>"), "page.pdf")).toMatch(/named as a PDF, but its bytes are an HTML page/);
    const deck = new PptxGenJS();
    deck.addSlide().addText("hello", { x: 1, y: 1 });
    const pptx = (await deck.write({ outputType: "nodebuffer" })) as Buffer;
    expect(await opensAs(put("ok.pptx", pptx), "ok.pptx")).toBeNull();
    const zip = await new JSZip().file("a.txt", "x").generateAsync({ type: "nodebuffer" });
    expect(await opensAs(put("ok.zip", zip), "ok.zip")).toBeNull();
    // A zip is not a deck, and a deck's bytes are not a document.
    expect(await opensAs(put("fake.pptx", zip), "fake.pptx")).toMatch(/not a \.pptx file: it has no ppt\/presentation\.xml/);
    expect(await opensAs(put("deck.docx", pptx), "deck.docx")).toMatch(/not a \.docx file/);
    expect(await opensAs(put("text.pptx", "slides"), "text.pptx")).toMatch(/named as a \.pptx office file/);
  });

  it("checks a video and a sound file by reading their streams, where ffprobe runs", async () => {
    // One second of silence as a WAV file, written by hand.
    const samples = Buffer.alloc(8000 * 2);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + samples.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(8000, 24);
    header.writeUInt32LE(16000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(samples.length, 40);
    const wav = Buffer.concat([header, samples]);
    if (!(await canProbe())) {
      // On a machine where ffprobe does not start, the check is not made and the file is not blamed.
      expect(await opensAs(put("sound.mp4", wav), "sound.mp4")).toBeNull();
      return;
    }
    expect(await opensAs(put("ok.wav", wav), "ok.wav")).toBeNull();
    // Sound under a video's name, a picture under a video's name, and a video file that holds nothing.
    expect(await opensAs(put("sound.mp4", wav), "sound.mp4")).toMatch(/named as a \.mp4 video, but its bytes are a WAV sound file/);
    expect(await opensAs(put("still.mp4", png), "still.mp4")).toMatch(/named as a \.mp4 video, but its bytes are a PNG picture/);
    expect(await opensAs(put("hollow.mp4", MP4), "hollow.mp4")).toMatch(/named as a \.mp4 video/);
    expect(await opensAs(put("words.mp3", "not sound at all"), "words.mp3")).toMatch(/named as a \.mp3 sound file/);
  });

  it("leaves alone a kind of file it has no way to open", async () => {
    expect(await opensAs(put("notes.txt", "anything"), "notes.txt")).toBeNull();
    expect(await opensAs(put("style.css", "body{}"), "style.css")).toBeNull();
    expect(await opensAs(put("data.json", "{not json"), "data.json")).toMatch(/not valid JSON/);
  });
});
