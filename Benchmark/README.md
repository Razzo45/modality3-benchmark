# Benchmark

A local platform that runs a model on design tasks and scores the result against a rubric.
Version 0.1, milestones 1 to 5: five pilot tasks end to end (the three.js website, the
slide deck with an embedded video, the PNG logo set, the print PDFs for a trade show
booth, the edited social video), for a model reached through any of four APIs.

**The rule the platform is built to.** What gets built is defined by the task and nothing
else. Every model gets the same task and must make what it asks for. The platform puts no
default and no limit of its own on a deliverable: a field a model leaves out is not done,
and where a file cannot be written without a value, the model must give it. The few
values a program cannot run without are listed under "What the platform sets". There is
no limit on generated media and no spending limit; the number of turns is the only bound
on a task.

**What the tested model is sent.** Where its API accepts the file type, it is sent the file
itself, untouched: a video with its sound, a PDF, a picture at its own size. Where the API
cannot accept the type, it gets a converted view and is told the file itself was not sent,
and the only numbers on that view are limits the API publishes. The judge is separate: it
scores the finished files and still sees the standard views. The model that builds never scores.

Everything runs on this machine. Nothing is uploaded apart from the calls to the tested
model's API and to the judge.

## Start

```
cd C:\Benchmark
npm install
npm run dev
```

Open http://127.0.0.1:3000.

## What it needs

Node 24 or newer, and `npm install` with an internet connection. Nothing else is installed
separately: every program the platform uses arrives as an npm package.

| Program | Used for | How it arrives |
| --- | --- | --- |
| Browser (Chrome for Testing, the version playwright-core is pinned to) | Opening HTML outputs to photograph them, drawing SVG to PNG | Downloaded at the end of `npm install` into `node_modules/playwright-core/.local-browsers` |
| sharp | Resizing pictures, measuring colours and transparency | Inside its npm package |
| ffmpeg and ffprobe | Cutting, joining, fitting and mixing video and sound; frames of a video; measuring cuts and sound levels | `ffmpeg-static` and `@ffprobe-installer/ffprobe` |
| Ghostscript, compiled to WebAssembly | Print PDFs: CMYK or grey, PDF/X-4, trim and bleed edges | `@okathira/ghostpdl-wasm` |
| pdf-lib | Reading a PDF's page boxes, colours, fonts and pictures for the view | Its npm package |
| LibreOffice, compiled to WebAssembly | Drawing the pages of a pptx, docx or xlsx | `@matbee/libreoffice-converter` |
| pdf.js and a canvas | Drawing PDF pages as pictures, reading their text | `pdfjs-dist` and `@napi-rs/canvas` |
| pptxgenjs | Writing the pptx file | Its npm package |
| harfbuzz, compiled to WebAssembly | Making plain regular and bold fonts from variable fonts, for LibreOffice | `subset-font` |

A browser installed on the machine is not used, so every machine photographs pages with
the same browser version. `BENCH_BROWSER` can name another one by its full path.

npm cannot bring three things: Node itself, the attached files of the two large tasks
(the video task's footage and the booth task's photographs, 2.6 GB, are not kept in git;
copy `packs/` with the project), and the OpenRouter key.

Fonts a file names are downloaded from the Google Fonts collection the first time they
are needed and kept in `.cache/fonts`. A font that is not free (Arial, Calibri, Georgia
and so on) is drawn in an open font with the same metrics, and the run says so.

**The setup check** tests each part for real (it starts the browser, makes an image,
converts a video frame, draws an Office page and a PDF page, writes a PDF/X-4 file,
looks for every task file). It runs when the app starts and prints its result in the terminal,
it is the **Setup** page in the app, and a run is refused while a required part is
missing, with the name of the part and what to do. `npm run setup` downloads the browser
again if that step of `npm install` failed.

## Keys

- **The tested model's key** is typed into the run form. It is held in memory for that run
  only and is never written to disk, a log, an error message or the run folder. A run that
  stops asks for it again when you retry.
- **The judge's key** is the platform's OpenRouter key. Copy `.env.example` to `.env.local`,
  put the key after `OPENROUTER_API_KEY=`, and restart the app. Git ignores `.env.local`.

Without an OpenRouter key the judge is a stand-in: it looks at nothing and gives fixed
answers so the platform can be tried. Every page and file marks such a score as
**mock judge**, and it is not a real score. A run judged that way can be judged again with
the real judge from its run page once the key is in place.

## Generated media

