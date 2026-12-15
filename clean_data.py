"""Build data/recipes.db from the two raw Food.com files.

    python clean_data.py

Run it again whenever you edit synonyms.csv. The app should only read the
database; it never needs to re-clean anything.

In a notebook:

    from clean_data import load_recipes
    recipes = load_recipes()
"""

import ast
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

import pandas as pd

from ingredients import build_aliases, clean_text, load_synonyms

DATA_DIR = Path(__file__).parent / "data"
DB_PATH = DATA_DIR / "recipes.db"

# anything longer is junk (2147483647 minutes of granola balls), but liqueurs can take months
MAX_MINUTES = 365 * 24 * 60

SCHEMA = """
CREATE TABLE recipes (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL,
    minutes         INTEGER,          -- NULL if unknown
    url             TEXT NOT NULL,
    description     TEXT NOT NULL,
    steps           TEXT NOT NULL,    -- JSON list
    nutrition       TEXT NOT NULL,    -- JSON list: calories, then %DV of fat, sugar, sodium, protein, sat fat, carbs
    ingredients_raw TEXT NOT NULL,    -- JSON list, as the author wrote it (show this to users)
    n_ingredients   INTEGER NOT NULL, -- distinct normalized ingredients
    rating          REAL,             -- NULL if nobody rated it
    n_ratings       INTEGER NOT NULL
);
CREATE TABLE ingredients (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE tags        (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE recipe_ingredients (
    ingredient_id INTEGER NOT NULL REFERENCES ingredients(id),
    recipe_id     INTEGER NOT NULL REFERENCES recipes(id),
    PRIMARY KEY (ingredient_id, recipe_id)
) WITHOUT ROWID;
CREATE TABLE recipe_tags (
    tag_id    INTEGER NOT NULL REFERENCES tags(id),
    recipe_id INTEGER NOT NULL REFERENCES recipes(id),
    PRIMARY KEY (tag_id, recipe_id)
) WITHOUT ROWID;
CREATE TABLE aliases (
    alias         TEXT NOT NULL,
    ingredient_id INTEGER NOT NULL REFERENCES ingredients(id),
    PRIMARY KEY (alias, ingredient_id)
) WITHOUT ROWID;
"""

INDEXES = """
CREATE INDEX recipe_ingredients_by_recipe ON recipe_ingredients (recipe_id);
CREATE INDEX recipe_tags_by_recipe ON recipe_tags (recipe_id);
"""


def clean_ratings(path):
    reviews = pd.read_csv(path, usecols=["recipe_id", "rating"])
    rated = reviews[reviews["rating"] > 0]  # 0 means "reviewed without rating"
    return rated.groupby("recipe_id")["rating"].agg(rating="mean", n_ratings="count")


def clean_recipes(path, ratings, synonyms):
    """Returns (recipes DataFrame, alias dict)."""
    df = pd.read_csv(path).dropna(subset=["name"])

    names = df["name"].str.strip().str.replace(r"\s+", " ", regex=True)
    df["url"] = "https://www.food.com/recipe/" + names.str.replace(" ", "-") + "-" + df["id"].astype(str)
    df["url"] += "/"
    df["name"] = names
    df["description"] = df["description"].fillna("")
    df["minutes"] = df["minutes"].where(df["minutes"].between(1, MAX_MINUTES)).astype("Int64")

    # tags never contain quotes, so a split is safe and 10x faster than literal_eval.
    # ingredients and steps do contain quotes, so they need the real parser.
    df["tags"] = df["tags"].str[2:-2].str.split("', '").map(lambda tags: [t for t in tags if t])
    raw = df["ingredients"].map(ast.literal_eval)
    df["ingredients_raw"] = raw
    df["steps"] = df["steps"].map(ast.literal_eval)

    unique_names = {name for names_in_recipe in raw for name in names_in_recipe}
    aliases = build_aliases(unique_names, synonyms)
    lookup = {name: aliases[clean_text(name)] for name in unique_names}
    # dict.fromkeys de-duplicates and keeps the author's order
    df["ingredient_names"] = raw.map(
        lambda items: list(dict.fromkeys(c for item in items for c in lookup[item]))
    )
    df["n_ingredients"] = df["ingredient_names"].map(len)

    # left join, so unrated recipes are kept
    df = df.merge(ratings, left_on="id", right_index=True, how="left")
    df["n_ratings"] = df["n_ratings"].fillna(0).astype(int)

    df = df.drop(columns=["ingredients", "contributor_id", "submitted", "n_steps"])
    return df.reset_index(drop=True), aliases


