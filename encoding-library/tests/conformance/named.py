"""Which adapter a conformance test class runs its suite over, so that
tests/test_adapters_conform.py can tell an adapter no suite is run over."""
from typing import Optional


class OverAnAdapter:
    """`adapter` is the class the suite is run over; the suite itself checks
    that it is what the test makes. `stand_in` says in a word what the adapter
    talks to when it is not the store or the vendor it was written for."""

    adapter: Optional[type] = None
    stand_in: Optional[str] = None

    def made(self):
        """The object under test."""
        raise NotImplementedError

    def test_the_suite_runs_over_the_adapter_it_names(self):
        self.assertIs(type(self.made()), self.adapter)
