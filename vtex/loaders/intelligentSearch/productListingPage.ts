import type { ProductListingPage } from "../../../commerce/types.ts";
import { parseRange } from "../../../commerce/utils/filters.ts";
import { STALE } from "../../../utils/fetch.ts";
import sendEvent from "../../actions/analytics/sendEvent.ts";
import { AppContext } from "../../mod.ts";
import {
  isFilterParam,
  toPath,
  withDefaultFacets,
  withDefaultParams,
} from "../../utils/intelligentSearch.ts";
import {
  getValidTypesFromPageTypes,
  pageTypesToBreadcrumbList,
  pageTypesToSeo,
} from "../../utils/legacy.ts";
import {
  getSegmentCacheKeyWithoutUTM,
  getSegmentFromBag,
  keyUrlOf,
  withSegmentCookie,
} from "../../utils/segment.ts";
import { pageTypesFromUrl } from "../../utils/intelligentSearch.ts";
import { withIsSimilarTo } from "../../utils/similars.ts";
import { slugify } from "../../utils/slugify.ts";
import {
  filtersFromURL,
  mergeFacets,
  parsePageType,
  toFilter,
  toProduct,
} from "../../utils/transform.ts";
import type {
  AdvancedLoaderConfig,
  Facet,
  Fuzzy,
  PageType,
  RangeFacet,
  SelectedFacet,
  SimulationBehavior,
  Sort,
} from "../../utils/types.ts";
import { getFirstItemAvailable } from "../legacy/productListingPage.ts";
import PLPDefaultPath from "../paths/PLPDefaultPath.ts";
import { redirect } from "@deco/deco";
import type { LoaderModule } from "@deco/deco/blocks";
import { logger } from "@deco/deco/o11y";
/** this type is more friendly user to fuzzy type that is 0, 1 or auto. */
export type LabelledFuzzy = "automatic" | "disabled" | "enabled";
/**
 * VTEX Intelligent Search doesn't support pagination above 50 pages.
 *
 * We're now showing results for the last page so the page doesn't crash
 */
const VTEX_MAX_PAGES = 50;
const sortOptions = [
  { value: "", label: "relevance:desc" },
  { value: "price:desc", label: "price:desc" },
  { value: "price:asc", label: "price:asc" },
  { value: "orders:desc", label: "orders:desc" },
  { value: "name:desc", label: "name:desc" },
  { value: "name:asc", label: "name:asc" },
  { value: "release:desc", label: "release:desc" },
  { value: "discount:desc", label: "discount:desc" },
];
const LEGACY_TO_IS: Record<string, Sort> = {
  OrderByPriceDESC: "price:desc",
  OrderByPriceASC: "price:asc",
  OrderByTopSaleDESC: "orders:desc",
  OrderByNameDESC: "name:desc",
  OrderByReleaseDateDESC: "release:desc",
  OrderByBestDiscountDESC: "discount:desc",
};
export const mapLabelledFuzzyToFuzzy = (
  labelledFuzzy?: LabelledFuzzy,
): Fuzzy | undefined => {
  switch (labelledFuzzy) {
    case "automatic":
      return "auto";
    case "disabled":
      return "0";
    case "enabled":
      return "1";
    default:
      return;
  }
};
/**
 * URL params that still say something the props block above did not already say.
 *
 * `page` is deliberately absent: `pageOf` already resolved it into the key, and
 * echoing the raw value on top splits one page in two — the storefront renders
 * page 1 with no `?page` while its own client-side pagination asks for the same
 * page as `?page=1`.
 */
const ALLOWED_PARAMS = new Set([
  "ps",
  "sort",
  "o",
  "q",
  "fuzzy",
  "map",
]);
export interface Props {
  /**
   * @description overides the query term
   */
  query?: string;
  /**
   * @title Items per page
   * @description number of products per page to display
   */
  count: number;
  /**
   * @title Sorting
   */
  sort?: Sort;
  /**
   * @title Fuzzy
   */
  fuzzy?: LabelledFuzzy;
  /**
   * @title Selected Facets
   * @description Override selected facets from url
   */
  selectedFacets?: SelectedFacet[];
  /**
   * @title Use collection name
   * @description Overwrite the page title with the collection name
   */
  useCollectionName?: boolean;
  /**
   * @title Hide Unavailable Items
   * @description Do not return out of stock items
   */
  hideUnavailableItems?: boolean;
  /**
   * @title Starting page query parameter offset.
   * @description Set the starting page offset. Default to 1.
   */
  pageOffset?: number;
  /**
   * @title Page query parameter
   */
  page?: number;
  /**
   * @description Include similar products
   * @deprecated Use product extensions instead
   */
  similars?: boolean;
  /**
   * @hide true
   * @description The URL of the page, used to override URL from request
   */
  pageHref?: string;

