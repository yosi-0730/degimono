// 在庫管理システムの Node-RED フロー（flows.json）を作るスクリプト
// 使い方: node make_flows.js  → 同じフォルダに flows.json と flows_screen.json（画面タブだけ）ができる
// ラズパイへ入れるのは node deploy.js
// データはグローバルコンテキストの "degimono" に持つ（DB は使わない）。
// settings.js の contextStorage を localfilesystem にしておくと、再起動してもデータが残る。
// 方針は「自作用の方針.md」。自作版と同時に動かすと URL が重なるので、どちらかのタブを無効にする。
//
// ノードの分け方
// - コンテキストの読み書きは change ノード（「データを読む」で msg.db に出し、「保存する」で戻す）
// - 何度も使う処理（部品に状態を付ける・履歴に残す・履歴一覧を作る）は「共通処理」タブに置き、link call で呼ぶ
// - 分岐は switch ノード、決まった形の応答やエラーは change ノード（JSONata）で作る
// - function ノードは1つの仕事だけをする

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "web");
const KEY = "degimono"; // グローバルコンテキストのキー

// ------------------------------------------------------------------------------
// ノードを作る道具
// ------------------------------------------------------------------------------
let seq = 0;
const nid = () => "dc" + (++seq).toString(16).padStart(6, "0");
const nodes = [];
const X = 190; // ノードの横の間隔

function tab(label, info = "") {
  const t = { id: nid(), type: "tab", label, disabled: false, info };
  nodes.push(t);
  return t.id;
}

// 横一列にノードを並べ、左から順につなぐ。並べたノードを返す
function chain(z, y, specs, x0 = 120) {
  const made = specs.map((s, i) => ({ id: nid(), z, x: x0 + i * X, y, wires: [], ...s }));
  for (let i = 0; i < made.length - 1; i++) {
    if (made[i].wires.length === 0) made[i].wires = [[made[i + 1].id]];
  }
  made.forEach(n => {
    if (["http response", "mqtt out", "debug", "comment", "link out"].includes(n.type)) n.wires = [];
    nodes.push(n);
  });
  return made;
}

// a の出力 port を b につなぐ
function wire(a, b, port = 0) {
  while (a.wires.length <= port) a.wires.push([]);
  a.wires[port].push(b.id);
}

const comment = (name, info = "") => ({ type: "comment", name, info });
const httpIn = (method, url) => ({ type: "http in", name: "", url, method, upload: false, swaggerDoc: "" });
const httpRes = (headers = {}) => ({ type: "http response", name: "", statusCode: "", headers });
const fn = (name, func, outputs = 1) => ({
  type: "function", name, func, outputs, timeout: 0, noerr: 0, initialize: "", finalize: "", libs: [],
});
const tmpl = (name, template) => ({
  type: "template", name, field: "payload", fieldType: "msg", format: "html", syntax: "plain", template, output: "str",
});
const debug = name => ({
  type: "debug", name, active: true, tosidebar: true, console: false, tostatus: false,
  complete: "payload", targetType: "msg", statusVal: "", statusType: "auto",
});
const inject = (name, once, props = [{ p: "payload" }]) => ({
  type: "inject", name, props, repeat: "", crontab: "", once, onceDelay: "0.5",
  topic: "", payload: "", payloadType: "date",
});

// change ノード。set(プロパティ, 値, 値の種類)
const set = (p, to, tot = "str", pt = "msg") => ({ t: "set", p, pt, to, tot });
const change = (name, rules) => ({ type: "change", name, rules, action: "", property: "", from: "", to: "", reg: false });
const readDb = () => change("データを読む", [set("db", KEY, "global")]);
const saveDb = () => change("保存する", [set(KEY, "db", "msg", "global")]);
// エラー応答。message は JSONata の式
const errorRes = (name, code, message) => change(name, [
  set("statusCode", String(code), "num"),
  set("payload", `{ "status": "error", "message": ${message} }`, "jsonata"),
]);
// 入力チェックの結果（msg.ng に理由、msg.ng_code に 400/404/409）をそのまま返すエラー応答
const ngRes = () => change("入力の誤りを返す", [
  set("statusCode", "ng_code", "msg"),
  set("payload", `{ "status": "error", "message": ng }`, "jsonata"),
]);
// 入力チェックの function ノードの頭に入れる道具
const CHECK = `const blank = v => v === undefined || v === null || String(v).trim() === "";
const isInt = (v, min) => !blank(v) && Number.isInteger(Number(v)) && Number(v) >= min;
const isDate = v => /^\\d{4}-\\d{2}-\\d{2}$/.test(String(v || ""));
const ng = (code, message) => { msg.ng_code = code; msg.ng = message; return msg; };
msg.ng = "";
// 重量管理: 1個当たりの重量（g）は0より大きい数
const isWeight = v => !blank(v) && Number.isFinite(Number(v)) && Number(v) > 0;
msg.extra = "";`;

// switch ノード。rules の数だけ出力ができる
const sw = (name, property, rules) => ({
  type: "switch", name, property, propertyType: "msg", rules, checkall: "false", repair: false, outputs: rules.length,
});
const isNull = { t: "null" };
const otherwise = { t: "else" };
const jsonataRule = v => ({ t: "jsonata_exp", v, vt: "jsonata" });

// link call（共通処理を呼ぶ）
const call = (name, linkIn) => ({ type: "link call", name, links: [linkIn.id], linkType: "static", timeout: "30" });
const ret = () => ({ type: "link out", name: "呼び出し元へ戻す", mode: "return", links: [] });

// HTTP のエラーを JSON で返す catch（タブごとに置く）
function httpCatch(z, y) {
  chain(z, y, [
    { type: "catch", name: "エラーを拾う", scope: null, uncaught: false },
    fn("エラー応答", `msg.statusCode = 500;
msg.payload = { status: "error", message: "処理に失敗しました: " + msg.error.message };
return msg;`),
    httpRes(),
  ]);
}

// 入力を確かめてから処理する POST の API
// check は msg.ng（だめな理由）を決める function のコード。ok は通ったときに並べるノード（最後は httpRes）
function postApi(z, y, url, checkName, check, ok) {
  const [, , , judge] = chain(z, y, [httpIn("post", url), readDb(), fn(checkName, CHECK + "\n" + check),
    sw("入力はよい？", "ng", [jsonataRule('ng != ""'), otherwise])]);
  const okNodes = chain(z, y, ok, 120 + 4 * X);
  const [bad] = chain(z, y + 50, [ngRes()], 120 + 4 * X);
  judge.wires = [[bad.id], [okNodes[0].id]];
  bad.wires = [[okNodes[okNodes.length - 1].id]];
  return okNodes;
}

const DEPARTMENTS = ["製造部", "開発部", "資材課", "品質管理部", "設備保全課"];
const LOCATIONS = ["A", "B", "C", "D", "E", "F", "部品棚"];

// ==============================================================================
// タブ1: 画面
// ==============================================================================
{
  const z = tab("画面（完成品）", "元の index.html / m5_dummy.html をそのまま返す。");
  chain(z, 40, [comment("画面（HTML はテンプレートノードの中）。/ は Node-RED のエディタなので /app で開く")]);
  const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const m5Html = fs.readFileSync(path.join(ROOT, "m5_dummy.html"), "utf8");
  const [, t] = chain(z, 100, [httpIn("get", "/app"), tmpl("入出庫管理画面", indexHtml),
    httpRes({ "content-type": "text/html; charset=utf-8" })]);
  const [p] = chain(z, 160, [httpIn("get", "/parts")]);
  p.wires = [[t.id]];
  chain(z, 220, [httpIn("get", "/m5-dummy"), tmpl("M5ダミー画面", m5Html),
    httpRes({ "content-type": "text/html; charset=utf-8" })]);
}

