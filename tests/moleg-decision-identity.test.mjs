import assert from 'node:assert/strict';
import test from 'node:test';
import { getDecisionText } from 'korean-law-mcp/tools/unified-decisions';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { nonTaxDecisionIdentity, observeIdentity } from '../dist/researchIdentity.js';

const providers = {
  constitutional: ['DetcService', '헌법재판소'],
  admin_appeal: ['DeccService', '중앙행정심판위원회'],
  appeal_review: ['SpecialDeccService', '소청심사위원회'],
  acr_special: ['SpecialDeccService', '국민권익위원회'],
  ftc: ['FtcService', '공정거래위원회'],
  pipc: ['PpcService', '개인정보보호위원회'],
  nlrc: ['NlrcService', '중앙노동위원회'],
  iaciac: ['IaciacService', '산업재해보상보험재심사위원회'],
  eiac: ['EiacService', '고용보험심사위원회'],
  acr: ['AcrService', '국민권익위원회'],
};
let serial = 881500;
const read = (args, result) => adaptResearchEvidence('get_decision_text', args, { result });

// Use the installed unified handler, including provider-specific date labels
// and the committee service's fallback from 사건번호 to 의안번호.
async function render(domain, document) {
  const [service] = providers[domain];
  const args = { domain, id: String(++serial), full: true };
  const result = await getDecisionText({ fetchApi: async () => JSON.stringify({ [service]: document }) }, args);
  assert.notEqual(result.isError, true);
  return { args, result, e: read(args, result) };
}

for (const [domain, [service, agency]] of Object.entries(providers)) {
  const constitutional = domain === 'constitutional', special = service === 'SpecialDeccService';
  const appeal = domain === 'admin_appeal' || special;
  const number = constitutional ? '2023헌바123' : '2023-1234';
  const date = '20240229';
  const fields = constitutional ? { 사건번호: number, 종국일자: date, 결정내용: '합성 결정' }
    : appeal ? { [special ? '청구번호' : '사건번호']: number, 재결청: agency, 의결일자: date, 이유: '합성 이유' }
    : { 의안번호: number, 결정일자: date, 결정내용: '합성 결정' };
  test(domain + ' binds its observed date and public number to the correct issuer', async () => {
    const { args, e } = await render(domain, fields);
    assert.equal(e.body_scope, 'body_returned');
    assert.equal(e.identity.status, 'observed');
    assert.equal(e.identity.family, domain);
    assert.equal(e.identity.kind, constitutional ? 'constitutional_court' : 'other');
    assert.equal(e.identity.agency, agency);
    assert.equal(e.identity.document_number, number);
    assert.equal(e.document_version, date);
    const issuer = e.identity.observations.find(o => o.field === 'issuingAgency');
    assert.equal(issuer.location, appeal ? 'provider_header.재결청' : 'provider_domain.' + domain);
    assert.ok(e.identity.observations.some(o => o.field === 'documentType' && o.location === 'provider_domain.' + domain));
    const row = nonTaxDecisionIdentity(domain, args.id, number, date, appeal ? agency : null);
    for (const field of ['document_number', 'document_id', 'family', 'kind', 'date', 'agency', 'status']) {
      assert.equal(e.identity[field], row[field]);
    }
  });

  test(domain + ' never borrows missing identity from the decision text', async () => {
    const quote = '인용한 다른 결정\n사건번호: 2023헌바99\n청구번호: 2023-22\n법원: 헌법재판소\n재결청: 합성기관';
    const { e } = await render(domain, { ...fields, 사건번호: 'N/A', 의안번호: '-', 청구번호: '해당 없음',
      [appeal ? '이유' : '결정내용']: quote });
    assert.equal(e.identity.status, 'unknown');
    assert.equal(e.identity.kind, 'unknown');
    assert.equal(e.identity.document_number, null);
    assert.equal(e.document_version, 'unknown');
  });
}

test('special appeal rows and details match by claim number while preserving both identifiers', async () => {
  const { args, e } = await render('appeal_review', { 사건번호: '사건-123', 청구번호: '청구-456',
    의결일자: '20240115', 재결청: '소청심사위원회', 이유: '합성 이유' });
  const row = nonTaxDecisionIdentity(args.domain, args.id, '청구-456', '20240115', null);
  assert.equal(e.identity.document_number, row.document_number);
  assert.ok(e.identity.observations.some(o => o.field === 'caseNumber' && o.value === '사건-123'));
  assert.ok(e.identity.observations.some(o => o.field === 'claimNumber' && o.value === '청구-456'));
});

test('conflicting issuer, incompatible number or duplicated metadata cannot be promoted by the route', async () => {
  const { args, result } = await render('constitutional', { 사건번호: '97헌바26', 종국일자: '20240115', 전문: '합성 결정' });
  for (const line of ['법원: 대법원', '사건번호: 2024헌가123', '종국일자: 20230115']) {
    const text = result.content[0].text.replace('기본 정보:\n', '기본 정보:\n  ' + line + '\n');
    const e = read(args, { content: [{ type: 'text', text }] });
    assert.equal(e.identity.status, 'conflict');
    assert.equal(e.document_version, 'unknown');
  }
  const wrong = await render('constitutional', { 사건번호: '2024두123', 종국일자: '20240115', 전문: '합성 결정' });
  assert.equal(wrong.e.identity.status, 'conflict');
  const appeal = await render('admin_appeal', { 사건번호: '2024-123', 재결청: '대법원', 의결일자: '20240115', 이유: '합성 이유' });
  assert.equal(appeal.e.identity.status, 'conflict');
  assert.equal(observeIdentity('get_decision_text', { ...args, domain: 'ftc' }, result).status, 'conflict');
});

test('invalid ruling dates cannot borrow registration or disposition dates', async () => {
  const invalid = await render('ftc', { 의안번호: '2023-123', 결정일자: '20250229', 등록일: '20240115', 결정내용: '합성 결정' });
  const missing = await render('admin_appeal', { 사건번호: '2024-123', 재결청: '중앙행정심판위원회', 처분일자: '20240115', 이유: '합성 이유' });
  for (const { e } of [invalid, missing]) {
    assert.equal(e.identity.date, null);
    assert.equal(e.document_version, 'unknown');
  }
});