  /**
   * @title Include price in facets
   */
  priceFacets?: boolean;
  /**
   * @title Advanced Configuration
   * @description Further change loader behaviour
   */
  advancedConfigs?: AdvancedLoaderConfig;
  /**
   * @title Simulation Behavior
   * @description Defines the simulation behavior.
   */
  simulationBehavior?: SimulationBehavior;
}
/**
 * The page the fetch will actually ask for. Shared with `cacheKey`: the URL is
 * 1-based (and configurable through `pageOffset`) while the API is 0-based, so a
 * key that took the raw `?page` would hand page 0 the entry of page 1 whenever
 * the two happen to normalise onto the same number.
 */
const pageOf = (props: Props, url: URL) => {
  const offset = props.pageOffset ?? 1;
  const fromUrl = url.searchParams.get("page");

  return props.page ??
    Math.min(fromUrl ? Number(fromUrl) - offset : 0, VTEX_MAX_PAGES - offset);
};

/**
 * The full-text term the request asks for, before any path-derived fallback:
 * the `query` prop — set by a listing block in the CMS or by an invoker such as
 * the storefront's instant search or the app — else the URL's `q`.
 */
const fullTextQueryOf = (props: Props, url: URL) =>
  props.query ?? url.searchParams.get("q") ?? "";

// `String`: an invoke's JSON body can carry a `query` that is not a
// string (`"query": 123`), which the type does not stop at runtime.
const isCachedSearchTerm = (term: string, ctx: AppContext) =>
  (ctx.cachedSearchTerms ?? []).includes(String(term).toLowerCase());

const searchArgsOf = (props: Props, url: URL, ctx: AppContext) => {
  const hideUnavailableItems = props.hideUnavailableItems ??
    ctx.advancedConfigs?.hideUnavailableItems;
  const simulationBehavior =
    url.searchParams.get("simulationBehavior") as SimulationBehavior ||
    props.simulationBehavior || "default";
  const countFromSearchParams = url.searchParams.get("PS");
  const count = Number(countFromSearchParams ?? props.count ?? 12);
  const query = fullTextQueryOf(props, url);
  const page = pageOf(props, url);
  const sort = (url.searchParams.get("sort")) ??
    LEGACY_TO_IS[url.searchParams.get("O") ?? ""] ??
    props.sort ??
    sortOptions[0].value;

  const isSortValid = sortOptions.some((option) => option.value === sort);
  const selectedFacets = mergeFacets(
    props.selectedFacets ?? [],
    filtersFromURL(url),
  );
  const fuzzy = mapLabelledFuzzyToFuzzy(props.fuzzy) ??
    (url.searchParams.get("fuzzy") as Fuzzy);
  return {
    query,
    fuzzy,
    page,
    sort: isSortValid ? (sort as Sort) : sortOptions[0].value as Sort,
    count,
    hideUnavailableItems,
    selectedFacets,
    simulationBehavior,
  };
};
const PAGE_TYPE_TO_MAP_PARAM = {
  Brand: "brand",
  Collection: "productClusterIds",
  Cluster: "productClusterIds",
  Search: null,
  Product: null,
  NotFound: null,
  FullText: null,
};
const pageTypeToMapParam = (type: PageType["pageType"], index: number) => {
  if (type === "Category" || type === "Department" || type === "SubCategory") {
    return `category-${index + 1}`;
  }
  return PAGE_TYPE_TO_MAP_PARAM[type];
};
const queryFromPathname = (
  isInSeachFormat: boolean,
  pageTypes: PageType[],
  path: string,
) => {
  const pathList = path.split("/").slice(1);
  const isPage = Boolean(pageTypes.length);
  const isValidPathSearch = pathList.length == 1;
  if (!isPage && !isInSeachFormat && isValidPathSearch) {
    // decode uri parse uri enconde symbols like '%20' to ' '
    return decodeURI(pathList[0]);
  }
};
const filtersFromPathname = (pages: PageType[]) =>
  pages
    .map((page, index) => {
      const key = pageTypeToMapParam(page.pageType, index);
      if (!key || !page.name) {
        return;
      }
      return (key &&
        page.name && {
        key,
        value: slugify(page.name),
      });
    })
    .filter((facet): facet is {
      key: string;
      value: string;
    } => Boolean(facet));
