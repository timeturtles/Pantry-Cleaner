import re
import sqlite3
from contextlib import closing

import pytest

from hierarchy import DB_PATH, Hierarchy, expand, load_hierarchy

ALLERGENS = {
    "nuts": r"almond|pecan|walnut|cashew|pistachio|hazelnut|\bnuts?\b",
    "peanut": r"peanut",
    "shellfish": r"shrimp|prawn|crab|lobster|clam|mussel|oyster|scallop(?!ion)",
    "sesame": r"sesame|tahini",
    "soy": r"\bsoy|tofu|tamari",
    "egg": r"\beggs?\b",
}


def build(food, *extra_names):
    names = set(food) | set(extra_names)
    for rule in food.values():
        for patterns in rule.values():
            names |= set(patterns)
    return Hierarchy({name: [name] for name in names}, {"food": food}).covers


@pytest.fixture(scope="module")
def real():
    if not DB_PATH.exists():
        pytest.skip("run clean_data.py first")
    with closing(sqlite3.connect(DB_PATH)) as con:
        return load_hierarchy(con)


def test_patterns_expand_to_whole_names_only():
    assert expand("[fresh] (basil|mint)") == ["basil", "mint", "fresh basil", "fresh mint"]
    with pytest.raises(ValueError):
        expand("[fresh basil")


def test_forms_go_both_ways_but_not_sideways():
    covers = build({"chicken": {"forms": ["breast", "thigh"]}})
    assert set(covers["chicken"]) == {"breast", "thigh"}
    assert set(covers["breast"]) == {"chicken"}


def test_kinds_only_go_up_and_makes_only_go_down():
    covers = build({"cheese": {"kinds": ["cheddar"]}, "egg": {"makes": ["white"]}})
    assert set(covers["cheddar"]) == {"cheese"} and "cheese" not in covers
    assert set(covers["egg"]) == {"white"} and "white" not in covers


def test_equal_names_share_links():
    covers = build({"chicken": {"forms": ["breast"]}, "breast": {"equal": ["cutlet"]}})
    assert set(covers["cutlet"]) == {"breast", "chicken"}
    assert "cutlet" in covers["chicken"]


def test_loops_are_rejected():
    with pytest.raises(ValueError, match="loop"):
        build({"a": {"forms": ["b"]}, "b": {"forms": ["a"]}})


def test_diet_restrictions_cannot_be_crossed():
    with pytest.raises(ValueError, match="diet"):
        build({"flour": {"forms": ["gluten-free flour"]}})


def test_every_real_pattern_matches_something(real):
    assert real.unmatched == []


def test_real_links_never_introduce_an_allergen(real):
    for having, covered in real.covers.items():
        for name in covered:
            for allergen, pattern in ALLERGENS.items():
                if re.search(pattern, name):
                    assert re.search(pattern, having), f"{having} -> {name} adds {allergen}"


@pytest.mark.parametrize(
    "having, needed",
    [
        ("chicken", "chicken breast"),
        ("chicken", "cooked chicken"),
        ("chicken breast", "chicken"),
        ("cheddar cheese", "cheese"),
        ("egg", "egg white"),
        ("pasta", "penne"),
        ("lemon", "lemon juice"),
    ],
)
def test_expected_links(real, having, needed):
    assert needed in real.covers.get(having, {})


@pytest.mark.parametrize(
    "having, needed",
    [
        ("chicken thigh", "chicken breast"),
        ("chicken", "chicken broth"),
        ("cooked chicken", "chicken"),
        ("cheese", "cheddar cheese"),
        ("egg white", "egg"),
        ("penne", "spaghetti"),
        ("lemon juice", "lemon"),
        ("skim milk", "powdered milk"),
        ("milk", "almond milk"),
        ("rum", "rump roast"),
        ("slivered almonds", "chicken liver"),
        ("flour", "gluten-free flour"),
        ("olive oil", "peanut oil"),
        ("peanuts", "nuts"),
    ],
)
def test_links_that_must_not_exist(real, having, needed):
    assert needed not in real.covers.get(having, {})
