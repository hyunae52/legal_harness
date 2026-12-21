import { CalendarDay } from './dates.js';

export type BodyScope = 'body_returned' | 'discovery_only' | 'partial' | 'unknown';

/** Retain original MCP indices even when a non-text block precedes an excerpt. */
export function textBlocks(result: Record<string, unknown>): { index: number; text: string }[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((block, index) =>
    block?.type === 'text' && typeof block.text === 'string' ? [{ index, text: block.text }] : []);
}

export const shortened = (text: string) =>
  /나머지는 sourceUrl 원문에서 확인하세요|응답 크기 제한|자로 (?:잘렸|축약)|📋 요약 모드|이 섹션 .*축약|중략 [0-9,]+자 \(full=true/.test(text);

/** Compare calendar days across providers without changing a receipt's version label. */
export function documentDateIso(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  const value = raw.trim();
  if (!value || value.startsWith('0000')) return null;
  const parts = /^(\d{4})(\d{2})(\d{2})$/.exec(value) ?? /^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?$/.exec(value);
  const iso = parts ? [parts[1], parts[2].padStart(2, '0'), parts[3].padStart(2, '0')].join('-') : value;
  return CalendarDay.safeParse(iso).success ? iso : null;
}

export function observedDocumentDate(raw: unknown) {
  return typeof raw === 'string' && documentDateIso(raw) ? raw.trim() : null;
}
