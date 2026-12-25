// Asks the agent's half to do one named step, and waits until it has
// (e2e/lib/bridge.ts). STEP names it, and VALUE can carry a value read from the
// screen. The step's results become output variables.
const answer = http.post(`${MAESTRO_BRIDGE_URL}/${STEP}`, {
  headers: {
    Authorization: `Bearer ${MAESTRO_BRIDGE_TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ value: typeof VALUE === "undefined" ? "" : String(VALUE) }),
});
if (!answer.ok) {
  throw new Error(`The agent's half could not do "${STEP}" (${answer.status})`);
}
const results = json(answer.body);
for (const name of Object.keys(results)) {
  output[name] = results[name];
}
