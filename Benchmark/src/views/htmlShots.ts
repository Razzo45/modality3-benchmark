/**
 * Opens an HTML deliverable in a real browser and records what a person would see.
 *
 * Adapted from gdp, src/lib/ai/htmlShots.ts at commit 7722d45 (committed code): the
 * viewport sizes, the page-height cap, the settle time, the browser flags and the
 * request filter are gdp's. Changed for this platform: the page is opened from the
 * folder it was built in (no temp copy), each viewport is photographed at two
 * moments so motion shows, console errors and network requests are recorded, and the
 * page's controls are moved one at a time and photographed (the control sweep).
 * The browser is the one npm install downloads (src/setup/browser.ts), not whichever
 * Chrome or Edge the machine has, so every machine photographs with the same version.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright-core";
import { launchBrowser } from "@/setup/browser";
import { allowedRenderUrl } from "./htmlRender";

export interface HtmlShot {
  view: "desktop" | "mobile";
  /** 1 is just after the page settles, 2 is a few seconds later. */
  moment: 1 | 2;
  /** Milliseconds after the page finished loading. */
  atMs: number;
  mime: "image/jpeg";
  bytes: Uint8Array;
}

export interface HtmlRequest {
  url: string;
  /** HTTP status, or null when the request never got an answer. */
  status: number | null;
  outcome: "ok" | "failed" | "blocked";
}

export type ControlKind = "slider" | "number" | "text" | "select" | "checkbox" | "button";

/** One control the sweep found on the page. */
export interface HtmlControl {
  /** What the page calls it: its label, or the text beside it. */
  name: string;
  kind: ControlKind;
  /** Its value when the page had loaded. */
  was: string;
  /** For a slider or number box, the ends the page gives it. */
  range: string | null;
}

/** One photograph of the control sweep: a control changed, the first screen a moment later. */
export interface HtmlSweepShot {
  /** Index into HtmlSweep.controls. */
  control: number;
  /** What was done, in words: 'set to 1, its maximum'. */
  did: string;
  mime: "image/jpeg";
  bytes: Uint8Array;
}

export interface HtmlSweep {
  controls: HtmlControl[];
  shots: HtmlSweepShot[];
  /** Controls that were found and not operated, and anything that cut the sweep short. */
  notes: string[];
}

export interface HtmlCapture {
  shots: HtmlShot[];
  /** The control sweep of the desktop view. Null on a capture made before the sweep existed. */
  sweep: HtmlSweep | null;
  /** Console errors and uncaught page errors, with the viewport they came from. Each is cut short, for a view that many calls carry. */
  consoleErrors: string[];
  /**
   * The same messages whole, as the browser's console gave them, each listed once with the views it
   * came up in. For showing a model what its page reported, where a cut-off message hides the line
   * that is wrong. Absent on a capture made before this was kept.
   */
  consoleErrorsFull?: string[];
  /** Requests the page made on its first (desktop) load, other than its own file. */
  requests: HtmlRequest[];
  /** Why there are no screenshots, when there are none. */
  failure: string | null;
}

export const DESKTOP = { width: 1440, height: 900 };
export const MOBILE = { width: 390, height: 844 };
export const MAX_PAGE_HEIGHT = 4_500;
export const SETTLE_MS = 3_000;
/** The second photograph is taken this long after the first. */
export const SECOND_MOMENT_MS = 5_000;
const LOAD_TIMEOUT_MS = 20_000;
const MAX_LISTED = 60;
/** How long the page is given after a control changes before it is photographed. */
export const SWEEP_SETTLE_MS = 1_500;
/** Most photographs one sweep takes. A limit on what is shown, not on the page. */
export const MAX_SWEEP_SHOTS = 16;
/** The most of one console message that is kept whole, and of all of a page's messages together. A shader error carries the whole shader. */
export const FULL_MESSAGE_CHARS = 120_000;
export const FULL_CONSOLE_CHARS = 300_000;
const SWEEP_STEP_TIMEOUT_MS = 15_000;

/**
 * Runs in the page: finds its controls and marks each with data-bench-control.
 * Kept as text so that no build step rewrites it before the browser reads it.
 */
