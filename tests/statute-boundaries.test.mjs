import assert from 'node:assert/strict';
import test from 'node:test';
import { getLawText } from 'korean-law-mcp/tools/law-text';
import { statuteText } from '../dist/molegText.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';

// Only the HTTP payload is synthetic. The installed renderer chooses the
// separators, strips article prefixes and applies JO selection.
let serial = 879400;
const unit = (number, title, text = '', branch) => ({
  조문번호: String(number), 조문여부: '조문', 조문제목: title, 조문내용: text,
  ...(branch ? { 조문가지번호: String(branch) } : {}),
});
async function read(units, jo) {
  const args = { mst: String(++serial), ...(jo ? { jo } : {}) };
  const result = await getLawText({ getLawText: async () => JSON.stringify({ 법령: {
    기본정보: { 법령명_한글: '합성법', 시행일자: '20200101' }, 조문: { 조문단위: units },
  } }) }, args);
  assert.notEqual(result.isError, true);
  const e = adaptResearchEvidence('get_law_text', args, { result });
  const text = result.content[0].text;
  for (const p of e.passages) assert.equal(text.slice(p.start, p.end), p.text);
  return { e, text, parsed: statuteText(result, jo) };
}
function assertUncertain({ parsed, e, text }, articles) {
  assert.deepEqual(parsed.ambiguous_articles, articles);
  assert.equal(e.body_scope, 'discovery_only');
  assert.equal(e.statute_anchor, undefined);
  assert.deepEqual(e.passages.map(p => p.text), [text]);
  assert.ok(e.passages.every(p => !p.article));
}

for (const [article, next] of [
  ['제10조의2', unit(10, '(특례)', '제10조의2(특례) 별개 규정', 2)],
  ['제11조', unit(11, '(정의) <개정 2020. 12. 29.>', '제11조(정의) 별개 규정')],
  ['제11조', unit(11, '적용 범위', '제11조(적용 범위) 별개 규정')],
]) test('a blank article never receives the following body of ' + next.조문제목, async () => {
  const units = [unit(10, '(준용)'), next];
  assertUncertain(await read(units), ['제10조', article]);
  const { e } = await read(units, article);
  assert.deepEqual(e.statute_anchor.articles, [article]);
  assert.deepEqual(e.passages.map(p => [p.article, p.text]), [[article, '별개 규정']]);
});

test('repeated headings and revision dates alone are not bodies, while explicit deletion is text', async () => {
  for (const value of ['제10조', '제10조(준용)', '제10조(준용) <개정 2020. 1. 1.>', '제10조(준용)\n[전문개정 2020. 1. 1.]']) {
    const { e } = await read([unit(10, '준용', value)], '제10조');
    assert.equal(e.body_scope, 'unknown');
    assert.equal(e.statute_anchor, undefined);
  }
  const deletion = '삭제 <개정 2020. 1. 1.>';
  const { e } = await read([unit(10, '준용', '제10조(준용) ' + deletion)], '제10조');
  assert.equal(e.passages[0].text, deletion);
});

test('identical rendered bytes can mean either two articles or a first-line reference', async () => {
  const two = [unit(10, '(준용)'), unit(11, '(정의)', '제11조(정의) 정의 본문입니다.')];
  const body = '제11조 (정의)\n정의 본문입니다.';
  const one = [unit(10, '(준용)', '제10조(준용) ' + body)];
  const first = await read(two), second = await read(one);
  assert.equal(first.text, second.text);
  for (const value of [first, second]) assertUncertain(value, ['제10조', '제11조']);
  assert.equal((await read(one, '제10조')).e.passages[0].text, body);
  assert.equal((await read(two, '제11조')).e.passages[0].text, '정의 본문입니다.');
});

test('prose after a cross-reference remains under the original article with and without a space', async () => {
  for (const reference of ['제11조 (정의)에서 정한 기준을 준용한다(이하 같다)', '제11조(정의)에서 정한 기준을 준용한다(이하 같다)', '제11조 제1항']) {
    const body = reference + '\n2. 추가 규정';
    const units = [unit(10, '(준용)', '제10조(준용) ' + body)];
    for (const jo of [undefined, '제10조']) {
      const { e } = await read(units, jo);
      assert.deepEqual(e.statute_anchor.articles, ['제10조']);
      assert.deepEqual(e.passages.map(p => p.text), [body]);
    }
  }
});

test('a separate article disambiguates an earlier reference with the same heading', async () => {
  const body = '제11조 (정의)\n용어는 위 규정을 따른다.';
  const { e } = await read([unit(10, '(준용)', '제10조(준용) ' + body), unit(11, '(정의)', '제11조(정의) 별개 규정')]);
  assert.deepEqual(e.passages.map(p => [p.article, p.text]), [['제10조', body], ['제11조', '별개 규정']]);
});

test('a paragraph break before an explicit reference does not make it a title', async () => {
  for (const reference of ['제11조(정의)에서 정한 기준을 준용한다.', '제9조 이하에서 정하는 사항', '제9조 (정의)']) {
    const body = '첫 문단.\n\n' + reference + '\n2. 추가 규정';
    for (const jo of [undefined, '제10조']) {
      const { e } = await read([unit(10, '(준용)', '제10조(준용) ' + body)], jo);
      assert.deepEqual(e.passages.map(p => [p.article, p.text]), [['제10조', body]]);
    }
  }
});

