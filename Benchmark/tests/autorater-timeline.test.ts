// Rules brought over from gdp after commit 7722d45, checked through the mock-free parts of the autorater.
import { describe, expect, it } from "vitest";
import { gradeThinkingFor, uncitedTimelineYes } from "@/judge/autorater";
import type { PreparedFile } from "@/views/prepare";

const file = (name: string): PreparedFile => ({ id: "f1", name, parts: ["FILE FACTS"], delivery: "native", sha256: "x", bytes: 1 });
const video = { outputs: [file("cut.mp4")], inputs: [] };
const page = { outputs: [file("index.html")], inputs: [] };

describe("grading video and sound", () => {
  it("thinks harder about a video or a sound file than about a page or a picture", () => {
    expect(gradeThinkingFor(video)).toBe("MEDIUM");
    expect(gradeThinkingFor({ outputs: [file("logo.png")], inputs: [file("brief.wav")] })).toBe("MEDIUM");
    expect(gradeThinkingFor(page)).toBe("LOW");
  });

  it("does not take a Yes to a whole-video claim that names no moment", () => {
    const claim = "The video contains no watermark at all times.";
    expect(uncitedTimelineYes(claim, "The video is clean throughout.", "Yes", video)).toBe(true);
    expect(uncitedTimelineYes(claim, "From 0:00 to 0:14 every frame sheet shows a clean frame.", "Yes", video)).toBe(false);
    expect(uncitedTimelineYes(claim, "A logo sits in the corner.", "No", video)).toBe(false);
    // The rule is about files that play over time. A page is not held to it.
    expect(uncitedTimelineYes(claim, "The page is clean throughout.", "Yes", page)).toBe(false);
  });
});