A composition can ask the platform to generate a picture, a video clip or a spoken line
("kind":"generate" sources, the clips of a video, the "speech" of a sound file). The three
generators are fixed in the code (`src/generators/settings.ts`), so every tested model
gets the same ones, and the platform pays for them with its own OpenRouter key, not the
tested model's key.

| What | Generator | What a model can ask for | When a field is left out |
| --- | --- | --- | --- |
| Pictures | `microsoft/mai-image-2.7` | shape (1:1, 4:3, 3:4, 16:9, 9:16, 3:2, 2:3), transparent background, reference pictures | the generator chooses the shape; it always chooses the pixels (about one million, PNG) |
| Video clips | `alibaba/wan-3.0` | length (2 to 30 whole seconds), shape (16:9, 9:16, 1:1, 4:3, 3:4, 21:9), resolution (480p, 720p, 1080p), reference pictures | measured: 5 seconds, 16:9, 1080p. Always 30 frames a second, always with sound |
| Speech | `elevenlabs/eleven-v4` | one of 21 voices (needed: the generator refuses a line with none), format (mp3 or pcm) | no format: uncompressed sound, 24 kHz, one channel |

The lists are the generators' own. The platform sends what the model wrote and nothing
else: a field the model leaves out is not sent. The instruction text tells the model what
each generator was seen to do then.

There is no music or sound-effect generator: a composition that asks for one is refused
and the model is told.

**No limit.** The platform sets no limit on how much a task may generate and no limit on
what it may cost. The number of turns is the only bound on a task; within a turn the task
is the only guide. What is recorded and shown instead: each item's price, a total for
each turn and a total for the task, on the run page, in `score.json` and in
`media/ledger.jsonl`.

**Made once.** Each item is kept in the task's `media/` folder under a hash of the
generator and everything asked for (the prompt, the shape, the length, the resolution, the
voice, the bytes of each reference). The try-out build of a reply and the real build use
the same file, and a later turn that leaves an item alone gets it again without a call.
`media/ledger.jsonl` has one line for each item made and each later turn that reused it,
with the price OpenRouter reported.

**When a generator fails.** A request the generator refuses (for its content, or for a
value it does not offer) goes back to the model as a problem with its reply, like any
reply that cannot be built. A failure the model cannot fix (the platform's key or credit,
an outage, no answer) stops the run as the platform's fault; what was already made is
kept, and a retry does not pay for it again.

**Without a key**, or with `BENCH_GENERATORS_MOCK=1`, stand-ins are used: a flat colour
for a picture, a test pattern with a tone for a clip, a tone for speech. They cost
nothing, and the run page, the run record and each item say they are stand-ins.

Measured on 26 November 2026, and worth knowing:

- Prices seen: a picture $0.035 to $0.044; speech $0.00008 a character; a clip $0.03 a
  second at 480p, $0.06 at 720p and $0.12 at 1080p, each charged for at least 5 seconds
  (a 2-second 1080p clip and a 5-second one both cost $0.60). The ledger records what was
  really charged.
- WAN 3.0 returns a sound track even when asked not to. `"audio":"mute"` on a clip or on
  a video deliverable removes it in the build.
- The speech answer carries no price. It is read from OpenRouter's record of the call,
  and worked out from the listed price per character when that record does not arrive.
- A sound file is shown to the judge and back to the model as measured facts only
  (length, levels, format). Neither hears it.

## Video, sound and print PDF

**Video** (`src/compose/av.ts`). A video deliverable is a list of clips in play order,
each an attached video or a generated clip, with optional start and end times, a crop, a
fit, colour changes and a level. Over the joined clips go overlays (attached pictures or
SVG the model writes, with a place, a time span, fades and an opacity) and attached
music (where in the music it starts, when in the video it starts, a level and fades).
Times become whole frames: a clip plays for (end - start) x fps frames, so two videos
given the same clips, times and frame rate cut on the same frames, and an overlay starts
and ends on the frame asked. An image deliverable can be one frame of a video (by time or
by frame number, counted from either end), with the pixels the video holds.

The frame size, the frame rate and the fit of a clip of another shape are the model's to
give. They may be left out only where there is nothing to choose (every clip already has
the same size, or the same rate). Otherwise the build stops and names the missing field,
and the model is asked once to repair its reply.