// ==============================================================================
// タブ2: 共通処理（link call で呼ぶ）
// ==============================================================================
let PART_STATE, ADD_HISTORY, HISTORY_LIST, BROKER_ID;
{
  const z = tab("共通処理（完成品）", "ほかのタブから link call で呼ぶ処理。どれも msg.db（データを読むで出したもの）を使う。");

  chain(z, 40, [comment("部品に状態を付ける: msg.payload（部品1件か配列）に below_point, waiting_order, state を足す")]);
  [PART_STATE] = chain(z, 100, [
    { type: "link in", name: "部品に状態を付ける", links: [] },
    fn("状態を付ける", `const db = msg.db;
function view(p) {
    // 部品は品番と保管場所の組み合わせで1件
    const waiting = db.orders.filter(o => o.part_id === p.id && o.location === p.location && o.status === "入荷待ち")
        .sort((a, b) => a.id - b.id)[0];
    const below = p.stock <= p.reorder_point;
    return {
        ...p,
        below_point: below,
        waiting_order: waiting ? {
            id: waiting.id, part_id: waiting.part_id, location: waiting.location, quantity: waiting.quantity, orderer_id: waiting.orderer_id,
            ordered_date: waiting.ordered_date, expected_date: waiting.expected_date, status: waiting.status,
        } : null,
        state: waiting ? "入荷待ち" : (below ? "要発注" : "発注不要"),
    };
}
msg.payload = Array.isArray(msg.payload) ? msg.payload.map(view) : view(msg.payload);
return msg;`),
    ret(),
  ]);

  chain(z, 180, [comment("履歴に残す: msg.history（kind, part_id, location, quantity, order_id, unit_price, reorder_point, employee_id, note, department, date）を履歴に足す",
    "作業者名と部署は従業員から引く。従業員がいなければ残さない。\n" +
    "数字は備考に入れず、項目（quantity, unit_price, reorder_point など）に入れる。備考は数字の項目で表せない事情だけ。\n" +
    "品名もそのときの名前を残す（あとで部品を消しても履歴に品名が出るように）。\n" +
    "日時は今。date（YYYY-MM-DD）があれば、その日付に今の時刻を付ける。\n" +
    "足した1件は、2つ目の出口から WebSocket /ws/events に流す（入出庫管理画面の「最近の動き」と通知用）。\n" +
    "画面から来た操作には X-Client-Id ヘッダーが付くので、client_id として一緒に送る（自分の操作には通知を出さないため）。")]);
  const [, addHistory] = [ADD_HISTORY] = chain(z, 240, [
    { type: "link in", name: "履歴に残す", links: [] },
    fn("履歴に足す", `const db = msg.db;
const h = msg.history;
const e = db.employees.find(e => e.id === h.employee_id);
if (!e) return [msg, null];

const d = new Date();
const p = n => String(n).padStart(2, "0");
const date = h.date || d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());

const part = db.parts.find(p => p.id === h.part_id && p.location === h.location);
const row = {
    id: ++db.seq.history, ts: date + " " + p(d.getHours()) + ":" + p(d.getMinutes()),
    kind: h.kind, part_id: h.part_id, location: h.location || "", part_name: part ? part.name : (h.part_name || null),
    quantity: h.quantity,
    order_id: h.order_id ?? null,      // 発注・入庫・単価の行。CSV で発注の今の単価を引くため
    unit_price: h.unit_price ?? null,  // そのときの単価（円）。null は未確定
    reorder_point: h.reorder_point ?? null,  // 登録・変更・削除の行の発注点
    worker_id: e.id, worker_name: e.name, department: h.department || e.department, note: h.note || "",
};
db.history.push(row);

const event = { ...row,
    client_id: (msg.req && msg.req.headers["x-client-id"]) || "" };
return [msg, { payload: event }];`, 2),
    ret(),
  ]);
  const EVENTS_WS = nid();
  nodes.push({ id: EVENTS_WS, type: "websocket-listener", path: "/ws/events", wholemsg: "false" });
  const [eventsOut] = chain(z, 300, [{ type: "websocket out", name: "画面へ（最近の動き）", server: EVENTS_WS, client: "" }], 120 + 2 * X);
  wire(addHistory, eventsOut, 1);

  chain(z, 320, [comment("履歴一覧を作る: 履歴を新しい順に並べ、品名を付けて msg.payload に入れる")]);
  [HISTORY_LIST] = chain(z, 380, [
    { type: "link in", name: "履歴一覧を作る", links: [] },
    fn("新しい順に品名を付ける", `const db = msg.db;
msg.payload = db.history
    .slice().sort((a, b) => b.ts.localeCompare(a.ts) || b.id - a.id)
    .map(h => {
        const p = db.parts.find(p => p.id === h.part_id && p.location === h.location);
        return { ...h, part_name: p ? p.name : (h.part_name || null) };
    });
return msg;`),
    ret(),
  ]);
}

