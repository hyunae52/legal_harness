import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy/autodeploy'))
import smoke


class DeploymentSmoke(unittest.TestCase):
    def setUp(self):
        self.tools = [{'name': name} for name in sorted(smoke.PUBLIC_TOOLS)]
        self.health = {'access_mode': 'public', 'research_harness': {'reasoning_review': {'enabled': False}}}
        self.catalog = {'tools': self.tools}
        self.calls = []

    def run_smoke(self, handshake_chars):
        catalog_chars = len(json.dumps(self.tools, ensure_ascii=False, separators=(',', ':')))
        results = {
            1: {'instructions': '가' * (handshake_chars - catalog_chars - 2) + '\U0001f680'},
            2: self.catalog,
            3: {'structuredContent': {'error': {'code': 'INVALID_INPUT'}}},
            4: {'content': [{'type': 'text', 'text': '국세기본법'}]},
            5: {'structuredContent': {'document': {'answer': 'tax fixture'}}},
        }

        def rpc(number, method, params, allow_error=False):
            self.calls.append(number)
            return results[number]

        with patch.object(smoke, 'rpc', side_effect=rpc), patch.object(smoke, 'health', return_value=self.health):
            return smoke.main()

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


if __name__ == '__main__':
    unittest.main()
