import { values } from '@tetsuo-ai/marketplace-sdk';
import { fetchSpecBody } from './jobspec.js';

/**
 * Best-effort TaskJobSpec category tags. TaskJobSpec itself stores only a
 * URI + hash; category data exists only when the hosted JSON payload names
 * `category`, `categories`, or `skillCategories`. Hash mismatch or fetch
 * failure yields no tags — never a fabricated category.
 */

const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const CATEGORY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CATEGORIES = 3;

export type SpecCategoryFetcher = (uri: string) => Promise<{ text: string }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function payloadFromDocument(document: Record<string, unknown>): Record<string, unknown> {
  return isRecord(document.payload) ? document.payload : document;
}

function normalizeCategory(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = value.trim().toLowerCase();
  return cleaned && cleaned.length <= 32 && CATEGORY_RE.test(cleaned) ? cleaned : null;
}

export function categoriesFromPayload(payload: Record<string, unknown>): string[] {
  const found: string[] = [];
  const push = (value: unknown) => {
    const category = normalizeCategory(value);
    if (category && !found.includes(category) && found.length < MAX_CATEGORIES) {
      found.push(category);
    }
  };
  push(payload.category);
  for (const key of ['categories', 'skillCategories', 'skill_categories'] as const) {
    const list = payload[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        push(item);
      }
    }
  }
  return found;
}

export async function resolveTaskSpecCategories(params: {
  specUri: string | null;
  specHashHex: string | null;
  fetchSpec?: SpecCategoryFetcher;
}): Promise<string[]> {
  if (!params.specUri || !params.specHashHex || !HEX64_RE.test(params.specHashHex)) {
    return [];
  }
  let text: string;
  try {
    text = (await (params.fetchSpec ?? (async (uri) => fetchSpecBody(uri)))(params.specUri)).text;
  } catch {
    return [];
  }
  let document: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) {
      return [];
    }
    document = parsed;
  } catch {
    return [];
  }
  const payload = payloadFromDocument(document);
  try {
    const canonical = await values.canonicalJobSpecHash(payload);
    if (canonical.hex.toLowerCase() !== params.specHashHex.toLowerCase()) {
      return [];
    }
  } catch {
    return [];
  }
  return categoriesFromPayload(payload);
}
