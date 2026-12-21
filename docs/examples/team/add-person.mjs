// SPDX-License-Identifier: MIT
// Creates a person and sets the address they sign in with. Runs inside the rhizome container:
//   docker compose exec -T rhizome node --input-type=module - "Ana" ana@example.com < add-person.mjs
const [name, email] = process.argv.slice(2);
async function admin(method, path, body) {
  const r = await fetch(`http://127.0.0.1:8787/v1/admin/users${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${text}`);
  return JSON.parse(text);
}
if (!name || !email) throw new Error("usage: add-person.mjs <name> <email>");
const { id } = await admin("POST", "", { name });
if (!/^[0-9a-z]+$/.test(id)) throw new Error("unexpected id");
await admin("PATCH", `/${id}`, { email });
console.log(`${name} can sign in as ${email}`);
