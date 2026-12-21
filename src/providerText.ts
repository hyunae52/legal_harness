export type BodyScope = 'body_returned' | 'discovery_only' | 'partial' | 'unknown';

/** Retain original MCP indices even when a non-text block precedes an excerpt. */
export function textBlocks(result: Record<string, unknown>): { index: number; text: string }[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((block, index) =>
    block?.type === 'text' && typeof block.text === 'string' ? [{ index, text: block.text }] : []);
}

export const shortened = (text: string) =>
  /나머지는 sourceUrl 원문에서 확인하세요|응답 크기 제한|자로 (?:잘렸|축약)|📋 요약 모드|이 섹션 .*축약/.test(text);
