import type { NextConfig } from "next";

const config: NextConfig = {
  // These load native binaries, WebAssembly or programs, or spawn a browser; they must not be bundled.
  serverExternalPackages: [
    "playwright-core",
    "sharp",
    "ffmpeg-static",
    "@ffprobe-installer/ffprobe",
    "pptxgenjs",
    "pdfjs-dist",
    "@napi-rs/canvas",
    "@matbee/libreoffice-converter", "subset-font", "harfbuzzjs", "fontverter",
  ],
  devIndicators: false,
};

export default config;
