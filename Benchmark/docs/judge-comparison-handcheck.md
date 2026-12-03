## The 15 statements where Qwen3.8 Omni Flash and the reference disagree, read by hand

Agreement with the reference is not the same as being right, so each disagreement was checked against the files themselves where that is possible. Both judges ran three passes; a verdict is what most of a judge's passes said, and "(2 of 3)" marks a verdict one pass disagreed with.

| Output | Statement | Reference | Qwen | Checked against the file | Who is right |
|---|---|---|---|---|---|
| Image | s002: the horizontal logo is on a transparent or white background | No | Yes | All four corners are transparent and 18.5% of pixels are fully transparent (measured). The reference took the green pill for the background. | Qwen |
| Slides | s035: slide 10 has an enlarged view of the Target role dropdown | Yes | No | Slide 10 holds one small screenshot whose dropdown text cannot be read. There is no enlarged view. | Qwen |
| Slides | s049: slide 13 puts the message over the team photograph | No (2 of 3) | Yes | The composition places the photograph at 18% to 58.3% of the slide height and the message box at 43.5% to 60.5%, so the box lies over the photograph's lower part. | Qwen |
| Image | s044: mascot and text are vertically centred in the horizontal logo | Yes | No | Measured on the 4,500 px high file: the text block's centre is 17 px above the pill's centre line and the mascot's is 122 px above it (2.7% of the height). Qwen's reason, a large empty space under the text, is not in the file. | Reference |
| Image | s048: colour areas are flat, with no noise or tonal shifts | Yes | No | Qwen counted the anti-aliased edge pixels (0.2% to 0.3%) as a break in uniformity, which the statement does not ask. | Reference |
| Image | s038: mascot curves are smooth | Yes | No (2 of 3) | The files are drawn from vector shapes with anti-aliasing at 4,500 px. Qwen reports a jagged step that the full-size file does not show. | Reference |
| Image | s047: edges are cleanly anti-aliased | Yes | No | As s038. | Reference |
| three.js | s030: seen from a low angle, arils sit on the cut face | Yes | No | No screenshot is taken from a low angle. Qwen says so and answers No; the reference answers Yes without one. | Cannot be seen in the view |
| three.js | s046: during explode, arils move away from where they came from | No | Yes (2 of 3) | No screenshot shows the exploded state. The reference says so and answers No; Qwen argues from the source code. | Cannot be seen in the view |
| Image | s024: no halos over black, white and green backgrounds | Yes | No | The view shows the files over a grey checkerboard only. Qwen says so and answers No. | Cannot be seen in the view |
| Slides | s023: no invented facts, dates or job titles | Yes | No | The statement names no input file, so neither judge was given the source documents. Qwen says so and answers No. | Cannot be checked without the inputs |
| three.js | s034: chambers vary in size and shape | No | Yes | A matter of degree. | Open |
| Slides | s042: slide 11 says employees pick the Expert or People Manager track | Yes | No | Both quote the same sentence, which also offers "Not sure yet". | Open |
| Image | s016: the black logo's artwork is all solid black | No | Yes (2 of 3) | Every visible pixel is #000000 (measured). The reference objects that the mascot and text are cut out of the pill, not drawn in black. | Open |
| Image | s019: cut-out details of the mascot icon are transparent | No | Yes | The statement lists details this mascot does not have. | Open |

Of the 7 that can be settled from the files, Qwen is right in 3 and the reference in 4. Qwen's 3 are facts it read correctly from the measured file facts or the slide; the reference's 4 are Qwen being too literal or reporting jagged edges that are not in the file. In 4 more, the thing asked about is not in the view at all, and Qwen answers No where the reference guesses. That is a limit of the views, not of either judge, and is listed for later: a full-size crop for edge statements, the transparent files shown over black, white and the brand colour, and a low-angle and an exploded screenshot for the three.js page.

## The reference's own pass-to-pass disagreement

The reference was first judged once. On 26 November 2026 it was given two more passes on the same three outputs, so it now has three, like the candidates. Its passes disagree with each other on 6 of the 150 statements (4.0%); Qwen's disagree on 9 (6.0%). The reference's task scores moved by at most 2 points between passes (62, 62, 62; 92, 92, 94; 50, 50, 50).

| Output | Statement | Reference's three passes | Qwen |
|---|---|---|---|
| three.js | s008: changing the seed changes the skin's blotch pattern | Yes, Yes, No | Yes |
| three.js | s044: no loose aril hovers above the surface or sinks into it | No, No, Yes | No |
| Slides | s049: slide 13 puts the message over the team photograph | No, No, Yes | Yes |
| Image | s005: outside the artwork, four of the files are fully transparent | No, Yes, No | No |
| Image | s018: the mascot is one solid colour, its inner lines cut out | No, No, Yes | No |
| Image | s025: clear space of at least 200 px on the 8,000 px wide canvas | Yes, No, No | No |

One verdict changed against the single pass used before: on image s025 the reference's first pass said Yes and its two later passes said No, which is what Qwen says and what the file measures (the pill starts 112 px from every edge). Qwen's agreement with the reference therefore went from 134 to 135 of 150 (89.3% to 90.0%) and its kappa from 0.76 to 0.78. The task score gaps did not change (largest 6 points, mean -4.0). Qwen still meets every check of the pass rule, and the two other candidates still fail the same two checks.

## What was not measured

- Three outputs and 150 statements, all from one tested model (`anthropic/claude-haiku-5.5`). No video or print PDF output was judged, because those builders arrive in milestone 5.
- The pass rule's thresholds were chosen by the builder before the comparison ran. They are in `scripts/judge-compare.ts` and can be changed and the report remade without judging again.
