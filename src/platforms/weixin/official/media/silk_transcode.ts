const SILK_SAMPLE_RATE = 24_000;
export const maxVoiceMs = 60_000;
export const maxVoiceBytes = 512 * 1024;

// Tencent SILK uses a one-byte prefix followed by length-prefixed 20ms
// packets. Bound both the work passed to the WASM decoder and its PCM output.
function validPackets(data: Buffer): boolean {
  if (!data.length || data.length > maxVoiceBytes) return false;
  let offset = data[0] === 2 ? 1 : 0;
  if (data.toString('latin1', offset, offset + 9) !== '#!SILK_V3') return false;
  offset += 9;
  let frames = 0;
  while (offset + 2 <= data.length) {
    const size = data.readInt16LE(offset);
    offset += 2;
    if (size === -1) break;
    if (size <= 0 || size > 1250 || ++frames > maxVoiceMs / 20) return false;
    offset += size;
  }
  return offset === data.length && frames > 0;
}

function pcmBytesToWav(pcm: Uint8Array, sampleRate: number): Buffer {
  const pcmBytes = pcm.byteLength;
  const totalSize = 44 + pcmBytes;
  const buf = Buffer.allocUnsafe(totalSize);
  let offset = 0;

  buf.write('RIFF', offset);
  offset += 4;
  buf.writeUInt32LE(totalSize - 8, offset);
  offset += 4;
  buf.write('WAVE', offset);
  offset += 4;

  buf.write('fmt ', offset);
  offset += 4;
  buf.writeUInt32LE(16, offset);
  offset += 4;
  buf.writeUInt16LE(1, offset);
  offset += 2;
  buf.writeUInt16LE(1, offset);
  offset += 2;
  buf.writeUInt32LE(sampleRate, offset);
  offset += 4;
  buf.writeUInt32LE(sampleRate * 2, offset);
  offset += 4;
  buf.writeUInt16LE(2, offset);
  offset += 2;
  buf.writeUInt16LE(16, offset);
  offset += 2;

  buf.write('data', offset);
  offset += 4;
  buf.writeUInt32LE(pcmBytes, offset);
  offset += 4;

  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(buf, offset);
  return buf;
}

export async function silkToWav(silkBuf: Buffer): Promise<Buffer | null> {
  try {
    if (!validPackets(silkBuf)) return null;
    const { decode } = await import('silk-wasm');
    const result = await decode(silkBuf, SILK_SAMPLE_RATE);
    if (!result.data.byteLength || result.data.byteLength % 2
      || result.data.byteLength > maxVoiceMs / 1000 * SILK_SAMPLE_RATE * 2) return null;
    return pcmBytesToWav(result.data, SILK_SAMPLE_RATE);
  } catch {
    return null;
  }
}
