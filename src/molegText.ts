import { documentDateIso, observedDocumentDate, shortened, textBlocks, type BodyScope } from './providerText.js';

interface TextRange {
  index: number;
  text: string;
  start: number;
  end: number;
  article?: string;
}

interface ParsedText {
  scope: BodyScope;
  ranges: TextRange[];
}

/** Only accept a complete article reference. The upstream converter also extracts digits from unrelated text. */
export function requestedArticle(jo: unknown): string | undefined {
  if (typeof jo !== 'string') return;
  const value = jo.trim();
  const match = /^(\d{4})(\d{2})$/.exec(value) ?? /^(\d{1,4})(?:-(\d{1,2}))?$/.exec(value)
    ?? /^제?\s*(\d{1,4})\s*조(?:\s*의\s*(\d{1,2}))?(?:\s*제?\s*\d+\s*항)?(?:\s*제?\s*\d+\s*호)?(?:\s*[가-하]\s*목)?$/.exec(value);
  if (!match || !Number(match[1])) return;
  const branch = Number(match[2]);
  return '제' + Number(match[1]) + '조' + (branch ? '의' + branch : '');
}

export type Section = { section: 'article'; article: string } | { section: 'addenda' | 'full' | 'invalid' };
export function requestedSection(args: Record<string, unknown>): Section {
  if (args.jo === undefined) return { section: 'full' };
  if (typeof args.jo === 'string' && args.jo.trim() === '부칙') return { section: 'addenda' };
  const article = requestedArticle(args.jo);
  return article ? { section: 'article', article } : { section: 'invalid' };
}

