// IZ — сервер программы учёта шин.
// Все права проверяются здесь, а не в браузере: мастер не может обойти запреты.
import { getStore } from "@netlify/blobs";
import { createHmac, randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";

const st = (name) => getStore({ name, consistency: "strong" });
const CAT = "iz-catalog", LOG = "iz-log", USERS = "iz-users", META = "iz-meta", ORD = "iz-orders", DOCS = "iz-docs";
const docKey = (pfx, id) => pfx + "_" + String(id).replace(/[^a-z0-9-]/gi, "_");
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
const pub = (u) => ({ login: u.login, name: u.name, role: u.role, active: u.active, root: !!u.root, branch: u.branch || "" });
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
// Запись в журнале с тем же id заменяем (передача меняет статус), иначе добавляем
const putLog = (op) => updateLog(op.id.slice(0, 7), (list) => { const i = list.findIndex((o) => o.id === op.id); if (i >= 0) list[i] = op; else list.push(op); });

// ---------- точки: склад + магазины ----------
// p.qty — остаток на складе (туда приходит фура), p.st[id] — остаток в магазине
const SKLAD = "sklad";
const defaultBranches = () => [{ id: "m1", name: "Магазин 1" }, { id: "m2", name: "Магазин 2" }, { id: "m3", name: "Магазин 3" }];
const branchList = (cat) => cat.settings?.branches || defaultBranches();
const isBranch = (cat, id) => branchList(cat).some((b) => b.id === id);
const isLoc = (cat, id) => id === SKLAD || isBranch(cat, id);
const locName = (cat, id) => (id === SKLAD ? "Склад" : branchList(cat).find((b) => b.id === id)?.name || id);
const qAt = (p, loc) => (loc === SKLAD ? p.qty : p.st?.[loc] || 0);
const addAt = (p, loc, d) => {
  if (loc === SKLAD) { p.qty += d; return; }
  p.st ||= {}; p.st[loc] = (p.st[loc] || 0) + d; if (!p.st[loc]) delete p.st[loc];
};

function defaultSettings() {
  return {
    lowStock: 4,
    branches: defaultBranches(),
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
    const settings = { ...defaultSettings(), ...(data.settings || {}) };
    return { items: data.items, settings, moves: Object.values(data.moves || {}), importedAt: data.importedAt || null };
  },

  "GET log": async (req, u) => {
    const month = new URL(req.url).searchParams.get("month") || monthKey();
    if (!MONTH_RE.test(month)) bad("Неверный месяц");
    let list = (await st(LOG).get(month, { type: "json" })) || [];
    // Мастер видит только продажи; телефоны клиентов в чужих продажах скрыты
    if (u.role !== "admin") list = list.filter((o) => o.type === "sale" || o.type === "transfer").map(({ phone, ...o }) => o);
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
      // мастер продаёт только из своего магазина, управляющий выбирает магазин
      const loc = u.role === "admin" ? str(b.branch, 20) : u.branch;
      if (!loc) bad("Вас не привязали к магазину. Обратитесь к управляющему");
      if (!isBranch(cat, loc)) bad("Магазин не найден");
      const seen = new Set();
      const items = lines.map((l) => {
        const p = cat.items[str(l.a, 80)];
        const qty = int(l.qty);
        if (!p) bad("Шина не найдена на складе");
        if (seen.has(p.a)) bad("Шина в чеке дважды"); seen.add(p.a);
        if (qty < 1 || qty > 1000) bad("Неверное количество");
        if (qAt(p, loc) < qty) bad(`Не хватает: ${p.name}. В магазине ${qAt(p, loc)} шт`);
        let price = p.retail;
        if (u.role === "admin" && l.price != null && num(l.price) > 0) price = int(l.price);
        if (!(price > 0)) bad(`У шины ${p.name} нет цены продажи`);
        return { a: p.a, name: p.name, size: p.size, brand: p.brand, qty, price, cost: p.cost, before: qAt(p, loc) };
      });
      const services = svcIn.map((s) => {
        const def = (cat.settings || defaultSettings()).services.find((x) => x.name === str(s.name));
        if (!def) bad("Услуга не найдена");
        const qty = Math.max(1, Math.min(20, int(s.qty) || 1));
        return { name: def.name, price: def.price, qty };
      });
      for (const it of items) addAt(cat.items[it.a], loc, -it.qty);
      const goods = items.reduce((s, i) => s + i.qty * i.price, 0);
      const svc = services.reduce((s, i) => s + i.qty * i.price, 0);
      const subtotal = goods + svc;
      const discount = Math.round((subtotal * disc) / 100);
      return {
        id, type: "sale", ...who(u), branch: loc, branchName: locName(cat, loc), items, services, discountPct: disc, subtotal, discount, total: subtotal - discount,
        costSum: Math.round(items.reduce((s, i) => s + i.qty * i.cost, 0)),
        channel: str(b.channel, 30) || "Точка", pay: str(b.pay, 30) || "Наличные",
        client: str(b.client, 80), phone: str(b.phone, 30), car: str(b.car, 60),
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
    await updateCatalog((cat) => { const loc = sale.branch && isLoc(cat, sale.branch) ? sale.branch : SKLAD; for (const it of sale.items) if (cat.items[it.a]) addAt(cat.items[it.a], loc, it.qty); });
    await addLog({ id: newId(), type: "cancel", ...who(u), sale: id, reason, branch: sale.branch, branchName: sale.branchName, total: sale.total, items: sale.items.map((i) => ({ a: i.a, name: i.name, qty: i.qty })) });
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
    const loc = str(b.loc, 20) || SKLAD;
    let locN = "";
    const done = await updateCatalog((cat) => {
      if (!isLoc(cat, loc)) bad("Точка не найдена");
      locN = locName(cat, loc);
      return lines.map((l) => {
        const p = cat.items[l.a];
        if (!p) bad("Шина не найдена");
        const before = qAt(p, loc);
        if (before + l.delta < 0) bad(`Остаток ${p.name} не может стать меньше нуля`);
        addAt(p, loc, l.delta);
        return { a: p.a, name: p.name, delta: l.delta, before, after: qAt(p, loc) };
      });
    });
    const op = { id, type: "adjust", ...who(u), reason, loc, locName: locN, lines: done, sale: str(b.sale, 60) || undefined };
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
    const op = await doReceipt(u, b);
    return { ok: true, op };
  },

  // ---------- заказ у завода ----------
  "GET orders": async (req, u) => {
    needAdmin(u);
    const s = st(ORD);
    const { blobs } = await s.list();
    const list = (await Promise.all(blobs.map((x) => s.get(x.key, { type: "json" })))).filter(Boolean);
    list.sort((a, b) => String(b.created).localeCompare(String(a.created)));
    return { orders: list };
  },

  "POST order": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 600000);
    const s = st(ORD);
    const id = b.id ? str(b.id, 40) : "o" + Date.now().toString(36) + randomBytes(2).toString("hex");
    if (!/^o[a-z0-9]{6,30}$/.test(id)) bad("Неверный заказ");
    const old = b.id ? await s.get(id, { type: "json" }) : null;
    if (b.id && !old) bad("Заказ не найден", 404);
    if (old?.status === "received") bad("Заказ уже оприходован — менять нельзя");
    if (b.remove) { if (old?.status !== "draft") bad("Удалить можно только черновик"); await s.delete(id); return { ok: true }; }
    const lines = (Array.isArray(b.lines) ? b.lines.slice(0, 2000) : []).map((l) => ({
      a: str(l.a, 80), brand: str(l.brand, 40), name: str(l.name, 160), size: str(l.size, 30), season: str(l.season, 10),
      spike: !!l.spike, qty: Math.max(0, int(l.qty)), cost: Math.max(0, money(l.cost)), retail: Math.max(0, int(l.retail)),
    })).filter((l) => l.qty > 0 && l.size);
    if (!lines.length) bad("В заказе нет шин");
    const status = b.status === "sent" ? "sent" : "draft";
    let count = old?.no;
    if (!count) { const { blobs } = await s.list(); const all = await Promise.all(blobs.map((x) => s.get(x.key, { type: "json" }))); count = Math.max(0, ...all.map((x) => x?.no || 0)) + 1; }
    const next = { ...(old || { id, no: count, created: new Date().toISOString(), by: u.login, byName: u.name }),
      supplier: str(b.supplier, 80), note: str(b.note, 500), status, lines, updated: new Date().toISOString(),
      ...(status === "sent" && old?.status !== "sent" ? { sentAt: new Date().toISOString() } : {}) };
    await s.setJSON(id, next);
    return { ok: true, order: next };
  },

  // Заказ пришёл: пересчитали — шины ложатся на Склад (как обычный приход)
  "POST orderrecv": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 200000);
    const s = st(ORD);
    const o = await s.get(str(b.id, 40), { type: "json" });
    if (!o) bad("Заказ не найден", 404);
    if (o.status === "received") bad("Этот заказ уже оприходован");
    const facts = Array.isArray(b.facts) ? b.facts : [];
    const rows = o.lines.map((l, i) => ({ ...l, a: l.a || "IZ-" + sha([l.brand, l.name, l.size].join("|").toLowerCase()).slice(0, 10).toUpperCase(),
      radius: (l.size.match(/R\s*\d+[A-Z]?/i) || [""])[0].replace(/\s/g, "").toUpperCase(), fact: Math.max(0, int(facts[i] ?? l.qty)) }));
    const op = await doReceipt(u, { rows, mode: "add", supplier: o.supplier, doc: "Заказ №" + o.no, updatePrices: true });
    Object.assign(o, { status: "received", receivedAt: new Date().toISOString(), receivedBy: u.name, receiptId: op.id, got: rows.map((r) => r.fact), lines: rows.map(({ fact, radius, ...r }) => r) });
    await s.setJSON(o.id, o);
    return { ok: true, op, order: o };
  },
};

