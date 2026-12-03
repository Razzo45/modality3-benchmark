export const FORBIDDEN_KEYS = ["preset", "template", "theme", "sample", "ease", "easing", "subject"];

const OBSERVED = {
  "deckcraft file.new": ["size", "blank"],
  "deckcraft slide.new": ["layout"],
  "anicraft file.new": ["width", "height", "fps"],
  "anicraft doc.set_stage": ["width", "height", "fps", "background"],
};

export function observedNames(engine, command) {
  return OBSERVED[`${engine} ${command}`] || [];
}

export function forbiddenKey(params) {
  if (!params || typeof params !== "object") return "";
  return FORBIDDEN_KEYS.find((key) => Object.prototype.hasOwnProperty.call(params, key)) || "";
}

export function fieldsOf(spec) {
  const text = String(spec || "").trim();
  if (!text || text === "{}") return [];
  const start = text.indexOf("{");
  if (start < 0) return [];
  const parts = [];
  let depth = 0;
  let paren = 0;
  let quote = false;
  let escaped = false;
  let buf = "";
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) {
      if (depth > 0) buf += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      if (depth > 0) buf += char;
      escaped = true;
      continue;
    }
    if (char === "\"") {
      quote = !quote;
      if (depth > 0) buf += char;
      continue;
    }
    if (!quote && (char === "{" || char === "[")) {
      if (depth > 0) buf += char;
      depth += 1;
      continue;
    }
    if (!quote && (char === "}" || char === "]")) {
      depth -= 1;
      if (depth <= 0) {
        if (buf.trim()) parts.push(buf.trim());
        break;
      }
      buf += char;
      continue;
    }
    if (!quote && char === "(") {
      paren += 1;
      if (depth > 0) buf += char;
      continue;
    }
    if (!quote && char === ")") {
      if (paren > 0) paren -= 1;
      if (depth > 0) buf += char;
      continue;
    }
    if (!quote && char === "," && depth === 1 && paren === 0) {
      if (buf.trim()) parts.push(buf.trim());
      buf = "";
      continue;
    }
    if (depth >= 1) buf += char;
  }
  return parts.map(parseField).filter((field) => field.names.length);
}

function outsideParens(text) {
  let depth = 0;
  let out = "";
  for (const char of text) {
    if (char === "(") depth += 1;
    else if (char === ")" && depth > 0) depth -= 1;
    else if (depth === 0) out += char;
  }
  return out;
}

function parseField(part) {
  const names = [];
  const head = part.split("(")[0].split("{")[0];
  for (const match of head.matchAll(/(?:^|[|,])\s*(?:"([A-Za-z_][\w]*)"|([A-Za-z_][\w]*))\s*\??\s*:/g)) {
    const name = match[1] || match[2];
    if (name && !names.includes(name)) names.push(name);
  }
  for (const match of head.matchAll(/(?:^|[|,])\s*([A-Za-z_][\w]*)\s*\?\s*\|/g)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  const optional = names.some((name) => new RegExp(`(?:^|[|,])\\s*"?${name}"?\\s*\\?`).test(head));
  const beforeNest = part.split("{")[0];
  const unquoted = beforeNest.replace(/"(?:\\.|[^"\\])*"/g, "");
  const equals = /=/.test(outsideParens(unquoted));
  const literal = /\?\s*:\s*(?:true|false|-?\d+(?:\.\d+)?)(?=\s*(?:$|[,)]|\s))/.test(head);
  const notes = [...beforeNest.matchAll(/\(([^)]*)\)/g)].map((match) => match[1]);
  const note = notes.some((text) => {
    if (/contents\s*=/.test(text)) return false;
    return /^\s*default\b/i.test(text) || /[,;]\s*default\b/i.test(text);
  });
  const when = [];
  for (const text of notes) {
    if (!/default/i.test(text)) continue;
    for (const match of text.matchAll(/`([A-Za-z_][\w]*)`/g)) {
      if (!names.includes(match[1]) && !when.includes(match[1])) when.push(match[1]);
    }
  }
  return { names, optional, defaulted: equals || literal || note, when };
}

function present(params, name) {
  return Boolean(params && Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined);
}

export function missingFields(engine, command, spec, params) {
  const absent = [];
  for (const field of fieldsOf(spec)) {
    if (!field.defaulted) continue;
    if (field.names.every((name) => FORBIDDEN_KEYS.includes(name))) continue;
    if (field.when.length && !field.when.some((name) => present(params, name))) continue;
    if (field.names.some((name) => present(params, name))) continue;
    absent.push(field.names.join(" or "));
  }
  for (const name of OBSERVED[`${engine} ${command}`] || []) {
    if (!present(params, name) && !absent.includes(name)) absent.push(name);
  }
  if (params && typeof params === "object") {
    for (const field of fieldsOf(spec)) {
      const name = field.names.find((item) => present(params, item) && params[item] && typeof params[item] === "object" && !Array.isArray(params[item]));
      if (!name) continue;
      const nested = String(spec).slice(String(spec).indexOf(name));
      const inner = nested.slice(nested.indexOf("{"));
      for (const child of fieldsOf(inner)) {
        if (!child.defaulted) continue;
        if (child.names.some((item) => present(params[name], item))) continue;
        absent.push(`${name}.${child.names.join(" or ")}`);
      }
    }
  }
  return absent;
}