const LIST_CONTROLS = `(() => {
  const clean = (t) => (t == null ? '' : String(t)).replace(/\\s+/g, ' ').trim().slice(0, 60);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.01;
  };
  const nameOf = (el) => {
    let t = clean(el.getAttribute('aria-label'));
    if (t) return t;
    if (el.labels && el.labels.length) {
      const copy = el.labels[0].cloneNode(true);
      copy.querySelectorAll('input,select,button,textarea,output').forEach((child) => child.remove());
      t = clean(copy.textContent);
      if (t) return t;
    }
    if (el.tagName === 'BUTTON') {
      t = clean(el.textContent) || clean(el.getAttribute('title'));
      if (t) return t;
    }
    if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit')) {
      t = clean(el.value);
      if (t) return t;
    }
    let node = el;
    for (let depth = 0; depth < 3 && node.parentElement; depth += 1) {
      node = node.parentElement;
      const copy = node.cloneNode(true);
      copy.querySelectorAll('input,select,button,textarea,option,output,script,style').forEach((child) => child.remove());
      t = clean(copy.textContent);
      if (t) return t;
    }
    return clean(el.getAttribute('title')) || clean(el.name) || clean(el.id) || clean(el.placeholder) || '';
  };
  const out = [];
  let index = 0;
  for (const el of document.querySelectorAll('input, select, button')) {
    if (el.disabled || el.readOnly || !visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag;
    let kind = null;
    if (tag === 'select') kind = 'select';
    else if (tag === 'button' || type === 'button' || type === 'submit' || type === 'reset') kind = 'button';
    else if (type === 'range') kind = 'slider';
    else if (type === 'number') kind = 'number';
    else if (type === 'checkbox') kind = 'checkbox';
    else if (type === 'text' || type === 'search') kind = 'text';
    if (!kind) continue;
    el.setAttribute('data-bench-control', String(index));
    out.push({
      index,
      kind,
      name: nameOf(el),
      value: kind === 'checkbox' ? (el.checked ? 'on' : 'off') : kind === 'button' ? '' : String(el.value == null ? '' : el.value),
      min: kind === 'slider' ? (el.min || '0') : el.getAttribute('min'),
      max: kind === 'slider' ? (el.max || '100') : el.getAttribute('max'),
      options: tag === 'select' ? Array.from(el.options).filter((o) => !o.disabled).map((o) => ({ value: o.value, text: clean(o.textContent) })) : [],
    });
    index += 1;
  }
  return out;
})()`;

type SweepAction = { type: "value"; value: string; enter: boolean } | { type: "click" };

/** Runs in the page: changes one marked control the way a person's input would, and says what it now holds. */
const actOn = (index: number, action: SweepAction) => `(() => {
  const el = document.querySelector('[data-bench-control="${index}"]');
  if (!el || !el.isConnected) return null;
  const action = ${JSON.stringify(action)};
  window.scrollTo(0, 0);
  if (action.type === 'click') {
    el.click();
    return el.type === 'checkbox' ? (el.checked ? 'on' : 'off') : '';
  }
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, action.value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  if (action.enter) {
    for (const type of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  }
  return String(el.value);
})()`;

interface FoundControl {
  index: number;
  kind: ControlKind;
  name: string;
  value: string;
  min: string | null;
  max: string | null;
  options: { value: string; text: string }[];
}

const finite = (text: string | null) => (text !== null && text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : null);

/** What the sweep does to one control: each state it is put in, with the words for it. */
function sweepStates(control: FoundControl): { action: SweepAction; did: (now: string) => string }[] {
  const min = finite(control.min);
  const max = finite(control.max);
  const value = finite(control.value);
  if (control.kind === "slider" || (control.kind === "number" && min !== null && max !== null)) {
    const ends: { action: SweepAction; did: (now: string) => string }[] = [];
    if (min !== null && value !== min) ends.push({ action: { type: "value", value: String(min), enter: control.kind === "number" }, did: (now) => `set to ${now}, its minimum` });
    if (max !== null && value !== max) ends.push({ action: { type: "value", value: String(max), enter: control.kind === "number" }, did: (now) => `set to ${now}, its maximum` });
    return ends;
  }
  if (control.kind === "number" || control.kind === "text") {
    // A box with no ends given (a seed, say): one other value is tried.
    if (control.kind === "text" && value === null) return [];
    const base = value ?? 0;
    const other = max !== null && base + 1 > max ? base - 1 : base + 1;
    return [{ action: { type: "value", value: String(other), enter: true }, did: (now) => `changed to ${now}, with Enter pressed` }];
  }
  if (control.kind === "select") {
    return control.options
      .filter((option) => option.value !== control.value)
      .slice(0, 4)
      .map((option) => ({ action: { type: "value", value: option.value, enter: false }, did: () => `set to "${option.text || option.value}"` }));
  }
  if (control.kind === "checkbox") return [{ action: { type: "click" }, did: (now) => `switched ${now}` }];
  return [{ action: { type: "click" }, did: () => "pressed once" }];
}

