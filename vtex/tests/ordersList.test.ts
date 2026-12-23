import { assertEquals } from "@std/assert";
import listOrders from "../loaders/orders/list.ts";
import { createHttpClient } from "../../utils/http.ts";
import type { VTEXCommerceStable } from "../utils/client.ts";

// Lives here, not next to the loader: every file under loaders/ is a block.

function setup() {
  const asked: URL[] = [];
  const req = new Request("https://www.oficina.com/conta/compras");
  const ctx = {
    account: "oficina",
    vcsDeprecated: createHttpClient<VTEXCommerceStable>({
      base: "https://oficina.vtexcommercestable.com.br",
      fetcher: (input) => {
        asked.push(new URL(String(input)));
        return Promise.resolve(Response.json({ list: [] }));
      },
    }),
  };
  return {
    asked,
    // deno-lint-ignore no-explicit-any
    load: (props: any) => listOrders(props, req, ctx as any),
  };
}

Deno.test("orders list asks VTEX for the profile's last purchases when told to", async () => {
  const { asked, load } = setup();

  await load({ page: "1", per_page: "50", includeProfileLastPurchases: true });

  assertEquals(asked[0].pathname, "/api/oms/user/orders");
  assertEquals(
    asked[0].searchParams.get("includeProfileLastPurchases"),
    "true",
  );
  assertEquals(asked[0].searchParams.get("page"), "1");
});

Deno.test("orders list leaves the parameter out by default", async () => {
  const { asked, load } = setup();

  await load({ page: "1", per_page: "50" });

  assertEquals(asked[0].searchParams.has("includeProfileLastPurchases"), false);
});
