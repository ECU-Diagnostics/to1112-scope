"""Unit tests for trigger.py. Expected values derived from phoenix decompilation
(re/trigger_decomp.c); function addresses in each test. Run: python3 -m unittest test_trigger"""
import unittest
import trigger as T


def st(**kw):
    t = {"mode": "auto", "source": 0, "slope": "rise", "level": 0.0, "pos": 0.5}
    t.update(kw)
    ch = {"vdiv": 1.0, "probe": 1}
    return {"trig": t, "ch": [dict(ch), dict(ch)]}


CAL = [{"zero": 174, "cpd": 25, "vdiv": 1.0}, {"zero": 81, "cpd": 25, "vdiv": 1.0}]


def regs(ops):
    return {(o[1]): o[2] for o in ops}


class Level(unittest.TestCase):
    def test_pair_words_ch1(self):  # dso_trig_edge_set_level @0017e76c case 5
        r = T.level_regs(174, 6, 0)
        self.assertEqual(r, [("W", 0x13, 168 | 174 << 8), ("W", 0x14, 174 | 180 << 8),
                             ("W", 0x15, 168 | 174 << 8), ("W", 0x16, 174 | 180 << 8)])

    def test_pair_regs_ch2(self):
        self.assertEqual([o[1] for o in T.level_regs(81, 6, 1)], [0x17, 0x18, 0x19, 0x1A])
        self.assertEqual(T.level_regs(81, 6, 1)[0][2], 75 | 81 << 8)

    def test_phoenix_default_sample(self):  # 1V/div sens 6, code 174 -> 0xAEA8 / 0xB4AE
        r = T.level_regs(174, 6, 0)
        self.assertEqual(r[0][2], 0xAEA8)
        self.assertEqual(r[1][2], 0xB4AE)

    def test_clamp_low(self):
        r = T.level_regs(3, 24, 0)
        self.assertEqual(r[0][2], 0 | 3 << 8)
        self.assertEqual(r[1][2], 3 | 27 << 8)

    def test_clamp_high(self):  # 0xfe < x -> 0xff
        r = T.level_regs(250, 24, 0)
        self.assertEqual(r[0][2], 226 | 250 << 8)
        self.assertEqual(r[1][2], 250 | 255 << 8)

    def test_mid_clamped(self):
        self.assertEqual(T.level_regs(999, 6, 0)[0][2], 249 | 255 << 8)
        self.assertEqual(T.level_regs(-50, 6, 0)[0][2], 0)

    def test_sens_zero(self):
        r = T.level_regs(100, 0, 0)
        self.assertEqual(r[0][2], 100 | 100 << 8)
        self.assertEqual(r[1][2], r[0][2])

    def test_code_from_volts(self):
        self.assertEqual(T.level_code(0, 174, 25, 1.0), 174)
        self.assertEqual(T.level_code(1.0, 174, 25, 1.0), 199)
        self.assertEqual(T.level_code(-0.5, 174, 32, 0.5), 142)   # ch zero 174, 32 cpd

    def test_level_regs_in_trigger(self):
        r = regs(T.trigger_regs(st(level=1.0), CAL))
        self.assertEqual(r[0x13], (199 - 6) | 199 << 8)
        self.assertEqual(r[0x14], 199 | 205 << 8)

    def test_source2_level_uses_ch2_cal(self):
        r = regs(T.trigger_regs(st(source=1, level=0.0), CAL))
        self.assertEqual(r[0x17], 75 | 81 << 8)
        self.assertEqual(r[0x13], 75 | 81 << 8)   # mirrored default

    def test_no_mirror(self):
        r = regs(T.trigger_regs(st(source=1, mirror=False), CAL))
        self.assertNotIn(0x13, r)
        self.assertIn(0x17, r)
        r = regs(T.trigger_regs(st(source=0, mirror=False), CAL))
        self.assertNotIn(0x17, r)


class Sens(unittest.TestCase):  # triger_helper_get_trig_lvl_sensi @00115b5c
    def test_table(self):
        self.assertEqual([T.sens_for_range(i) for i in range(14)],
                         [24, 22, 20, 18, 16, 12, 11, 6, 6, 11, 6, 6, 6, 6])

    def test_range_from_state(self):
        s = st(level=0)
        s["ch"][0]["vdiv"] = 0.02
        cal = [dict(CAL[0], vdiv=0.02), CAL[1]]
        self.assertEqual(regs(T.trigger_regs(s, cal))[0x14] >> 8, 174 + 12)

    def test_probe_divided_out(self):
        s = st()
        s["ch"][0].update(vdiv=0.2, probe=10)   # hw range 20 mV -> id 5 -> sens 12
        cal = [dict(CAL[0], vdiv=0.2), CAL[1]]
        self.assertEqual(regs(T.trigger_regs(s, cal))[0x13] & 0xFF, 174 - 12)

    def test_explicit_range_id(self):
        cal = [dict(CAL[0], range_id=0), CAL[1]]
        self.assertEqual(regs(T.trigger_regs(st(), cal))[0x13] & 0xFF, 174 - 24)

    def test_sens_override(self):
        self.assertEqual(regs(T.trigger_regs(st(sens=0), CAL))[0x13], 174 | 174 << 8)


