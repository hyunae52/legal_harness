import { shortened } from './providerText.js';

const sections = ['facts', 'question', 'answer', 'reasoning', 'conclusion', 'claimantView', 'agencyView', 'relatedLawsText', 'fullText'];
const ntsFields = ['preamble', 'issue', ...sections];
const oltaFields = ['preamble', ...sections, 'body'];
const bodyFields = new Set(['answer', 'reasoning', 'conclusion', 'fullText', 'body']);

/** One body decision for tax transport metadata, retrieval outcomes and research passages. */
export function taxDocumentBody(doc: Record<string, unknown>, args: Record<string, unknown>, local: boolean,
  upstreamScope?: unknown): { fields: string[]; scope: 'provided' | 'partial' | 'unavailable' } {
  if (doc.bodyUnavailable === true || upstreamScope === 'unavailable') return { fields: [], scope: 'unavailable' };
  const fields = (local ? oltaFields : ntsFields).filter(key => typeof doc[key] === 'string' && doc[key].trim());
  const limited = upstreamScope === 'partial' || args.detail === 'compact' || args.brief === true || args.include_full_text === false
    || (Array.isArray(args.sections) && args.sections.length > 0);
  if (!fields.length) return { fields, scope: limited ? 'partial' : 'unavailable' };
  const partial = limited || !fields.some(key => bodyFields.has(key))
    || fields.some(key => shortened(doc[key] as string));
  return { fields, scope: partial ? 'partial' : 'provided' };
}
