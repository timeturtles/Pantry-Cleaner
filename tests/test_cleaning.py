import re
import sqlite3
from contextlib import closing

import pandas as pd
import pytest

import clean_data
from ingredients import Normalizer, build_aliases, load_synonyms

# a synonym must never add or remove any of these
PROTECTED = re.compile(
    r"almond|pecan|walnut|cashew|pistachio|hazelnut|macadamia|peanut|\bnuts?\b|tuna|salmon|anchov|fish|"
    r"shrimp|prawn|crab|lobster|oyster|sesame|soy|gluten|vegan|vegetarian|dairy|lactose|sugar.free"
)


def normalizer(*names, synonyms=None):
    return Normalizer(build_aliases(names, synonyms or {}))


@pytest.mark.parametrize(
    "plural, singular",
    [
        ("eggs", "egg"),
        ("tomatoes", "tomato"),
        ("strawberries", "strawberry"),
        ("cookies", "cookie"),
        ("bay leaves", "bay leaf"),
        ("olives", "olive"),
        ("peaches", "peach"),
        ("lemons, juice of", "lemon, juice of"),
    ],
)
def test_plurals_merge(plural, singular):
    assert normalizer(plural, singular).normalize(plural) == [singular]


@pytest.mark.parametrize("word", ["flour", "pasta", "feta", "spaghetti", "asparagus", "hummus", "molasses"])
def test_words_the_old_map_garbled_are_left_alone(word):
    assert normalizer(word).normalize(word) == [word]


def test_typos_in_the_data_do_not_win_over_real_words():
    n = normalizer("berries", "berrie", "berry", "leaves", "leave", "leaf")
    assert n.normalize("berries") == ["berry"]
    assert n.normalize("leaves") == ["leaf"]


def test_user_input_is_forgiving():
    n = normalizer("pine nuts", "zucchini")
    assert n.normalize("  Pine   NUT ") == ["pine nuts"]
    assert n.normalize("zucchinis") == ["zucchini"]


def test_unknown_input_is_reported():
    assert normalizer("salt").normalize_list(["salt", "plutonium"]) == ({"salt"}, ["plutonium"])


def test_one_synonym_can_mean_two_ingredients():
    n = normalizer("salt and pepper", synonyms={"salt and pepper": ["salt", "black pepper"]})
    assert n.normalize("salt and pepper") == ["salt", "black pepper"]


def test_singular_synonym_catches_a_plural_only_name():
    n = normalizer("fresh mushrooms", synonyms={"fresh mushroom": ["mushroom"]})
    assert n.normalize("fresh mushrooms") == ["mushroom"]


def test_synonym_chains_are_rejected():
    with pytest.raises(ValueError):
        build_aliases(["a"], {"a": ["b"], "b": ["c"]})


def test_synonyms_keep_allergens_and_diets():
    for key, targets in load_synonyms().items():
        assert set(PROTECTED.findall(key)) == set(PROTECTED.findall(" ".join(targets))), key


def test_build_end_to_end(tmp_path):
    row = {
        "minutes": 10, "contributor_id": 1, "submitted": "2005-01-01", "nutrition": "[1.0]",
        "n_steps": 1, "steps": "['mix']", "description": None, "n_ingredients": 1, "tags": "['easy']",
    }
    pd.DataFrame([
        {**row, "id": 1, "name": "two  egg  omelet", "ingredients": "['eggs', 'egg', 'butter']"},
        {**row, "id": 2, "name": "toast", "ingredients": "['bread']", "tags": "['']", "minutes": 0},
        {**row, "id": 3, "name": None, "ingredients": "['water']"},
    ]).to_csv(tmp_path / "RAW_recipes.csv", index=False)
    pd.DataFrame({"recipe_id": [1, 1, 1, 2], "rating": [5, 4, 0, 0]}).to_csv(
        tmp_path / "RAW_interactions.csv", index=False
    )

    db = tmp_path / "recipes.db"
    clean_data.build(tmp_path, db, synonyms={})
    df = clean_data.load_recipes(db).set_index("id")

    assert list(df.index) == [1, 2]  # nameless dropped, unrated kept
    assert df.loc[1, "name"] == "two egg omelet"
    assert df.loc[1, "url"] == "https://www.food.com/recipe/two-egg-omelet-1/"
    assert sorted(df.loc[1, "ingredient_names"]) == ["butter", "egg"]
    assert df.loc[1, "n_ingredients"] == 2
    assert df.loc[1, "rating"] == 4.5 and df.loc[1, "n_ratings"] == 2
    assert pd.isna(df.loc[2, "rating"]) and df.loc[2, "n_ratings"] == 0
    assert pd.isna(df.loc[2, "minutes"]) and df.loc[2, "tags"] == []

    with closing(sqlite3.connect(db)) as con:
        assert Normalizer.from_db(con).normalize("Eggs") == ["egg"]
