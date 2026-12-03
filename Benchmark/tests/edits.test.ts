import { describe, expect, it } from "vitest";
import type { Composition } from "@/compose/composition";
import { applyEdits, EditError, editSchema, type Edit } from "@/harness/edits";
import { entryForReading } from "@/harness/prompts";

const base = (): Composition =>
  ({
    deliverables: [
      {
        id: "site",
        filename: "index.html",
        kind: "html",
        entry: "index.html",
        files: [
          { path: "index.html", content: "<h1>Pomegranite</h1><p>one</p><p>one</p>" },
          { path: "css/site.css", content: "body { color: red; }" },
        ],
      },
      { id: "mark", filename: "mark.svg", kind: "svg", svg: "<svg></svg>" },
    ],
  }) as Composition;

const edits = (rows: unknown[]): Edit[] => rows.map((row) => editSchema.parse(row));

describe("edits to a composition", () => {
  it("patches text in one field and leaves the original untouched", () => {
    const before = base();
    const after = applyEdits(before, edits([{ op: "patch", file: "site", path: "/files/0/content", find: "Pomegranite", replace: "Pomegranate" }]));
    expect(after.deliverables[0]!.files![0]!.content).toBe("<h1>Pomegranate</h1><p>one</p><p>one</p>");
    expect(before.deliverables[0]!.files![0]!.content).toContain("Pomegranite");
    expect(after.deliverables[1]).toEqual(before.deliverables[1]);
  });

  it("does not treat $ in the replacement as a pattern", () => {
    const after = applyEdits(base(), edits([{ op: "patch", file: "site", path: "/files/1/content", find: "red", replace: "$& $1 $$" }]));
    expect(after.deliverables[0]!.files![1]!.content).toBe("body { color: $& $1 $$; }");
  });

  it("refuses a find text that is missing, or that occurs more than once without all", () => {
    expect(() => applyEdits(base(), edits([{ op: "patch", file: "site", path: "/files/0/content", find: "absent", replace: "x" }]))).toThrow(/Edit 1: the "find" text is not in/);
    expect(() => applyEdits(base(), edits([{ op: "patch", file: "site", path: "/files/0/content", find: "<p>one</p>", replace: "" }]))).toThrow(/occurs 2 times/);
    const all = applyEdits(base(), edits([{ op: "patch", file: "site", path: "/files/0/content", find: "<p>one</p>", replace: "<p>two</p>", all: true }]));
    expect(all.deliverables[0]!.files![0]!.content).toBe("<h1>Pomegranite</h1><p>two</p><p>two</p>");
  });

  it("sets, appends and removes values by JSON Pointer", () => {
    const after = applyEdits(
      base(),
      edits([
        { op: "set", file: "site", path: "/entry", value: "home.html" },
        { op: "set", file: "site", path: "/files/-", value: { path: "home.html", content: "<p>home</p>" } },
        { op: "set", file: "site", path: "/files/0/path", value: "old.html" },
        { op: "remove", file: "site", path: "/files/1" },
      ]),
    );
    const site = after.deliverables[0]!;
    expect(site.entry).toBe("home.html");
    expect(site.files!.map((file) => file.path)).toEqual(["old.html", "home.html"]);
  });

  it("replaces a whole entry but keeps its id and filename", () => {
    const after = applyEdits(base(), edits([{ op: "replace", file: "mark", entry: { id: "other", filename: "other.svg", kind: "svg", svg: "<svg><rect/></svg>" } }]));
    expect(after.deliverables[1]).toEqual({ id: "mark", filename: "mark.svg", kind: "svg", svg: "<svg><rect/></svg>" });
  });

  it("refuses to rename a file, to edit a file that does not exist, or a place that does not exist", () => {
    expect(() => applyEdits(base(), edits([{ op: "set", file: "site", path: "/filename", value: "x.html" }]))).toThrow(/cannot be changed/);
    expect(() => applyEdits(base(), edits([{ op: "set", file: "nope", path: "/entry", value: "x" }]))).toThrow(/no file with id "nope".*site, mark/);
    expect(() => applyEdits(base(), edits([{ op: "patch", file: "site", path: "/files/7/content", find: "a", replace: "b" }]))).toThrow(EditError);
    expect(() => applyEdits(base(), edits([{ op: "remove", file: "site", path: "/nothing" }]))).toThrow(/does not exist/);
    expect(() => applyEdits(base(), edits([{ op: "patch", file: "site", path: "/files", find: "a", replace: "b" }]))).toThrow(/not a text field/);
  });

  it("applies nothing when a later edit fails, and names the edit", () => {
    const before = base();
    expect(() =>
      applyEdits(
        before,
        edits([
          { op: "patch", file: "site", path: "/files/0/content", find: "Pomegranite", replace: "Pomegranate" },
          { op: "patch", file: "site", path: "/files/0/content", find: "absent", replace: "x" },
        ]),
      ),
    ).toThrow(/^Edit 2:/);
    expect(before).toEqual(base());
  });

  it("reads ~1 and ~0 in a pointer as / and ~", () => {
    const composition = { deliverables: [{ id: "a", filename: "a.svg", kind: "svg", svg: "<svg/>", "odd/key~": "x" }] } as unknown as Composition;
    const after = applyEdits(composition, edits([{ op: "set", file: "a", path: "/odd~1key~0", value: "y" }])) as unknown as { deliverables: Record<string, unknown>[] };
    expect(after.deliverables[0]!["odd/key~"]).toBe("y");
  });

  it("rejects an edit with an unknown operation or a path without a leading slash", () => {
    expect(editSchema.safeParse({ op: "rewrite", file: "a" }).success).toBe(false);
    expect(editSchema.safeParse({ op: "set", file: "a", path: "entry", value: 1 }).success).toBe(false);
  });
});

describe("the entry as shown to the model", () => {
  it("lifts long text out under the pointer an edit would use", () => {
    const long = "x".repeat(500);
    const { json, fields } = entryForReading({ id: "site", filename: "index.html", kind: "html", files: [{ path: "index.html", content: long }] } as never);
    expect(fields).toEqual([{ pointer: "/files/0/content", text: long }]);
    expect(json).toContain("<text field /files/0/content, 500 characters, shown below>");
    expect(json).not.toContain(long);
    expect(json).toContain('"path": "index.html"');
  });
});