// ==============================================================================
// タブ3: データ準備（起動時・初期化ボタン）
// ==============================================================================
{
  const z = tab("データ準備（完成品）", "起動時にデータがなければデモデータを入れる。「デモデータに戻す」で全部消して入れ直す。");
  chain(z, 40, [comment(`データはグローバルコンテキストの "${KEY}"（サイドバーの「コンテキストデータ」で見られる）`)]);

  const [, , has] = chain(z, 100, [inject("起動時に1回", true), readDb(),
    sw("データはある？", "db", [isNull, otherwise])]);
  const [make, , done] = chain(z, 100, [
    fn("デモデータを作る", `// 2025-11-10 から 2026-11-10 までの1年分の動きを作る（分析ソフトのテスト用）。
// 乱数は種を決めてあるので、何度作り直しても同じデータになる。
// 在庫は登録・入庫・出庫・削除を積み上げた数と合う（CSV の変動数量を部品ごとに足すと今の在庫になる）。
const START = "2025-11-10", END = "2026-11-10";

// (社員ID, 氏名, よみ, 部署)
const EMPLOYEES = [
    ["1001", "山田太郎", "やまだたろう", "製造部"],
    ["1002", "相田健司", "あいだけんじ", "製造部"],
    ["1003", "佐々木徹", "ささきとおる", "製造部"],
    ["1004", "田中次郎", "たなかじろう", "製造部"],
    ["1005", "渡辺健一", "わたなべけんいち", "製造部"],
    ["2001", "木村拓哉", "きむらたくや", "開発部"],
    ["2002", "佐藤花子", "さとうはなこ", "開発部"],
    ["2003", "高橋涼介", "たかはしりょうすけ", "開発部"],
    ["2004", "本田翼", "ほんだつばさ", "開発部"],
    ["3001", "鈴木一郎", "すずきいちろう", "資材課"],
    ["3002", "斉藤和夫", "さいとうかずお", "資材課"],
    ["3003", "中村誠", "なかむらまこと", "資材課"],
    ["4001", "伊藤美咲", "いとうみさき", "品質管理部"],
    ["4002", "加藤進", "かとうすすむ", "品質管理部"],
    ["4003", "吉田裕子", "よしだゆうこ", "品質管理部"],
    ["5001", "小林正雄", "こばやしまさお", "設備保全課"],
    ["5002", "松本大樹", "まつもとだいき", "設備保全課"],
];
// (品番, 品名, 保管場所, 初期在庫, 発注点, 使用部署, 単価, 1日に出庫する回数の目安, 納期（日）, 1回の発注数, 登録日)
// 発注数が0の部品は発注しない。登録日がなければ START に登録する
const PARTS = [
    ["AB-1234", "近接センサー", "A", 8, 3, "製造部、設備保全課", 3200, 0.35, 7, 8],
    ["AB-1234", "近接センサー", "部品棚", 4, 1, "製造部、設備保全課", 3200, 0.12, 7, 4],
    ["CD-2040", "リレー", "B", 15, 4, "製造部、開発部", 850, 0.8, 5, 15],
    ["EF-3050", "ヒューズ", "C", 40, 10, "設備保全課", 120, 1.6, 4, 40],
    ["EF-3050", "ヒューズ", "A", 12, 4, "設備保全課", 120, 0.5, 4, 12],
    ["GH-4060", "ベアリング", "D", 10, 3, "製造部、設備保全課", 1500, 0.45, 6, 8],
    ["JK-5070", "エア継手", "E", 25, 6, "製造部", 680, 1.0, 6, 25],
    ["LM-6080", "押しボタン", "F", 10, 2, "開発部、品質管理部", 450, 0.4, 7, 8],
    ["NP-7010", "ノイズフィルタ", "A", 6, 2, "開発部", 2400, 0.18, 10, 5],
    ["QR-8020", "ソレノイドバルブ", "B", 6, 2, "製造部、設備保全課", 5800, 0.2, 14, 5],
    ["ST-9030", "タイミングベルト", "D", 6, 2, "設備保全課", 2100, 0.16, 10, 4],
    ["UV-1140", "リミットスイッチ", "F", 12, 3, "製造部、設備保全課", 1800, 0.4, 7, 10],
    ["WX-2250", "パイロットランプ", "F", 15, 4, "開発部、品質管理部", 380, 0.55, 5, 15],
    ["YZ-3360", "端子台", "C", 25, 6, "開発部、製造部", 260, 1.0, 5, 25],
    ["KL-4470", "エアシリンダー", "E", 4, 1, "製造部", 12800, 0.08, 21, 3],
    ["PQ-5580", "温度センサー", "部品棚", 6, 2, "品質管理部、開発部", 4500, 0.18, 10, 5],
    ["RS-6690", "通信ケーブル 5m", "部品棚", 20, 5, "開発部、品質管理部", 980, 0.7, 5, 20],
    ["TU-7700", "Oリング", "E", 60, 15, "製造部、設備保全課", 40, 2.2, 5, 60],
    ["TU-7700", "Oリング", "部品棚", 20, 5, "製造部、設備保全課", 40, 0.6, 5, 20],
    ["MN-9920", "電源ユニット", "部品棚", 4, 1, "開発部、設備保全課", 8600, 0.1, 14, 3, "2026-08-03"],
    ["XX-0010", "旧型トグルスイッチ", "F", 30, 0, "製造部", 520, 0.08, 0, 0],
];
// 部品の編集: (日付, 品番, 保管場所, 担当者ID, 変える値)
const CHANGES = [
    ["2026-06-10", "TU-7700", "E", "3003", { reorder_point: 20 }],
    ["2026-07-15", "LM-6080", "F", "3001", { reorder_point: 3 }],
    ["2026-09-01", "JK-5070", "E", "3002", { unit_price: 720, departments: "製造部、設備保全課" }],
    ["2026-10-06", "CD-2040", "B", "3001", { name: "リレー（24V）" }],
];
// 部品の削除: (日付, 品番, 保管場所, 担当者ID)
const DELETES = [["2026-09-30", "XX-0010", "F", "3002"]];

// 決まった種の乱数（mulberry32）
let seed = 20261111;
const rnd = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
// 月ごとの忙しさ（年末年始・お盆は少なく、年度末は多い）
const BUSY = { "01": 0.8, "03": 1.3, "08": 0.6, "12": 0.8 };
const pick = a => a[Math.floor(rnd() * a.length)];
const poisson = m => { let k = 0, p = Math.exp(-m), s = p; const u = rnd(); while (u > s) { k++; p *= m / k; s += p; } return k; };

const p2 = n => String(n).padStart(2, "0");
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isWorkday = s => { const w = new Date(s + "T00:00:00Z").getUTCDay(); return w !== 0 && w !== 6; };
const workdayFrom = s => { while (!isWorkday(s)) s = addDays(s, 1); return s; };
const time = (h1, h2) => { const m = h1 * 60 + Math.floor(rnd() * (h2 - h1) * 60); return p2(Math.floor(m / 60)) + ":" + p2(m % 60); };

const db = {
    employees: EMPLOYEES.map(([id, name, kana, department]) => ({ id, name, kana, department })),
    parts: [],
    orders: [],
    history: [],
    seq: { order: 0, history: 0 },
};
const emp = id => db.employees.find(e => e.id === id);
const STAFF = db.employees.filter(e => e.department === "資材課");
const findPart = (id, location) => db.parts.find(p => p.id === id && p.location === location);
const rows = [];
const log = (ts, kind, part, e, f) => rows.push(Object.assign({
    ts, kind, part_id: part.id, location: part.location, part_name: part.name, quantity: 0,
    order_id: null, unit_price: null, reorder_point: null,
    worker_id: e.id, worker_name: e.name, department: e.department, note: "",
}, f));

// 日ごとの予定（発注・入庫・単価・編集・削除）
const plan = {};
const later = (date, t, run) => { (plan[date] = plan[date] || []).push({ t, run }); };
const specs = PARTS.map(a => ({ id: a[0], name: a[1], location: a[2], stock: a[3], reorder_point: a[4], departments: a[5],
    unit_price: a[6], rate: a[7], lead: a[8], lot: a[9], from: a[10] || START, ordering: false }));

// 登録
specs.forEach((s, i) => later(workdayFrom(s.from), "08:" + p2(30 + i), ts => {
    const part = { id: s.id, name: s.name, location: s.location, stock: s.stock, reorder_point: s.reorder_point,
        departments: s.departments, unit_price: s.unit_price };
    db.parts.push(part);
    log(ts, "登録", part, pick(STAFF), { quantity: part.stock, unit_price: part.unit_price, reorder_point: part.reorder_point });
}));
// 編集（品名は同じ品番のすべての保管場所でそろえる）
const LABEL = { name: "品名", reorder_point: "発注点", unit_price: "単価", departments: "使用部署" };
for (const [date, id, location, eid, next] of CHANGES) later(date, "13:" + p2(Math.floor(rnd() * 60)), ts => {
    const part = findPart(id, location);
    const note = Object.keys(next).filter(k => part[k] !== next[k]).map(k => LABEL[k] + " " + part[k] + " → " + next[k]).join("、");
    if (next.name) for (const x of db.parts) if (x.id === id) x.name = next.name;
    Object.assign(part, next);
    log(ts, "変更", part, emp(eid), { unit_price: part.unit_price, reorder_point: part.reorder_point, note });
});
// 削除（消えた在庫を数量に）
for (const [date, id, location, eid] of DELETES) later(date, "16:" + p2(Math.floor(rnd() * 60)), ts => {
    const part = findPart(id, location);
    log(ts, "削除", part, emp(eid), { quantity: part.stock, unit_price: part.unit_price, reorder_point: part.reorder_point });
    db.parts = db.parts.filter(x => x !== part);
});

// 発注 → 入庫 → （単価が未確定なら）あとから単価
function order(s, date) {
    later(date, time(9, 11), ts => {
        const part = findPart(s.id, s.location);
        const e = pick(STAFF);
        const price = rnd() < 0.12 ? null : part.unit_price;  // ときどき単価未確定で発注
        const o = {
            id: ++db.seq.order, part_id: part.id, location: part.location, quantity: s.lot,
            orderer_id: e.id, ordered_date: date, expected_date: addDays(date, s.lead),
            unit_price: price, status: "入荷待ち", received_date: null, received_qty: null, receiver_id: null,
        };
        db.orders.push(o);
        log(ts, "発注", part, e, { quantity: o.quantity, order_id: o.id, unit_price: price });
        const arrive = workdayFrom(addDays(date, Math.max(1, s.lead + Math.round((rnd() - 0.35) * 4))));
        if (arrive <= END) receive(s, o, arrive);
    });
}
function receive(s, o, date) {
    later(date, time(10, 16), ts => {
        const part = findPart(s.id, s.location);
        const e = pick(STAFF);
        const r = rnd();
        // たまに不足・超過
        const qty = r < 0.08 && o.quantity > 1 ? o.quantity - 1 - Math.floor(rnd() * Math.min(2, o.quantity - 1))
            : r < 0.12 ? o.quantity + 1 + Math.floor(rnd() * 2) : o.quantity;
        let price;
        if (o.unit_price == null) price = rnd() < 0.5 ? null : part.unit_price;
        else if (rnd() < 0.07) price = Math.max(10, Math.round(o.unit_price * (1 + pick([-0.08, -0.05, 0.05, 0.1])) / 10) * 10);
        else price = o.unit_price;
        const ordered = o.unit_price;
        part.stock += qty;
        Object.assign(o, { status: "入荷済", received_date: date, received_qty: qty, receiver_id: e.id, unit_price: price });
        if (price !== null) part.unit_price = price;
        const yen = n => n.toLocaleString("ja-JP") + "円";
        const note = price === null ? "単価未確定のまま入庫"
            : (ordered != null && ordered !== price ? "発注時 " + yen(ordered) + " → 入庫時 " + yen(price) : "");
        log(ts, "入庫", part, e, { quantity: qty, order_id: o.id, unit_price: price, note });
        s.ordering = false;
        if (price === null) {
            const d = workdayFrom(addDays(date, 2 + Math.floor(rnd() * 5)));
            if (d <= END) fixPrice(s, o, d);
        }
    });
}
function fixPrice(s, o, date) {
    later(date, time(14, 17), ts => {
        const part = findPart(s.id, s.location) || { id: o.part_id, location: o.location, name: s.name };
        o.unit_price = part.unit_price != null ? part.unit_price : s.unit_price;
        const newer = db.orders.some(x => x.part_id === o.part_id && x.location === o.location && x.id > o.id && x.unit_price != null);
        if (!newer) part.unit_price = o.unit_price;
        log(ts, "単価", part, pick(STAFF), { order_id: o.id, unit_price: o.unit_price, note: "単価未確定だった発注にあとから入力" });
    });
}

// 1日ずつ進める（土日は動かない）
for (let day = START; day <= END; day = addDays(day, 1)) {
    if (!isWorkday(day)) continue;
    const acts = (plan[day] || []).slice();
    // 出庫（その日にある部品だけ。在庫が足りなければ出庫できないので行は残らない）
    for (const s of specs) {
        if (s.from > day) continue;
        const n = poisson(s.rate * (BUSY[day.slice(5, 7)] || 1));
        for (let i = 0; i < n; i++) {
            const q = 1 + poisson(s.lot >= 20 ? 3 : 0.4);
            acts.push({ t: time(8, 18), run: ts => {
                const part = findPart(s.id, s.location);
                if (!part || part.stock < q) return;
                const depts = part.departments.split("、");
                const e = pick(db.employees.filter(x => depts.includes(x.department)));
                part.stock -= q;
                log(ts, "出庫", part, e, { quantity: q, unit_price: part.unit_price });
            } });
        }
    }
    acts.sort((a, b) => a.t.localeCompare(b.t));
    for (const a of acts) a.run(day + " " + a.t);
    // 発注点を下回ったら、次の営業日に発注する
    for (const s of specs) {
        const part = findPart(s.id, s.location);
        if (!part || s.lot === 0 || s.ordering || part.stock > part.reorder_point) continue;
        const d = workdayFrom(addDays(day, 1));
        if (d > END) continue;
        s.ordering = true;
        order(s, d);
    }
}

rows.sort((a, b) => a.ts.localeCompare(b.ts));
db.history = rows.map(r => Object.assign({ id: ++db.seq.history }, r));
msg.db = db;
return msg;`),
    saveDb(),
    change("完了", [set("payload", "デモデータを入れました")]),
    debug("データ準備"),
  ], 120 + 3 * X);
  wire(has, make, 0);
  const [keep] = chain(z, 160, [change("そのまま使う", [set("payload", "データあり（そのまま使う）")])], 120 + 3 * X);
  wire(has, keep, 1);
  keep.wires = [[done.wires[0][0]]];

  // 手で押す初期化ボタン
  const [reset] = chain(z, 220, [inject("デモデータに戻す", false)]);
  wire(reset, make);
}

