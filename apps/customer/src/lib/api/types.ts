// apps/customer/src/lib/api/types.ts
// Mirrors the JSON shapes returned by /v1/public/* endpoints.

export interface ApiVariant {
  id: string;
  size_ml: number;
  sku: string;
  price_ngn: number;
  /** How many of this size the website can sell right now: online shop +
   *  factories - bottles already promised to open orders. 0 = sold out (or out
   *  of season). */
  available?: number;
}

export interface ApiPalette {
  surface: string;
  accent: string;
  text: string;
}

export interface ApiIngredientDetail {
  name: string;
  benefit: string;
}

export interface ApiProduct {
  id: string;
  name: string;
  slug: string;
  category: "regular" | "special" | "punch";
  ingredients: string[];
  image_url: string | null;
  tagline: string | null;
  story: string | null;
  pairing: string | null;
  note: string | null;
  benefits: string[];
  best_for: string[];
  ingredient_details: ApiIngredientDetail[];
  palette: ApiPalette | null;
  bottle_url: string | null;
  cluster_url: string | null;
  fruit_url: string | null;
  /** Seasonal Blends. Absent from an older API: treat as not seasonal. */
  is_seasonal?: boolean;
  /** False = out of season (only meaningful when is_seasonal). Absent: in season. */
  in_season?: boolean;
  price_ngn: number;
  /** Sum of the variants' `available`. 0 = nothing can be ordered. */
  available?: number;
  variants: ApiVariant[];
}

export interface ApiBranch {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  is_online_default?: boolean;
}

export interface ApiBlogSummary {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  cover_url: string | null;
  published_at: string | null;
  author: string | null;
  read_mins: number | null;
  category: string | null;
  cluster: string | null;
}

export interface ApiBlogPost extends ApiBlogSummary {
  body_md: string;
}

export interface ApiBundle {
  id: string;
  slug: string;
  name: string;
  price_ngn: number;
  description: string | null;
  contents_label: string | null;
  badge: string | null;
  image_url: string | null;
}


export interface ApiDeliveryOption {
  id: string;
  courier_name: string;
  fee_ngn: number;
  eta_minutes: number | null;
  on_demand: boolean;
}

export interface ApiQuote {
  provider: string;
  quote_token: string | null;
  address_valid: boolean;
  validated_address: { formatted: string; lat: number; lng: number } | null;
  options: ApiDeliveryOption[];
  notice?: string;
}

export interface ApiPlacedOrder {
  id: string;
  order_number: string;
  total_ngn: number;
  // True when the online shop was short and the bottles come from the factory
  // (no stock held now; staff move them before fulfilling). Not shown to the
  // customer: the order is sold as in stock.
  is_preorder: boolean;
  // redirect_url is null when the order was saved but OPay's payment page could
  // not be opened; the customer completes payment from the order's page.
  payment: { provider: "opay"; reference: string; redirect_url: string | null };
}


/** POST /v1/public/preorder-requests (track D). */
export interface ApiPreorderRequestPlaced {
  id: string;
  order_number: string;
  preorder_request_status: "requested";
  total_ngn: number;
}

/** A live website discount (GET /v1/public/discounts). Display only: the server prices the order. */
export interface ApiDiscountRule {
  id: string;
  name: string;
  kind: "percent" | "amount" | "free_bottle";
  min_bottles: number;
  percent_off: number | null;
  amount_off_ngn: number | null;
  free_bottles: number | null;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
}

export interface ApiOrderItem {
  name: string;
  size_ml: number | null;
  quantity: number;
  unit_price_ngn: number;
  line_total_ngn: number;
}

export interface ApiOrderTracking {
  order_number: string;
  status: string;
  payment_status: string;
  total_ngn: number;
  subtotal_ngn: number;
  /** Taken off the order by a discount rule; 0 when none applied. */
  discount_ngn?: number;
  /** The rule's name, shown next to the discount. */
  discount_label?: string | null;
  delivery_fee_ngn: number;
  channel: string;
  created_at: string;
  scheduled_delivery_at: string | null;
  delivery_state: string | null;
  is_preorder: boolean;
  /** Pre-order requests (track D): the order page shows the request's state from these. */
  is_preorder_request?: boolean;
  preorder_request_status?: "requested" | "accepted" | "declined" | null;
  /** The day the customer asked for, YYYY-MM-DD. */
  preorder_wanted_date?: string | null;
  /** An accepted request must be paid by this time. */
  preorder_pay_by?: string | null;
  preorder_decline_reason?: string | null;
  preorder_accept_note?: string | null;
  fulfilled_at: string | null;
  paid_at: string | null;
  out_for_delivery_at: string | null;
  delivered_at: string | null;
  reservation_expires_at: string | null;
  resume_payment: { provider: "opay"; reference: string } | null;
  support_whatsapp: { number: string; url: string } | null;
  items: ApiOrderItem[];
  delivery: {
    status: string;
    rider_name: string | null;
    rider_phone: string | null;
    rider_vehicle: string | null;
    tracking_url: string | null;
    eta_minutes: number | null;
    provider: string;
  } | null;
}