// Search API does not return the selected price filter, so there is no way for the
// user to remove this price filter after it is set. This function selects the facet
// so users can clear the price filters
const selectPriceFacet = (facets: Facet[], selectedFacets: SelectedFacet[]) => {
  const price = facets.find((f): f is RangeFacet => f.key === "price");
  const ranges = selectedFacets
    .filter((k) => k.key === "price")
    .map((s) => parseRange(s.value))
    .filter(Boolean);
  if (price) {
    for (const range of ranges) {
      if (!range) {
        continue;
      }
      for (const val of price.values) {
        if (val.range.from === range.from && val.range.to === range.to) {
          val.selected = true;
        }
      }
    }
  }
  return facets;
};
/**
 * @title Product Listing Page - Intelligent Search
 * @description List a product listing page, with products, filters, sort and SEO data, commonly used for category, search, brand and collection pages.
 */
const loader = async (
  props: Props,
  req: Request,
  ctx: AppContext,
): Promise<ProductListingPage | null> => {
  const { vcsDeprecated } = ctx;
  const { url: baseUrl } = req;
  const url = keyUrlOf(props.pageHref, req);
  const segment = getSegmentFromBag(ctx);
  const currentPageoffset = props.pageOffset ?? 1;
  const { selectedFacets: baseSelectedFacets, page, ...args } = searchArgsOf(
    props,
    url,
    ctx,
  );
  let pathToUse = url.href.replace(url.origin, "");

  if (pathToUse === "/" || pathToUse === "/*") {
    const result = await PLPDefaultPath({ level: 1 }, req, ctx);
    pathToUse = result?.possiblePaths[0] ?? pathToUse;
  }

  const allPageTypes = await pageTypesFromUrl(pathToUse, ctx);
  const pageTypes = getValidTypesFromPageTypes(allPageTypes);

  const selectedFacets = baseSelectedFacets.length === 0
    ? filtersFromPathname(pageTypes)
    : baseSelectedFacets;
  const selected = withDefaultFacets(selectedFacets, ctx);
  const fselected = props.priceFacets
    ? selected
    : selected.filter((f) => f.key !== "price");
  const isInSeachFormat = Boolean(selected.length) || Boolean(args.query);
  const pathQuery = queryFromPathname(isInSeachFormat, pageTypes, url.pathname);
  const searchArgs = { ...args, query: args.query || pathQuery };
  if (!isInSeachFormat && !pathQuery) {
    return null;
  }
  const locale = segment?.payload?.cultureInfo ??
    ctx.defaultSegment?.cultureInfo ?? "pt-BR";

  const params = withDefaultParams({ ...searchArgs, page, locale });
  // search products on VTEX. Feel free to change any of these parameters
  const [productsResult, facetsResult] = await Promise.all([
    vcsDeprecated
      ["GET /api/io/_v/api/intelligent-search/product_search/*facets"]({
        ...params,
        facets: toPath(selected),
      }, {
        ...STALE,
        headers: segment ? withSegmentCookie(segment) : undefined,
      }).then((res) => res.json()),
    vcsDeprecated["GET /api/io/_v/api/intelligent-search/facets/*facets"]({
      ...params,
      facets: toPath(fselected),
    }, { ...STALE, headers: segment ? withSegmentCookie(segment) : undefined })
      .then((res) => res.json()),
  ]);

  const currentPageTypes = !props.useCollectionName
    ? pageTypes
    : pageTypes.map((pageType) => {
      if (pageType.id !== pageTypes.at(-1)?.id) return pageType;

      const name = productsResult?.products?.[0]?.productClusters?.find(
        (collection) => collection.id === pageType.name,
      )?.name ?? pageType.name;

      return {
        ...pageType,
        name,
      };
    });

  // It is a feature from Intelligent Search on VTEX panel
  // redirect to a specific page based on configured rules
  if (productsResult.redirect) {
    redirect(
      new URL(productsResult.redirect, url.origin)
        .href,
    );
  }
  /** Intelligent search API analytics. Fire and forget 🔫 */
  const fullTextTerm = params["query"];
  if (fullTextTerm) {
    sendEvent({ type: "session.ping", url: url.href }, req, ctx)
      .then(() =>
        sendEvent(
          {
            type: "search.query",
            text: fullTextTerm,
            misspelled: productsResult.correction?.misspelled ?? false,
            match: productsResult.recordsFiltered,
            operator: productsResult.operator,
            locale: segment?.payload?.cultureInfo ?? "pt-BR",
            url: url.href,
          },
          req,
          ctx,
        )
      )
      .catch(console.error);
  }
  const { products: vtexProducts, pagination, recordsFiltered, searchId } =
    productsResult;
  const facets = selectPriceFacet(facetsResult.facets, selectedFacets);
  // Transform VTEX product format into schema.org's compatible format
  // If a property is missing from the final `products` array you can add
  // it in here
  const products = await Promise.all(
    vtexProducts
      .map((p) =>
        toProduct(p, p.items.find(getFirstItemAvailable) || p.items[0], 0, {
          baseUrl: baseUrl,
          priceCurrency: segment?.payload?.currencyCode ?? "BRL",
          includeOriginalAttributes: props.advancedConfigs
            ?.includeOriginalAttributes,
        })
      )
      .map((product) =>
        props.similars ? withIsSimilarTo(req, ctx, product) : product
      ),
  );
  const paramsToPersist = new URLSearchParams();
  searchArgs.query && paramsToPersist.set("q", searchArgs.query);
  searchArgs.sort && paramsToPersist.set("sort", searchArgs.sort);
  const filters = facets
    .filter((f) => !f.hidden)
    .map(toFilter(selectedFacets, paramsToPersist));
  const itemListElement = pageTypesToBreadcrumbList(pageTypes, baseUrl);
  const hasNextPage = Boolean(pagination.next.proxyUrl);
  const hasPreviousPage = page > 0;
  const nextPage = new URLSearchParams(url.searchParams);
  const previousPage = new URLSearchParams(url.searchParams);
  if (hasNextPage) {
    nextPage.set("page", (page + currentPageoffset + 1).toString());
  }
  if (hasPreviousPage) {
    previousPage.set("page", (page + currentPageoffset - 1).toString());
  }
  const currentPage = page + currentPageoffset;
  return {
    "@type": "ProductListingPage",
    breadcrumb: {
      "@type": "BreadcrumbList",
      itemListElement,
      numberOfItems: itemListElement.length,
    },
    filters,
    products,
    pageInfo: {
      nextPage: hasNextPage ? `?${nextPage}` : undefined,
      previousPage: hasPreviousPage ? `?${previousPage}` : undefined,
      currentPage,
      records: recordsFiltered,
      recordPerPage: pagination.perPage,
      pageTypes: allPageTypes.map(parsePageType),
      searchId: searchId || undefined,
    },
    sortOptions,
    seo: pageTypesToSeo(
      currentPageTypes,
      baseUrl,
      hasPreviousPage ? currentPage : undefined,
    ),
  };
};
export const cache = "stale-while-revalidate";
export const cacheKey = (props: Props, req: Request, ctx: AppContext) => {
  const url = keyUrlOf(props.pageHref, req);
  const searchTerm = url.searchParams.get("q");
  if (searchTerm && !isCachedSearchTerm(searchTerm, ctx)) {
    return null;
  }

  // By default, don't cache PLPs with `filter.*` params: bots crawling
  // arbitrary filter combinations would explode the number of distinct cache
  // keys. Opt in via advancedConfigs.cacheFilteredPLP when the filter surface
  // is bounded — filter.* params are already whitelisted into the key below.
  if (
    !ctx.advancedConfigs?.cacheFilteredPLP && url.search.includes("filter.")
  ) {
    return null;
  }

  const segment = ctx.advancedConfigs?.removeUTMFromCacheKey
    ? getSegmentCacheKeyWithoutUTM(ctx)
    : getSegmentFromBag(ctx)?.token;

  const params = new URLSearchParams([
    ["query", props.query ?? ""],
    ["count", (props.count || url.searchParams.get("count") || 12).toString()],
    ["page", pageOf(props, url).toString()],
    ["sort", props.sort ?? url.searchParams.get("sort") ?? ""],
    ["fuzzy", props.fuzzy ?? url.searchParams.get("fuzzy") ?? ""],
    [
      "hideUnavailableItems",
      (props.hideUnavailableItems ?? ctx.advancedConfigs?.hideUnavailableItems)
        ?.toString() ??
        "",
    ],
    ["pageOffset", (props.pageOffset ?? 1).toString()],
    [
      "selectedFacets",
      (props.selectedFacets ?? []).reduce(
        (prev, curr) => [...prev, `${curr.key}:${curr.value}`],
        [] as string[],
      ).join("\\"),
    ],
    ["segment", segment ?? ""],
    [
      "simulationBehavior",
      url.searchParams.get("simulationBehavior") || props.simulationBehavior ||
      "default",
    ],
    // Both change the payload — priceFacets adds the price facets (see the
    // fselected branch), similars attaches isSimilarTo to every product — and
    // neither is reachable from the URL. Since the loader cache is now keyed by
    // the module, two callers of this same loader are separated by nothing but
    // this key, so every prop that changes the result has to be in it.
    ["priceFacets", (props.priceFacets ?? false).toString()],
    ["similars", (props.similars ?? false).toString()],
    // Renames the last pageType from the product's collection, so it changes the
    // breadcrumb this payload carries. One PLP block in this storefront turns it
    // on and the others leave it off.
    ["useCollectionName", (props.useCollectionName ?? false).toString()],
  ]);
  url.searchParams.forEach((value, key) => {
    if (!ALLOWED_PARAMS.has(key.toLowerCase()) && !isFilterParam(key)) {
      return;
    }
    // Case is preserved on purpose, even though the test above is
    // case-insensitive. The loader reads `PS` and `O` uppercase and `q`
    // lowercase, all case-sensitive, and none of the three is echoed by the
    // props block above — so folding `?PS=24` onto `?ps=24` would hand one page
    // size the other's entry. `?PAGE=1` keeping its own entry is a wasted hit;
    // folding these would be wrong data.
    params.append(key, value);
  });
  params.sort();

  // Props echoed above repeat through the URL — `?page=1` yields `page=1&page=1`
  // where its absence yields `page=1` — which is two keys for one state. Only
  // identical adjacent pairs collapse, so a genuine repeat with different values
  // (filter.colors=azul&filter.colors=verde) survives: a dedup, not a `set`.
  const pairs = params.toString().split("&");
  url.search = pairs.filter((pair, i) => pair !== pairs[i - 1]).join("&");

  return url.href;
};
/**
 * Keeps a full-text search that found no products out of the loader cache.
 * Intelligent Search sometimes answers a popular term empty for a moment;
 * cached, that one answer became "not found" for every shopper on the pod
 * asking for the term. Uncached, only the requests that shared that call see
 * it, and when it comes from the background revalidation the previous listing
 * keeps being served while the cache engine retains it.
 *
 * Scope: the result has no products and the request has a full-text term,
 * from `fullTextQueryOf` — the `query` prop, else the URL's `q` (from
 * `pageHref` or the request). That includes listing blocks that pin a `query`
 * in the CMS to build a page (a "Linho" or "Jeans" landing page): nothing
 * tells a block's `query` apart from an invoker's search, so an empty one is
 * not stored either and each request asks Intelligent Search again. Stored as
 * before: a listing without a term (an empty category or collection resolved
 * from the path or from `selectedFacets`), and a term read from the path
 * (`/camisa`), which only the loader's page-type lookup can tell apart.
 *
 * The runtime asks only when it would store the result, so a term outside
 * `cachedSearchTerms` in the URL's `q` (`cacheKey` returns null) never gets
 * here. Each veto of a `cachedSearchTerms` term on its first page without
 * selected facets logs a warning: such a term is expected to have products.
 * Other vetoes are not logged — a page past the end, a facet combination
 * with no match, a typo typed into instant search are empty for real.
 */
export const shouldCache: NonNullable<
  LoaderModule<Props, AppContext, ProductListingPage | null>["shouldCache"]
> = (result, props, req, ctx) => {
  if (!result || result.products.length > 0) return true;

  const url = keyUrlOf(props.pageHref, req);
  const term = fullTextQueryOf(props, url);
  if (!term) return true;

  const isUnfilteredFirstPage = pageOf(props, url) === 0 &&
    mergeFacets(props.selectedFacets ?? [], filtersFromURL(url)).length === 0;
  if (isCachedSearchTerm(term, ctx) && isUnfilteredFirstPage) {
    logger.warn("Intelligent Search answered a cached search term empty", {
      term,
      recordsFiltered: result.pageInfo.records,
    });
  }
  return false;
};
export default loader;
