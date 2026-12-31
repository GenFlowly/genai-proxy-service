"""core.search.terms: the one tokenizer the query and every text index share."""
import random
import re
import time
import unicodedata
import unittest

from encoding_library.core.search import terms


class TokensTest(unittest.TestCase):
    def test_a_token_is_a_lowercased_run_of_letters_digits_and_underscores(self):
        self.assertEqual(terms.tokens("Hello, WORLD! snake_case v2 3pm"), ["hello", "world", "snake_case", "v2", "3pm"])
        self.assertEqual(terms.tokens("don't re-use a.b/c"), ["don", "t", "re", "use", "a", "b", "c"])
        self.assertEqual(terms.tokens("naïve ÜBER Straße"), ["naïve", "über", "straße"])

    def test_nothing_gives_no_tokens(self):
        for nothing in ("", "   ", "?!…", None):
            self.assertEqual(terms.tokens(nothing), [])

    def test_repeats_and_order_are_kept(self):
        self.assertEqual(terms.tokens("b a b"), ["b", "a", "b"])


class QueryTermsTest(unittest.TestCase):
    def test_terms_are_the_tokens_of_two_characters_or_more_once_each_in_the_order_written(self):
        self.assertEqual(terms.query_terms("the Blood  pressure a I of x1 BLOOD"), ["the", "blood", "pressure", "of", "x1"])
        self.assertEqual(terms.MIN_TERM_CHARS, 2)

    def test_a_query_of_short_tokens_or_none_has_no_terms(self):
        for query in ("", " ", "a b c", "? !", None):
            self.assertEqual(terms.query_terms(query), [])

    def test_past_the_limit_the_longest_are_kept_in_the_order_written(self):
        query = "aa bbbbbbbbbb ccc dddd eeeee ffffff ggggggg hhhhhhhh iiiiiiiii bb"
        kept = terms.query_terms(query)
        self.assertEqual(len(kept), terms.MAX_TERMS)
        self.assertEqual(kept, ["bbbbbbbbbb", "ccc", "dddd", "eeeee", "ffffff", "ggggggg", "hhhhhhhh", "iiiiiiiii"])
        self.assertEqual(terms.query_terms(query, limit=2), ["bbbbbbbbbb", "iiiiiiiii"])
        self.assertEqual(terms.query_terms("aa bb cc dd", limit=3), ["aa", "bb", "cc"])

    def test_a_query_at_the_limit_is_kept_whole(self):
        self.assertEqual(terms.query_terms("one two three four five six seven eight"),
                         ["one", "two", "three", "four", "five", "six", "seven", "eight"])


class QueryWordsTest(unittest.TestCase):
    def test_words_are_as_written_without_quotes_and_stars(self):
        self.assertEqual(terms.query_words('find "Blood pressure"* now  a/b.c   ** ""'),
                         ["find", "Blood", "pressure", "now", "a/b.c"])
        self.assertEqual(terms.query_words(None), [])

    def test_identifier_words_are_the_words_of_three_characters_or_more(self):
        self.assertEqual(terms.identifier_words('ab abc "getUser" a*b src/x.py'), ["abc", "getUser", "src/x.py"])
        self.assertEqual(terms.identifier_words("a b"), [])
        self.assertEqual(terms.MIN_IDENTIFIER_QUERY_CHARS, 3)