// ==============================================================================
// タブ4: 参照API
// ==============================================================================
{
  const z = tab("参照API（完成品）", "画面が一覧や詳細を取りに来る GET の API。");
  chain(z, 40, [comment("GET の API（画面からの読み込み）", "部品は品番と保管場所の組み合わせで1件。同じ品番がほかの保管場所にもあることがある。")]);

  chain(z, 100, [httpIn("get", "/api/employees"), readDb(),
    fn("よみ順に並べて部署と返す", `const employees = msg.db.employees
    .slice().sort((a, b) => a.kana.localeCompare(b.kana, "ja"))
    .map(e => ({ id: e.id, name: e.name, kana: e.kana, department: e.department }));
msg.payload = { departments: ${JSON.stringify(DEPARTMENTS)}, employees };
return msg;`),
    httpRes()]);

  chain(z, 160, [httpIn("get", "/api/locations"),
    change("保管場所一覧", [set("payload", JSON.stringify(LOCATIONS), "json")]),
    httpRes()]);

  chain(z, 220, [httpIn("get", "/api/parts"), readDb(),
    fn("品番・品名で探す", `const q = (msg.req.query.q || "").trim().toLowerCase();
msg.payload = msg.db.parts
    .filter(p => p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q))
    .sort((a, b) => a.id.localeCompare(b.id) || a.location.localeCompare(b.location));
return msg;`),
    call("部品に状態を付ける", PART_STATE),
    httpRes()]);

  const [, , , found] = chain(z, 280, [httpIn("get", "/api/parts/:id"), readDb(),
    fn("品番と保管場所で1件探す", `// ?location= で保管場所を指定する。なければ、その品番の最初の1件
const loc = msg.req.query.location;
msg.payload = msg.db.parts.find(p => p.id === msg.req.params.id && (loc === undefined || p.location === loc)) || null;
return msg;`),
    sw("見つかった？", "payload", [isNull, otherwise])]);
  const [res1] = chain(z, 300, [call("部品に状態を付ける", PART_STATE), httpRes()], 120 + 4 * X);
  const [notFound] = chain(z, 340, [errorRes("部品なし", 404, `"部品が見つかりません"`)], 120 + 4 * X);
  found.wires = [[notFound.id], [res1.id]];
  notFound.wires = [[res1.wires[0][0]]];

  chain(z, 400, [httpIn("get", "/api/orders/unordered"), readDb(),
    change("全部品", [set("payload", "db.parts", "msg")]),
    call("部品に状態を付ける", PART_STATE),
    fn("未発注だけ・要発注を先頭", `msg.payload = msg.payload
    .filter(p => p.waiting_order === null)
    .sort((a, b) => (b.below_point - a.below_point) || a.id.localeCompare(b.id) || a.location.localeCompare(b.location));
return msg;`),
    httpRes()]);

  chain(z, 460, [httpIn("get", "/api/orders/waiting"), readDb(),
    fn("入荷待ちに品名・発注者を付ける", `const db = msg.db;
const list = [];
for (const o of db.orders) {
    if (o.status !== "入荷待ち") continue;
    const p = db.parts.find(p => p.id === o.part_id && p.location === o.location);
    if (!p) continue;  // 部品がなければ出さない
    const e = db.employees.find(e => e.id === o.orderer_id);
    // 単価は発注ごとの値。null は未確定（部品の最新単価では埋めない）
    list.push({ ...o, part_name: p.name, stock: p.stock, orderer_name: e ? e.name : "（削除された社員）" });
}
// 入荷予定日の早い順。未定は最後
const due = o => o.expected_date || "9999-99-99";
msg.payload = list.sort((a, b) => due(a).localeCompare(due(b)) || a.id - b.id);
return msg;`),
    httpRes()]);

  chain(z, 520, [httpIn("get", "/api/orders/unpriced"), readDb(),
    fn("単価未確定の発注に品名を付ける", `// 単価が決まっていない発注（入荷待ち・入荷済の両方）。発注管理の「単価未確定」タブであとから単価を入れる
const db = msg.db;
msg.payload = db.orders
    .filter(o => o.unit_price == null)
    .map(o => {
        const p = db.parts.find(p => p.id === o.part_id && p.location === o.location);
        const e = db.employees.find(e => e.id === o.orderer_id);
        return { ...o, part_name: p ? p.name : "（削除された部品）", orderer_name: e ? e.name : "（削除された社員）" };
    })
    .sort((a, b) => a.id - b.id);
return msg;`),
    httpRes()]);

  chain(z, 580, [httpIn("get", "/api/history"), readDb(),
    call("履歴一覧を作る", HISTORY_LIST),
    fn("新しい200件", `msg.payload = msg.payload.slice(0, 200);
return msg;`),
    httpRes()]);

  chain(z, 640, [httpIn("get", "/download/history.csv"), readDb(),
    call("履歴一覧を作る", HISTORY_LIST),
    fn("CSVにする", `const cell = v => {
    const s = String(v ?? "");
    return /[",\\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
// 変動数量は在庫の増減（入庫・登録はプラス、出庫はマイナス、発注・単価・変更・削除は在庫が動かないので0）
// 数字はすべて独立した列にする（Excel で集計できるように）。備考は数字の列で表せない事情だけ
// 種別は CSV だけ読みやすい名前にする（データの中は短い名前のまま。画面もそのまま）
const KIND = { "登録": "部品登録", "変更": "部品情報変更", "削除": "部品削除", "単価": "単価確定" };
const orders = new Map(msg.db.orders.map(o => [o.id, o]));
const out = v => v == null ? "" : v;
const row = r => {
    const o = r.order_id != null ? orders.get(r.order_id) : null;
    // 変動数量は在庫の増減（入庫・登録はプラス、出庫・削除はマイナス、ほかは0）。合計すると在庫の増減になる
    const change = ["出庫", "削除"].includes(r.kind) ? -r.quantity : (["入庫", "登録"].includes(r.kind) ? r.quantity : 0);
    // 発注数: 発注の行と、その発注を入庫した行
    const ordered = r.kind === "発注" ? r.quantity : (r.kind === "入庫" && o ? o.quantity : null);
    // 過不足: 入庫の行だけ（入荷数 − 発注数。マイナスは不足）
    const diff = r.kind === "入庫" && o ? r.quantity - o.quantity : null;
    // 単価: 発注の行は発注のときの単価（未確定ならあとで入った単価）、入庫の行は入庫で決まった単価、ほかはその行の単価
    const price = r.kind === "発注" ? (r.unit_price ?? (o ? o.unit_price : null))
        : r.kind === "入庫" ? (o ? o.unit_price : r.unit_price) : r.unit_price;
    // 金額 = 単価 × 数（発注は発注数、入庫・出庫・登録は動いた数）
    const qty = r.kind === "発注" ? r.quantity : (["入庫", "出庫", "登録"].includes(r.kind) ? r.quantity : null);
    const amount = price != null && qty != null ? price * qty : null;
    const due = r.kind === "発注" && o ? o.expected_date : null;
    return [r.ts, KIND[r.kind] || r.kind, out(r.order_id), r.part_id, r.part_name, r.location, change, out(ordered), out(diff),
        out(price), out(amount), out(r.reorder_point), out(due), r.worker_name, r.department, r.note];
};
const lines = [["日時", "種別", "発注ID", "品番", "品名", "保管場所", "変動数量", "発注数", "過不足", "単価（円）", "金額（円）",
    "発注点", "入荷予定日", "作業者名", "使用部署", "備考"]];
for (const r of msg.payload) lines.push(row(r));
// Excel で文字化けしないよう BOM を付ける
msg.payload = "\\ufeff" + lines.map(l => l.map(cell).join(",")).join("\\r\\n") + "\\r\\n";
msg.headers = {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": "attachment; filename=history.csv",
};
return msg;`),
    httpRes()]);

  httpCatch(z, 720);
}

