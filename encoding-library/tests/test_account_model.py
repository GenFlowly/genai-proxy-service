"""The rule by which an account's items are embedded, and every question asked of them."""
import unittest

from encoding_library.core.account_model import MODEL_SETTINGS, VENDORS, account_models, default_model

DEFAULTS = [("voyage", "voyage-4-large"), ("openai", "text-embedding-3-small")]


class AccountModelTest(unittest.TestCase):
    def test_without_a_choice_the_defaults_voyage_first(self):
        for settings in ({}, {"embeddingModel": None}, {"embeddingModel": "  "}):
            self.assertEqual(account_models(settings), DEFAULTS)

    def test_the_chosen_model_comes_first_and_the_other_vendor_s_default_after_it(self):
        self.assertEqual(account_models({"embeddingModel": "voyage-4"}), [("voyage", "voyage-4"), DEFAULTS[1]])
        self.assertEqual(account_models({"embeddingModel": " text-embedding-3-large "}),
                         [("openai", "text-embedding-3-large"), DEFAULTS[0]])

    def test_the_first_setting_that_is_set_is_the_choice(self):
        self.assertEqual(MODEL_SETTINGS, ("embeddingModelConversations", "embeddingModel", "embeddingModelNotes"))
        settings = {"embeddingModelNotes": "voyage-3", "embeddingModel": "voyage-4", "embeddingModelConversations": ""}
        self.assertEqual(account_models(settings)[0], ("voyage", "voyage-4"))
        self.assertEqual(account_models({**settings, "embeddingModelConversations": "voyage-4-lite"})[0],
                         ("voyage", "voyage-4-lite"))

    def test_a_model_of_no_vendor_known_here_is_no_choice(self):
        self.assertEqual(account_models({"embeddingModel": "all-MiniLM-L6-v2"}), DEFAULTS)

    def test_the_defaults_are_the_deployment_s_when_it_names_them(self):
        configured = " Voyage = voyage-4-lite ,openai=, other=x, broken"
        self.assertEqual([default_model(vendor, configured) for vendor in VENDORS], ["voyage-4-lite", "text-embedding-3-small"])
        self.assertEqual(account_models({}, configured)[0], ("voyage", "voyage-4-lite"))
        self.assertEqual(account_models({"embeddingModel": "voyage-4"}, configured)[0], ("voyage", "voyage-4"))


if __name__ == "__main__":
    unittest.main()
