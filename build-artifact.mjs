// Builds the claude.ai artifact version of Receipt Tracker: one self-contained page
// (styles and script inlined) at dist/parts-tracker.html. Run: node build-artifact.mjs
// Publish that file to the Receipt Tracker artifact (see CLAUDE.md for the URL and capabilities).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(join(here, f), "utf8");

const html = read("index.html");
const css = read("styles.css");
const js = read("app.js");

if (/<\/script/i.test(js)) throw new Error("app.js contains '</script', which would end the inlined script early");

const bodyMatch = html.match(/<body>([\s\S]*)<\/body>/);
if (!bodyMatch) throw new Error("index.html has no <body>…</body>");
const scriptTag = '<script type="module" src="app.js"></script>';
if (!bodyMatch[1].includes(scriptTag)) throw new Error(`index.html must load the app with: ${scriptTag}`);
const body = bodyMatch[1].replace(scriptTag, () => `<script type="module">\n${js}\n</script>`);

// Inside claude.ai the page already sits below the app's top bar: keep the sticky header clear of it.
const artifactCss = `
/* claude.ai artifact only */
.topbar { top: env(safe-area-inset-top, 0px); padding-top: 10px; }
body::before { content: ""; position: fixed; inset: 0 0 auto; height: env(safe-area-inset-top, 0px); z-index: 10; background: #1f2937; }
`;

// The artifact publisher wraps this in <!doctype html><html><head>…<body>, so no wrapper tags here.
const title = html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "Receipt Tracker";
const out = `<title>${title}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>
${css}
${artifactCss}
</style>
${body.trim()}
`;

mkdirSync(join(here, "dist"), { recursive: true });
writeFileSync(join(here, "dist", "parts-tracker.html"), out);
console.log(`Built dist/parts-tracker.html (${(out.length / 1024).toFixed(1)} KB)`);