// ==============================================================================
// タブ5: 登録API（部品登録・発注・入庫・あとから単価）
// ==============================================================================
{
  const z = tab("登録API（完成品）", "画面からの登録（POST）。入力を確かめ、だめなときは理由を返す。");

  // ---- 部品登録 ----
  chain(z, 40, [comment("部品登録 POST /api/parts", "品番と保管場所の組み合わせが同じ部品は登録できない。同じ品番を別の保管場所に登録するときは品名をそろえる。")]);
  postApi(z, 100, "/api/parts", "部品の値を確かめる", `const d = msg.payload;
const db = msg.db;
const part = {
    id: String(d.part_id || "").trim(),
    name: String(d.name || "").trim(),
    location: String(d.location || "").trim(),
    stock: blank(d.stock) ? 0 : Number(d.stock),
    reorder_point: blank(d.reorder_point) ? 0 : Number(d.reorder_point),
    departments: String(d.departments || "").trim(),
    unit_price: Number(d.unit_price),  // 円（登録時の入庫価格）
    weight_enabled: d.weight_enabled === true,  // はかりで重さを量る部品か（1つだけ）
    unit_weight: d.weight_enabled === true ? Number(d.unit_weight) : null,  // 1個当たりの重量（g）
};
msg.part = part;
msg.employee_id = d.employee_id;
// 品番は URL と QR に入るので、空白と / \\ ? # % , は使えない（, は QR の区切り）
if (!part.id) return ng(400, "品番を入力してください");
if (part.id.length > 40 || /[\\s\\/\\\\?#%,]/.test(part.id)) return ng(400, "品番は40文字以内で、空白と / \\\\ ? # % , は使えません");
if (!part.name) return ng(400, "品名を入力してください");
if (!${JSON.stringify(LOCATIONS)}.includes(part.location)) return ng(400, "保管場所を選んでください");
if (!isInt(part.stock, 0) || !isInt(part.reorder_point, 0)) return ng(400, "初期在庫と発注点は0以上の整数で入力してください");
if (!isInt(d.unit_price, 0)) return ng(400, "単価を0以上の整数（円）で入力してください");
if (!db.employees.some(e => e.id === d.employee_id)) return ng(400, "登録担当者を選んでください");
if (part.weight_enabled && !isWeight(d.unit_weight)) return ng(400, "1個当たりの重量を0より大きい数値（g）で入力してください");
if (db.parts.some(p => p.id === part.id && p.location === part.location))
    return ng(409, "品番 " + part.id + "（保管場所 " + part.location + "）は登録済みです");
const same = db.parts.find(p => p.id === part.id);
if (same && same.name !== part.name)
    return ng(400, "品番 " + part.id + " は「" + same.name + "」で登録済みです。品名をそろえてください");
return msg;`, [
    fn("部品を足す", `msg.db.parts.push(msg.part);
// はかりは1台なので、重量管理の部品は1つだけ。ほかの部品の重量管理は外す
if (msg.part.weight_enabled) {
    const off = msg.db.parts.filter(x => x !== msg.part && x.weight_enabled === true);
    off.forEach(x => { x.weight_enabled = false; });
    if (off.length) msg.extra = "。重量管理を " + off.map(x => x.name + "（" + x.id + "・" + x.location + "）").join("、") + " から切り替えました";
}
return msg;`),
    change("履歴の値", [set("history", `{
  "kind": "登録", "part_id": part.id, "location": part.location, "quantity": part.stock, "unit_price": part.unit_price,
  "reorder_point": part.reorder_point, "employee_id": employee_id, "note": ""
}`, "jsonata")]),
    call("履歴に残す", ADD_HISTORY),
    saveDb(),
    change("登録した部品", [set("payload", "part", "msg")]),
    call("部品に状態を付ける", PART_STATE),
    change("応答", [
      set("statusCode", "201", "num"),
      set("payload", `{ "status": "ok", "message": payload.name & "（" & payload.id & "・保管場所 " & payload.location & "）を登録しました" & extra, "part": payload }`, "jsonata"),
    ]),
    httpRes(),
  ]);

  // ---- 発注 ----
  chain(z, 200, [comment("発注結果の登録 POST /api/orders", "必須は発注担当者・発注数量・発注日。単価と入荷予定日は空でもよい（単価は null ＝未確定）。")]);
  postApi(z, 260, "/api/orders", "発注の値を確かめる", `const d = msg.payload;
const db = msg.db;
msg.part = db.parts.find(p => p.id === d.part_id && p.location === d.location) || null;
if (!msg.part) return ng(404, "部品 " + d.part_id + "（保管場所 " + d.location + "）が見つかりません");
if (!db.employees.some(e => e.id === d.employee_id)) return ng(400, "発注担当者を選んでください");
if (!isInt(d.quantity, 1)) return ng(400, "発注数量を1以上の整数で入力してください");
if (!isDate(d.ordered_date)) return ng(400, "発注日を入力してください");
if (!blank(d.unit_price) && !isInt(d.unit_price, 0)) return ng(400, "単価は0以上の整数（円）で入力してください（未確定なら空欄）");
if (!blank(d.expected_date) && !isDate(d.expected_date)) return ng(400, "入荷予定日の形が正しくありません");
msg.unit_price = blank(d.unit_price) ? null : Number(d.unit_price);
msg.expected_date = blank(d.expected_date) ? null : d.expected_date;
return msg;`, [
    fn("発注を足す", `const d = msg.payload;
const db = msg.db;
// 発注にはその時の単価を残す。単価が決まっていれば、部品の最新単価も更新する
if (msg.unit_price !== null) msg.part.unit_price = msg.unit_price;
db.orders.push({
    id: ++db.seq.order, part_id: msg.part.id, location: msg.part.location, quantity: Number(d.quantity),
    orderer_id: d.employee_id, ordered_date: d.ordered_date, expected_date: msg.expected_date,
    unit_price: msg.unit_price,  // この発注の単価（円）。null は未確定
    status: "入荷待ち", received_date: null, received_qty: null, receiver_id: null,
});
msg.order_id = db.seq.order;
return msg;`),
    change("履歴の値", [set("history", `{
  "kind": "発注", "part_id": part.id, "location": part.location, "quantity": $number(payload.quantity),
  "order_id": order_id, "unit_price": unit_price,
  "employee_id": payload.employee_id, "note": ""
}`, "jsonata")]),
    call("履歴に残す", ADD_HISTORY),
    saveDb(),
    change("応答", [set("payload", JSON.stringify({ status: "ok", message: "発注結果を保存しました（入荷待ちへ移動）" }), "json")]),
    httpRes(),
  ]);

  // ---- 入庫 ----
  chain(z, 360, [comment("入庫登録 POST /api/checkin（在庫を足す → 発注を入荷済に → 履歴）",
    "必須は入庫担当者・実入荷日・入荷数量。単価は空なら未確定のまま残し、発注管理の「単価未確定」からあとで入れる。")]);
  postApi(z, 420, "/api/checkin", "入庫の値を確かめる", `const d = msg.payload;
const db = msg.db;
msg.order = db.orders.find(o => o.id === Number(d.order_id)) || null;
if (!msg.order) return ng(404, "発注ID " + d.order_id + " が見つかりません");
if (msg.order.status !== "入荷待ち") return ng(409, "発注ID " + d.order_id + " は入庫済みです");
msg.part = db.parts.find(p => p.id === msg.order.part_id && p.location === msg.order.location) || null;
if (!msg.part) return ng(404, "発注ID " + d.order_id + " の部品が見つかりません");
if (!db.employees.some(e => e.id === d.employee_id)) return ng(400, "入庫担当者を設定してください");
if (!isDate(d.received_date)) return ng(400, "実入荷日を入力してください");
if (!isInt(d.quantity, 1)) return ng(400, "入荷数量を1以上の整数で入力してください");
if (!blank(d.unit_price) && !isInt(d.unit_price, 0)) return ng(400, "単価は0以上の整数（円）で入力してください");
msg.unit_price = blank(d.unit_price) ? null : Number(d.unit_price);
return msg;`, [
    fn("在庫を足して入荷済にする", `const d = msg.payload;
const qty = Number(d.quantity);
msg.part.stock += qty;
const ordered = msg.order.unit_price;  // 発注のときの単価（入庫の単価で上書きする前に取っておく）
Object.assign(msg.order, { status: "入荷済", received_date: d.received_date, received_qty: qty, receiver_id: d.employee_id,
    unit_price: msg.unit_price });
// 単価が決まっていれば、部品の最新単価も更新する
if (msg.unit_price !== null) msg.part.unit_price = msg.unit_price;
// 発注数量と違うときだけ差を書く（足りない分は入荷待ちに残さない）
const diff = qty - msg.order.quantity;
msg.diff_note = diff === 0 ? "" :
    "（発注 " + msg.order.quantity + "個に対し " + qty + "個、" + Math.abs(diff) + "個" + (diff < 0 ? "不足" : "超過") + "）";
// 備考は数字の列で表せない事情だけ（単価が未確定のまま入庫した、発注のときと単価が変わった）
const yen = n => n.toLocaleString("ja-JP") + "円";
msg.note = msg.unit_price === null ? "単価未確定のまま入庫"
    : (ordered != null && ordered !== msg.unit_price ? "発注時 " + yen(ordered) + " → 入庫時 " + yen(msg.unit_price) : "");
return msg;`),
    change("履歴の値", [set("history", `{
  "kind": "入庫", "part_id": part.id, "location": part.location, "quantity": $number(payload.quantity),
  "order_id": order.id, "unit_price": unit_price,
  "employee_id": payload.employee_id,
  "date": payload.received_date, "note": note
}`, "jsonata")]),
    call("履歴に残す", ADD_HISTORY),
    saveDb(),
    change("応答", [set("payload",
      `{ "status": "ok", "message": part.name & " を " & payload.quantity & "個 入庫しました" & diff_note & (unit_price = null ? "。単価は未確定です（発注管理の「単価未確定」から入力できます）" : ""), "stock": part.stock }`, "jsonata")]),
    httpRes(),
  ]);

  // ---- あとから単価 ----
  chain(z, 520, [comment("あとから単価を入れる POST /api/orders/price", "単価が未確定（null）の発注に単価を入れる。これより新しい発注に単価がなければ、部品の最新単価も更新する。")]);
  postApi(z, 580, "/api/orders/price", "単価の値を確かめる", `const d = msg.payload;
const db = msg.db;
msg.order = db.orders.find(o => o.id === Number(d.order_id)) || null;
if (!msg.order) return ng(404, "発注ID " + d.order_id + " が見つかりません");
if (msg.order.unit_price != null) return ng(409, "発注ID " + d.order_id + " の単価は入力済みです");
if (!db.employees.some(e => e.id === d.employee_id)) return ng(400, "入力担当者を選んでください");
if (!isInt(d.unit_price, 0)) return ng(400, "単価を0以上の整数（円）で入力してください");
msg.part = db.parts.find(p => p.id === msg.order.part_id && p.location === msg.order.location) || null;
return msg;`, [
    fn("単価を入れる", `const db = msg.db;
const o = msg.order;
o.unit_price = Number(msg.payload.unit_price);
const newer = db.orders.some(x => x.part_id === o.part_id && x.location === o.location && x.id > o.id && x.unit_price != null);
if (msg.part && !newer) msg.part.unit_price = o.unit_price;
return msg;`),
    change("履歴の値", [set("history", `{
  "kind": "単価", "part_id": order.part_id, "location": order.location, "quantity": 0,
  "order_id": order.id, "unit_price": order.unit_price, "employee_id": payload.employee_id,
  "note": "単価未確定だった発注にあとから入力"
}`, "jsonata")]),
    call("履歴に残す", ADD_HISTORY),
    saveDb(),
    change("応答", [set("payload",
      `{ "status": "ok", "message": "発注ID " & order.id & " の単価を " & $formatNumber(order.unit_price, "#,##0") & "円にしました" }`, "jsonata")]),
    httpRes(),
  ]);

  httpCatch(z, 680);
}

