"""No log line of a Lambda has an exception's text: a vendor and the vector database quote in it what
they were sent, and the model of an item the person's own words."""
import re
import unittest
from pathlib import Path

class ErrorTextsTest(unittest.TestCase):
    def test_no_line_builds_its_text_from_an_exceptions(self):
        """The library's formatter leaves out an exception's text, but not a string made of it."""
        line = re.compile(r"logger\.\w+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)")
        folder = Path(__file__).resolve().parents[1]
        found = [f"{path.name}: {call}" for part in ("handlers", "services") for path in sorted((folder / part).glob("*.py"))
                 for call in line.findall(path.read_text()) if re.search(r"\{(str\()?(e|re|ve|exc|err|error)\)?\}|str\((e|re|ve|exc)\)|error_msg", call)]
        self.assertEqual(found, [])


if __name__ == "__main__":
    unittest.main()
