import { documentDateIso, observedDocumentDate, textBlocks } from './providerText.js';
import { decisionHeader, statuteHeader } from './molegText.js';
export { observedDocumentDate, documentDateIso } from './providerText.js';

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
  statute_as_of?: string;
  statute_resolution?: { mst: string; as_of: string; requested_mst: string | null; requested_law_id: string | null; prior_law: boolean };
  olta?: { kind: OltaKind; relationship_num: string | null; registration_date: string | null };
  observations: { field: string; value: string; location: string }[];
}
export const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
export const short = (v: unknown, max = 300): string | null => typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null;
export const contents = (result: Record<string, unknown>) => textBlocks(result).map(block => block.text).join('\n');

/** Ignore missing-value markers in both search rows and document headers. */
function observedLabel(raw: unknown) {
  const value = short(raw);
  return value && !/^(?:N\/A|[-–—]+|(?:해당\s*)?없음)$/i.test(value) ? value : null;
}

// The decision renderer uses three different header layouts. Committee
// decisions name their issuer through the provider route, not a court field.
interface DecisionDomain {
  type: string; date: string; agency?: string; claim?: boolean;
}
const committee = (agency: string): DecisionDomain => ({ type: agency + ' 결정문', date: '결정일자', agency });
export const nonTaxDecisionDomains = {
  constitutional: { type: '헌재결정례', date: '종국일자', agency: '헌법재판소' },
  admin_appeal: { type: '행정심판례', date: '의결일자' },
  appeal_review: { type: '소청심사위원회 재결례', date: '의결일', claim: true },
  acr_special: { type: '국민권익위 특별행정심판 재결례', date: '의결일', claim: true },
  ftc: committee('공정거래위원회'), pipc: committee('개인정보보호위원회'),
  nlrc: committee('중앙노동위원회'), iaciac: committee('산업재해보상보험재심사위원회'),
  eiac: committee('고용보험심사위원회'), acr: committee('국민권익위원회'),
} satisfies Record<string, DecisionDomain>;
export type NonTaxDecisionDomain = keyof typeof nonTaxDecisionDomains;
export function isNonTaxDecisionDomain(domain: string): domain is NonTaxDecisionDomain {
  return Object.hasOwn(nonTaxDecisionDomains, domain);
}

/** Lists and details have different date labels but identify the same document.
 * Special appeal lists expose only 청구번호, even when details also have 사건번호. */
export function nonTaxDecisionIdentity(domain: NonTaxDecisionDomain, id: string, number: string | null,
  date: string | null, agency: string | null): SourceIdentity {
  const policy: DecisionDomain = nonTaxDecisionDomains[domain];
  const fields = new Map<string, string | null>([
    [policy.claim ? '청구번호' : '사건번호', observedLabel(number)],
    [policy.date, observedLabel(date)], ['재결청', observedLabel(agency)],
  ]);
  return decisionIdentity(domain, id, fields, 'search_row', false);
}

function nonTaxDecisionHeader(domain: NonTaxDecisionDomain, id: unknown, text: string) {
  const header = decisionHeader(text).split(/^기본 정보:[ \t]*\r?\n/m).at(-1)!.split(/\r?\n\r?\n/, 1)[0];
  const fields = new Map<string, string | null>();
  let conflict = false;
  for (const match of header.matchAll(/^[ \t]*([가-힣]+):[ \t]*([^\r\n]*)$/gm)) {
    const label = match[1], value = observedLabel(match[2]);
    if (fields.has(label) && fields.get(label) !== value) conflict = true;
    fields.set(label, value);
  }
  return decisionIdentity(domain, id, fields, 'provider_header', conflict);
}