// ==============================================================================
// タブ5b: 管理API（部品の編集・削除、社員の追加・編集・削除）
// ==============================================================================
{
  const z = tab("管理API（完成品）", "管理ページからの変更（POST）。ログインはないので、社内 LAN の誰でも使える。");

  // ---- 部品の編集 ----
  chain(z, 40, [comment("部品の編集 POST /api/parts/update",
    "直せるのは品名・発注点・単価（最新単価）・使用部署。品番と保管場所は部品を見分ける組み合わせなので直さない。\n" +
    "品名は同じ品番のすべての保管場所でそろえる。変えた内容を履歴（種別「変更」）に残す。\n" +
    "重量管理（weight_enabled、unit_weight）も直せる。重量管理にできる部品は1つだけで、ほかの部品の重量管理は外れる。")]);
  postApi(z, 100, "/api/parts/update", "編集の値を確かめる", `const d = msg.payload;
const db = msg.db;
const p = db.parts.find(p => p.id === d.part_id && p.location === d.location);
if (!p) return ng(404, "部品 " + d.part_id + "（保管場所 " + d.location + "）が見つかりません");
if (!db.employees.some(e => e.id === d.employee_id)) return ng(400, "担当者を選んでください");
const name = String(d.name || "").trim();
const departments = String(d.departments || "").trim();
if (!name) return ng(400, "品名を入力してください");
if (!isInt(d.reorder_point, 0)) return ng(400, "発注点を0以上の整数で入力してください");
if (!isInt(d.unit_price, 0)) return ng(400, "単価を0以上の整数（円）で入力してください");
// 重量管理: 送られてこなければ今のまま。外したときも1個当たりの重量は残す
const wOn = d.weight_enabled === undefined ? p.weight_enabled === true : d.weight_enabled === true;
const wUnit = wOn && d.unit_weight !== undefined ? d.unit_weight : (p.unit_weight ?? null);
if (wOn && !isWeight(wUnit)) return ng(400, "1個当たりの重量を0より大きい数値（g）で入力してください");
const next = { name, reorder_point: Number(d.reorder_point), unit_price: Number(d.unit_price), departments,
    weight_enabled: wOn, unit_weight: wUnit === null ? null : Number(wUnit) };
// 前からある部品には重量の項目がないので、比べる前に形をそろえる
const cur = { ...p, weight_enabled: p.weight_enabled === true, unit_weight: p.unit_weight ?? null };
const label = { name: "品名", reorder_point: "発注点", unit_price: "単価", departments: "使用部署",
    weight_enabled: "重量管理", unit_weight: "1個当たりの重量" };
const show = (k, v) => k === "weight_enabled" ? (v ? "有効" : "無効") : v === null || v === undefined ? "なし" : k === "unit_weight" ? v + "g" : v;
const changes = Object.keys(next).filter(k => cur[k] !== next[k])
    .map(k => label[k] + " " + show(k, cur[k]) + " → " + show(k, next[k]));
if (changes.length === 0) return ng(400, "変更がありません");
msg.part = p;
msg.next = next;
msg.note = changes.join("、");
return msg;`, [
    fn("部品を直す", `const p = msg.part;
if (msg.next.name !== p.name) {
    for (const x of msg.db.parts) if (x.id === p.id) x.name = msg.next.name;
}
const weightChanged = (p.weight_enabled === true) !== msg.next.weight_enabled || (p.unit_weight ?? null) !== msg.next.unit_weight;
Object.assign(p, msg.next);
if (weightChanged) p.weight_alerted = false;  // 設定を変えたら、発注点の通知を出し直せるようにする
// はかりは1台なので、重量管理の部品は1つだけ。ほかの部品の重量管理は外す
if (p.weight_enabled) {
    const off = msg.db.parts.filter(x => x !== p && x.weight_enabled === true);
    off.forEach(x => { x.weight_enabled = false; });
    if (off.length) msg.extra = "。重量管理を " + off.map(x => x.name + "（" + x.id + "・" + x.location + "）").join("、") + " から切り替えました";
}
return msg;`),
    change("履歴の値", [set("history", `{
  "kind": "変更", "part_id": part.id, "location": part.location, "quantity": 0, "unit_price": part.unit_price,
  "reorder_point": part.reorder_point, "employee_id": payload.employee_id, "note": note
}`, "jsonata")]),
    call("履歴に残す", ADD_HISTORY),
    saveDb(),
    change("応答", [set("payload", `{ "status": "ok", "message": part.name & "（" & part.id & "・保管場所 " & part.location & "）を直しました（" & note & "）" & extra }`, "jsonata")]),
    httpRes(),
  ]);

  // ---- 部品の削除 ----
  chain(z, 200, [comment("部品の削除 POST /api/parts/delete",
    "入荷待ちの発注か、単価が未確定の発注がある部品は消せない。履歴は残す（種別「削除」、品名も残る）。")]);
  postApi(z, 260, "/api/parts/delete", "削除できるか確かめる", `const d = msg.payload;
const db = msg.db;
const p = db.parts.find(p => p.id === d.part_id && p.location === d.location);
if (!p) return ng(404, "部品 " + d.part_id + "（保管場所 " + d.location + "）が見つかりません");
if (!db.employees.some(e => e.id === d.employee_id)) return ng(400, "担当者を選んでください");
const mine = o => o.part_id === p.id && o.location === p.location;
if (db.orders.some(o => mine(o) && o.status === "入荷待ち")) return ng(409, "入荷待ちの発注があるので消せません。入庫が終わってから消してください");
if (db.orders.some(o => mine(o) && o.unit_price == null)) return ng(409, "単価が未確定の発注があるので消せません。単価を入れてから消してください");
msg.part = p;
return msg;`, [
    change("履歴の値", [set("history", `{
  "kind": "削除", "part_id": part.id, "location": part.location, "part_name": part.name, "quantity": part.stock,
  "unit_price": part.unit_price, "reorder_point": part.reorder_point, "employee_id": payload.employee_id, "note": ""
}`, "jsonata")]),
    call("履歴に残す", ADD_HISTORY),
    fn("部品を消す", `const p = msg.part;
msg.db.parts = msg.db.parts.filter(x => x !== p);
return msg;`),
    saveDb(),
    change("応答", [set("payload", `{ "status": "ok", "message": part.name & "（" & part.id & "・保管場所 " & part.location & "）を削除しました" }`, "jsonata")]),
    httpRes(),
  ]);

  // ---- 社員 ----
  chain(z, 360, [comment("社員の追加・編集・削除 POST /api/employees、/api/employees/update、/api/employees/delete",
    "社員QRには社員名が入り、M5 は社員名で社員を探すので、同じ名前の社員は登録できない（名前に , も使えない）。\n" +
    "社員を消しても、履歴には作業者名が残る。社員IDは直さない。")]);
  const EMP_CHECK = `const name = String(d.name || "").trim();
const kana = String(d.kana || "").trim();
const department = String(d.department || "").trim();
if (!name) return ng(400, "氏名を入力してください");
if (name.includes(",")) return ng(400, "氏名に , は使えません（QRの区切りのため）");
if (!kana) return ng(400, "よみを入力してください");
if (!${JSON.stringify(DEPARTMENTS)}.includes(department)) return ng(400, "部署を選んでください");
if (db.employees.some(e => e.name === name && e.id !== id))
    return ng(409, "「" + name + "」はすでにいます。社員QRは名前で見分けるので、同じ名前は登録できません");
msg.employee = { id, name, kana, department };`;
  postApi(z, 420, "/api/employees", "社員の値を確かめる", `const d = msg.payload;
const db = msg.db;
const id = String(d.id || "").trim();
if (!id) return ng(400, "社員IDを入力してください");
if (id.length > 20 || /[\\s\\/\\\\?#%,]/.test(id)) return ng(400, "社員IDは20文字以内で、空白と / \\\\ ? # % , は使えません");
if (db.employees.some(e => e.id === id)) return ng(409, "社員ID " + id + " はすでにあります");
${EMP_CHECK}
return msg;`, [
    fn("社員を足す", `msg.db.employees.push(msg.employee);
return msg;`),
    saveDb(),
    change("応答", [set("statusCode", "201", "num"),
      set("payload", `{ "status": "ok", "message": employee.name & "（" & employee.department & "）を登録しました" }`, "jsonata")]),
    httpRes(),
  ]);
  postApi(z, 500, "/api/employees/update", "社員の値を確かめる", `const d = msg.payload;
const db = msg.db;
const id = String(d.id || "");
if (!db.employees.some(e => e.id === id)) return ng(404, "社員ID " + id + " が見つかりません");
${EMP_CHECK}
return msg;`, [
    fn("社員を直す", `Object.assign(msg.db.employees.find(e => e.id === msg.employee.id), msg.employee);
return msg;`),
    saveDb(),
    change("応答", [set("payload", `{ "status": "ok", "message": employee.name & "（" & employee.department & "）を直しました" }`, "jsonata")]),
    httpRes(),
  ]);
  postApi(z, 580, "/api/employees/delete", "社員がいるか確かめる", `const d = msg.payload;
msg.employee = msg.db.employees.find(e => e.id === String(d.id || "")) || null;
if (!msg.employee) return ng(404, "社員ID " + d.id + " が見つかりません");
return msg;`, [
    fn("社員を消す", `msg.db.employees = msg.db.employees.filter(e => e !== msg.employee);
return msg;`),
    saveDb(),
    change("応答", [set("payload", `{ "status": "ok", "message": employee.name & " を削除しました" }`, "jsonata")]),
    httpRes(),
  ]);

  httpCatch(z, 680);
}

