# Modality 3

**The loop in this folder is no longer what Start runs.** Modality 3 now runs inside the
Benchmark app (`Benchmark/src/harness/programTurns.ts` and `Benchmark/src/modality3/`), with
the run form's key, its four APIs, its run folder and its judge. This folder is kept for the
Craft programs in `engines/` and as the record of the first attempt. What follows describes
that first attempt.

A code runner, separate from the benchmark composition loop. The calls follow the live autocook order. Criteria are locked first. The next call asks only how many deliverables, and their names. Each name is then one Node program, and that program is run before the next name. After a file exists, the next call shows that file and the locked criteria. The reply is one program for that file. That is a turn. How many turns is the number in `C:\Benchmark\modality3-turn-cap.json`. That number starts at 3. The benchmark panel can change it. A reply that thinks and does not return a program is not a turn. The reply length is the maximum Gemini lists for the model. Thinking level is LOW, the same level Autocook uses when the reply is the file the tools run, so thinking leaves room for the program. Thinking tokens and output tokens are counted.

Start on the benchmark panel still runs the composition loop. This folder does not replace it.

A page or a site is `html()`. A PowerPoint is `pptx()`. Both call Autocook's builders from main. `media()` runs Autocook's media tools, including image and video generation. `call()` runs a Craft command, including GridCraft, DeckCraft, and WordCraft. If a program omits slide width or height, that size stays unset and is named for the next turn. On the last turn, an omitted size uses Autocook's size. A font comes from the task files, from fonts already installed, or from a Google Font when the program asks for one. No package installs. The loop does not start a model run by itself.

## Run

The turn cap is 3 until the benchmark panel saves another number. From this folder:

```
node loop.mjs
```

The model is `gemini-4-carbon` unless another id is passed. Locked criteria are in `out\criteria.txt`. The name list is in `out\plan`. Each deliverable is written under `out\files\<n>\turn-<turn>` before the next name, and the copies land in `out\deliverable`.
