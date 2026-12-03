import { describe, expect, it } from "vitest";
import { MODALITY3_LOOP, MODALITY3_SANDBOX, modality3Launch } from "@/harness/modality3";

describe("end to end, not a model run", () => {
  it("Start calls the Modality 3 sandbox with the turn cap", () => {
    const launch = modality3Launch("C:\\Benchmark\\packs\\0.1\\5ac1f874-threejs-website", "C:\\Benchmark\\runs\\example\\5ac1f874-threejs-website\\sandbox", "gemini-4-carbon", 3);
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([
      MODALITY3_LOOP,
      "C:\\Benchmark\\packs\\0.1\\5ac1f874-threejs-website",
      "C:\\Benchmark\\runs\\example\\5ac1f874-threejs-website\\sandbox",
      "gemini-4-carbon",
    ]);
    expect(launch.maxTurns).toBe(3);
    expect(launch.sandbox).toBe(MODALITY3_SANDBOX);
  });
});