// ==============================================================================
// タブ6: 出庫（HTTP と MQTT で共通）
// ==============================================================================
{
  const z = tab("出庫（完成品）", "M5StickC からの出庫。HTTP と MQTT のどちらから来ても同じ流れで処理し、最後に返し先を分ける。");

  chain(z, 40, [comment("HTTP: POST /api/checkout（M5ダミー画面から）／ MQTT: degimonoTeamD/checkout → degimonoTeamD/status",
    "項目は part_id, quantity, emp_id（社員名か社員ID）, dept_id（部署名）。任意で location（保管場所）と device_id（M5 の台の名前）。\n" +
    "品番QRに保管場所を付けた形（品番,AB-1234,B）に備えて、part_id が \"AB-1234,B\" なら , の後ろを保管場所として読む。\n" +
    "同じ品番が複数の保管場所にあるのに保管場所がないときは、どれから減らすか決められないので出庫しない。\n" +
    "device_id があれば、結果は degimonoTeamD/status/<device_id> に返す（なければ degimonoTeamD/status）。発注点以下の知らせ degimonoTeamD/alert は全台に出す。")]);

  BROKER_ID = nid();
  nodes.push({
    id: BROKER_ID, type: "mqtt-broker", name: "公開ブローカー broker.emqx.io（完成品）", broker: "broker.emqx.io", port: "1883",
    clientid: "", autoConnect: true, usetls: false, protocolVersion: "4", keepalive: "60", cleansession: true,
    autoUnsubscribe: true, birthTopic: "", birthQos: "0", birthPayload: "", birthMsg: {},
    closeTopic: "", closeQos: "0", closePayload: "", closeMsg: {},
    willTopic: "", willQos: "0", willPayload: "", willMsg: {}, userProps: "", sessionExpiry: "",
  });

  // 受け口（HTTP と MQTT）→ 出庫の値を読む
  const [h] = chain(z, 140, [httpIn("post", "/api/checkout")]);
  const [m] = chain(z, 200, [{ type: "mqtt in", name: "", topic: "degimonoTeamD/checkout", qos: "0", datatype: "json",
    broker: BROKER_ID, nl: false, rap: true, rh: 0, inputs: 0 }]);
  const [read, , , judge] = chain(z, 170, [
    fn("出庫の値を読む", `const d = msg.payload;
let part_id = String(d.part_id || "").trim();
let location = String(d.location || "").trim();
const i = part_id.indexOf(",");  // "AB-1234,B" → 品番 AB-1234、保管場所 B
if (i >= 0) {
    if (!location) location = part_id.slice(i + 1).trim();
    part_id = part_id.slice(0, i).trim();
}
msg.data = {
    part_id,
    location,  // 空なら、品番が1か所にしかないときだけ出庫できる
    device_id: String(d.device_id || "").replace(/[^A-Za-z0-9_-]/g, ""),  // トピックに使うので英数字・_・- だけ
    quantity: Number(d.quantity) || 0,
    emp_id: String(d.emp_id || "").trim(),  // 社員QRには社員名が入るので、中身は社員名（社員IDでもよい）
    department: String(d.dept_id || "").trim(),  // 部署名
};
return msg;`),
    readDb(),
    fn("従業員と部品を探す", `const db = msg.db;
const d = msg.data;
// emp_id を社員IDとして探し、なければ社員名として探す
msg.employee = (d.emp_id && (db.employees.find(e => e.id === d.emp_id)
    || db.employees.find(e => e.name === d.emp_id))) || null;
const found = db.parts.filter(p => p.id === d.part_id && (!d.location || p.location === d.location));
msg.places = found.length > 1 ? found.map(p => p.location) : [];  // 保管場所が決められないとき、その候補
msg.part = found.length === 1 ? found[0] : null;
return msg;`),
    sw("出庫できる？", "part", [
      jsonataRule(`data.part_id = "" or data.quantity <= 0`),
      jsonataRule("employee = null"),
      jsonataRule("$count(places) > 0"),
      jsonataRule("part = null"),
      jsonataRule("part.stock < data.quantity"),
      otherwise,
    ]),
  ], 120 + X);
  wire(h, read);
  wire(m, read);

  // 出庫できるとき
  const ok = chain(z, 170, [
    fn("在庫を減らす", `msg.part.stock -= msg.data.quantity;
return msg;`),
    change("履歴の値", [set("history", `{
  "kind": "出庫", "part_id": part.id, "location": part.location, "quantity": data.quantity, "unit_price": part.unit_price,
  "employee_id": employee.id, "department": data.department
}`, "jsonata")]),
    call("履歴に残す", ADD_HISTORY),
    saveDb(),
    fn("結果を作る", `const p = msg.part;
const alert = p.stock <= p.reorder_point;
msg.statusCode = 200;
msg.payload = {
    status: "ok",
    message: p.name + " を " + msg.data.quantity + "個 出庫しました",
    part_id: p.id, location: p.location, part_name: p.name, stock: p.stock, reorder_point: p.reorder_point,
    alert,  // true: M5でアラート音とメッセージを出す
    alert_message: alert ? "在庫が発注点以下です。発注してください" : "",
};
return msg;`),
  ], 120 + 5 * X);

  // 出庫できないとき
  const [badInput] = chain(z, 240, [errorRes("入力の誤り", 400, `"part_id と 1以上の quantity が必要です"`)], 120 + 5 * X);
  const [noEmployee] = chain(z, 300, [errorRes("従業員なし", 404, `"従業員が見つかりません"`)], 120 + 5 * X);
  const [manyPlaces] = chain(z, 360, [errorRes("保管場所が決まらない", 409,
    `"品番 " & data.part_id & " は複数の保管場所（" & $join(places, "、") & "）にあります。保管場所付きの品番QRを読んでください"`)], 120 + 5 * X);
  const [noPart] = chain(z, 420, [errorRes("部品なし", 404,
    `"部品 " & data.part_id & (data.location = "" ? "" : "（保管場所 " & data.location & "）") & " が見つかりません"`)], 120 + 5 * X);
  const [short] = chain(z, 480, [errorRes("在庫不足", 409,
    `"在庫不足です（現在庫: " & part.stock & ", 要求: " & data.quantity & "）"`)], 120 + 5 * X);
  judge.wires = [[badInput.id], [noEmployee.id], [manyPlaces.id], [noPart.id], [short.id], [ok[0].id]];

  // 返し先を分ける（msg.res があれば HTTP から来たもの）
  const [where] = chain(z, 240, [sw("返し先は？", "res", [{ t: "nnull" }, otherwise])], 120 + 10 * X);
  const [resHttp] = chain(z, 220, [httpRes()], 120 + 11 * X);
  const [toMqtt, mqttOut] = chain(z, 280, [
    change("MQTTの宛先", [set("topic", `$boolean(data.device_id) ? "degimonoTeamD/status/" & data.device_id : "degimonoTeamD/status"`, "jsonata")]),
    { type: "mqtt out", name: "", topic: "", qos: "", retain: "", respTopic: "", contentType: "",
      userProps: "", correl: "", expiry: "", broker: BROKER_ID },
  ], 120 + 11 * X);
  for (const n of [ok[ok.length - 1], badInput, noEmployee, manyPlaces, noPart, short]) n.wires = [[where.id]];
  where.wires = [[resHttp.id], [toMqtt.id]];

  // 発注点以下になったら、M5 に表示する文を degimonoTeamD/alert に送る（HTTP・MQTT どちらの出庫でも）
  chain(z, 500, [comment("発注点以下の通知: 出庫後の在庫が発注点以下なら degimonoTeamD/alert と WebSocket /ws/alert に表示用の文を送る",
    "text を M5 の画面にそのまま出す（行は \\n で区切る）。\n" +
    "すでに入荷待ちの発注があるときは「発注してください」ではなく入荷予定日を出す。\n" +
    "WebSocket はブラウザの M5 ダミー画面（/m5-dummy）用。")], 120 + 5 * X);
  const [needAlert, makeAlert] = chain(z, 560, [
    sw("発注点以下？", "payload.alert", [{ t: "true" }]),
    fn("通知文を作る", `const p = msg.part;
const waiting = msg.db.orders.filter(o => o.part_id === p.id && o.location === p.location && o.status === "入荷待ち")
    .sort((a, b) => a.id - b.id)[0];
// 2026-10-16 → 10/16。入荷予定日がまだ決まっていなければ「未定」
const due = !waiting ? "" : (waiting.expected_date ? waiting.expected_date.slice(5).replace("-", "/") : "未定");

msg.payload = {
    part_id: p.id,
    location: p.location,
    part_name: p.name,
    stock: p.stock,
    reorder_point: p.reorder_point,
    ordered: !!waiting,
    text: [
        "【発注点以下】",
        p.name,
        "品番 " + p.id + "（" + p.location + "）",
        "在庫 " + p.stock + " / 発注点 " + p.reorder_point,
        waiting ? "発注済み 入荷予定 " + due : "発注してください",
    ].join("\\n"),
};
return msg;`),
    change("宛先", [set("topic", "degimonoTeamD/alert")]),
    { type: "mqtt out", name: "", topic: "", qos: "1", retain: "false", respTopic: "", contentType: "",
      userProps: "", correl: "", expiry: "", broker: BROKER_ID },
  ], 120 + 5 * X);
  ok[ok.length - 1].wires[0].push(needAlert.id);

  // ダミー画面へは WebSocket で同じ通知を流す
  const WS_ID = nid();
  nodes.push({ id: WS_ID, type: "websocket-listener", path: "/ws/alert", wholemsg: "false" });
  const [wsOut] = chain(z, 620, [{ type: "websocket out", name: "ダミー画面へ", server: WS_ID, client: "" }], 120 + 7 * X);
  wire(makeAlert, wsOut);

  httpCatch(z, 700);
}

