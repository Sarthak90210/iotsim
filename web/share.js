// A project as one file: to hand in, to send to a friend or to keep somewhere else.
import { validateAndCloneProjectData } from './agent-projects.js';
import { KINDS } from './parts/index.js';
import { downloadBlob } from './schematic-export.js';

const LARGEST = 4 << 20, plain = value => JSON.parse(JSON.stringify(value));
/// Everything but the paths of this computer and what the sketches saved in their boards, which can be passwords.
export function projectFile(name, data) {
  const { scene, code = {}, probes, guide } = plain(data);
  for (const c of Object.values(code)) { delete c.path; if (c.lang === 'file') c.lang = 'arduino'; }
  return JSON.stringify({ bench: 1, name, data: { scene, code, ...(probes !== undefined && { probes }), ...(guide && { guide }) } }, null, 1);
}
export const saveProjectFile = (name, data) => downloadBlob(new Blob([projectFile(name, data)], { type: 'application/json' }), `${name}.bench.json`);
/// Reads such a file, or the project.json of a project folder. Nothing in it is trusted: it is checked like a
/// project that an AI sends, and a mistake is explained.
export async function readProjectFile(file) {
  if (file.size > LARGEST) throw Error(`${file.name} is too large for a project.`);
  let raw; try { raw = JSON.parse(await file.text()); } catch { throw Error(`${file.name} is not a project file.`); }
  if (raw?.bench !== undefined && raw.bench !== 1) throw Error(`${file.name} was made by a newer ESP32 Bench.`);
  const data = raw?.bench ? raw.data : raw; if (!data?.scene) throw Error(`${file.name} is not a project file.`);
  delete data.flash; for (const c of Object.values(data.code ?? {})) if (c && typeof c === 'object') { delete c.path; if (c.lang === 'file') c.lang = 'arduino'; }
  return { name: String(raw.bench ? raw.name : file.name.replace(/(\.bench)?\.json$/i, '')), data: validateAndCloneProjectData(data, { knownKinds: new Set(Object.keys(KINDS)) }) };
}
/// Lets the user pick a file, or null.
export const pickFile = () => new Promise(done => { const i = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json' }); i.onchange = () => done(i.files[0] ?? null); i.oncancel = () => done(null); i.click(); });
/// A project file dropped anywhere on the page is opened. Other files are ignored instead of replacing the page.
export function whenDropped(run) {
  addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  addEventListener('drop', e => { const f = e.dataTransfer?.files[0]; if (!f) return; e.preventDefault(); if (/\.json$/i.test(f.name)) run(f); });
}
