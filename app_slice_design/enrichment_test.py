import unittest

from app_slice_design.setup import equilibrium_enrichment_pct


class EquilibriumEnrichmentTest(unittest.TestCase):
    def test_quarter_reload_of_five_percent(self):
        after, before = equilibrium_enrichment_pct(5.0, "1/4")
        self.assertAlmostEqual(after, 3.125)
        self.assertAlmostEqual(before, 1.875)

    def test_half_reload_swings_further(self):
        after, before = equilibrium_enrichment_pct(5.0, "1/2")
        self.assertAlmostEqual(after, 3.75)
        self.assertAlmostEqual(before, 1.25)

    def test_third_and_fifth(self):
        after, before = equilibrium_enrichment_pct(5.0, "1/3")
        self.assertAlmostEqual(after, 5.0 * 4 / 6)
        self.assertAlmostEqual(before, 5.0 * 2 / 6)
        after, before = equilibrium_enrichment_pct(9.7, "1/5")
        self.assertAlmostEqual(after, 9.7 * 6 / 10)
        self.assertAlmostEqual(before, 9.7 * 4 / 10)

    def test_cycle_average_is_half_the_fresh_value(self):
        for fraction in ("1/2", "1/3", "1/4", "1/5"):
            after, before = equilibrium_enrichment_pct(8.0, fraction)
            self.assertAlmostEqual((after + before) / 2, 4.0)


if __name__ == "__main__":
    unittest.main()
