// Game-mode objects: flag stands, bomb sites, collision layers and the battle royale drop ship
// survive compile -> .evmap -> import, and modeReadiness reports what each mode needs.
//   node tests/test_modes.js
import fs from 'fs';
import { newDocument, newId, modeReadiness, normaliseDocument } from '../src/model/document.js';
import { compileDocument } from '../src/model/compile.js';
import { readEvmap, writeEvmap } from '../src/evmap/format.js';
import { importEvmap } from '../src/model/importer.js';
import { buildDropShip } from '../src/model/dropship.js';
import { mirror } from '../src/model/edit.js';

let failures = 0, checks = 0;
const check = (ok, msg) => { checks++; if (!ok) { failures++; console.log('FAIL', msg); } };
const near = (a, b) => Math.abs(a - b) < 1e-3;
const roundTrip = (doc) => {
    const m = compileDocument(doc);
    const bytes = writeEvmap(m);
    const ab = bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes;
    return { file: readEvmap(ab), doc: importEvmap(readEvmap(ab), { name: 'rt' }).doc };
};
const ready = (doc, name) => modeReadiness(doc).find((r) => r.name.includes(name));

// a fresh map: deathmatch yes, the objective modes no
const doc = newDocument('modes');
check(ready(doc, 'Deathmatch').ok, 'a new map is ready for deathmatch');
check(!ready(doc, 'Capture the Flag').ok && !ready(doc, 'Search and Destroy').ok && !ready(doc, 'Battle Royale').ok, 'not for CTF, S&D or BR yet');

// flag stands (team 2 placed first: the file must still list team 1's first) and bomb sites
doc.flagStands.push({ id: newId('flag'), position: { x: 30, y: 0, z: 5 }, team: 'team2' });
doc.flagStands.push({ id: newId('flag'), position: { x: -30, y: 0, z: -5 }, team: 'team1' });
doc.bombSites.push({ id: newId('bomb'), position: { x: 10, y: 1, z: 20 }, radius: 3 });
doc.bombSites.push({ id: newId('bomb'), position: { x: -10, y: 1, z: -20 }, radius: 1 });
check(ready(doc, 'Capture the Flag').ok && ready(doc, 'Search and Destroy').ok, 'ready for CTF and S&D once they are placed');
let rt = roundTrip(doc);
check(rt.file.flagSpawns.length === 2 && near(rt.file.flagSpawns[0].position.x, 30) && near(rt.file.flagSpawns[1].position.x, -30), 'team 1 flag first in the file, x mirrored');
check(rt.file.bombSites.length === 2 && near(rt.file.bombSites[0].position.x, -10) && rt.file.bombSites[0].radius === 3, 'bomb sites written, x mirrored, radius kept');
const t1 = rt.doc.flagStands.find((f) => f.team === 'team1'), t2 = rt.doc.flagStands.find((f) => f.team === 'team2');
check(t1 && near(t1.position.x, -30) && t2 && near(t2.position.x, 30), 'flag stands come back with their teams');
check(rt.doc.bombSites.length === 2 && near(rt.doc.bombSites[1].position.z, -20), 'bomb sites come back');

// the custom server reads the same file the same way (its own parser)
try {
    const { createRequire } = await import('module');
    const require = createRequire(import.meta.url);
    const pw = require(new URL('../../EV.IO-Custom-Server/physics_world.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const bytes = writeEvmap(compileDocument(doc));
    const parsed = pw.parseEvmapBuffer(Buffer.from(bytes), 'modes');
    check(parsed.objectivePoints.length === 2 && parsed.bombSites.length === 2, 'the custom server finds 2 flag stands and 2 bomb sites');
    check(near(parsed.objectivePoints[0].x, -30), 'the server sees team 1\'s flag where the editor put it');
} catch (e) { console.log('(custom server not found, skipping its parser:', e.message.slice(0, 80) + ')'); }

// mirroring a team map swaps flag teams like spawns
const g = mirror({ flagStands: JSON.parse(JSON.stringify(doc.flagStands)) }, 'x', 0, { swapTeams: true });
check(g.flagStands[0].team === 'team1' && g.flagStands[1].team === 'team2', 'mirror copy swaps flag teams');

// drop ship
const ship = buildDropShip(doc);
doc.blocks.push(...ship.blocks); doc.navNodes.push(...ship.navNodes); doc.playerSpawns.push(...ship.playerSpawns);
check(ship.deckY >= 300, 'the ship is high above the map');
check(ship.blocks.some((b) => b.layer === 'ship') && ship.blocks.filter((b) => b.layer === 'doors').length === 8, 'ship blocks and 8 door panels');
check(ship.navNodes.filter((n) => n.layer === 'Bot Exits').length === 8 && ship.navNodes.some((n) => n.layer === 'Bot Party'), 'Bot Party and Bot Exits nodes');
let br = ready(doc, 'Battle Royale');
check(br.ok && br.notes.some((n) => /not on the ship/.test(n)), 'BR ready, with a note that the 2 ground spawns start on the ground');
rt = roundTrip(doc);
const layers = new Set();
const walk = (n) => { if (n.collisionLayer !== undefined && n.targetObjectIndex >= 0) layers.add(n.collisionLayer); n.children.forEach(walk); };
walk(rt.file.rootObject);
check(layers.has(1) && layers.has(8) && layers.has(4), 'the file has world (1), ship (8) and door (4) collision layers');
check(rt.file.aiNavNodes.filter((n) => n.layer === 'Bot Party').length === ship.navNodes.filter((n) => n.layer === 'Bot Party').length, 'nav tags written');
const party = rt.file.aiNavNodes.filter((n) => n.layer === 'Bot Party');
const cy = party.reduce((s, n) => s + n.position.y, 0) / party.length;
check(near(cy, ship.deckY), 'the ship centre (mean of Bot Party) is on the deck');

// an old project that only kept flag stands/bomb sites in base comes back editable
const old = { ...newDocument('old'), base: { flagSpawns: [{ features: 0, position: { x: 5, y: 0, z: 1 } }, { features: 0, position: { x: -5, y: 0, z: -1 } }], bombSites: [{ position: { x: 2, y: 0, z: 2 }, radius: 1 }] } };
delete old.flagStands; delete old.bombSites;
const nd = normaliseDocument(old);
check(nd.flagStands.length === 2 && nd.flagStands[0].team === 'team1' && near(nd.flagStands[0].position.x, -5) && nd.bombSites.length === 1, 'old projects: flag stands and bomb sites become editable');

// an official CTF and S&D map import with their objects
const cache = new URL('../../EV.IO-Custom-Server/map_cache/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
for (const [file, want] of [['HUT8Checkpoint_0.evmap', 'flags'], ['Depot_2.evmap', 'bombs']]) {
    if (!fs.existsSync(cache + file)) continue;
    const b = fs.readFileSync(cache + file);
    const d = importEvmap(readEvmap(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), { name: file }).doc;
    if (want === 'flags') check(d.flagStands.length === 2 && ready(d, 'Capture the Flag').ok, `${file}: 2 flag stands, CTF ready`);
    else check(d.bombSites.length === 3 && ready(d, 'Search and Destroy').ok, `${file}: 3 bomb sites, S&D ready`);
}

console.log(failures ? `${failures} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failures ? 1 : 0);
