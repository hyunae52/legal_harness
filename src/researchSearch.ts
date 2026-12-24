import { digest } from './contracts.js';
import { object, short, contents, identityFromDocument, documentKey, type SourceIdentity,
  isNonTaxDecisionDomain, nonTaxDecisionDomains, nonTaxDecisionIdentity, type NonTaxDecisionDomain } from './researchIdentity.js';
import { documentDateIso, shortened } from './providerText.js';
import { OUTCOME_META, OUTCOME_VERSION, ordinaryNtsList, ordinaryLawList } from './retrievalOutcome.js';
import { normalizedSearch, normalizeQuery, searchFamily, type SearchFamily } from './researchSearchScope.js';

export interface SearchHit { key: string; identity: SourceIdentity; title: string; related_laws: string; source_url: string | null;
  statute?: { law_id: string; mst: string; name: string; effective_date: string | null; upcoming?: true; linked_names?: string[] } }
export interface SearchObservation {
  family: SearchFamily | 'mixed' | 'unknown'; namespace: string; query: string; filters: Record<string, unknown>;
  signature: string; status: 'complete' | 'partial' | 'failed'; error_code?: string;
  page: number; page_size: number; total: number | null; has_more: boolean | null; hits: SearchHit[];
  retry_after_ms?: number;
  indexed_scope: string; provider_internal_calls: 'unobserved';
}

/** The pinned renderer has four ordinary list formats. Never infer an empty
 * result from a heading or link. Only the verified marker below proves zero. */
function decisionList(domain: NonTaxDecisionDomain, text: string, page: number) {
  if (shortened(text)) return;
  const sections = text.trimEnd().split(/\r?\n\r?\n/);
  const header = /^([^\r\n]+) 검색 결과 \(총 ([1-9]\d*)건, ([1-9]\d*)페이지\):$/.exec(sections.shift()!);
  if (!header || header[1] !== nonTaxDecisionDomains[domain].type || Number(header[3]) !== page) return;
  const total = Number(header[2]);
  if (!Number.isSafeInteger(total)) return;
  const detail = domain === 'appeal_review' ? 'get_appeal_review_decision_text'
    : domain === 'acr_special' ? 'get_acr_special_appeal_text' : undefined;
  if (detail && sections.at(-1)?.trim() === '전문 조회: ' + detail + '(id="특별행정심판재결례일련번호")') sections.pop();
  if (!sections.length || sections.length > 100) return;
  const required = domain === 'constitutional' ? ['사건번호', '종국일']
    : domain === 'admin_appeal' ? ['사건번호', '의결일', '재결청', '재결구분'] : [];
  const labels = required.length ? [...required, '링크'] : detail
    ? ['청구번호', '의결일', '처분일', '재결청', '재결구분', '링크']
    : ['사건번호', '결정일', '등록일', '결정유형', '재결청', '링크'];
  const hits: SearchHit[] = [];
  for (const section of sections) {
    const [first, ...lines] = section.split(/\r?\n/);
    const row = /^\[(\d{1,32})\] (.+)$/.exec(first);
    if (!row || /^0+$/.test(row[1]) || !row[2].trim()) return;
    const fields = new Map<string, string>();
    let prior = -1;
    for (const line of lines) {
      const field = /^  ([가-힣]+): (.+)$/.exec(line);
      if (!field || labels.indexOf(field[1]) <= prior) return;
      prior = labels.indexOf(field[1]);
      fields.set(field[1], field[2]);
    }
    if (required.some(label => !fields.has(label))) return;
    const identity = nonTaxDecisionIdentity(domain, row[1], fields.get(detail ? '청구번호' : '사건번호') ?? null,
      fields.get('종국일') ?? fields.get('의결일') ?? fields.get('결정일') ?? null, fields.get('재결청') ?? null);
    const key = documentKey(identity);
    if (!key || identity.status === 'conflict') return;
    hits.push({ key, identity, title: row[2].slice(0, 1000), related_laws: '', source_url: short(fields.get('링크'), 1024) });
  }
  return { total, hits };
}

const lawNameKey = (name: string) => normalizeQuery(name).replace(/[\s·ㆍᆞ•]/gu, '');

