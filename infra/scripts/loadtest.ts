/**
 * Load test: fire many orders at the drop at the same moment, wait for every one to finish,
 * then check the one rule that matters: confirmed orders + remaining stock == starting stock.
 *
 *   npx tsx scripts/loadtest.ts <ApiUrl> [orders=500] [concurrency=100] [dropId=ummati-knit-sweater]
 */
const [apiUrl, totalArg = "500", concArg = "100", DROP = "ummati-knit-sweater"] = process.argv.slice(2);
if (!apiUrl) { console.error("usage: tsx scripts/loadtest.ts <ApiUrl> [orders] [concurrency] [dropId]"); process.exit(1); }
const TOTAL = Number(totalArg), CONC = Number(concArg);
const SIZES = ["S", "M", "L", "XL"];
const FINAL = new Set(["CONFIRMED", "SOLD_OUT", "PAYMENT_FAILED", "FAILED"]);
const POLL_LIMIT_MS = 5 * 60 * 1000; // report stuck orders instead of waiting forever
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let retries = 0;

// Like a real browser, retry when the API is busy (429 throttled, 503 Lambda at capacity), with backoff + jitter.
// Both mean the request never reached our code, so retrying cannot create a duplicate order.
async function send(path: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(apiUrl + path, init);
    if ((res.status !== 429 && res.status !== 503) || attempt >= 10) return res;
    retries++;
    await sleep(Math.min(3000, 100 * 2 ** attempt) * (0.5 + Math.random()));
  }
}
const get = async (path: string): Promise<any> => {
  const res = await send(path);
  if (!res.ok) throw new Error(`GET ${path} failed: HTTP ${res.status}`);
  return res.json();
};

async function main() {
  const before = await get(`/drops/${DROP}`);
  console.log(`${before.name}. Start: ${before.stock}/${before.initialStock} in stock. Sending ${TOTAL} orders, ${CONC} at a time…`);

  const ids: string[] = [];
  let soldOutEarly = 0, otherErrors = 0, i = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (i < TOTAL) {
      const n = i++;
      const res = await send("/orders", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ dropId: DROP, buyer: `bot-${n}`, size: SIZES[n % SIZES.length] }),
      });
      if (res.status === 202) ids.push(((await res.json()) as any).orderId);
      else if (res.status === 409) soldOutEarly++;
      else otherErrors++;
    }
  }));
  console.log(`Accepted ${ids.length}, turned away as sold out ${soldOutEarly}, errors ${otherErrors} in ${Date.now() - t0} ms`);
  console.log(`(API was busy ${retries} times; those requests were retried with backoff)`);

  // Poll until every accepted order reaches a final status.
  const status = new Map<string, string>();
  const pollStart = Date.now();
  while (status.size < ids.length) {
    if (Date.now() - pollStart > POLL_LIMIT_MS) {
      const stuck = ids.filter((id) => !status.has(id));
      console.log(`\nSTUCK: ${stuck.length} orders never finished: ${stuck.slice(0, 10).join(", ")}`);
      process.exit(1);
    }
    const open = ids.filter((id) => !status.has(id));
    for (let k = 0; k < open.length; k += 50) {
      await Promise.all(open.slice(k, k + 50).map(async (id) => {
        const o = await get(`/orders/${id}`);
        if (FINAL.has(o.status)) status.set(id, o.status);
      }));
    }
    process.stdout.write(`\r${status.size}/${ids.length} orders finished`);
    if (status.size < ids.length) await sleep(2000);
  }

  const count = (s: string) => [...status.values()].filter((v) => v === s).length;
  const after = await get(`/drops/${DROP}`);
  const confirmed = count("CONFIRMED");
  console.log(`\nCONFIRMED ${confirmed} · SOLD_OUT ${count("SOLD_OUT")} · PAYMENT_FAILED ${count("PAYMENT_FAILED")} · FAILED ${count("FAILED")}`);
  console.log(`Stock left: ${after.stock}. Total time ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (typeof after.stock !== "number") throw new Error("Could not read final stock");
  const ok = confirmed + after.stock === before.stock && after.stock >= 0;
  console.log(ok ? "PASS: no overselling, every unit accounted for." : "FAIL: inventory does not add up!");
  process.exit(ok ? 0 : 1);
}
main().catch((err) => { console.error(`\nERROR: ${err.message}`); process.exit(2); });
