// State schema, migrations and undo — spec §11.2. Versioned serialization;
// unknown future fields ignored safely; missing required fields produce a
// recoverable error, not a crash. Undo groups cover Learn Source, multi-hit
// edits, sample replacement, layer mapping and preset load.

import { defaultParameterValues, clampParam } from './params.js';
import { SHAPE_DEFAULTS } from './shape.js';

const cloneShape = () => JSON.parse(JSON.stringify(SHAPE_DEFAULTS));

export const SCHEMA_VERSION = 2;

export function createDefaultState() {
  return {
    meta: {
      schemaVersion: SCHEMA_VERSION,
      productVersion: '0.2.0',
      presetId: 'init',
      created: null, modified: null
    },
    parameters: defaultParameterValues(),
    detector: { profile: 'Snare', fingerprint: null, detectorRevision: 0 },
    events: [],     // manual decisions/offsets keyed by stable event IDs
    layers: [],     // layer content references and mapping
    shape: cloneShape(),
    focus: { enabled: false, hz: 62, width: 24 },
    ui: { tab: 'DETECT', zoom: 1, selected: null },
    content: {}
  };
}

export function serialize(state) {
  return JSON.stringify(state);
}

/**
 * Deserialize with migration. Returns {ok, state} or {ok:false, reason}.
 */
export function deserialize(json) {
  let raw;
  try { raw = JSON.parse(json); } catch {
    return { ok: false, reason: 'parse-error' };
  }
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'not-object' };
  const version = raw?.meta?.schemaVersion ?? raw?.schemaVersion ?? 0;
  let migrated = raw;
  try {
    if (version < 1) migrated = migrateV0(migrated);
    if (version < 2) migrated = migrateV1(migrated);
  } catch {
    return { ok: false, reason: 'migration-failed' };
  }
  const def = createDefaultState();
  // Merge: defaults fill missing required fields; unknown extra fields ignored
  // by consumers (kept intact for forward compatibility on round-trip).
  const state = {
    ...def, ...migrated,
    meta: { ...def.meta, ...migrated.meta, schemaVersion: SCHEMA_VERSION },
    parameters: { ...def.parameters },
    detector: { ...def.detector, ...migrated.detector },
    shape: mergeShape(def.shape, migrated.shape),
    focus: { ...def.focus, ...migrated.focus },
    ui: { ...def.ui, ...migrated.ui }
  };
  for (const [id, v] of Object.entries(migrated.parameters || {})) {
    if (id in def.parameters) state.parameters[id] = clampParam(id, v);
  }
  if (!Array.isArray(state.events)) state.events = [];
  if (!Array.isArray(state.layers)) state.layers = [];
  return { ok: true, state };
}

// v0: pre-release flat mock format {sensitivity, bleed, ghost, replace, ...}.
function migrateV0(raw) {
  const params = {};
  if (typeof raw.sensitivity === 'number') params['detect.thresholdDb'] = -60 * raw.sensitivity / 100;
  if (typeof raw.bleed === 'number') params['detect.bleedReject'] = raw.bleed / 100;
  if (typeof raw.ghost === 'number') params['detect.sensitivity'] = raw.ghost / 100;
  if (typeof raw.replace === 'number') params['mix.replace'] = raw.replace / 100;
  if (typeof raw.dynamics === 'number') params['dynamics.amount'] = raw.dynamics / 100;
  return {
    meta: { schemaVersion: 1 },
    parameters: params,
    detector: { profile: raw.profile ? title(raw.profile) : 'Snare' },
    events: raw.events || [],
    layers: raw.layers || [],
    ui: { tab: raw.tab || 'DETECT' }
  };
}

// v1 → v2: events gained manualEdit flag and velocityNorm.
function migrateV1(raw) {
  const events = (raw.events || []).map((e) => ({
    manualEdit: e.manualEdit ?? (e.decision === 'forced' || e.classification === 'manual'),
    velocityNorm: e.velocityNorm ?? (e.velocity ?? 100) / 127,
    manualOffset: e.manualOffset ?? 0,
    ...e
  }));
  return { ...raw, events, meta: { ...raw.meta, schemaVersion: 2 } };
}

const title = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

function mergeShape(def, raw) {
  if (!raw || typeof raw !== 'object') return def;
  const out = { ...def, ...raw };
  for (const k of ['transient', 'tone', 'saturation', 'filter', 'output']) {
    out[k] = { ...def[k], ...(raw[k] || {}) };
  }
  return out;
}

// --- Undo ------------------------------------------------------------------

export class UndoStack {
  constructor(limit = 100) { this.past = []; this.future = []; this.limit = limit; }
  push(label, snapshotJson) {
    this.past.push({ label, snapshot: snapshotJson });
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
  }
  undo(currentJson) {
    const entry = this.past.pop();
    if (!entry) return null;
    this.future.push({ label: entry.label, snapshot: currentJson });
    return entry;
  }
  redo(currentJson) {
    const entry = this.future.pop();
    if (!entry) return null;
    this.past.push({ label: entry.label, snapshot: currentJson });
    return entry;
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
}
