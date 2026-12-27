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

function aggregateContext(value: string, doc: Record<string, unknown>, fields: string[]): Ranges {
  // Structured fields may collapse line breaks or indentation. Compare compact
  // text, then map UTF-16 offsets back to the untouched provider string.
  const compact = value.replace(spacing, '');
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
  for (const field of fields) {
    if (!taxContextField(field)) continue;
    const text = (doc[field] as string).replace(spacing, '');
    if (!text) continue;
    for (let start = compact.indexOf(text); start >= 0; start = compact.indexOf(text, start + 1)) {
      // Highly repetitive boilerplate is ambiguous. Bound work and stored ranges.
      if (ranges.length >= 32) return [[0, value.length]];
      ranges.push([original(start), original(start + text.length - 1) + 1]);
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
