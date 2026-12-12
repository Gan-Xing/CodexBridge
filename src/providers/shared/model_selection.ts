import type { ProviderModelInfo } from '../../types/provider.js';

export function resolvePreferredModelFromCatalog({
  models,
  requestedModel,
  defaultModel,
}: {
  models: ProviderModelInfo[];
  requestedModel: string | null;
  defaultModel: string | null;
}): ProviderModelInfo | null {
  const requestedMatch = findModelInCatalog(models, requestedModel);
  if (requestedMatch) {
    return requestedMatch;
  }
  const configuredDefault = findModelInCatalog(models, defaultModel);
  if (configuredDefault) {
    return configuredDefault;
  }
  return models.find((model) => model.isDefault) ?? models[0] ?? null;
}

function findModelInCatalog(models: ProviderModelInfo[], token: string | null): ProviderModelInfo | null {
  const normalizedToken = token?.trim().toLowerCase();
  if (!normalizedToken) {
    return null;
  }
  return models.find((model) => (
    model.id?.trim().toLowerCase() === normalizedToken
    || model.model?.trim().toLowerCase() === normalizedToken
    || model.displayName?.trim().toLowerCase() === normalizedToken
  )) ?? null;
}