**Print PDF** (`src/compose/pdf.ts`, `scripts/print-pdf.mjs`). A pdf deliverable is an
HTML document the platform's browser prints: text stays text with its fonts embedded,
vector drawing stays vector, pictures keep their pixels without loss. The page size is
the model's (`width_in` and `height_in`, or an `@page` size in its CSS). With a `print`
block Ghostscript then converts the file: every colour to CMYK or grey, PDF/X-4, and a
bleed with the TrimBox and BleedBox set. With no `print` block the PDF is the browser's
own, in RGB with no trim or bleed box.

The page is exactly the size asked for. The browser measures a page in units of 1/300
inch and rounds up, so its page can be a few thousandths of an inch too large; the
platform then sets the page box to the size given (the content is anchored top-left and
does not move). With a bleed, the page is the trim size plus the bleed on every side,
and the TrimBox is exactly the trim size.

**Fonts in a PDF** (`src/media/fonts.ts`). The browser embeds a variable font (most of
the Google Fonts collection) as drawn shapes with no name, so nobody reading the file
could tell which family the text is in. Before printing, the platform cuts each variable
font the document uses at each weight the document asks for (400 and 700 always, and
every `font-weight` and `font` shorthand weight in the text) and gives the browser
those fixed files. The PDF then holds named, embedded fonts such as
`IBMPlexSans-SemiBold`. A weight the document reaches only from a script is drawn with
the nearest weight that was cut.

A font named the PostScript way, as in an SVG logo that says `Arial-BoldMT`, is drawn
from the open family with the same metrics (Arimo Bold here), like the family name
itself. Without this the browser would match the name against the fonts installed on
the machine, and the same task would look different on another machine. The names known
are those of Arial, Helvetica, Times New Roman, Courier New and Calibri; the note on the
built file says which were drawn in which family.

Two things a model is told, because they are facts of the tools and not choices: RGB
black converts to a black of all four inks, and the PDF/X-4 output intent is
Ghostscript's own CMYK profile.

## What the platform sets

A file of some kinds cannot be written without a value the task may not mention. These
are the values the platform uses then, each with the field a model can name instead.
Nothing else is filled in.

| Where | What | Why it cannot be left unset | Field that replaces it |
| --- | --- | --- | --- |
| Video picture | H.264 at constant quality (x264 CRF 18); VP9 CRF 18 in a webm | An encoder needs a quality or a bitrate | `video_bitrate_kbps` |
| Video sound | AAC at 192 kbit/s, 48 kHz, 2 channels; Opus 128 kbit/s in a webm | Joined clips must share one sound format, and an encoder needs a bitrate | `audio_bitrate_kbps`, `sample_rate`, `channels` |
| Video frame | Even width and height; at most 240 frames a second | H.264 with 4:2:0 colour cannot store an odd size; the encoder's ceiling | none: a build error says so |
| Bars beside a clip shown whole | Black | `contain` leaves an area that must have a colour | `pad_color` |
| jpg and webp | Quality 92 | A lossy format needs a quality | `quality` |
| jpg | White where the picture is transparent | The format has no transparency | `pad_color` |
| Sound files | mp3 at LAME quality 2, m4a and aac at 192 kbit/s, ogg at Vorbis quality 5, opus at 128 kbit/s | A lossy format needs a setting | `audio_bitrate_kbps` |
| Joined sound | The sample rate and channel count of the first piece | Pieces that are joined must share one format | `sample_rate`, `channels` |
| SVG picture on a slide | Drawn at 192 pixels per inch of its box | A deck holds a picture as pixels, so a number of pixels is needed | `width` and `height` on the source |
| Deck text | Starts at the top of its box; black when no colour is named | The file format needs an anchor and a colour for a text run | `color` (size, weight and alignment a model leaves out are not written) |
| PDF | Backgrounds printed, no browser margin, pictures stored without loss | A browser prints with settings of some kind; these change nothing the document says | CSS |
| PDF/X-4 | Output intent is Ghostscript's own CMYK profile | PDF/X-4 requires one, and no other profile ships with the platform | none |
| Speech | A voice must be named | The generator refuses a request without one | `voice` |

Bounds that are not on what is built:

- **The number of turns**, set in the run form (1 to 10), and 6 continuations of a reply
  that was cut off.
- **Time limits on each program**, so a hung program ends the step and does not hang the
  run: loading a page 3 minutes, printing 10 minutes, Ghostscript 30 minutes, drawing an
  SVG 5 minutes, a generator job 30 minutes.
