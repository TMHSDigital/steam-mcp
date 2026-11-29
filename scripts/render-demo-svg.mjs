#!/usr/bin/env node
// Renders assets/demo-dark.svg and assets/demo-light.svg: an animated terminal
// that replays two real exchanges (the README hero). Plain SMIL, no scripts or
// external fonts, so it animates inside GitHub's <img> sandbox.
//
//   node scripts/render-demo-svg.mjs
//
// Scene 1 numbers are what Steam reported on 22 November 2026. Scene 2 is the
// real steam_validateBuildConfig output for a build file with a doubled
// backslash, SetLive "default", and Preview "0". Keep both honest: rerun the
// tools and update the text here rather than inventing output.

import { writeFileSync } from "node:fs";

const W = 900;
const LOOP = 22; // seconds
const FONT = 14;
const CHAR = FONT * 0.6; // monospace advance estimate
const LINE = 24;
const PAD_X = 24;
const TOP = 36 + 30; // title bar + first baseline offset

const THEMES = {
  dark: {
    bg: "#171d25", bar: "#1f2833", border: "#2a3542", title: "#8f98a0",
    text: "#c7d5e0", dim: "#7a8794", bright: "#ffffff", blue: "#66c0f4",
    green: "#a4d007", red: "#ff6b5e", amber: "#e8b04b",
  },
  light: {
    bg: "#ffffff", bar: "#f3f5f7", border: "#d0d7de", title: "#59636e",
    text: "#1f2328", dim: "#6e7781", bright: "#0b0f14", blue: "#0969da",
    green: "#1a7f37", red: "#cf222e", amber: "#9a6700",
  },
};

// A line is a list of [class, text, column?] segments; `at` is when it
// appears. A one-character first segment is a marker glyph: it gets its own
// cell (glyphs like ● and ✗ are wider than a monospace cell in some fonts) and
// the text after it starts two cells later. A column pins a segment to a cell,
// so the message column lines up whatever the code before it is.
const SCENES = [
  {
    start: 0,
    end: 10.6,
    lines: [
      { at: 0.4, type: true, segs: [["blue", "›"], ["bright", "How many people are playing Team Fortress 2 right now, and how is it reviewed?"]] },
      null,
      { at: 3.2, segs: [["green", "●"], ["blue", "steam_getPlayerCount"], ["dim", '  {"appid":440}']] },
      { at: 4.0, segs: [["dim", "  └"], ["text", '{"player_count":102022}']] },
      { at: 4.8, segs: [["green", "●"], ["blue", "steam_getAppReviewSummary"], ["dim", '  {"appid":440}']] },
      { at: 5.6, segs: [["dim", "  └"], ["text", '{"review_score_desc":"Very Positive","positive_percentage":91,"total_reviews":1258222}']] },
      null,
      { at: 6.6, segs: [["bright", "102,022"], ["text", " people are in TF2 right now. Reviews are "], ["bright", "Very Positive"], ["text", ": 91% of 1,258,222."]] },
    ],
  },
  {
    start: 11.0,
    end: 21.6,
    lines: [
      { at: 11.0, type: true, segs: [["blue", "›"], ["bright", "Lint my SteamPipe build before I upload it."]] },
      null,
      { at: 13.2, segs: [["green", "●"], ["blue", "steam_validateBuildConfig"], ["dim", '  {"path":"build/app_build.vdf"}']] },
      { at: 14.0, segs: [["red", "  ✗"], ["red", "DOUBLED_BACKSLASH"], ["text", 'ContentRoot has a doubled backslash ("content\\\\")', 23]] },
      { at: 14.6, segs: [["red", "  ✗"], ["red", "SETLIVE_DEFAULT"], ["text", 'SetLive "default" would ship to every player', 23]] },
      { at: 15.2, segs: [["amber", "  !"], ["amber", "PREVIEW_OFF"], ["text", 'Preview is "0", so a run uploads for real', 23]] },
      null,
      { at: 16.4, segs: [["bright", "Two errors."], ["text", " Use single backslashes and set live on a beta branch, not default."]] },
    ],
  },
];

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const kt = (t) => Math.min(1, Math.max(0, t / LOOP)).toFixed(4);
const FADE = 0.25;

/** Opacity animation: hidden, fade in at `at`, hold, fade out at `end`. */
function fade(at, end) {
  const times = [0, at, at + FADE, end - FADE, end, LOOP].map(kt);
  return `<animate attributeName="opacity" values="0;0;1;1;0;0" keyTimes="${times.join(";")}" dur="${LOOP}s" repeatCount="indefinite"/>`;
}

