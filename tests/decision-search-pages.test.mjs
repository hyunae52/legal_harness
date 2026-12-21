import assert from 'node:assert/strict';
import test from 'node:test';
import { searchDecisions, SearchDecisionsSchema } from 'korean-law-mcp/tools/unified-decisions';
import { classifyRetrieval } from '../dist/retrievalOutcome.js';
import { observeSearch } from '../dist/researchSearch.js';

const domains = ['constitutional', 'admin_appeal', 'ftc', 'pipc', 'nlrc', 'iaciac', 'eiac', 'acr', 'appeal_review', 'acr_special'];
async function rendered(domain, { page = 1, total = 1, ids = ['1234'], display = 20 } = {}) {
  const reference = domain === 'constitutional' ? '2020헌바1' : '2020-1';
  const args = SearchDecisionsSchema.parse({ domain, query: reference + ' 변경', page, display });
  let sent;
  const result = await searchDecisions({ fetchApi: async ({ target, extraParams }) => {
    sent = extraParams;
    const constitutional = target === 'detc', special = target.endsWith('SpecialDecc');
    const row = constitutional ? 'Detc' : special ? 'decc' : target;
    const root = constitutional ? 'DetcSearch' : row[0].toUpperCase() + row.slice(1);
    const idField = constitutional ? '헌재결정례일련번호' : special ? '특별행정심판재결례일련번호'
      : target === 'decc' ? '행정심판재결례일련번호' : '결정일련번호';
    const number = special ? '청구번호' : '사건번호', date = constitutional ? '종국일자' : '의결일자';
    const items = ids.map(id => '<' + row + ' id="1"><' + idField + '>' + id + '</' + idField + '><사건명>합성 사건</사건명><'
      + number + '>' + reference + '</' + number + '><' + date + '>20200229</' + date + '></' + row + '>').join('');
    return '<' + root + '><totalCnt>' + total + '</totalCnt><page>' + page + '</page>' + items + '</' + root + '>';
  } }, args);
  assert.deepEqual(sent, { query: reference + ' 변경', page: String(page), display: String(display) });
  return { args, result };
}

const observe = (args, result) => observeSearch('search_decisions', args, { result });
for (const domain of domains) {
  test('pinned decision list and empty proof policy for ' + domain, async () => {
    const { args, result } = await rendered(domain, { page: 2, total: 21 });
    const list = observe(args, result);
    assert.equal(list.status, 'complete', JSON.stringify(list));
    assert.equal(list.total, 21);
    assert.equal(list.has_more, false);
    assert.equal(list.hits[0].key, 'moleg:' + domain + ':1234');
    assert.equal(list.hits[0].identity.document_number, args.query.split(' ')[0]);
    assert.equal(list.hits[0].identity.date, '20200229');
    assert.equal(list.hits[0].identity.status, 'observed');
    assert.equal(observe({ ...args, page: 1 }, result).status, 'partial');
    assert.equal(observe({ ...args, domain: domain === 'ftc' ? 'pipc' : 'ftc' }, result).status, 'partial');

    const zero = await rendered(domain, { total: 0, ids: [] });
    assert.equal(observe(zero.args, zero.result).error_code, 'SEARCH_EMPTY_UNPROVED');
    const decision = classifyRetrieval('search_decisions', zero.args, { name: 'law', version: '4.15.58' }, zero.result);
    const empty = observe(zero.args, decision.result);
    if (['constitutional', 'admin_appeal', 'appeal_review', 'acr_special'].includes(domain)) {
      assert.equal(empty.status, 'complete');
      assert.equal(empty.total, 0);
    } else {
      assert.equal(empty.error_code, 'SEARCH_EMPTY_UNPROVED');
      assert.equal(empty.total, null);
    }
  });
}

test('decision pages require unique serials, an exact row count and a supported list scope', async () => {
  const { args, result } = await rendered('admin_appeal', { total: 3, display: 2, ids: ['1234', '5678'] });
  const page = observe(args, result);
  assert.equal(page.status, 'complete');
  assert.equal(page.has_more, true);
  const original = result.content[0].text;
  for (const text of [original.replace('5678', '1234'), original.replace('5678', 'N/A'), original.replace('5678', '0'),
    original.replace('총 3건', '총 1건'), original.replace('사건번호:', '청구번호:'), original.replace('의결일:', '등록일:'),
    original + '[응답 크기 제한]', '행정심판례 검색 결과 (총 0건, 1페이지):\n\n']) {
    assert.equal(observe(args, { content: [{ type: 'text', text }] }).status, 'partial', text);
  }
  assert.equal(observe({ ...args, options: { search: 2 } }, result).status, 'partial');
  assert.equal(observe({ ...args, options: { caseNumber: '2020-1' } }, result).status, 'partial');
});