- **Memory.** Ghostscript's WebAssembly build has 2 GB to work in. A file inside markup
  (`{{inline:…}}`) can be 256 MB at most, the longest text JavaScript can hold; a larger
  file is placed as an asset.
- **A fetched font file** is 40 MB at most.
- **What is shown** to the model and the judge has limits, because a request can only
  carry so much. They do not change the file: 40 pages of a document, 4,500 pixels of a
  page's height, pictures scaled to 1,568 pixels on the longer side, 4 frame sheets a
  video, 30 shots shown and 200 listed, 16 photographs of a page's controls in use. A
  view that leaves something out says so.

A drawn picture has no size limit: up to 16,000 pixels a side it is drawn in one piece,
and a larger one in tiles that are joined (36,000 x 30,000 pixels took 130 seconds).

## The judge

The judge is `qwen/qwen4-max` through OpenRouter, served by Alibaba only (the provider is
pinned, with no fallback), at temperature 0.2 and low reasoning effort. It replaced
`qwen/qwen3.8-omni-flash` on 3 December 2026, because that judge scored a poor-looking page
too high. The comparison in `docs/judge-comparison.md` was made on 26 November with the
earlier judge; `qwen/qwen4-max` has not been through that comparison yet. Scores made by
the two judges are not comparable with each other.

The judge can also be a Gemini, Anthropic or OpenAI model called directly, the way gdp's
judge calls Gemini: set `BENCH_JUDGE_ROUTE` to `gemini`, `anthropic` or `openai`, the
matching key (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) and that API's own
model id in `BENCH_JUDGE_MODEL`. On a direct route everything the judge is shown is
uploaded to that API's file store once, before the first statement, and each statement's
call carries only the addresses (`judge/uploads.json` lists them). On the Gemini route a
delivered video or sound is also given to the judge as the file itself, so it sees the
motion and hears the sound; Anthropic and OpenAI take no video, so there, and for every
other type on every route, the judge keeps the view described below. These APIs report no
cost, so the cost is worked out from `BENCH_JUDGE_PRICE_INPUT` and
`BENCH_JUDGE_PRICE_OUTPUT` (US dollars per million tokens) and is 0 when they are empty.
OpenAI is sent no temperature, because its reasoning models refuse one. This cannot be done
through OpenRouter: its Gemini route takes no File API address, and its own Files API
documents no way to name an uploaded file in a chat request. A judge from the same family
as the tested model may favour it, so read such a score with that in mind.

### A task that delivers nothing

When a model's reply and its one corrected reply leave no file, and no earlier turn
delivered one, the task is over and is scored 0. No judge is asked: every statement is
answered No with that reason, `final.json` says `no_delivery`, and `no-delivery.json`
holds what happened. It is a result and counts in the totals like any other score. A stop
that is the platform's doing (a font nobody can get, a generator that is down, a judge
with no credit) still stops the run and can be retried.

### Colour profiles for a program

`colorProfile("cmyk")` or `colorProfile("srgb")` gives a program an ICC profile file in its
working folder (`src/modality3/profiles.ts`): the one attached to the task when there is
one, otherwise the platform's own, which is the profile built into sharp, read out of
sharp itself so that it is the same file on every machine. The program's instructions
also say which operating system it runs on.

### Fonts for a program

A program gets a font with `font(family, { weight, italic })` (`src/modality3/fonts.ts`).
The platform looks in three places, in this order, and uses the first that has the family:
the fonts installed on this machine and the families it has fetched before; a font file
attached to the task; the Google Fonts collection, from which the family is downloaded and
kept. The file is copied into the program's working folder, cut to one fixed weight when
the font is a variable one. When none of the three has the family the run stops with the
kind `font_unavailable`, which names the font and is not counted as the model's failure or
as a failed program. Because the machine's own fonts come first, a font installed on one
machine and not on another is drawn from different files on the two.

### Files sent by address

A tested Gemini, Anthropic or OpenAI model is sent large files by address too
(`src/providers/fileStore.ts`). One rule, taken from gdp, decides what is uploaded to the
API's file store first: a video or a sound always, a PDF over 2 MB, any file over 12 MB,
and then the largest of the rest until what stays inside the request is under 17 MB. A
file is uploaded once per key and its address is kept in the cache folder; before an
address is used again the API is asked whether the file is still there. Google deletes an
uploaded file after 48 hours. Anthropic and OpenAI keep one until it is deleted, and this
app deletes none, so clear them from the provider's console when a round of runs is over.
A model reached through OpenRouter has no such file store and is sent its files inside the
request, as before. The Anthropic and OpenAI uploads follow each API's documentation as
read on 4 December 2026 and have not yet been run against the real APIs.

