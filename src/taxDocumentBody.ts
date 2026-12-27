import { shortened } from './providerText.js';

const sections = ['facts', 'question', 'answer', 'reasoning', 'conclusion', 'claimantView', 'agencyView', 'relatedLawsText', 'fullText'];
const ntsFields = ['preamble', 'issue', ...sections];
const oltaFields = ['preamble', ...sections, 'body'];
const bodyFields = new Set(['answer', 'reasoning', 'conclusion', 'fullText', 'body']);

/** Only authored answer or decision fields may support a conclusion.
 * Keep the provenance of named context even when the provider repeats it
 * in a separately returned fullText or body. */
export function taxContextField(field: string) {
  return !bodyFields.has(field);
}

type Ranges = [number, number][];
const spacing = /[\s\u200b-\u200f\u2060]/g;
const minimumInlineContextLength = 12;
const maxRangesPerContext = 32;
const labelFields = new Set(['preamble', 'issue', 'relatedLawsText']);

function aggregateContext(value: string, doc: Record<string, unknown>, fields: string[]): Ranges {
  // Structured fields may collapse line breaks or indentation. Compare compact
  // text, then map UTF-16 offsets back to the untouched provider string.
  const compact = value.replace(spacing, '');
  const texts = new Set<string>(), labels = new Set<string>();
  for (const field of fields) {
    if (!taxContextField(field)) continue;
    const text = (doc[field] as string).replace(spacing, '');
    if (!text) continue;
    if (text === compact) return [[0, value.length]];
    if (labelFields.has(field) && text.length < minimumInlineContextLength) labels.add(text);
    else texts.add(text);
  }
  let offsets: Uint32Array | undefined;
  const original = (index: number) => {
    if (compact.length === value.length) return index;
    if (!offsets) {
      offsets = new Uint32Array(compact.length);
      for (let i = 0, j = 0; i < value.length; i++)
        if (value[i] === compact[j]) offsets[j++] = i;
    }
    return offsets[index];
  };
  const ranges: Ranges = [];
  for (const text of texts) {
    let count = 0, lastEnd = -1;
    for (let start = compact.indexOf(text); start >= 0; start = compact.indexOf(text, start + 1)) {
      const end = start + text.length;
      if (start <= lastEnd) ranges.at(-1)![1] = original(end - 1) + 1;
      else {
        if (count === maxRangesPerContext) break;
        ranges.push([original(start), original(end - 1) + 1]);
        count++;
      }
      lastEnd = end;
    }
  }
  // Short labels and issue headings are meaningful as lines, but the same
  // words can appear legitimately inside the agency's answer.
  if (labels.size) {
    let count = 0;
    for (const line of value.matchAll(/[^\r\n]+/g)) {
      const text = line[0].replace(/^(?:서두|쟁점|관련\s*법령)\s*[:：]\s*/, '').replace(spacing, '');
      if (!labels.has(text)) continue;
      ranges.push([line.index, line.index + line[0].length]);
      if (++count === maxRangesPerContext) break;
    }
  }
  const merged: [number, number][] = [];
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && last[1] >= start) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function needsSeparateTaxBody(fullText: string, context: Ranges, body: string) {
  const compactBody = body.replace(spacing, '');
  return context.some(([start, end]) => {
    const part = fullText.slice(start, end).replace(spacing, '');
    // A substantive passage may contain a quotation from the answer. Short
    // headings only matter here if they are also present in the answer.
    return part.length >= minimumInlineContextLength || (part.length > 0 && compactBody.includes(part));
  });
}

function hasOwnBody(key: string, doc: Record<string, unknown>, ranges: Ranges) {
  if (taxContextField(key)) return false;
  if (key !== 'body' && key !== 'fullText') return true;
  const text = doc[key] as string;
  let offset = 0;
  for (const [start, end] of ranges) {
    if (text.slice(offset, start).trim()) return true;
    offset = end;
  }
  return !!text.slice(offset).trim();
}

/** One body decision for tax transport metadata, retrieval outcomes and research passages. */
export function taxDocumentBody(doc: Record<string, unknown>, args: Record<string, unknown>, local: boolean,
  upstreamScope?: unknown): { fields: string[]; scope: 'provided' | 'partial' | 'unavailable'; context?: Map<string, Ranges> } {
  if (doc.bodyUnavailable === true || upstreamScope === 'unavailable') return { fields: [], scope: 'unavailable' };
  const fields = (local ? oltaFields : ntsFields).filter(key => typeof doc[key] === 'string' && doc[key].trim());
  const limited = upstreamScope === 'partial' || args.detail === 'compact' || args.brief === true || args.include_full_text === false
    || (Array.isArray(args.sections) && args.sections.length > 0);
  if (!fields.length) return { fields, scope: limited ? 'partial' : 'unavailable' };
  const context = new Map<string, Ranges>();
  for (const key of fields) if (key === 'body' || key === 'fullText')
    context.set(key, aggregateContext(doc[key] as string, doc, fields));
  const partial = limited || !fields.some(key => hasOwnBody(key, doc, context.get(key) ?? []))
    || fields.some(key => shortened(doc[key] as string));
  return { fields, context, scope: partial ? 'partial' : 'provided' };
}