class MatchedTermsTest(unittest.TestCase):
    def test_it_counts_the_distinct_terms_the_text_holds_as_whole_tokens(self):
        self.assertEqual(terms.matched_terms("Blood pressure, pressure!", ["blood", "pressure", "cuff"]), 2)
        self.assertEqual(terms.matched_terms("bloodpressure", ["blood", "pressure"]), 0)
        self.assertEqual(terms.matched_terms("blood blood", ["blood", "blood"]), 1)

    def test_only_the_last_term_may_match_as_a_prefix_and_only_when_asked(self):
        self.assertEqual(terms.matched_terms("blood pressure", ["blood", "press"]), 1)
        self.assertEqual(terms.matched_terms("blood pressure", ["blood", "press"], prefix_last=True), 2)
        self.assertEqual(terms.matched_terms("blood pressure", ["bloo", "pressure"], prefix_last=True), 1)
        self.assertEqual(terms.matched_terms("blood pressure", ["press"], prefix_last=True), 1)
        self.assertEqual(terms.matched_terms("blood pressure", ["ressure"], prefix_last=True), 0)

    def test_nothing_matches_nothing(self):
        self.assertEqual(terms.matched_terms("some text", []), 0)
        self.assertEqual(terms.matched_terms("", ["some"]), 0)
        self.assertEqual(terms.matched_terms(None, ["some"], prefix_last=True), 0)

    def test_a_querys_terms_match_its_own_text(self):
        for text in ("The patient's blood pressure was 120/80", "def handler_3(event): return os.path.join(a, b)",
                     "naïve café ÜBER", "今天的会议 讨论了 发布计划"):
            with self.subTest(text=text):
                query = terms.query_terms(text)
                self.assertEqual(terms.matched_terms(text, query), len(query))
                self.assertEqual(terms.matched_terms(text.upper(), query), len(query))


class IdentifiersTest(unittest.TestCase):
    def test_names_paths_and_mixed_words_are_identifiers_and_plain_words_are_not(self):
        text = ("call getUserById(id) in src/app/main.py, see snake_case and covid19; "
                "config.yaml at https://example.com/a?b=1 then stop. HTTP 10:30 3pm plain words")
        self.assertEqual(terms.identifiers(text), ["getUserById", "src/app/main.py", "snake_case", "covid19", "config.yaml",
                                                   "https://example.com/a"])

    def test_edge_punctuation_is_dropped_and_each_identifier_is_listed_once(self):
        self.assertEqual(terms.identifiers("-a_bc- a_bc: ./a_bc/ (a_bc)."), ["a_bc"])

    def test_an_identifier_is_four_to_120_characters(self):
        self.assertEqual(terms.identifiers("a_b x_1 a1"), [])
        self.assertEqual(terms.identifiers("a_bc"), ["a_bc"])
        self.assertEqual(terms.identifiers("a_" + "b" * 118), ["a_" + "b" * 118])
        self.assertEqual(terms.identifiers("a_" + "b" * 119), [])

    def test_the_list_stops_at_the_limit(self):
        text = " ".join(f"name_{n}" for n in range(500))
        self.assertEqual(terms.identifiers(text), [f"name_{n}" for n in range(200)])
        self.assertEqual(terms.identifiers(text, limit=3), ["name_0", "name_1", "name_2"])

    def test_no_text_no_identifiers(self):
        self.assertEqual(terms.identifiers(""), [])
        self.assertEqual(terms.identifiers(None), [])
        self.assertEqual(terms.identifiers("plain words only, nothing else."), [])

    def test_every_word_must_be_a_substring_of_the_identifiers_case_as_written(self):
        idents = terms.identifiers("getUserById lives in src/app/main.py")
        self.assertTrue(terms.identifier_matches(idents, ["UserBy"]))
        self.assertTrue(terms.identifier_matches(idents, ["UserBy", "app/main"]))
        self.assertFalse(terms.identifier_matches(idents, ["UserBy", "missing"]))
        self.assertFalse(terms.identifier_matches(idents, ["userby"]))
        self.assertFalse(terms.identifier_matches(idents, []))
        self.assertFalse(terms.identifier_matches([], ["UserBy"]))
        self.assertTrue(terms.identifier_matches(iter(idents), ["main.py"]))

    def test_a_querys_identifier_words_find_the_text_they_were_cut_from(self):
        text = "see parse_args in tools/cli.py and getUserById"
        words = terms.identifier_words("parse_args cli.py UserById")
        self.assertTrue(terms.identifier_matches(terms.identifiers(text), words))


