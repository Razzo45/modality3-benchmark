/**
 * Small edits to a TrueType or OpenType font file, done on its tables directly.
 *
 * LibreOffice picks a font by its family name and its regular, bold, italic and bold
 * italic members. A fixed-weight file cut from a variable font keeps the variable
 * font's names, so LibreOffice does not find it under the family the document asks
 * for. renameFont writes the names and the style flags that make it one member of a
 * plain four-style family.
 */

interface Table {
  tag: string;
  data: Buffer;
}

function readTables(font: Buffer): { version: Buffer; tables: Table[] } | null {
  if (font.length < 12) return null;
  const version = font.subarray(0, 4);
  const tag = version.toString("latin1");
  if (tag === "ttcf" || tag === "wOFF" || tag === "wOF2") return null;
  const count = font.readUInt16BE(4);
  const tables: Table[] = [];
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    if (at + 16 > font.length) return null;
    const offset = font.readUInt32BE(at + 8);
    const length = font.readUInt32BE(at + 12);
    if (offset + length > font.length) return null;
    tables.push({ tag: font.toString("latin1", at, at + 4), data: Buffer.from(font.subarray(offset, offset + length)) });
  }
  return { version, tables };
}

function checksum(data: Buffer): number {
  let sum = 0;
  const whole = data.length - (data.length % 4);
  for (let i = 0; i < whole; i += 4) sum = (sum + data.readUInt32BE(i)) >>> 0;
  if (whole < data.length) {
    const tail = Buffer.alloc(4);
    data.copy(tail, 0, whole);
    sum = (sum + tail.readUInt32BE(0)) >>> 0;
  }
  return sum;
}

function writeTables(version: Buffer, tables: Table[]): Buffer {
  const sorted = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  const count = sorted.length;
  const head = sorted.find((table) => table.tag === "head");
  if (head && head.data.length >= 12) head.data.writeUInt32BE(0, 8);
  const power = 2 ** Math.floor(Math.log2(count));
  const header = Buffer.alloc(12 + count * 16);
  version.copy(header, 0);
  header.writeUInt16BE(count, 4);
  header.writeUInt16BE(power * 16, 6);
  header.writeUInt16BE(Math.log2(power), 8);
  header.writeUInt16BE(count * 16 - power * 16, 10);
  let offset = header.length;
  const bodies: Buffer[] = [];
  let headAt = -1;
  for (const [i, table] of sorted.entries()) {
    const at = 12 + i * 16;
    header.write(table.tag, at, 4, "latin1");
    header.writeUInt32BE(checksum(table.data), at + 4);
    header.writeUInt32BE(offset, at + 8);
    header.writeUInt32BE(table.data.length, at + 12);
    if (table.tag === "head") headAt = offset;
    const padded = Buffer.alloc(Math.ceil(table.data.length / 4) * 4);
    table.data.copy(padded);
    bodies.push(padded);
    offset += padded.length;
  }
  const out = Buffer.concat([header, ...bodies]);
  if (headAt >= 0) out.writeUInt32BE((0xb1b0afba - checksum(out)) >>> 0, headAt + 8);
  return out;
}

/** Each variation axis of a variable font, with its range and default. Empty for a fixed font. */
export function fontAxes(font: Buffer): { tag: string; min: number; def: number; max: number }[] {
  const read = readTables(font);
  const fvar = read?.tables.find((table) => table.tag === "fvar")?.data;
  if (!fvar || fvar.length < 16) return [];
  const axesAt = fvar.readUInt16BE(4);
  const count = fvar.readUInt16BE(8);
  const size = fvar.readUInt16BE(10);
  const out: { tag: string; min: number; def: number; max: number }[] = [];
  for (let i = 0; i < count; i++) {
    const at = axesAt + i * size;
    if (at + 16 > fvar.length) break;
    out.push({ tag: fvar.toString("latin1", at, at + 4), min: fvar.readInt32BE(at + 4) / 65536, def: fvar.readInt32BE(at + 8) / 65536, max: fvar.readInt32BE(at + 12) / 65536 });
  }
  return out;
}

