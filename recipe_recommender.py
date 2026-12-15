import numpy as np
import pandas as pd
import ast
import re
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

def recommender(df, ingredients, tags, maximize_ingredients = False):
    copy = df.copy()
    if not isinstance(ingredients, list):
        raise ValueError('ingredients must be a list')
    if not isinstance(tags, list):
        raise ValueError('tags must be a list')
    
    copy = tag_filter(copy, tags)
    copy = exact_fit(copy, ingredients)
    if copy.shape[0] == 0:
            return "No recipes found!"
    if maximize_ingredients:
        copy = copy.sort_values('n_ingredients', ascending=False)
    else:
        copy = copy.sort_values('rating', ascending=False)
    return copy
    
def exact_fit(df, ingredients):
    if not isinstance(ingredients, list):
        raise ValueError('ingredients must be a list')
    # checks whether every ingredient in a recipe is contained within the user input
    return df[df['ingredient_names'].apply(lambda x: all([i in ingredients for i in x]))]

def tag_filter(df, tags):
    if not isinstance(df, pd.DataFrame):
        raise ValueError('df must be a pd.DataFrame')
    if not isinstance(tags, list):
            raise ValueError('tags must be a list')
    # no filter
    if len(tags) == 0:
        return df

    try: 
        result = df[df['tags'].apply(lambda x: len(np.intersect1d(tags, x))) > 0]
    except KeyError:
        print(f'tags column does not exist')
    return result

def similarity(filtered_df, fitted_vectorizer, ingredients):
    if not isinstance(filtered_df, pd.DataFrame):
        raise ValueError('filtered_df must be a pd.DataFrame')
    if not isinstance(ingredients, list):
        raise ValueError('ingredients must be a list')
    if not all([isinstance(i, str) for i in ingredients]):
        raise ValueError('ingredients must only contain strings')
    tfidf = fitted_vectorizer.transform([' '.join(ingredients)])
    similarity = cosine_similarity(tfidf, filtered_df['tfidf'].tolist())
    filtered_df['similarity'] = similarity[0]
    return filtered_df

def map_ingredients(ingredient_map, ingredient_list):
    # convert mapping to dict
    if isinstance(ingredient_map, pd.Series):
        lookup = ingredient_map.to_dict()
    elif isinstance(ingredient_map, dict):
        lookup = ingredient_map
    else:
        lookup = dict(ingredient_map)
    # convert recipe list (from a series) to a list
    if isinstance(ingredient_list, pd.Series):
        values = ingredient_list.tolist()
    else:
        values = list(ingredient_list)

    def map_one(lst):
        if lst is None:
            return [np.nan]
        # if it's an iterable, return
        if isinstance(lst, (list, tuple, set, np.ndarray)):
            return [lookup.get(int(item), np.nan) for item in lst]
        # if it's a string literal, turn into a list then return 
        if isinstance(lst, str):
            try:
                parsed = ast.literal_eval(lst)
            except (ValueError, SyntaxError):
                parsed = lst
            if isinstance(parsed, (list, tuple, set, np.ndarray)):
                return [lookup.get(int(item), np.nan) for item in parsed]

        try:
            return [lookup.get(int(lst), np.nan)]
        except (TypeError, ValueError):
            return [np.nan]

    return [map_one(item) for item in values]