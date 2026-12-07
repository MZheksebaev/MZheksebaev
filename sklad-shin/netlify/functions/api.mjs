import { getStore } from "@netlify/blobs";

const KINDS = ["products", "docs"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const json = (b, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const store = (name) => getStore({ name, consistency: "strong" });

export default async (req) => {
  const pin = Netlify.env.get("SKLAD_PIN");
  if (!pin) return json({ error: "Пароль склада не настроен (SKLAD_PIN)" }, 503);
  if ((req.headers.get("x-pin") || "").trim().toLowerCase() !== pin.trim().toLowerCase()) return json({ error: "Неверный пароль" }, 401);

  const parts = new URL(req.url).pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);

  if (req.method === "GET" && parts[0] === "data" && parts.length === 1) {
    const out = {};
    for (const k of KINDS) {
      const st = store(k);
      const { blobs } = await st.list();
      const rows = await Promise.all(blobs.map(async (b) => {
        const v = await st.get(b.key, { type: "json" });
        return v && typeof v === "object" ? { ...v, id: b.key } : null;
      }));
      out[k] = rows.filter(Boolean);
    }
    return json(out);
  }

  if (req.method === "POST" && parts[0] === "bulk" && parts.length === 1) {
    const text = await req.text();
    if (text.length > 4000000) return json({ error: "Слишком большой файл" }, 413);
    let b;
    try { b = JSON.parse(text); } catch { return json({ error: "Неверные данные" }, 400); }
    const jobs = [];
    for (const k of KINDS) {
      const list = Array.isArray(b?.[k]) ? b[k] : [];
      for (const row of list) {
        if (!row || typeof row !== "object" || !ID.test(String(row.id || ""))) return json({ error: "Неверные данные" }, 400);
        const { id, ...v } = row;
        jobs.push([k, id, v]);
      }
    }
    if (jobs.length > 3000) return json({ error: "Слишком много строк за раз" }, 413);
    for (let i = 0; i < jobs.length; i += 20) {
      await Promise.all(jobs.slice(i, i + 20).map(([k, id, v]) => store(k).setJSON(id, v)));
    }
    return json({ ok: true, saved: jobs.length });
  }

  const [kind, id] = parts;
  if (parts.length !== 2 || !KINDS.includes(kind) || !ID.test(id)) return json({ error: "Неверный адрес" }, 400);
  const st = store(kind);

  if (req.method === "PUT") {
    const text = await req.text();
    if (text.length > 200000) return json({ error: "Слишком большой документ" }, 413);
    let v;
    try { v = JSON.parse(text); } catch { return json({ error: "Неверные данные" }, 400); }
    if (!v || typeof v !== "object" || Array.isArray(v)) return json({ error: "Неверные данные" }, 400);
    delete v.id;
    await st.setJSON(id, v);
    return json({ ok: true });
  }
  if (req.method === "DELETE") {
    await st.delete(id);
    return json({ ok: true });
  }
  return json({ error: "Метод не поддерживается" }, 405);
};

export const config = { path: "/api/*" };
