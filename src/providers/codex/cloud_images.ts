import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveFfmpegPath } from '../../core/media_tool_paths.js';

export interface CloudImage {
  format: 'png' | 'jpeg';
  data: Buffer;
}

export const maxCloudImages = 4;
// Codex 0.180.0 cloud-client/src/turns.rs checks the entire protobuf message.
// Leave space for thread/message IDs, field lengths and turn options.
const messageBudget = 4 * 1024 * 1024 - 256 * 1024 - 8192;
const sourceLimit = Math.floor(messageBudget / 4) * 3;

export class CloudImageError extends Error {
  constructor(readonly code: 'image' | 'image_limit' = 'image') {
    super('Cloud screenshot validation failed');
  }
}

export function checkCloudImageBudget(images: readonly CloudImage[], prompt: string) {
  let total = Buffer.byteLength(prompt);
  if (images.length > maxCloudImages) throw new CloudImageError('image_limit');
  for (const image of images) {
    if (!['png', 'jpeg'].includes(image.format) || !Buffer.isBuffer(image.data)) throw new CloudImageError();
    total += 4 * Math.ceil(image.data.length / 3) + ('data:image/' + image.format + ';base64,').length;
  }
  if (total > messageBudget) throw new CloudImageError('image_limit');
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
function identify(data: Buffer): CloudImage['format'] {
  // WeChat downloads can be .bin, so do not rely on the filename or MIME hint.
  if (data.subarray(0, 8).equals(pngSignature)) {
    for (let pos = 8; pos + 12 <= data.length;) {
      const type = data.toString('latin1', pos + 4, pos + 8);
      if ((pos === 8 && type !== 'IHDR') || ['acTL', 'fcTL', 'fdAT'].includes(type)) throw new CloudImageError();
      pos += data.readUInt32BE(pos) + 12;
      if (type === 'IEND' && pos === data.length) return 'png';
    }
  }
  if (data.length >= 4 && data.readUInt16BE(0) === 0xffd8) {
    // Skip APP segments (EXIF may contain its own JPEG thumbnail). Reject
    // multi-picture containers and data trailing the main image.
    for (let pos = 2; pos + 4 <= data.length && data[pos] === 0xff;) {
      while (data[pos] === 0xff) ++pos;
      const marker = data[pos++];
      if (pos + 2 > data.length) break;
      const size = data.readUInt16BE(pos);
      if (size < 2 || (marker === 0xe2 && data.toString('latin1', pos + 2, pos + 6) === 'MPF\0')) break;
      pos += size;
      if (marker === 0xda) {
        if (data.indexOf(Buffer.from([0xff, 0xd9]), pos) === data.length - 2) return 'jpeg';
        break;
      }
    }
  }
  throw new CloudImageError();
}

// Capture a bounded snapshot from the bot's inbound directory before showing
// consent. Never pass a caller-supplied path to the Cloud CLI.
export function snapshotCloudImage(inbound: string, file: string): CloudImage {
  if (!path.isAbsolute(file) || path.dirname(file) !== inbound || !lstatSync(inbound).isDirectory()
    || path.dirname(realpathSync(file)) !== realpathSync(inbound)) throw new CloudImageError();
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new CloudImageError();
  if (stat.size > sourceLimit) throw new CloudImageError('image_limit');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || !opened.isFile()) throw new CloudImageError();
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const size = readSync(fd, data, offset, data.length - offset, null);
      if (!size) throw new CloudImageError();
      offset += size;
    }
    return { format: identify(data), data };
  } finally { closeSync(fd); }
}

// Decode as one explicitly selected codec, strip metadata and cap the long
// side at the CLI's 2048px default. This also bounds the actual encoded input.
async function normalizeImage({ format, data }: CloudImage, signal: AbortSignal): Promise<CloudImage> {
  const codec = format === 'jpeg' ? 'mjpeg' : 'png';
  const args = ['-hide_banner', '-v', 'error', '-xerror', '-nostdin', '-max_alloc', '134217728',
    '-threads', '1', '-protocol_whitelist', 'pipe', '-f', 'image2pipe', '-c:v', codec,
    '-max_pixels', '20000000', '-err_detect', 'explode', '-i', 'pipe:0', '-frames:v', '1',
    '-vf', "scale=w='min(2048,iw)':h='min(2048,ih)':force_original_aspect_ratio=decrease",
    '-map_metadata', '-1', '-threads', '1', '-c:v', codec, '-q:v', '2', '-f', 'image2pipe', 'pipe:1'];
  return new Promise((resolve, reject) => {
    const child = execFile(resolveFfmpegPath(), args, {
      encoding: 'buffer', timeout: 12_000, maxBuffer: sourceLimit, windowsHide: true, signal,
    }, (err, output, diagnostics) => {
      if (err || diagnostics.length || !output.length) {
        reject(new CloudImageError(err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'image_limit' : 'image'));
      } else resolve({ format, data: output });
    });
    child.stdin.on('error', () => reject(new CloudImageError()));
    child.stdin.end(data);
  });
}

export async function prepareCloudImages(images: readonly CloudImage[], prompt: string, signal: AbortSignal) {
  checkCloudImageBudget(images, prompt);
  const result: CloudImage[] = [];
  for (const image of images) {
    signal.throwIfAborted();
    result.push(await normalizeImage(image, signal));
    checkCloudImageBudget(result, prompt);
  }
  return result;
}

// The service lock is held before startup. Only remove private, bridge-owned
// staging directories left by an abrupt process exit, never inbound originals.
export function cleanCloudImageFiles(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new CloudImageError();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^turn-[a-zA-Z0-9]{6}$/u.test(entry.name)) {
      rmSync(path.join(root, entry.name), { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export function stageCloudImages(root: string, images: readonly CloudImage[], prompt: string) {
  checkCloudImageBudget(images, prompt);
  if (!path.isAbsolute(root) || root.includes(',') || !lstatSync(root).isDirectory()) throw new CloudImageError();
  const dir = mkdtempSync(path.join(root, 'turn-'));
  const dispose = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  try {
    const files = images.map(({ format, data }, index) => {
      if (identify(data) !== format) throw new CloudImageError();
      const file = path.join(dir, String(index) + '.' + format);
      writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
      return file;
    });
    return { files, dispose };
  } catch (error) { dispose(); throw error; }
}