class SnippetTest(unittest.TestCase):
    LONG = "intro " * 60 + "the blood pressure was measured twice " + "outro " * 60

    def test_a_short_text_is_returned_whole_with_its_whitespace_flattened(self):
        self.assertEqual(terms.snippet("short  text\n\nhere\t.", "text"), "short text here .")
        self.assertEqual(terms.snippet("short text", "absent"), "short text")
        self.assertEqual(terms.snippet("x" * terms.SNIPPET_CHARS, "y"), "x" * terms.SNIPPET_CHARS)

    def test_no_text_is_an_empty_snippet(self):
        self.assertEqual(terms.snippet("", "query"), "")
        self.assertEqual(terms.snippet(None, "query"), "")
        self.assertEqual(terms.snippet("   \n ", "query"), "")

    def test_a_long_text_is_windowed_around_the_first_query_word_with_ellipses(self):
        cut = terms.snippet(self.LONG, "blood pressure")
        self.assertIn("the blood pressure was measured twice", cut)
        self.assertTrue(cut.startswith("…") and cut.endswith("…"))
        self.assertLessEqual(len(cut), terms.SNIPPET_CHARS + 2)
        self.assertNotIn("\n", cut)

    def test_the_word_is_found_whatever_its_case_and_quotes(self):
        self.assertIn("measured twice", terms.snippet(self.LONG, '"MEASURED"'))
        self.assertIn("blood pressure", terms.snippet(self.LONG, "nothing pressure"))

    def test_the_earliest_word_decides_the_window(self):
        text = "alpha " + "filler " * 80 + "omega"
        self.assertTrue(terms.snippet(text, "omega alpha").startswith("alpha filler"))

    def test_without_a_match_the_snippet_is_the_start_of_the_text(self):
        for query in ("absent", "", None):
            with self.subTest(query=query):
                cut = terms.snippet(self.LONG, query)
                self.assertTrue(cut.startswith("intro intro"))
                self.assertTrue(cut.endswith("…"))
                self.assertLessEqual(len(cut), terms.SNIPPET_CHARS + 1)

    def test_a_window_is_changed_by_its_size(self):
        cut = terms.snippet(self.LONG, "blood", window=40)
        self.assertIn("blood", cut)
        self.assertLessEqual(len(cut), 42)

    def test_a_match_at_the_start_has_no_leading_ellipsis(self):
        cut = terms.snippet("blood " + "filler " * 80, "blood")
        self.assertTrue(cut.startswith("blood filler"))
        self.assertTrue(cut.endswith("…"))


class UnspacedScriptsTest(unittest.TestCase):
    """A word inside a Chinese, Japanese or Korean sentence is found by keyword."""

    def test_a_run_is_its_pairs_and_its_last_character(self):
        self.assertEqual(terms.tokens("日本語"), ["日本", "本語", "語"])
        self.assertEqual(terms.tokens("猫"), ["猫"])
        self.assertEqual(terms.tokens("mixed東京2025 ok"), ["mixed", "東京", "京", "2025", "ok"])

    def test_a_query_leaves_the_run_s_last_character_out(self):
        self.assertEqual(terms.query_terms("日本語"), ["日本", "本語"])
        self.assertEqual(terms.query_terms("猫"), ["猫"])
        self.assertEqual(terms.query_terms("a 猫 b"), ["猫"])

    def test_a_word_inside_a_sentence_matches(self):
        for text, query in (("これは日本語のテキストです", "日本語"), ("我每天早上服用降压药", "降压药"),
                            ("오늘아침에혈압약을먹었다", "혈압약")):
            with self.subTest(query=query):
                asked = terms.query_terms(query)
                self.assertEqual(terms.matched_terms(text, asked), len(asked))
        self.assertLess(terms.matched_terms("これは日本のテキスト", terms.query_terms("日本語")), 2)

    def test_a_single_character_matches_anywhere_in_a_run(self):
        for text in ("猫が好き", "黒い猫が好き", "黒猫", "猫"):
            with self.subTest(text=text):
                self.assertEqual(terms.matched_terms(text, terms.query_terms("猫"), prefix_last=True), 1)
        self.assertEqual(terms.matched_terms("犬が好き", terms.query_terms("猫"), prefix_last=True), 0)


