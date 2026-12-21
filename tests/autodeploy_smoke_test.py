import contextlib
import io
import json
import subprocess
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy/autodeploy'))
import smoke
import providers
import worker


class DeploymentSmoke(unittest.TestCase):
    def setUp(self):
        self.tools = [{'name': name} for name in sorted(smoke.PUBLIC_TOOLS)]
        self.health = {'access_mode': 'public', 'research_harness': {'reasoning_review': {'enabled': False}}}
        self.catalog = {'tools': self.tools}
        self.calls = []

    def run_smoke(self, handshake_chars, tax_result=None):
        catalog_chars = len(json.dumps(self.tools, ensure_ascii=False, separators=(',', ':')))
        results = {
            1: {'instructions': '가' * (handshake_chars - catalog_chars - 2) + '\U0001f680'},
            2: self.catalog,
            3: {'structuredContent': {'error': {'code': 'INVALID_INPUT'}}},
            4: {'content': [{'type': 'text', 'text': '국세기본법'}]},
            5: tax_result if tax_result is not None else {'structuredContent': {'document': {'answer': 'tax fixture'}}},
        }

        def respond(request, **kwargs):
            number = json.loads(request.data)['id']
            self.calls.append(number)
            return io.BytesIO(json.dumps({'result': results[number]}).encode())

        with patch.object(smoke.urllib.request, 'urlopen', side_effect=respond), patch.object(smoke, 'health', return_value=self.health):
            return smoke.main()

    def test_body_unavailable_is_distinct_from_other_tax_tool_errors(self):
        for result, code in [
            ({'isError': True, 'structuredContent': {'error': {'code': 'DETAIL_NOT_AVAILABLE'}}}, 'SMOKE_TAX_BODY_UNAVAILABLE'),
            ({'structuredContent': {'document': {'bodyUnavailable': True}}}, 'SMOKE_TAX_BODY_UNAVAILABLE'),
            ({'isError': True, 'structuredContent': {'error': {'code': 'TIMEOUT'}, 'ambiguous': True}}, 'MCP_SMOKE_RPC_FAILED'),
            ({'isError': True}, 'MCP_SMOKE_RPC_FAILED'),
        ]:
            with self.subTest(result=result), self.assertRaisesRegex(smoke.Rejected, code):
                self.run_smoke(39_900, result)

    def test_advisory_and_hard_ceiling_match_js_length(self):
        ok = self.run_smoke(40_000)
        self.assertEqual(ok['tool_count'], 23)
        self.assertEqual(ok['handshake_chars'], 40_000)
        self.assertEqual(ok['warnings'], [])
        self.assertEqual(self.calls, [1, 2, 3, 4, 5])
        for chars in (40_001, 42_000):
            with self.subTest(chars=chars):
                warned = self.run_smoke(chars)
                self.assertEqual(warned['status'], 'pass')
                self.assertEqual(warned['handshake_chars'], chars)
                self.assertEqual(warned['warnings'], ['MCP_HANDSHAKE_OVER_40000_CHARS'])
        self.calls.clear()
        with self.assertRaisesRegex(smoke.Rejected, 'SMOKE_MCP_HANDSHAKE_OVER_LIMIT'):
            self.run_smoke(42_001)
        self.assertEqual(self.calls, [1, 2])

    def test_rejects_missing_duplicate_replacement_and_partial_catalogs(self):
        tools = self.catalog['tools']
        for bad in [
            {'tools': tools[:-1]},
            {'tools': [*tools[:-1], tools[0]]},
            {'tools': [*tools[:-1], {'name': 'prepare_reasoning_review'}]},
            {'tools': tools, '_meta': {'legal-harness/catalog': {'status': 'partial'}}},
        ]:
            with self.subTest(bad=bad):
                self.catalog = bad
                with self.assertRaises(smoke.Rejected):
                    self.run_smoke(39_900)

    def test_rejects_v2_or_a_non_public_app(self):
        self.health['research_harness']['reasoning_review']['enabled'] = True
        with self.assertRaisesRegex(smoke.Rejected, 'SMOKE_REASONING_V2_ENABLED_OR_UNKNOWN'):
            self.run_smoke(39_900)
        self.assertEqual(self.calls, [])

        self.health['research_harness']['reasoning_review']['enabled'] = False
        self.health['access_mode'] = 'authenticated'
        with self.assertRaisesRegex(smoke.Rejected, 'SMOKE_PUBLIC_ACCESS_REQUIRED'):
            self.run_smoke(39_900)


class SmokeDiagnostics(unittest.TestCase):
    def failure_event(self, error):
        deployment = object.__new__(worker.Deployment)
        deployment.data = dict(head='a' * 40, previous_pid='no-such-process', events=[])
        deployment.record = Path('unused')
        deployment.fence = deployment.ready = deployment.files = deployment.providers = deployment.state = lambda *a, **kw: None
        with patch.object(worker, 'save'), patch.object(worker, 'prop', return_value=str(deployment.candidate)), \
                patch.object(subprocess, 'check_output', side_effect=error), contextlib.redirect_stdout(io.StringIO()):
            return deployment.phase('verify-candidate')

    def test_only_documented_codes_reach_the_phase(self):
        for code in providers.SMOKE_CODES:
            with self.subTest(code=code):
                output = json.dumps(dict(status='failed', error_code=code))
                event = self.failure_event(subprocess.CalledProcessError(1, ['smoke.py'], output, 'private stderr'))
                self.assertEqual(event['status'], 'failed')
                self.assertEqual(event['error_code'], code)
                self.assertNotIn('private', json.dumps(event))
                self.assertNotIn('operation_state_unknown', event)

    def test_invalid_reports_and_unknown_exits_stay_generic(self):
        for output in ['private data', '[]', '{"status":"failed","error_code":["x"]}',
                       '{"status":"failed","error_code":"SMOKE_PRIVATE_VALUE"}',
                       '{"status":"pass","error_code":"SMOKE_PARTIAL_CATALOG"}']:
            with self.subTest(output=output):
                event = self.failure_event(subprocess.CalledProcessError(1, ['smoke.py'], output))
                self.assertEqual(event['error_code'], 'CalledProcessError')
                self.assertNotIn(output, json.dumps(event))
        report = '{"status":"failed","error_code":"SMOKE_PARTIAL_CATALOG"}'
        for error in [subprocess.TimeoutExpired(['smoke.py'], 180, output=report),
                      subprocess.CalledProcessError(-9, ['smoke.py'], report),
                      subprocess.CalledProcessError(137, ['smoke.py'], report)]:
            event = self.failure_event(error)
            self.assertEqual(event['error_code'], type(error).__name__)
            self.assertTrue(event['operation_state_unknown'])

    def test_preflight_retains_its_port_and_pass_report(self):
        env = {'SMOKE_PORT': '3101'}
        report = {'status': 'pass', 'handshake_chars': 39_999}
        with patch.object(subprocess, 'check_output', return_value=json.dumps(report)) as run:
            self.assertEqual(providers.run_smoke(Path('bin'), env), report)
            self.assertEqual(run.call_args.kwargs['env'], env)
            self.assertEqual(run.call_args.kwargs['timeout'], 180)


if __name__ == '__main__':
    unittest.main()
