import { digest } from './contracts.js';
import { documentMaintenance, isMaintenanceSearch, listedMaintenance, type ListedMaintenance, type TaxMaintenance } from './taxMaintenance.js';
import { documentKey, observeIdentity, observedDocumentDate, type SourceIdentity, object as record } from './researchIdentity.js';
import { decisionText, statuteText } from './molegText.js';
import { textBlocks, type BodyScope } from './providerText.js';
import { needsSeparateTaxBody, taxContextField, taxDocumentBody } from './taxDocumentBody.js';
import { isNtsDocumentRead, retrievalOperation } from './retrievalOutcome.js';

export type { BodyScope } from './providerText.js';
export interface Passage {
  article?: string;
  /** Absolute UTF-16 ranges of a repeated question or party statement. */
  context_ranges?: [number, number][];
  passage_id: string; unit_id: string; role: string; field: string; text: string; hash: string;
  body_scope: BodyScope; start: number; end: number;
  source_url?: string; page_number?: number | null; source_sha256?: string; document_start?: number;
}
export interface EvidenceUnit {
  unit_id: string; role: string; date: string | null; source_access: 'available' | 'unavailable';
  body_scope: BodyScope; document_id: string; document_version: string; error_code?: string;
}
export interface AdaptedEvidence {
  identity?: SourceIdentity;
  maintenance?: TaxMaintenance;
  maintenance_records?: ListedMaintenance[];
  statute_anchor?: { law_id?: string; mst?: string; name: string; articles: string[]; version: string };
  /** Refreshes, addenda and unnumbered statutes have an observed name without an article anchor. */
  statute_lookup?: { name: string; addenda: boolean; mst?: string };
  /** Re-read the relevant articles individually with jo before citing them. */
  ambiguous_articles?: string[];
  upstream_name: string; upstream_version: string; upstream_commit: string | null; response_hash: string; body_scope: BodyScope;
  document_id: string; document_version: string; source_url: string | null;
  source_kind: 'provider_formatted_text' | 'extracted_attachment'; completeness: 'unverified'; units: EvidenceUnit[]; passages: Passage[];
  outcome: 'completed' | 'empty' | 'failed'; error_code?: string;
}
export interface ResearchEvidence extends AdaptedEvidence {
  manifest_id?: string; chunk_index?: number; cache_of?: string; source_revision?: number;
  evidence_id: string; revision: number; issue_ids: string[]; purpose: 'support' | 'counter' | 'context' | 'timing';
  tool: string; arguments_hash: string; observed_at: string; expires_at: string;
}
export interface ResearchAttempt {
  capacity_reason?: import('./researchRecovery.js').CapacityReason;
  obligation_id?: string;
  search_scope?: 'required' | 'exploratory'; obligation_purpose?: 'neutral' | 'counter' | 'subsequent' | 'amendment';
  requirement?: { document_key: string; document_number: string | null; document_version: string | null; role: string; date: string | null;
    issuer?: Pick<SourceIdentity, 'kind' | 'agency'>; statute?: import('./statuteRead.js').StatuteTarget };
  search?: import('./researchSearch.js').SearchObservation;
  /** Requested scope, retained even when the provider throws without a response. */
  search_signature?: string;
  /** Set when a single request also lists issues outside the required search. */
  required_issue_ids?: string[];
  /** Additional obligations sharing this exact search, beyond obligation_id. */
  required_obligation_ids?: string[];
  /** Fully validated page sets for retry recovery and replay of late adoptions. */
  confirmed_pages?: { issue_id: string; purpose: NonNullable<ResearchAttempt['obligation_purpose']>; document_key?: string; attempt_ids: string[] }[];
  observed_at?: string; response_hash?: string; resolved_by_attempt_id?: string;
  evidence_ids?: string[]; request_key?: string;
  attempt_id: string; revision: number; issue_ids: string[]; purpose: ResearchEvidence['purpose']; tool: string;
  arguments_hash: string; status: 'pending' | 'completed' | 'failed' | 'empty'; error_code?: string; evidence_id?: string;
}
type RecordValue = Record<string, unknown>;
const label = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 1024 ? v : 'unknown';
const bodyTools = new Set(['lookup_tax_document', 'get_tax_document', 'lookup_local_tax_document']);
const discoveryTools = new Set(['search_law', 'search_decisions', 'legal_research', 'search_tax_interpretations', 'search_tax_decisions',
  'search_tax_guidance', 'get_tax_guidance', 'search_tax_forms', 'search_taxlaw', 'tax_research', 'search_local_tax_interpretations', 'search_local_tax_decisions']);
export const researchSourceTools = new Set([...bodyTools, ...discoveryTools, 'get_law_text', 'get_decision_text', 'check_legal_sources', 'read_tax_attachment']);

