import { z } from 'zod';

export interface CloudModel {
  model: string;
  efforts: string[];
  images: boolean;
  isDefault: boolean;
}

export interface CloudThreadSettings {
  model: string;
  effort: string | null;
}

export interface CloudSelection {
  model?: string;
  effort?: string;
}

export function validCloudModel(value: string): boolean {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:+/-]{0,127}$/iu.test(value);
}

export function validCloudEffort(value: string): boolean {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/u.test(value);
}

// The server returns app-server's ModelListResponse. Ignore display text and
// unrelated fields. Model IDs and effort names may later become CLI arguments.
const effort = z.string().refine(validCloudEffort);
const page = z.object({
  data: z.array(z.object({
    model: z.string().refine(validCloudModel), hidden: z.boolean(), isDefault: z.boolean(),
    defaultReasoningEffort: effort,
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: effort })).max(32),
    inputModalities: z.array(z.string()).default(['text', 'image']),
  })).max(100),
  nextCursor: z.string().nullish(),
});

export function parseCloudModels(body: unknown): { models: CloudModel[]; next: string | null } {
  const { data, nextCursor } = page.parse(body);
  const models = data.filter(entry => !entry.hidden && entry.inputModalities.includes('text')).map(entry => ({
    model: entry.model, isDefault: entry.isDefault,
    efforts: [...new Set([entry.defaultReasoningEffort, ...entry.supportedReasoningEfforts.map(item => item.reasoningEffort)])],
    images: entry.inputModalities.includes('image'),
  }));
  return { models, next: nextCursor || null };
}