class Ctrl(unittest.TestCase):
    def test_ctrl_word(self):  # @0017e61c src, @0017ed04 slope, bits0-1 = 2
        for src, sc in ((0, 0), (1, 4)):
            for sl, c in (("rise", 0), ("fall", 0x20), ("both", 0x40)):
                self.assertEqual(T.ctrl_word(src, sl), 2 | sc | c)

    def test_ext(self):
        self.assertEqual(T.ctrl_word("ext", "rise"), 0x12)

    def test_default_1f(self):
        self.assertEqual(regs(T.trigger_regs(st(), CAL))[0x1F], 0x0002)

    def test_ch2_fall(self):
        self.assertEqual(regs(T.trigger_regs(st(source=1, slope="fall"), CAL))[0x1F], 0x26)

    def test_bit12_zero(self):
        for s in (0, 1):
            self.assertEqual(T.ctrl_word(s, "both") & 0x1000, 0)

    def test_bad(self):
        with self.assertRaises(ValueError):
            T.trigger_regs(st(slope="up"), CAL)
        with self.assertRaises(ValueError):
            T.trigger_regs(st(source=2), CAL)
        with self.assertRaises(ValueError):
            T.trigger_regs(st(mode="x"), CAL)


class Mode(unittest.TestCase):  # dso_acq_set_trig_mode @00188bec
    def test_bits(self):
        self.assertEqual(T.acq_mode_reg("auto"), ("W", 0x2C, 1))
        self.assertEqual(T.acq_mode_reg("normal"), ("W", 0x2C, 0))
        self.assertEqual(T.acq_mode_reg("single"), ("W", 0x2C, 0))

    def test_preserve_other_bits(self):
        self.assertEqual(T.acq_mode_reg("auto", 0x0004)[2], 5)
        self.assertEqual(T.acq_mode_reg("normal", 0x0005)[2], 4)

    def test_in_trigger(self):
        self.assertEqual(regs(T.trigger_regs(st(mode="normal"), CAL, reg2c=3))[0x2C], 2)


class Force(unittest.TestCase):
    def test_force(self):  # triger_helper_force_trig @00117d28 -> type 0x80
        self.assertEqual(T.force_cmd(), [("W", 0x2F, 0x80)])
        self.assertEqual(T.unforce_cmd(), [("W", 0x2F, 0)])

    def test_edge_type_first(self):  # dso_trig_set_type @0017e418
        self.assertEqual(T.trigger_regs(st(), CAL)[0], ("W", 0x2F, 0))


class Holdoff(unittest.TestCase):  # dso_trig_set_holdoff @0017e59c, helper @00117e84
    def v(self, s):
        r = T.holdoff_regs(s)
        self.assertEqual([o[1] for o in r], [0x0A, 0x0B])
        return r[0][2] | r[1][2] << 16

    def test_default_20ns(self):
        self.assertEqual(self.v(20e-9), 1)

    def test_min_8ns(self):
        self.assertEqual(self.v(0), 0)
        self.assertEqual(self.v(1e-9), 0)
        self.assertEqual(self.v(8e-9), 0)

    def test_round_down_4ns(self):
        self.assertEqual(self.v(23e-9), self.v(20e-9))
        self.assertEqual(self.v(24e-9), 2)

    def test_1p5ms(self):
        self.assertEqual(self.v(1.5e-3), 187499)

    def test_u32_split(self):
        v = self.v(1.0)
        self.assertEqual(v, 124999999)
        self.assertEqual(T.holdoff_regs(1.0)[1][2], 124999999 >> 16)

    def test_max_10s(self):
        self.assertEqual(self.v(100), 1249999999)

    def test_in_trigger_default(self):
        r = regs(T.trigger_regs(st(), CAL))
        self.assertEqual((r[0x0A], r[0x0B]), (1, 0))


class Position(unittest.TestCase):  # dso_acq_control (re/acqctl.c)
    def vals(self, ops):
        d = regs(ops)
        return d[0x0D] | d[0x0E] << 16 | d[0x0F] << 32, d[0x10] | d[0x11] << 16 | d[0x12] << 32

    def test_center_matches_verified(self):  # FACTS: 125e6*2032/sr, 125e6*2016/sr
        sr = 1.25e6
        self.assertEqual(self.vals(T.position_regs(0.5, sr)),
                         (round(125e6 * 2032 / sr), round(125e6 * 2016 / sr)))

    def test_edges(self):
        a, b = self.vals(T.position_regs(0.0, 125e6))
        self.assertEqual((a, b), (16, 4032))
        a, b = self.vals(T.position_regs(1.0, 125e6))
        self.assertEqual((a, b), (4048, 0))

    def test_clamp_pos(self):
        self.assertEqual(T.position_regs(5, 1e6), T.position_regs(1, 1e6))

    def test_u48_split(self):
        ops = T.position_regs(0.5, 1e3)   # 125000*2032 = 254e6 > 2^16
        self.assertEqual(self.vals(ops)[0], 125000 * 2032)

    def test_with_sr(self):
        self.assertIn(0x0D, regs(T.trigger_regs(st(), CAL, sr=1e6)))
        self.assertNotIn(0x0D, regs(T.trigger_regs(st(), CAL)))


class Misc(unittest.TestCase):
    def test_strings(self):
        self.assertEqual(T.ops_to_strings([("W", 0x1F, 2), ("W", 0x13, 0xAEA8)]),
                         ["W 1f 0002", "W 13 aea8"])

    def test_trig_addr(self):
        self.assertEqual(T.trig_addr(0x100, 3), 0x803)

    def test_order_ctrl_after_levels(self):
        idx = [o[1] for o in T.trigger_regs(st(), CAL)]
        self.assertLess(idx.index(0x16), idx.index(0x1F))

    def test_all_vals_16bit(self):
        for lvl in (-100, -1, 0, 1, 100):
            for m in ("auto", "normal", "single"):
                for o in T.trigger_regs(st(level=lvl, mode=m), CAL, sr=1e3):
                    self.assertTrue(0 <= o[2] <= 0xFFFF)


if __name__ == "__main__":
    unittest.main()