/** Only known fields are body candidates. No recursive string search, URLs or client-uploaded receipts. */
export function adaptResearchEvidence(tool: string, args: RecordValue, response: unknown): AdaptedEvidence {
  const wrapper = record(response), server = record(wrapper.server);
  // SourceVerifier already checked the current statute's name. Historical observations
  // remain separate units and this refresh never creates a new statute anchor.
  const current = tool === 'check_legal_sources' && wrapper.source_access === 'available' ? { lawId: args.law_id, jo: args.article } : undefined;
  const result = record(current ? wrapper.current_result : wrapper.result);
  const adapted: AdaptedEvidence = { upstream_name: label(server.name), upstream_version: label(server.version),
    identity: current ? observeIdentity('get_law_text', current, result) : observeIdentity(tool, args, result),
    upstream_commit: typeof record(record(result._meta)['legal-harness/taxlaw']).commit === 'string'
      && /^[a-f0-9]{40}$/.test(String(record(record(result._meta)['legal-harness/taxlaw']).commit))
      ? String(record(record(result._meta)['legal-harness/taxlaw']).commit) : null,
    response_hash: digest(tool === 'check_legal_sources' ? { ...wrapper, previous: undefined } : result),
    body_scope: 'unknown', document_id: 'unknown', document_version: 'unknown', source_url: null,
    source_kind: 'provider_formatted_text', completeness: 'unverified', units: [], passages: [], outcome: 'completed' };
  const add = (unit: EvidenceUnit, field: string, text: string, start = 0, end = text.length, article?: string, contextRanges?: [number, number][]) => {
    if (!text.slice(start, end).trim()) return;
    const value = text.slice(start, end);
    adapted.passages.push({ passage_id: 'p' + (adapted.passages.length + 1), unit_id: unit.unit_id, role: unit.role,
      field, text: value, hash: digest(value), body_scope: unit.body_scope, start, end, ...(article ? { article } : {}), ...(contextRanges?.length ? { context_ranges: contextRanges } : {}) });
  };
  const unit = (role: string, date: string | null, document_id: string, document_version: string, scope: BodyScope): EvidenceUnit => {
    const value: EvidenceUnit = { unit_id: 'u' + (adapted.units.length + 1), role, date, source_access: 'available', body_scope: scope, document_id, document_version };
    adapted.units.push(value); return value;
  };
  const law = (raw: RecordValue, role: string, date: string | null, lawArgs: RecordValue) => {
    const { version, scope, ranges, name, mismatch: wrongSection, addenda, unnumbered, ambiguous_articles } = statuteText(raw, lawArgs.jo);
    const mismatch = wrongSection || adapted.identity?.status === 'conflict';
    const mst = adapted.identity?.statute_resolution?.mst ?? lawArgs.mst;
    const u = unit(role, date, label(adapted.identity?.document_id), version, scope);
    if (raw.isError === true || mismatch) {
      u.source_access = 'unavailable'; u.body_scope = 'unknown';
      u.error_code = mismatch ? 'CANDIDATE_DOCUMENT_MISMATCH' : 'MCP_TOOL_ERROR';
      if (mismatch) { adapted.outcome = 'failed'; adapted.error_code = u.error_code; }
      return;
    }
    if (ambiguous_articles) adapted.ambiguous_articles = ambiguous_articles;
    const articles = new Set<string>();
    for (const { index, text, start, end, article } of ranges) {
      add(u, `content[${index}].text`, text, start, end, article);
      if (article) articles.add(article);
    }
    // A refresh can quote an article but never creates a new investigation.
    if (tool === 'get_law_text' && name && name.length <= 200 && articles.size && articles.size <= 32
      && u.document_id !== 'unknown' && version !== 'unknown') {
      adapted.statute_anchor = { ...(mst ? { mst: u.document_id } : { law_id: u.document_id }),
        name, articles: [...articles], version };
    } else if (name && name.length <= 200 && (current || addenda || unnumbered || ambiguous_articles
      || articles.size > 32 || (scope === 'partial' && u.document_id !== 'unknown'))) {
      // Responses without a usable anchor still retain their MST for version checks.
      adapted.statute_lookup = { name, addenda: !!addenda, ...(mst ? { mst: u.document_id } : {}) };
    }
  };
  if (tool === 'check_legal_sources') {
    adapted.upstream_name = 'korean-law-mcp'; adapted.upstream_version = label(wrapper.upstream_version);
    if (!current) {
      adapted.outcome = 'failed'; adapted.error_code = 'SOURCE_REFRESH_FAILED'; return adapted;
    }
    law(result, 'current', null, current);
    adapted.source_url = label(record(wrapper.source).url) === 'unknown' ? null : label(record(wrapper.source).url);
    // Historical compound output includes provider inference. It is inspectable, never promoted to official body text.
    const observations = Array.isArray(wrapper.historical_observations) ? wrapper.historical_observations.slice(0, 12).map(record) : [];
    // An omitted requested role cannot turn a mixed refresh into current-only evidence.
    for (const [role, date] of Object.entries(record(args.event_dates))) {
      if (!observations.some(o => o.role === role && o.date === date)) observations.push({ role, date, source_access: 'unavailable' });
    }
    for (const observation of observations) {
      const u = unit(label(observation.role), label(observation.date), label(args.law_id), 'unknown', 'unknown');
      if (observation.source_access !== 'available') { u.source_access = 'unavailable'; u.error_code = 'SOURCE_REFRESH_FAILED'; }
      else {
        for (const { index, text } of textBlocks(record(observation.result))) {
          add(u, `historical.${u.role}.content[${index}].text`, text);
        }
      }
    }
  } else if (result.isError === true) {
    adapted.outcome = 'failed'; adapted.error_code = 'MCP_TOOL_ERROR';
  } else {
    const data = record(result.structuredContent), doc = record(data.document), meta = record(record(result._meta)['legal-harness/taxlaw']);
    if (tool === 'read_tax_attachment') {
      const extraction = record(doc.extraction), attachment = record(doc.attachment);
      adapted.source_kind = 'extracted_attachment';
      adapted.source_url = label(doc.sourceUrl) === 'unknown' ? null : label(doc.sourceUrl);
      adapted.upstream_commit = /^[a-f0-9]{40}$/.test(String(extraction.commit)) ? String(extraction.commit) : null;
      const hash = typeof attachment.sha256 === 'string' && /^[a-f0-9]{64}$/.test(attachment.sha256) ? attachment.sha256 : 'unknown';
      const scope = extraction.body_scope === 'body_returned' && extraction.offset === 0
        && extraction.end === extraction.total_length && Array.isArray(extraction.warnings) && !extraction.warnings.length
        ? 'body_returned' : 'partial';
      const u = unit('document', null, label(doc.id), hash, scope);
      const invalid = () => {
        adapted.outcome = 'failed'; adapted.error_code = 'ATTACHMENT_EVIDENCE_INVALID'; u.source_access = 'unavailable'; u.body_scope = 'unknown';
        adapted.passages = [];
      };
      if (typeof doc.fullText !== 'string' || !doc.fullText.trim() || !Array.isArray(extraction.units)
        || !extraction.units.length || hash === 'unknown' || typeof extraction.offset !== 'number'
        || !Number.isInteger(extraction.offset) || extraction.offset < 0
        || extraction.end !== extraction.offset + doc.fullText.length || extraction.offset_unit !== 'utf16_code_unit') invalid();
      else {
        let previousEnd = 0;
        for (const raw of extraction.units) {
          const location = record(raw), start = location.start, end = location.end, page = location.page_number;
          if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end)
            || start < previousEnd || end <= start || end > doc.fullText.length || doc.fullText.slice(previousEnd, start).trim()
            || (page !== null && (typeof page !== 'number' || !Number.isInteger(page) || page < 1))
            || location.document_start !== extraction.offset + start || location.document_end !== extraction.offset + end
            || location.source_url !== String(doc.sourceUrl) + (page === null ? '' : '#page=' + page)) { invalid(); break; }
          previousEnd = end;
          const before = adapted.passages.length;
          add(u, 'document.fullText', doc.fullText, start, end);
          if (adapted.passages.length > before) Object.assign(adapted.passages.at(-1)!, {
            source_url: location.source_url, page_number: page, source_sha256: hash, document_start: location.document_start,
          });
        }
        if (doc.fullText.slice(previousEnd).trim() || !adapted.passages.length) invalid();
      }
    } else if (isNtsDocumentRead(tool, args) || (tool.includes('local_tax') && retrievalOperation(tool, args) === 'exact_lookup')
      || (tool === 'get_decision_text' && args.domain === 'nts' && Object.keys(doc).length)) {
      const local = adapted.identity?.namespace === 'olta';
      const maintenance = documentMaintenance(doc, local, meta.repository);
      if (maintenance) adapted.maintenance = maintenance;
      const u = unit('document', null, label(local ? adapted.identity?.document_id : doc.ntstDcmId ?? adapted.identity?.document_number),
        observedDocumentDate(doc.productionDate ?? doc.decisionDate) ?? 'unknown', 'unknown');
      adapted.source_url = label(doc.sourceUrl) === 'unknown' ? null : label(doc.sourceUrl);
      const { fields, scope, context } = taxDocumentBody(doc, args, local, meta.body_scope);
      if (scope === 'unavailable') {
        // An unrecognized envelope conveys no information about availability of a specific document.
        if (data.document !== undefined || meta.body_scope === 'unavailable') {
          adapted.outcome = 'failed'; adapted.error_code = 'DETAIL_NOT_AVAILABLE'; u.source_access = 'unavailable';
        }
      } else {
        u.body_scope = scope === 'provided' ? 'body_returned' : 'partial';
        // OLTA registration dates do not establish a ruling date. Bind an undated
        // full text to this provider response without changing its authority or date.
        if (local && u.document_version === 'unknown' && u.body_scope === 'body_returned'
          && adapted.identity?.olta && adapted.identity.status !== 'conflict' && documentKey(adapted.identity)) {
          u.document_version = 'olta:snapshot:' + adapted.response_hash;
        }
        const fullTextContext = context?.get('fullText') ?? [];
        const separateBodyFields: string[] = [];
        const addField = (key: string) => {
          const value = doc[key] as string;
          // Keep the original passage, ID and hash. Storage chunks retain
          // absolute offsets even when a context range spans two chunks.
          add(u, 'document.' + key, value, 0, value.length, undefined, context?.get(key));
        };
        for (const key of fields) {
          const value = doc[key] as string;
          if (!local && key !== 'fullText' && typeof doc.fullText === 'string' && doc.fullText.includes(value)) {
            if (!taxContextField(key) && fullTextContext.length && needsSeparateTaxBody(doc.fullText, fullTextContext, value))
              separateBodyFields.push(key);
          } else addField(key);
        }
        // A separate agency field provides an unambiguous citation when the
        // same words also appear in a question. Append it after existing IDs.
        for (const key of separateBodyFields) addField(key);
      }
    } else if (tool === 'get_law_text') law(result, 'document', null, args);
    else if (tool === 'get_decision_text') {
      // Decision documents use their observed decision date as the version label,
      // like NTS documents above. The response/passages still have exact hashes.
      // This is not a statute effective date or a claim of current applicability.
      const version = adapted.identity?.status === 'observed' ? label(adapted.identity.date) : 'unknown';
      const { ranges, scope } = decisionText(result, args);
      const u = unit('document', null, label(args.id), version, scope);
      for (const { index, text, start, end } of ranges) add(u, `content[${index}].text`, text, start, end);
    } else if (discoveryTools.has(tool)) {
      const u = unit('discovery', null, 'unknown', 'unknown', 'discovery_only');
      if (isMaintenanceSearch(tool, args)) {
        const records = listedMaintenance(data);
        if (records.length) adapted.maintenance_records = records;
      }
      const texts = textBlocks(result);
      if (texts.length) texts.forEach(({ text, index }) => add(u, `content[${index}].text`, text));
      else if (Object.keys(data).length) add(u, 'structuredContent', JSON.stringify(data));
      if (data.total === 0 || (Array.isArray(data.items) && data.items.length === 0)) adapted.outcome = 'empty';
    }
  }
  adapted.document_id = adapted.units[0]?.document_id ?? 'unknown';
  adapted.document_version = adapted.units[0]?.document_version ?? 'unknown';
  const scopes = adapted.units.map(u => u.body_scope);
  adapted.body_scope = scopes.includes('partial') ? 'partial' : scopes.includes('body_returned') ? 'body_returned'
    : scopes.length && scopes.every(s => s === 'discovery_only') ? 'discovery_only' : 'unknown';
  return adapted;
}

