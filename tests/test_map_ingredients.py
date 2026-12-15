import numpy as np
import pandas as pd

from recipe_recommender import map_ingredients


def test_map_ingredients_accepts_dict_inputs_and_returns_named_lists():
    ingredient_map = {1: "salt", 2: "water"}
    ingredient_ids = pd.Series([[1, 2], [99]])

    result = map_ingredients(ingredient_map, ingredient_ids)

    assert isinstance(result, list)
    assert result[0] == ["salt", "water"]
    assert result[1][0] is np.nan
