/*
 * 「参加する」で一緒に行った人の中から「これが自分」を選ぶ（POST /trips/:id/join の guestName、2026-12-30〜）。
 * - 選んだ名前は一緒に行った人（companions）から外れ、アカウント参加者として今のアカウント名で出る
 * - この旅行の記録した人・払った人・割る人のその名前がアカウント名に書き換わる
 * - アカウントの名前を変えると、参加者一覧も新しい名前になる
 * 実行: node worker/test/join-guest-name.test.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import worker from "../src/index.js";

let pass = 0, fail = 0;
function check(label, got, want) {
  try { assert.deepEqual(got, want); pass++; } catch {
    fail++;
    console.log("NG  " + label + "\n    got  " + JSON.stringify(got) + "\n    want " + JSON.stringify(want));
  }
}

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
CREATE TABLE trips (id TEXT PRIMARY KEY, title TEXT NOT NULL, start_date TEXT NOT NULL DEFAULT '', end_date TEXT NOT NULL DEFAULT '', companions TEXT NOT NULL DEFAULT '[]', cover_photo_id TEXT NOT NULL DEFAULT '', trip_type TEXT NOT NULL DEFAULT '', settle_unit INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE accounts (email TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', plan TEXT NOT NULL DEFAULT 'free', ticket_credits INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE trip_members (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL, account_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', joined_at TEXT NOT NULL, UNIQUE(trip_id, account_id));
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE blocks (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL);
CREATE TABLE entries (id TEXT PRIMARY KEY, block_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', cost_items TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL DEFAULT '');
`);
function stmt(sql) {
  const st = sqlite.prepare(sql);
  let params = [];
  const o = {
    bind(...p) { params = p; return o; },
    async first() { return st.get(...params) || null; },
    async all() { return { results: st.all(...params) }; },
    async run() { const r = st.run(...params); return { success: true, meta: { changes: r.changes } }; },
  };
  return o;
}
const DB = {
  prepare: stmt,
  async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; },
};
const env = { DB, ALLOWED_ORIGIN: "https://app.example" };
const now = new Date().toISOString();
const later = new Date(Date.now() + 86400000).toISOString();
const tokenA = "a".repeat(64), tokenB = "b".repeat(64);
const hash = (t) => createHash("sha256").update(t).digest("hex");
sqlite.prepare("INSERT INTO accounts (email, account_id, name, created_at, updated_at) VALUES (?,?,?,?,?)").run("alice@example.com", "111111", "アリス", now, now);
sqlite.prepare("INSERT INTO accounts (email, account_id, name, created_at, updated_at) VALUES (?,?,?,?,?)").run("bob@example.com", "222222", "", now, now);
sqlite.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run(hash(tokenA), "alice@example.com", now, later);
sqlite.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run(hash(tokenB), "bob@example.com", now, later);
sqlite.prepare("INSERT INTO trips (id, title, companions, created_at, updated_at) VALUES (?,?,?,?,?)").run("trip_1", "京都", JSON.stringify(["ありす", "ボブ", "たろう"]), now, now);
sqlite.prepare("INSERT INTO blocks VALUES (?,?)").run("blk_1", "trip_1");
sqlite.prepare("INSERT INTO blocks VALUES (?,?)").run("blk_other", "trip_other");
sqlite.prepare("INSERT INTO entries (id, block_id, author, cost_items) VALUES (?,?,?,?)").run("ent_1", "blk_1", "ありす",
  JSON.stringify([{ label: "宿", amount: 9000, paidBy: "ありす", splitAmong: ["ありす", "ボブ", "たろう"] }, { label: "昼", amount: 1000 }]));
sqlite.prepare("INSERT INTO entries (id, block_id, author, cost_items) VALUES (?,?,?,?)").run("ent_2", "blk_1", "たろう",
  JSON.stringify([{ label: "タクシー", amount: 3000, paidBy: "たろう", splitAmong: ["たろう", "ありす"] }]));
sqlite.prepare("INSERT INTO entries (id, block_id, author, cost_items) VALUES (?,?,?,?)").run("ent_x", "blk_other", "ありす", "[]");

async function call(method, path, token, body) {
  const headers = { origin: "https://app.example", "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  const res = await worker.fetch(new Request("https://api.example" + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {} });
  return { status: res.status, data: await res.json() };
}
const entry = (id) => { const r = sqlite.prepare("SELECT author, cost_items FROM entries WHERE id = ?").get(id); return { author: r.author, costItems: JSON.parse(r.cost_items) }; };

// 1) アリスが「ありす」を自分として参加
const a = await call("POST", "/trips/trip_1/join", tokenA, { email: "alice@example.com", name: "アリス", guestName: "ありす" });
check("join: 200", a.status, 200);
check("join: members show account name", a.data.members.map((m) => m.name), ["アリス"]);
check("join: companions drop the linked guest name", a.data.trip && a.data.trip.companions, ["ボブ", "たろう"]);
check("join: linkedGuestName", a.data.linkedGuestName, "ありす");
check("entry 1 renamed", entry("ent_1"), { author: "アリス", costItems: [{ label: "宿", amount: 9000, paidBy: "アリス", splitAmong: ["アリス", "ボブ", "たろう"] }, { label: "昼", amount: 1000 }] });
check("entry 2 split renamed", entry("ent_2"), { author: "たろう", costItems: [{ label: "タクシー", amount: 3000, paidBy: "たろう", splitAmong: ["たろう", "アリス"] }] });
check("other trip untouched", entry("ent_x").author, "ありす");

// 2) 名前の無いボブが「ボブ」を自分として参加 → アカウント名が「ボブ」になる
const b = await call("POST", "/trips/trip_1/join", tokenB, { email: "bob@example.com", name: "", guestName: "ボブ" });
check("bob: account name set from guest name", sqlite.prepare("SELECT name FROM accounts WHERE email = ?").get("bob@example.com").name, "ボブ");
check("bob: members", b.data.members.map((m) => m.name), ["アリス", "ボブ"]);
check("bob: companions", b.data.trip.companions, ["たろう"]);

// 3) 一緒に行った人に無い名前を選んでも何も書き換えない
const c = await call("POST", "/trips/trip_1/join", tokenA, { email: "alice@example.com", name: "アリス", guestName: "いない人" });
check("unknown guest: no trip in response", c.data.trip, undefined);

// 4) guestNameなし（今までどおり）
const d = await call("POST", "/trips/trip_1/join", tokenA, { email: "alice@example.com", name: "アリス" });
check("no guest: 200 and no trip", [d.status, d.data.trip], [200, undefined]);

// 5) アカウント名を変えると参加者一覧も新しい名前
sqlite.prepare("UPDATE accounts SET name = ? WHERE email = ?").run("アリス改", "alice@example.com");
const l = await call("POST", "/trips/trip_1/leave", tokenB, { email: "bob@example.com" });
check("leave: members use current account name", l.data.members.map((m) => m.name), ["アリス改"]);

// 6) 長すぎるguestNameは400
const bad = await call("POST", "/trips/trip_1/join", tokenA, { email: "alice@example.com", guestName: "あ".repeat(51) });
check("too long guestName: 400", bad.status, 400);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