/** Cap the serialized receipt, not just string character counts (Korean UTF-8 is multi-byte). */
export function boundEvidence<T extends { passages: Passage[]; units: EvidenceUnit[]; body_scope: BodyScope }>(receipt: T, byteLimit: number): T {
  let cut = false;
  if (receipt.passages.length > 32) { receipt.passages = receipt.passages.slice(0, 32); cut = true; }
  const size = () => Buffer.byteLength(JSON.stringify(receipt));
  while (size() > byteLimit && receipt.passages.length) {
    cut = true;
    const last = receipt.passages.at(-1)!;
    if (last.text.length > 128) {
      const budget = Math.max(0, Buffer.byteLength(last.text) - (size() - byteLimit) - 256);
      let end = Math.min(last.text.length, budget);
      while (end > 0 && Buffer.byteLength(last.text.slice(0, end)) > budget) end = Math.floor(end * 0.8);
      if (end > 0 && /[\uD800-\uDBFF]/.test(last.text[end - 1])) end--;
      last.text = last.text.slice(0, end); last.end = last.start + end; last.hash = digest(last.text);
      if (!last.text.trim()) receipt.passages.pop();
    } else receipt.passages.pop();
  }
  if (cut) {
    receipt.body_scope = 'partial';
    for (const u of receipt.units) if (u.body_scope === 'body_returned') u.body_scope = 'partial';
    for (const p of receipt.passages) if (p.body_scope === 'body_returned') p.body_scope = 'partial';
  }
  return receipt;
}