// ==============================================================================
// タブ7: 重量管理（はかりの M5 から重量を受け取る）
// ==============================================================================
{
  const z = tab("重量管理（完成品）", "はかりの M5 から定期的に届く重量を、重量管理の部品（1つだけ）に記録する。在庫数と履歴は変えない。");

  chain(z, 40, [comment("MQTT: degimonoTeamD/inventory/weight（中身は重量 g の数値だけ）→ degimonoTeamD/inventory/weight/status",
    "重量管理の部品は管理画面の部品編集（または部品登録）で1つだけ選ぶ。\n" +
    "届いた重量と時刻を部品に記録し、計算上の個数（重量 ÷ 1個当たりの重量、四捨五入）を返す。在庫数と履歴は変えない。\n" +
    "計算上の個数が発注点以下になったら、degimonoTeamD/inventory/alert に出庫のときと同じ形の通知を1回だけ出す（出庫からの通知は degimonoTeamD/alert）。\n" +
    "個数が発注点より上に戻ると、次に切ったときにまた出す（weight_alerted で覚える）。保持メッセージは記録しない。")]);

  const [, , judge] = chain(z, 100, [
    { type: "mqtt in", name: "M5 から重量を受け取る", topic: "degimonoTeamD/inventory/weight", qos: "1", datatype: "utf8",
      broker: BROKER_ID, nl: false, rap: false, rh: 2, inputs: 0 },
    readDb(),
    fn("重量を記録する", `const db = msg.db;
const reply = (status, message, extra = {}) => {
    msg.topic = "degimonoTeamD/inventory/weight/status";
    msg.payload = { status, message, ...extra };
    return [msg, null];
};
if (msg.retain === true) return reply("ignored", "保持メッセージは記録しません");
const raw = msg.payload;
const s = Buffer.isBuffer(raw) ? raw.toString("utf8").trim() : String(raw ?? "").trim();
if (!/^\\d+(\\.\\d+)?$/.test(s)) return reply("error", "重量が不正です（g の数値だけを送ってください）");
const weight = Number(s);
const targets = db.parts.filter(p => p.weight_enabled === true);
if (targets.length === 0) return reply("error", "重量管理の部品がありません。管理の「部品の編集」で選んでください");
if (targets.length > 1) return reply("error", "重量管理の部品が複数あります。管理の「部品の編集」で1つにしてください");
const p = targets[0];
if (!(p.unit_weight > 0)) return reply("error", "1個当たりの重量が設定されていません", { part_id: p.id, location: p.location });

const count = Math.round(weight / p.unit_weight);  // 計算上の個数
const below = count <= p.reorder_point;
const notify = below && p.weight_alerted !== true;  // 発注点を切ったときだけ1回通知する
p.current_weight = weight;
p.weight_updated_at = new Date().toISOString();
p.weight_alerted = below;
reply("ok", p.name + " " + weight + "g（約 " + count + "個）を記録しました", {
    part_id: p.id, location: p.location, part_name: p.name, weight, count, reorder_point: p.reorder_point, alert: below });
if (!notify) return [msg, null];

const waiting = db.orders.filter(o => o.part_id === p.id && o.location === p.location && o.status === "入荷待ち")
    .sort((a, b) => a.id - b.id)[0];
const due = !waiting ? "" : (waiting.expected_date ? waiting.expected_date.slice(5).replace("-", "/") : "未定");
const alert = RED.util.cloneMessage(msg);
alert.topic = "degimonoTeamD/inventory/alert";
alert.payload = {
    part_id: p.id, location: p.location, part_name: p.name, stock: count, reorder_point: p.reorder_point,
    ordered: !!waiting, source: "weight",
    text: [
        "【発注点以下】",
        p.name,
        "品番 " + p.id + "（" + p.location + "）",
        "重量から約 " + count + "個 / 発注点 " + p.reorder_point,
        waiting ? "発注済み 入荷予定 " + due : "発注してください",
    ].join("\\n"),
};
return [msg, alert];`, 2),
  ]);
  const [save] = chain(z, 100, [saveDb(),
    { type: "mqtt out", name: "結果を返す", topic: "", qos: "0", retain: "false", respTopic: "", contentType: "",
      userProps: "", correl: "", expiry: "", broker: BROKER_ID }], 120 + 3 * X);
  const [alertOut] = chain(z, 160, [
    { type: "mqtt out", name: "発注点以下を全台に通知", topic: "", qos: "1", retain: "false", respTopic: "", contentType: "",
      userProps: "", correl: "", expiry: "", broker: BROKER_ID }], 120 + 3 * X);
  judge.wires = [[save.id], [alertOut.id]];
}

fs.writeFileSync(path.join(__dirname, "flows.json"), JSON.stringify(nodes, null, 2) + "\n");
console.log(`flows.json を作成しました（${nodes.length} ノード）`);

// 画面タブだけ（自作版を作るときに読み込む）。完成品と一緒に入れても重ならないよう ID の頭を ds に付け替える
const screenTab = nodes.find(n => n.type === "tab" && n.label.startsWith("画面"));
const newId = id => id.replace(/^dc/, "ds");
const screen = nodes.filter(n => n === screenTab || n.z === screenTab.id).map(n => {
  const c = JSON.parse(JSON.stringify(n));
  c.id = newId(c.id);
  if (c.z) c.z = newId(c.z);
  if (c.type === "tab") c.label = "画面";
  if (c.wires) c.wires = c.wires.map(port => port.map(newId));
  return c;
});
fs.writeFileSync(path.join(__dirname, "flows_screen.json"), JSON.stringify(screen, null, 2) + "\n");
console.log(`flows_screen.json を作成しました（${screen.length} ノード）`);
