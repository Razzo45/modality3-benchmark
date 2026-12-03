/**
 * What a PDF says about how it is to be printed: the page boxes, the PDF/X version and
 * output intent, the colour spaces its pictures and its drawing use, and its fonts.
 *
 * A page picture shows none of this, and a rubric for print work asks about all of it
 * (trim size, bleed, CMYK, PDF/X, live type). The file is read with pdf-lib; nothing is
 * drawn. Written for this platform.
 */
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, PDFHexString, type PDFObject } from "pdf-lib";

export interface PdfBox {
  widthPt: number;
  heightPt: number;
  /** Left, bottom, right, top, in points from the page's origin. */
  rect: [number, number, number, number];
}

export interface PdfPageBoxes {
  index: number;
  media: PdfBox | null;
  crop: PdfBox | null;
  bleed: PdfBox | null;
  trim: PdfBox | null;
  art: PdfBox | null;
}

export interface PdfPicture {
  width: number;
  height: number;
  colorSpace: string;
  bits: number | null;
  filter: string;
}

export interface PdfFont {
  name: string;
  type: string;
  embedded: boolean;
}

export interface PdfInspection {
  version: string | null;
  pdfx: string | null;
  outputIntents: { subtype: string; condition: string; identifier: string; info: string; profileComponents: number | null }[];
  pages: PdfPageBoxes[];
  pageCount: number;
  pictures: PdfPicture[];
  fonts: PdfFont[];
  /** How many times the page content sets a colour in each device colour space, and through named colour spaces. */
  operators: { rgb: number; cmyk: number; gray: number; named: number };
  /** The colour spaces the pages' resources name, for the "named" operators. */
  namedSpaces: string[];
  /** True when any page draws with transparency (a soft mask or an opacity below 1). */
  transparency: boolean;
}

/** Pages and pictures listed in the facts; a longer file says how many more it has. */
export const MAX_INSPECTED_PAGES = 40;
const MAX_CONTENT_BYTES = 64_000_000;

function numbers(array: PDFObject | undefined): number[] | null {
  if (!(array instanceof PDFArray)) return null;
  const out: number[] = [];
  for (let i = 0; i < array.size(); i += 1) {
    const item = array.lookup(i);
    if (!(item instanceof PDFNumber)) return null;
    out.push(item.asNumber());
  }
  return out;
}

function box(dict: PDFDict, key: string): PdfBox | null {
  // Page boxes are inherited from the page tree.
  let node: PDFDict | undefined = dict;
  for (let depth = 0; node && depth < 20; depth += 1) {
    const values = numbers(node.lookup(PDFName.of(key)));
    if (values && values.length === 4) {
      const [a, b, c, d] = values as [number, number, number, number];
      const rect: [number, number, number, number] = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
      return { widthPt: round(rect[2] - rect[0]), heightPt: round(rect[3] - rect[1]), rect: rect.map(round) as [number, number, number, number] };
    }
    if (key !== "MediaBox" && key !== "CropBox") return null;
    const parent: PDFObject | undefined = node.lookup(PDFName.of("Parent"));
    node = parent instanceof PDFDict ? parent : undefined;
  }
  return null;
}

const round = (value: number) => Math.round(value * 100) / 100;
/** A distance between two boxes, in inches to a thousandth: a bleed of an eighth of an inch reads 0.125. */
const gap = (pt: number) => Math.round((pt / 72) * 1000) / 1000;

function text(value: PDFObject | undefined): string {
  if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText().trim();
  if (value instanceof PDFName) return value.decodeText();
  return "";
}

/** A colour space as words: its name, and for an ICC profile the number of colour channels. */
function spaceName(doc: PDFDocument, value: PDFObject | undefined, depth = 0): string {
  const resolved = value instanceof PDFRef ? doc.context.lookup(value) : value;
  if (resolved instanceof PDFName) return resolved.decodeText();
  if (resolved instanceof PDFArray && resolved.size() > 0 && depth < 4) {
    const head = resolved.lookup(0);
    const name = head instanceof PDFName ? head.decodeText() : "";
    if (name === "ICCBased") {
      const profile = resolved.lookup(1);
      const n = profile instanceof PDFStream ? profile.dict.lookup(PDFName.of("N")) : undefined;
      const channels = n instanceof PDFNumber ? n.asNumber() : null;
      return `ICCBased (${channels === 4 ? "CMYK profile" : channels === 3 ? "RGB profile" : channels === 1 ? "grey profile" : "profile"})`;
    }
    if (name === "Indexed") return `Indexed over ${spaceName(doc, resolved.get(1), depth + 1)}`;
    if (name === "Separation") return `Separation ${text(resolved.lookup(1)) || "(unnamed)"}`;
    if (name === "DeviceN") return "DeviceN";
    return name || "unknown";
  }
  return "unknown";
}

