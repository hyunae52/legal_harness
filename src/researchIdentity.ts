import { CalendarDay } from './dates.js';
import { textBlocks } from './providerText.js';

/** Provider fields and document headers only. A quotation mentioning a court is not an issuer. */
export type AuthorityKind = 'supreme_court' | 'lower_court' | 'constitutional_court' | 'tax_appeal' | 'administrative_interpretation' | 'other';
const oltaAuthorities = {
  interpretation: 'administrative_interpretation', moleg: 'administrative_interpretation', tribunal: 'tax_appeal',
  audit: 'tax_appeal', court: null, constitutional: 'constitutional_court',
} as const;
type OltaKind = keyof typeof oltaAuthorities;
export interface SourceIdentity {
  namespace: string; family: string; document_id: string; document_number: string | null;
  kind: AuthorityKind | 'unknown'; status: 'observed' | 'unknown' | 'conflict';
  agency: string | null; date: string | null;
  olta?: { kind: OltaKind; relationship_num: string | null; registration_date: string | null };
  observations: { field: string; value: string; location: string }[];
}
export const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
export const short = (v: unknown, max = 300): string | null => typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null;
export const contents = (result: Record<string, unknown>) => textBlocks(result).map(block => block.text).join('\n');

/** The pinned provider prints N/A in both search rows and decision headers. */
function observedNumber(raw: unknown) {
  const value = short(raw);
  return value && !/^N\/A$/i.test(value) ? value : null;
}

