"""Pack data/recipes.db into the one small file the website downloads.

    python clean_data.py     # only when the raw data or synonyms.csv changed
    python export_web.py     # also after editing hierarchy.toml

The website searches in the browser, so it has no server and no database. It gets
only what search and the result cards need: steps and descriptions stay on Food.com.

File layout (gzipped): a 4-byte header length, a JSON header, then the number arrays
and recipe names that the header points to. docs/js/engine.js reads it.
"""

import gzip
import json
import math
import sqlite3
import sys
from array import array
from contextlib import closing
from pathlib import Path

from hierarchy import load_hierarchy

ROOT = Path(__file__).parent
DB_PATH = ROOT / "data" / "recipes.db"
OUT_PATH = ROOT / "docs" / "data" / "recipes.bin.gz"

FORMAT_VERSION = 2

# the pre-filled "I always have these" list. Users can edit theirs on the site.
DEFAULT_STAPLES = ["salt", "black pepper", "water", "olive oil", "vegetable oil", "oil"]

# Category dropdown, at most 32. Diet tags are left out on purpose: they are user-submitted
# and often wrong (about 4% of "vegan" recipes list eggs, dairy, meat or honey).
CATEGORIES = {
    "Dish": [
        "main-dish", "side-dishes", "breakfast", "brunch", "lunch", "snacks", "appetizers",
        "desserts", "salads", "soups-stews", "breads", "beverages",
    ],
    "Cuisine": [
        "african", "american", "asian", "chinese", "european", "french", "greek", "indian",
        "italian", "japanese", "korean", "mexican", "middle-eastern", "thai",
    ],
}


def pack(db_path=DB_PATH):
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as con:
        # most-rated first, so the default sort is just the file order
        recipes = con.execute(
            "SELECT id, name, minutes, rating, n_ratings, ingredients_raw FROM recipes"
            " ORDER BY n_ratings DESC, rating DESC, id"
        ).fetchall()
        ingredients = [name for (name,) in con.execute("SELECT name FROM ingredients ORDER BY id")]
        ingredient_index = {name: i for i, name in enumerate(ingredients)}

        aliases = {}
        query = "SELECT a.alias, i.name FROM aliases a JOIN ingredients i ON i.id = a.ingredient_id"
        for alias, name in con.execute(query):
            aliases.setdefault(alias, []).append(ingredient_index[name])

        # [having, [covers, distance, covers, distance, ...]]
        covers = [
            [
                ingredient_index[having],
                [x for name, d in sorted(covered.items()) for x in (ingredient_index[name], d)],
            ]
            for having, covered in load_hierarchy(con).covers.items()
        ]

        categories = [tag for group in CATEGORIES.values() for tag in group]
        assert len(categories) <= 32, "categories are stored as bits of a 32-bit number"
        masks = {}
        for bit, tag in enumerate(categories):
            query = "SELECT recipe_id FROM recipe_tags JOIN tags ON id = tag_id WHERE name = ?"
            for (recipe_id,) in con.execute(query, [tag]):
                masks[recipe_id] = masks.get(recipe_id, 0) | (1 << bit)

    unknown_staples = [name for name in DEFAULT_STAPLES if name not in ingredient_index]
    if unknown_staples:
        raise ValueError(f"staples must be normalized ingredient names: {unknown_staples}")

    # each recipe stores what the author wrote, so that is what users see.
    # the aliases turn those spellings into normalized ingredients for searching.
    spellings, spelling_index = [], {}
    links, sizes = array("H"), array("B")
    for *_, ingredients_raw in recipes:
        items = json.loads(ingredients_raw)
        sizes.append(len(items))
        for item in items:
            if item not in spelling_index:
                spelling_index[item] = len(spellings)
                spellings.append(item)
            links.append(spelling_index[item])

    arrays = {
        "ids": array("I", [r[0] for r in recipes]),
        "minutes": array("I", [r[2] or 0 for r in recipes]),  # 0 = unknown
        "categoryMask": array("I", [masks.get(r[0], 0) for r in recipes]),
        # rounded down, so that 4.499 doesn't slip into "4.5 and up"
        "rating": array("H", [math.floor((r[3] or 0) * 100 + 1e-6) for r in recipes]),  # 0 = unrated
        "ratingCount": array("H", [r[4] for r in recipes]),
        "links": links,
        "sizes": sizes,
    }

    body, sections = bytearray(), {}
    for key, values in arrays.items():
        while len(body) % 4:
            body.append(0)  # typed arrays in JS must start on an aligned byte
        if sys.byteorder == "big":
            values.byteswap()
        sections[key] = {"type": values.typecode, "offset": len(body), "length": len(values)}
        body += values.tobytes()
    names = "\n".join(r[1] for r in recipes).encode()
    sections["names"] = {"type": "text", "offset": len(body), "length": len(names)}
    body += names

    header = json.dumps(
        {
            "version": FORMAT_VERSION,
            "count": len(recipes),
            "ingredients": ingredients,
            "aliases": sorted(aliases.items()),
            "covers": covers,
            "spellings": spellings,
            "categories": CATEGORIES,
            "defaultStaples": DEFAULT_STAPLES,
            "sections": sections,
        },
        separators=(",", ":"),
    ).encode()
    header += b" " * (-(4 + len(header)) % 4)

    return array("I", [len(header)]).tobytes() + header + body


def export(db_path=DB_PATH, out_path=OUT_PATH):
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # mtime=0, so an unchanged database gives a byte-identical file and no git diff
    out_path.write_bytes(gzip.compress(pack(db_path), 9, mtime=0))
    return out_path


if __name__ == "__main__":
    out = export()
    print(f"saved {out} ({out.stat().st_size / 1e6:.1f} MB)")