def write_db(df, aliases, db_path):
    # build next to the real file and swap at the end, so a failed run can't leave half a database
    tmp = db_path.with_name(db_path.name + ".tmp")
    tmp.unlink(missing_ok=True)

    with closing(sqlite3.connect(tmp)) as con:
        con.executescript(SCHEMA)

        # in id order, otherwise SQLite leaves about 20% of each page empty
        table = df.sort_values("id").drop(columns=["tags", "ingredient_names"])
        for col in ("steps", "ingredients_raw"):
            table[col] = table[col].map(json.dumps)
        table.to_sql("recipes", con, if_exists="append", index=False)

        ingredient_names = sorted({name for names in aliases.values() for name in names})
        ingredient_id = {name: i for i, name in enumerate(ingredient_names, 1)}
        con.executemany("INSERT INTO ingredients (name, id) VALUES (?, ?)", ingredient_id.items())

        tag_id = {name: i for i, name in enumerate(sorted(set(df["tags"].explode().dropna())), 1)}
        con.executemany("INSERT INTO tags (name, id) VALUES (?, ?)", tag_id.items())

        ids = df["id"].tolist()
        # sorted to match the primary key, which makes the inserts much faster
        con.executemany(
            "INSERT INTO recipe_ingredients VALUES (?, ?)",
            sorted((ingredient_id[n], r) for r, names in zip(ids, df["ingredient_names"]) for n in names),
        )
        con.executemany(
            "INSERT INTO recipe_tags VALUES (?, ?)",
            sorted({(tag_id[t], r) for r, tags in zip(ids, df["tags"]) for t in tags}),
        )
        con.executemany(
            "INSERT INTO aliases VALUES (?, ?)",
            sorted({(alias, ingredient_id[n]) for alias, names in aliases.items() for n in names}),
        )

        con.executescript(INDEXES)
        con.commit()

    os.replace(tmp, db_path)


def build(data_dir=DATA_DIR, db_path=DB_PATH, synonyms=None):
    synonyms = load_synonyms() if synonyms is None else synonyms
    ratings = clean_ratings(Path(data_dir) / "RAW_interactions.csv")
    df, aliases = clean_recipes(Path(data_dir) / "RAW_recipes.csv", ratings, synonyms)
    write_db(df, aliases, Path(db_path))
    return df


def load_recipes(db_path=DB_PATH):
    """The cleaned data as a DataFrame, with the column names recipe_recommender.py expects."""
    # mode=ro so a wrong path raises an error instead of creating an empty database
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as con:
        df = pd.read_sql(
            "SELECT id, name, minutes, url, description, n_ingredients, rating, n_ratings FROM recipes",
            con,
            dtype={"minutes": "Int64"},
        )
        for column, table, link, key in [
            ("ingredient_names", "ingredients", "recipe_ingredients", "ingredient_id"),
            ("tags", "tags", "recipe_tags", "tag_id"),
        ]:
            lists = {}
            query = f"SELECT l.recipe_id, t.name FROM {link} l JOIN {table} t ON t.id = l.{key}"
            for recipe_id, name in con.execute(query):
                lists.setdefault(recipe_id, []).append(name)
            df[column] = [lists.get(i, []) for i in df["id"]]
    return df


if __name__ == "__main__":
    cleaned = build()
    n_unique = cleaned["ingredient_names"].explode().nunique()
    print(f"{len(cleaned):,} recipes, {n_unique:,} distinct ingredients")
    print(f"{(cleaned['n_ratings'] == 0).sum():,} recipes without a rating")
    print(f"saved {DB_PATH} ({DB_PATH.stat().st_size / 1e6:.0f} MB)")