`BENCH_JUDGE_MODEL`, `BENCH_JUDGE_PROVIDER` and `BENCH_JUDGE_REASONING` in `.env.local`
change the judge. A run judged with anything but the locked model, provider and
reasoning setting is marked "judge not locked" on every page and in its files. Runs made
before the lock keep that mark.

## A run

1. Choose the API the model speaks (see "Models and their APIs"), enter the model id and
   key, and the number of turns (default 3). Tick "This is a test of the app" for a run
   that only checks the platform: it is marked as a test run in the list and on its page.
2. The model writes its own checks for the task. They are locked.
3. Turn 1: it plans the files, writes a brief for each, then writes each file as a
   composition the platform builds.
4. Later turns: it is shown each file's composition entry and how the built file looks
   (a page: screenshots, console errors, network requests; a deck: every slide as a
   picture, its text and notes, and a sheet of timed frames of each embedded video; a
   picture: the picture with its measured size, colours and transparency; a video: see
   "How a video and a PDF are shown"; a PDF: its pages as pictures, with its print
   facts), checks its
   work against its own checks, and replies FINAL or sends targeted edits.
5. The final files are judged against the rubric: one statement per call, three passes.
   The score is the middle pass. A statement the judge cannot answer after 6 tries is left
   out of that pass and the score is marked provisional until it is judged again.

A failure stops the run and says what failed. Finished steps are kept: retry continues
from the failed step, and when an earlier turn built files you can judge those instead.

The tested model never sees the rubric. The pack carries no acceptance criteria.

### How a web page is shown

A page is opened in the platform's browser at a desktop and a phone size and
photographed twice at each, a few seconds apart, with its console messages and network
requests (`src/views/htmlShots.ts`).

A page that changes when it is used cannot be judged from that alone, so the platform
then uses the page's controls at the desktop size, one at a time (**the control
sweep**). It finds the visible sliders, number boxes, drop-down lists, tick boxes and
buttons. Each is changed, photographed after 1.5 seconds, and put back: a slider or a
number box with a range goes to its lowest and its highest value, a number box with no
range goes up by one, a list shows up to four of its other options, a tick box is
switched. Buttons are pressed once each, last, because a button cannot be put back. The
view lists every control with its range and the value it had, and labels each
photograph with what was done. It stops at 16 photographs and says which controls were
left out.

Not tried: dragging on the page, hovering, scrolling, keys, controls the page draws
itself without a standard input element, using two controls together, reloading the
page, and leaving it running for minutes. The view names what was not tried and says
that a state no photograph shows was not reached by the platform, which does not prove
the page cannot reach it.

### How a video and a PDF are shown

A model whose API accepts video is sent the file itself, and so is the judge on its direct
Gemini route. Otherwise a video cannot be played, and it is shown as
pictures and measurements (`src/views/videoSheets.ts`):

- **Frame sheets**: frames at even steps from the first frame to the last, a quarter of
  a second apart where four sheets hold that many, each with its time and frame number.
  The sheet's layout follows the frame's shape, so an upright video is not shrunk.
- **The first and the last frame** at full view size, for a delivered video.
- **Cuts, measured**: each frame that differs abruptly from the one before it (ffmpeg's
  scene score above 0.3), listed with its frame number and time, and the shots between
  them. Fades and dissolves are not found this way, and the view says so.
- **Shot sheets**: the first and last frame of each shot, for up to 30 shots.
- **Measured facts**: length, frame count, frame size as shown (a rotated phone clip is
  reported upright), frame rate, codecs, and the sound's levels and silences.

Motion between the frames shown, and anything heard, are not shown.

A PDF is shown as its pages (pdf.js pictures, which are an RGB screen rendering) and its
text, with **print facts read from the file itself** (`src/views/pdfInspect.ts`): the
PDF version and PDF/X mark, the output intent, each page's size with its trim and bleed
boxes and the bleed beyond the trim, which colour spaces the page content and the
pictures use, the fonts and whether each is embedded, each picture's pixels and how it
is stored, and whether transparency is used. Each page's picture is the whole page, edge
to edge, and the view gives its scale in pixels to the inch, so a distance on the page
can be worked out from the picture. The size a picture is placed at, and so its
resolution on the page, is not measured.

## Models and their APIs

