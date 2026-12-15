"""Ingredient normalization, shared by the cleaning script and by user searches.

A plural is only merged into a singular that really appears in the dataset, so
this can't invent words like "flmy" or "pastum". Any other merge has to be
listed in synonyms.csv.
"""

import csv
import re
from pathlib import Path

SYNONYMS_PATH = Path(__file__).parent / "synonyms.csv"

# the only words where "-ies" becomes "-ie" (otherwise typos like "candie" would win)
IE_WORDS = {"brownies", "cookies", "pies", "smoothies", "twinkies", "veggies"}
# the only words where "-ves" becomes "-ve" (otherwise "leaves" could become "leave")
VE_WORDS = {"chives", "cloves", "endives", "olives"}


def clean_text(text):
    """Lowercase, collapse whitespace, and drop a stray leading "of "."""
    return re.sub(r"^of ", "", " ".join(text.lower().split()))


def _split_last_word(text):
    # "lemons, juice of" -> ("", "lemons", ", juice of")
    head, comma, tail = text.partition(",")
    before, space, word = head.rpartition(" ")
    return before + space, word, comma + tail


def singular_forms(text):
    """Possible singulars, best first. These are guesses to check against known names."""
    before, word, after = _split_last_word(text)
    if not word.endswith("s") or word.endswith(("ss", "'s")):
        return []

    if word.endswith("ies") and word not in IE_WORDS:
        options = [word[:-3] + "y", word[:-3] + "i"]
    elif word.endswith("ves") and word not in VE_WORDS:
        options = [word[:-3] + "f", word[:-3] + "fe"]
    elif word.endswith("oes"):
        options = [word[:-2]]
    elif re.search(r"(ch|sh|x|s|z)es$", word):
        options = [word[:-2], word[:-1]]
    else:
        options = [word[:-1]]
    return [before + option + after for option in options]


def plural_forms(text):
    """Possible plurals, for when a user types the singular of a plural-only name."""
    before, word, after = _split_last_word(text)
    options = [word + "s", word + "es"]
    if word.endswith("y"):
        options.append(word[:-1] + "ies")
    return [before + option + after for option in options]


def load_synonyms(path=SYNONYMS_PATH):
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))

    synonyms = {}
    for row in rows:
        key = clean_text(row["ingredient"])
        if key in synonyms:
            raise ValueError(f"{key!r} is listed twice in {path}")
        synonyms[key] = [clean_text(t) for t in row["means"].split(";")]
    return synonyms


def build_aliases(raw_names, synonyms):
    """Map every known spelling to the canonical ingredient(s) it stands for."""
    names = {clean_text(n) for n in raw_names}
    # keys count as known, so "fresh mushroom,mushroom" also catches "fresh mushrooms"
    known = names | set(synonyms) | {t for targets in synonyms.values() for t in targets}

    def singular(name):
        return next((s for s in singular_forms(name) if s in known), name)

    merged = {singular(key): [singular(t) for t in targets] for key, targets in synonyms.items()}
    for key, targets in merged.items():
        for target in targets:
            if target != key and target in merged and merged[target] != [target]:
                raise ValueError(f"synonym chain: {key!r} -> {target!r} -> {merged[target]}")

    aliases = {}
    # sorted so that rebuilding gives the same database every time
    for name in sorted(known | set(synonyms)):
        base = singular(name)
        aliases[name] = merged.get(base, [base])
    return aliases


class Normalizer:
    def __init__(self, aliases):
        self.aliases = aliases

    @classmethod
    def from_db(cls, con):
        aliases = {}
        query = "SELECT a.alias, i.name FROM aliases a JOIN ingredients i ON i.id = a.ingredient_id"
        for alias, name in con.execute(query):
            aliases.setdefault(alias, []).append(name)
        return cls(aliases)

    def normalize(self, text):
        """Canonical names for one typed ingredient, or [] if it isn't recognized."""
        text = clean_text(text)
        for form in [text, *singular_forms(text), *plural_forms(text)]:
            if form in self.aliases:
                return self.aliases[form]
        return []

    def normalize_list(self, items):
        """Returns (set of canonical names, list of items that weren't recognized)."""
        found, unknown = set(), []
        for item in items:
            names = self.normalize(item)
            found.update(names)
            if not names:
                unknown.append(item)
        return found, unknown