class VowelSignsTest(unittest.TestCase):
    """A word is not cut at the signs written on its letters."""

    def test_a_word_with_vowel_signs_is_one_token(self):
        for word in ("किताब", "रक्तचाप", "மருந்து", "ഔഷധം", "ঔষধের"):
            with self.subTest(word=word):
                self.assertEqual(terms.tokens(word), [word])
                self.assertEqual(terms.query_terms(f"  {word}?"), [word])
                self.assertEqual(terms.matched_terms(f"x {word} y", [word]), 1)

    def test_arabic_and_hebrew_match_with_and_without_points(self):
        for pointed, plain in (("كِتَاب", "كتاب"), ("ضَغْطُ الدَّم", "ضغط الدم"), ("סֵפֶר", "ספר"),
                               ("می\u200cخواهم", "میخواهم")):
            with self.subTest(plain=plain):
                self.assertEqual(terms.tokens(pointed), terms.tokens(plain))
                self.assertEqual(terms.matched_terms(pointed, terms.query_terms(plain)), len(terms.query_terms(plain)))

    def test_a_word_inside_a_thai_khmer_lao_or_burmese_sentence_matches(self):
        for text, query in (("ฉันกินยาลดความดันโลหิตทุกเช้า", "ความดันโลหิต"), ("ខ្ញុំលេបថ្នាំលើសឈាមរាល់ព្រឹក", "លើសឈាម"),
                            ("ຂ້ອຍກິນຢາຄວາມດັນທຸກເຊົ້າ", "ຄວາມດັນ"), ("ကျွန်တော်သွေးတိုးဆေးသောက်သည်", "သွေးတိုး")):
            with self.subTest(query=query):
                asked = terms.query_terms(query)
                self.assertTrue(asked)
                self.assertEqual(terms.matched_terms(text, asked), len(asked))

    def test_an_emoji_is_no_word(self):
        self.assertEqual(terms.tokens("a \u2764\ufe0f b 1\ufe0f\u20e3 \U0001f468\u200d\U0001f469"), ["a", "b", "1"])

    def test_a_long_text_in_any_script_is_cut_quickly(self):
        text = "किताब และ كتاب word 日本語 " * 4000
        terms.tokens("é")
        start = time.perf_counter()
        terms.tokens(text)
        self.assertLess(time.perf_counter() - start, 1.0)


class TellingTermsTest(unittest.TestCase):
    def test_common_words_tell_nothing(self):
        asked = terms.query_terms("What is the status of the billing project")
        self.assertEqual(terms.telling_terms(asked), ["status", "billing", "project"])
        self.assertEqual(terms.telling_terms(["who", "is", "she"]), [])


class CompositionTest(unittest.TestCase):
    def test_a_decomposed_letter_is_its_composed_one(self):
        self.assertEqual(terms.tokens("cafe\u0301"), ["caf\u00e9"])
        self.assertEqual(terms.matched_terms("un cafe\u0301 noir", terms.query_terms("caf\u00e9")), 1)

    def test_a_decomposed_identifier_is_its_composed_one(self):
        written, asked = "call u\u0308ber_x here", "\u00fcber_x"
        self.assertEqual(terms.identifiers(written), [asked])
        self.assertTrue(terms.identifier_matches(terms.identifiers(written), terms.identifier_words("u\u0308ber_x")))

    def test_a_pasted_text_asks_the_identifier_index_for_nothing(self):
        self.assertEqual(terms.identifier_words("parse_config parse_config Http"), ["parse_config", "Http"])
        self.assertEqual(terms.identifier_words(" ".join(f"word_{n}" for n in range(9))), [])

    def test_an_identifier_may_start_with_any_letter(self):
        self.assertEqual(terms.identifiers("call \u00fcber_x here"), ["\u00fcber_x"])