| API in the run form | Request goes to | Key travels as | Checked against |
| --- | --- | --- | --- |
| OpenAI-compatible | `<base>/chat/completions` | `Authorization: Bearer` | a stand-in, and a full live run through OpenRouter |
| Anthropic Messages | `<base>/messages` | `x-api-key` | a stand-in, and live through OpenRouter's Messages endpoint with an Anthropic model; not yet at api.anthropic.com |
| Gemini | `<base>/models/<model id>:generateContent` or `:streamGenerateContent?alt=sse` | `x-goog-api-key` | a stand-in only |
| OpenAI Responses | `<base>/responses` | `Authorization: Bearer` | a stand-in, and a full live run through OpenRouter's Responses endpoint with an OpenAI model; not yet at api.openai.com |
| Mock model | nowhere | no key | the tests |

The last three were written from each provider's public documentation as read on
26 November 2026. OpenRouter answers in the Anthropic and Responses formats at
`https://openrouter.ai/api/v1`, which is how those two were tried live. The Gemini adapter
has made no real call yet: treat it as unproven until it has.

Two things the live runs showed, both now handled:

- OpenAI refuses JSON mode unless an input message holds the word "json", and its
  `instructions` field does not count. When only the instructions hold the word, the
  Responses adapter sends them as the first input message instead.
- At a high effort setting a model can spend the whole output limit thinking and write
  nothing. The run stops and says so, with the limit the run used.

The output limit is each model's own maximum output, entered with the model in the run
form. The app has no default for it and refuses to start a run without it, so that no
model is cut short by the app. "Ask the provider" reads the number from the provider's
API where that reports one and fills it in for you to check or change: OpenRouter's model
list (`top_provider.max_completion_tokens`, no key needed, tried live), Google's model
record (`outputTokenLimit`) and Anthropic's model record (`max_tokens`, when it is
returned); the last two were tried against stand-ins only. OpenAI's API reports no such
number, so it is typed in. The number and where it came from are saved with the run and
shown on its page.

The form fills in the base URL from the provider's documentation; change it for a proxy.
It never fills in a model id, an effort or a thinking level. Each setting says which
request field it becomes, an empty setting sends nothing, and the run page lists what each
request carried. The "extra request JSON" box is merged into every request last, field by
field, so it can add any setting the form lacks and override any the form sends.

When a call fails, the run stops and its page shows the API, the host, the model id sent,
the HTTP status, the API's own error name and words (with any key removed), the API's
request id when it gives one, how many attempts were made, and a link to the request body
as it was sent. A rejected key, a rejected setting and an unknown model are not retried;
a rate limit, a server error and a dropped connection are, with the wait the API asks for.

Request limits, from each provider's documentation, checked before anything is sent:

| API | Whole request | Pictures |
| --- | --- | --- |
| Anthropic Messages | 128 MB | 600 per request; 8,000 px on the longer side, or 3,000 px once a request holds more than 20 |
| Gemini | 20 MB, pictures included | 3,600 per request |
| OpenAI Responses | 512 MB | 1,500 per request |
| OpenAI-compatible | not checked: it differs by vendor | |

Gemini's 20 MB covers everything sent in one request. A task whose attached files and
screenshots exceed it would need Google's File API, which this version does not use.

## Modality 3: the model writes programs

The run form's "How the model makes its files" chooses between two ways. Both use the same
checks, turns, call log, retry, views and judge; only the way a file comes to exist differs.

- **Composition**: the model writes a description (JSON) and the platform builds the files.
- **Modality 3**: the model sends its files as themselves and, where a file needs code to
  make, one Node program. The platform writes each file to disk exactly as sent and runs the
  program. A turn has a fixed shape, so every model gets the same number of chances: turn 1 is
  a plan (JSON) and then one reply with the work; a later turn is an inspection of the
  delivered files (JSON, FINAL or REVISE) and then one reply. A reply fails when its program
  stops with an error, when nothing is delivered, or when a delivered page reports a console
  error or cannot be opened in the platform's browser. The pages are opened whether or not the
  program ran to its end, so the one report holds everything that is wrong. A failed reply is shown to the model
  once and may be corrected once, which is the allowance the composition loop gives a reply
  that cannot be built. A reply cut off at the output limit is continued; that is the same
  reply, not another chance.

