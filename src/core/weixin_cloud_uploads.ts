import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { checkCloudImageBudget, CloudImageError, maxCloudImages, snapshotCloudImage, type CloudImage } from '../providers/codex/cloud_images.js';
import type { CloudSelection } from '../providers/codex/cloud_models.js';
import type { InboundTextEvent } from '../types/platform.js';

type Say = (zh: string, en: string) => string;
export interface UploadTarget extends CloudSelection {
  binding: string;
  account: string;
  n: number;
  threadId?: string;
  environmentId?: string;
  project?: string;
}
export interface CloudUpload extends UploadTarget {
  images: CloudImage[];
  prompt: string;
  code: string | null;
  expires: number;
}

export function cloudAccountLabel(identity: string, shared: boolean, say: Say) {
  const suffix = createHash('sha256').update(identity).digest('hex').slice(0, 8);
  if (shared) return say('共享账号 ', 'Shared account ') + suffix;
  let mask = '';
  try {
    const [, email] = JSON.parse(identity);
    if (typeof email === 'string' && /^[\w.+-]+@[\w.-]+$/u.test(email)) mask = email[0] + '***@' + email.split('@')[1] + ' ';
  } catch { /* Some logins have only an opaque member ID. */ }
  return say('登录账号 ', 'Signed-in account ') + mask + suffix;
}

// Without --env, Cloud resolves the GitHub project from origin at launch.
// Display only owner/repo and check it again at confirmation, never the raw URL.
export function cloudProject(cwd: string): string | null {
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd, timeout: 2000, maxBuffer: 8192, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = /^(?:https?:\/\/(?:[^/@\s]+@)?github\.com\/|(?:git@)?github\.com:|ssh:\/\/(?:git@)?(?:github\.com|ssh\.github\.com:443)\/)([a-z0-9_.-]+\/[a-z0-9_.-]+?)\/?$/iu.exec(remote);
    return match?.[1].replace(/\.git$/iu, '') || null;
  } catch { return null; }
}

export function uploadPreview(upload: CloudUpload, say: Say) {
  const count = upload.images.length;
  const destination = upload.n
    ? say('云端会话 #', 'Cloud #') + upload.n + ' · ' + upload.threadId
    : say('新建云端会话 · ', 'New Cloud session · ') + (upload.environmentId ?? upload.project);
  const summary = [upload.account, destination,
    say('已暂存 ' + count + ' 张截图，尚未上传。', count + (count === 1 ? ' image' : ' images') + ' staged locally. Nothing uploaded.')];
  if (upload.model || upload.effort) {
    summary.push(say('云端会保留 ', 'Cloud saves ') + [upload.model, upload.effort].filter(Boolean).join(' · '));
  }
  if (upload.prompt.trim()) {
    const preview = [...upload.prompt.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()];
    summary.push(say('说明 · ', 'Prompt · ') + preview.slice(0, 120).join('') + (preview.length > 120 ? '…' : ''));
  }
  if (!count) summary.push(say('请发送静态 PNG 或 JPEG 截图。', 'Send a static PNG or JPEG screenshot.'));
  else if (!upload.code) summary.push(say('请再发送文字说明。', 'Send the accompanying text prompt.'));
  else summary.push(say('核对目标后发送 ', 'Check the destination, then send ') + '/cl -ok ' + upload.code);
  summary.push(say('5 分钟后失效。取消用 /cl -x。', 'Expires after 5 minutes. Cancel with /cl -x.'));
  return summary.join('\n');
}

// Only an interruption marker survives a restart (in the sessions database).
// Never persist draft image bytes, prompt text or consent codes.
export class WeixinCloudUploads {
  private readonly drafts = new Map<string, { upload: CloudUpload; timer: NodeJS.Timeout }>();
  private readonly inbound: string;
  constructor(stateDir: string, botId: string | null) {
    const base = path.resolve(stateDir, 'weixin', 'inbound');
    this.inbound = path.resolve(base, botId ?? '');
    if (path.dirname(this.inbound) !== base) this.inbound = '';
  }

  get(scope: string, binding: string | null): CloudUpload | null {
    const draft = this.drafts.get(scope);
    if (!draft) return null;
    if (draft.upload.binding !== binding || draft.upload.expires <= Date.now()) {
      this.clear(scope);
      return null;
    }
    return draft.upload;
  }

  stage(scope: string, target: UploadTarget, event: InboundTextEvent, prompt: string, previous?: CloudUpload | null) {
    const wx = event.metadata?.weixin as { attachmentCount?: number; attachmentErrors?: unknown[] };
    const attachments = event.attachments ?? [];
    const images = previous?.images.slice() ?? [];
    if (wx?.attachmentErrors?.length || (wx?.attachmentCount != null && wx.attachmentCount !== attachments.length)
      || attachments.some(file => file.kind !== 'image')) throw new CloudImageError();
    if (images.length + attachments.length > maxCloudImages) throw new CloudImageError('image_limit');
    for (const file of attachments) {
      images.push(snapshotCloudImage(this.inbound, file.localPath));
      checkCloudImageBudget(images, prompt);
    }
    const text = prompt.trim() ? prompt : previous?.prompt ?? '';
    checkCloudImageBudget(images, text);
    const ttl = 5 * 60_000;
    const upload: CloudUpload = { ...target, images, prompt: text, expires: Date.now() + ttl,
      code: images.length && text.trim() ? randomBytes(4).toString('hex') : null };
    const old = this.drafts.get(scope);
    if (old) clearTimeout(old.timer);
    this.drafts.set(scope, { upload, timer: setTimeout(() => this.clear(scope), ttl).unref() });
    return upload;
  }

  clear(scope: string) {
    const entry = this.drafts.get(scope);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.drafts.delete(scope);
  }

  close() {
    for (const scope of this.drafts.keys()) this.clear(scope);
  }
}
