// Use the same runtime edges as CODE_GRAPH.md. The captions describe responsibilities.
const policies = [
  ['providerText', '원문 위치, 잘림 표시와 달력 날짜', '#577085'],
  ['molegText', '법령 조문과 결정문 구간 해석', '#255b96'],
  ['taxDocumentBody', '세법 문서의 본문 확보 판정', '#057770'],
  ['statuteRead', '법령 조회 대상과 실제 응답 대조', '#435da6'],
  ['researchBodyPolicy', '원문 완전성, 재시도와 인용 판정', '#12685c'],
  ['researchCandidates', '필수 후보 채택 이력 보존', '#865322'],
  ['researchSearchScope', '검색 조건과 조사 의무 연결', '#895229'],
  ['sourceAccounting', '도구 이름과 집계 범위 통일', '#724b84'],
];

export function researchMap({ groups, edges }) {
  const callers = policies.map(([name]) => edges.filter(e => e.to === name).map(e => e.from));
  const sources = [...new Set(callers.flat())];
  // Order callers by the average position of their targets to keep edges readable.
  const rank = name => {
    const positions = callers.flatMap((list, i) => list.includes(name) ? [i] : []);
    return positions.reduce((sum, x) => sum + x, 0) / positions.length;
  };
  sources.sort((a, b) => rank(a) - rank(b));
  const span = Math.max(132 * (policies.length - 1), 52 * (sources.length - 1)), height = span + 410;
  const y = (i, count) => 254 + Math.round(i * span / Math.max(1, count - 1));
  const hover = policies.map((_, i) => `svg:has(#c${i}:hover) .edge:not(.c${i}){opacity:.04}svg:has(#c${i}:hover) .edge.c${i}{opacity:1;stroke-width:4}`).join('');
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="${height}" viewBox="0 0 1400 ${height}">`,
    '<title>공유 모듈과 사용처</title>',
    `<style>text{font:20px Malgun Gothic,Noto Sans KR,sans-serif;fill:#102e47}.code{font:21px Consolas,monospace}.edge{opacity:.56}${hover}</style>`,
    '<rect width="100%" height="100%" fill="#f6f9fb"/><rect width="100%" height="7" fill="#158172"/>',
    '<text x="55" y="54" style="font:bold 18px monospace;fill:#137568">LEGAL HARNESS    /    RESEARCH V13</text>',
    `<text x="54" y="106" style="font-size:38px;font-weight:bold">공유 모듈 ${policies.length}개와 직접 사용하는 코드</text>`,
    `<text x="55" y="148">서버 모듈 ${groups.flatMap(g => g.nodes).length}개에서 찾은 직접 연결 ${edges.length}개 중 아래 공유 모듈로 향하는 ${callers.flat().length}개를 표시했다.</text>`,
    '<text x="55" y="188">호출하는 모듈</text><text x="865" y="188">판정 기준을 관리하는 모듈</text>'];
  sources.forEach((name, i) => {
    const cy = y(i, sources.length);
    out.push(`<rect x="55" y="${cy - 21}" width="330" height="42" rx="7" fill="#fff" stroke="#cbdce6"/>`,
      `<text class="code" x="71" y="${cy + 7}">${name}</text>`);
  });
  policies.forEach(([name, description, color], i) => {
    const cy = y(i, policies.length);
    callers[i].forEach((from, j, list) => {
      const start = y(sources.indexOf(from), sources.length);
      const end = cy + Math.round(80 * ((j + .5) / list.length - .5));
      out.push(`<g class="edge c${i}"><title>${from} → ${name}</title>`,
        `<path d="M386 ${start} C565 ${start} 679 ${end} 856 ${end}" stroke="${color}" stroke-width="2.2" fill="none"/>`,
        `<path fill="${color}" d="M844 ${end - 4}L856 ${end} 844 ${end + 4}Z"/></g>`);
    });
    out.push(`<g id="c${i}" transform="translate(864,${cy - 49})">`,
      `<rect width="480" height="98" rx="10" fill="#fff" stroke="#cbdce6"/><rect width="7" height="98" rx="4" fill="${color}"/>`,
      `<text class="code" x="29" y="42" style="font-size:23px;font-weight:bold;fill:${color}">${name}</text>`,
      `<text x="29" y="75" style="font-size:18px">${description}</text><text x="408" y="42" style="fill:${color}">${callers[i].length}곳</text></g>`);
  });
  out.push(`<text x="55" y="${height - 42}" style="font-size:18px">화살표는 실행 시 가져오는 모듈을 향한다. 브라우저에서 오른쪽 항목에 마우스를 올리면 관련 선이 강조된다.</text>`, '</svg>');
  return out.join('\n') + '\n';
}
