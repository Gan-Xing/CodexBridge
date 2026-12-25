import type { listCloudModels, readCloudThreadSettings } from '../providers/codex/cloud_directory.js';
import type { CloudModel, CloudSelection, CloudThreadSettings } from '../providers/codex/cloud_models.js';
import type { inspectCloudExec } from '../providers/codex/cli_capabilities.js';

type Say = (zh: string, en: string) => string;
type Flags = Awaited<ReturnType<typeof inspectCloudExec>>;
export interface CloudModelDirectory {
  models?: typeof listCloudModels;
  settings?: typeof readCloudThreadSettings;
}

export function bindCloudModels(directory: CloudModelDirectory | undefined, login?: { authPath: string; identity: string }) {
  // Shared-host authorization does not grant access to the host's account directory.
  if (!login || !directory?.models || !directory.settings) return null;
  const account = { authPath: login.authPath, expectedIdentity: login.identity };
  return {
    models: (signal: AbortSignal) => directory.models({ ...account, signal }),
    settings: (threadId: string, signal: AbortSignal) => directory.settings({ ...account, threadId, signal }),
  };
}

type Reader = NonNullable<ReturnType<typeof bindCloudModels>>;

export function modelLoginHint(say: Say) {
  return say('请先用 /lg -c 登录个人账号，再用 /ms -c 查看云端模型。',
    'Use /lg -c to sign in to your own account, then /ms -c for Cloud models.');
}

export function modelUsage(say: Say) {
  return say('用 /ms -c 查看模型。新建用 /nc -m <模型> [-r <强度>] <任务>。已有会话用 /cl -q -r <强度> <任务>。云端会保留设置。',
    'List models with /ms -c. Start with /nc -m <model> [-r <effort>] <task>. Resume with /cl -q -r <effort> <task>. Cloud saves these settings on the thread.');
}

export function modelReadError(error: unknown, say: Say) {
  if ((error as {code?: string})?.code === 'auth') return modelLoginHint(say);
  return say('无法核对云端模型或设置。请检查登录和连接，再用 /ms -c 或 /m -c 重试。',
    'Unable to verify Cloud model settings. Check the login and connection, then try /ms -c or /m -c.');
}

function formatModel(model: CloudModel, say: Say) {
  return [model.model, model.efforts.join('/'), model.images ? say('可读图', 'images') : say('仅文字', 'text only'),
    model.isDefault ? say('默认', 'default') : ''].filter(Boolean).join(' · ');
}

export function formatCatalog(models: CloudModel[], cli: Flags, say: Say): string {
  if (!models.length) return say('当前账号没有可用的云端模型。', 'No Cloud models are available for this account.');
  const lines = [
    say('当前账号的云端模型', 'Cloud models for this account'),
    ...models.map(m => formatModel(m, say)),
    modelUsage(say),
  ];
  const missing = [!cli.cloudModel && '--model', !cli.cloudEffort && '--effort', !cli.cloudResumeEffort && 'resume --effort'].filter(Boolean);
  if (missing.length) lines.push(say('当前 CLI 缺少 ', 'This CLI lacks ') + missing.join(', '));
  return lines.join('\n');
}

function settingsLabel(settings: CloudSelection | CloudThreadSettings, say: Say) {
  return [settings.model, settings.effort && say('推理强度 ', 'effort ') + settings.effort].filter(Boolean).join(' · ');
}

export function formatSettings(n: number, settings: CloudThreadSettings, say: Say) {
  return say('云端会话 #', 'Cloud #') + n + ' · ' + settingsLabel(settings, say) + '\n' + modelUsage(say);
}

export async function validateCloudSelection(reader: Reader, options: CloudSelection,
  threadId: string | null, images: boolean, signal: AbortSignal, say: Say) {
  const catalog = await reader.models(signal);
  signal.throwIfAborted();
  // On resume the server owns the model. Read the exact target immediately
  // before launch. Never infer it from the local model or the last request.
  const model = threadId ? (await reader.settings(threadId, signal)).model : options.model;
  const item = catalog.find(entry => entry.model === model);
  if (!item) return say('当前账号的云端目录里没有这个模型。请用 /ms -c 重新选择。',
    'This model is unavailable for the current account. Choose one with /ms -c.');
  if (options.effort && !item.efforts.includes(options.effort)) {
    return say('该模型可选的推理强度为 ', 'Available reasoning efforts for this model are ') + item.efforts.join(', ');
  }
  if (images && !item.images) return say('该模型不接收图片。请用 /ms -c 选择可读图的模型。', 'This model accepts text only. Use /ms -c for an image-capable model.');
  return null;
}

export async function selectionReceipt(reader: Reader, options: CloudSelection, threadId: string, signal: AbortSignal, say: Say) {
  try {
    const saved = await reader.settings(threadId, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    const differs = (options.model && saved.model !== options.model) || (options.effort && saved.effort !== options.effort);
    return (differs ? say('回读与请求不一致。云端当前设置为 ', 'Settings differ from the request. Cloud currently reports ')
      : say('云端会话已保留 ', 'Cloud thread saved ')) + settingsLabel(saved, say);
  } catch {
    return say('任务已完成。云端会保留设置，本次未能核对。请用 /m -c 查看。', 'Task completed. Cloud saves thread settings. Verify them with /m -c.');
  }
}