// The renderer puts a title after a space, or emits only an article number.
// Legacy responses can enclose the title in parentheses. A reference such as
// "제119조에도" is body text even when it starts a line.
const articleHeading = /^(제\d+조(?:의\d+)?)(?:[ \t(][^\r\n]*)?(?:\r?\n|$)/gm;
const addendumHeading = /^부칙(?=[ \t<(\r\n]|$)(?![ \t]+\d+건)[^\r\n]*(?:\r?\n|$)/gm;
const providerHint = /^(?:특정 조문 조회:|여러 조문 일괄 조회:|나머지 조문 조회:|부칙[ \t]+\d+건:[ \t]*get_law_text|\[응답 크기 제한\]|⚠️[ \t]*\[위험신호\])/m;

/** The provider may retry an as-of request against another enactment. Only its
 * opening notice identifies that MST. A citation inside the body cannot do so. */
function resolvedStatute(prefix: string, name: string | undefined, effective: string | null) {
  const match = /^ℹ️ efYd=(\d{8}|\d{4}-\d\d-\d\d)([^\r\n]+)조회했습니다: 시행 (\d{4}\.\d{2}\.\d{2}), 공포 제\d*호[^,\r\n]*, MST (\d+)(?:, 당시 법령명 「([^」\r\n]+)」)?(, 법령ID가 다른 동명 구법[^\r\n]*)?\r?\n$/.exec(prefix);
  if (!match) return;
  const [, day, reason, date, mst, title, prior] = match;
  const asOf = documentDateIso(day), version = documentDateIso(date);
  if (!asOf || !version || version !== documentDateIso(effective) || version > asOf || (title && title !== name)) return;
  const original = /^는 MST (\d+)의 시행일이 아니라 다른 공포본의 시행일이어서 그 버전으로 $/.exec(reason);
  const byLawId = reason === ' 버전은 lawId 로는 조회되지 않아 MST 로 ';
  if (version === asOf ? !original && !byLawId
    : reason !== '는 이 법령의 시행일이 아니어서, 그날(' + asOf.replaceAll('-', '.') + ') 시행 중이던 버전으로 ') return;
  return { mst, as_of: asOf, original_mst: original?.[1], by_law_id: byLawId, prior_law: !!prior };
}

/** Read dates only in the opening metadata, never from a quotation in the body. */
export function statuteHeader(text: string) {
  const match = /^법령명:[^\r\n]*(?:\r?\n(?:\(구 법령명:|공포일:|시행일:|ℹ️ |⚠️ )[^\r\n]*)*/m.exec(text);
  const header = match?.[0] ?? '', prefix = text.slice(0, match?.index ?? 0);
  const name = /^법령명:[ \t]*([^\r\n]+)/m.exec(header)?.[1]?.trim();
  const effective = observedDocumentDate(/^시행일:[ \t]*(\d{8})[ \t]*$/m.exec(header)?.[1]);
  const resolution = resolvedStatute(prefix, name, effective);
  return {
    name, effective, resolution, invalidResolution: !resolution && /efYd\s*=/.test(prefix),
    promulgation: observedDocumentDate(/^공포일:[ \t]*(\d{8})[ \t]*$/m.exec(header)?.[1]),
    headerEnd: match && (!prefix || resolution) ? match.index + header.length : undefined,
  };
}

function articleLineKind(line: RegExpExecArray, separated = false) {
  const suffix = line[0].slice(line[1].length), title = suffix.trim();
  // formatArticleUnit inserts a space before every title. Attached prose
  // (제2조(정의)에서...) is a reference. With a space, even a parenthesized
  // prefix or a sentence-ending period can belong to the next article's title.
  if (/^\([^()]*\)[가-힣]/.test(suffix)) return 'reference';
  if (!separated && (/^\([^()]*\)에서\s/.test(title) || /^제\s*\d+\s*[항호]$/.test(title)
    || /^(?:제\s*\d+\s*[항호]|에(?:도|서)?\s).*[가-힣][.!?]$/.test(title))) return 'reference';
  return /[.!?]$/.test(title) || /^(?:\([^()]*\)[가-힣]|제\s*\d+\s*[항호]|각\s*호(?:의|\s|$)|이하에서)/.test(title) ? 'ambiguous' : 'heading';
}

const afterBlankLine = (text: string, at: number) => /\r?\n\r?\n$/.test(text.slice(Math.max(0, at - 4), at));

function followsArticle(previous: RegExpExecArray, current: RegExpExecArray) {
  // The renderer emits articles in order. A branch can start at 의2, and
  // omitted article numbers are not evidence that the line is a reference.
  const [article, branch = 0] = previous[1].match(/\d+/g)!.map(Number);
  const [next, sub = 0] = current[1].match(/\d+/g)!.map(Number);
  return next > article || (next === article && sub > branch);
}

function mainHeadings(text: string, singleArticle: boolean, ambiguous: Set<string>, headerEnd = 0) {
  // Only a JO lookup identifies a specific article independently of its
  // heading. An unnumbered decree can itself begin with a citation.
  const lines: RegExpExecArray[] = [];
  const headings: RegExpExecArray[] = [];
  for (const line of text.matchAll(articleHeading)) {
    const previous = headings.at(-1);
    const separated = !!previous && afterBlankLine(text, line.index);
    const kind = articleLineKind(line, separated);
    if (singleArticle) {
      if (kind !== 'heading' && (previous || text.slice(headerEnd, line.index).trim())) continue;
    } else {
      if (kind === 'reference') continue;
      if (!previous && headerEnd && text.slice(headerEnd, line.index).trim()) return [];
    }
    lines.push(line);
    if (previous && (!followsArticle(previous, line) || !separated)) continue;
    if (!singleArticle && kind === 'ambiguous') {
      if (previous) ambiguous.add(previous[1]);
      ambiguous.add(line[1]);
    }
    headings.push(line);
  }
  if (singleArticle || lines.length === headings.length) return headings;
  // A separately rendered article disambiguates an earlier reference to it.
  // Otherwise an empty article followed by a title and a first-line citation
  // can produce identical bytes. Retain both numbers for explicit JO reads.
  const separate = new Map(headings.map(m => [m[1], m]));
  let previous = lines[0];
  for (const line of lines.slice(1)) {
    if (separate.get(line[1]) === line) previous = line;
    else if (!separate.has(line[1]) && previous.index + previous[0].length === line.index && followsArticle(previous, line)) {
      ambiguous.add(previous[1]);
      ambiguous.add(line[1]);
      previous = line;
    }
  }
  return headings;
}

/** When stripping the title would leave no text, the renderer can repeat
 * the title as content. A revision tag alone also supplies no operative text. */
function hasProvisionText(heading: RegExpExecArray, body: string) {
  const text = body.replace(/<(?:개정|신설|전문개정)[^<>]*>|\[(?:전문개정|본조신설|제목개정)[^\[\]]*\]/g, '').trim();
  if (!text || text === heading[1]) return false;
  const title = (value: string) => value.slice(heading[1].length).trim().replace(/^\(([^()]*)\)$/, '$1');
  return !text.startsWith(heading[1]) || title(text) !== title(heading[0]);
}

export function statuteText(result: Record<string, unknown>, jo: unknown):
    ParsedText & { version: string; name?: string; mismatch?: boolean; addenda?: boolean; unnumbered?: boolean; ambiguous_articles?: string[] } {
  const blocks = textBlocks(result), joined = blocks.map(b => b.text).join('\n');
  const { name, effective, headerEnd, invalidResolution } = statuteHeader(joined);
  const version = effective ?? 'unknown';
  const target = requestedSection({ jo });
  const requested = target.section === 'article' ? target.article : undefined;
  const mismatch = { version, scope: 'unknown' as const, ranges: [], mismatch: true };
  if (target.section === 'invalid' || invalidResolution) return mismatch;
  if (/^목차[ \t]*\(총[ \t]*\d+개 조문[ \t]*[),]/m.test(joined)) {
    return { version, scope: 'discovery_only', ranges: blocks.map(b => ({ ...b, start: 0, end: b.text.length })) };
  }
  if (!name) return { version, scope: 'unknown', ranges: [] };
  const annex = joined.search(addendumHeading), main = joined.search(articleHeading);
  const annexFirst = annex >= 0 && (main < 0 || annex < main);
  if ((requested && annexFirst) || (target.section === 'addenda' && !annexFirst && main >= 0)) return mismatch;
  const addenda = target.section === 'addenda' || annexFirst || /^부칙[ \t]+\d+건[ \t]*\(최근 공포부터\)/m.test(joined);
  const partial = shortened(joined);
  const ranges: TextRange[] = [];
  const ambiguous = new Set<string>();
  for (const { index, text } of blocks) {
    const headings = addenda ? [...text.matchAll(addendumHeading)]
      : mainHeadings(text, !!requested, ambiguous, index === blocks[0].index ? headerEnd : 0);
    // A short decree can consist of one unnumbered 전문. Require the renderer's
    // header separator and exclude navigation, diagnostic text and empty titles.
    if (!headings.length && !addenda && !requested && blocks.length === 1 && headerEnd !== undefined) {
      const separator = /^\r?\n\r?\n/.exec(text.slice(headerEnd));
      const start = headerEnd + (separator?.[0].length ?? 0);
      const body = text.slice(start).split(providerHint, 1)[0].trimEnd();
      const first = body.matchAll(articleHeading).next().value;
      const openingReference = first?.index === 0 && articleLineKind(first) === 'reference';
      if (separator && body && (openingReference || !/^(?:부칙|제\s*\d+\s*(?:편|장|절|관|조)|목차|\[|⚠️|ℹ️|→)/.test(body.trimStart()))) {
        ranges.push({ index, text, start, end: start + body.length });
        return { name, version, unnumbered: true, scope: partial ? 'partial' : 'body_returned', ranges };
      }
    }
    for (let n = 0; n < headings.length; n++) {
      const heading = headings[n];
      if (requested && (addenda || requestedArticle(heading[1]) !== requested)) return mismatch;
      const bodyStart = heading.index + heading[0].length;
      let end = headings[n + 1]?.index ?? text.length;
      const hint = providerHint.exec(text.slice(bodyStart, end));
      if (hint) end = bodyStart + hint.index;
      const body = text.slice(bodyStart, end);
      if (addenda ? !body.trim() : !hasProvisionText(heading, body)) continue;
      // An annex may contain complete provisions inline. Preserve its amendment
      // header and all annex provisions together, without a main-law anchor.
      let start = addenda ? heading.index : bodyStart;
      while (start < end && /\s/.test(text[start])) start++;
      while (end > start && /\s/.test(text[end - 1])) end--;
      ranges.push({ index, text, start, end, article: addenda || partial ? undefined : heading[1] });
    }
  }
  if (ambiguous.size) return { name, version, scope: 'discovery_only', ambiguous_articles: [...ambiguous],
    ranges: blocks.map(b => ({ ...b, start: 0, end: b.text.length })) };
  return { name, version, addenda, scope: !ranges.length ? 'unknown' : partial ? 'partial' : 'body_returned', ranges };
}

// The last two source labels can put a URL or attribution on the same line.
const section = /^[ \t]*(?:【([^】\r\n]+)】|\[([^\]\r\n]+)\]|(?:■|▶)[ \t]*([^\r\n]+)|([가-힣]+):|(원문[ \t]*링크|출처):[^\r\n]*)[ \t]*(?:\r?\n|$)/gm;
const decisionSections = new Map([
  ['판결내용', 'opinion'], ['판결전문', 'opinion'], ['전문', 'opinion'], ['본문', 'opinion'], ['결정내용', 'opinion'], ['의결내용', 'opinion'],
  ['이유', 'reason'], ['재결이유', 'reason'], ['결정이유', 'reason'], ['주문', 'order'],
  ['판시사항', 'summary'], ['판결요지', 'summary'], ['참조조문', 'summary'], ['결정요지', 'summary'],
  ['재결요지', 'summary'], ['요지', 'summary'], ['청구취지', 'summary'], ['판정사항', 'summary'],
  ['질의', 'summary'], ['질의요지', 'summary'], ['사실관계', 'summary'],
  ['회신', 'reply'], ['회신내용', 'reply'], ['회답', 'reply'],
  ['참조판례', 'references'], ['관련법령', 'references'], ['관계법령', 'references'], ['따른결정', 'references'],
  ['참조결정', 'references'], ['원문링크', 'references'], ['출처', 'references'],
]);

/** Do not treat a quoted case number or issuing agency as metadata. */
export function decisionHeader(text: string) {
  const prefix = text.slice(0, 4000);
  const boundary = prefix.search(section);
  return boundary === -1 ? prefix : prefix.slice(0, boundary);
}

export function decisionText(result: Record<string, unknown>, args: Record<string, unknown>): ParsedText {
  const blocks = textBlocks(result), ranges: TextRange[] = [];
  const precedent = args.domain === 'precedent' || args.domain === 'prec';
  let hasBody = false;
  for (const { index, text } of blocks) {
    // Filter before computing the end of a section. A numbered paragraph [1]
    // or [2] belongs to the preceding section, including its exact line breaks.
    const sections = [...text.matchAll(section)].flatMap(m => {
      const kind = decisionSections.get((m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]).replace(/\s+/g, ''));
      return kind ? [{ kind, field: m[4], index: m.index, start: m.index + m[0].length }] : [];
    });
    // The renderer separates its fields by a blank line. Bracketed headings
    // belong to the enclosing field, even when a summary quotes another case.
    // korean-law-mcp 4.15.58 formatPrecedentText ends 전문 with one newline
    // and summaries/references with two. Recheck tests/source-policy.test.mjs
    // on upgrades: a quoted 전문: can otherwise look like the final field.
    const summaryOnly = precedent && afterBlankLine(text, text.length);
    let outer: string | undefined;
    for (let n = 0; n < sections.length; n++) {
      const { kind, field, index: at, start } = sections[n], end = sections[n + 1]?.index ?? text.length;
      const opinionField = !precedent || (field === '전문' && (!outer || !summaryOnly));
      if (field && (!n || afterBlankLine(text, at)) && outer !== 'opinion'
        && (kind !== 'opinion' || opinionField)) outer = kind;
      if (outer === 'references' || kind === 'references' || !text.slice(start, end).trim()) continue;
      // Only an opinion, its reasons, or a separately rendered reply/reason
      // establishes a body. Orders and questions remain inspectable context.
      if ((outer === 'opinion' && (kind === 'opinion' || kind === 'reason'))
        || (!precedent && outer === kind && (kind === 'reason' || kind === 'reply'))) hasBody = true;
      ranges.push({ index, text, start, end });
    }
  }
  const complete = args.full === true && hasBody && !blocks.some(block => shortened(block.text));
  return { ranges, scope: !ranges.length ? 'unknown' : complete ? 'body_returned' : 'partial' };
}
