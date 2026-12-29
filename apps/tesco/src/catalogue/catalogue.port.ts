import type { Effect } from "effect";
import { Context } from "effect";

import type { TescoCatalogueError } from "./catalogue.errors.js";
import type {
  CatalogueProductResultsValue,
  CatalogueSuggestionsValue,
  CatalogueSuggestionsInputValue,
  CategoryProductsInputValue,
  SearchCatalogueInputValue,
} from "./catalogue.model.js";

export interface TescoCatalogueService {
  readonly search: (
    request: SearchCatalogueInputValue,
  ) => Effect.Effect<CatalogueProductResultsValue, TescoCatalogueError>;
  readonly categoryProducts: (
    request: CategoryProductsInputValue,
  ) => Effect.Effect<CatalogueProductResultsValue, TescoCatalogueError>;
  readonly suggestions: (
    request: CatalogueSuggestionsInputValue,
  ) => Effect.Effect<CatalogueSuggestionsValue, TescoCatalogueError>;
}

export const TescoCatalogue = Context.Service<TescoCatalogueService>("meal-planner/TescoCatalogue");
