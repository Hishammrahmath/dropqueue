// Small helper so every API response has the same shape and CORS header.
export const json = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  body: JSON.stringify(body),
});
