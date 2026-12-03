// The setup check: every part the app depends on is found here, and a missing part is
// named with what to do about it.
import { afterEach, describe, expect, it } from "vitest";
import { findBrowser } from "@/setup/browser";
import { setupLines, setupProblem, setupReport } from "@/setup/check";

afterEach(() => {
  delete process.env.BENCH_BROWSER;
});

describe("the setup check", () => {
  it("finds every required part on a machine where npm install has run", async () => {
    const report = await setupReport(true);
    const missing = report.items.filter((item) => !item.ok && item.level === "required");
    expect(missing).toEqual([]);
    expect(report.ok).toBe(true);
    expect(await setupProblem()).toBeNull();

    const browser = report.items.find((item) => item.id === "browser")!;
    expect(browser.arrives).toBe("npm install");
    expect(browser.detail).toMatch(/^Chrome \d+\.\d+\.\d+\.\d+, the version pinned by this app$/);
    for (const id of ["photocraft", "vectorcraft", "filmcraft", "anicraft", "deckcraft", "wordcraft", "gridcraft", "pdfcraft"]) {
      const cli = report.items.find((item) => item.id === id);
      expect(cli?.ok, id).toBe(true);
      expect(cli?.detail, id).toMatch(/-cli \d+\.\d+\.\d+/);
      expect(cli?.detail, id).not.toMatch(/Not found/);
    }
    expect(report.items.find((item) => item.id === "pdfcraft")?.detail).toMatch(/Discord:/);
    // The tests never read .env.local, so the judge's key reads as not set, and that stops nothing.
    const key = report.items.find((item) => item.id === "judge-key")!;
    expect(key).toMatchObject({ ok: false, level: "optional" });
    expect(setupLines(report)[0]).toMatch(/every required part is in place/);
  }, 60_000);

  it("uses the browser npm install downloaded, not one installed on the machine", async () => {
    const choice = await findBrowser();
    expect(choice.source).toBe("npm install");
    expect(choice.path?.replace(/\\/g, "/")).toMatch(/node_modules\/playwright-core\/\.local-browsers\//);
  });

  it("names a missing browser, says what to do, and refuses to start a run", async () => {
    process.env.BENCH_BROWSER = "C:\\nowhere\\chrome.exe";
    const report = await setupReport(true);
    expect(report.ok).toBe(false);
    const browser = report.items.find((item) => item.id === "browser")!;
    expect(browser.ok).toBe(false);
    expect(browser.fix).toMatch(/BENCH_BROWSER names C:\\nowhere\\chrome\.exe, and no file is there/);
    expect(await setupProblem()).toMatch(/no run was started\. Browser \(Chrome for Testing\): Not found\./);
    const lines = setupLines(report);
    expect(lines[0]).toMatch(/something is missing/);
    expect(lines.join("\n")).toMatch(/MISSING {2}Browser/);

    // Fixed: the next check passes again without a restart.
    delete process.env.BENCH_BROWSER;
    expect(await setupProblem()).toBeNull();
  }, 60_000);
});