/** The pinned renderer names a successor even when the old title has no row.
 * Trust the link only if both identifiers and the new name agree with a listed row. */
function lawNotices(text: string, query: string, current: SearchHit[]): SearchHit[] | undefined {
  const lines = text.split(/\r?\n/).map(line => line.trimStart());
  for (const line of lines.filter(l => l.startsWith('📛'))) {
    const link = /^📛 「([^」]+)」은\(는\) 옛 법령명입니다 — 제명이 바뀌어 현행은 「([^」]+)」\(법령ID (\d+), MST (\d+)\)입니다\./.exec(line);
    if (!link || ![link[1], link[2]].some(name => lawNameKey(name) === lawNameKey(query))) return;
    const successor = current.find(h => h.statute?.law_id === link[3] && h.statute.mst === link[4])?.statute;
    if (!successor || lawNameKey(successor.name) !== lawNameKey(link[2])) return;
    successor.linked_names = [link[1].trim()];
  }

  const upcoming: SearchHit[] = [];
  for (const line of lines.filter(l => l.startsWith('🔜'))) {
    // korean-law-mcp 4.15.58 coalesces all dates of an MST into one
    // note. Only the first day is repeated in its sample get_law_text call.
    const notice = /, 시행 ([^)]+)\) — 시행예정본 조문: get_law_text\(mst="(\d+)", efYd="(\d{8})"\)/.exec(line);
    const rename = /^🔜\s*제명변경 예정:\s*「([^」]+)」\s*→\s*「([^」]+)」/.exec(line);
    const name = (rename ? rename[2] : /「([^」]+)」/.exec(line)?.[1])?.trim();
    if (!notice || !name) return;
    const [, schedule, mst, first] = notice;
    const dates = schedule.split(/\s*·\s*/).map(d => documentDateIso(d)?.replaceAll('-', ''));
    if (dates[0] !== first || new Set(dates).size !== dates.length) return;
    const priorName = lawNameKey(rename?.[1] ?? name);
    const prior = current.filter(h => h.statute && lawNameKey(h.statute.name) === priorName);
    const ids = new Set(prior.map(h => h.statute!.law_id));
    if (rename && ids.size !== 1) return;
    const lawId = ids.size === 1 ? prior[0].statute!.law_id : '';
    const linked = new Set(lawId ? prior.flatMap(h => [h.statute!.name, ...(h.statute!.linked_names ?? [])])
      .filter(title => lawNameKey(title) !== lawNameKey(name)) : []);
    for (const day of dates) {
      if (!day) return;
      const identity = identityFromDocument({ id: (lawId || 'upcoming') + '/' + mst + '/' + day }, 'moleg', 'statute');
      identity.kind = 'other'; identity.status = 'observed';
      upcoming.push({ key: documentKey(identity)!, identity, title: (name + ' [시행예정]').slice(0, 1000), related_laws: '', source_url: null,
        statute: { law_id: lawId, mst, name, effective_date: day, upcoming: true, ...(linked.size ? { linked_names: [...linked] } : {}) } });
    }
  }
  return upcoming;
}

