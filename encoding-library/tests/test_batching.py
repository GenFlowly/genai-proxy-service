"""core.embed.batching: a job's inputs within the vendor's limits, and the request file."""
import json
import random
import unittest

from encoding_library.core.embed.batching import LINE_OVERHEAD_BYTES, jsonl, line_bytes, split_inputs
from encoding_library.core.embed.protocol import BatchInput, BatchLimits, EmbeddingError


def limits(max_inputs=1000, max_bytes=1_000_000) -> BatchLimits:
    return BatchLimits(max_inputs=max_inputs, max_bytes=max_bytes, completion_window_hours=12.0)


def items(*texts) -> list[BatchInput]:
    return [BatchInput(f"id-{n}", text) for n, text in enumerate(texts)]


class SplitInputsTest(unittest.TestCase):
    def test_no_inputs_are_no_jobs(self):
        self.assertEqual(split_inputs([], limits()), [])

    def test_inputs_within_the_limits_are_one_job(self):
        given = items("a", "b", "c")
        self.assertEqual(split_inputs(given, limits(max_inputs=3)), [given])

    def test_the_input_count_cuts_a_job(self):
        given = items(*"abcdefg")
        self.assertEqual(split_inputs(given, limits(max_inputs=3)), [given[0:3], given[3:6], given[6:7]])

    def test_the_byte_size_cuts_a_job_exactly_at_the_limit(self):
        given = items("a" * 100, "b" * 100, "c" * 100)
        size = line_bytes(given[0])
        self.assertEqual(split_inputs(given, limits(max_bytes=2 * size)), [given[0:2], given[2:3]])
        self.assertEqual(split_inputs(given, limits(max_bytes=2 * size - 1)), [[i] for i in given])
        self.assertEqual(split_inputs(given, limits(max_bytes=3 * size)), [given])

    def test_an_input_over_the_byte_limit_alone_is_an_error_with_a_code(self):
        given = items("short", "the patient's note " * 50, "short")
        with self.assertRaises(EmbeddingError) as raised:
            split_inputs(given, limits(max_bytes=LINE_OVERHEAD_BYTES + 200))
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("input_too_large", False))
        self.assertNotIn("patient", str(raised.exception))
        self.assertNotIn("id-1", str(raised.exception))

    def test_size_is_the_escaped_text_not_its_characters(self):
        plain, wide = items("a" * 100, "\u4e2d" * 100)
        self.assertEqual(line_bytes(wide) - line_bytes(plain), 500)

    def test_the_order_is_kept_the_limits_hold_and_the_same_inputs_give_the_same_jobs(self):
        rng = random.Random(11)
        given = items(*("".join(rng.choices("ab \u00e9\u4e2d\n\"", k=rng.randrange(0, 400))) for _ in range(300)))
        cap = limits(max_inputs=17, max_bytes=9_000)
        jobs = split_inputs(given, cap)
        self.assertEqual([i for job in jobs for i in job], given)
        for job in jobs:
            self.assertTrue(job)
            self.assertLessEqual(len(job), cap.max_inputs)
            self.assertLessEqual(sum(line_bytes(i) for i in job), cap.max_bytes)
        for job, following in zip(jobs, jobs[1:]):
            full = len(job) == cap.max_inputs or sum(line_bytes(i) for i in [*job, following[0]]) > cap.max_bytes
            self.assertTrue(full, "a job was cut before a limit")
        self.assertEqual(split_inputs(tuple(given), cap), jobs)

    def test_a_group_is_never_in_two_jobs(self):
        given = [BatchInput(f"{group}{n}", "x", group) for group, size in (("a", 2), ("b", 3), ("c", 1)) for n in range(size)]
        a, b, c = given[:2], given[2:5], given[5:]
        self.assertEqual(split_inputs(given, limits(max_inputs=3)), [a, b, c])
        self.assertEqual(split_inputs(given, limits(max_inputs=4)), [a, b + c])
        size = line_bytes(given[0])
        self.assertEqual(split_inputs(given, limits(max_bytes=4 * size)), [a, b + c])
        alone = [BatchInput("x", "x"), *a, BatchInput("y", "y")]
        self.assertEqual(split_inputs(alone, limits(max_inputs=2)), [alone[:1], a, alone[3:]])

    def test_a_group_no_job_can_hold_is_an_error_with_a_code(self):
        given = [BatchInput(f"a{n}", "x", "a") for n in range(4)]
        for cap in (limits(max_inputs=3), limits(max_bytes=4 * line_bytes(given[0]) - 1)):
            with self.subTest(cap=cap), self.assertRaises(EmbeddingError) as raised:
                split_inputs(given, cap)
            self.assertEqual(raised.exception.code, "input_too_large")
        self.assertEqual(split_inputs(given, limits(max_inputs=4, max_bytes=4 * line_bytes(given[0]))), [given])

    def test_a_group_in_two_places_is_refused(self):
        with self.assertRaises(ValueError):
            split_inputs([BatchInput("1", "x", "a"), BatchInput("2", "x"), BatchInput("3", "x", "a")], limits())

    def test_limits_that_no_job_can_meet_are_refused(self):
        for cap in (limits(max_inputs=0), limits(max_bytes=0)):
            with self.subTest(cap=cap), self.assertRaises(ValueError):
                split_inputs(items("a"), cap)


class JsonlTest(unittest.TestCase):
    def test_one_object_a_line_and_nothing_after_the_last(self):
        self.assertEqual(jsonl([{"a": 1}, {"b": [1, "x"]}]), b'{"a":1}\n{"b":[1,"x"]}')
        self.assertEqual(jsonl([]), b"")
        self.assertEqual(jsonl(iter([{"a": 1}])), b'{"a":1}')

    def test_any_text_is_one_line_of_ascii_and_reads_back(self):
        texts = ["line\nbreak\r\n", "\u2028\u2029\x85\x0b\x0c", "caf\u00e9 \u4e2d\u6587 \U0001f600", 'q"b\\',
                 "\x00\x1f", "\ud800"]
        content = jsonl({"text": t} for t in texts)
        content.decode("ascii")
        lines = content.split(b"\n")
        self.assertEqual(len(content.decode("ascii").splitlines()), len(texts))
        self.assertEqual([json.loads(line)["text"] for line in lines], texts)


if __name__ == "__main__":
    unittest.main()