/** Validate version dates without rewriting the provider's label or inventing a missing day. */
export function observedDocumentDate(raw: unknown) {
  const value = short(raw);
  if (!value || value.startsWith('0000')) return null;
  const parts = /^(\d{4})(\d{2})(\d{2})$/.exec(value) ?? /^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?$/.exec(value);
  const iso = parts ? [parts[1], parts[2].padStart(2, '0'), parts[3].padStart(2, '0')].join('-') : value;
  return CalendarDay.safeParse(iso).success ? value : null;
}
export function documentKey(i: Pick<SourceIdentity, 'namespace' | 'family' | 'document_id' | 'olta'>) {
  if (i.document_id === 'unknown' || (i.olta?.kind === 'court' && !i.olta.relationship_num)) return null;
  const suffix = i.olta ? ['native', i.olta.kind, i.document_id, ...(i.olta.relationship_num ? [i.olta.relationship_num] : [])].join(':')
    : i.document_id;
  return `${i.namespace}:${i.family}:${suffix}`;
}
export function matchesDocumentNumber(expected: SourceIdentity, actual: SourceIdentity) {
  // Some OLTA court detail pages omit the public number even when the native document is identified.
  return !expected.document_number || expected.document_number === actual.document_number
    || (expected.olta?.kind === 'court' && actual.olta?.kind === 'court' && !actual.document_number);
}
const oltaNumericId = (value: unknown) => {
  const id = short(value, 32);
  return id && /^\d+$/.test(id) ? id : null;
};
export function matchesOltaLookup(identity: SourceIdentity, args: Record<string, unknown>) {
  const local = identity.olta;
  return Boolean(local && identity.status !== 'conflict' && documentKey(identity)
    && identity.document_id === oltaNumericId(args.document_id) && local.kind === args.kind
    && (local.kind !== 'court' || local.relationship_num === oltaNumericId(args.relationship_num)));
}
function courtRelationshipFromUrl(value: unknown, documentId: string | null) {
  if (!documentId || typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value), ids = url.searchParams.getAll('num'), relationships = url.searchParams.getAll('relationshipNum');
  return url.origin === 'https://www.olta.re.kr' && url.pathname === '/explainInfo/detailView/decisionDtlView.do'
    && ids.length === 1 && ids[0] === documentId && relationships.length === 1 ? oltaNumericId(relationships[0]) : null;
}
export function identityFromDocument(doc: Record<string, unknown>, namespace: string, family: string): SourceIdentity {
  const agencies = [...new Set([short(doc.issuingAgency), short(doc.court)].filter((s): s is string => Boolean(s)))];
  const documentNumber = observedNumber(doc.documentNumber), caseNumber = observedNumber(doc.caseNumber);
  const agency = agencies[0] ?? null, number = documentNumber ?? caseNumber;
  const type = short(doc.documentType), level = short(doc.authorityLevel), kinds = new Set<SourceIdentity['kind']>();
  // Cross-check independent type and issuer observations; do not trust authorityLevel alone.
  for (const issuer of agencies) {
    if (issuer === '대법원' || issuer === 'Supreme Court') kinds.add('supreme_court');
    else if (/(?:지방|고등|가정|행정|특허)법원/.test(issuer)) kinds.add('lower_court');
    else if (issuer === '헌법재판소') kinds.add('constitutional_court');
    else if (/^(?:국세청|기획재정부|행정안전부|법제처)/.test(issuer) && type && /질의회신|사전답변|과세기준자문|유권해석|서면질의|예규|해석/.test(type)) kinds.add('administrative_interpretation');
  }
  if (documentNumber && caseNumber && documentNumber !== caseNumber) kinds.add('unknown');
  if (type && /심판|심사|이의신청|과세적부|감사원/.test(type)) kinds.add('tax_appeal');
  if (type && /질의회신|사전답변|과세기준자문|유권해석|예규/.test(type)) kinds.add('administrative_interpretation');
  if (level === 'nts_ruling' || level === 'local_ruling') {
    if (type && /질의회신|사전답변|유권해석|예규|해석/.test(type)) kinds.add('administrative_interpretation');
    if ([...kinds].some(k => k === 'supreme_court' || k === 'lower_court')) kinds.add('administrative_interpretation');
  }
  if (level === 'court_case' && kinds.has('administrative_interpretation')) kinds.add('unknown');
  const local = namespace === 'olta';
  const sourceKind = local && typeof doc.kind === 'string' && Object.hasOwn(oltaAuthorities, doc.kind) ? doc.kind as OltaKind : null;
  const nativeId = local && sourceKind ? oltaNumericId(doc.documentId) : null;
  const relationship = sourceKind === 'court' ? oltaNumericId(doc.relationshipNum) : null;
  const urlRelationship = sourceKind === 'court' ? courtRelationshipFromUrl(doc.sourceUrl, nativeId) : null;
  const conflict = Boolean(relationship && urlRelationship && relationship !== urlRelationship)
    || (sourceKind === 'court' && [...kinds].some(k => k !== 'supreme_court' && k !== 'lower_court'));
  if (sourceKind && oltaAuthorities[sourceKind]) kinds.add(oltaAuthorities[sourceKind]);
  const fields = ['documentType', 'authorityLevel', 'issuingAgency', 'court', 'documentNumber', 'caseNumber', 'productionDate', 'decisionDate'];
  if (local) fields.push('kind', 'documentId', 'relationshipNum', 'registrationDate');
  const observations = fields
    .flatMap(field => short(doc[field]) ? [{ field, value: short(doc[field])!, location: 'document.' + field }] : []);
  if (urlRelationship && !relationship) observations.push({ field: 'relationshipNum', value: urlRelationship, location: 'document.sourceUrl' });
  const olta = sourceKind && nativeId ? { kind: sourceKind, relationship_num: relationship ?? urlRelationship,
    registration_date: short(doc.registrationDate) } : undefined;
  const documentId = local ? nativeId ?? (doc.documentId === undefined ? short(doc.id) ?? number : null) : short(doc.ntstDcmId ?? doc.id);
  return { namespace, family, document_id: documentId ?? 'unknown', document_number: number, ...(olta ? { olta } : {}),
    kind: !conflict && kinds.size === 1 ? [...kinds][0] : 'unknown', status: conflict || kinds.size > 1 ? 'conflict' : kinds.size ? 'observed' : 'unknown',
    agency, date: observedDocumentDate(doc.productionDate ?? doc.decisionDate ?? doc.date), observations };
}
export function observeIdentity(tool: string, args: Record<string, unknown>, result: Record<string, unknown>): SourceIdentity {
  const data = object(result.structuredContent), doc = object(data.document), text = contents(result);
  if (Object.keys(doc).length) {
    if (tool === 'read_tax_attachment') return identityFromDocument(doc, 'nts', 'audit_attachment');
    const local = tool.includes('local_tax');
    return identityFromDocument(doc, local ? 'olta' : 'nts', local ? 'local_tax' : 'tax_document');
  }
  const isLaw = tool === 'get_law_text', domain = short(args.domain) ?? 'unknown';
  // Match only the provider's basic-information header, before any substantive body.
  const header = text.slice(0, 4000).split(/^[ \t]*(?:【|\[|■|▶|(?:판시사항|판결요지|판결내용|판결전문|참조조문|참조판례|전문|이유|주문|결정요지|회신|질의|사실관계):)/m, 1)[0];
  const value = (label: string) => short(new RegExp('^[ \\t]*' + label + ':[ \\t]*([^\\r\\n]+)', 'm').exec(header)?.[1]);
  const i = identityFromDocument({ id: short(args.id ?? args.mst ?? args.lawId), court: value('법원'), caseNumber: value('사건번호'), decisionDate: value('선고일') },
    'moleg', isLaw ? 'statute' : domain);
  i.observations = i.observations.map(o => ({ ...o, location: 'provider_header.' + o.field }));
  if (isLaw) { i.kind = 'other'; i.status = /^법령명:\s*\S/m.test(text) ? 'observed' : 'unknown'; }
  if (domain === 'tax_tribunal' && /^\s*(?:사건번호|청구번호):\s*\S/m.test(header)) { i.kind = 'tax_appeal'; i.status = 'observed'; }
  return i;
}
