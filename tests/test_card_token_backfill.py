"""逐请求用量和会话对账。"""
import unittest

from scripts.backfill_activity_tokens import turn_usage


class TokenStepsTests(unittest.TestCase):
    def test_turn_keeps_each_request_and_reported_attempt(self):
        usage = {'inputTokens': 8457, 'outputTokens': 2182, 'totalTokens': 10639}
        events = [
            {'type': 'assistant/attempt', 'data': {'stream': []}},
            {'type': 'assistant/message', 'data': {
                'usage': usage, 'message': {'content': [{'type': 'tool-call', 'name': 'read'}]},
            }},
            {'type': 'assistant/attempt', 'data': {'stream': [
                {'type': 'chunk', 'chunk': {'type': 'usage', 'usage': {
                    'inputTokens': 12, 'outputTokens': 3, 'cacheReadTokens': 2,
                }}},
            ]}},
            {'type': 'assistant/message', 'data': {'usage': {'totalTokens': 7}}},
        ]
        steps = getattr(turn_usage(events), 'steps', ())
        self.assertEqual([(step.kind, step.tool, step.totalTokens) for step in steps],
                         [('request', 'read', 10639), ('attempt', None, 17), ('request', None, 7)])
        self.assertEqual(steps[1].breakdown.inputTokens, 14)
        self.assertIsNone(steps[2].breakdown)
