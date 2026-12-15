"""Which ingredients can stand in for which. The rules live in hierarchy.toml.

    python hierarchy.py              # summary, plus any patterns that match nothing
    python hierarchy.py "chicken"    # what one ingredient covers, and what covers it

Patterns are spelled out in full, with no wildcards or substring matching, so a rule
can only ever match the exact names it expands to ("rum" can't match "rump").
"""

import itertools
import re
import sqlite3
import sys
import tomllib
from collections import defaultdict
from contextlib import closing
from pathlib import Path

from ingredients import Normalizer, plural_forms

ROOT = Path(__file__).parent
RULES_PATH = ROOT / "hierarchy.toml"
DB_PATH = ROOT / "data" / "recipes.db"

RELATIONS = ("equal", "forms", "kinds", "makes")

# A link may never add or remove one of these, whatever hierarchy.toml says
DIET_WORDS = re.compile(
    r"gluten.free|vegan|vegetarian|meatless|dairy.free|non.dairy|lactose|sugar.free|egg.free|nut.free|imitation"
)


def load_rules(path=RULES_PATH):
    with open(path, "rb") as f:
        return tomllib.load(f)


def expand(pattern, words=None):
    """Every name a pattern stands for: "[fresh] (basil|mint)" is four names."""
    pattern = re.sub(r"\{(\w+)\}", lambda m: (words or {})[m.group(1)], pattern)
    token = r"\[[^\[\]()]*\]|\([^\[\]()]*\)|[^\s\[\]()]+"
    if re.sub(token, "", pattern).strip():
        raise ValueError(f"unbalanced brackets in {pattern!r}")

    slots = []
    for part in re.findall(token, pattern):
        if part.startswith("["):
            slots.append(["", *part[1:-1].split("|")])
        elif part.startswith("("):
            slots.append(part[1:-1].split("|"))
        else:
            slots.append([part])
    return list(dict.fromkeys(" ".join(" ".join(c).split()) for c in itertools.product(*slots)))


class Hierarchy:
    def __init__(self, aliases, rules):
        self.aliases = aliases
        self.unmatched = []  # (food, pattern) pairs that found nothing in the data
        self._group = {}

        words = rules.get("words", {})
        foods = {}
        for food, rule in rules.get("food", {}).items():
            unexpected = set(rule) - set(RELATIONS)
            if unexpected:
                raise ValueError(f"{food!r} has unknown relations {sorted(unexpected)}")
            parent = self._lookup(food)
            if parent is None:
                raise ValueError(f"{food!r} isn't an ingredient in the data")
            if parent in foods:
                raise ValueError(f"{food!r} and {foods[parent][0]!r} are the same ingredient, use one entry")

            found = {}
            for relation in RELATIONS:
                found[relation] = set()
                for pattern in rule.get(relation, []):
                    names = {self._lookup(text) for text in expand(pattern, words)} - {None}
                    if not names:
                        self.unmatched.append((food, pattern))
                    found[relation] |= names - {parent}
            for a, b in itertools.combinations(RELATIONS, 2):
                if found[a] & found[b]:
                    raise ValueError(f"{food!r}: {sorted(found[a] & found[b])} is under both {a} and {b}")
            foods[parent] = (food, found)

        # "equal" names become one group, so they share every link
        for parent, (food, found) in foods.items():
            for name in found["equal"]:
                if name in self._group:
                    raise ValueError(f"{name!r} is equal to both {self._group[name]!r} and {parent!r}")
                self._group[name] = parent
        chained = set(self._group) & set(self._group.values())
        if chained:
            raise ValueError(f"equal groups can't be chained: {sorted(chained)}")

        self._members = defaultdict(set)
        for name, parent in self._group.items():
            self._members[parent] |= {name, parent}

        self._down = defaultdict(set)  # having the key covers the values
        self._up = defaultdict(set)
        children = defaultdict(set)
        for parent, (food, found) in foods.items():
            top = self._group.get(parent, parent)
            for relation in ("forms", "kinds", "makes"):
                for name in found[relation]:
                    child = self._group.get(name, name)
                    if child == top:
                        raise ValueError(f"{food!r}: {name!r} is already equal to it, so can't be in {relation}")
                    children[top].add(child)
                    if relation in ("forms", "makes"):
                        self._down[top].add(child)
                    if relation in ("forms", "kinds"):
                        self._up[child].add(top)
        self._check_no_loops(children)

        self.covers = {}
        for name in sorted(set(self._group) | set(self._members) | set(self._down) | set(self._up)):
            covered = self._covered_by(name)
            for other in covered:
                if set(DIET_WORDS.findall(name)) != set(DIET_WORDS.findall(other)):
                    raise ValueError(f"{name!r} -> {other!r} would cross a diet restriction")
            if covered:
                self.covers[name] = covered

    def _lookup(self, text):
        for form in [text, *plural_forms(text)]:
            names = self.aliases.get(form)
            if names:
                return names[0] if len(names) == 1 else None  # "salt and pepper" can't be one node
        return None

    @staticmethod
    def _check_no_loops(children):
        done = set()

        def visit(node, path):
            if node in path:
                raise ValueError("loop in the hierarchy: " + " -> ".join([*path, node]))
            if node not in done:
                for child in sorted(children.get(node, ())):
                    visit(child, [*path, node])
                done.add(node)

        for node in sorted(children):
            visit(node, [])

    def _covered_by(self, name):
        """{ingredient: how distant a match it is}, where 1 means another name for the same thing."""
        start = self._group.get(name, name)
        distance = {start: 1}
        # All the way down or all the way up, never a turn. A turn would reach siblings,
        # and then chicken thighs would count as chicken breasts.
        for edges in (self._down, self._up):
            seen, frontier, step = {start}, {start}, 1
            while frontier:
                step += 1
                frontier = {b for a in frontier for b in edges.get(a, ())} - seen
                seen |= frontier
                for node in frontier:
                    distance[node] = min(step, distance.get(node, step))

        return {
            member: d
            for node, d in distance.items()
            for member in self._members.get(node, {node})
            if member != name
        }


def load_hierarchy(con, path=RULES_PATH):
    return Hierarchy(Normalizer.from_db(con).aliases, load_rules(path))


def main(args):
    with closing(sqlite3.connect(DB_PATH.resolve().as_uri() + "?mode=ro", uri=True)) as con:
        hierarchy = load_hierarchy(con)
        normalizer = Normalizer.from_db(con)

    if not args:
        links = sum(len(covered) for covered in hierarchy.covers.values())
        print(f"{len(hierarchy.covers):,} ingredients have links, {links:,} links in total")
        for food, pattern in hierarchy.unmatched:
            print(f"  matches nothing: {food}: {pattern}")
        return

    for name in normalizer.normalize(" ".join(args)) or sys.exit("not an ingredient in the data"):
        covered = hierarchy.covers.get(name, {})
        covered_by = [a for a, targets in hierarchy.covers.items() if name in targets]
        print(f"having {name!r} covers: {', '.join(sorted(covered)) or '-'}")
        print(f"{name!r} is covered by: {', '.join(sorted(covered_by)) or '-'}")


if __name__ == "__main__":
    main(sys.argv[1:])
