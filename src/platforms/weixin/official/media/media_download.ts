import { downloadAndDecryptBuffer, downloadPlainCdnBuffer } from '../cdn/pic_decrypt.js';
import { getMimeFromFilename } from './mime.js';
import { maxVoiceBytes, silkToWav } from './silk_transcode.js';
import type { VoiceItem } from '../types.js';
import type { WeixinMessage } from '../types.js';
import { MessageItemType } from '../types.js';

const WEIXIN_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

export async function readWeixinVoice(voice: VoiceItem, cdn: string, signal: AbortSignal): Promise<Buffer> {
  const media = voice.media;
  if (!media?.aes_key || (!media.full_url && !media.encrypt_query_param)) throw new Error('Missing voice');
  const url = new URL(media.full_url || cdn);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid voice URL');
  const silk = await downloadAndDecryptBuffer(media.encrypt_query_param ?? '', media.aes_key, cdn, 'voice',
    media.full_url, { maxBytes: maxVoiceBytes, signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) });
  signal.throwIfAborted();
  const wav = await silkToWav(silk);
  if (!wav) throw new Error('Invalid recording');
  return wav;
}

export type WeixinInboundMediaOpts = {
  decryptedPicPath?: string;
  decryptedFilePath?: string;
  fileMediaType?: string;
  decryptedVideoPath?: string;
};

type SaveMediaFn = (
  buffer: Buffer,
  contentType?: string,
  subdir?: string,
  maxBytes?: number,
  originalFilename?: string,
) => Promise<{ path: string }>;

export async function downloadMediaFromItem(
  item: WeixinMessage['item_list'] extends (infer T)[] | undefined ? T : never,
  deps: {
    cdnBaseUrl: string;
    saveMedia: SaveMediaFn;
    label: string;
  },
): Promise<WeixinInboundMediaOpts> {
  const result: WeixinInboundMediaOpts = {};

  if (item.type === MessageItemType.IMAGE) {
    const img = item.image_item;
    if (!img?.media?.encrypt_query_param && !img?.media?.full_url) {
      return result;
    }
    const aesKeyBase64 = img.aeskey
      ? Buffer.from(img.aeskey, 'hex').toString('base64')
      : img.media?.aes_key;
    const buf = aesKeyBase64
      ? await downloadAndDecryptBuffer(
        img.media?.encrypt_query_param ?? '',
        aesKeyBase64,
        deps.cdnBaseUrl,
        `${deps.label} image`,
        img.media?.full_url,
      )
      : await downloadPlainCdnBuffer(
        img.media?.encrypt_query_param ?? '',
        deps.cdnBaseUrl,
        `${deps.label} image-plain`,
        img.media?.full_url,
      );
    const saved = await deps.saveMedia(buf, undefined, 'inbound', WEIXIN_MEDIA_MAX_BYTES);
    result.decryptedPicPath = saved.path;
    return result;
  }

  if (item.type === MessageItemType.FILE) {
    const fileItem = item.file_item;
    if ((!fileItem?.media?.encrypt_query_param && !fileItem?.media?.full_url) || !fileItem?.media?.aes_key) {
      return result;
    }
    const buf = await downloadAndDecryptBuffer(
      fileItem.media.encrypt_query_param ?? '',
      fileItem.media.aes_key,
      deps.cdnBaseUrl,
      `${deps.label} file`,
      fileItem.media.full_url,
    );
    const mime = getMimeFromFilename(fileItem.file_name ?? 'file.bin');
    const saved = await deps.saveMedia(
      buf,
      mime,
      'inbound',
      WEIXIN_MEDIA_MAX_BYTES,
      fileItem.file_name ?? undefined,
    );
    result.decryptedFilePath = saved.path;
    result.fileMediaType = mime;
    return result;
  }

  if (item.type === MessageItemType.VIDEO) {
    const videoItem = item.video_item;
    if ((!videoItem?.media?.encrypt_query_param && !videoItem?.media?.full_url) || !videoItem?.media?.aes_key) {
      return result;
    }
    const buf = await downloadAndDecryptBuffer(
      videoItem.media.encrypt_query_param ?? '',
      videoItem.media.aes_key,
      deps.cdnBaseUrl,
      `${deps.label} video`,
      videoItem.media.full_url,
    );
    const saved = await deps.saveMedia(buf, 'video/mp4', 'inbound', WEIXIN_MEDIA_MAX_BYTES);
    result.decryptedVideoPath = saved.path;
    return result;
  }

  return result;
}
