// Minimal Valve KeyValues (VDF) text reader and writer for SteamPipe build
// files (#60). Quoted strings take no escapes: SteamPipe paths are written with
// single backslashes, and Valve's own samples end a path with \" (for example
// "..\content\"), so a backslash is always a literal character.

export type VdfValue = string | VdfObject;
/** Keys in file order. Repeated keys (FileMapping, FileExclusion) keep every value. */
export type VdfObject = Array<[string, VdfValue]>;

export class VdfParseError extends Error {
  constructor(message: string, readonly line: number) {
    super(`line ${line}: ${message}`);
  }
}

/** Parse VDF text into an ordered list of [key, value] pairs. */
export function parseVdf(text: string): VdfObject {
  let i = 0;
  let line = 1;
  const n = text.length;

  function skip(): void {
    while (i < n) {
      const c = text[i];
      if (c === "\n") {
        line++;
        i++;
      } else if (c === " " || c === "\t" || c === "\r" || c === "﻿") {
        i++;
      } else if (c === "/" && text[i + 1] === "/") {
        while (i < n && text[i] !== "\n") i++;
      } else {
        break;
      }
    }
  }

  function token(): string {
    if (text[i] === '"') {
      const start = ++i;
      const startLine = line;
      while (i < n && text[i] !== '"') {
        if (text[i] === "\n") line++;
        i++;
      }
      if (i >= n) throw new VdfParseError("unterminated quoted string", startLine);
      return text.slice(start, i++);
    }
    const start = i;
    while (i < n && !/[\s{}"]/.test(text[i])) i++;
    if (i === start) throw new VdfParseError(`unexpected "${text[i]}"`, line);
    return text.slice(start, i);
  }

  function object(nested: boolean): VdfObject {
    const out: VdfObject = [];
    for (;;) {
      skip();
      if (i >= n) {
        if (nested) throw new VdfParseError("missing closing }", line);
        return out;
      }
      if (text[i] === "}") {
        if (!nested) throw new VdfParseError("unexpected }", line);
        i++;
        return out;
      }
      const key = token();
      skip();
      // Conditionals such as [$WIN32] after a key are not used in build files.
      if (text[i] === "{") {
        i++;
        out.push([key, object(true)]);
      } else if (i < n && text[i] !== "}") {
        out.push([key, token()]);
      } else {
        throw new VdfParseError(`key "${key}" has no value`, line);
      }
    }
  }

  return object(false);
}

/** The first value of `key` (case-insensitive, as SteamPipe reads keys). */
export function get(obj: VdfObject, key: string): VdfValue | undefined {
  const k = key.toLowerCase();
  return obj.find(([name]) => name.toLowerCase() === k)?.[1];
}

/** Every value of `key`, for keys SteamPipe allows more than once. */
export function getAll(obj: VdfObject, key: string): VdfValue[] {
  const k = key.toLowerCase();
  return obj.filter(([name]) => name.toLowerCase() === k).map(([, v]) => v);
}

/** Serialize with tabs, one pair per line, the layout Valve's samples use. */
export function stringifyVdf(obj: VdfObject, depth = 0): string {
  const pad = "\t".repeat(depth);
  let out = "";
  for (const [key, value] of obj) {
    if (typeof value === "string") {
      out += `${pad}"${key}"\t"${value}"\n`;
    } else {
      out += `${pad}"${key}"\n${pad}{\n${stringifyVdf(value, depth + 1)}${pad}}\n`;
    }
  }
  return out;
}