function render(theme) {
  const c = THEMES[theme];
  const rows = Math.max(...SCENES.map((s) => s.lines.length));
  const H = TOP + (rows - 1) * LINE + 34;
  const defs = [];
  const body = [];

  SCENES.forEach((scene, si) => {
    scene.lines.forEach((line, li) => {
      if (!line) return;
      const y = TOP + li * LINE;
      const cellX = (col) => (PAD_X + col * CHAR).toFixed(1);
      const first = line.segs[0][1];
      const marker = first.trim().length === 1 ? first.length - 1 : -1;
      let chars = 0; // end column, for the typing wipe
      const text = line.segs
        .map(([cls, s, col], i) => {
          if (i === 0 && marker >= 0) col = marker;
          else if (i === 1 && marker >= 0 && col === undefined) col = marker + 2;
          if (col !== undefined) chars = col;
          chars += [...(i === 0 && marker >= 0 ? s.trim() : s)].length;
          const x = col === undefined ? "" : ` x="${cellX(col)}"`;
          return `<tspan class="${cls}"${x}>${esc(i === 0 && marker >= 0 ? s.trim() : s)}</tspan>`;
        })
        .join("");
      if (line.type) {
        // Typed prompt: a clip rect that widens, plus a cursor riding its edge.
        const id = `t${si}${li}`;
        const full = Math.ceil(chars * CHAR) + 4;
        const typeEnd = line.at + Math.min(2.2, chars * 0.03);
        const times = [0, line.at, typeEnd, scene.end, LOOP].map(kt).join(";");
        defs.push(`<clipPath id="${id}"><rect x="${PAD_X - 2}" y="${y - FONT - 2}" height="${LINE}" width="0"><animate attributeName="width" values="0;0;${full};${full};0" keyTimes="${times}" dur="${LOOP}s" repeatCount="indefinite"/></rect></clipPath>`);
        body.push(`<g opacity="0">${fade(line.at, scene.end)}<text x="${PAD_X}" y="${y}" clip-path="url(#${id})" xml:space="preserve">${text}</text></g>`);
        const x0 = PAD_X - 2;
        body.push(`<rect class="cursor" x="${x0}" y="${y - FONT + 1}" width="2" height="${FONT + 3}" opacity="0"><animate attributeName="x" values="${x0};${x0};${x0 + full};${x0 + full};${x0}" keyTimes="${times}" dur="${LOOP}s" repeatCount="indefinite"/>${fade(line.at, typeEnd + 0.3)}</rect>`);
      } else {
        body.push(`<text x="${PAD_X}" y="${y}" opacity="0" xml:space="preserve">${fade(line.at, scene.end)}${text}</text>`);
      }
    });
  });

  const desc =
    "An agent answers two questions with Steam MCP tools. First: how many people are playing Team Fortress 2 and how it is reviewed. " +
    "It calls steam_getPlayerCount and steam_getAppReviewSummary and answers: 102,022 players, Very Positive, 91% of 1,258,222 reviews. " +
    "Second: lint a SteamPipe build. steam_validateBuildConfig reports DOUBLED_BACKSLASH and SETLIVE_DEFAULT errors and a PREVIEW_OFF warning.";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="title desc">
<title id="title">Steam MCP Server demo</title>
<desc id="desc">${esc(desc)}</desc>
<style>
text { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: ${FONT}px; }
.text { fill: ${c.text}; } .dim { fill: ${c.dim}; } .bright { fill: ${c.bright}; font-weight: 600; }
.blue { fill: ${c.blue}; } .green { fill: ${c.green}; } .red { fill: ${c.red}; } .amber { fill: ${c.amber}; }
.cursor { fill: ${c.blue}; }
.title { fill: ${c.title}; font-size: 12px; }
</style>
<defs>
${defs.join("\n")}
</defs>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="${c.bg}" stroke="${c.border}"/>
<path d="M0.5 10.5a10 10 0 0 1 10-10h${W - 21}a10 10 0 0 1 10 10v25.5h-${W - 1}z" fill="${c.bar}"/>
<line x1="0.5" y1="36" x2="${W - 0.5}" y2="36" stroke="${c.border}"/>
<circle cx="20" cy="18" r="5.5" fill="#ff5f57"/><circle cx="38" cy="18" r="5.5" fill="#febc2e"/><circle cx="56" cy="18" r="5.5" fill="#28c840"/>
<text class="title" x="${W / 2}" y="22" text-anchor="middle">agent  ·  steam-mcp</text>
${body.join("\n")}
<text class="dim" x="${W - PAD_X}" y="${H - 12}" text-anchor="end" style="font-size:11px">Real tool output. TF2 numbers as Steam reported them on 22 Nov 2026.</text>
</svg>
`;
}

for (const theme of Object.keys(THEMES)) {
  const file = new URL(`../assets/demo-${theme}.svg`, import.meta.url);
  writeFileSync(file, render(theme));
  console.log(`wrote assets/demo-${theme}.svg`);
}