const within = <T,>(work: Promise<T>, ms: number): Promise<T> =>
  Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`the page did not answer within ${ms / 1000} seconds`)), ms))]);

/**
 * The control sweep: every slider, number box, text box holding a number, drop-down and
 * tick box is changed in turn, photographed, and put back; then every button is pressed
 * once, in page order, and photographed. A still screenshot cannot show what a control
 * does; this shows the page with each control used.
 */
async function sweepControls(page: Page, target: string): Promise<HtmlSweep> {
  const sweep: HtmlSweep = { controls: [], shots: [], notes: [] };
  let found: FoundControl[];
  try {
    found = (await within(page.evaluate(LIST_CONTROLS), SWEEP_STEP_TIMEOUT_MS)) as FoundControl[];
  } catch (error) {
    sweep.notes.push(`The page's controls could not be listed: ${clip(error instanceof Error ? error.message.split("\n")[0]! : String(error), 200)}`);
    return sweep;
  }
  sweep.controls = found.map((control) => ({
    name: control.name || `(no label; ${control.kind} ${control.index + 1})`,
    kind: control.kind,
    was: control.value,
    range: control.kind === "slider" || (control.kind === "number" && (control.min !== null || control.max !== null)) ? `${control.min ?? "no minimum"} to ${control.max ?? "no maximum"}` : null,
  }));
  page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
  page.context().on("page", (popup) => void popup.close().catch(() => undefined));

  // Controls that can be put back go first, so each photograph shows one change; buttons go last.
  const order = [...found.filter((control) => control.kind !== "button"), ...found.filter((control) => control.kind === "button")];
  const skipped: string[] = [];
  let stopped = false;
  for (const control of order) {
    const label = sweep.controls[control.index]!.name;
    const states = sweepStates(control);
    if (!states.length) continue;
    for (const state of states) {
      if (stopped) break;
      if (sweep.shots.length >= MAX_SWEEP_SHOTS) {
        if (!skipped.includes(label)) skipped.push(label);
        continue;
      }
      try {
        const now = (await within(page.evaluate(actOn(control.index, state.action)), SWEEP_STEP_TIMEOUT_MS)) as string | null;
        if (now === null) {
          sweep.notes.push(`"${label}" was no longer on the page when its turn came.`);
          break;
        }
        await page.waitForTimeout(SWEEP_SETTLE_MS);
        if (page.url().split("#")[0] !== target.split("#")[0]) {
          sweep.notes.push(`Using "${label}" left the page, so the sweep ended there.`);
          stopped = true;
          break;
        }
        const bytes = await page.screenshot({ type: "jpeg", quality: 72, timeout: SWEEP_STEP_TIMEOUT_MS });
        sweep.shots.push({ control: control.index, did: state.did(now), mime: "image/jpeg", bytes: new Uint8Array(bytes) });
      } catch (error) {
        sweep.notes.push(`The sweep ended at "${label}": ${clip(error instanceof Error ? error.message.split("\n")[0]! : String(error), 200)}`);
        stopped = true;
      }
    }
    if (stopped) break;
    // Put a changed control back, so the next photograph shows one change only. A button cannot be un-pressed.
    if (control.kind !== "button") {
      const back: SweepAction = control.kind === "checkbox" ? { type: "click" } : { type: "value", value: control.value, enter: control.kind === "number" || control.kind === "text" };
      await within(page.evaluate(actOn(control.index, back)), SWEEP_STEP_TIMEOUT_MS).catch(() => undefined);
      await page.waitForTimeout(300);
    }
  }
  if (skipped.length) sweep.notes.push(`${MAX_SWEEP_SHOTS} photographs is the most a sweep takes; not photographed: ${skipped.map((name) => `"${name}"`).join(", ")}.`);
  return sweep;
}

let active = 0;
const waiting: (() => void)[] = [];

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/**
 * Screenshots an HTML deliverable the way a person would first see it: a desktop
 * page (capped height) and a phone's first screen, each at two moments. The other
 * files of the site sit beside the entry page, so relative CSS, scripts and images load.
 */
