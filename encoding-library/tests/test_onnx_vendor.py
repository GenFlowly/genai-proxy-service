"""OnnxVendor on tiny graphs made here, and beside the engine's GraniteEmbedder on the real files.

The tiny graphs look a token's row up in a table, so every expected vector is
arithmetic on that table. The parity tests need the granite files the Mac app
bundles (52 MB, not in git): RAG_TEST_MODELS_DIR, or desktop-app/resources/models
of this checkout.
"""
import hashlib
import importlib.util
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from dataclasses import replace
from pathlib import Path
from unittest import mock

from encoding_library.adapters import onnx_vendor
from encoding_library.adapters.onnx_vendor import OnnxVendor
from encoding_library.core import RagConfig, metrics
from encoding_library.core.embed.protocol import INPUT_DOCUMENT, INPUT_QUERY, EmbedderUnavailable, EmbeddingError
from encoding_library.core.registry import ModelSpec, spec_from_manifest

REPO = Path(__file__).resolve().parents[2]
MODELS_DIR = Path(os.environ.get("RAG_TEST_MODELS_DIR") or REPO / "desktop-app" / "resources" / "models")
GRANITE_DIR = MODELS_DIR / "granite-embedding-small-english-r2"
QWEN3_MANIFEST = REPO / "desktop-app" / "resources" / "models" / "qwen3-embedding-0.6b" / "manifest.json"
ENGINE = REPO / "genai-engine" / "engine"

HAS_RUNTIME = all(importlib.util.find_spec(m) for m in ("numpy", "onnxruntime", "tokenizers"))
HAS_ONNX = importlib.util.find_spec("onnx") is not None

DIMS = 4
PAD, UNK, START, END = "<blank>", "<unk>", "<start>", "<end>"
WORDS = ["apple", "pear", "plum", "fig", "Instruct", ":", "Given", "a", "web", "search", "query", ",", "retrieve", "relevant",
         "passages", "that", "answer", "the", "Query", "title", "none"]
VOCAB = {token: i for i, token in enumerate([START, END, UNK, *WORDS, PAD])}


def _table(dims):
    """A row per token id, every one its own direction; the padding token's is far from all."""
    import numpy as np

    rows = np.random.default_rng(7).normal(size=(len(VOCAB), dims)).astype(np.float32)
    rows[VOCAB[PAD]] = 50.0
    return rows


