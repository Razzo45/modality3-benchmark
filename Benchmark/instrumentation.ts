/**
 * Runs once when the server starts: the setup check, printed to the terminal, so a
 * missing part is seen before anyone starts a run.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { setupLines, setupReport } = await import("@/setup/check");
  try {
    const report = await setupReport(true);
    for (const line of setupLines(report)) console.log(line);
    if (!report.ok) console.log("  Open http://127.0.0.1:3000/setup for the full list.");
  } catch (error) {
    console.log(`Setup check could not run: ${error instanceof Error ? error.message : String(error)}`);
  }
}
