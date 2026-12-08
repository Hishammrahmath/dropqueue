/**
 * A stand-in for a payment provider. It approves most charges and declines DECLINE_RATE of them,
 * so the "put the stock back" branch of the workflow actually gets exercised.
 * No real money or card data is involved anywhere in this project.
 */
export const handler = async (input: { orderId: string }) => {
  await new Promise((r) => setTimeout(r, 200 + Math.random() * 300)); // pretend network latency
  const declineRate = Number(process.env.DECLINE_RATE ?? "0.1");
  const approved = Math.random() >= declineRate;
  return { approved, chargeId: approved ? `ch_${input.orderId.slice(0, 8)}` : null };
};