export function observeSearch(tool: string, args: Record<string, unknown>, response: unknown): SearchObservation {
  const wrapper = object(response), result = object(wrapper.result), data = object(result.structuredContent);
  const outcome = object(object(result._meta)[OUTCOME_META]);
  const verifiedMode = outcome.version === OUTCOME_VERSION;
  const tax = tool.startsWith('search_tax_'), local = tool.startsWith('search_local_tax_');
  const requiresNtsProof = verifiedMode && tax && (outcome.source === 'official-taxlaw' || ordinaryNtsList(tool, args));
  const obs: SearchObservation = { ...normalizedSearch(tool, args, verifiedMode), family: searchFamily(tool, args), namespace: tax ? 'nts' : local ? 'olta' : 'moleg',
    status: 'partial', error_code: 'SEARCH_SCOPE_UNOBSERVED', total: null, has_more: null, hits: [],
    indexed_scope: tax ? '국세법령정보시스템 수록 자료; 전체 법원 판결 수록 보증 아님' : local ? '지방세법령정보시스템 수록 자료' : '국가법령정보센터 수록 자료', provider_internal_calls: 'unobserved' };
  const fail = (code: string) => { obs.status = 'failed'; obs.error_code = code; return obs; };
  const supported = tax ? new Set(['query', 'type', 'law', 'article', 'page', 'limit', 'sort', 'match'])
    : local ? new Set(['query', 'type', 'page', 'limit']) : new Set(['domain', 'query', 'page', 'display', 'sort', 'options']);
  if (Object.keys(args).some(k => !supported.has(k)) || obs.family === 'unknown' || !obs.query || !Number.isSafeInteger(obs.page) || obs.page < 1
    || !Number.isSafeInteger(obs.page_size) || obs.page_size < 1 || obs.page_size > 100) return obs;
  if (args.match && args.match !== 'all') return obs;
  if (!tax && !local && Object.keys(object(args.options)).some(k => !['court', 'search'].includes(k))) return obs;
  if ((tax || local) && data.unresolvedTaxTypes) return obs;
  if (verifiedMode && ordinaryLawList(tool, args) && outcome.operation === 'list_search' && outcome.status === 'empty_confirmed'
    && result.isError === false && data.domain === args.domain && data.total === 0 && data.page === 1
    && data.limit === obs.page_size && Array.isArray(data.items) && data.items.length === 0) {
    obs.total = 0; obs.has_more = false; obs.status = 'complete'; delete obs.error_code; return obs;
  }
  if (result.isError === true) {
    // Pinned NTS tools use NOT_FOUND only after a successfully parsed search; never apply to lookup/compound tools.
    const error = object(data.error);
    const providerCode = typeof error.code === 'string' ? error.code
      : /^(?:❌[ \t]*)?\[(NOT_FOUND|RATE_LIMITED|REQUEST_TIMEOUT|EXTERNAL_API_ERROR)\](?=\s|$)/m.exec(contents(result))?.[1];
    if (!verifiedMode && tax && error.code === 'NOT_FOUND' && data.ok === false && obs.page === 1) {
      obs.total = 0; obs.has_more = false; obs.status = 'complete'; delete obs.error_code; return obs;
    }
    // A provider's NOT_FOUND text alone cannot prove a successful zero-result search.
    if (providerCode === 'NOT_FOUND') return fail('SEARCH_EMPTY_UNPROVED');
    if (providerCode === 'RATE_LIMITED') {
      const seconds = Number(object(error.detail).retryAfterSec);
      obs.retry_after_ms = Number.isFinite(seconds) && seconds > 0 ? Math.min(60000, Math.ceil(seconds * 1000)) : 1000;
      return fail('SEARCH_RATE_LIMITED');
    }
    if (providerCode === 'REQUEST_TIMEOUT' || providerCode === 'EXTERNAL_API_ERROR') return fail(providerCode);
    return fail('SEARCH_PROVIDER_ERROR');
  }
  let extraHits = 0;
  if (tax || local) {
    if (!Number.isSafeInteger(data.total) || Number(data.total) < 0 || !Array.isArray(data.items)
      || data.page !== obs.page || data.limit !== obs.page_size) return obs;
    obs.total = Number(data.total);
    for (const raw of data.items) {
      const doc = object(raw), identity = identityFromDocument(doc, obs.namespace, local ? 'local_tax' : 'tax_document');
      const key = documentKey(identity);
      obs.hits.push({ key: key ?? 'unknown:' + digest(doc), identity, title: short(doc.title, 1000) ?? '',
        related_laws: short(doc.relatedLawsText ?? doc.relatedLaws, 3000) ?? '', source_url: short(doc.sourceUrl, 1024) });
    }
  } else if (tool === 'search_law') {
    const text = contents(result), header = /^검색 결과 \(총 (\d+)건(?:, display=(\d+) 적용)?\)/m.exec(text);
    if (!header || /확장쿼리|응답 크기 제한|잘렸|시행예정.*실패|…외 \d+건 더 있음/.test(text)) return obs;
    if (header[2] && (Number(header[2]) !== obs.page_size || obs.page !== 1)) return obs;
    for (const m of text.matchAll(/^\d+\. ([^\r\n]+)\r?\n\s*- 법령ID: ([^\r\n]+)\r?\n\s*- MST: ([^\r\n]+)(?:\r?\n\s*- 공포일: [^\r\n]*?시행일: (\d{8}))?/gm)) {
      const identity = identityFromDocument({ id: m[2] + '/' + m[3] }, 'moleg', 'statute');
      identity.kind = 'other'; identity.status = 'observed';
      obs.hits.push({ key: documentKey(identity)!, identity, title: m[1].slice(0, 1000), related_laws: '', source_url: null,
        // Keep the provider's full display label in title. Strip only its known status suffixes from the matching name.
        statute: { law_id: m[2].trim(), mst: m[3].trim(), name: m[1].trim().replace(/[ \t]+(?:\[현행\]|⚠\uFE0F?\[연혁-과거버전\])$/u, ''), effective_date: m[4] ?? null } });
    }
    const upcoming = lawNotices(text, obs.query, obs.hits);
    if (!upcoming) return obs;
    extraHits = upcoming.length;
    obs.hits.push(...upcoming);
    obs.total = Number(header[1]) + extraHits;
  } else if (tool === 'search_decisions' && typeof args.domain === 'string' && isNonTaxDecisionDomain(args.domain)) {
    // Exact-number scans and provider-specific options have different search scopes.
    if (args.options !== undefined && (object(args.options) !== args.options || Object.keys(args.options).length)) return obs;
    if ((args.page !== undefined && args.page !== obs.page) || (args.display !== undefined && args.display !== obs.page_size)) return obs;
    if (args.sort !== undefined && (typeof args.sort !== 'string' || !['lasc', 'ldes', 'dasc', 'ddes'].includes(args.sort))) return obs;
    if (!Array.isArray(result.content) || result.content.length !== 1) return obs;
    const list = decisionList(args.domain, contents(result), obs.page);
    if (!list) return obs;
    obs.total = list.total;
    obs.hits = list.hits;
  } else if (tool === 'search_decisions' && args.domain === 'precedent') {
    const text = contents(result), header = /^판례 검색 결과 \(총 (\d+)건, (\d+)페이지\)/m.exec(text);
    // Automatic upstream fallback may alter query, scope or date filtering. Such summaries are not completion evidence.
    if (!header || Number(header[2]) !== obs.page || /검색 보정|응답 크기 제한|(?:본문|결과)[^\n]*축약|잘렸/.test(text)) return obs;
    obs.total = Number(header[1]);
    const rows = [...text.matchAll(/^\[([^\]\r\n]+)\] ([^\r\n]+)\r?\n\s*사건번호: ([^\r\n]+)\r?\n\s*법원: ([^\r\n]+)\r?\n\s*선고일: ([^\r\n]+)/gm)];
    for (const row of rows) {
      const identity = identityFromDocument({ id: row[1], caseNumber: row[3], court: row[4], decisionDate: row[5] }, 'moleg', 'precedent');
      obs.hits.push({ key: documentKey(identity)!, identity, title: row[2].slice(0, 1000), related_laws: '', source_url: null });
    }
    if (object(args.options).court && obs.hits.some(h => h.identity.agency !== object(args.options).court)) return obs;
  } else return obs;
  // Retain candidates from partial responses, but never discharge page/scope obligations.
  // A v1 marker is written at the retrieval boundary, never read from request arguments.
  if (requiresNtsProof && outcome.status !== 'found' && outcome.status !== 'empty_confirmed') return obs;
  if (local && outcome.source === 'official-taxlaw' && obs.total === 0 && outcome.status !== 'empty_confirmed') return obs;
  const listedTotal = obs.total! - extraHits;
  const expected = Math.min(obs.page_size, Math.max(0, listedTotal - (obs.page - 1) * obs.page_size)) + extraHits;
  if (obs.hits.length !== expected || new Set(obs.hits.map(h => h.key)).size !== obs.hits.length) return obs;
  obs.has_more = obs.page * obs.page_size < listedTotal;
  obs.status = 'complete'; delete obs.error_code;
  return obs;
}