async function doReceipt(u, b) {
    const mode = b.mode === "set" ? "set" : "add";
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length || rows.length > 5000) bad("Нет строк для прихода");
    const updatePrices = b.updatePrices !== false;
    const id = newId();
    let lines = [];
    const summary = await updateCatalog((cat) => {
      let qty = 0, costSum = 0, retailSum = 0, created = 0, diffs = [];
      lines = [];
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
        if (q) lines.push({ a, qty: q, cost: money(r.cost), retail: int(r.retail), brand: p.brand, size: p.size, name: p.name, season: p.season });
        qty += q; costSum += q * money(r.cost); retailSum += q * int(r.retail);
        if (r.fact != null && int(r.fact) !== int(r.qty)) diffs.push({ a, name: p.name, doc: int(r.qty), fact: int(r.fact) });
      }
      cat.importedAt = new Date().toISOString();
      return { qty, costSum: Math.round(costSum), retailSum, created, positions: rows.length, diffs: diffs.slice(0, 300) };
    });
    await st(DOCS).setJSON(docKey("r", id), { id, lines });
    const op = { id, type: "receipt", ...who(u), mode, file: str(b.file, 120), supplier: str(b.supplier, 80), doc: str(b.doc, 60), ...summary, hasLines: true };
    await addLog(op);
    return op;
}