function filterName(value: PDFObject | undefined): string {
  if (value instanceof PDFName) return value.decodeText();
  if (value instanceof PDFArray) return value.asArray().map((item) => (item instanceof PDFName ? item.decodeText() : "")).filter(Boolean).join("+") || "none";
  return "none";
}

/** Count the colour-setting operators in a page's content. Strings and inline pictures are stepped over. */
export function colourOperators(content: string): { rgb: number; cmyk: number; gray: number; named: number } {
  const out = { rgb: 0, cmyk: 0, gray: 0, named: 0 };
  // Strings first, so an operator letter inside text is not counted.
  const bare = content.replace(/\((?:\\.|[^\\()])*\)/g, "()").replace(/\bBI\b[\s\S]*?\bEI\b/g, " ");
  for (const match of bare.matchAll(/(?:^|[\s\]])(rg|RG|k|K|g|G|scn|SCN|sc|SC)(?=[\s\[<(/]|$)/g)) {
    const op = match[1]!;
    if (op === "rg" || op === "RG") out.rgb += 1;
    else if (op === "k" || op === "K") out.cmyk += 1;
    else if (op === "g" || op === "G") out.gray += 1;
    else out.named += 1;
  }
  return out;
}

function streamText(stream: PDFObject | undefined): string {
  try {
    if (stream instanceof PDFRawStream) return Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1");
  } catch {
    /* A stream that cannot be decoded is left out. */
  }
  return "";
}

export async function inspectPdf(bytes: Uint8Array): Promise<PdfInspection> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  const header = Buffer.from(bytes.subarray(0, 16)).toString("latin1").match(/%PDF-(\d+\.\d+)/)?.[1] ?? null;
  const catalogVersion = text(doc.catalog.lookup(PDFName.of("Version")));
  const version = catalogVersion && (!header || Number(catalogVersion) > Number(header)) ? catalogVersion : header;

  // PDF/X version: in the XMP metadata (PDF/X-4 and later) or the document information (PDF/X-1a, X-3).
  let pdfx: string | null = null;
  const metadata = doc.catalog.lookup(PDFName.of("Metadata"));
  const xmp = streamText(metadata);
  pdfx = xmp.match(/GTS_PDFXVersion\s*(?:>|=\s*["'])\s*([^<"']+)/)?.[1]?.trim() ?? null;
  if (!pdfx) {
    const info = doc.context.trailerInfo.Info ? doc.context.lookup(doc.context.trailerInfo.Info) : undefined;
    if (info instanceof PDFDict) pdfx = text(info.lookup(PDFName.of("GTS_PDFXVersion"))) || null;
  }

  const outputIntents: PdfInspection["outputIntents"] = [];
  const intents = doc.catalog.lookup(PDFName.of("OutputIntents"));
  if (intents instanceof PDFArray) {
    for (let i = 0; i < intents.size(); i += 1) {
      const intent = intents.lookup(i);
      if (!(intent instanceof PDFDict)) continue;
      const profile = intent.lookup(PDFName.of("DestOutputProfile"));
      const n = profile instanceof PDFStream ? profile.dict.lookup(PDFName.of("N")) : undefined;
      outputIntents.push({
        subtype: text(intent.lookup(PDFName.of("S"))),
        condition: text(intent.lookup(PDFName.of("OutputCondition"))),
        identifier: text(intent.lookup(PDFName.of("OutputConditionIdentifier"))),
        info: text(intent.lookup(PDFName.of("Info"))),
        profileComponents: n instanceof PDFNumber ? n.asNumber() : null,
      });
    }
  }

  const all = doc.getPages();
  const pages: PdfPageBoxes[] = [];
  const operators = { rgb: 0, cmyk: 0, gray: 0, named: 0 };
  const namedSpaces = new Set<string>();
  let transparency = false;
  let read = 0;
  const seenForms = new Set<PDFObject>();

  const scanResources = (resources: PDFObject | undefined, depth: number): void => {
    if (!(resources instanceof PDFDict) || depth > 6) return;
    const spaces = resources.lookup(PDFName.of("ColorSpace"));
    if (spaces instanceof PDFDict) for (const [, value] of spaces.entries()) namedSpaces.add(spaceName(doc, value));
    const states = resources.lookup(PDFName.of("ExtGState"));
    if (states instanceof PDFDict) {
      for (const [, value] of states.entries()) {
        const state = value instanceof PDFRef ? doc.context.lookup(value) : value;
        if (!(state instanceof PDFDict)) continue;
        const mask = state.lookup(PDFName.of("SMask"));
        if (mask instanceof PDFDict) transparency = true;
        for (const key of ["ca", "CA"]) {
          const alpha = state.lookup(PDFName.of(key));
          if (alpha instanceof PDFNumber && alpha.asNumber() < 1) transparency = true;
        }
      }
    }
    // Drawing inside a form (a group Chromium or an editor wrapped up) counts as the page's drawing.
    const objects = resources.lookup(PDFName.of("XObject"));
    if (objects instanceof PDFDict) {
      for (const [, value] of objects.entries()) {
        const object = value instanceof PDFRef ? doc.context.lookup(value) : value;
        if (!(object instanceof PDFStream) || seenForms.has(object)) continue;
        if (text(object.dict.lookup(PDFName.of("Subtype"))) !== "Form") continue;
        seenForms.add(object);
        if (read < MAX_CONTENT_BYTES) {
          const content = streamText(object);
          read += content.length;
          const counted = colourOperators(content);
          for (const key of ["rgb", "cmyk", "gray", "named"] as const) operators[key] += counted[key];
        }
        scanResources(object.dict.lookup(PDFName.of("Resources")), depth + 1);
      }
    }
  };

  for (const [index, page] of all.entries()) {
    if (index < MAX_INSPECTED_PAGES) {
      pages.push({ index: index + 1, media: box(page.node, "MediaBox"), crop: box(page.node, "CropBox"), bleed: box(page.node, "BleedBox"), trim: box(page.node, "TrimBox"), art: box(page.node, "ArtBox") });
    }
    const contents = page.node.lookup(PDFName.of("Contents"));
    const streams = contents instanceof PDFArray ? contents.asArray().map((item) => (item instanceof PDFRef ? doc.context.lookup(item) : item)) : [contents];
    for (const stream of streams) {
      if (read >= MAX_CONTENT_BYTES) break;
      const content = streamText(stream);
      read += content.length;
      const counted = colourOperators(content);
      for (const key of ["rgb", "cmyk", "gray", "named"] as const) operators[key] += counted[key];
    }
    scanResources(page.node.Resources(), 0);
  }

  const pictures: PdfPicture[] = [];
  const fonts = new Map<string, PdfFont>();
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    const dict = object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : null;
    if (!dict) continue;
    const subtype = text(dict.lookup(PDFName.of("Subtype")));
    const type = text(dict.lookup(PDFName.of("Type")));
    if (object instanceof PDFStream && subtype === "Image") {
      const width = dict.lookup(PDFName.of("Width"));
      const height = dict.lookup(PDFName.of("Height"));
      const bits = dict.lookup(PDFName.of("BitsPerComponent"));
      const mask = dict.lookup(PDFName.of("ImageMask"));
      if (dict.has(PDFName.of("SMask"))) transparency = true;
      pictures.push({
        width: width instanceof PDFNumber ? width.asNumber() : 0,
        height: height instanceof PDFNumber ? height.asNumber() : 0,
        colorSpace: mask ? "stencil mask" : spaceName(doc, dict.get(PDFName.of("ColorSpace"))),
        bits: bits instanceof PDFNumber ? bits.asNumber() : null,
        filter: filterName(dict.lookup(PDFName.of("Filter"))),
      });
    } else if (type === "Font" && subtype !== "CIDFontType0" && subtype !== "CIDFontType2") {
      const name = text(dict.lookup(PDFName.of("BaseFont"))) || (subtype === "Type3" ? "(Type 3 font)" : "(unnamed)");
      let descriptor = dict.lookup(PDFName.of("FontDescriptor"));
      if (!(descriptor instanceof PDFDict)) {
        const descendants = dict.lookup(PDFName.of("DescendantFonts"));
        const first = descendants instanceof PDFArray ? descendants.lookup(0) : undefined;
        if (first instanceof PDFDict) descriptor = first.lookup(PDFName.of("FontDescriptor"));
      }
      const embedded = subtype === "Type3" || (descriptor instanceof PDFDict && ["FontFile", "FontFile2", "FontFile3"].some((key) => descriptor.has(PDFName.of(key))));
      fonts.set(`${name}|${subtype}`, { name: name.replace(/^[A-Z]{6}\+/, ""), type: subtype || "font", embedded });
    }
  }

  return { version, pdfx, outputIntents, pages, pageCount: all.length, pictures, fonts: [...fonts.values()], operators, namedSpaces: [...namedSpaces], transparency };
}

const inches = (pt: number) => (pt / 72).toFixed(2);
const sized = (b: PdfBox) => `${b.widthPt} x ${b.heightPt} pt (${inches(b.widthPt)} x ${inches(b.heightPt)} in)`;

/** The inspection as lines for the facts block of a PDF. */
export function pdfPrintFacts(found: PdfInspection): string[] {
  const lines: string[] = [];
  lines.push(`PDF/X: ${found.pdfx ?? "the file does not declare a PDF/X version"}`);
  if (found.outputIntents.length) {
    for (const intent of found.outputIntents) {
      const channels = intent.profileComponents === 4 ? "a CMYK profile" : intent.profileComponents === 3 ? "an RGB profile" : intent.profileComponents === 1 ? "a grey profile" : "no embedded profile";
      lines.push(`Output intent: ${intent.subtype || "(no type)"}, condition "${intent.condition || intent.identifier || "(none named)"}"${intent.info ? `, ${intent.info}` : ""}, with ${channels}`);
    }
  } else lines.push("Output intent: none");

  lines.push("Page boxes:");
  for (const page of found.pages) {
    const parts = [`MediaBox ${page.media ? sized(page.media) : "missing"}`];
    if (page.trim) {
      parts.push(`TrimBox ${sized(page.trim)}`);
      if (page.media) {
        const m = page.media.rect;
        const t = page.trim.rect;
        const gaps = [t[0] - m[0], t[1] - m[1], m[2] - t[2], m[3] - t[3]].map(gap);
        parts.push(gaps.every((value) => value === gaps[0]) ? `trim edge ${gaps[0]} in inside the page edge on every side` : `trim edge inside the page edge by ${gaps[0]} in left, ${gaps[1]} in bottom, ${gaps[2]} in right, ${gaps[3]} in top`);
      }
    } else parts.push("no TrimBox");
    if (page.bleed) {
      parts.push(`BleedBox ${sized(page.bleed)}`);
      if (page.trim) {
        const b = page.bleed.rect;
        const t = page.trim.rect;
        const gaps = [t[0] - b[0], t[1] - b[1], b[2] - t[2], b[3] - t[3]].map(gap);
        parts.push(gaps.every((value) => value === gaps[0]) ? `bleed of ${gaps[0]} in beyond the trim edge on every side` : `bleed beyond the trim edge of ${gaps[0]} in left, ${gaps[1]} in bottom, ${gaps[2]} in right, ${gaps[3]} in top`);
      }
    } else parts.push("no BleedBox");
    if (page.crop && page.media && (page.crop.widthPt !== page.media.widthPt || page.crop.heightPt !== page.media.heightPt)) parts.push(`CropBox ${sized(page.crop)}`);
    lines.push(`  Page ${page.index}: ${parts.join("; ")}`);
  }
  if (found.pageCount > found.pages.length) lines.push(`  (${found.pageCount - found.pages.length} more pages not listed)`);

  const total = found.operators.rgb + found.operators.cmyk + found.operators.gray + found.operators.named;
  if (total) {
    const parts = [
      found.operators.cmyk ? `${found.operators.cmyk} in DeviceCMYK` : "",
      found.operators.rgb ? `${found.operators.rgb} in DeviceRGB` : "",
      found.operators.gray ? `${found.operators.gray} in DeviceGray` : "",
      found.operators.named ? `${found.operators.named} through a named colour space${found.namedSpaces.length ? ` (${found.namedSpaces.join(", ")})` : ""}` : "",
    ].filter(Boolean);
    lines.push(`Colour of text and vector drawing: the page content sets a colour ${total} times: ${parts.join(", ")}`);
  } else lines.push("Colour of text and vector drawing: the page content sets no colour");

  if (found.pictures.length) {
    const groups = new Map<string, number>();
    for (const picture of found.pictures) {
      const key = `${picture.width} x ${picture.height} px, ${picture.colorSpace}${picture.bits ? `, ${picture.bits} bits a channel` : ""}, stored ${picture.filter === "none" ? "uncompressed" : picture.filter === "DCTDecode" ? "as JPEG (DCTDecode)" : picture.filter === "FlateDecode" ? "without loss (FlateDecode)" : `with ${picture.filter}`}`;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    lines.push(`Pictures inside the file (${found.pictures.length}):`);
    for (const [key, count] of [...groups].slice(0, MAX_INSPECTED_PAGES)) lines.push(`  ${count > 1 ? `${count} of ` : ""}${key}`);
    if (groups.size > MAX_INSPECTED_PAGES) lines.push(`  (${groups.size - MAX_INSPECTED_PAGES} more kinds not listed)`);
  } else lines.push("Pictures inside the file: none");

  if (found.fonts.length) {
    lines.push(`Fonts (${found.fonts.length}): ${found.fonts.map((font) => `${font.name} (${font.type}, ${font.embedded ? "embedded" : "not embedded"})`).join("; ")}`);
    lines.push("Text set in a font is live type, not outlines.");
  } else lines.push("Fonts: none. Any lettering on the pages is drawn as shapes or is part of a picture.");
  lines.push(`Transparency: ${found.transparency ? "used (a soft mask or an opacity below 1)" : "none found"}`);
  return lines;
}
