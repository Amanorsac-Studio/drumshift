// ParameterCatalog — Appendix B of the DRUMSHIFT build specification.
// Stable IDs, ranges, defaults and text conversion. UI must bind by ID and
// never duplicate ranges/defaults. IDs are immutable after first release.

const db = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} dB`;
const pct = (v) => `${Math.round(v * 100)}%`;
const ms = (v) => `${v.toFixed(2)} ms`;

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
    range(`layer${n}.pan`, `Layer ${n} Pan`, -1, 1, 0, (v) =>
      v === 0 ? 'C' : v < 0 ? `${Math.round(-v * 100)}L` : `${Math.round(v * 100)}R`),
    bool(`layer${n}.solo`, `Layer ${n} Solo`, false),
    bool(`layer${n}.mute`, `Layer ${n} Mute`, false)
  ];
}

export const PARAMETERS = [
  bool('global.bypass', 'Bypass', false),
  choice('detect.profile', 'Source Profile',
    ['Kick', 'Snare', 'Tom', 'Floor Tom', 'Percussion', 'Custom'], 'Snare'),
  range('detect.sensitivity', 'Sensitivity', 0, 1, 0.68, pct),
  range('detect.bleedReject', 'Bleed Reject', 0, 1, 0.72, pct),
  range('detect.ghostNotes', 'Ghost Notes', 0, 1, 0.45, pct),
  choice('detect.mode', 'Mode', ['Studio', 'Live'], 'Studio'),
  choice('align.mode', 'Alignment', ['Transient', 'Phase', 'Manual'], 'Phase'),
  range('align.offset', 'Offset', -10, 10, 0, ms),
  bool('align.polarity', 'Polarity', false, { on: 'Inverted', off: 'Normal' }),
  range('dynamics.amount', 'Dynamics', 0, 1, 0.82, pct),
  range('mix.replace', 'Replace', 0, 1, 0.68, pct),
  range('output.gain', 'Output', -24, 12, 0, db),
  ...layerParams(1), ...layerParams(2), ...layerParams(3), ...layerParams(4)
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
