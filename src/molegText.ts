import { lawJoCode } from 'korean-law-mcp/lib/law-jo';
import { shortened, textBlocks, type BodyScope } from './providerText.js';
import { observedDocumentDate } from './researchIdentity.js';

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

/** Match the public JO conversion used by get_law_text, including six-digit JO and branch numbers. */
export function requestedArticle(jo: unknown): string | undefined {
  if (typeof jo !== 'string' || !jo.trim() || jo.trim() === '부칙') return;
  try {
    const code = lawJoCode(jo), branch = Number(code.slice(4));
    return '제' + Number(code.slice(0, 4)) + '조' + (branch ? '의' + branch : '');
  } catch { return; }
}

// The renderer puts a title after a space, or emits only an article number.
// Legacy responses can enclose the title in parentheses. A reference such as
// "제119조에도" is body text even when it starts a line.
const articleHeading = /^(제\d+조(?:의\d+)?)(?:[ \t]+[^\r\n]*|\([^\r\n]*\)[ \t]*)?(?:\r?\n|$)/gm;
const addendumHeading = /^부칙(?=[ \t<(\r\n]|$)(?![ \t]+\d+건)[^\r\n]*(?:\r?\n|$)/gm;
const providerHint = /^(?:특정 조문 조회:|여러 조문 일괄 조회:|나머지 조문 조회:|부칙[ \t]+\d+건:[ \t]*get_law_text|\[응답 크기 제한\]|⚠️[ \t]*\[위험신호\])/m;

export function statuteText(result: Record<string, unknown>, jo: unknown):
    ParsedText & { version: string; name?: string; mismatch?: boolean; addenda?: boolean } {
  const blocks = textBlocks(result), joined = blocks.map(b => b.text).join('\n');
  const version = observedDocumentDate(/^시행일:[ \t]*(\d{8})[ \t]*$/m.exec(joined)?.[1]) ?? 'unknown';
  if (/^목차[ \t]*\(총[ \t]*\d+개 조문[ \t]*[),]/m.test(joined)) {
    return { version, scope: 'discovery_only', ranges: blocks.map(b => ({ ...b, start: 0, end: b.text.length })) };
  }
  const name = /^법령명:[ \t]*([^\r\n]+)/m.exec(joined)?.[1]?.trim();
  if (!name) return { version, scope: 'unknown', ranges: [] };
  const addenda = (typeof jo === 'string' && jo.trim() === '부칙') || /^부칙[ \t]+\d+건[ \t]*\(최근 공포부터\)/m.test(joined);
  const requested = requestedArticle(jo);
  const partial = shortened(joined);
  const ranges: TextRange[] = [];
  for (const { index, text } of blocks) {
    // In a multi-article result each rendered body ends with a blank line.
    // In particular the first body line, even a spaced cross-reference, is never a new heading.
    const headings = addenda ? [...text.matchAll(addendumHeading)] : [...text.matchAll(articleHeading)]
      .filter((m, n) => !n || /\r?\n\r?\n$/.test(text.slice(Math.max(0, m.index - 4), m.index)));
    for (let n = 0; n < headings.length; n++) {
      const heading = headings[n];
      if (requested && (addenda || requestedArticle(heading[1]) !== requested)) {
        return { version, scope: 'unknown', ranges: [], mismatch: true };
      }
      const bodyStart = heading.index + heading[0].length;
      let end = headings[n + 1]?.index ?? text.length;
      const hint = providerHint.exec(text.slice(bodyStart, end));
      if (hint) end = bodyStart + hint.index;
      if (!text.slice(bodyStart, end).trim()) continue;
      // An annex may contain complete provisions inline. Preserve its amendment
      // header and all annex provisions together, without a main-law anchor.
      let start = addenda ? heading.index : bodyStart;
      while (start < end && /\s/.test(text[start])) start++;
      while (end > start && /\s/.test(text[end - 1])) end--;
      ranges.push({ index, text, start, end, article: addenda || partial ? undefined : heading[1] });
    }
  }
  return { name, version, addenda, scope: !ranges.length ? 'unknown' : partial ? 'partial' : 'body_returned', ranges };
}

const section = /^(?:【([^】\r\n]+)】|\[([^\]\r\n]+)\]|(?:■|▶)[ \t]*([^\r\n]+)|([가-힣]+):)[ \t]*\r?\n/gm;
const decisionSections = new Map([
  ['판결내용', 'opinion'], ['판결전문', 'opinion'], ['전문', 'opinion'], ['이유', 'nested'], ['주문', 'nested'],
  ['판시사항', 'summary'], ['판결요지', 'summary'], ['참조조문', 'summary'], ['결정요지', 'summary'],
  ['회신', 'body'], ['질의', 'body'], ['사실관계', 'body'], ['참조판례', 'references'],
]);

export function decisionText(result: Record<string, unknown>, args: Record<string, unknown>): ParsedText {
  const blocks = textBlocks(result), ranges: TextRange[] = [];
  const precedent = args.domain === 'precedent' || args.domain === 'prec';
  let hasBody = false;
  for (const { index, text } of blocks) {
    // Filter before computing the end of a section. A numbered paragraph [1]
    // or [2] belongs to the preceding section, including its exact line breaks.
    const sections = [...text.matchAll(section)].flatMap(m => {
      const kind = decisionSections.get((m[1] ?? m[2] ?? m[3] ?? m[4]).replace(/\s+/g, ''));
      return kind ? [{ kind, index: m.index, start: m.index + m[0].length }] : [];
    });
    let inOpinion = false;
    for (let n = 0; n < sections.length; n++) {
      const { kind, start } = sections[n], end = sections[n + 1]?.index ?? text.length;
      if (kind !== 'nested') inOpinion = kind === 'opinion';
      if (kind === 'references' || !text.slice(start, end).trim()) continue;
      // A heading alone or an order quoted inside a summary cannot establish a full opinion.
      if (precedent ? inOpinion : kind !== 'summary') hasBody = true;
      ranges.push({ index, text, start, end });
    }
  }
  const complete = args.full === true && hasBody && !blocks.some(block => shortened(block.text));
  return { ranges, scope: !ranges.length ? 'unknown' : complete ? 'body_returned' : 'partial' };
}