class PrefixAndSnippetTest(unittest.TestCase):
    def test_a_repeated_last_term_is_still_a_prefix(self):
        self.assertEqual(terms.matched_terms("blood pressure", ["press", "blood", "press"], prefix_last=True), 2)

    def test_a_word_is_found_without_its_punctuation(self):
        self.assertIn("blood pressure", terms.snippet("filler " * 60 + "blood pressure " + "filler " * 60, "(pressure?)"))

    def test_a_match_near_the_end_fills_the_window(self):
        shown = terms.snippet("filler " * 60 + "pressure", "pressure", window=80)
        self.assertTrue(shown.endswith("pressure"))
        self.assertGreater(len(shown), 70)


class LengthOfAQueryTest(unittest.TestCase):
    def test_a_query_is_cut_between_words(self):
        for query, chars, kept in (("one two three", 13, "one two three"), ("one two three", 12, "one two"),
                                   ("one two three", 7, "one two"), ("one two  three", 8, "one two"), ("one two", 5, "one"),
                                   ("unbroken", 4, "unbr"), ("  unbroken", 6, "  unbr"), ("", 3, "")):
            with self.subTest(query=query, chars=chars):
                self.assertEqual(terms.cut(query, chars), kept)

    def test_the_words_looked_for_are_the_first_ones(self):
        self.assertEqual(terms.wording(" one  two\nthree four ", 3), " one  two\nthree")
        self.assertEqual(terms.wording(" one  two\nthree four ", 4), " one  two\nthree four ")
        self.assertEqual(terms.wording("cafe\u0301 noir", 1), "caf\u00e9")
        self.assertEqual(terms.wording("", 1), "")

    def test_marks_no_letter_has_are_left_out(self):
        word = "a" + "\u0301\u0327" * 15
        self.assertEqual(terms.wording(word, 1), unicodedata.normalize("NFC", word))
        self.assertEqual(terms.wording(word + "\u0301\u0327" * 500 + "b", 1), unicodedata.normalize("NFC", word + "b"))

    def test_a_word_longer_than_any_identifier_asks_for_none(self):
        longest = "a_" + "b" * 118
        self.assertEqual(terms.identifiers(longest), [longest])
        self.assertEqual(terms.identifier_words(f"parse_args {longest}"), ["parse_args", longest])
        self.assertEqual(terms.identifier_words(f"parse_args {longest}b"), [])


class TimeTest(unittest.TestCase):
    """What a query or a text takes grows with its length: each of these took minutes as the square of it."""
    N = 100_000

    def quickly(self, act):
        start = time.perf_counter()
        out = act()
        self.assertLess(time.perf_counter() - start, 2.0)
        return out

    def test_punctuation_inside_a_word(self):
        for mark in "!.:-/?\"*":
            with self.subTest(mark=mark):
                word, text = "a" + mark * self.N + "a", "hello world " * 20
                self.assertEqual(self.quickly(lambda: terms.snippet(text, word)), terms.snippet(text, ""))
                self.assertEqual(self.quickly(lambda: terms.identifiers(word + " a_bc")), ["a_bc"])
                self.quickly(lambda: (terms.query_terms(word), terms.identifier_words(word)))

    def test_marks_on_one_letter(self):
        for marks in ("\u0301\u0327", "\u20d0\u20e8", "\U0001e94a\U0001e8d0"):
            with self.subTest(marks=ascii(marks)):
                written = self.quickly(lambda: terms.wording("a" + marks * (self.N // 2), 10))
                self.assertLessEqual(len(written), 1 + terms.MAX_MARKS)

    def test_the_bare_word_is_the_one_between_the_punctuation(self):
        """By the definition the time rules out: \\W+ at either end."""
        around = re.compile(r"^\W+|\W+$")
        rng = random.Random(5)
        letters = "ab1_\u00e9!.,-:/$\u65e5\u0301\u0903\u00b2\u0663\u2177()\u200d"
        for _ in range(20_000):
            word = unicodedata.normalize("NFC", "".join(rng.choices(letters, k=rng.randint(1, 8))))
            self.assertEqual(terms.snippet_words(word), [(word.lower(), around.sub("", word).lower())])


if __name__ == "__main__":
    unittest.main()
