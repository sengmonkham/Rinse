/**
 * Post-build patch for the popup bundle.
 *
 * React DOM (bundled by Vite) contains two `.innerHTML = ...` assignments:
 *   1. a constant `<script>` element creation helper,
 *   2. the generic `dangerouslySetInnerHTML` prop setter.
 *
 * Mozilla's add-ons validator flags any dynamic `innerHTML` assignment with
 * UNSAFE_VAR_ASSIGNMENT, even when it is React's own code and our app never
 * uses `dangerouslySetInnerHTML`. This script swaps both for DOM-safe
 * equivalents so the submitted zip has no validation warnings.
 *
 * Fails loudly if the expected snippets are not found, so a React upgrade
 * cannot silently reintroduce the warning.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const assetsDir = join(process.cwd(), "dist", "assets");
const bundles = readdirSync(assetsDir).filter(
  (f) => f.startsWith("index-") && f.endsWith(".js"),
);
if (bundles.length !== 1) {
  throw new Error(`Expected one popup bundle, found ${bundles.length}`);
}
const file = join(assetsDir, bundles[0]);
let code = readFileSync(file, "utf8");

// 1. Script element creation helper: create a <script> directly instead of
//    parsing it through a div's innerHTML.
const scriptRe =
  /a=o\.createElement\([^)]*\),a\.innerHTML=[^,]*,a=a\.removeChild\(a\.firstChild\)/g;
const scriptMatches = code.match(scriptRe)?.length ?? 0;
if (scriptMatches !== 1) {
  throw new Error(
    `Expected 1 script-creation innerHTML snippet, found ${scriptMatches}`,
  );
}
code = code.replace(scriptRe, "a=o.createElement(`script`)");

// 2. React's dangerouslySetInnerHTML setter. The popup never uses that prop,
//    so the setter falls back to plain text instead of assigning innerHTML
//    (which the validator flags as an unsafe dynamic assignment).
const dsiPattern = "e.innerHTML=n";
const dsiMatches = code.split(dsiPattern).length - 1;
if (dsiMatches < 1) {
  throw new Error("Expected the React dangerouslySetInnerHTML setter");
}
code = code.replaceAll(dsiPattern, "e.textContent=String(n)");

writeFileSync(file, code);
console.log(
  `Patched popup bundle (${bundles[0]}): script innerHTML x${scriptMatches}, dangerouslySetInnerHTML x${dsiMatches}`,
);
