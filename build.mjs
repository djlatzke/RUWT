// Builds worker.js from worker-src.js plus the rating code inside index.html.
// Run after changing either: node build.mjs
import fs from 'node:fs';
const html = fs.readFileSync('index.html', 'utf8');
const js = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
const end = js.indexOf('   RENDER\n'), cut = js.lastIndexOf('/* ====', end);
if (end < 0 || cut < 0) throw new Error('RENDER marker not found');
let core = js.slice(0, cut).replace(/'data:image\/[^']+'/g, "''");
const pick = js.match(/function pickFav\(ml\)\{[\s\S]*?\n\}/)?.[0];
const rel = js.match(/function collegeRelevant\(g\)\{[\s\S]*?\n\}/)?.[0];
if (!pick || !rel) throw new Error('pickFav or collegeRelevant not found');
core = `const CORE = (() => {\n${core}\n${pick}\n${rel}\nreturn { LEAGUES, LOCAL_NFL, state, inSeason, dayKey, shiftDay, ymd, getJSON, normalizeEvent, sundayAfternoon, resolveWatch, scoreGame, mlbRace, isLate, enrichWinProb, hasFav, collegeRelevant };\n})();`;
fs.writeFileSync('worker.js', fs.readFileSync('worker-src.js', 'utf8').replace('/*CORE*/', () => core));
console.log('worker.js', fs.statSync('worker.js').size, 'bytes');