def _graph(path, *, dims=DIMS, inputs=("input_ids", "attention_mask"), pooled=False, causal=False, positions=0.0, past=None,
           hidden_name="last_hidden_state"):
    """hidden[b, s] is the table's row of input_ids[b, s]; `causal` sums the
    rows of the real tokens up to s; `positions` adds that much per position;
    `past` declares a decoder's past_key_values (its element type), and every
    token it holds adds one."""
    import numpy as np
    from onnx import TensorProto as T
    from onnx import helper, numpy_helper, save

    nodes = [helper.make_node("Gather", ["table", "input_ids"], ["rows"])]
    constants = [numpy_helper.from_array(_table(dims), "table")]
    declared = [helper.make_tensor_value_info(name, T.INT64, ["batch_size", "sequence_length"]) for name in inputs]
    last = "rows"

    def add(op, more, out, **attributes):
        nonlocal last
        nodes.append(helper.make_node(op, [last, *more], [out], **attributes))
        last = out

    if causal:
        nodes += [helper.make_node("Cast", ["attention_mask"], ["mask_f"], to=T.FLOAT),
                  helper.make_node("Unsqueeze", ["mask_f", "axis_2"], ["mask_3"])]
        constants += [numpy_helper.from_array(np.array([2], dtype=np.int64), "axis_2"),
                      numpy_helper.from_array(np.array(1, dtype=np.int64), "axis_1")]
        add("Mul", ["mask_3"], "masked")
        add("CumSum", ["axis_1"], "summed")
    if positions:
        nodes += [helper.make_node("Cast", ["position_ids"], ["pos_f"], to=T.FLOAT),
                  helper.make_node("Unsqueeze", ["pos_f", "axis_p"], ["pos_3"]),
                  helper.make_node("Mul", ["pos_3", "step"], ["pos_add"])]
        constants += [numpy_helper.from_array(np.array([2], dtype=np.int64), "axis_p"),
                      numpy_helper.from_array(np.array([positions], dtype=np.float32), "step")]
        add("Add", ["pos_add"], "positioned")
    if "token_type_ids" in inputs:
        nodes += [helper.make_node("Cast", ["token_type_ids"], ["type_f"], to=T.FLOAT),
                  helper.make_node("Unsqueeze", ["type_f", "axis_t"], ["type_3"])]
        constants.append(numpy_helper.from_array(np.array([2], dtype=np.int64), "axis_t"))
        add("Add", ["type_3"], "typed")
    if past is not None:
        for name in ("past_key_values.0.key", "past_key_values.0.value"):
            declared.append(helper.make_tensor_value_info(name, past, ["batch_size", 2, "past_sequence_length", 3]))
            nodes += [helper.make_node("Cast", [name], [name + "_f"], to=T.FLOAT),
                      helper.make_node("ReduceSum", [name + "_f"], [name + "_sum"], keepdims=0),
                      helper.make_node("Shape", [name], [name + "_shape"], start=2, end=3),
                      helper.make_node("Cast", [name + "_shape"], [name + "_length"], to=T.FLOAT)]
            add("Add", [name + "_sum"], name + "_added")
            add("Add", [name + "_length"], name + "_counted")
    nodes.append(helper.make_node("Identity", [last], [hidden_name]))
    outputs = [helper.make_tensor_value_info(hidden_name, T.FLOAT, ["batch_size", "sequence_length", dims])]
    if pooled:
        # Not the first token itself, so a test can tell which of the two was used.
        nodes += [helper.make_node("Gather", [hidden_name, "zero"], ["first"], axis=1),
                  helper.make_node("Mul", ["first", "flip"], ["sentence_embedding"])]
        constants += [numpy_helper.from_array(np.array(0, dtype=np.int64), "zero"),
                      numpy_helper.from_array(np.array([-1.0] + [1.0] * (dims - 1), dtype=np.float32), "flip")]
        outputs.append(helper.make_tensor_value_info("sentence_embedding", T.FLOAT, ["batch_size", dims]))
    model = helper.make_model(helper.make_graph(nodes, "tiny", declared, outputs, constants),
                              opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 9
    save(model, str(path))


def _tokenizer(path, *, start=START, end=END, padding=None):
    from tokenizers import Tokenizer, models, pre_tokenizers, processors

    tokenizer = Tokenizer(models.WordLevel(VOCAB, unk_token=UNK))
    tokenizer.pre_tokenizer = pre_tokenizers.Whitespace()
    template = " ".join(filter(None, [start, "$A", end]))
    tokenizer.post_processor = processors.TemplateProcessing(
        single=template, special_tokens=[(t, VOCAB[t]) for t in dict.fromkeys((start, end)) if t])
    if padding:
        tokenizer.enable_padding(**padding)
    tokenizer.save(str(path))


def _entry(folder, path):
    data = (Path(folder) / path).read_bytes()
    return {"path": path, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def _unit(row):
    norm = math.sqrt(sum(float(x) ** 2 for x in row))
    return [float(x) / norm for x in row]


def _cosine(a, b):
    return sum(x * y for x, y in zip(a, b)) / math.sqrt(sum(x * x for x in a) * sum(y * y for y in b))


class _Folder(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.dir = Path(tempfile.mkdtemp(prefix="rag-onnx-"))
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        (self.dir / "onnx").mkdir()

    def model(self, *, pooling="cls", config=None, special=None, tokenizer=None, manifest=None, **graph) -> ModelSpec:
        _graph(self.dir / "onnx" / "model_quantized.onnx", **graph)
        _tokenizer(self.dir / "tokenizer.json", **(tokenizer or {}))
        files = ["onnx/model_quantized.onnx", "tokenizer.json"]
        for name, body in (("tokenizer_config.json", {"pad_token": PAD} if config is None else config),
                           ("special_tokens_map.json", special)):
            if body is not None:
                (self.dir / name).write_text(json.dumps(body))
                files.append(name)
        body = {"id": "tiny-model", "dims": DIMS, "maxTokens": 64, "pooling": pooling, "source": {"revision": "rev-1"},
                "variants": {"int8": "onnx/model_quantized.onnx", "fp32": "onnx/model.onnx"}, **(manifest or {})}
        # As fetch.mjs writes it: the manifest lists every variant's files, the folder holds one variant's.
        absent = [{"path": path + suffix, "size": 9, "sha256": "0" * 64} for name, path in body["variants"].items()
                  if name != "int8" for suffix in ("", "_data")]
        self.manifest = {**body, "files": [_entry(self.dir, p) for p in files] + absent}
        return spec_from_manifest(self.manifest, str(self.dir))

    def embed(self, spec, texts, *, input_type=INPUT_DOCUMENT, **options):
        return OnnxVendor(**options).embed(texts, spec=spec, key=None, input_type=input_type).vectors

    def assertVectors(self, found, expected):
        self.assertEqual(len(found), len(expected))
        for mine, theirs in zip(found, expected):
            self.assertEqual(len(mine), len(theirs))
            for a, b in zip(mine, _unit(theirs)):
                self.assertAlmostEqual(a, b, places=5)

    def rows(self, *tokens, dims=DIMS):
        return _table(dims)[[VOCAB[t] for t in tokens]]


@unittest.skipUnless(HAS_RUNTIME and HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
class PoolingTest(_Folder):
    TEXTS = ["apple pear plum fig", "fig", "plum apple"]

    def test_cls_takes_the_graphs_own_sentence_embedding(self):
        spec = self.model(pooled=True)
        (row,) = self.rows(START)
        self.assertVectors(self.embed(spec, ["apple"]), [[-row[0], *row[1:]]])

    def test_cls_without_one_takes_the_first_token(self):
        for start, first in ((START, START), (None, "apple")):
            spec = self.model(tokenizer={"start": start})
            self.assertVectors(self.embed(spec, ["apple pear"]), self.rows(first))

    def test_cls_with_padding_on_the_left_takes_the_first_real_token(self):
        spec = self.model(tokenizer={"start": None}, config={"pad_token": PAD, "padding_side": "left"})
        self.assertVectors(self.embed(spec, self.TEXTS, local_batch=3), self.rows("apple", "fig", "plum"))

    def test_mean_weighs_the_real_tokens_and_never_the_padding(self):
        expected = [self.rows(START, *t.split(), END).mean(axis=0) for t in self.TEXTS]
        for side in ("right", "left"):
            spec = self.model(pooling="mean", config={"pad_token": PAD, "padding_side": side})
            for batch in (1, 2, 3):
                with self.subTest(side=side, batch=batch):
                    self.assertVectors(self.embed(spec, self.TEXTS, local_batch=batch), expected)

    def test_last_takes_the_last_real_token_padded_on_the_left(self):
        spec = self.model(pooling="last", tokenizer={"end": None}, config={"pad_token": PAD, "padding_side": "right"})
        vendor = OnnxVendor(local_batch=3)
        fed = []
        real = vendor._feed

        def feed(*args):
            fed.append(real(*args))
            return fed[-1]

        with mock.patch.object(vendor, "_feed", feed):
            found = vendor.embed(self.TEXTS, spec=spec, key=None).vectors
        self.assertVectors(found, self.rows("fig", "fig", "apple"))
        self.assertEqual(fed[0][0]["attention_mask"].tolist(), [[0, 0, 0, 1, 1], [0, 0, 1, 1, 1], [1, 1, 1, 1, 1]])
        self.assertEqual(fed[0][0]["input_ids"][0].tolist(), [VOCAB[PAD]] * 3 + [VOCAB[START], VOCAB["fig"]])

    def test_last_tells_padding_from_a_text_that_ends_with_the_padding_token(self):
        spec = self.model(pooling="last", causal=True, tokenizer={"start": None, "end": PAD})
        expected = [self.rows(*t.split(), PAD).sum(axis=0) for t in self.TEXTS]
        for batch in (1, 3):
            self.assertVectors(self.embed(spec, self.TEXTS, local_batch=batch), expected)

    def test_an_unknown_pooling_is_refused(self):
        spec = self.model(pooling="max")
        with self.assertRaises(EmbeddingError) as refused:
            self.embed(spec, ["apple"])
        self.assertEqual((refused.exception.code, refused.exception.retriable), ("unsupported_model", False))
        self.assertFalse(OnnxVendor().available(spec, None))

    def test_no_pooling_is_cls(self):
        spec = replace(self.model(), pooling=None)
        self.assertVectors(self.embed(spec, ["apple"]), self.rows(START))


@unittest.skipUnless(HAS_RUNTIME and HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
class TextTest(_Folder):
    def test_the_prefix_is_the_input_types(self):
        spec = self.model(pooling="mean", manifest={"queryPrefix": "query : ", "documentPrefix": "title : none "})
        self.assertVectors(self.embed(spec, ["fig"], input_type=INPUT_QUERY),
                           [self.rows(START, "query", ":", "fig", END).mean(axis=0)])
        self.assertVectors(self.embed(spec, ["fig"]), [self.rows(START, "title", ":", "none", "fig", END).mean(axis=0)])
        plain = replace(spec, query_prefix=None, document_prefix=None)
        for input_type in (INPUT_QUERY, INPUT_DOCUMENT):
            self.assertVectors(self.embed(plain, ["fig"], input_type=input_type), [self.rows(START, "fig", END).mean(axis=0)])

    def test_a_text_is_cut_at_the_specs_tokens_and_keeps_its_end_token(self):
        spec = replace(self.model(pooling="mean"), max_tokens=4)
        result = OnnxVendor().embed(["apple pear plum fig fig fig"], spec=spec, key=None)
        self.assertVectors(result.vectors, [self.rows(START, "apple", "pear", END).mean(axis=0)])
        self.assertEqual(result.tokens, 4)

    def test_a_text_is_cut_at_the_vendors_own_limit_whichever_way_it_is_embedded(self):
        spec = self.model(pooling="mean")
        text = "apple pear plum fig"
        cut = [self.rows(START, "apple", "pear", END).mean(axis=0)]
        for input_type in (INPUT_DOCUMENT, INPUT_QUERY):
            self.assertVectors(self.embed(spec, [text], max_input_tokens=4, input_type=input_type), cut)
            self.assertVectors(self.embed(replace(spec, max_tokens=4), [text], max_input_tokens=6, input_type=input_type), cut)
        self.assertEqual(OnnxVendor(max_input_tokens=4).embed([text], spec=spec).tokens, 4)
        long = replace(spec, max_tokens=8192)
        self.assertEqual(OnnxVendor().embed(["apple " * 10_000], spec=long).tokens, RagConfig().local_max_input_tokens)

    def test_the_tokenizer_files_own_truncation_and_padding_do_not_apply(self):
        spec = self.model(pooling="mean", tokenizer={"padding": {"length": 32, "pad_id": VOCAB[PAD], "pad_token": PAD}})
        result = OnnxVendor().embed(["apple"], spec=spec, key=None)
        self.assertVectors(result.vectors, [self.rows(START, "apple", END).mean(axis=0)])
        self.assertEqual(result.tokens, 3)

    def test_vectors_come_back_in_the_order_of_the_texts(self):
        texts = ["apple pear plum fig", "fig", "plum apple", "pear", "apple apple apple"]
        spec = self.model(pooling="mean")
        expected = [self.rows(START, *t.split(), END).mean(axis=0) for t in texts]
        for batch in (1, 2, 5, 50):
            self.assertVectors(self.embed(spec, texts, local_batch=batch), expected)

    def test_an_empty_text_and_an_unpaired_surrogate_are_embedded(self):
        spec = self.model(pooling="mean")
        found = self.embed(spec, ["", "apple \ud800"])
        self.assertVectors(found, [self.rows(START, END).mean(axis=0), self.rows(START, "apple", UNK, END).mean(axis=0)])

    def test_a_text_the_tokenizer_finds_nothing_in_is_a_coded_error(self):
        spec = self.model(tokenizer={"start": None, "end": None})
        with self.assertRaises(EmbeddingError) as refused:
            self.embed(spec, [""])
        self.assertEqual(refused.exception.code, "bad_response")

    def test_no_texts_need_no_model(self):
        result = OnnxVendor().embed([], spec=ModelSpec("absent", "onnx", "absent", 4, 64), key=None)
        self.assertEqual((list(result.vectors), result.tokens, result.calls), ([], 0, 0))


@unittest.skipUnless(HAS_RUNTIME and HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
class GraphInputTest(_Folder):
    ALL = ("input_ids", "attention_mask", "position_ids")

    def test_positions_count_real_tokens_so_padding_moves_none(self):
        texts = ["apple pear plum", "fig"]
        for pooling, config in (("last", {"pad_token": PAD}), ("mean", {"pad_token": PAD, "padding_side": "left"}),
                                ("mean", {"pad_token": PAD})):
            spec = self.model(pooling=pooling, inputs=self.ALL, positions=0.25, config=config)
            alone = self.embed(spec, texts)
            self.assertVectors(self.embed(spec, texts, local_batch=2), alone)
        last = self.rows(END)[0] + 0.25 * 4
        spec = self.model(pooling="last", inputs=self.ALL, positions=0.25)
        self.assertVectors(self.embed(spec, ["apple pear plum"]), [last])

    def test_a_graph_that_wants_token_types_gets_the_tokenizers(self):
        spec = self.model(inputs=("input_ids", "attention_mask", "token_type_ids"))
        self.assertVectors(self.embed(spec, ["apple"]), self.rows(START))

    def test_a_decoders_past_is_fed_empty_in_its_own_type(self):
        from onnx import TensorProto

        for element in (TensorProto.FLOAT, TensorProto.FLOAT16):
            spec = self.model(pooling="last", causal=True, inputs=self.ALL, past=element)
            for batch in (1, 2):
                self.assertVectors(self.embed(spec, ["apple", "fig plum"], local_batch=batch),
                                   [self.rows(START, *t.split(), END).sum(axis=0) for t in ("apple", "fig plum")])

    def test_a_graph_that_wants_something_else_is_unavailable(self):
        spec = self.model(inputs=("input_ids", "attention_mask", "pixel_values"))
        with self.assertRaises(EmbedderUnavailable) as refused:
            self.embed(spec, ["apple"])
        self.assertEqual(str(refused.exception), onnx_vendor.LOAD_FAILED)

    def test_another_name_for_the_hidden_state_is_found(self):
        for name in ("token_embeddings", "hidden"):
            spec = self.model(pooling="mean", hidden_name=name)
            self.assertVectors(self.embed(spec, ["apple"]), [self.rows(START, "apple", END).mean(axis=0)])


@unittest.skipUnless(HAS_RUNTIME and HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
class PaddingTokenTest(_Folder):
    def _batched(self, spec):
        """The padding id a batch of two lengths was fed, None when they ran apart."""
        vendor = OnnxVendor(local_batch=2)
        fed = []
        real = vendor._feed
        with mock.patch.object(vendor, "_feed", lambda *a: fed.append(real(*a)) or fed[-1]):
            vendor.embed(["apple", "fig plum pear"], spec=spec, key=None)
        if len(fed) == 2:
            return None
        ids, mask = fed[0][0]["input_ids"], fed[0][1]
        return set(ids[mask == 0].tolist()).pop()

    def test_the_padding_token_is_the_one_the_tokenizers_files_name(self):
        padding = {"pad_id": VOCAB["fig"], "pad_token": "fig"}
        for config, special, tokenizer, expected in (
                ({"pad_token": PAD}, None, {}, PAD), ({"pad_token": {"content": END}}, None, {}, END),
                ({}, {"pad_token": {"content": UNK}}, {}, UNK), ({}, {"pad_token": "plum"}, {}, "plum"),
                ({}, None, {"padding": padding}, "fig"), ({"pad_token": PAD}, {"pad_token": UNK}, {"padding": padding}, PAD)):
            with self.subTest(config=config, special=special):
                spec = self.model(config=config, special=special, tokenizer=tokenizer)
                self.assertEqual(self._batched(spec), VOCAB[expected])

    def test_texts_run_one_by_one_when_no_file_names_a_padding_token(self):
        for config in ({}, {"pad_token": None}, {"pad_token": "not in the vocabulary"}):
            self.assertIsNone(self._batched(self.model(config=config)))


@unittest.skipUnless(HAS_RUNTIME and HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
class FilesTest(_Folder):
    def _refused(self, vendor, spec):
        with mock.patch("onnxruntime.InferenceSession") as session, self.assertRaises(EmbedderUnavailable) as refused:
            vendor.embed(["apple"], spec=spec, key=None)
        session.assert_not_called()
        self.assertEqual(refused.exception.code, "unavailable")
        return str(refused.exception)

    def test_the_other_variants_files_are_not_needed(self):
        spec = self.model()
        self.assertFalse((self.dir / "onnx" / "model.onnx").exists())
        self.assertTrue(OnnxVendor().available(spec, None))
        self.assertVectors(self.embed(spec, ["apple"]), self.rows(START))

    def test_a_changed_file_is_never_loaded(self):
        spec = self.model()
        for name in ("onnx/model_quantized.onnx", "tokenizer.json", "tokenizer_config.json"):
            target = self.dir / name
            good = target.read_bytes()
            with self.subTest(name=name, change="content"):
                target.write_bytes(good[:-1] + bytes([good[-1] ^ 1]))
                self.assertEqual(self._refused(OnnxVendor(), spec), onnx_vendor.FILES_MISMATCH)
            with self.subTest(name=name, change="size"):
                target.write_bytes(good + b" ")
                self.assertFalse(OnnxVendor().available(spec, None))
                self.assertEqual(self._refused(OnnxVendor(), spec), onnx_vendor.FILES_MISMATCH)
            with self.subTest(name=name, change="missing"):
                target.unlink()
                self.assertFalse(OnnxVendor().available(spec, None))
                self.assertEqual(self._refused(OnnxVendor(), spec), onnx_vendor.FILES_MISSING)
            target.write_bytes(good)
        self.assertVectors(self.embed(spec, ["apple"]), self.rows(START))

    def test_a_refused_model_is_not_hashed_again_until_its_files_change(self):
        spec = self.model()
        target = self.dir / "tokenizer.json"
        good = target.read_bytes()
        target.write_bytes(good[:-1] + b"]")
        vendor = OnnxVendor()
        self.assertTrue(vendor.available(spec, None))
        self.assertEqual(self._refused(vendor, spec), onnx_vendor.FILES_MISMATCH)
        self.assertFalse(vendor.available(spec, None))
        with mock.patch.object(onnx_vendor.hashlib, "file_digest") as digest:
            self.assertEqual(self._refused(vendor, spec), onnx_vendor.FILES_MISMATCH)
        digest.assert_not_called()
        target.write_bytes(good)
        os.utime(target, ns=(1, 1))
        self.assertTrue(vendor.available(spec, None))
        self.assertVectors(vendor.embed(["apple"], spec=spec, key=None).vectors, self.rows(START))

    def test_a_file_the_manifest_does_not_list_is_not_trusted(self):
        spec = self.model(config={"pad_token": PAD})
        for unlisted in ("onnx/model_quantized.onnx", "tokenizer.json"):
            files = [f for f in spec.extra["files"] if f["path"] != unlisted]
            self.assertEqual(self._refused(OnnxVendor(), replace(spec, extra={**spec.extra, "files": files})),
                             onnx_vendor.FILES_MISMATCH)
        files = [f for f in spec.extra["files"] if f["path"] != "tokenizer_config.json"]
        vendor = OnnxVendor()
        vendor.embed(["apple"], spec=replace(spec, extra={**spec.extra, "files": files}), key=None)
        self.assertIsNone(vendor._models[spec.id].pad_id)

    def test_a_path_that_leaves_the_folder_is_refused(self):
        spec = self.model()
        for path in ("../tokenizer.json", "/etc/hosts", "onnx/../../x", "onnx\\model.onnx", "", None, "./tokenizer.json"):
            entry = {"path": path, "size": 1, "sha256": "0" * 64}
            listed = replace(spec, extra={**spec.extra, "files": [*spec.extra["files"], entry]})
            weights = replace(spec, extra={**spec.extra, "variants": {"int8": path or "../x"}})
            for bad in (listed, weights):
                self.assertFalse(OnnxVendor().available(bad, None))
                self.assertEqual(self._refused(OnnxVendor(verify_files=False), bad), onnx_vendor.FILES_MISMATCH)

    def test_unverified_files_load_by_name_alone(self):
        spec = self.model()
        stale = [{**f, "size": f["size"] + 1, "sha256": "f" * 64} for f in spec.extra["files"]]
        spec = replace(spec, extra={**spec.extra, "files": stale})
        self.assertFalse(OnnxVendor().available(spec, None))
        self.assertTrue(OnnxVendor(verify_files=False).available(spec, None))
        self.assertVectors(self.embed(spec, ["apple"], verify_files=False), self.rows(START))

    def test_a_variant_the_manifest_lacks_is_its_first(self):
        self.assertVectors(self.embed(self.model(), ["apple"], variant="q4"), self.rows(START))
        self.assertFalse(OnnxVendor(variant="fp32").available(self.model(), None))

    def test_a_spec_without_a_folder_is_unavailable(self):
        spec = ModelSpec("elsewhere", "onnx", "elsewhere", DIMS, 64)
        self.assertFalse(OnnxVendor().available(spec, None))
        self.assertEqual(self._refused(OnnxVendor(), spec), onnx_vendor.FILES_MISSING)

    def test_weights_that_are_no_graph_are_a_coded_failure(self):
        spec = self.model()
        (self.dir / "onnx" / "model_quantized.onnx").write_bytes(b"not a graph")
        with self.assertRaises(EmbedderUnavailable) as refused:
            self.embed(spec, ["apple"], verify_files=False)
        self.assertEqual(str(refused.exception), onnx_vendor.LOAD_FAILED)

    def test_first_embeds_at_once_load_the_model_once(self):
        import onnxruntime

        spec = self.model(pooling="mean")
        vendor, found, errors = OnnxVendor(), [], []
        gate = threading.Barrier(8)

        def work():
            try:
                gate.wait()
                found.append(vendor.embed(["apple pear"], spec=spec, key=None).vectors[0])
            except Exception as e:
                errors.append(e)

        with mock.patch("onnxruntime.InferenceSession", side_effect=onnxruntime.InferenceSession) as session:
            threads = [threading.Thread(target=work) for _ in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual(errors, [])
        self.assertEqual(session.call_count, 1)
        self.assertEqual(found, [found[0]] * 8)

    def test_another_revision_of_a_model_is_loaded_anew(self):
        import onnxruntime

        spec = self.model()
        vendor = OnnxVendor()
        with mock.patch("onnxruntime.InferenceSession", side_effect=onnxruntime.InferenceSession) as session:
            for revision in ("rev-1", "rev-1", "rev-2", "rev-2"):
                vendor.embed(["apple"], spec=replace(spec, revision=revision), key=None)
        self.assertEqual(session.call_count, 2)

    def test_threads_reach_the_session(self):
        import onnxruntime

        spec = self.model()
        with mock.patch("onnxruntime.InferenceSession", side_effect=onnxruntime.InferenceSession) as session:
            self.embed(spec, ["apple"], threads=1)
        self.assertEqual(session.call_args.kwargs["sess_options"].intra_op_num_threads, 1)
        self.assertEqual(session.call_args.kwargs["providers"], ["CPUExecutionProvider"])


@unittest.skipUnless(HAS_RUNTIME and HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
class ContractTest(_Folder):
    def test_groups_change_nothing_for_an_ordinary_model(self):
        spec = self.model(pooling="mean")
        vendor = OnnxVendor()
        texts = ["apple pear", "fig", "plum"]
        plain = vendor.embed(texts, spec=spec, key=None)
        for groups in ([3], [2, 1], [1, 1, 1], None):
            self.assertEqual(vendor.embed(texts, spec=spec, key=None, groups=groups), plain)

    def test_a_contextual_model_is_refused_not_embedded_chunk_by_chunk(self):
        spec = replace(self.model(), contextual=True)
        vendor = OnnxVendor()
        for groups in ([2], None):
            with self.assertRaises(EmbeddingError) as refused:
                vendor.embed(["apple", "fig"], spec=spec, key=None, groups=groups)
            self.assertEqual((refused.exception.code, refused.exception.retriable), ("unsupported_model", False))
        self.assertFalse(vendor.available(spec, None))
        self.assertEqual(vendor._models, {})
        self.assertTrue(spec_from_manifest({**self.manifest, "contextual": True}, str(self.dir)).contextual)

    def test_a_hosted_model_is_refused(self):
        spec = replace(self.model(), vendor="voyage")
        with self.assertRaises(EmbeddingError) as refused:
            OnnxVendor().embed(["apple"], spec=spec, key=None)
        self.assertEqual(refused.exception.code, "unsupported_model")
        self.assertFalse(OnnxVendor().available(spec, None))

    def test_a_graph_of_another_width_than_the_spec_is_a_bad_response(self):
        spec = replace(self.model(), dims=DIMS + 1)
        with self.assertRaises(EmbeddingError) as refused:
            self.embed(spec, ["apple"])
        self.assertEqual(refused.exception.code, "bad_response")

    def test_a_run_that_fails_leaves_the_item_to_be_tried_again_and_says_nothing_of_the_text(self):
        spec = self.model()
        vendor = OnnxVendor()
        vendor.embed(["apple"], spec=spec, key=None)
        with mock.patch.object(vendor, "_vectors", side_effect=RuntimeError("private words")):
            with self.assertRaises(EmbedderUnavailable) as refused:
                vendor.embed(["private words"], spec=spec, key=None)
        self.assertEqual((str(refused.exception), refused.exception.retriable), (onnx_vendor.RUN_FAILED, True))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="onnx", operation="embed",
                                         code="model_run_failed"), 1)

    def test_an_embed_counts_its_request_its_tokens_and_its_time(self):
        spec = self.model()
        vendor = OnnxVendor()
        vendor.embed(["apple", "fig plum"], spec=spec, key=None)
        labels = {"vendor": "onnx", "model": "tiny-model"}
        self.assertEqual(self.sink.total(metrics.EMBED_REQUESTS, **labels), 1)
        self.assertEqual(self.sink.total(metrics.EMBED_TOKENS, **labels), 7)
        self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="onnx", operation="embed"), 1)
        ((name, observed),) = self.sink.observations
        self.assertEqual((name, dict(observed)), (metrics.EMBED_LATENCY, labels))

    def test_a_refused_load_is_logged_and_counted_by_code_without_the_folder(self):
        spec = self.model()
        (self.dir / "tokenizer.json").write_text("{}")
        with self.assertLogs("encoding_library.adapters.onnx_vendor", level="WARNING") as logs:
            with self.assertRaises(EmbedderUnavailable):
                self.embed(spec, ["private words"])
        self.assertIn("onnx_model_unavailable model=tiny-model code=model_files_mismatch", logs.output[0])
        for private in (str(self.dir), "private words"):
            self.assertNotIn(private, logs.output[0])
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="onnx", code="model_files_mismatch"), 1)

    def test_what_the_vendor_says_of_itself(self):
        vendor = OnnxVendor(max_inputs=9)
        self.assertEqual((vendor.name, vendor.batch, vendor.limits(self.model()).max_inputs), ("onnx", None, 9))
        for bad in ({"local_batch": 0}, {"threads": 0}, {"max_inputs": 0}, {"max_input_tokens": 0}):
            with self.assertRaises(ValueError):
                OnnxVendor(**bad)
        with self.assertRaises(ValueError):
            vendor.embed(["apple"], spec=self.model(), key=None, input_type="passage")


@unittest.skipUnless(HAS_RUNTIME and HAS_ONNX, "onnx, onnxruntime and tokenizers are needed")
@unittest.skipUnless(QWEN3_MANIFEST.is_file(), "the Qwen3 manifest is not beside the library")
class Qwen3ReadinessTest(_Folder):
    """The app's Qwen3 manifest over a tiny graph with the inputs its export
    declares: positions, an empty float16 past, and texts that end with the
    token it also pads with."""

    def test_its_manifest_drives_the_last_token_path_with_its_query_prefix(self):
        from onnx import TensorProto

        real = json.loads(QWEN3_MANIFEST.read_text())
        self.assertEqual((real["pooling"], real["dims"]), ("last", 1024))
        kept = {k: real[k] for k in ("id", "dims", "maxTokens", "pooling", "queryPrefix", "source", "variants")}
        spec = self.model(manifest=kept, dims=1024, causal=True, inputs=GraphInputTest.ALL, past=TensorProto.FLOAT16,
                          tokenizer={"start": None, "end": PAD}, config={"pad_token": PAD, "padding_side": "left"})
        self.assertEqual((spec.id, spec.pooling, spec.dims, spec.max_tokens, spec.document_prefix),
                         ("qwen3-embedding-0.6b", "last", 1024, 32768, None))
        self.assertEqual(spec.query_prefix, real["queryPrefix"])
        prefix = ["Instruct", ":", "Given", "a", "web", "search", "query", ",", "retrieve", "relevant", "passages", "that",
                  "answer", "the", "query", "Query", ":"]
        texts = ["apple pear", "fig"]
        for batch in (1, 2):
            self.assertVectors(self.embed(spec, texts, local_batch=batch),
                               [self.rows(*t.split(), PAD, dims=1024).sum(axis=0) for t in texts])
            self.assertVectors(self.embed(spec, texts, local_batch=batch, input_type=INPUT_QUERY),
                               [self.rows(*prefix, *t.split(), PAD, dims=1024).sum(axis=0) for t in texts])


GRANITE_FILES = (GRANITE_DIR / "onnx" / "model_quantized.onnx_data").is_file()
NO_GRANITE = f"the granite files are not in {MODELS_DIR} (RAG_TEST_MODELS_DIR names another folder)"

LONG_QUERY = """
import json, resource, sys, time
from encoding_library.adapters.onnx_vendor import OnnxVendor
from encoding_library.core.registry import spec_from_manifest
spec = spec_from_manifest(json.load(open(sys.argv[1] + "/manifest.json")), sys.argv[1])
vendor = OnnxVendor()
vendor.embed(["loaded"], spec=spec)
start = time.monotonic()
result = vendor.embed(["budget " * 10_000], spec=spec, input_type="query")
seconds = time.monotonic() - start
peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024 * 1024 if sys.platform == "darwin" else 1024)
print(json.dumps({"tokens": result.tokens, "seconds": seconds, "peak_mb": peak}))
"""


@unittest.skipUnless(HAS_RUNTIME, "onnxruntime and tokenizers are needed")
@unittest.skipUnless(GRANITE_FILES, NO_GRANITE)
class LongQueryTest(unittest.TestCase):
    """10,000 tokens in one query, in a process of its own. Uncut, granite
    reads 8,192 of them in 40 s and 6.7 GB."""
    MAX_PEAK_MB = 1200
    MAX_SECONDS = 10

    def test_a_pasted_message_stays_within_bounds(self):
        done = subprocess.run([sys.executable, "-c", LONG_QUERY, str(GRANITE_DIR)], capture_output=True, text=True,
                              timeout=300)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        measured = json.loads(done.stdout)
        self.assertEqual(measured["tokens"], RagConfig().local_max_input_tokens)
        self.assertLess(measured["peak_mb"], self.MAX_PEAK_MB, measured)
        self.assertLess(measured["seconds"], self.MAX_SECONDS, measured)


PARITY_TEXTS = [
    "", " ", "a", "Hello, world.", "What did we decide about the migration?",
    "The quick brown fox jumps over the lazy dog.", "def f(x):\n    return x * 2\n", "SELECT * FROM t WHERE a = 'b' -- c",
    "Ünïcödé wörds, naïve café, Straße", "日本語のテキストを埋め込む", "Привет, как дела?", "مرحبا بالعالم", "👩‍👩‍👧‍👦 emoji 🎉 family",
    "tabs\tand\nnew\r\nlines\n\n\nand   spaces", "https://example.com/a/b?c=d&e=f#g", "3.14159 2,718 1e-9 0x1F",
    "[CLS] literal [SEP] markers [PAD]", "word " * 300, "The meeting covered budgets, hiring and the roadmap. " * 80,
    "lorem ipsum dolor sit amet " * 400, "x" * 6000,
]


@unittest.skipUnless(HAS_RUNTIME, "onnxruntime and tokenizers are needed")
@unittest.skipUnless(GRANITE_FILES, NO_GRANITE)
@unittest.skipUnless((ENGINE / "graph" / "embedder.py").is_file(), "the engine is not beside the library")
class GraniteParityTest(unittest.TestCase):
    """The engine cuts a text at 512 tokens whatever the manifest says (8192)."""
    ENGINE_TOKENS = 512

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(ENGINE))
        cls.addClassCleanup(sys.path.remove, str(ENGINE))
        from graph.embedder import GraniteEmbedder

        cls.spec = spec_from_manifest(json.loads((GRANITE_DIR / "manifest.json").read_text()), str(GRANITE_DIR))
        cls.vendor = OnnxVendor()
        cls.engine = GraniteEmbedder(str(GRANITE_DIR)).embed(PARITY_TEXTS)
        cls.tokens = [cls.vendor.embed([t], spec=cls.spec, key=None).tokens for t in PARITY_TEXTS]

    def test_every_text_is_the_engines_vector_at_the_engines_cut(self):
        found = self.vendor.embed(PARITY_TEXTS, spec=replace(self.spec, max_tokens=self.ENGINE_TOKENS), key=None).vectors
        cosines = [_cosine(a, b) for a, b in zip(found, self.engine)]
        self.assertGreaterEqual(min(cosines), 0.9999, cosines)

    def test_the_manifests_own_cut_changes_only_texts_the_engine_cut(self):
        found = self.vendor.embed(PARITY_TEXTS, spec=self.spec, key=None).vectors
        cosines = [_cosine(a, b) for a, b in zip(found, self.engine)]
        within = [c for c, n in zip(cosines, self.tokens) if n <= self.ENGINE_TOKENS]
        past = [c for c, n in zip(cosines, self.tokens) if n > self.ENGINE_TOKENS]
        self.assertGreaterEqual(min(within), 0.9999, cosines)
        self.assertGreaterEqual(len(past), 2)
        self.assertLess(max(past), 0.9999, cosines)

    def test_a_second_run_a_new_vendor_and_a_text_alone_give_the_same_numbers(self):
        first = self.vendor.embed(PARITY_TEXTS, spec=self.spec, key=None).vectors
        self.assertEqual(self.vendor.embed(PARITY_TEXTS, spec=self.spec, key=None).vectors, first)
        self.assertEqual(OnnxVendor().embed(PARITY_TEXTS, spec=self.spec, key=None).vectors, first)
        self.assertEqual([self.vendor.embed([t], spec=self.spec, key=None).vectors[0] for t in PARITY_TEXTS], first)


if __name__ == "__main__":
    unittest.main()
