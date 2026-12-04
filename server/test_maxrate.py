import unittest
import maxrate as M


class T(unittest.TestCase):
    def test_2ch_default_matches_hwmap(self):
        import hwmap
        e, ops, _ = M.set_mode(2, 125e6, 4000)
        sr, h = hwmap.timebase_for_sr(125e6)
        self.assertEqual(e, sr)
        for o in h:
            self.assertIn(o, ops)

    def test_1ch_250(self):
        e, ops, info = M.set_mode(1, 400e6, 4000)
        self.assertEqual(e, 250e6)
        self.assertIn("A 31 0001", ops)
        self.assertIn("W 02 0000", ops)
        self.assertIn("W 00 0006", ops)

    def test_extract(self):
        self.assertEqual(M.extract_factor(4000), 1)
        self.assertEqual(M.extract_factor(8000), 4)
        
    def test_codes(self):
        self.assertEqual(M.reg0_code(2, 125e6), 2)
        self.assertEqual(M.reg0_code(1, 250e6), 2)
        self.assertEqual(M.reg0_code(1, 100e6), 3)


if __name__ == "__main__":
    unittest.main()
