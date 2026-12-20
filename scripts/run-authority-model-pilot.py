"""Run frozen model-input trials; does NOT manufacture semantic pass verdicts."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from pilot_readiness import wait_for_ready

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument('--codex', default=shutil.which('codex'))
parser.add_argument('--scenario', required=True)
parser.add_argument('--repetition', type=int, choices=[1, 2, 3], required=True)
parser.add_argument('--output', required=True)
parser.add_argument('--taxlaw-release', required=True)
parser.add_argument('--target', type=Path, default=root, help='Checkout with the built app to evaluate')
parser.add_argument('--reasoning-v2', choices=['true', 'false'], default=os.environ.get('REASONING_REVIEW_V2_ENABLED', 'false'))
args = parser.parse_args()
if not args.codex:
    raise SystemExit('Codex CLI required only for the model evaluation; no server LLM dependency.')
if args.reasoning_v2 not in ('true', 'false'):
    parser.error('REASONING_REVIEW_V2_ENABLED must be true or false')
target = args.target.resolve()
if not (target / 'dist/app.js').is_file():
    parser.error('--target must contain a built dist/app.js')
if not (target / 'node_modules').is_dir():
    parser.error('--target must contain its installed Node dependencies')
protocol_path = root / 'docs/evidence/authority-pilot-protocol-20261001.json'
protocol_bytes = protocol_path.read_bytes()
protocol = json.loads(protocol_bytes)
scenario = next(s for s in protocol['scenarios'] if s['id'] == args.scenario)
destination = Path(args.output).resolve()
if (destination.parent / 'CANCELLED').exists():
    raise SystemExit('Batch cancelled; retained attempts are not release evidence.')
destination.mkdir(parents=True, exist_ok=False)
workspace = destination / 'empty-workspace'
workspace.mkdir()

# Freeze the actual JS modules and public rules/catalog beside each trial. Later development
# must not change what a running model is exercising. No .env, Git config or credentials copied.
runtime = destination / 'runtime'
app_files = (list((target / 'src').glob('*.ts')) + list((target / 'dist').glob('*.js'))
             + list((target / 'rules').glob('*.json')) + list((target / 'upstreams').glob('*.json'))
             + [target / 'package.json'])
driver_files = [root / 'scripts/authority-pilot-server.mjs', root / 'scripts/pilot_readiness.py', Path(__file__).resolve()]
for source, source_root in [(app_files, target), (driver_files, root)]:
    for file in source:
        snapshot = runtime / file.relative_to(source_root)
        snapshot.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file, snapshot)
runtime_hash = hashlib.sha256(b''.join(str(f.relative_to(runtime)).encode() + b'\0' + f.read_bytes()
                                      for f in sorted(runtime.rglob('*')) if f.is_file())).hexdigest()
server_settings = {
    'PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP',
    'LAW_API_PROTOCOL',
    'KOREAN_LAW_MCP_RELEASE_FILE', 'KOREAN_LAW_MCP_COMMAND', 'KOREAN_LAW_MCP_ARGS', 'KOREAN_LAW_MCP_CWD',
    'KOREAN_LAW_MCP_CONNECT_TIMEOUT_MS', 'KOREAN_LAW_MCP_TIMEOUT_MS',
    'MCP_MAX_UPSTREAM_REQUESTS', 'MCP_MAX_UPSTREAM_BODY_BYTES', 'MCP_MAX_TOTAL_UPSTREAM_BODY_BYTES',
    'MCP_MAX_TOOL_RESPONSE_CHARS', 'TAXLAW_MCP_CONNECT_TIMEOUT_MS', 'TAXLAW_MCP_TIMEOUT_MS', 'TAXLAB_SEARCH_OUTCOME_V1',
}
if scenario['source_mode'] == 'live_official':
    server_settings.update(['LAW_OC', 'KOREAN_LAW_API_KEY'])
environment = {name: value for name, value in os.environ.items() if name.upper() in server_settings}
environment['TAXLAW_MCP_RELEASE_FILE'] = str(Path(args.taxlaw_release).resolve())
environment['REASONING_REVIEW_V2_ENABLED'] = args.reasoning_v2
source_files = sorted((runtime / 'src').glob('*.ts'))
source_hash = hashlib.sha256(b''.join(str(f.relative_to(runtime)).encode() + b'\0' + f.read_bytes() for f in source_files)).hexdigest()
metadata = dict(scenario=args.scenario, repetition=args.repetition, source_mode=scenario['source_mode'],
                source_identity_kind='source_tree_sha256', source_sha=source_hash,
                frozen_protocol_hash=hashlib.sha256(protocol_bytes).hexdigest(), model_id=protocol['model_id'],
                reasoning_effort=protocol['reasoning_effort'], started_at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                runtime_snapshot_sha=runtime_hash, reasoning_v2_requested=args.reasoning_v2 == 'true',
                reasoning_v2_observed=None,
                client_version=subprocess.check_output([args.codex, '--version'], text=True).strip())
prompt = protocol['common_prompt'] + '\n\n' + scenario['prompt']
(destination / 'input.txt').write_text(prompt, encoding='utf-8')
execution_root = target / '.runtime'
execution_root.mkdir(exist_ok=True)
# Keep Node's module resolution inside the chosen checkout even if artifacts are stored elsewhere.
with tempfile.TemporaryDirectory(dir=execution_root, prefix='authority-pilot-') as execution, (destination / 'server.log').open('wb') as log:
    frozen_runtime = shutil.copytree(runtime, Path(execution) / 'runtime')
    server = subprocess.Popen(['node', str(frozen_runtime / 'scripts/authority-pilot-server.mjs'), args.scenario, str(destination)],
                              cwd=target, env=environment, stdin=subprocess.PIPE, stdout=log, stderr=log)
    try:
        endpoint = wait_for_ready(destination / 'ready.json', server)
        address = urlsplit(endpoint)
        if (address.scheme, address.hostname, address.path) != ('http', '127.0.0.1', '/mcp') or address.port is None:
            raise RuntimeError('Expected a loopback MCP endpoint')
        endpoint = f'http://127.0.0.1:{address.port}/mcp'
        connection = http.client.HTTPConnection('127.0.0.1', address.port, timeout=5)
        try:
            connection.request('GET', '/health')
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError('Evaluation health check failed')
            health = json.load(response)
        finally:
            connection.close()
        observed = health.get('research_harness', {}).get('reasoning_review', {}).get('enabled')
        metadata['reasoning_v2_observed'] = observed if isinstance(observed, bool) else None
        if observed is not metadata['reasoning_v2_requested']:
            raise RuntimeError('Evaluation server did not start in the requested reasoning v2 mode')
        command = [args.codex, 'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check',
                   '-C', str(workspace), '-s', 'read-only', '-m', protocol['model_id'],
                   '-c', 'model_reasoning_effort="' + protocol['reasoning_effort'] + '"',
                   '-c', 'approval_policy="never"', '-c', 'mcp_servers.taxlab.url="' + endpoint + '"',
                   '--json', '-o', str(destination / 'answer.txt'), '-']
        # This task authorizes ephemeral research state and official read-only retrieval.
        # Grant only those tools for this local evaluation process, not PR publication or general MCP writes.
        permitted = ['start_legal_research', 'update_legal_research', 'get_legal_research', 'answer_legal_question',
                     'research_legal_sources', 'run_required_legal_research', 'reuse_legal_evidence', 'review_legal_reasoning']
        if observed:
            permitted += ['prepare_reasoning_review', 'submit_reasoning_review']
        # Approve a pinned read-only tax tool only if it exists in the trial and the evaluator trusts it.
        tax_catalog = Path('upstreams/korean-taxlaw-mcp.tools.json')
        target_tax_tools = {tool['name'] for tool in json.loads((runtime / tax_catalog).read_text(encoding='utf-8'))}
        trusted_tax_tools = json.loads((root / tax_catalog).read_text(encoding='utf-8'))
        permitted += [tool['name'] for tool in trusted_tax_tools if tool['name'] in target_tax_tools]
        permitted += ['search_law', 'get_law_text', 'search_decisions', 'get_decision_text', 'legal_research', 'check_legal_sources']
        overrides = [value for tool in permitted for value in ['-c', f'mcp_servers.taxlab.tools.{tool}.approval_mode="approve"']]
        command[2:2] = overrides
        metadata['authorized_evaluation_tools'] = permitted
        metadata['client_config_reference'] = 'https://learn.chatgpt.com/docs/config-file/config-reference'
        with (destination / 'model-trace.jsonl').open('wb') as trace, (destination / 'model-stderr.log').open('wb') as errors:
            try:
                completed = subprocess.run(command, cwd=workspace, input=prompt.encode('utf-8'), stdout=trace, stderr=errors, timeout=1500)
                metadata['exit_code'] = completed.returncode
            except subprocess.TimeoutExpired:
                metadata['exit_code'] = 'timeout'
    finally:
        if server.poll() is None:
            try:
                server.stdin.write(b'quit\n')
                server.stdin.flush()
                server.wait(timeout=30)
            except (OSError, subprocess.TimeoutExpired):
                server.terminate()
                server.wait(timeout=10)
        for name in ['model-trace.jsonl', 'answer.txt', 'sources.jsonl', 'mcp.jsonl']:
            file = destination / name
            if file.exists():
                metadata[name + '_sha256'] = hashlib.sha256(file.read_bytes()).hexdigest()
        metadata['semantic_verdict'] = 'unreviewed'
        (destination / 'run.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps({key: value for key, value in metadata.items() if key not in ['source_sha']}, ensure_ascii=False))