export async function captureHtml(input: { dir: string; entry: string }): Promise<HtmlCapture> {
  const empty = (failure: string): HtmlCapture => ({ shots: [], sweep: null, consoleErrors: [], requests: [], failure });
  if (active >= 1) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  let problem = "The browser could not be started.";
  const browser = await launchBrowser().catch((error: unknown) => {
    if (error instanceof Error) problem = error.message;
    return null;
  });
  try {
    if (!browser) return empty(problem);
    const root = pathToFileURL(path.resolve(input.dir) + path.sep).href;
    const target = pathToFileURL(path.resolve(input.dir, input.entry)).href;
    const consoleErrors: string[] = [];
    const requests = new Map<string, HtmlRequest>();
    let failure: string | null = null;
    let sweep: HtmlSweep | null = null;
    // Each different message once, whole, with the views it came up in.
    const wholeMessages = new Map<string, { views: Set<string>; text: string }>();
    let wholeChars = 0;
    const whole = (view: string, message: string) => {
      const known = wholeMessages.get(message);
      if (known) {
        known.views.add(view);
        return;
      }
      if (wholeChars >= FULL_CONSOLE_CHARS) return;
      const text = message.length > FULL_MESSAGE_CHARS ? `${message.slice(0, FULL_MESSAGE_CHARS)}\n[the browser's message goes on for ${message.length - FULL_MESSAGE_CHARS} more characters]` : message;
      wholeChars += text.length;
      wholeMessages.set(message, { views: new Set([view]), text });
    };

    const shoot = async (view: HtmlShot["view"]): Promise<HtmlShot[]> => {
      const size = view === "desktop" ? DESKTOP : MOBILE;
      const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, isMobile: view === "mobile", hasTouch: view === "mobile" });
      const shots: HtmlShot[] = [];
      try {
        const note = (url: string, row: Omit<HtmlRequest, "url">) => {
          if (view !== "desktop" || url === target || url.startsWith("data:") || url.startsWith("blob:")) return;
          if (requests.size < MAX_LISTED || requests.has(url)) requests.set(url, { url: clip(url, 200), ...row });
        };
        await context.route("**/*", (route) => {
          const url = route.request().url();
          if (allowedRenderUrl(url, root)) return route.continue();
          note(url, { status: null, outcome: "blocked" });
          return route.abort();
        });
        const page = await context.newPage();
        page.on("console", (message) => {
          if (message.type() === "error") whole(view, message.text());
          if (message.type() === "error" && consoleErrors.length < MAX_LISTED) consoleErrors.push(`[${view}] ${clip(message.text(), 400)}`);
        });
        page.on("pageerror", (error) => {
          whole(view, `Uncaught: ${error.stack && error.stack.includes(error.message) ? error.stack : error.message}`);
          if (consoleErrors.length < MAX_LISTED) consoleErrors.push(`[${view}] Uncaught: ${clip(error.message, 400)}`);
        });
        page.on("response", (response) => note(response.url(), { status: response.status(), outcome: response.status() < 400 ? "ok" : "failed" }));
        page.on("requestfailed", (request) => {
          if (!requests.has(request.url())) note(request.url(), { status: null, outcome: "failed" });
        });
        await page.goto(target, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
        const loaded = Date.now();
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
        await page.waitForTimeout(SETTLE_MS);
        const take = async (moment: 1 | 2) => {
          const height = view === "desktop" ? await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)) : size.height;
          const atMs = Date.now() - loaded;
          const bytes = await page.screenshot({
            type: "jpeg",
            quality: 72,
            ...(view === "desktop" ? { fullPage: true, clip: { x: 0, y: 0, width: size.width, height: Math.max(size.height, Math.min(height, MAX_PAGE_HEIGHT)) } } : {}),
            timeout: LOAD_TIMEOUT_MS,
          });
          shots.push({ view, moment, atMs, mime: "image/jpeg", bytes: new Uint8Array(bytes) });
        };
        await take(1);
        await page.waitForTimeout(SECOND_MOMENT_MS);
        await take(2);
        if (view === "desktop") sweep = await sweepControls(page, target);
      } catch (error) {
        failure ??= `The ${view} view could not be photographed: ${clip(error instanceof Error ? error.message.split("\n")[0]! : String(error), 300)}`;
      } finally {
        await context.close().catch(() => undefined);
      }
      return shots;
    };

    const shots: HtmlShot[] = [];
    for (const view of ["desktop", "mobile"] as const) shots.push(...(await shoot(view)));
    const consoleErrorsFull = [...wholeMessages.values()].map((row) => `[${[...row.views].join(", ")}] ${row.text}`);
    return { shots, sweep, consoleErrors, consoleErrorsFull, requests: [...requests.values()], failure: shots.length ? null : (failure ?? "The page could not be photographed.") };
  } finally {
    await browser?.close().catch(() => undefined);
    active -= 1;
    waiting.shift()?.();
  }
}
