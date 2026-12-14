import unittest

import smoke


class LoginScreen(unittest.TestCase):
    def test_blank_or_title_only_is_not_ready(self):
        for text in ("", "Fluux Messenger", "Password", "JID (Jabber ID)"):
            self.assertFalse(smoke.login_visible(text))

    def test_rendered_form_is_ready(self):
        self.assertTrue(smoke.login_visible("JID (Jabber ID)\nPassword\nRemember me"))


if __name__ == "__main__":
    unittest.main()
