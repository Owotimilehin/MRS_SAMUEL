import { useQuery } from "@tanstack/react-query";
import { fetchDiscounts } from "@/lib/api/server-fns";
import type { ApiDiscountRule } from "@/lib/api/types";

const NONE: ApiDiscountRule[] = [];

/**
 * The live website discounts, fetched once and kept for five minutes. Empty
 * until loaded (and on any failure), so the cart simply shows no discount.
 */
export function useDiscountRules(initial?: ApiDiscountRule[]): ApiDiscountRule[] {
  const q = useQuery({
    queryKey: ["public-discounts"],
    queryFn: () => fetchDiscounts(),
    staleTime: 5 * 60_000,
    ...(initial ? { initialData: initial } : {}),
  });
  return q.data ?? NONE;
}