function decisionIdentity(domain: NonTaxDecisionDomain, id: unknown, fields: Map<string, string | null>,
  source: 'provider_header' | 'search_row', conflict: boolean): SourceIdentity {
  const policy: DecisionDomain = nonTaxDecisionDomains[domain];
  const constitutional = domain === 'constitutional';
  const label = policy.claim && fields.get('청구번호') ? '청구번호' : '사건번호';
  const number = fields.get(label) ?? null, date = observedDocumentDate(fields.get(policy.date));
  const court = fields.get('법원'), agency = fields.get('재결청');
  const observations: SourceIdentity['observations'] = [];
  const observe = (field: string, value: string, key: string) =>
    observations.push({ field, value, location: source + '.' + key });
  if (fields.get('사건번호')) observe('caseNumber', fields.get('사건번호')!, '사건번호');
  if (number && label === '청구번호') observe('claimNumber', number, label);
  if (date) observe('decisionDate', date, source === 'search_row' ? policy.date.replace(/자$/, '') : policy.date);
  if (court) observe('court', court, '법원');
  if (agency) observe('issuingAgency', agency, '재결청');
  // A domain alone cannot identify a decision. Require its numbered header
  // and reject contradictory sources instead of overwriting the issuer.
  const constitutionalNumber = number && /^\d{2,4}헌[가나다라마바사아]\d+/.test(number.replace(/\s+/g, ''));
  if ((number && constitutionalNumber !== constitutional) || (court && (!constitutional || court !== policy.agency))
    || (agency && (policy.agency ? agency !== policy.agency : /법원|헌법재판소|조세심판원/.test(agency)))
    || fields.get('해석기관')) conflict = true;
  const observed = !conflict && !!number && (fields.has(policy.date) || !!agency || !!court);
  const issuer = agency ?? court ?? (observed ? policy.agency ?? null : null);
  if (observed) {
    const location = 'provider_domain.' + domain;
    observations.push({ field: 'documentType', value: policy.type, location });
    if (issuer && !court && !agency) observations.push({ field: 'issuingAgency', value: issuer, location });
  }
  return { namespace: 'moleg', family: domain, document_id: short(id) ?? 'unknown', document_number: number,
    kind: observed ? constitutional ? 'constitutional_court' : 'other' : 'unknown',
    status: conflict ? 'conflict' : observed ? 'observed' : 'unknown', agency: issuer, date, observations };
}
export function documentKey(i: Pick<SourceIdentity, 'namespace' | 'family' | 'document_id' | 'olta'>) {
  if (i.document_id === 'unknown' || (i.olta?.kind === 'court' && !i.olta.relationship_num)) return null;
  const suffix = i.olta ? ['native', i.olta.kind, i.document_id, ...(i.olta.relationship_num ? [i.olta.relationship_num] : [])].join(':')
    : i.document_id;
  return `${i.namespace}:${i.family}:${suffix}`;
}
export type Issuer = Pick<SourceIdentity, 'kind' | 'agency'>;
const agencyName = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').replace(/^SupremeCourt$/i, '대법원');
/** Compare signals present on both sides. An OLTA court row may omit the court tier. */
export function compatibleIssuer(expected: Issuer, actual: Issuer) {
  return (expected.kind === 'unknown' || actual.kind === 'unknown' || expected.kind === actual.kind)
    && (!expected.agency || !actual.agency || agencyName(expected.agency) === agencyName(actual.agency));
}
/** Compare the provider's native document, not just its displayed number. */
export function matchesListedIdentity(expected: SourceIdentity, actual: SourceIdentity) {
  const key = documentKey(expected);
  return !!key && key === documentKey(actual) && expected.status !== 'conflict' && actual.status !== 'conflict'
    && matchesNativeDocumentNumber(expected.document_number, actual, expected.olta?.kind === 'court')
    && compatibleIssuer(expected, actual)
    && (!expected.date || !actual.date || documentDateIso(expected.date) === documentDateIso(actual.date));
}
/** Only after verifying the native key. Some OLTA court details omit the public case number. */
export function matchesNativeDocumentNumber(expected: string | null, actual: SourceIdentity, allowMissingCourtNumber = true) {
  return !expected || expected === actual.document_number
    || (allowMissingCourtNumber && actual.olta?.kind === 'court' && !actual.document_number);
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
  const documentNumber = observedLabel(doc.documentNumber), caseNumber = observedLabel(doc.caseNumber);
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
  const domain = short(args.domain) ?? 'unknown';
  if (tool === 'get_law_text') {
    const { name, effective, resolution, invalidResolution } = statuteHeader(text);
    const requested_mst = short(args.mst), requested_law_id = short(args.lawId);
    const asOf = documentDateIso(args.efYd);
    const i = identityFromDocument({ id: resolution?.mst ?? requested_mst ?? requested_law_id }, 'moleg', 'statute');
    const conflict = invalidResolution || (asOf && effective && documentDateIso(effective)! > asOf)
      || (resolution && (resolution.as_of !== asOf || (resolution.original_mst && resolution.original_mst !== requested_mst)
        || (resolution.by_law_id && (!requested_law_id || requested_mst))));
    i.kind = 'other';
    i.status = conflict ? 'conflict' : name ? 'observed' : 'unknown';
    if (asOf) i.statute_as_of = asOf;
    if (resolution) i.statute_resolution = { requested_mst, requested_law_id,
      as_of: resolution.as_of, mst: resolution.mst, prior_law: resolution.prior_law };
    return i;
  }
  if (tool === 'get_decision_text' && isNonTaxDecisionDomain(domain)) return nonTaxDecisionHeader(domain, args.id, text);
  if (Object.keys(doc).length) {
    if (tool === 'read_tax_attachment') return identityFromDocument(doc, 'nts', 'audit_attachment');
    const local = tool.includes('local_tax');
    return identityFromDocument(doc, local ? 'olta' : 'nts', local ? 'local_tax' : 'tax_document');
  }
  const id = short(args.id ?? args.mst ?? args.lawId);
  const header = decisionHeader(text);
  const value = (label: string) => observedLabel(new RegExp('^[ \\t]*' + label + ':[ \\t]*([^\\r\\n]+)', 'm').exec(header)?.[1]);
  const tribunal = domain === 'tax_tribunal';
  const interpretation = ['interpretation', 'mois', 'customs', 'moel', 'ministry'].includes(domain);
  // The tribunal prints both numbers and often uses N/A for the first.
  const number = interpretation ? value('해석례번호') ?? value('안건번호')
    : value('사건번호') ?? (tribunal ? value('청구번호') : null);
  const decisionDate = ['선고일', '의결일자', '의결일', '종국일자', '회신일자', '해석일자', '결정일자']
    .map(label => observedDocumentDate(value(label))).find(Boolean);
  const i = identityFromDocument({
    id, caseNumber: number, decisionDate, court: value('법원'),
    issuingAgency: value('재결청') ?? value('해석기관'),
    documentType: number && (tribunal ? '심판' : interpretation ? '유권해석' : null),
  }, 'moleg', domain);
  i.observations = i.observations.map(o => ({ ...o, location: o.field === 'documentType'
    ? 'provider_header.' + domain : 'provider_header.' + o.field }));
  return i;
}
