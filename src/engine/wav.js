// Bounded WAV parsing and encoding — spec §6.2 and §17. Validates headers,
// sizes, channels and sample rates before allocation; rejects malformed data
// with recoverable errors, never a crash.

const MAX_CHANNELS = 8;
const MAX_SAMPLE_RATE = 384000;
const MAX_DATA_BYTES = 512 * 1024 * 1024;

export function decodeWav(buffer) {
  const bytes = buffer instanceof ArrayBuffer ? new DataView(buffer) : new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const err = (reason) => ({ ok: false, reason });
  if (bytes.byteLength < 44) return err('too-short');
  if (bytes.getUint32(0, false) !== 0x52494646) return err('not-riff');     // RIFF
  if (bytes.getUint32(8, false) !== 0x57415645) return err('not-wave');     // WAVE

  let pos = 12, fmt = null, dataOffset = -1, dataSize = 0;
  while (pos + 8 <= bytes.byteLength) {
    const id = bytes.getUint32(pos, false);
    const size = bytes.getUint32(pos + 4, true);
    if (size > bytes.byteLength - pos - 8 && id !== 0x64617461) return err('chunk-overflow');
    if (id === 0x666d7420) { // fmt
      if (size < 16) return err('bad-fmt');
      fmt = {
        format: bytes.getUint16(pos + 8, true),
        channels: bytes.getUint16(pos + 10, true),
        sampleRate: bytes.getUint32(pos + 12, true),
        bitsPerSample: bytes.getUint16(pos + 22, true)
      };
    } else if (id === 0x64617461) { // data
      dataOffset = pos + 8;
      dataSize = Math.min(size, bytes.byteLength - dataOffset);
    }
    pos += 8 + size + (size & 1);
  }
  if (!fmt || dataOffset < 0) return err('missing-chunks');
  if (fmt.channels < 1 || fmt.channels > MAX_CHANNELS) return err('bad-channels');
  if (fmt.sampleRate < 8000 || fmt.sampleRate > MAX_SAMPLE_RATE) return err('bad-sample-rate');
  if (dataSize > MAX_DATA_BYTES) return err('too-large');
  const bytesPer = fmt.bitsPerSample / 8;
  if (![1, 2, 3, 4].includes(bytesPer)) return err('bad-bit-depth');
  const isFloat = fmt.format === 3;
  if (fmt.format !== 1 && !isFloat) return err('unsupported-format');

  const frames = Math.floor(dataSize / (bytesPer * fmt.channels));
  const mono = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let acc = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const o = dataOffset + (f * fmt.channels + c) * bytesPer;
      let v = 0;
      if (isFloat && bytesPer === 4) v = bytes.getFloat32(o, true);
      else if (bytesPer === 2) v = bytes.getInt16(o, true) / 32768;
      else if (bytesPer === 3) {
        const b = (bytes.getUint8(o) | (bytes.getUint8(o + 1) << 8) | (bytes.getUint8(o + 2) << 16));
        v = (b > 0x7fffff ? b - 0x1000000 : b) / 8388608;
      } else if (bytesPer === 1) v = (bytes.getUint8(o) - 128) / 128;
      else if (bytesPer === 4) v = bytes.getInt32(o, true) / 2147483648;
      acc += v;
    }
    mono[f] = acc / fmt.channels;
  }
  return { ok: true, sampleRate: fmt.sampleRate, channels: fmt.channels, samples: mono };
}

export function encodeWav16(mono, sampleRate) {
  const n = mono.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); ws(8, 'WAVE');
  ws(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  ws(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.min(1, Math.max(-1, mono[i]));
    v.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return new Uint8Array(buf);
}
