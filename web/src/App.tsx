import { useEffect, useRef, useState } from "react";
import { Config, Drop, Order, FINAL, SIZES, loadConfig, getDrop, getOrder, placeOrder } from "./api";

const LABEL: Record<Order["status"], string> = {
  PENDING: "In the queue…",
  RESERVED: "Reserved, charging card…",
  CONFIRMED: "Confirmed! It's yours.",
  SOLD_OUT: "Sold out before your turn.",
  PAYMENT_FAILED: "Payment declined. It went back into stock.",
  FAILED: "Something went wrong. You were not charged.",
};

export default function App() {
  const [config, setConfig] = useState<Config>();
  const [drops, setDrops] = useState<Record<string, Drop>>({});
  const [buyer, setBuyer] = useState("");
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState<string>();
  const ordersRef = useRef(orders);
  ordersRef.current = orders;

  useEffect(() => { loadConfig().then(setConfig).catch(() => setError("Could not load config.json")); }, []);

  // Poll every 1.5s: refresh every product's stock, and refresh any of my orders that aren't final yet.
  useEffect(() => {
    if (!config) return;
    const tick = async () => {
      config.dropIds.forEach((id) =>
        getDrop(config, id).then((d) => setDrops((prev) => ({ ...prev, [id]: d }))).catch((e) => setError(e.message)));
      const open = ordersRef.current.filter((o) => !FINAL.includes(o.status));
      if (open.length === 0) return;
      const fresh = await Promise.all(open.map((o) => getOrder(config, o.orderId).catch(() => o)));
      setOrders((prev) => prev.map((o) => fresh.find((f) => f.orderId === o.orderId) ?? o));
    };
    tick();
    const id = setInterval(tick, 1500);
    return () => clearInterval(id);
  }, [config]);

  async function buy(dropId: string, size: string) {
    if (!config) return;
    setError(undefined);
    try {
      const name = buyer.trim() || "anonymous";
      const { orderId } = await placeOrder(config, dropId, name, size);
      setOrders((prev) => [
        { orderId, dropId, buyer: name, size, status: "PENDING", createdAt: new Date().toISOString() },
        ...prev,
      ]);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <main>
      <header className="hero">
        <img src="/images/cover.jpg" alt="DePaul UMMA x arkhived, Merch 2025-2026, limited edition collab" />
        <div>
          <span className="live">● LIVE DROP</span>
          <h1>DePaul UMMA × arkhived</h1>
          <p className="sub">Merch 2025–2026 · 1446–1447. Limited stock, first come first served.</p>
          <input className="name" placeholder="Your name (optional)" value={buyer} maxLength={40}
            onChange={(e) => setBuyer(e.target.value)} />
        </div>
      </header>

      {error && <p className="error">{error}</p>}

      <section className="products">
        {(config?.dropIds ?? []).map((id) => (
          <Product key={id} drop={drops[id]} onBuy={(size) => buy(id, size)} />
        ))}
      </section>

      {orders.length > 0 && (
        <section className="card">
          <h3>Your orders</h3>
          <ul className="orders">
            {orders.map((o) => (
              <li key={o.orderId} className={o.status.toLowerCase()}>
                <code>{o.orderId.slice(0, 8)}</code>
                <span className="what">{drops[o.dropId]?.name ?? o.dropId} · {o.size}</span>
                {LABEL[o.status]}
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer>
        <p>
          A portfolio rebuild of the DePaul UMMA × arkhived merch drop. Payments are simulated:
          no money is charged and no real orders are shipped.
        </p>
        <p>React + TypeScript · API Gateway · Lambda (TypeScript + Go) · SQS · Step Functions · DynamoDB · CDK</p>
      </footer>
    </main>
  );
}

function Product({ drop, onBuy }: { drop?: Drop; onBuy: (size: string) => void }) {
  const [size, setSize] = useState("M");
  if (!drop) return <article className="card product loading">Loading…</article>;
  const soldOut = drop.stock <= 0;
  const pct = (drop.stock / drop.initialStock) * 100;
  return (
    <article className="card product">
      {drop.image && <img src={drop.image} alt={`${drop.name} design, front and back`} />}
      <div className="row">
        <h2>{drop.name}</h2>
        <p className="price">${(drop.priceCents / 100).toFixed(0)}</p>
      </div>
      {drop.color && <p className="color">{drop.color}</p>}
      {drop.description && <p className="desc">{drop.description}</p>}
      <div className="bar"><div style={{ width: `${pct}%` }} /></div>
      <p className="stock">{soldOut ? "Sold out" : `${drop.stock} of ${drop.initialStock} left`}</p>
      <div className="sizes" role="radiogroup" aria-label="Size">
        {SIZES.map((s) => (
          <button key={s} role="radio" aria-checked={s === size}
            className={s === size ? "size on" : "size"} onClick={() => setSize(s)}>{s}</button>
        ))}
      </div>
      <button className="buy" onClick={() => onBuy(size)} disabled={soldOut}>
        {soldOut ? "Sold out" : `Buy · size ${size}`}
      </button>
    </article>
  );
}