The work is not sent as JSON and a text file is not sent inside a program. A live run showed
why: a page inside a program has to be quoted, the model's first program broke on its own
quote marks, and it then wrote the whole page as two thousand quoted strings. A file block
(`=== FILE: deliverables/index.html ===` ... `=== END FILE ===`) carries the file with nothing
escaped. An edit block (`=== EDIT: path ===` with `<<<<<<< FIND`, `======= REPLACE`, `>>>>>>> END`
parts) changes named lines of a file that exists and leaves every other byte as it was. That
is how a revision or a correction is meant to be made: a live run that had to send its page
again in full to fix one shader line came back different in 310 places. A page is not held to its console errors when a request from it got no answer at all
on this machine, since that is the network and not the page.

What a program has (`src/modality3/instructions.ts` is the text every model is given):

- A working folder (`runs/<run>/<task>/work`) kept between programs and turns. What is in
  `work/deliverables` when a turn ends is copied to `turn-N/out`, opened, and shown back on
  the next turn. A folder with an `index.html` is one website and is delivered as a zip.
- Node's own modules and four packages the platform already has: sharp, pptxgenjs, pdf-lib, jszip.
- Helpers: `generateImage`, `generateVideo`, `generateSpeech` (the platform's fixed generators,
  with their costs in the media ledger), `ffmpeg` and `ffprobe`, and `craft(engine, outFile)`
  for the eight Craft programs. Craft commands are not pasted into the prompt: the plan or the
  inspection asks for up to 12 lookups and is given the matching commands in full before the
  program is written.
- No network, no other processes, and writes inside the working folder only (`src/modality3/guard.cjs`).
  These limits stop mistakes. They are not a security boundary.

A turn 1 whose program and correction deliver nothing stops the run with "no_files". Each
reply and what happened are kept as `turn-N/program.reply.txt`, `program.js` (its program
block), `program.output.txt` and `program.result.json` (and `program-fix.*` for a correction).

The Craft programs live outside git at `C:\Modality3\engines` (`BENCH_CRAFT_DIR` names another
folder). How each is driven was carried over from `C:\Modality3\sandbox\engines.mjs` unchanged.

The mock model walks a Modality 3 run too. Extra ids for it: `mock-program-error`,
`mock-program-empty`, `mock-program-png`.

## The run folder

`runs/<run id>/run.json` holds the model, the settings, the versions and the judge.
`runs/<run id>/<task id>/` holds, in the order they are made:

| File | What it is |
| --- | --- |
| `inputs-view.json`, `inputs-view/` | What the model is shown of the attached files |
| `criteria.*`, `criteria.json` | The request and reply for the model's own checks, and the locked list |
| `turn-1/plan.*`, `briefs.*`, `file-N.*` | Each request (`.request.json`) and reply (`.reply.txt`) of turn 1 |
| `turn-N/revise.*`, `assessment.json`, `edits.json`, `outcome.json` | A later turn: what it was shown, what it said, what it changed |
| `turn-N/composition.json`, `out/`, `views/`, `view.json`, `built.json` | The composition, the built files, and their screenshots |
| `media/` | Every generated picture, clip and spoken line, each with a `.json` record of what was asked and what it cost, and `ledger.jsonl` |
| `calls.jsonl` | One line per call to the tested model: tokens, time, cost, stop reason |
| `final.json` | Which turn's files were judged, and why the turns ended |
| `judge/observation.json`, `judge/views/` | What the judge was shown |
| `judge/inventory.json`, `judge/pass-N.json`, `judge/judge.json` | The judge's answers and evidence, pass by pass |
| `score.json` | The score, with the judge's settings, the tested model's totals and the generated media's totals |
| `error.json`, `error-N.json` | Why a run stopped (the current one, and earlier ones) |

Request files hold the request body without headers; pictures are replaced by a short
reference.

## Commands

```
npm run dev          the app on 127.0.0.1:3000
npm test             the tests (the run tests open a browser)
npm run typecheck
npm run pilot:mock   one full run with the mock model, from the command line
npm run stub:api     a stand-in API on 127.0.0.1:3111 that speaks all four wire formats
npm run setup        download the browser again
node scripts/test-run.mjs <model id> [turns]    a paid test run through OpenRouter
node scripts/test-run.mjs --resume <run id>     retry a stopped test run
npx tsx scripts/probe-api.ts <api> <base url> <model id>    one tiny paid call through an adapter
node scripts/key-scan.mjs                       search the project for the OpenRouter key
npx tsx scripts/judge-compare.ts judge <judge model id> [--passes N] <run id>/<task id> ...    judge finished outputs again with another judge (paid)
npx tsx scripts/judge-compare.ts report <reference model id> <run id>/<task id> ...            remake docs/judge-comparison.md
```

