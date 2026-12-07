import { AppContext } from "../../mod.ts";
import { Userorderslist } from "../../utils/openapi/vcs.openapi.gen.ts";
import { parseCookie } from "../../utils/vtexId.ts";

export interface Props {
  clientEmail: string;
  page?: string;
  per_page?: string;
  /**
   * @description Also return the latest orders saved on the customer's profile,
   * so an order placed minutes ago is listed before the order index catches up.
   */
  includeProfileLastPurchases?: boolean;
}

/**
 * @title List Orders
 * @description List orders
 */
export default async function loader(
  props: Props,
  req: Request,
  ctx: AppContext,
): Promise<Userorderslist> {
  const { vcsDeprecated } = ctx;
  const {
    clientEmail,
    page = "0",
    per_page = "15",
    includeProfileLastPurchases,
  } = props;
  const { cookie } = parseCookie(req.headers, ctx.account);

  // includeProfileLastPurchases is missing from the generated OpenAPI types,
  // so it rides in a variable; the client appends every defined key.
  const searchParams = {
    clientEmail,
    page,
    per_page,
    includeProfileLastPurchases,
  };

  const ordersResponse = await vcsDeprecated
    ["GET /api/oms/user/orders"](
      searchParams,
      {
        headers: {
          cookie,
        },
      },
    );

  const ordersList = await ordersResponse.json();

  return ordersList;
}

export const cache = "no-store";