const routes2 = {
  // Все приходы и списания за всё время (для вкладки «Приходы» и отчёта по завозу)
  "GET receipts": async (req, u) => {
    needAdmin(u);
    const s = st(LOG);
    const { blobs } = await s.list();
    const months = (await Promise.all(blobs.filter((x) => MONTH_RE.test(x.key)).map((x) => s.get(x.key, { type: "json" })))).flat().filter(Boolean);
    const list = months.filter((o) => o.type === "receipt" || o.type === "writeoff").map(({ diffs, ...o }) => ({ ...o, diffCount: diffs?.length || 0 }));
    list.sort((a, b) => String(b.t).localeCompare(String(a.t)));
    return { list };
  },

  // Состав прихода или списания
  "GET doc": async (req, u) => {
    needAdmin(u);
    const q = new URL(req.url).searchParams, kind = q.get("kind") === "w" ? "w" : "r";
    const d = await st(DOCS).get(docKey(kind, str(q.get("id"), 60)), { type: "json" });
    return { lines: d?.lines || null };
  },

  // Отмена прихода: шины снимаются со Склада, запись остаётся перечёркнутой
  "POST rcancel": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 3_000_000);
    const id = str(b.id, 60), reason = str(b.reason, 300);
    if (!reason) bad("Напишите причину отмены");
    if (!MONTH_RE.test(id.slice(0, 7))) bad("Приход не найден");
    const rc = ((await st(LOG).get(id.slice(0, 7), { type: "json" })) || []).find((o) => o.id === id && o.type === "receipt");
    if (!rc) bad("Приход не найден", 404);
    if (rc.canceled) bad("Этот приход уже отменён");
    if (rc.mode === "set") bad("«Начальный остаток» отменить нельзя — загрузите правильный файл как начальный остаток или сделайте корректировку");
    let lines = (await st(DOCS).get(docKey("r", id), { type: "json" }))?.lines;
    if (!lines) {
      // старый приход: состав не сохранён — просим тот же файл и сверяем итог
      const rows = Array.isArray(b.rows) ? b.rows : [];
      if (!rows.length) bad("Для этого прихода выберите тот же Excel файл");
      lines = rows.map((r) => ({ a: str(r.a, 80), qty: Math.max(0, int(r.fact ?? r.qty)) })).filter((l) => l.a && l.qty);
      const tq = lines.reduce((x, l) => x + l.qty, 0);
      if (tq !== rc.qty) bad(`Это не тот файл: в приходе ${rc.qty} шт, в файле ${tq} шт`);
    }
    const need = {}; for (const l of lines) need[l.a] = (need[l.a] || 0) + l.qty;
    await updateLog(id.slice(0, 7), (list) => { const op = list.find((o) => o.id === id); if (op.canceled) bad("Этот приход уже отменён"); op.canceled = { ...who(u), reason }; });
    try {
      await updateCatalog((cat) => {
        const short = Object.entries(need).filter(([a, q]) => (cat.items[a]?.qty || 0) < q);
        if (short.length) bad(`Нельзя отменить: часть шин из этого прихода уже продали или раздали по магазинам (позиций: ${short.length}). Например: ${short.slice(0, 3).map(([a, q]) => `${cat.items[a]?.name || a} (на складе ${cat.items[a]?.qty || 0}, в приходе ${q})`).join("; ")}`);
        for (const [a, q] of Object.entries(need)) cat.items[a].qty -= q;
      });
    } catch (e) {
      await updateLog(id.slice(0, 7), (list) => { const op = list.find((o) => o.id === id); delete op.canceled; });
      throw e;
    }
    const qty = Object.values(need).reduce((x, q) => x + q, 0);
    await addLog({ id: newId(), type: "rcancel", ...who(u), receipt: id, reason, file: rc.file, qty, costSum: rc.costSum, receiptT: rc.t });
    return { ok: true, qty };
  },

  // Списание остатков (утиль, возврат на завод, брак): остатки в ноль, запись в журнале
  "POST writeoff": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 5000);
    const reason = str(b.reason, 60), note = str(b.note, 300), loc = str(b.loc, 20) || "all";
    if (!reason) bad("Выберите причину списания");
    const f = { season: str(b.season, 20), brand: str(b.brand, 40), size: str(b.size, 30) };
    const id = newId();
    let lines = [];
    const sum = await updateCatalog((cat) => {
      lines = [];
      const locs = loc === "all" ? [SKLAD, ...branchList(cat).map((x) => x.id)] : [loc];
      if (loc !== "all" && !isLoc(cat, loc)) bad("Точка не найдена");
      for (const p of Object.values(cat.items)) {
        if ((f.season && p.season !== f.season) || (f.brand && p.brand !== f.brand) || (f.size && p.size !== f.size)) continue;
        for (const l of locs) { const q = qAt(p, l); if (q > 0) { addAt(p, l, -q); lines.push({ a: p.a, brand: p.brand, size: p.size, name: p.name, season: p.season, loc: l, qty: q, cost: p.cost, retail: p.retail }); } }
      }
      if (!lines.length) bad("Нечего списывать: по этим условиям шин нет");
      return { qty: lines.reduce((x, l) => x + l.qty, 0), costSum: Math.round(lines.reduce((x, l) => x + l.qty * l.cost, 0)), retailSum: Math.round(lines.reduce((x, l) => x + l.qty * l.retail, 0)), positions: lines.length,
        locName: loc === "all" ? "Все точки" : locName(cat, loc) };
    });
    await st(DOCS).setJSON(docKey("w", id), { id, lines });
    const op = { id, type: "writeoff", ...who(u), loc, reason, note, filter: f, ...sum };
    await addLog(op);
    return { ok: true, op };
  },

  "POST settings": async (req, u) => {
    needAdmin(u);
    const b = await readBody(req, 80000);
    const services = (Array.isArray(b.services) ? b.services.slice(0, 40) : [])
      .map((s) => ({ name: str(s.name, 80), price: Math.max(0, int(s.price)) })).filter((s) => s.name);
    const lowStock = Math.max(0, Math.min(100, int(b.lowStock)));
    await updateCatalog((cat) => {
      const next = { ...defaultSettings(), ...(cat.settings || {}), services, lowStock };
      if (Array.isArray(b.branches)) {
        const old = branchList(cat);
        let max = Math.max(0, ...old.map((x) => parseInt(x.id.slice(1)) || 0));
        const list = b.branches.slice(0, 20).map((x) => ({ id: old.some((o) => o.id === x.id) ? x.id : "m" + ++max, name: str(x.name, 40) }));
        if (!list.length) bad("Нужен хотя бы один магазин");
        if (list.some((x) => !x.name)) bad("Укажите название магазина");
        if (new Set(list.map((x) => x.name.toLowerCase())).size !== list.length || list.some((x) => x.name.toLowerCase() === "склад")) bad("Названия магазинов должны быть разными");
        for (const o of old) if (!list.some((x) => x.id === o.id)) {
          if (Object.values(cat.items).some((p) => p.st?.[o.id] > 0)) bad(`Нельзя удалить «${o.name}»: там есть шины`);
          if (Object.values(cat.moves || {}).some((m) => m.from === o.id || m.to === o.id)) bad(`Нельзя удалить «${o.name}»: есть незакрытые передачи`);
        }
        next.branches = list;
      }
      // свои машины управляющего: «Марка Модель | 205/55 R16, 215/55 R17»
      if (typeof b.cars === "string") next.cars = b.cars.split("\n").map((l) => str(l, 200)).filter((l) => l.includes("|")).slice(0, 300).join("\n");
      cat.settings = next;
    });
    await addLog({ id: newId(), type: "settings", ...who(u), services: services.length, lowStock });
    return { ok: true };
  },

  // ---------- передачи между складом и магазинами ----------
  // Шины сразу уходят у отправителя и висят «в пути», пока получатель не пересчитает и не нажмёт «Принял»
  "POST transfer": async (req, u) => {
    const b = await readBody(req, 100000);
    const from = str(b.from, 20), to = str(b.to, 20);
    const lines = Array.isArray(b.items) ? b.items.slice(0, 100) : [];
    if (!lines.length) bad("Добавьте шины для передачи");
    const id = newId();
    const mv = await updateCatalog((cat) => {
      if (!isLoc(cat, from) || !isLoc(cat, to)) bad("Точка не найдена");
      if (from === to) bad("Откуда и куда — одна и та же точка");
      if (u.role !== "admin" && from !== u.branch) bad("Передавать можно только из своего магазина", 403);
      const seen = new Set();
      const items = lines.map((l) => {
        const p = cat.items[str(l.a, 80)], qty = int(l.qty);
        if (!p) bad("Шина не найдена");
        if (seen.has(p.a)) bad("Шина в списке дважды"); seen.add(p.a);
        if (qty < 1 || qty > 5000) bad("Неверное количество");
        if (qAt(p, from) < qty) bad(`Не хватает: ${p.name}. Там ${qAt(p, from)} шт`);
        return { a: p.a, name: p.name, size: p.size, brand: p.brand, qty, cost: p.cost, retail: p.retail };
      });
      for (const it of items) addAt(cat.items[it.a], from, -it.qty);
      const m = { id, type: "transfer", ...who(u), from, to, fromName: locName(cat, from), toName: locName(cat, to), items,
        qty: items.reduce((s, i) => s + i.qty, 0), taker: str(b.taker, 60), note: str(b.note, 300), status: "transit" };
      (cat.moves ||= {})[id] = m;
      return m;
    });
    await putLog(mv);
    return { ok: true, op: mv };
  },

  // Приёмка: получатель пишет, сколько пришло на самом деле
  "POST accept": async (req, u) => {
    const b = await readBody(req, 50000);
    const id = str(b.id, 60), note = str(b.note, 300);
    const got = new Map((Array.isArray(b.lines) ? b.lines : []).map((l) => [str(l.a, 80), int(l.qty)]));
    const mv = await updateCatalog((cat) => {
      const m = cat.moves?.[id];
      if (!m || m.status !== "transit") bad("Передача не найдена или уже принята", 404);
      if (u.role !== "admin" && (m.to === SKLAD || m.to !== u.branch)) bad("Принять может только магазин-получатель", 403);
      for (const it of m.items) {
        const g = got.has(it.a) ? got.get(it.a) : it.qty;
        if (g < 0 || g > it.qty) bad(`Принять можно от 0 до ${it.qty} шт: ${it.name}`);
        it.got = g;
      }
      const short = m.items.reduce((s, i) => s + i.qty - i.got, 0);
      if (short && !note) bad("Напишите, почему пришло меньше");
      for (const it of m.items) if (it.got && cat.items[it.a]) addAt(cat.items[it.a], m.to, it.got);
      m.accepted = { ...who(u), note, qty: m.qty - short };
      m.short = short;
      m.status = short ? "short" : "done";
      if (!short) delete cat.moves[id];
      return m;
    });
    await putLog(mv);
    return { ok: true, op: mv };
  },

  // Отмена передачи в пути (отправитель или управляющий) и решение по недостаче (управляющий)
  "POST tresolve": async (req, u) => {
    const b = await readBody(req, 5000);
    const id = str(b.id, 60), action = str(b.action, 20), reason = str(b.reason, 300);
    const mv = await updateCatalog((cat) => {
      const m = cat.moves?.[id];
      if (!m) bad("Передача не найдена или уже закрыта", 404);
      if (action === "cancel") {
        if (m.status !== "transit") bad("Эту передачу уже приняли");
        if (u.role !== "admin" && m.by !== u.login) bad("Отменить может только тот, кто отправил", 403);
        for (const it of m.items) if (cat.items[it.a]) addAt(cat.items[it.a], m.from, it.qty);
        m.status = "canceled";
      } else if (action === "return" || action === "writeoff") {
        needAdmin(u);
        if (m.status !== "short") bad("По этой передаче нет недостачи");
        if (action === "return") for (const it of m.items) if (it.qty > it.got && cat.items[it.a]) addAt(cat.items[it.a], m.from, it.qty - it.got);
        m.status = "done";
      } else bad("Неверное действие");
      m.resolved = { ...who(u), action, reason };
      delete cat.moves[id];
      return m;
    });
    await putLog(mv);
    return { ok: true, op: mv };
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
    if (b.branch !== undefined) {
      const br = str(b.branch, 20);
      if (br) { const { data } = await readCatalog(); if (!isBranch(data, br)) bad("Магазин не найден"); }
      next.branch = br;
    }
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
    await addLog({ id: newId(), type: "user", ...who(u), login, name: next.name, role: next.role, active: next.active, branch: next.branch || "", action: b.create ? "создан" : b.password ? "новый пароль" : b.active === false ? "отключён" : b.active === true ? "включён" : b.branch !== undefined ? "магазин изменён" : "изменён" });
    return { ok: true, user: pub(next) };
  },
};
Object.assign(routes, routes2);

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