const REPLACED_NAME_IDS = new Set([1, 2, 3, 4, 6, 16, 17, 21, 22, 25]);

/**
 * The font as the regular, bold, italic or bold italic member of `family`.
 * Returns the bytes unchanged for a file this cannot read (a collection, a web font).
 */
export function renameFont(font: Buffer, names: { family: string; bold: boolean; italic: boolean; weight?: { value: number; name: string } }): Buffer {
  const read = readTables(font);
  if (!read) return font;
  const old = read.tables.find((table) => table.tag === "name")?.data;
  const kept: { id: number; text: Buffer }[] = [];
  if (old && old.length >= 6) {
    const count = old.readUInt16BE(2);
    const strings = old.readUInt16BE(4);
    for (let i = 0; i < count; i++) {
      const at = 6 + i * 12;
      if (at + 12 > old.length) break;
      const platform = old.readUInt16BE(at);
      const language = old.readUInt16BE(at + 4);
      const id = old.readUInt16BE(at + 6);
      const length = old.readUInt16BE(at + 8);
      const offset = strings + old.readUInt16BE(at + 10);
      if (platform !== 3 || language !== 0x409 || REPLACED_NAME_IDS.has(id) || offset + length > old.length) continue;
      if (!kept.some((row) => row.id === id)) kept.push({ id, text: Buffer.from(old.subarray(offset, offset + length)) });
    }
  }
  // With a weight given, the file is that one weight of the family under the weight's own name ("SemiBold").
  const style = names.weight
    ? names.weight.name === "Regular"
      ? names.italic
        ? "Italic"
        : "Regular"
      : `${names.weight.name}${names.italic ? " Italic" : ""}`
    : names.bold && names.italic
      ? "Bold Italic"
      : names.bold
        ? "Bold"
        : names.italic
          ? "Italic"
          : "Regular";
  const utf16 = (text: string) => Buffer.from(text, "utf16le").swap16();
  const records = [
    ...kept,
    { id: 1, text: utf16(names.family) },
    { id: 2, text: utf16(style) },
    { id: 3, text: utf16(`${names.family} ${style}; benchmark render copy`) },
    { id: 4, text: utf16(style === "Regular" ? names.family : `${names.family} ${style}`) },
    { id: 6, text: utf16(`${names.family.replace(/[^A-Za-z0-9]/g, "")}-${style.replace(/ /g, "")}`) },
  ].sort((a, b) => a.id - b.id);
  const table = Buffer.alloc(6 + records.length * 12);
  table.writeUInt16BE(0, 0);
  table.writeUInt16BE(records.length, 2);
  table.writeUInt16BE(table.length, 4);
  let at = 0;
  for (const [i, row] of records.entries()) {
    const rec = 6 + i * 12;
    table.writeUInt16BE(3, rec);
    table.writeUInt16BE(1, rec + 2);
    table.writeUInt16BE(0x409, rec + 4);
    table.writeUInt16BE(row.id, rec + 6);
    table.writeUInt16BE(row.text.length, rec + 8);
    table.writeUInt16BE(at, rec + 10);
    at += row.text.length;
  }
  const name = Buffer.concat([table, ...records.map((row) => row.text)]);

  const tables = read.tables.filter((entry) => entry.tag !== "name");
  tables.push({ tag: "name", data: name });
  const os2 = tables.find((entry) => entry.tag === "OS/2")?.data;
  if (os2 && os2.length >= 64) {
    os2.writeUInt16BE(names.weight ? names.weight.value : names.bold ? 700 : 400, 4);
    let flags = os2.readUInt16BE(62) & ~0b1100001;
    if (names.italic) flags |= 1;
    if (names.bold) flags |= 1 << 5;
    if (!names.bold && !names.italic) flags |= 1 << 6;
    os2.writeUInt16BE(flags, 62);
  }
  const head = tables.find((entry) => entry.tag === "head")?.data;
  if (head && head.length >= 46) head.writeUInt16BE((head.readUInt16BE(44) & ~0b11) | (names.bold ? 1 : 0) | (names.italic ? 2 : 0), 44);
  return writeTables(read.version, tables);
}
