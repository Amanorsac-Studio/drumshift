// ParameterCatalog — Appendix B of the DRUMSHIFT build specification.
// Stable IDs, ranges, defaults and text conversion. UI must bind by ID and
// never duplicate ranges/defaults. IDs are immutable after first release.

const db = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} dB`;
const pct = (v) => `${Math.round(v * 100)}%`;
const ms = (v) => `${v.toFixed(2)} ms`;
const msInt = (v) => `${Math.round(v)} ms`;
const hz = (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)} kHz` : `${Math.round(v)} Hz`);
const st = (v) => `${v > 0 ? '+' : ''}${Math.round(v)} st`;

export const LAYER_COUNT = 8;

const bool = (id, name, def, extra = {}) => ({
  id, name, type: 'bool', default: def, automatable: true,
  toText: (v) => (v ? extra.on || 'On' : extra.off || 'Off'), ...extra
});
const range = (id, name, min, max, def, toText, extra = {}) => ({
  id, name, type: 'float', min, max, default: def, automatable: true, toText, ...extra
});
const choice = (id, name, choices, def, extra = {}) => ({
  id, name, type: 'choice', choices, default: def, automatable: true,
  toText: (v) => v, ...extra
});

function layerParams(n) {
  return [
    bool(`layer${n}.enabled`, `Layer ${n} Enable`, true),
    range(`layer${n}.gain`, `Layer ${n} Gain`, -60, 12, 0, db),
    bool(`layer${n}.solo`, `Layer ${n} Solo`, false),
    bool(`layer${n}.mute`, `Layer ${n} Mute`, false),
    range(`layer${n}.tune`, `Layer ${n} Tune`, -12, 12, 0, st),
    bool(`layer${n}.phase`, `Layer ${n} Phase`, false, { on: 'Inverted', off: 'Normal' }),
    range(`layer${n}.attack`, `Layer ${n} Attack`, 0, 150, 0, msInt),
    range(`layer${n}.sustain`, `Layer ${n} Sustain`, 0, 1500, 1500, (v) => (v >= 1499.5 ? 'Full' : msInt(v))),
    range(`layer${n}.release`, `Layer ${n} Release`, 10, 2000, 450, msInt),
    range(`layer${n}.dynamics`, `Layer ${n} Dynamics`, 0, 1, 1, pct),
    range(`layer${n}.velocity`, `Layer ${n} Velocity`, -1, 1, 0, (v) => v.toFixed(2))
  ];
}

export const PARAMETERS = [
  bool('global.bypass', 'Bypass', false),
  choice('detect.profile', 'Source Profile',
    ['Kick', 'Snare', 'Tom', 'Floor Tom', 'Percussion', 'Custom'], 'Snare'),
  // Threshold: an absolute level gate in dBFS (the line on the scope).
  // Sensitivity: how readily a new hit is accepted on top of what is still
  // ringing (flams, rolls, ghost notes). Retrigger: hard minimum spacing.
  // Three separate stages of the detector — see Source/Engine/RealtimeDetector.h.
  range('detect.thresholdDb', 'Threshold', -60, 0, -36, (v) => `${v.toFixed(1)} dB`),
  range('detect.bleedReject', 'Bleed Reject', 0, 1, 0.72, pct),
  range('detect.sensitivity', 'Sensitivity', 0, 1, 0.5, pct),
  // Detection range: what the detector listens to. Fully open = bypass.
  range('detect.lowCut', 'Detect Low Cut', 20, 20000, 20, hz),
  range('detect.highCut', 'Detect High Cut', 20, 20000, 20000, hz),
  range('detect.retrigger', 'Retrigger', 0, 250, 35, msInt),
  choice('detect.mode', 'Mode', ['Studio', 'Live'], 'Studio'),
  choice('align.mode', 'Alignment', ['Transient', 'Phase', 'Manual'], 'Phase'),
  range('align.offset', 'Offset', -10, 10, 0, ms),
  bool('align.polarity', 'Polarity', false, { on: 'Inverted', off: 'Normal' }),
  range('dynamics.amount', 'Dynamics', 0, 1, 0.82, pct),
  range('mix.replace', 'Replace', 0, 1, 1.0, pct),
  range('input.gain', 'Input', -12, 12, 0, db),
  range('output.gain', 'Output', -24, 12, 0, db),
  ...Array.from({ length: LAYER_COUNT }, (_, i) => layerParams(i + 1)).flat()
];

const byId = new Map(PARAMETERS.map((p) => [p.id, p]));

export function getParam(id) {
  const p = byId.get(id);
  if (!p) throw new Error(`Unknown parameter id: ${id}`);
  return p;
}

export function clampParam(id, value) {
  const p = getParam(id);
  if (p.type === 'bool') return !!value;
  if (p.type === 'choice') return p.choices.includes(value) ? value : p.default;
  return Math.min(p.max, Math.max(p.min, Number(value)));
}

export function paramText(id, value) {
  return getParam(id).toText(clampParam(id, value));
}

// Normalized 0..1 <-> plain value conversion for host automation lanes.
export function normalize(id, value) {
  const p = getParam(id);
  if (p.type === 'bool') return value ? 1 : 0;
  if (p.type === 'choice') return p.choices.indexOf(value) / (p.choices.length - 1);
  return (clampParam(id, value) - p.min) / (p.max - p.min);
}

export function denormalize(id, n) {
  const p = getParam(id);
  const t = Math.min(1, Math.max(0, n));
  if (p.type === 'bool') return t >= 0.5;
  if (p.type === 'choice') return p.choices[Math.round(t * (p.choices.length - 1))];
  return p.min + t * (p.max - p.min);
}

export function defaultParameterValues() {
  const out = {};
  for (const p of PARAMETERS) out[p.id] = p.default;
  return out;
}
