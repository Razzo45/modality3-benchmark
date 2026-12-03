/**
 * Rewrites a PDF for print with Ghostscript: colours converted to CMYK or grey, the
 * PDF/X-4 marks and output intent, and the trim and bleed boxes.
 *
 * Ghostscript is the WebAssembly build that arrives with npm install
 * (@okathira/ghostpdl-wasm), so nothing is installed on the machine. It runs here, in
 * its own process, because a conversion keeps a processor busy for as long as it takes
 * and the app must go on answering.
 *
 * Usage: node scripts/print-pdf.mjs <job.json>
 * The job: { in, out, colorSpace: "cmyk" | "gray" | null, pdfx: boolean, bleedPt: number | null,
 *            trimPt: { width, height } | null, title: string | null }
 * Prints one line of JSON: { ok: true, version } or { ok: false, error }.
 */
import fs from "node:fs";
import path from "node:path";
import loadGhostscript from "@okathira/ghostpdl-wasm";

const job = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const log = [];
const done = (result) => {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.ok ? 0 : 1);
};

/** A PostScript string: brackets and backslashes escaped, anything outside ASCII dropped. */
const ps = (text) => `(${String(text).replace(/[^\x20-\x7e]/g, "").replace(/[\\()]/g, "\\$&")})`;

try {
  const gs = await loadGhostscript({ print: (text) => log.push(text), printErr: (text) => log.push(text) });
  // This build of Ghostscript reads and writes files held in its own memory, of which it has 2 GB.
  gs.FS.mkdir('/in');
  gs.FS.mkdir('/out');
  gs.FS.writeFile('/in/' + path.basename(job.in), fs.readFileSync(job.in));

  const gray = job.colorSpace === "gray";
  const lines = ["%!"];
  if (job.title) lines.push(`[ /Title ${ps(job.title)} /DOCINFO pdfmark`);
  if (job.pdfx) {
    // PDF/X-4 needs an output intent: the printing condition the colours are prepared for.
    // The profile is the one inside Ghostscript.
    const profile = gray ? "default_gray.icc" : "default_cmyk.icc";
    lines.push(
      "[/_objdef {icc_PDFX} /type /stream /OBJ pdfmark",
      `[{icc_PDFX} << /N ${gray ? 1 : 4} >> /PUT pdfmark`,
      `[{icc_PDFX} (%rom%iccprofiles/${profile}) (r) file /PUT pdfmark`,
      "[/_objdef {OutputIntent_PDFX} /type /dict /OBJ pdfmark",
      `[{OutputIntent_PDFX} << /Type /OutputIntent /S /GTS_PDFX /OutputCondition (${gray ? "Generic grey" : "Generic CMYK"}) /OutputConditionIdentifier (Custom) /RegistryName () /Info (Ghostscript ${profile}) /DestOutputProfile {icc_PDFX} >> /PUT pdfmark`,
      "[{Catalog} << /OutputIntents [ {OutputIntent_PDFX} ] >> /PUT pdfmark",
    );
  }
  gs.FS.writeFile("/def.ps", lines.join("\n") + "\n");

  const args = [
    "-dBATCH",
    "-dNOPAUSE",
    "-dNOSAFER",
    "-sDEVICE=pdfwrite",
    // Pictures are kept at the pixels they have and stored without loss.
    "-dDownsampleColorImages=false",
    "-dDownsampleGrayImages=false",
    "-dDownsampleMonoImages=false",
    "-dAutoFilterColorImages=false",
    "-dColorImageFilter=/FlateEncode",
    "-dAutoFilterGrayImages=false",
    "-dGrayImageFilter=/FlateEncode",
    "-dEmbedAllFonts=true",
  ];
  if (job.pdfx) args.push("-dPDFX=4", "-dPDFACompatibilityPolicy=1");
  if (job.colorSpace === "cmyk") args.push("-sColorConversionStrategy=CMYK", "-sProcessColorModel=DeviceCMYK");
  if (gray) args.push("-sColorConversionStrategy=Gray", "-sProcessColorModel=DeviceGray");
  if (!job.colorSpace) args.push("-sColorConversionStrategy=LeaveColorUnchanged");
  args.push(`-sOutputFile=/out/${path.basename(job.out)}`, "/def.ps");
  if (job.pdfx || job.bleedPt !== null) {
    // The trim edge sits inside the page edge by the bleed; the bleed box is the whole page.
    // Each page is given its boxes as it begins, from that page's own size, so pages of different sizes are each right.
    const inset = Number(job.bleedPt) || 0;
    // The browser writes a page a few thousandths of an inch larger than asked. When the trim size is known, the
    // boxes are measured from the page's top-left corner, where the HTML is measured from, so the trim box has
    // exactly the size asked for and the bleed is exact around it; the sliver left over is at the right and bottom.
    const trim = job.trimPt
      ? `[ /TrimBox [ ${inset} bench_h ${inset + job.trimPt.height} sub ${inset + job.trimPt.width} bench_h ${inset} sub ] /PAGE pdfmark [ /BleedBox [ 0 bench_h ${job.trimPt.height + 2 * inset} sub ${job.trimPt.width + 2 * inset} bench_h ] /PAGE pdfmark`
      : `[ /TrimBox [ ${inset} ${inset} bench_w ${inset} sub bench_h ${inset} sub ] /PAGE pdfmark [ /BleedBox [ 0 0 bench_w bench_h ] /PAGE pdfmark`;
    args.push("-c", `<< /BeginPage { pop currentpagedevice /PageSize get aload pop /bench_h exch def /bench_w exch def ${trim} } bind >> setpagedevice`, "-f");
  }
  args.push(`/in/${path.basename(job.in)}`);

  const code = gs.callMain(args);
  const version = log.find((line) => /Ghostscript \d/.test(line))?.match(/Ghostscript [\d.]+/)?.[0] ?? null;
  const outName = '/out/' + path.basename(job.out);
  let made = false;
  try {
    made = code === 0 && gs.FS.stat(outName).size > 0;
  } catch {
    made = false;
  }
  if (made) fs.writeFileSync(job.out, gs.FS.readFile(outName));
  if (code !== 0 || !made) {
    const errors = log.filter((line) => /error|unrecoverable|failed|cannot/i.test(line)).slice(0, 4).join(" | ");
    done({ ok: false, error: errors || `Ghostscript ended with code ${code}` });
  }
  // What Ghostscript said it changed or could not do, for the build notes.
  const warnings = log.filter((line) => /warning|reverting|not permitted|could not/i.test(line)).slice(0, 6);
  done({ ok: true, version, warnings });
} catch (error) {
  done({ ok: false, error: `${error instanceof Error ? error.message.split("\n")[0] : String(error)}${log.length ? ` (${log.slice(-2).join(" | ")})` : ""}` });
}
