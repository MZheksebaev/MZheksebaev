// IZ — сервер программы учёта шин.
// Все права проверяются здесь, а не в браузере: мастер не может обойти запреты.
import { getStore } from "@netlify/blobs";
import { createHmac, randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";

const st = (name) => getStore({ name, consistency: "strong" });
const CAT = "iz-catalog", LOG = "iz-log", USERS = "iz-users", META = "iz-meta";
const LOGIN_RE = /^[a-z0-9_.-]{2,32}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const MASTER_MAX_DISCOUNT = 5;
const ADMIN_MAX_DISCOUNT = 50;
const TOKEN_DAYS = 30;

const json = (b, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (msg, s = 400) => json({ error: msg }, s);
class HttpError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const bad = (msg, s = 400) => { throw new HttpError(msg, s); };

// Время Алматы (UTC+5)
const almaty = (d = new Date()) => new Date(d.getTime() + 5 * 3600e3);
const monthKey = (d = new Date()) => almaty(d).toISOString().slice(0, 7);
const newId = () => `${monthKey()}/${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const int = (v) => Math.round(num(v));
const money = (v) => Math.round(num(v) * 100) / 100;
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const maskPhone = (p) => { const d = String(p || ""); return d.length > 4 ? d.slice(0, -4).replace(/\d/g, "•") + d.slice(-4) : d; };
const sha = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 16);

// ---------- секрет для подписи входа ----------
let secretCache = null;
async function secret() {
  if (secretCache) return secretCache;
  const m = st(META);
  let s = await m.get("secret", { type: "text" });
  if (!s) {
    await m.set("secret", randomBytes(32).toString("hex"), { onlyIfNew: true });
    s = await m.get("secret", { type: "text" });
  }
  return (secretCache = s);
}
const sign = async (payload) => createHmac("sha256", await secret()).update(payload).digest("base64url");

async function makeToken(login, ver) {
  const exp = Date.now() + TOKEN_DAYS * 864e5;
  const payload = Buffer.from(JSON.stringify({ l: login, v: ver, e: exp })).toString("base64url");
  return `${payload}.${await sign(payload)}`;
}

const hashPass = (pw, salt) => scryptSync(String(pw), salt, 32).toString("hex");
const samePass = (pw, salt, hash) => {
  const a = Buffer.from(hashPass(pw, salt), "hex"), b = Buffer.from(String(hash), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};

// Главный вход: логин admin. Пока главный пароль не сменили в программе, работает старый пароль склада (SKLAD_PIN).
// После смены в программе старый пароль перестаёт работать.
async function rootUser() {
  const pin = Netlify.env.get("SKLAD_PIN");
  if (!pin) return null;
  const own = await st(META).get("rootpass", { type: "json" });
  if (own?.hash) return { login: "admin", name: "Главный вход", role: "admin", active: true, ver: "p" + own.hash.slice(0, 16), root: true, salt: own.salt, hash: own.hash };
  return { login: "admin", name: "Главный вход", role: "admin", active: true, ver: sha(pin), root: true, pin: pin.trim() };
}

async function loadUser(login) {
  if (login === "admin") return await rootUser();
  if (!LOGIN_RE.test(login)) return null;
  return await st(USERS).get(login, { type: "json" });
}

async function auth(req) {
  const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [payload, sig] = t.split(".");
  if (!payload || !sig) bad("Нужно войти", 401);
  const good = await sign(payload);
  if (good.length !== sig.length || !timingSafeEqual(Buffer.from(good), Buffer.from(sig))) bad("Нужно войти", 401);
  let p; try { p = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { bad("Нужно войти", 401); }
  if (!p || p.e < Date.now()) bad("Вход устарел, войдите заново", 401);
  const u = await loadUser(p.l);
  if (!u || !u.active || u.ver !== p.v) bad("Доступ закрыт, войдите заново", 401);
  return u;
}
const pub = (u) => ({ login: u.login, name: u.name, role: u.role, active: u.active, root: !!u.root });
const needAdmin = (u) => { if (u.role !== "admin") bad("Это может только управляющий", 403); };

// ---------- склад: один документ, запись только если никто не успел изменить ----------
async function readCatalog() {
  const r = await st(CAT).getWithMetadata("catalog", { type: "json" });
  return { data: r?.data || { items: {}, settings: defaultSettings() }, etag: r?.etag };
}
async function updateCatalog(fn) {
  for (let i = 0; i < 8; i++) {
    const { data, etag } = await readCatalog();
    const result = await fn(data);
    const body = JSON.stringify(data);
    const w = etag
      ? await st(CAT).set("catalog", body, { onlyIfMatch: etag })
      : await st(CAT).set("catalog", body, { onlyIfNew: true });
    if (w.modified) return result;
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 120));
  }
  bad("Склад занят, попробуйте ещё раз", 409);
}
// Журнал за месяц — тоже один документ
async function updateLog(month, fn) {
  const s = st(LOG);
  for (let i = 0; i < 8; i++) {
    const r = await s.getWithMetadata(month, { type: "json" });
    const list = r?.data || [];
    const result = await fn(list);
    const body = JSON.stringify(list);
    const w = r?.etag ? await s.set(month, body, { onlyIfMatch: r.etag }) : await s.set(month, body, { onlyIfNew: true });
    if (w.modified) return result;
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 120));
  }
  bad("Журнал занят, попробуйте ещё раз", 409);
}
const addLog = (op) => updateLog(op.id.slice(0, 7), (list) => { list.push(op); });
const who = (u) => ({ by: u.login, byName: u.name, t: new Date().toISOString() });

function defaultSettings() {
  return {
    lowStock: 4,
    services: [
      { name: "Шиномонтаж R13–R15, 4 колеса", price: 8000 },
      { name: "Шиномонтаж R16–R17, 4 колеса", price: 10000 },
      { name: "Шиномонтаж R18–R19, 4 колеса", price: 12000 },
      { name: "Шиномонтаж R20+, 4 колеса", price: 15000 },
      { name: "Балансировка, 1 колесо", price: 1500 },
      { name: "Ремонт прокола", price: 2500 },
      { name: "Хранение шин, сезон", price: 10000 },
    ],
  };
}

async function readBody(req, max = 3_000_000) {
  const t = await req.text();
  if (t.length > max) bad("Слишком много данных", 413);
  try { return JSON.parse(t || "{}"); } catch { bad("Неверные данные"); }
}

// ---------- действия ----------
const routes = {
  "POST login": async (req) => {
    const b = await readBody(req, 2000);
    const login = str(b.login, 40).toLowerCase(), pw = String(b.password ?? "").trim();
    const u = await loadUser(login);
    const ok = u && u.active && (u.pin ? pw.toLowerCase() === u.pin.toLowerCase() : samePass(pw, u.salt, u.hash));
    if (!ok) { await new Promise((r) => setTimeout(r, 600)); bad("Неверный логин или пароль", 401); }
    return { token: await makeToken(u.login, u.ver), user: pub(u) };
  },

  "GET me": async (req, u) => ({ user: pub(u) }),

  "GET catalog": async () => {
    const { data } = await readCatalog();
    return { items: data.items, settings: data.settings || defaultSettings(), importedAt: data.importedAt || null };
  },

  "GET log": async (req, u) => {
    const month = new URL(req.url).searchParams.get("month") || monthKey();
    if (!MONTH_RE.test(month)) bad("Неверный месяц");
    let list = (await st(LOG).get(month, { type: "json" })) || [];
    // Мастер видит только продажи; телефоны клиентов в чужих продажах скрыты
    if (u.role !== "admin") list = list.filter((o) => o.type === "sale").map((o) => o.by === u.login ? o : { ...o, phone: maskPhone(o.phone) });
    return { month, ops: list };
  },

  // Продажа: цены берёт сервер со склада, скидка ограничена ролью
  "POST sale": async (req, u) => {
    const b = await readBody(req, 100000);
    const lines = Array.isArray(b.items) ? b.items.slice(0, 50) : [];
    const svcIn = Array.isArray(b.services) ? b.services.slice(0, 20) : [];
    if (!lines.length && !svcIn.length) bad("Чек пустой");
    const maxDisc = u.role === "admin" ? ADMIN_MAX_DISCOUNT : MASTER_MAX_DISCOUNT;
    const disc = num(b.discountPct);
    if (disc < 0 || disc > maxDisc) bad(`Скидка не больше ${maxDisc}%`);
    const id = newId();
    const op = await updateCatalog((cat) => {
      const items = lines.map((l) => {
        const p = cat.items[str(l.a, 80)];
        const qty = int(l.qty);
        if (!p) bad("Шина не найдена на складе");
        if (qty < 1 || qty > 1000) bad("Неверное количество");
        if (p.qty < qty) bad(`Не хватает: ${p.name}. На складе ${p.qty} шт`);
        let price = p.retail;
        if (u.role === "admin" && l.price != null && num(l.price) > 0) price = int(l.price);
        if (!(price > 0)) bad(`У шины ${p.name} нет цены продажи`);
        return { a: p.a, name: p.name, size: p.size, brand: p.brand, qty, price, cost: p.cost, before: p.qty };
      });
      const services = svcIn.map((s) => {
        const def = (cat.settings || defaultSettings()).services.find((x) => x.name === str(s.name));
        if (!def) bad("Услуга не найдена");
        const qty = Math.max(1, Math.min(20, int(s.qty) || 1));
        return { name: def.name, price: def.price, qty };
      });
      for (const it of items) cat.items[it.a].qty -= it.qty;
      const goods = items.reduce((s, i) => s + i.qty * i.price, 0);
      const svc = services.reduce((s, i) => s + i.qty * i.price, 0);
      const subtotal = goods + svc;
      const discount = Math.round((subtotal * disc) / 100);
      return {
        id, type: "sale", ...who(u), items, services, discountPct: disc, subtotal, discount, total: subtotal - discount,
        costSum: Math.round(items.reduce((s, i) => s + i.qty * i.cost, 0)),
        channel: str(b.channel, 30) || "Точка", pay: str(b.pay, 30) || "Наличные",
        client: str(b.client, 80), phone: str(b.phone, 30), car: str(b.car, 60), consent: !!b.consent,
        notes: str(b.note, 500) ? [{ ...who(u), text: str(b.note, 500) }] : [],
      };
    });
    await addLog(op);
    return { ok: true, op };
  },

  // Комментарий к продаже: может оставить любой, удалить — никто
  "POST note": async (req, u) => {
    const b = await readBody(req, 5000);
    const id = str(b.id, 60), text = str(b.text, 500);
    if (!text) bad("Пустой комментарий");
    if (!MONTH_RE.test(id.slice(0, 7))) bad("Неверная продажа");
    const note = { ...who(u), text };
    await updateLog(id.slice(0, 7), (list) => {
      const op = list.find((o) => o.id === id && o.type === "sale");
      if (!op) bad("Продажа не найдена", 404);
      op.notes = [...(op.notes || []), note];
    });
    return { ok: true, note };
  },

  "POST cancel": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 5000);
    const id = str(b.id, 60), reason = str(b.reason, 300);
    if (!MONTH_RE.test(id.slice(0, 7))) bad("Неверная продажа");
    const sale = ((await st(LOG).get(id.slice(0, 7), { type: "json" })) || []).find((o) => o.id === id && o.type === "sale");
    if (!sale) bad("Продажа не найдена", 404);
    if (sale.canceled) bad("Продажа уже отменена");
    // сначала помечаем в журнале (нельзя отменить дважды), потом возвращаем шины
    await updateLog(id.slice(0, 7), (list) => {
      const op = list.find((o) => o.id === id);
      if (op.canceled) bad("Продажа уже отменена");
      op.canceled = { ...who(u), reason };
    });
    await updateCatalog((cat) => { for (const it of sale.items) if (cat.items[it.a]) cat.items[it.a].qty += it.qty; });
    await addLog({ id: newId(), type: "cancel", ...who(u), sale: id, reason, total: sale.total, items: sale.items.map((i) => ({ a: i.a, name: i.name, qty: i.qty })) });
    return { ok: true };
  },

  // Корректировка / пересорт: только управляющий, с причиной
  "POST adjust": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 50000);
    const reason = str(b.reason, 300);
    if (!reason) bad("Укажите причину корректировки");
    const lines = (Array.isArray(b.lines) ? b.lines.slice(0, 50) : []).map((l) => ({ a: str(l.a, 80), delta: int(l.delta) })).filter((l) => l.delta);
    if (!lines.length) bad("Нет изменений");
    const id = newId();
    const done = await updateCatalog((cat) => lines.map((l) => {
      const p = cat.items[l.a];
      if (!p) bad("Шина не найдена");
      if (p.qty + l.delta < 0) bad(`Остаток ${p.name} не может стать меньше нуля`);
      const before = p.qty; p.qty += l.delta;
      return { a: p.a, name: p.name, delta: l.delta, before, after: p.qty };
    }));
    const op = { id, type: "adjust", ...who(u), reason, lines: done, sale: str(b.sale, 60) || undefined };
    await addLog(op);
    return { ok: true, op };
  },

  // Изменить карточку шины (цена, Kaspi, место): только управляющий
  "POST product": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 5000);
    const a = str(b.a, 80);
    const changes = {};
    await updateCatalog((cat) => {
      const p = cat.items[a];
      if (!p) bad("Шина не найдена");
      for (const k of ["retail", "kaspi", "cost"]) { if (b[k] === undefined) continue; const v = k === "cost" ? money(b[k]) : int(b[k]); if (v !== p[k]) { changes[k] = [p[k], v]; p[k] = v; } }
      if (b.place !== undefined && str(b.place, 20) !== (p.place || "")) { changes.place = [p.place || "", str(b.place, 20)]; p.place = str(b.place, 20); }
    });
    if (Object.keys(changes).length) await addLog({ id: newId(), type: "edit", ...who(u), a, changes });
    return { ok: true, changes };
  },

  // Приход из Excel: mode=set (начальный остаток) или add (приход фуры)
  "POST receipt": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req);
    const mode = b.mode === "set" ? "set" : "add";
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length || rows.length > 5000) bad("Нет строк для прихода");
    const updatePrices = b.updatePrices !== false;
    const id = newId();
    const summary = await updateCatalog((cat) => {
      let qty = 0, costSum = 0, retailSum = 0, created = 0, diffs = [];
      if (mode === "set") for (const p of Object.values(cat.items)) p.qty = 0;
      for (const r of rows) {
        const a = str(r.a, 80);
        if (!a) continue;
        const q = Math.max(0, int(r.fact ?? r.qty));
        let p = cat.items[a];
        if (!p) { p = cat.items[a] = { a, qty: 0, kaspi: 0, place: "" }; created++; }
        Object.assign(p, {
          brand: str(r.brand, 40), season: str(r.season, 10), radius: str(r.radius, 10), name: str(r.name, 160),
          size: str(r.size, 30), spike: !!r.spike,
        });
        if (updatePrices || !p.cost) { p.cost = money(r.cost); p.retail = int(r.retail); p.usd = num(r.usd); }
        p.qty += q;
        qty += q; costSum += q * money(r.cost); retailSum += q * int(r.retail);
        if (r.fact != null && int(r.fact) !== int(r.qty)) diffs.push({ a, name: p.name, doc: int(r.qty), fact: int(r.fact) });
      }
      cat.importedAt = new Date().toISOString();
      return { qty, costSum: Math.round(costSum), retailSum, created, positions: rows.length, diffs: diffs.slice(0, 300) };
    });
    const op = { id, type: "receipt", ...who(u), mode, file: str(b.file, 120), supplier: str(b.supplier, 80), doc: str(b.doc, 60), ...summary };
    await addLog(op);
    return { ok: true, op };
  },

  "POST settings": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 20000);
    const services = (Array.isArray(b.services) ? b.services.slice(0, 40) : [])
      .map((s) => ({ name: str(s.name, 80), price: Math.max(0, int(s.price)) })).filter((s) => s.name);
    const lowStock = Math.max(0, Math.min(100, int(b.lowStock)));
    await updateCatalog((cat) => { cat.settings = { ...(cat.settings || defaultSettings()), services, lowStock }; });
    await addLog({ id: newId(), type: "settings", ...who(u), services: services.length, lowStock });
    return { ok: true };
  },

  // ---------- сотрудники ----------
  "GET users": async (req, u) => {
    needAdmin(u);
    const s = st(USERS);
    const { blobs } = await s.list();
    const list = (await Promise.all(blobs.map((x) => s.get(x.key, { type: "json" })))).filter(Boolean).map(pub);
    const root = await rootUser();
    return { users: [{ ...pub(root), ownPass: !root.pin }, ...list] };
  },

  "POST users": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 5000);
    const login = str(b.login, 40).toLowerCase();
    if (login === "admin") {
      const pw = String(b.password ?? "").trim();
      if (pw.length < 6) bad("Главный пароль — минимум 6 символов");
      const salt = randomBytes(16).toString("hex");
      await st(META).setJSON("rootpass", { salt, hash: hashPass(pw, salt), t: new Date().toISOString(), by: u.login });
      await addLog({ id: newId(), type: "user", ...who(u), login: "admin", name: "Главный вход", role: "admin", active: true, action: "новый главный пароль" });
      return { ok: true };
    }
    if (!LOGIN_RE.test(login)) bad("Логин: латинские буквы и цифры, от 2 до 32 символов");
    const s = st(USERS);
    const old = await s.get(login, { type: "json" });
    if (b.create && old) bad("Такой логин уже есть");
    if (!b.create && !old) bad("Сотрудник не найден", 404);
    const next = old ? { ...old } : { login, created: new Date().toISOString(), active: true, ver: randomBytes(6).toString("hex") };
    if (b.name !== undefined) next.name = str(b.name, 60);
    if (b.role !== undefined) next.role = b.role === "admin" ? "admin" : "master";
    if (b.active !== undefined) { next.active = !!b.active; next.ver = randomBytes(6).toString("hex"); }
    if (b.password) {
      const pw = String(b.password).trim();
      if (pw.length < 4) bad("Пароль или PIN — минимум 4 символа");
      next.salt = randomBytes(16).toString("hex");
      next.hash = hashPass(pw, next.salt);
      next.ver = randomBytes(6).toString("hex");
    }
    if (!next.hash) bad("Задайте пароль или PIN");
    if (!next.name) bad("Укажите имя");
    if (!next.role) next.role = "master";
    await s.setJSON(login, next);
    await addLog({ id: newId(), type: "user", ...who(u), login, name: next.name, role: next.role, active: next.active, action: b.create ? "создан" : b.password ? "новый пароль" : b.active === false ? "отключён" : b.active === true ? "включён" : "изменён" });
    return { ok: true, user: pub(next) };
  },
};

export default async (req) => {
  try {
    const path = new URL(req.url).pathname.replace(/^\/api\/?/, "").split("/")[0];
    const key = `${req.method} ${path}`;
    const fn = routes[key];
    if (!fn) return fail("Неверный адрес", 404);
    if (!Netlify.env.get("SKLAD_PIN")) return fail("Главный пароль не настроен (SKLAD_PIN)", 503);
    const u = key === "POST login" ? null : await auth(req);
    return json(await fn(req, u));
  } catch (e) {
    if (e instanceof HttpError) return fail(e.message, e.status);
    console.error(e);
    return fail("Ошибка сервера, попробуйте ещё раз", 500);
  }
};

export const config = { path: "/api/*" };
