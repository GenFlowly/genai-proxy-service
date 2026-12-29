"""No adapter without conformance: every class under adapters/ (and core/) that
is a port's store or vendor is run through that port's suite.

A class satisfies a port when it has every method of it. It is covered when a
conformance test class (test_*_conformance.py) names it as its `adapter`,
which the suite itself checks (conformance/named.py). A class of a module that
starts with an underscore is what adapters share: it is covered by those.
"""
import importlib
import inspect
import pathlib
import pkgutil
import sys
import unittest
from collections import defaultdict

TESTS = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))

import encoding_library.adapters  # noqa: E402
import encoding_library.core  # noqa: E402
from conformance.batch_embedder import BatchEmbedderConformance  # noqa: E402
from conformance.named import OverAnAdapter  # noqa: E402
from conformance.pending_store import JobStoreConformance, PendingStoreConformance  # noqa: E402
from conformance.record_store import RecordStoreConformance  # noqa: E402
from conformance.text_index import TextIndexConformance  # noqa: E402
from conformance.vector_index import VectorIndexConformance  # noqa: E402
from conformance.vendor import VendorConformance  # noqa: E402
from encoding_library.core.embed.protocol import BatchEmbedder, Vendor  # noqa: E402
from encoding_library.core.index.text import TextIndex  # noqa: E402
from encoding_library.core.index.vectors import VectorIndex  # noqa: E402
from encoding_library.core.pipeline.stores import JobStore, PendingStore  # noqa: E402
from encoding_library.core.records import RecordStore  # noqa: E402

SUITES = {
    TextIndex: TextIndexConformance, VectorIndex: VectorIndexConformance, RecordStore: RecordStoreConformance,
    PendingStore: PendingStoreConformance, JobStore: JobStoreConformance, Vendor: VendorConformance,
    BatchEmbedder: BatchEmbedderConformance,
}
A_HOSTED_VENDOR = "a hosted vendor: no test calls one, so its suite runs over a fake of its server"
# The adapters no suite runs over the real thing, and why. Every other one is.
OVER_A_STAND_IN_ONLY = {
    "S3Vectors": "a stub no host enables: it has never called AWS, and without a client every method refuses",
    "VoyageVendor": A_HOSTED_VENDOR, "OpenAIVendor": A_HOSTED_VENDOR,
    "VoyageBatch": A_HOSTED_VENDOR, "OpenAIBatch": A_HOSTED_VENDOR,
}


def methods(port: type) -> dict:
    return {name: member for name, member in vars(port).items() if inspect.isfunction(member) and not name.startswith("_")}


def satisfies(cls: type, port: type) -> bool:
    return all(callable(getattr(cls, name, None)) for name in methods(port))


def classes_of(package) -> list[type]:
    found = []
    for module in pkgutil.walk_packages(package.__path__, package.__name__ + "."):
        loaded = importlib.import_module(module.name)
        found += [cls for _, cls in inspect.getmembers(loaded, inspect.isclass)
                  if cls.__module__ == loaded.__name__ and not getattr(cls, "_is_protocol", False)]
    return found


def shared(cls: type) -> bool:
    return cls.__module__.rpartition(".")[2].startswith("_")


def implementations(classes) -> dict[type, list[type]]:
    return {port: [cls for cls in classes if satisfies(cls, port)] for port in SUITES}


def conformance_classes() -> list[type]:
    found = {}
    for path in sorted(TESTS.glob("test_*_conformance.py")):
        for name, cls in inspect.getmembers(importlib.import_module(path.stem), inspect.isclass):
            if issubclass(cls, unittest.TestCase) and issubclass(cls, OverAnAdapter) and not name.startswith("_"):
                found[cls] = None
    return list(found)


def uncovered(classes, tests) -> list[str]:
    """Each class and port no conformance test class covers."""
    out = []
    for port, adapters in implementations(classes).items():
        covered = {test.adapter for test in tests if issubclass(test, SUITES[port])}
        for cls in adapters:
            by = {other for other in adapters if issubclass(other, cls) and other is not cls} if shared(cls) else {cls}
            if not by or not by <= covered:
                out.append(f"{cls.__module__}.{cls.__name__} is run through no {port.__name__} conformance suite")
    return out


class EveryAdapterConformsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.classes = classes_of(encoding_library.adapters) + classes_of(encoding_library.core)
        cls.tests = conformance_classes()

    def test_every_adapter_is_run_through_its_ports_suite(self):
        self.assertEqual(uncovered(self.classes, self.tests), [])

    def test_what_is_looked_at_is_what_there_is(self):
        """A port whose methods were renamed would be satisfied by nothing, and
        an adapter that lost a method would be looked at no more."""
        names = {port.__name__: {cls.__name__ for cls in found if not shared(cls)}
                 for port, found in implementations(self.classes).items()}
        self.assertEqual(names, {
            "TextIndex": {"MemoryText", "SqliteText", "PostgresText"},
            "VectorIndex": {"MemoryVectors", "SqliteVectors", "ZillizVectors", "S3Vectors"},
            "RecordStore": {"MemoryRecords", "SqliteRecords", "DynamoRecords"},
            "PendingStore": {"MemoryPending", "SqlitePending", "DynamoPending"},
            "JobStore": {"MemoryJobs", "SqliteJobs", "DynamoJobs"},
            "Vendor": {"HashVendor", "OnnxVendor", "VoyageVendor", "OpenAIVendor"},
            "BatchEmbedder": {"HashBatch", "VoyageBatch", "OpenAIBatch"},
        })

    def test_every_conformance_class_names_its_adapter(self):
        self.assertGreater(len(self.tests), 20)
        self.assertEqual([test.__name__ for test in self.tests if test.adapter is None], [])

    def test_only_the_adapters_listed_are_run_over_a_stand_in_alone(self):
        real = {test.adapter for test in self.tests if test.stand_in is None}
        self.assertEqual({test.adapter.__name__ for test in self.tests} - {cls.__name__ for cls in real},
                         set(OVER_A_STAND_IN_ONLY))

    def test_an_adapter_takes_what_its_port_says(self):
        """By the port's own parameter names, and needs nothing more."""
        for port, adapters in implementations(self.classes).items():
            for cls in adapters:
                for name, member in methods(port).items():
                    wanted = set(inspect.signature(member).parameters)
                    taken = inspect.signature(getattr(cls, name)).parameters
                    with self.subTest(adapter=cls.__name__, method=name):
                        self.assertEqual(wanted - set(taken), set())
                        needed = {p.name for p in taken.values() if p.default is p.empty}
                        self.assertEqual(needed - wanted, set())

    def test_the_stub_refuses_to_work_without_a_client(self):
        from encoding_library.adapters.s3vectors import S3Vectors

        with self.assertRaises(NotImplementedError):
            S3Vectors("bucket").count("CU-1", None)


class TheGuardTest(unittest.TestCase):
    """An adapter nobody runs a suite over is reported."""

    def test_a_new_adapter_is_reported_until_a_suite_names_it(self):
        from encoding_library.adapters.memory import MemoryJobs

        class NewJobs(MemoryJobs):
            pass

        class NewJobsConformance(JobStoreConformance, unittest.TestCase):
            adapter = NewJobs

        (reported,) = uncovered([MemoryJobs, NewJobs], [type("T", (JobStoreConformance,), {"adapter": MemoryJobs})])
        self.assertIn("NewJobs is run through no JobStore conformance suite", reported)
        tests = [NewJobsConformance, type("T", (JobStoreConformance,), {"adapter": MemoryJobs})]
        self.assertEqual(uncovered([MemoryJobs, NewJobs], tests), [])

    def test_a_suite_of_another_port_does_not_count(self):
        from encoding_library.adapters.memory import MemoryJobs

        tests = [type("T", (PendingStoreConformance,), {"adapter": MemoryJobs})]
        self.assertEqual(len(uncovered([MemoryJobs], tests)), 1)

    def test_what_adapters_share_is_covered_by_every_one_of_them(self):
        found = defaultdict(list)
        for cls in classes_of(encoding_library.adapters):
            if shared(cls) and any(satisfies(cls, port) for port in SUITES):
                found[cls.__name__] = [other.__name__ for other in classes_of(encoding_library.adapters)
                                       if issubclass(other, cls) and other is not cls]
        self.assertEqual({name: sorted(users) for name, users in found.items()},
                         {"HostedVendor": ["OpenAIVendor", "VoyageVendor"], "HostedBatch": ["OpenAIBatch", "VoyageBatch"]})


if __name__ == "__main__":
    unittest.main()