for (const title of ['취득세 등의 감면.', '(구)소득세법 적용례']) {
  test('a punctuation-bearing or prefixed title cannot leak the next article into a citation: ' + title, async () => {
    const second = unit(2, title, '제2조 별도 규정.');
    for (const body of ['제1조(목적) 첫 규정.', '']) {
      const units = [unit(1, '목적', body), second];
      assertUncertain(await read(units), ['제1조', '제2조']);
      const { e } = await read(units, '제2조');
      assert.deepEqual(e.passages.map(p => [p.article, p.text]), [['제2조', '별도 규정.']]);
    }
    const reference = '첫 문단.\n\n제2조 ' + title + '\n별도 규정.';
    const one = [unit(1, '목적', '제1조(목적) ' + reference)];
    assertUncertain(await read(one), ['제1조', '제2조']);
    assert.equal((await read(one, '제1조')).e.passages[0].text, reference);
  });
}

test('a forward reference after a blank line can have exactly the bytes of a second article', async () => {
  for (const title of ['각 호의 어느 하나에 해당하는 경우', '제2항에 따른 사항', '제1항의 규정에 따라']) {
    const body = '첫 문단.\n\n제11조 ' + title + '\n2. 추가 규정';
    const one = [unit(10, '(준용)', '제10조(준용) ' + body)];
    const two = [unit(10, '(준용)', '제10조(준용) 첫 문단.'), unit(11, title, '2. 추가 규정')];
    const broad = await read(one);
    assert.equal(broad.text, (await read(two)).text);
    assertUncertain(broad, ['제10조', '제11조']);
    assert.equal((await read(one, '제10조')).e.passages[0].text, body);
    assert.equal((await read(two, '제10조')).e.passages[0].text, '첫 문단.');
  }
});

test('adjacent legacy headings retain every distinct candidate, including the first and subsequent branches', () => {
  const text = '법령명: 합성법\r\n시행일: 20200101\r\n\r\n제10조(준용)\r\n제10조의2(특례)\r\n제10조의3(요건) <개정 2020. 12. 29.>\r\n본문';
  const parsed = statuteText({ content: [{ type: 'text', text }] });
  assert.equal(parsed.scope, 'discovery_only');
  assert.deepEqual(parsed.ambiguous_articles, ['제10조', '제10조의2', '제10조의3']);
});

for (const reference of ['제2조 제1항에 따른 기준을 적용한다', '제2조(정의)에서 정한 용어를 사용한다']) {
  for (const tail of ['', '\n적용 시기는 공포일부터다.']) {
    test('an unnumbered decree retains ' + reference + (tail ? ' and its following line' : ' on its last line'), async () => {
      const body = '이 영의 적용 기준은 다음과 같다.\n' + reference + tail;
      const { e } = await read([{ 조문번호: '0', 조문여부: '전문', 조문내용: body }]);
      assert.equal(e.body_scope, 'body_returned');
      assert.equal(e.statute_anchor, undefined);
      assert.deepEqual(e.passages.map(p => [p.article, p.text]), [[undefined, body]]);
    });
  }
}

for (const title of ['제1항의 적용 특례', '제1항에 따른 특례', '각 호의 적용 범위', '제1항 및 제2항의 적용 특례']) {
  test('an opening title indistinguishable from an unnumbered decree requires JO: ' + title, async () => {
    const units = [unit(2, title, '제2조(' + title + ') 해당 규정을 적용한다.')];
    const decree = [{ 조문번호: '0', 조문여부: '전문', 조문내용: '제2조 ' + title + '\n해당 규정을 적용한다.' }];
    const broad = await read(units);
    assert.equal(broad.text, (await read(decree)).text);
    assertUncertain(broad, ['제2조']);
    const { e } = await read(units, '제2조');
    assert.deepEqual(e.statute_anchor.articles, ['제2조']);
    assert.deepEqual(e.passages.map(p => [p.article, p.text]), [['제2조', '해당 규정을 적용한다.']]);
  });
  test('a later title cannot donate its body to the first article: ' + title, async () => {
    const first = unit(1, '목적', '제1조(목적) 첫 규정.');
    const second = unit(2, title, '제2조(' + title + ') 별도 규정.');
    assertUncertain(await read([first, second]), ['제1조', '제2조']);
    assertUncertain(await read([unit(1, '목적'), second]), ['제1조', '제2조']);
    const { e } = await read([first, second], '제2조');
    assert.deepEqual(e.passages.map(p => [p.article, p.text]), [['제2조', '별도 규정.']]);
  });
}

test('a reference opening an unnumbered decree cannot turn its next line into an article', async () => {
  for (const line of ['제2조 제1항에 따른 금액은 다음과 같다.', '제2조(정의)에서 정한 용어를 사용한다']) {
    const body = line + '\n1. 합성 금액이다.';
    const { e } = await read([{ 조문번호: '0', 조문여부: '전문', 조문내용: body }]);
    assert.equal(e.body_scope, 'body_returned');
    assert.equal(e.statute_anchor, undefined);
    assert.deepEqual(e.passages.map(p => [p.article, p.text]), [[undefined, body]]);
  }
});
