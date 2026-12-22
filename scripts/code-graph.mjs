// Run from the repository root. Parse source without executing application code or starting providers.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';
import { researchMap } from './research-map.mjs';

const groups = [
  ['요청과 실행', 'index app auth publicAccess landing setup statelessHttp resourceBudgets workAdmission errorDiagnostics inputDiagnostics'],
  ['조사 세션과 질문', 'research researchInterview researchProfiles researchRequirements researchContracts researchRecovery researchPresentation stageGuides'],
  ['원문 조회와 저장', 'koreanLawClient taxLawClient sourceVerifier taxAttachment documentParser documentParserWorker researchEvidence molegText providerText taxDocumentBody taxMaintenance researchIdentity statuteRead researchStorage researchBodyPolicy'],
  ['검색과 조사 범위', 'researchCoverage researchSearch researchSearchScope researchCandidates researchProgress retrievalOutcome'],
  ['답변 검수', 'researchReview researchCitations legalApplicability scopeCompletion reasoningApplication reasoningConflicts reasoningReviewState reasoningReviewPacket reasoningContracts'],
  ['사용량과 운영', 'sourceAccounting usage usageFailures usageMail usageReport outcomeStore outcomeWorker'],
  ['공통 규약과 유지보수', 'contracts dates schemaCompact evidence gates failures gitOps evolution releaseGate supremeJudge'],
].map(([label, list]) => ({ label, nodes: list.split(' ') }));
const files = readdirSync('src').filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts')).map(f => f.slice(0, -3)).sort();
const area = new Map(groups.flatMap((g, i) => g.nodes.map(n => [n, i])));
const missing = files.filter(n => !area.has(n));
if (missing.length) throw Error('Assign modules to a group in scripts/code-graph.mjs: ' + missing.join(', '));
const edges = [];
for (const from of files) {
  const code = readFileSync('src/' + from + '.ts', 'utf8');
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const imports = new Set(ts.preProcessFile(js, true, true).importedFiles.map(f => f.fileName));
  const workers = new Set([...js.matchAll(/new URL\(['"](\.{1,2}\/[^'"]+\.js)['"],\s*import\.meta\.url\)/g)].map(m => m[1]));
  const targets = new Map();
  for (const dep of [...new Set([...imports, ...workers])].sort()) {
    if (!/^\.\.?\//.test(dep) || !dep.endsWith('.js')) continue;
    const target = posix.join('src', dep);
    const to = target.slice('src/'.length, -3);
    if (!target.startsWith('src/') || !files.includes(to)) throw Error('Missing target ' + from + ' -> ' + target);
    targets.set(to, workers.has(dep) || targets.get(to) === true);
  }
  for (const [to, worker] of targets) edges.push({ from, to, worker });
}
const graph = { groups: groups.map(g => ({ ...g, nodes: g.nodes.filter(n => files.includes(n)) })), edges };
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(graph));
} else {
  const output = ['# 실행 코드 의존 관계', '',
    '[기능 흐름과 변경 기준](RESEARCH_ARCHITECTURE.md) · `node scripts/code-graph.mjs`로 갱신', '',
    '서버 모듈 ' + files.length + '개에서 직접 연결 ' + edges.length + '개를 찾았다. 화살표는 가져오는 쪽에서 사용하는 모듈을 향한다. ' +
    '숫자는 영역 사이의 연결 수다. 점선은 별도 프로세스나 워커로 실행하는 파일이다. 타입 전용 참조와 외부 패키지, 런타임 의존성 주입은 제외한다.', '',
    '```mermaid', 'flowchart TD'];
  groups.forEach((g, i) => output.push('  g' + i + '["' + g.label + '"]'));
  const counts = new Map();
  for (const { from, to } of edges) {
    const a = area.get(from), b = area.get(to);
    if (a === b) continue;
    const key = 'g' + a + ' --> g' + b;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of counts) output.push('  ' + key.replace('-->', '-->|' + count + '|'));
  output.push('```', '', '아래 그림은 각 영역 내부의 연결을 보여준다. 영역을 넘는 연결은 표에서 소스 파일을 열어 확인할 수 있다.');
  const link = n => '[' + n + '](../src/' + n + '.ts)';
  for (const { label, nodes } of graph.groups) {
    output.push('', '## ' + label, '', '```mermaid', 'flowchart LR');
    for (const node of nodes) output.push('  m_' + node + '["' + node + '"]');
    for (const { from, to, worker } of edges.filter(e => nodes.includes(e.from) && nodes.includes(e.to)))
      output.push('  m_' + from + (worker ? ' -.-> ' : ' --> ') + 'm_' + to);
    output.push('```', '', '| 소스 | 다른 영역에서 사용하는 모듈 |', '|---|---|');
    for (const node of nodes) {
      const deps = edges.filter(e => e.from === node && !nodes.includes(e.to)).map(e => link(e.to));
      output.push('| ' + link(node) + ' | ' + (deps.join(', ') || '—') + ' |');
    }
  }
  for (const [file, value] of [['docs/CODE_GRAPH.md', output.join('\n') + '\n'],
    ['docs/diagrams/research-v13-modules.svg', researchMap(graph)]]) {
    if (process.argv.includes('--check')) {
      if (readFileSync(file, 'utf8').replaceAll('\r\n', '\n') !== value) throw Error('Run node scripts/code-graph.mjs and commit ' + file);
    } else writeFileSync(file, value);
  }
}
