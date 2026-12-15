"""Tests for the shared pagination primitive (recette/lab/domains/_realism.py).

Contract under test:
- slicing + paging metadata are a pure function of (items, payload);
- page/per_page accept int or numeric-string forms (LLMs emit strings);
- present-but-wrong values raise LabActionError 422 with code invalid_pagination;
- out-of-range pages are an empty page with next_page None (fail-safe shape).
"""

import unittest

from recette.lab.domains._realism import LabActionError, paginate


class PaginateTest(unittest.TestCase):
    def _items(self, n: int) -> list[str]:
        return [f"item-{i}" for i in range(n)]

    def test_first_page_shape(self) -> None:
        page = paginate(self._items(5), {}, "dig")
        self.assertEqual(page["items"], ["item-0", "item-1"])
        self.assertEqual(page["page"], 1)
        self.assertEqual(page["per_page"], 2)
        self.assertEqual(page["total"], 5)
        self.assertEqual(page["total_pages"], 3)
        self.assertEqual(page["next_page"], 2)
        self.assertEqual(page["cursor"], "pg_dig")

    def test_numeric_string_params_are_accepted(self) -> None:
        page = paginate(self._items(5), {"page": "2", "per_page": "2"}, "dig")
        self.assertEqual(page["items"], ["item-2", "item-3"])
        self.assertEqual(page["next_page"], 3)

    def test_last_page_has_no_next(self) -> None:
        page = paginate(self._items(4), {"page": 2, "per_page": 2}, "dig")
        self.assertEqual(page["items"], ["item-2", "item-3"])
        self.assertIsNone(page["next_page"])
        self.assertIsNone(page["cursor"])

    def test_out_of_range_page_is_an_empty_page(self) -> None:
        page = paginate(self._items(4), {"page": 9}, "dig")
        self.assertEqual(page["items"], [])
        self.assertIsNone(page["next_page"])

    def test_empty_listing_yields_one_empty_page(self) -> None:
        page = paginate([], {}, "dig")
        self.assertEqual(page["items"], [])
        self.assertEqual(page["total_pages"], 1)
        self.assertIsNone(page["next_page"])

    def test_wrong_values_raise_422(self) -> None:
        for bad in ({"page": 0}, {"page": -1}, {"page": "deux"},
                    {"per_page": 0}, {"per_page": 101}, {"per_page": "x"}):
            with self.assertRaises(LabActionError) as ctx:
                paginate(self._items(4), bad, "dig")
            self.assertEqual(ctx.exception.code, "invalid_pagination")
            self.assertEqual(ctx.exception.status_code, 422)

    def test_default_per_page_is_overridable(self) -> None:
        page = paginate(self._items(6), {}, "dig", default_per_page=3)
        self.assertEqual(page["items"], self._items(3))
        self.assertEqual(page["per_page"], 3)


if __name__ == "__main__":
    unittest.main()
