import { assertEquals, assertNotEquals } from "@std/assert";
import productList, {
  cacheKey,
} from "../loaders/intelligentSearch/productList.ts";
import { setSegmentBag } from "../utils/segment.ts";

// Lives here, not next to the loader: every file under loaders/ is a block.

const SEARCH =
  "GET /api/io/_v/api/intelligent-search/product_search/*facets" as const;

const facets = { facets: "category-1/moda", count: 9, sort: "orders:desc" };
const collection = { collection: "762", count: 9, sort: "orders:desc" };
const query = { query: "linho", count: 9 };
const ids = { ids: ["3", "1"] };

function setup() {
  const asked: unknown[] = [];
  const req = new Request("https://www.oficina.com/c/camisas?page=7&PS=99");
  const ctx = {
    bag: new WeakMap(),
    response: { headers: new Headers() },
    salesChannel: "1",
    vcsDeprecated: {
      [SEARCH]: ({ page }: { page: number }) => {
        asked.push(page);
        return Promise.resolve(Response.json({ products: [] }));
      },
    },
  };
  // deno-lint-ignore no-explicit-any
  setSegmentBag({}, req, ctx as any);

  return {
    asked,
    // deno-lint-ignore no-explicit-any
    load: (props: any) => productList({ props }, req, ctx as any),
    // deno-lint-ignore no-explicit-any
    key: (props: any) => cacheKey({ props }, req, ctx as any),
  };
}

Deno.test("productList asks for the page of the props, counted from 1 by IS", async () => {
  const { asked, load } = setup();

  for (const props of [facets, collection, query]) {
    await load({ ...props, page: 3 });
  }

  assertEquals(asked, [4, 4, 4]);
});

Deno.test("productList gives each page its own cache entry", () => {
  const { key } = setup();

  for (const props of [facets, collection, query]) {
    const keys = [0, 1, 2].map((page) => key({ ...props, page }));
    assertEquals(new Set(keys).size, 3);
    assertNotEquals(keys[1], key(props));
  }
});

Deno.test("productList: no page, or one that is not a page, is the first one", async () => {
  const { asked, load, key } = setup();

  for (const page of [undefined, null, 0, -1, 1.5, NaN, Infinity, "2"]) {
    await load({ ...collection, page });
    assertEquals(key({ ...collection, page }), key(collection));
  }

  assertEquals(new Set(asked), new Set([1]));
  assertEquals(new URL(key(collection)!).searchParams.has("page"), false);
});

Deno.test("productList: a list of ids does not paginate", async () => {
  const { asked, load, key } = setup();

  await load({ ...ids, page: 2 });

  assertEquals(asked, [1]);
  assertEquals(key({ ...ids, page: 2 }), key(ids));
});
