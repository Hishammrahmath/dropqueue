// Typed wrappers around the DropQueue HTTP API.

export type Config = { apiUrl: string; dropIds: string[] };
export type Drop = {
  dropId: string; name: string; priceCents: number; stock: number; initialStock: number;
  color?: string; description?: string; image?: string;
};
export type OrderStatus = "PENDING" | "RESERVED" | "CONFIRMED" | "SOLD_OUT" | "PAYMENT_FAILED" | "FAILED";
export type Order = {
  orderId: string; dropId: string; buyer: string; size: string; status: OrderStatus;
  createdAt: string; updatedAt?: string;
};

export const FINAL: OrderStatus[] = ["CONFIRMED", "SOLD_OUT", "PAYMENT_FAILED", "FAILED"];
export const SIZES = ["XS", "S", "M", "L", "XL", "XXL"];
const DEFAULT_DROPS = ["ummati-knit-sweater", "patchwork-zip-hoodie"];

// The API URL isn't baked into the build: CDK writes config.json next to index.html at deploy time.
// In local dev (`npm run dev`), set VITE_API_URL in web/.env.local to your deployed ApiUrl instead.
export async function loadConfig(): Promise<Config> {
  if (import.meta.env.DEV) return { apiUrl: import.meta.env.VITE_API_URL, dropIds: DEFAULT_DROPS };
  const res = await fetch("/config.json", { cache: "no-store" });
  return res.json();
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? body.message ?? `HTTP ${res.status}`);
  return body as T;
}

export const getDrop = (c: Config, dropId: string) => call<Drop>(`${c.apiUrl}/drops/${dropId}`);
export const getOrder = (c: Config, id: string) => call<Order>(`${c.apiUrl}/orders/${id}`);
export const placeOrder = (c: Config, dropId: string, buyer: string, size: string) =>
  call<{ orderId: string }>(`${c.apiUrl}/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dropId, buyer, size }),
  });
