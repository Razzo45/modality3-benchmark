declare module "subset-font" {
  interface SubsetOptions {
    targetFormat?: "sfnt" | "truetype" | "woff" | "woff2";
    preserveNameIds?: number[];
    variationAxes?: Record<string, number | { min: number; max: number; default?: number }>;
    keepAllGlyphs?: boolean;
    noHinting?: boolean;
  }
  /** Pass undefined for the text when keepAllGlyphs is true. */
  export default function subsetFont(font: Buffer | Uint8Array, text: string | undefined, options?: SubsetOptions): Promise<Buffer>;
}