The stand-in API lets you try each API choice of the run form without a real model: it
prints the base URL for each API and the key to enter, and answers with the mock model's
fixed replies. Enter a different key to see a rejected key stop the run, or the model id
`stub-bad-setting` to see how a rejected setting is reported.

`scripts/test-run.mjs` starts a run the way the form does, against a real model on
OpenRouter, using the platform's OpenRouter key as the tested model's key. That use is for
test runs of the platform only. The run is marked as a test run. `BENCH_API=anthropic` or
`BENCH_API=openai-responses` sends it through that adapter instead.

Restart the app after changing its code: a run in progress keeps the code it started with.

The tests never read `.env.local`, so they cannot spend money.

Mock model ids for trying the stop and resume paths: `mock`, `mock-cutoff`, `mock-repair`,
`mock-broken`, `mock-bad-edit`, `mock-fail-once`, `mock-leak`, `mock-no-final`. For generated
media, with the "Platform check" task: `mock-media`, `mock-media-missing` (leaves out a
field a build needs, so the model is asked to repair its reply), `mock-media-refused` (a
request the generator refuses) and `mock-media-down` (the generator is down, so the run
stops as the platform's fault).

The task "Platform check: one picture, one clip and one voice line" is not a benchmark
task. It was written here to check the three generators end to end, a run of it is always
marked as a test run, and it is not ticked by default in the run form.

## Where the code came from

- **Autocook** (`AgenticVideo-autocook`, commit `9d46a1b`): the composition schema and its
  reader (`src/compose/composition.ts`), attached files pasted into markup
  (`inlineFiles.ts`), stitching a cut-off reply (`deliverableReceive.ts`), the plan and
  brief steps (`plan.ts`), the HTML and SVG builder (`build.ts`), and the instruction text
  (`instructions.ts`, reworded so it names no model and lists only what this version builds),
  and joining, fitting and mixing video and sound with ffmpeg (`av.ts`, from its `stitch.ts`).
  The generators (`src/generators/`) are this platform's own: Autocook's model choices and
  its calls to them were not carried over.
- **gdp** (`C:\Refactor\gdp`, commit `7722d45`, committed code only): the judge's prompts
  and grading rules (`src/judge/autorater.ts`), which files a statement is about
  (`fileScope.ts`, `fileLanguage.ts`), measured file facts and HTML handling
  (`src/views/fileFacts.ts`, `htmlRender.ts`, `htmlJudgeNote.ts`, `htmlShots.ts`), the
  standard view of a file (`prepare.ts`), and the score arithmetic (`src/judge/score.ts`).
- Milestone 3 added, from **Autocook**, the pptx builder with embedded video
  (`src/compose/pptx.ts`); and from **gdp**, reading Office files (`src/views/office.ts`),
  PDF pages as pictures (`src/views/pdfPages.ts`) and the views of Office, PDF and picture
  files (`prepare.ts`). Written for this platform, because the originals depend on
  programs and fonts installed on the machine: SVG to PNG in the platform's browser
  (`src/media/svgDraw.ts`, with Autocook's sizing rule), fonts (`src/media/fonts.ts`),
  the npm ffmpeg (`src/media/ffmpeg.ts`), the npm LibreOffice (`src/media/libreoffice.ts`),
  frame sheets of a video (`src/views/videoSheets.ts`) and measured picture facts
  (`src/views/imageFacts.ts`).
- Milestone 5 added, written for this platform: the video editor's frame-exact cutting,
  crops, colour changes, overlays and music (`av.ts`, on top of the joining and fitting
  that came from Autocook), frames of a video as pictures, the print PDF builder
  (`src/compose/pdf.ts`, `scripts/print-pdf.mjs`), the PDF print facts
  (`src/views/pdfInspect.ts`) and the video view with measured cuts
  (`src/views/videoSheets.ts`).
- **The pilot tasks** are `5ac1f874-threejs-website`, `4a2443c0-slides`,
  `ee4947c6-image`, `a47b3dc6-vector` and `19a973f9-video-combined` from the GDP case
  study pack: each task body, its attached files and its 50 rubric statements, unchanged.
  Acceptance criteria files are not copied. Where a statement says it needs the attached
  files without naming any, the loader picks the files from the statement's wording with
  gdp's own rule.

Each copied file says at its top where it came from and what was changed.
