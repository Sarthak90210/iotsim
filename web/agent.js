import { CATALOG, KINDS, holeAt } from './parts/index.js';
import { isEsp32 } from './firmware.js';

const loaded = {
  circuit: () => import('./agent-circuit.js'),
  projects: () => import('./agent-projects.js'),
  controls: () => import('./agent-controls.js')
};
const BINARY_STATE_KEYS = new Set(['frame', 'px', 'cgram', 'pins', 'fault']);
const SENSITIVE_STATE_RE = /(?:password|secret|token|cookie|auth|path|file|html|script|code|exec|eval|ws|socket)/i;
const partRefs = new WeakMap();
let partGen = 0;

function partToken(spec) {
  let id = partRefs.get(spec);
  if (id === undefined) { id = ++partGen; partRefs.set(spec, id); }
  return id;
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function flashIdentity(ctx, requestedBoards = []) {
  const parts = Array.isArray(ctx.data?.scene?.parts) ? ctx.data.scene.parts : [];
  const list = [];
  for (const requested of Array.isArray(requestedBoards) ? requestedBoards : []) {
    const boardId = typeof requested === 'string' && requested ? requested : (ctx.active || '');
    const spec = parts.find(p => p?.id === boardId) || null;
    const token = spec ? partToken(spec) : null;
    const flashEntry = boardId && ctx.data?.flash ? (ctx.data.flash[boardId] ?? null) : null;
    const digest = await sha256Hex(JSON.stringify([
      ctx.project,
      boardId,
      spec ? [spec.kind, Boolean(spec.props?.firmware), token] : null,
      flashEntry,
    ]));
    list.push({ requested: typeof requested === 'string' ? requested : null, boardId, digest });
  }
  return { project: ctx.project, boards: list };
}

function compactPart(p) {
  return { id:p.id, kind:p.kind, name:p.name, pose:p.pose, schematic:p.schematic };
}
function compactState(p) {
  const out = {};
  for (const [k, v] of Object.entries(p || {})) {
    if (BINARY_STATE_KEYS.has(k) || SENSITIVE_STATE_RE.test(k)) continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else if (typeof v === 'string' && v.length <= 128) out[k] = v;
    else if (Array.isArray(v) && v.length <= 32 && v.every(x => typeof x === 'number' || typeof x === 'boolean' || (typeof x === 'string' && x.length <= 32))) out[k] = v;
  }
  return out;
}
function isProgrammable(p) {
  if (!p) return false;
  if (isEsp32(p.kind)) return true;
  return Boolean(CATALOG[p.kind]?.params?.firmware && p.props?.firmware === true);
}
function resource(ctx, {section, board}) {
  const {parts,wires,plugs=[]}=ctx.data.scene;
  switch(section) {
    case 'circuit': return {parts:parts.map(compactPart),wires,plugs};
    case 'schematic': return window.labSchematic?.getState() ?? {parts:parts.map(compactPart),wires};
    case 'state': return {mode:ctx.mode,clock:document.getElementById('clock').textContent,
      parts: Object.entries(ctx.state).slice(0,100).map(([id,p])=>({id,pins:p.pins,...compactState(p)}))};
    case 'diagnostics': return {faults:ctx.faults.slice(-40),warnings:ctx.warnings.slice(-40),
      builds:parts.filter(isProgrammable).map(p=>p.id).map(id=>({id,state:ctx.builds[id]?.state,reason:ctx.builds[id]?.why}))};
    case 'firmware': {
      if (!parts.some(p=>p.id===board && isProgrammable(p))) throw Error('Choose a programmable board.');
      const c=ctx.data.code[board];
      if (!c || c.lang==='file') throw Error('Only workspace sketch text can be read.');
      return {board,language:c.lang,source:c.lang==='python'?c.python:c.source};
    }
    default: throw Error('Unknown workspace resource.');
  }
}

export function registerAgent(ctx) {
  ctx.knownKinds = new Set(Object.keys(KINDS));
  ctx.catalog = CATALOG;
  ctx.holeAt = holeAt;
  const identity = () => ({project:ctx.project, version:ctx.revision()});
  window.benchAgent.listen(async ({tool,args={},preview,expected,expectedFlash})=>{
    if(ctx.elsewhere) throw Error('The simulator is in use in another window. Choose "Use it here" in this one first.');
    if(!ctx.project || !ctx.ready()) throw Error('Wait for the simulator to finish connecting.');
    if(tool==='identity') return identity();
    if(tool==='flash_identity') return flashIdentity(ctx, args.boards);
    if(tool==='catalog') return Object.entries(KINDS).map(([kind,k])=>({
      kind,name:k.name,group:k.group,note:k.note,pins:k.pins,params:k.params,control:k.control,
      presets:k.presets,grams:k.grams,leftCount:k.leftCount,
      paramKeys:Object.keys(k.params||{}),hasFirmware:Boolean(isEsp32(kind)||k.params?.firmware),
    }));
    const check = () => {
      if(expected && (expected.project!==ctx.project || expected.version!==ctx.revision()))
        throw Error('The bench changed. Inspect it again and request a fresh preview.');
    };
    check();
    if(tool==='resource') return resource(ctx,args);
    const key = tool==='edit_circuit' ? 'circuit' : ['control_simulation','control_view','read_measurements'].includes(tool)?'controls':'projects';
    const mod=await loaded[key]();
    const isSchematicMutation = tool==='control_view' && args.action?.type==='schematic' && (args.action.op==='label_net' || args.action.op==='fold_net');
    const protect=!preview && (['manage_project','edit_circuit','build_and_run'].includes(tool) || isSchematicMutation);
    const projectModule=protect ? await loaded.projects() : null;
    check();
    if(!preview && expectedFlash !== undefined){
      const requested = Array.isArray(expectedFlash?.boards) ? expectedFlash.boards.map(b=>b.requested) : [];
      const currentFlash = await flashIdentity(ctx, requested);
      if(JSON.stringify(currentFlash) !== JSON.stringify(expectedFlash))
        throw Error('Saved flash data or board identity changed. Preview erase_flash again before confirming.');
    }
    if(ctx.bench.drag || ctx.bench.wireFrom) throw Error('Finish the current drag or wire before issuing a command.');
    if(ctx.conflict() && !preview && !['list_projects','inspect_project','read_measurements'].includes(tool))
      throw Error('Resolve the project save conflict in ESP32 Bench first.');
    // A checkpoint has what the boards stored until now.
    if(projectModule) { await ctx.flushFlash?.(); check(); }
    const checkpointId=projectModule?.checkpoint(ctx);
    let value;
    if(key==='circuit') value=await mod.editCircuit(ctx,{operations:args.operations},preview);
    else if(key==="controls") {const {project,...input}=args; value=await mod.control(ctx,tool,input,preview);}
    else if(tool==="list_projects" && args.allowedProjects){
      const {allowedProjects,...input}=args;
      const limited=Object.create(ctx);
      limited.get=async path=>{const rows=await ctx.get(path);return path==="/api/projects"?rows.filter(n=>allowedProjects.includes(n)):rows;};
      value=await mod.projectAction(limited,tool,input,preview);
    }
    else value=await mod.projectAction(ctx,tool,args,preview);
    if (!preview && tool==='edit_circuit' && document.querySelector('#wiring')?.open) {
      window.labSchematic?.close(); window.labSchematic?.open();
    }
    const savedId=value.checkpointId || checkpointId;
    return { ...identity(), value, ...(typeof savedId==='string' ? {checkpointId:savedId} : {}) };
  });
}
