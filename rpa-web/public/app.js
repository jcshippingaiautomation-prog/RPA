// ============================================================
//  Frontend — ระบบใบขนสินค้า DCTK (รายการเดียวรวมทุก source)
// ============================================================
const $ = (id) => document.getElementById(id);

// ---- Auth ----
function authToken() { return localStorage.getItem("sb_access_token") || ""; }
function goLogin() { location.href = "/login.html"; }

async function api(path, method = "GET", body, opts) {
  const headers = body ? { "Content-Type": "application/json" } : {};
  const tok = authToken();
  if (tok) headers["Authorization"] = "Bearer " + tok;
  const res = await fetch(path, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: opts && opts.signal,
  });
  if (res.status === 401) { goLogin(); throw new Error("ต้องเข้าสู่ระบบก่อน"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function dlUrl(storagePath, publicUrl) {
  let u = `/api/documents/download?path=${encodeURIComponent(storagePath)}`;
  if (publicUrl) u += `&url=${encodeURIComponent(publicUrl)}`;
  const tok = authToken();
  if (tok) u += `&token=${encodeURIComponent(tok)}`;
  return u;
}

// ---- utils ----
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ============================================================
//  ตัวแบ่งหน้า — ใช้ร่วมกันทุกเมนู (รายการใบขน / แคปหน้าจอ / ประวัติงาน)
//  renderPager(el, { page, size, total, sizes, onPage(p), onSize(n) })
//  จำ "แสดงหน้าละ" ไว้ต่อเมนูด้วย pageSizeGet/pageSizeSet
// ============================================================
function pageSizeGet(key, def) {
  try { const n = parseInt(localStorage.getItem("pageSize:" + key), 10); return n > 0 ? n : def; } catch { return def; }
}
function pageSizeSet(key, n) { try { localStorage.setItem("pageSize:" + key, String(n)); } catch { /* ไม่เป็นไร */ } }
function renderPager(el, o) {
  if (!el) return;
  const total = o.total || 0, size = o.size || 20;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(o.page || 1, 1), pages);
  if (!total) { el.innerHTML = ""; el.style.display = "none"; return; }
  el.style.display = "";
  const from = (page - 1) * size + 1, to = Math.min(page * size, total);
  const btn = (label, p, disabled, active, title) =>
    `<button type="button" class="pager-btn${active ? " active" : ""}" ${disabled ? "disabled" : ""} data-page="${p}"${title ? ` title="${title}"` : ""}>${label}</button>`;
  let nums = "";
  for (let p = 1; p <= pages; p++) {
    if (pages > 7 && p > 1 && p < pages && Math.abs(p - page) > 1) {
      if (p === 2 || p === pages - 1) nums += `<span class="pager-dots">…</span>`;
      continue;
    }
    nums += btn(String(p), p, false, p === page);
  }
  const sizes = o.sizes || [20, 50, 100];
  el.innerHTML = `<span class="pager-info">แสดง ${from.toLocaleString()}–${to.toLocaleString()} จาก ${total.toLocaleString()} รายการ</span>
    <div class="pager-btns">${pages > 1 ? btn("‹", page - 1, page <= 1, false, "หน้าก่อนหน้า") + nums + btn("›", page + 1, page >= pages, false, "หน้าถัดไป") : ""}</div>
    ${o.onSize ? `<label class="pager-size">แสดงหน้าละ <select class="sel sel-sm">${sizes.map((n) => `<option value="${n}"${n === size ? " selected" : ""}>${n}</option>`).join("")}</select></label>` : ""}`;
  el.querySelectorAll(".pager-btn[data-page]").forEach((b) => (b.onclick = () => {
    const p = parseInt(b.dataset.page, 10);
    if (p >= 1 && p <= pages && p !== page) o.onPage(p);
  }));
  const sel = el.querySelector(".pager-size select");
  if (sel) sel.onchange = () => o.onSize(parseInt(sel.value, 10));
}
/** เลื่อนกลับขึ้นไปหัวตารางหลังเปลี่ยนหน้า (ถ้าหัวตารางเลื่อนพ้นจอไปแล้ว) */
function scrollToTop(el) {
  if (!el) return;
  const top = el.getBoundingClientRect().top;
  if (top < 0) el.scrollIntoView({ behavior: "smooth", block: "start" });
}
function fmtDate(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso); const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch { return iso; }
}
let toastTimer = null;
function toast(msg, kind = "info", ms = 3500) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast t-" + kind;
  t.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.style.display = "none"), ms);
}

// ============================================================
//  การ์ดความคืบหน้า + ปุ่มยกเลิก (ใช้กับทุกงานที่ใช้เวลานานบนหน้าเว็บ)
//    const t = startTask("ตรวจ Master ทั้งหมด", { total: 35 });
//    t.update({ done: 3, detail: "ชื่อ Master" });   // ไม่ส่ง total = แถบวิ่งไม่รู้จบ + นับเวลา
//    await api(..., { signal: t.signal, ... taskId: t.id })   // กดยกเลิก → ตัด fetch + บอกเซิร์ฟเวอร์ให้หยุด
//    t.finish();
// ============================================================
function startTask(title, opts = {}) {
  let host = document.getElementById("taskHost");
  if (!host) { host = document.createElement("div"); host.id = "taskHost"; host.className = "task-host"; document.body.appendChild(host); }
  const id = "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const ctrl = new AbortController();
  const el = document.createElement("div");
  el.className = "task-card";
  el.innerHTML = `
    <div class="task-head"><span class="task-spin"></span><b class="task-title"></b><span class="task-time"></span></div>
    <div class="task-bar ${opts.total ? "" : "indet"}"><i></i></div>
    <div class="task-detail"></div>
    <div class="task-foot"><button class="btn btn-ghost btn-xs task-cancel">${svgIcon("x", 13)} ยกเลิก</button></div>`;
  el.querySelector(".task-title").textContent = title;
  host.appendChild(el);
  const t0 = Date.now();
  let total = opts.total || 0;
  let cancelled = false;
  const tick = () => { const s = Math.round((Date.now() - t0) / 1000); el.querySelector(".task-time").textContent = s >= 60 ? `${Math.floor(s / 60)} นาที ${s % 60} วินาที` : `${s} วินาที`; };
  tick();
  const timer = setInterval(tick, 1000);
  const task = {
    id,
    signal: ctrl.signal,
    get cancelled() { return cancelled; },
    update({ done, total: tot, detail } = {}) {
      if (tot) { total = tot; el.querySelector(".task-bar").classList.remove("indet"); }
      if (done != null && total) el.querySelector(".task-bar i").style.width = `${Math.min(100, Math.round((done / total) * 100))}%`;
      if (detail != null) el.querySelector(".task-detail").textContent = (done != null && total ? `${done}/${total} · ` : "") + detail;
    },
    finish() { clearInterval(timer); el.remove(); },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      el.classList.add("is-cancelling");
      el.querySelector(".task-cancel").disabled = true;
      el.querySelector(".task-detail").textContent = "กำลังยกเลิก…";
      try { ctrl.abort(); } catch { /* */ }
      api(`/api/tasks/${id}/cancel`, "POST", {}).catch(() => {});
      if (opts.onCancel) { try { opts.onCancel(); } catch { /* */ } }
    },
  };
  el.querySelector(".task-cancel").onclick = () => task.cancel();
  return task;
}
/** taskId → ตัวรับข้อความความคืบหน้าจากเซิร์ฟเวอร์ (SSE task-progress) */
const TASK_LISTENERS = {};
/** error จากการกดยกเลิก (fetch ถูกตัด หรือเซิร์ฟเวอร์ตอบว่ายกเลิกแล้ว) */
function isCancelError(e, task) {
  return (task && task.cancelled) || (e && (e.name === "AbortError" || /ยกเลิกแล้ว/.test(e.message || "")));
}

// ---- Confirm dialog (Promise) — แทน confirm() ของ browser ----
let _confirmResolve = null;
function confirmDialog(message, title = "ยืนยันการลบ", okLabel = "ลบ", icon = "trash", opts = {}) {
  // opts.tone: "danger" (ลบ — ค่าเดิม) · "warn" (แจ้งเตือน/ต้องตรวจ) · opts.noCancel: มีปุ่มเดียว
  const tone = opts.tone || "danger";
  $("cfTitle").textContent = title;
  $("cfMsg").innerHTML = message; // อนุญาต <b> ในข้อความ
  $("cfOk").innerHTML = svgIcon(icon, 16) + " " + escapeHtml(okLabel);
  $("cfOk").className = "btn " + (tone === "danger" ? "btn-danger" : "btn-primary");
  const ico = document.querySelector("#modalConfirm .confirm-ico");
  if (ico) { ico.className = "confirm-ico" + (tone === "warn" ? " is-warn" : ""); ico.innerHTML = svgIcon(tone === "warn" ? "alert-triangle" : "trash", 26); }
  $("cfCancel").style.display = opts.noCancel ? "none" : "";
  $("modalConfirm").style.display = "flex";
  return new Promise((resolve) => { _confirmResolve = resolve; });
}
function closeConfirm(result) {
  $("modalConfirm").style.display = "none";
  if (_confirmResolve) { _confirmResolve(result); _confirmResolve = null; }
}
$("cfClose").onclick = () => closeConfirm(false);
$("cfCancel").onclick = () => closeConfirm(false);
$("cfOk").onclick = () => closeConfirm(true);
$("modalConfirm").onclick = (e) => { if (e.target === $("modalConfirm")) closeConfirm(false); };

// ---- สถานะ (badge) ----
const STATUS_META = {
  new: ["ใหม่ · ต้องตรวจ", "st-new"],
  ready: ["พร้อมรัน", "st-ready"],
  queued: ["รอคิว", "st-queued"],
  running: ["กำลังรัน", "st-running"],
  done: ["เสร็จ · ได้ใบขนแล้ว", "st-done"],
  partial: ["สร้างใบแล้ว · รอพิมพ์", "st-partial"],
  edited: ["แก้แล้ว", "st-edited"],
  error: ["ผิดพลาด", "st-error"],
  cancelled: ["ยกเลิกแล้ว", "st-cancelled"],
};
function statusBadge(status, message, docStatus, opts) {
  // ไม่ใช้ "new" (ใหม่·ต้องตรวจ) — แปลงเป็น "ready" (พร้อมรัน)
  let eff = (status === "new" || !status) ? "ready" : status;
  // ⚠ ไม่ override เป็น "done" จาก docStatus อีกต่อไป — เพราะ docStatus=true ได้แม้มีแค่ capture
  //   (ทำให้สถานะโกหกว่า "เสร็จ" ทั้งที่ยังไม่ได้ใบขนจริง) → เชื่อ status จริงที่ worker set เท่านั้น
  //   (worker set "done" เฉพาะเมื่อได้ใบขนจริง, "partial" เมื่อได้แค่ capture)
  const [label, cls] = STATUS_META[eff] || STATUS_META.ready;
  // badge error ที่คลิกได้ → เปิด modal ดูสาเหตุ (มีไอคอน + ใส่ data-id)
  if (opts && opts.clickable && eff === "error") {
    const tip = ` title="${escapeHtml(message || "คลิกเพื่อดูสาเหตุที่ไม่สำเร็จ")}"`;
    return `<span class="st ${cls} st-clickable errBadge" data-id="${escapeHtml(opts.id || "")}"${tip}>${label} ⓘ</span>`;
  }
  // badge partial ที่คลิกได้ → เปิด modal ดูไฟล์ (มีปุ่มพิมพ์ใบขนซ้ำ)
  if (opts && opts.clickable && eff === "partial") {
    const tip = ` title="${escapeHtml(message || "ใบสร้างใน DCTK แล้ว — คลิกเพื่อพิมพ์ใบขนซ้ำ")}"`;
    return `<span class="st ${cls} st-clickable partialBadge" data-id="${escapeHtml(opts.id || "")}"${tip}>${label} ⓘ</span>`;
  }
  const tip = message ? ` title="${escapeHtml(message)}"` : "";
  return `<span class="st ${cls}"${tip}>${label}</span>`;
}
const SOURCE_META = {
  "get-email": ["อีเมล", "src-email"],
  upload: ["อัปโหลด", "src-upload"],
  manual: ["สร้างเอง", "src-manual"],
};
function sourceBadge(src) {
  const [label, cls] = SOURCE_META[src] || ["—", "src-manual"];
  return `<span class="src ${cls}">${label}</span>`;
}

// ============================================================
//  หน้ารายการใบขน
// ============================================================
// ช่องหัวใบ จัดกลุ่มตาม "หน้า" ของ DCTK (แท็บใน modal) — ชื่อ = คำจริงบนเว็บ (ยืนยันจากภาพแคป page 1/2/3)
// รายการสินค้า (Page 3) = การ์ด item แยกต่างหาก (ITEM_FIELDS)
const PAGE_FIELDS = {
  1: { // ใบขนสินค้าขาออก (หัวใบ)
    title: "ใบขนสินค้าขาออก",
    fields: [
      ["declaration_no", "เลขที่ใบขนฯ (ใช้ค้นเพื่อแก้)"],
      ["customer_name", "ผู้ส่งออก (ลูกค้า)"],
      ["buyer_country_code", "รหัสประเทศผู้ซื้อ"],
      ["destination_country_code", "รหัสประเทศปลายทาง"],
      ["vessel_name", "ชื่อยานพาหนะ"],
      ["voyage_number", "เที่ยวเรือ"],
      ["release_port_code", "สถานที่ตรวจปล่อย"],
      ["loading_port_code", "สถานที่รับบรรทุก"],
      ["container_or_volume_qty", "จำนวนหีบห่อรวม"],
      ["container_unit_code", "หน่วยหีบห่อรวม"],
      ["tax_payment_method_code", "รหัสวิธีการชำระภาษีอากร"],
      ["shipping_mark", "เลขหมายหีบห่อ"],
    ],
  },
  2: { // ใบกำกับสินค้า
    title: "ใบกำกับสินค้า",
    fields: [
      // เลขที่/วันที่ใบกำกับ = AI สกัดจากเอกสารอัตโนมัติ ไม่ต้องกรอก/แก้ในฟอร์มตรวจสอบ (ไม่อยู่ใน list กรอกเอง)
      ["consignee_name", "ชื่อผู้ซื้อ"],
      ["incoterms", "เงื่อนไข (Incoterms)"],
      ["currency", "ราคา — สกุลเงิน"],
      ["total_goods_amount", "ราคา — จำนวน"],
      ["__freight_cur", "ค่าระวาง — สกุลเงิน", { derived: (d) => d.currency || "" }],
      ["freight_charge", "ค่าระวาง — จำนวน"],
      ["__insurance_cur", "ค่าประกัน — สกุลเงิน", { derived: (d) => d.currency || "" }],
      ["insurance_charge", "ค่าประกัน — จำนวน"],
      ["net_weight_kg", "น้ำหนักสุทธิรวม — จำนวน"],
      ["__net_unit", "น้ำหนักสุทธิรวม — หน่วย", { derived: () => "KGM" }],
      ["gross_weight_kg", "น้ำหนักรวมหีบห่อรวม — จำนวน"],
      ["__gross_unit", "น้ำหนักรวมหีบห่อรวม — หน่วย", { derived: () => "KGM" }],
      ["net_weight_ton", "ปริมาณ (ตัน)"],
      ["description_eng", "รายละเอียดสินค้า"],
    ],
  },
};
// รายการ flat (ใช้กับ modal สร้างใหม่ + highlightFields) = ช่องหัวใบจริง (ตัด derived ที่คำนวณอัตโนมัติออก)
const DECL_FIELDS = [...PAGE_FIELDS[1].fields, ...PAGE_FIELDS[2].fields].filter(([, , o]) => !(o && o.derived));

// ============================================================
//  ทะเบียนช่อง (field registry) — ช่องกรอกทั้งหมดของ DCTK 3 หน้า
//  โหลดจาก /api/field-registry ตอนเปิดเว็บ → ฟอร์มเรนเดอร์จากตัวนี้
//  เพิ่มช่องใหม่ = แก้ field-registry.json อย่างเดียว ไม่ต้องแตะโค้ดหน้าเว็บ
// ============================================================
let REGISTRY = [];              // ทุกช่อง
let REG_READY = false;          // โหลดสำเร็จแล้วไหม (ไม่สำเร็จ = ใช้ฟอร์มเดิม)
let REG_EXTRA_OK = false;       // DB พร้อมเก็บช่องใหม่แล้วไหม (รัน sql/11 หรือยัง)
// กฎจริงของ DCTK (ถอดมาจากหน้าจอกรมฯ) — ความยาวสูงสุด / ช่องบังคับ / ถ้า X แล้ว Y
let DCTK_RULES = { fields: [], dependencies: [] };
let RULE_BY_KEY = new Map();    // "scope:key" → กฎ

async function loadFieldRegistry() {
  try {
    const r = await api("/api/field-registry");
    REGISTRY = Array.isArray(r.fields) ? r.fields : [];
    REG_EXTRA_OK = !!r.extraFieldsReady;
    REG_READY = REGISTRY.length > 0;
  } catch { REG_READY = false; }
  try {
    DCTK_RULES = await api("/api/dctk-rules");
    RULE_BY_KEY = new Map((DCTK_RULES.fields || []).map((f) => [`${f.scope}:${f.key}`, f]));
  } catch { /* ไม่มีกฎก็ใช้ฟอร์มได้ปกติ */ }
}

/** กฎของช่องหนึ่ง (ใช้ตั้ง maxlength + ข้อความช่วย) */
function ruleOf(f) { return RULE_BY_KEY.get(`${f.scope}:${f.key}`); }

/** attribute maxlength + title ตามกฎจริงของ DCTK */
function ruleAttrs(f) {
  const r = ruleOf(f);
  if (!r) return "";
  const parts = [];
  if (r.maxLength) parts.push(`maxlength="${r.maxLength}"`);
  const tips = [];
  if (r.maxLength) tips.push(`ยาวได้ไม่เกิน ${r.maxLength} ตัวอักษร`);
  if (r.dataType === "number") tips.push("ต้องเป็นตัวเลข");
  if (r.requiredMessage) tips.push(`กรมฯ บังคับ: ${r.requiredMessage}`);
  if (tips.length) parts.push(`title="${escapeHtml(tips.join(" · "))}"`);
  return parts.join(" ");
}

/** ช่องของหน้า/ขอบเขตที่ต้องการ — ใช้ formPage (หน้าในฟอร์มเรา) ไม่ใช่ page (หน้าใน DCTK)
 *  สิทธิประโยชน์ถูกแยกเป็นหน้า 4 ตามที่ตกลงกับลูกค้า แต่ RPA ยังกรอกที่หน้า 3 เหมือนเดิม */
function regFields(pageNo, scope) {
  return REGISTRY.filter((f) => (f.formPage ?? f.page) === pageNo && f.scope === scope
    // ซ่อนช่อง "สถานะ/ประวัติการรับส่งข้อมูล" ของ DCTK (วัน/เวลาส่งกรมฯ, รหัสข้อผิดพลาด, จำนวนครั้งที่ส่ง)
    //   เป็นผลลัพธ์หลังยื่น ไม่ใช่ข้อมูลที่คนกรอก — ข้อมูลยังอยู่ครบ RPA ยังกรอกเหมือนเดิม
    && !f.system);
}
/** จัดกลุ่มตามหัวข้อ โดยคงลำดับเดิมใน registry */
function regGroups(pageNo, scope) {
  const out = [];
  for (const f of regFields(pageNo, scope)) {
    let g = out.find((x) => x.title === f.group);
    if (!g) { g = { title: f.group, fields: [] }; out.push(g); }
    g.fields.push(f);
  }
  return out;
}
/** ค่าปัจจุบันของช่อง: คอลัมน์จริง หรือ extra_fields */
function regValue(row, f) {
  if (!row) return "";
  const v = f.column ? row[f.column] : (row.extra_fields || {})[f.key];
  return v == null ? "" : String(v);
}
/** แถวจาก DB → object ที่ key เป็น key ของ registry (ใช้แก้รายการสินค้า/สร้าง Master) */
function rowToRegFields(row, scope) {
  const out = {};
  for (const f of REGISTRY) {
    if (f.scope !== scope || f.computed) continue;
    const v = regValue(row, f);
    if (v !== "") out[f.key] = v;
  }
  return out;
}

// ช่องที่ควรกรอกหลายบรรทัด
const REG_MULTILINE = new Set(["shipping_mark", "description_eng_field", "product_description_thai",
  "product_description_eng",
  "item_shipping_mark", "other_charge_detail", "self_certification_remark", "note1", "item_remark"]);

/** ช่องนี้ต้องเป็นกล่องหลายบรรทัดเต็มแถวไหม
 *  ⚠ เทียบ "ชนิดช่อง" ด้วย ไม่ใช่เทียบรายชื่อ key อย่างเดียว — ไม่งั้นช่องใหม่ที่ทะเบียนบอกว่าเป็น
 *  textarea จะกลายเป็นช่องบรรทัดเดียวแคบ ๆ (ลูกค้าแจ้ง: ช่องคำอธิบายอังกฤษแก้ไขยาก
 *  เพราะเล็กกว่าช่องไทยทั้งที่เป็นข้อความชุดเดียวกัน) */
function regIsMultiline(f) {
  return REG_MULTILINE.has(f.key) || f.type === "textarea";
}


/**
 * <select> จากตัวเลือกจริงที่สำรวจมาจาก DCTK
 * ถ้าค่าปัจจุบันไม่อยู่ในรายการ (ข้อมูลเก่า/ค่าที่ AI สกัดมา) → ใส่เป็นตัวเลือกเพิ่มไว้ ไม่ให้ค่าหาย
 */
function regSelectHtml(f, val, cls) {
  const opts = f.options.map((o) => {
    const v = o.value || o.text;
    return `<option value="${escapeHtml(v)}" ${v === val ? "selected" : ""}>${escapeHtml(o.text || v)}</option>`;
  });
  const known = f.options.some((o) => (o.value || o.text) === val);
  if (val && !known) opts.unshift(`<option value="${escapeHtml(val)}" selected>${escapeHtml(val)} (ค่าเดิม)</option>`);
  if (!val) opts.unshift('<option value="" selected>— ไม่ระบุ —</option>');
  else opts.unshift('<option value="">— ไม่ระบุ —</option>');
  return `<select class="sel ${cls}" data-key="${f.key}">${opts.join("")}</select>`;
}

/** เรนเดอร์ 1 ช่องจากนิยาม registry */
function renderRegField(f, row, cls) {
  const val = escapeHtml(regValue(row, f));
  const label = escapeHtml(f.label);
  const req = f.required ? '<span class="fld-req" title="DCTK บังคับกรอกช่องนี้">*</span>' : "";
  const hint = f.computed
    ? '<span class="fld-auto" title="DCTK คำนวณ/เติมให้เอง — แก้ที่นี่ไม่มีผล">DCTK เติมเอง</span>'
    : (f.fill ? "" : '<span class="fld-new" title="ยังไม่มีคอลัมน์เฉพาะใน DB — เก็บเป็นช่องเสริมและกรอกด้วยตัวกรอกทั่วไป">ช่องเสริม</span>');
  const meta = `data-key="${f.key}" data-group="${escapeHtml(f.group)}" data-label="${label}" data-req="${f.required ? 1 : 0}"`;
  const wrap = (inner, full) =>
    `<div class="fld ${full ? "fld-full" : ""} reg-fld" ${meta}><label>${label}${req} ${hint}</label>${inner}</div>`;

  if (f.computed) {
    return wrap(`<input class="inp inp-auto" value="${val}" readonly tabindex="-1" />`, false);
  }
  if (regIsMultiline(f)) {
    return wrap(`<textarea class="inp ${cls}" data-key="${f.key}" rows="3" placeholder="ใส่ได้หลายบรรทัดตามเอกสาร" ${ruleAttrs(f)}>${val}</textarea>`, true);
  }
  if (f.type === "checkbox") {
    const on = /^(1|true|yes|y|on|ใช่)$/i.test(regValue(row, f));
    return wrap(`<label class="switch switch-inline"><input type="checkbox" class="${cls} chk" data-key="${f.key}" ${on ? "checked" : ""} /><span>เปิด</span></label>`, false);
  }
  // ช่องที่ DCTK มีตัวเลือกตายตัว → เลือกจากรายการจริง (กันกรอกค่าที่ DCTK ไม่รู้จัก)
  if (f.options && f.options.length) return wrap(regSelectHtml(f, val, cls), false);
  const ph = f.type === "date" ? 'placeholder="dd/mm/yyyy"' : "";
  return wrap(`<input type="text" class="inp ${cls}" data-key="${f.key}" value="${val}" ${ph} ${ruleAttrs(f)} />`, false);
}

/** แถบเครื่องมือค้น/กรองช่อง (ฟอร์มมี 130+ ช่อง — ต้องหาเจอเร็ว) */
function regToolbar(pageNo) {
  return `<div class="reg-toolbar" data-page="${pageNo}">
    <input type="text" class="inp inp-sm reg-search" placeholder="🔍 ค้นชื่อช่อง เช่น ที่อยู่, ประกัน, พิกัด" />
    <div class="reg-chips">
      <button class="chip active" data-filter="all">ทุกช่อง</button>
      <button class="chip" data-filter="filled">เฉพาะช่องที่มีค่า</button>
      <button class="chip" data-filter="required">เฉพาะช่องบังคับ</button>
      <button class="chip" data-filter="auto">เฉพาะช่องที่ระบบกรอกให้</button>
    </div>
  </div>`;
}

/** เรนเดอร์ทั้งหน้า (หัวใบ) จาก registry — จัดกลุ่มตามหัวข้อจริงในใบขน */
function renderRegPage(pageNo, row, cls) {
  const groups = regGroups(pageNo, "header");
  if (!groups.length) return '<p class="muted">ไม่มีช่องในหน้านี้</p>';
  return regToolbar(pageNo) + groups.map((g) => `
    <div class="reg-group" data-group="${escapeHtml(g.title)}">
      <div class="reg-group-title">${escapeHtml(g.title)} <span class="muted">(${g.fields.length})</span></div>
      <div class="md-grid">${g.fields.map((f) => renderRegField(f, row, cls)).join("")}</div>
    </div>`).join("");
}

/** ผูกเหตุการณ์ค้น/กรองช่อง ในขอบเขต root ที่ให้มา */
function bindRegToolbar(root) {
  root.querySelectorAll(".reg-toolbar").forEach((tb) => {
    const panel = tb.parentElement;
    const apply = () => {
      const q = (tb.querySelector(".reg-search").value || "").trim().toLowerCase();
      const mode = tb.querySelector(".chip.active")?.dataset.filter || "all";
      panel.querySelectorAll(".reg-fld").forEach((fld) => {
        const label = (fld.dataset.label || "").toLowerCase();
        const group = (fld.dataset.group || "").toLowerCase();
        const input = fld.querySelector("input, textarea");
        const hasVal = input && (input.type === "checkbox" ? input.checked : String(input.value || "").trim() !== "");
        const isAuto = !!fld.querySelector(".fld-auto") || !fld.querySelector(".fld-new");
        let show = !q || label.includes(q) || group.includes(q);
        if (show && mode === "filled") show = hasVal;
        if (show && mode === "required") show = fld.dataset.req === "1";
        if (show && mode === "auto") show = isAuto;
        fld.style.display = show ? "" : "none";
      });
      // ซ่อนกลุ่มที่ไม่เหลือช่องเลย
      const filtering = !!q || mode !== "all";
      panel.querySelectorAll(".reg-group").forEach((g) => {
        const any = [...g.querySelectorAll(".reg-fld")].some((f) => f.style.display !== "none");
        g.style.display = any ? "" : "none";
        // กลุ่มที่ยุบอยู่จะบังช่องที่ค้นเจอ → ระหว่างกรอง/ค้นให้กางกลุ่มที่มีผลลัพธ์
        //   พอเลิกกรองค่อยคืนสถานะเริ่มต้น (กางเฉพาะกลุ่มที่ตั้งค่าไว้แล้ว)
        if (g.tagName === "DETAILS") g.open = filtering ? any : g.dataset.defopen === "1";
      });
    };
    tb.querySelector(".reg-search").oninput = apply;
    tb.querySelectorAll(".chip").forEach((c) => (c.onclick = () => {
      tb.querySelectorAll(".chip").forEach((x) => x.classList.remove("active"));
      c.classList.add("active");
      apply();
    }));
  });
}

/** อ่านค่าที่ผู้ใช้กรอกในฟอร์ม registry (คืน object key = key ของ registry) */
function collectRegValues(root, cls) {
  const out = {};
  root.querySelectorAll(`.${cls}`).forEach((el) => {
    const k = el.dataset.key;
    if (!k) return;
    out[k] = el.type === "checkbox" ? (el.checked ? "1" : "") : String(el.value ?? "").trim();
  });
  return out;
}


let DECLS = [];      // ใบขนในหน้าปัจจุบัน (จาก /api/declarations — กรอง+แบ่งหน้าที่ server)
let DECL_CUSTOMERS = [];   // รายชื่อลูกค้าทั้งหมด (สำหรับ dropdown)
let DECL_COUNTS = { total: 0, ready: 0, done: 0, error: 0 };
let DECL_TOTAL = 0;        // จำนวนตามตัวกรอง (ใช้แบ่งหน้า)
let declPage = 1;
let declSize = pageSizeGet("decls", 20);
let declLoadSeq = 0;       // กันผลโหลดเก่ามาทับผลใหม่ (โหลดซ้อนกันตอนมี event)
let selected = new Set();

// สถานะที่ใช้จริง: new→ready (ไม่มีใหม่·ต้องตรวจ), doc_status=true → done
function effStatus(d) {
  // ยกเลิกแล้ว = กลับมารันใหม่ได้ → นับรวมกับ "พร้อมรัน" (ป้ายยังขึ้น "ยกเลิกแล้ว")
  const s = (d.status === "new" || !d.status || d.status === "cancelled") ? "ready" : d.status;
  if (d.doc_status && s !== "running" && s !== "queued" && s !== "edited") return "done";
  return s;
}
// กรองที่ server แล้ว — DECLS คือรายการของหน้านี้พอดี
function filteredDecls() { return DECLS; }

// เติมรายชื่อลูกค้าใน dropdown filter (จากข้อมูลจริง) — คงค่าที่เลือกไว้
function populateCustomerFilter() {
  const sel = $("filterCustomer");
  const cur = sel.value;
  const names = DECL_CUSTOMERS.length ? DECL_CUSTOMERS : [...new Set(DECLS.map((d) => d.customer_name).filter(Boolean))].sort();
  sel.innerHTML = '<option value="">ทุกลูกค้า</option>' +
    names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
  if (names.includes(cur)) sel.value = cur;
}

function updateStats() {
  // นับจากฐานข้อมูลทั้งหมด (ตามลูกค้าที่เลือก) — ไม่ใช่แค่หน้าที่เห็น
  $("cTotal").textContent = DECL_COUNTS.total.toLocaleString();
  $("cReady").textContent = DECL_COUNTS.ready.toLocaleString();
  $("cDone").textContent = DECL_COUNTS.done.toLocaleString();
  const st = $("filterStatus").value;
  document.querySelectorAll("#page-list .stat-card[data-status]").forEach((c) => c.classList.toggle("is-active", c.dataset.status === st));
}

// ตารางกว้างเกินจอ → ใส่เงาที่คอลัมน์ "จัดการ" (ตรึงขวา) ให้รู้ว่ายังมีข้อมูลซ่อนอยู่ เลื่อนดูได้
function markTableOverflow() {
  const wrap = document.querySelector("#page-list .card-table") || $("listBody")?.closest(".card-table");
  if (wrap) wrap.classList.toggle("is-overflow", wrap.scrollWidth > wrap.clientWidth + 1);
}
window.addEventListener("resize", () => markTableOverflow());

function renderDeclPager() {
  renderPager($("declPager"), {
    page: declPage, size: declSize, total: DECL_TOTAL,
    onPage: (p) => { declPage = p; loadDecls().then(() => scrollToTop($("page-list").querySelector(".card-table"))); },
    onSize: (n) => { declSize = n; pageSizeSet("decls", n); declPage = 1; loadDecls(); },
  });
}

function renderList() {
  const rows = filteredDecls();
  const body = $("listBody");
  if (!rows.length && ($("filterCustomer").value || $("filterStatus").value)) {
    body.innerHTML = `<tr><td colspan="9" class="empty">
      <div style="font-weight:600;margin-bottom:6px">ไม่พบใบขนตามตัวกรองที่เลือก</div>
      <button class="btn btn-ghost btn-sm" id="btnClearFilter">ล้างตัวกรอง</button>
    </td></tr>`;
    $("btnClearFilter").onclick = () => { $("filterCustomer").value = ""; $("filterStatus").value = ""; declPage = 1; loadDecls(); };
    updateStats(); updateBulkBar(); renderDeclPager();
    return;
  }
  if (!rows.length) {
    // ชี้ทางต่อให้ชัด — และไม่พูดถึง "ดึงอีเมล" เพราะปิดถาวรแล้ว
    body.innerHTML = `<tr><td colspan="9" class="empty">
      <div style="font-weight:600;margin-bottom:6px">ยังไม่มีใบขนในระบบ</div>
      <div class="muted" style="margin-bottom:12px">เริ่มจากอัปโหลดเอกสารของลูกค้า แล้วให้ AI อ่านข้อมูลให้</div>
      <button class="btn btn-primary btn-sm" onclick="document.getElementById('btnUpload').click()">อัปโหลดเอกสาร</button>
      <button class="btn btn-ghost btn-sm" onclick="document.getElementById('btnCreate').click()">สร้างเอง</button>
    </td></tr>`;
    updateStats(); updateBulkBar(); renderDeclPager();
    return;
  }
  renderDeclPager();
  body.innerHTML = rows.map((d) => {
    const running = d.status === "running" || d.status === "queued";
    const checked = selected.has(d.id) ? "checked" : "";
    return `<tr data-id="${d.id}">
      <td class="w-chk"><input type="checkbox" class="rowChk" data-id="${d.id}" ${checked} /></td>
      <td><div class="cust">${escapeHtml(d.customer_name || "—")}</div></td>
      <td class="muted-cell cons-cell"><div class="clamp2" title="${escapeHtml(d.consignee_name || "")}">${escapeHtml(d.consignee_name || "—")}</div></td>
      <td class="muted-cell inv-cell"><div>${escapeHtml(d.invoice_number || "—")}</div>${sourceBadge(d.source)}</td>
      <td class="muted-cell prod-cell" title="${escapeHtml(prodCodes(d).join(" · "))}">${
        prodCodes(d).length
          ? prodCodes(d).slice(0, 2).map((c) => `<span class="chip-tag chip-product">${escapeHtml(c)}</span>`).join("")
            + (prodCodes(d).length > 2 ? `<span class="muted" style="font-size:11px"> +${prodCodes(d).length - 2}</span>` : "")
          : "—"
      }</td>
      <td class="muted-cell nowrap">${escapeHtml(d.etd || "—")}</td>
      <td class="muted-cell nowrap">${escapeHtml(fmtMoney(d.total_goods_amount, d.currency))}</td>
      <td>${statusBadge(d.status, d.status_message, d.doc_status, { clickable: effStatus(d) === "error" || effStatus(d) === "partial", id: d.id })}${runProgressHtml(d)}</td>
      <td class="ta-right col-act">
        <div class="row-actions">
          <button class="btn btn-ghost btn-xs icon-only actDetail" data-id="${d.id}" title="ดู/แก้ไขรายละเอียด (หรือคลิกที่แถว)">${svgIcon("list", 14)}</button>
          <button class="btn btn-ghost btn-xs icon-only actCopy" data-id="${d.id}" title="สร้างสำเนา">${svgIcon("copy", 14)}</button>
          <button class="btn btn-ghost btn-xs icon-only actDelete" data-id="${d.id}" title="ลบรายการ">${svgIcon("trash", 14)}</button>
          <span class="row-actions-sep"></span>
          ${running
            ? `<button class="btn btn-ghost btn-xs actCancelRun" data-id="${d.id}" title="หยุดงานนี้ — ถ้ายังรอคิวจะยกเลิกทันที ถ้ากำลังกรอกจะหยุดที่ขั้นถัดไป">${svgIcon("stop", 13)} ยกเลิก</button>`
            : `<button class="btn btn-dark btn-xs actRun" data-id="${d.id}">${svgIcon("play", 13)} รัน</button>`}
          ${(() => {
            // เปิดดูไฟล์ได้เมื่อ: มีไฟล์ (doc_status) หรือ รันเสร็จแล้ว/มีเลขใบขน (กันเคส doc_status ยังไม่ sync)
            const canView = d.doc_status || effStatus(d) === "done" || effStatus(d) === "partial" || !!String(d.declaration_no ?? "").trim();
            return `<button class="btn btn-ghost btn-xs actFiles ${canView ? "" : "is-empty"}" data-id="${d.id}" ${canView ? "" : "disabled"} title="${canView ? "ดูใบขน PDF และภาพหน้าจอขั้นตอนการนำเข้า" : "ยังไม่มีไฟล์ — ต้องนำเข้าระบบกรมฯ ก่อน"}">${svgIcon("file", 13)}<span class="lbl"> ดูไฟล์</span></button>`;
          })()}
        </div>
      </td>
    </tr>`;
  }).join("");
  markTableOverflow();
  // events
  // คลิกที่แถวตรงไหนก็เปิดรายละเอียด (ยกเว้นคลิกปุ่ม/checkbox/badge ที่คลิกได้ — ให้ตัวนั้นทำงานเอง)
  body.querySelectorAll("tr[data-id]").forEach((tr) => (tr.onclick = (e) => {
    if (e.target.closest("button, input, a, .st-clickable, label")) return;
    openDetail(tr.dataset.id);
  }));
  body.querySelectorAll(".actDetail").forEach((b) => (b.onclick = () => openDetail(b.dataset.id)));
  body.querySelectorAll(".errBadge").forEach((b) => (b.onclick = () => openDetail(b.dataset.id)));
  body.querySelectorAll(".partialBadge").forEach((b) => (b.onclick = () => openFiles(b.dataset.id)));
  body.querySelectorAll(".actFiles").forEach((b) => (b.onclick = () => openFiles(b.dataset.id)));
  body.querySelectorAll(".actRun").forEach((b) => (b.onclick = () => runDeclaration(b.dataset.id)));
  body.querySelectorAll(".actCancelRun").forEach((b) => (b.onclick = () => cancelDeclarationRun(b.dataset.id)));
  body.querySelectorAll(".actCopy").forEach((b) => (b.onclick = () => copyDeclaration(b.dataset.id)));
  body.querySelectorAll(".actDelete").forEach((b) => (b.onclick = () => deleteDeclarationRow(b.dataset.id)));
  body.querySelectorAll(".rowChk").forEach((c) => (c.onchange = () => {
    if (c.checked) selected.add(c.dataset.id); else selected.delete(c.dataset.id);
    updateBulkBar();
  }));
  updateStats(); updateBulkBar();
}

function fmtMoney(v, cur) {
  const n = Number(v);
  if (!v || isNaN(n) || n === 0) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 }) + (cur ? " " + cur : "");
}

function updateBulkBar() {
  const n = selected.size;
  $("bulkBar").style.display = n ? "flex" : "none";
  $("bulkCount").textContent = n;
  const all = $("checkAll");
  const visible = filteredDecls();
  all.checked = visible.length > 0 && visible.every((d) => selected.has(d.id));
}

async function loadDecls() {
  const seq = ++declLoadSeq;
  try {
    const qs = new URLSearchParams({ page: String(declPage), size: String(declSize) });
    if ($("filterCustomer").value) qs.set("customer", $("filterCustomer").value);
    if ($("filterStatus").value) qs.set("status", $("filterStatus").value);
    const d = await api(`/api/declarations?${qs}`);
    if (seq !== declLoadSeq) return;            // มีการโหลดใหม่กว่าแล้ว
    // หน้าที่อยู่หายไป (เช่น ลบใบสุดท้ายของหน้า) → ถอยไปหน้าสุดท้ายที่มีจริง
    const lastPage = Math.max(1, Math.ceil((d.total || 0) / declSize));
    if (declPage > lastPage) { declPage = lastPage; return loadDecls(); }
    DECLS = d.declarations || [];
    for (const x of DECLS) checkWatched(x.id, effStatus(x));   // ใบที่เฝ้าอยู่จบระหว่างที่ไม่ได้เปิดหน้า
    DECL_TOTAL = d.total || 0;
    DECL_COUNTS = d.counts || { total: DECLS.length, ready: 0, done: 0, error: 0 };
    if (Array.isArray(d.customers)) DECL_CUSTOMERS = d.customers;
    // ลบ selected ที่ไม่มีแล้ว
    const ids = new Set(DECLS.map((x) => x.id));
    selected = new Set([...selected].filter((id) => ids.has(id)));
    populateCustomerFilter();
    renderList();
  } catch (e) { toast("โหลดรายการไม่ได้: " + e.message, "error"); }
}

/** รหัสสินค้าของใบขน — ใน DCTK ช่อง "รหัสสินค้า" เก็บที่คอลัมน์ description_eng
 *  ใบที่มีหลายรายการจะได้หลายรหัส (ตัดซ้ำแล้ว) */
function prodCodes(d) {
  const out = [...(d.product_codes ?? [])].filter(Boolean);
  for (const it of d._items ?? []) {
    const v = String(it.description_eng ?? "").trim();
    if (v && !out.includes(v)) out.push(v);
  }
  const head = String(d.description_eng ?? "").trim();     // ใบรายการเดียวที่เก็บไว้บนหัวใบ
  if (!out.length && head) out.push(head);
  return out;
}

// ---- ความคืบหน้าของงาน RPA ใต้ป้ายสถานะ (ขั้นที่ x/y) + ข้อความหลังยกเลิก ----
function runProgressHtml(d) {
  const msg = String(d.status_message || "");
  if (d.status === "cancelled") return msg ? `<div class="st-progress" style="color:var(--muted2)">${escapeHtml(msg)}</div>` : "";
  if (d.status !== "running" && d.status !== "queued") return "";
  if (!msg) return "";
  const m = msg.match(/^ขั้น (\d+)\/(\d+)/);
  const bar = m ? `<div class="st-mini-bar"><i style="width:${Math.round(((+m[1] - 0.5) / +m[2]) * 100)}%"></i></div>` : "";
  return `<div class="st-progress${/กำลังยกเลิก/.test(msg) ? " is-cancelling" : ""}">${escapeHtml(msg)}</div>${bar}`;
}

/** ยกเลิกงาน RPA ของใบนี้ — รอคิว: ยกเลิกทันที · กำลังทำ: หยุดที่ขั้นถัดไป (ห้ามหยุดตอนยืนยันใบกับกรมฯ) */
async function cancelDeclarationRun(id) {
  const d = DECLS.find((x) => x.id === id);
  const name = d ? `${escapeHtml(d.customer_name || "")} / ${escapeHtml(d.invoice_number || "")}` : "";
  const isRunning = d && d.status === "running";
  const ok = await confirmDialog(
    `ยกเลิกงานของใบนี้?<br><b>${name}</b><br><br>` + (isRunning
      ? "ระบบจะหยุดที่ขั้นถัดไปที่หยุดได้ปลอดภัย ถ้าบันทึกหน้าแรกใน DCTK ไปแล้ว จะมี <b>ใบร่าง</b> ค้างอยู่ (ยังไม่ได้ยื่นกรมฯ ลบเองได้)<br>ถ้าเข้าขั้น <b>ยืนยันใบกับกรมฯ</b> แล้ว ระบบจะทำต่อจนจบ เพราะหยุดกลางทางใบจะเสีย"
      : "ใบนี้ยังรอคิวอยู่ ยกเลิกได้ทันที ไม่มีอะไรเกิดขึ้นใน DCTK"),
    "ยกเลิกงาน", "ยกเลิกงาน", "stop");
  if (!ok) return;
  try {
    const r = await api(`/api/declarations/${encodeURIComponent(id)}/cancel`, "POST", {});
    toast(r.message || "ส่งคำสั่งยกเลิกแล้ว", "info");
    if (r.was === "pending" || r.was === "stale") await loadDecls();
    else setDeclStatusLocal(id, "running", r.message);
  } catch (e) { toast("ยกเลิกไม่สำเร็จ: " + e.message, "error"); }
}

// ---- รัน RPA ต่อใบ ----
// ใบที่กำลังส่งคำสั่งรันอยู่ — กันกดซ้ำระหว่างรอเซิร์ฟเวอร์ตอบ (ส่งซ้ำ = ยื่นใบขนซ้ำใน DCTK)
const RUN_INFLIGHT = new Set();
// ============================================================
//  แจ้งเตือนเมื่องานนำเข้ากรมฯ จบ (สำเร็จ/พลาด) — ผู้ใช้ไม่ต้องคอยเฝ้าหน้าจอ
//   จำใบที่ "สั่งรันจากแท็บนี้" ไว้ใน localStorage (รีเฟรช/ปิดแท็บแล้วเปิดใหม่ก็ยังแจ้ง)
//   ได้ข่าวจาก 3 ทาง: SSE decl-status · โหลดรายการใหม่ · ถามสถานะเองทุก 30 วินาที (กันพลาด event)
// ============================================================
const WATCH_KEY = "watchDecls";
function watchGet() { try { return JSON.parse(localStorage.getItem(WATCH_KEY) || "{}"); } catch { return {}; } }
function watchSet(w) { try { localStorage.setItem(WATCH_KEY, JSON.stringify(w)); } catch { /* ไม่เป็นไร */ } }
function watchDecl(id, name) {
  const w = watchGet();
  w[id] = { name: name || "", since: Date.now() };
  watchSet(w);
  askNotifyPermission();
}
function askNotifyPermission() {
  try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); } catch { /* */ }
}
function browserNotify(title, body, id) {
  try {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const n = new Notification(title, { body, tag: "decl-" + id });
    n.onclick = () => { window.focus(); openDetail(id); n.close(); };
  } catch { /* บางเบราว์เซอร์ไม่รองรับ */ }
}
const FINAL_STATUS = ["done", "error", "partial", "cancelled"];
/** ใบที่เฝ้าอยู่จบแล้วหรือยัง → แจ้งครั้งเดียวแล้วเลิกเฝ้า */
async function checkWatched(id, status) {
  const w = watchGet();
  const item = w[id];
  if (!item || !FINAL_STATUS.includes(status)) return;
  delete w[id]; watchSet(w);
  const d = DECLS.find((x) => x.id === id);
  const name = item.name || (d ? `${d.customer_name || ""} / ${d.invoice_number || ""}` : "ใบขน");
  if (status === "done") {
    toast(`✓ ${name} — นำเข้ากรมฯ สำเร็จ ได้ใบขนแล้ว`, "success", 10000);
    browserNotify("นำเข้ากรมฯ สำเร็จ", name, id);
  } else if (status === "partial") {
    toast(`${name} — สร้างใบใน DCTK แล้ว แต่ยังไม่ได้ไฟล์ใบขน (กดพิมพ์ใบขนซ้ำ)`, "info", 10000);
    browserNotify("สร้างใบแล้ว แต่ยังไม่ได้ไฟล์ใบขน", name, id);
  } else if (status === "cancelled") {
    toast(`${name} — ยกเลิกแล้ว`, "info");
  } else {
    // พลาด → ดึงสาเหตุที่แปลเป็นภาษาคนแล้วมาเด้งบอกเลย ไม่ต้องไปหาเอง
    let headline = "", hint = "";
    try {
      const r = await api(`/api/declarations/${encodeURIComponent(id)}`);
      headline = (r.errorSummary && r.errorSummary.headline) || (r.declaration && r.declaration.status_message) || "";
      hint = (r.errorSummary && r.errorSummary.humanHint) || "";
    } catch { /* ใช้ข้อความกลาง */ }
    browserNotify("นำเข้ากรมฯ ไม่สำเร็จ", `${name}\n${headline}`, id);
    const open = await confirmDialog(
      `<b>${escapeHtml(name)}</b><br><br>${escapeHtml(headline || "RPA มีข้อผิดพลาด")}${hint ? `<br><br><span class="muted">${escapeHtml(hint)}</span>` : ""}`,
      "นำเข้ากรมฯ ไม่สำเร็จ", "เปิดใบนี้", "list", { tone: "warn" });
    if (open) openDetail(id);
  }
}
/** ถามสถานะใบที่เฝ้าอยู่เอง — เผื่อพลาด event (เว็บหลับ/เน็ตหลุด) */
async function pollWatched() {
  const ids = Object.keys(watchGet());
  for (const id of ids) {
    const w = watchGet()[id];
    if (!w) continue;
    if (Date.now() - w.since > 6 * 3600e3) { const all = watchGet(); delete all[id]; watchSet(all); continue; }   // ลืมไปแล้ว 6 ชม.
    try {
      const r = await api(`/api/declarations/${encodeURIComponent(id)}`);
      const d = r.declaration;
      if (!d) { const all = watchGet(); delete all[id]; watchSet(all); continue; }   // ใบถูกลบ
      const st = d.doc_status && !["queued", "running"].includes(d.status) ? "done" : d.status;
      await checkWatched(id, st);
    } catch { /* ลองรอบหน้า */ }
  }
}
setInterval(() => { if (Object.keys(watchGet()).length) pollWatched(); }, 30000);

async function runDeclaration(id) {
  const d = DECLS.find((x) => x.id === id);
  if (RUN_INFLIGHT.has(id) || (d && ["queued", "running"].includes(d.status))) {
    toast("ใบนี้อยู่ในคิว/กำลังรันอยู่แล้ว", "info");
    return;
  }
  const name = d ? `${d.customer_name || ""} / ${d.invoice_number || ""}` : "";
  const est = estImportMinutes(d);
  if (!confirm(`ยืนยันการนำเข้าใบขนนี้สู่ระบบกรมศุลกากร?\n\n${name}\n\n⏱ ใช้เวลาประมาณ ${est}  — ระบบจะกรอกข้อมูลให้อัตโนมัติ หากมีงานรออยู่ในคิวอาจใช้เวลานานกว่านี้`)) return;
  if (RUN_INFLIGHT.has(id)) return;
  RUN_INFLIGHT.add(id);
  try {
    await api(`/api/declarations/${encodeURIComponent(id)}/run`, "POST", {});
    toast(`ส่งเข้าคิว RPA แล้ว — กำลังรัน (⏱ ประมาณ ${est}) · เสร็จแล้วจะแจ้งเตือน`, "info");
    watchDecl(id, name);
    setDeclStatusLocal(id, "queued", `ส่งเข้าคิว RPA แล้ว (⏱ ประมาณ ${est})`);
  } catch (e) { toast("รันไม่สำเร็จ: " + e.message, "error"); }
  finally { RUN_INFLIGHT.delete(id); }
}

// ประเมินเวลานำเข้า (RPA) คร่าว ๆ — ฐาน ~3 นาที + ~1 นาที/รายการสินค้าเพิ่ม
function estImportMinutes(d) {
  const items = Array.isArray(d && d._items) ? d._items.length : 1;
  if (items <= 1) return "3–5 นาที";
  const lo = Math.max(3, Math.round(3 + (items - 1) * 0.7));
  const hi = lo + 2;
  return `${lo}–${hi} นาที`;
}

// สร้างสำเนาใบขน
async function copyDeclaration(id) {
  const d = DECLS.find((x) => x.id === id);
  const name = d ? `${d.customer_name || ""} / ${d.invoice_number || ""}` : "";
  if (!confirm(`สร้างสำเนาของรายการนี้?\n\n${name}`)) return;
  try {
    await api(`/api/declarations/${encodeURIComponent(id)}/copy`, "POST", {});
    toast("สร้างสำเนาแล้ว", "success");
    await loadDecls();
  } catch (e) { toast("สร้างสำเนาไม่สำเร็จ: " + e.message, "error"); }
}

// ลบใบขนจากแถวรายการ
async function deleteDeclarationRow(id) {
  const d = DECLS.find((x) => x.id === id);
  const name = d ? `${escapeHtml(d.customer_name || "")} / ${escapeHtml(d.invoice_number || "")}` : "";
  const ok = await confirmDialog(`ต้องการลบรายการนี้ถาวร?<br><b>${name}</b>`, "ลบรายการ");
  if (!ok) return;
  try {
    await api(`/api/declarations/${encodeURIComponent(id)}`, "DELETE");
    DECLS = DECLS.filter((x) => x.id !== id);
    selected.delete(id);
    renderList();
    toast("ลบแล้ว", "success");
  } catch (e) { toast("ลบไม่สำเร็จ: " + e.message, "error"); }
}

// ลบหลายรายการที่เลือก
async function deleteSelected() {
  const ids = [...selected];
  if (!ids.length) return;
  const ok = await confirmDialog(`ต้องการลบ <b>${ids.length} รายการ</b> ที่เลือกถาวร?`, "ลบหลายรายการ");
  if (!ok) return;
  let done = 0;
  for (const id of ids) {
    try { await api(`/api/declarations/${encodeURIComponent(id)}`, "DELETE"); done++; } catch { /* ต่อ */ }
  }
  DECLS = DECLS.filter((x) => !selected.has(x.id) || !ids.includes(x.id));
  selected.clear();
  await loadDecls();
  toast(`ลบ ${done} รายการแล้ว`, "success");
}

async function runSelected() {
  // ส่งเฉพาะใบที่ยังไม่ได้ทำ — ใบที่อยู่ในคิว/กำลังรัน/เสร็จแล้ว ห้ามส่งซ้ำ (= ยื่นใบขนซ้ำ)
  const skip = ["queued", "running", "done", "partial", "edited"];
  const all = [...selected];
  const ids = all.filter((id) => { const d = DECLS.find((x) => x.id === id); return !(d && skip.includes(d.status)) && !RUN_INFLIGHT.has(id); });
  const skipped = all.length - ids.length;
  if (!ids.length) { toast(skipped ? "ใบที่เลือกอยู่ในคิว/ทำเสร็จแล้วทั้งหมด — ไม่ได้ส่งซ้ำ" : "ยังไม่ได้เลือกรายการ", "info"); return; }
  const totalEst = `${ids.length * 3}–${ids.length * 5} นาที`;
  if (!confirm(`ยืนยันการนำเข้าใบขน ${ids.length} รายการที่เลือก?${skipped ? `\n(ข้าม ${skipped} ใบที่อยู่ในคิว/ทำเสร็จแล้ว)` : ""}\n\n⏱ ใช้เวลารวมประมาณ ${totalEst} (ระบบดำเนินการทีละใบตามลำดับ)`)) return;
  let ok = 0;
  const fails = [];
  for (const id of ids) {
    RUN_INFLIGHT.add(id);
    try {
      await api(`/api/declarations/${encodeURIComponent(id)}/run`, "POST", {});
      setDeclStatusLocal(id, "queued", "ส่งเข้าคิว RPA แล้ว");
      ok++;
    } catch (e) {
      const d = DECLS.find((x) => x.id === id);
      fails.push(`${(d && d.invoice_number) || id}: ${e.message}`);
    } finally { RUN_INFLIGHT.delete(id); }
  }
  selected.clear();
  if (fails.length) toast(`ส่งเข้าคิว ${ok} รายการ · ไม่สำเร็จ ${fails.length} — ${fails.slice(0, 2).join(" · ")}`, "error", 10000);
  else toast(`ส่ง ${ok} รายการเข้าคิวแล้ว (⏱ ประมาณ ${totalEst})`, "info");
  renderList();
}

function setDeclStatusLocal(id, status, message) {
  const d = DECLS.find((x) => x.id === id);
  if (d) { d.status = status; if (message !== undefined) d.status_message = message; }
  renderList();
  checkWatched(id, status);
}

// ============================================================
//  Modal: รายละเอียด / แก้ไข
// ============================================================
let detailId = null;
let detailJobId = null;   // job ล่าสุดของใบที่เปิดอยู่ (ใช้ดู log เต็ม)
let detailValidation = null;   // ผลตรวจข้อมูลก่อนรัน (validateDeclaration)
let detailWizard = false;      // true = เปิดจากการอัปโหลด (ขั้นที่ 3 ตรวจสอบ) → โชว์แบนเนอร์ wizard
async function openDetail(id, opts) {
  detailId = id;
  $("mdRun").disabled = true;   // รอข้อมูลใบนี้ก่อน (ไม่งั้นค้างสถานะปุ่มของใบที่เปิดก่อนหน้า)
  detailWizard = !!(opts && opts.wizard);
  const box = $("mdBody");
  $("modalDetail").style.display = "flex";
  // เปิดทันทีจากข้อมูลในลิสต์ (โหลดมาแล้ว) → ไม่ต้องรอ API (แก้ "โหลดนาน" ของ free tier)
  //   จากนั้น API จะเติมรายการสินค้า + validation ให้ครบ
  const cached = DECLS.find((x) => x.id === id);
  if (cached) {
    $("mdTitle").textContent = `${detailWizard ? "ตรวจสอบ — " : ""}${cached.customer_name || "ใบขน"} ${cached.invoice_number ? "/ " + cached.invoice_number : ""}`;
    renderDetailForm(cached, null, null);
    const cachedRan = !!(cached.doc_status || String(cached.declaration_no ?? "").trim() || ["done", "partial", "running", "edited"].includes(cached.status));
    loadDetailDocs(cached.customer_name, cached.invoice_number, cachedRan);
    loadDetailDocImages(cached.customer_name, cached.invoice_number);
  } else {
    box.innerHTML = '<p class="muted">กำลังโหลด…</p>';
  }
  try {
    const r = await api(`/api/declarations/${encodeURIComponent(id)}`);
    const d = r.declaration || {};
    detailJobId = d.last_job_id || null;        // เก็บไว้ให้ปุ่ม "ดู log เต็ม" ใช้
    $("mdTitle").textContent = `${detailWizard ? "ตรวจสอบ — " : ""}${d.customer_name || "ใบขน"} ${d.invoice_number ? "/ " + d.invoice_number : ""}`;
    detailValidation = r.validation || null;     // เก็บผลตรวจข้อมูลก่อนรัน
    renderDetailForm(d, r.errorSummary, r.validation);
    // ไฟล์ผลลัพธ์ = ของ "ใบนี้" เท่านั้น → โชว์ก็ต่อเมื่อใบนี้รันแล้วจริง
    // (documents match ด้วย customer+invoice → ใบใหม่ที่ invoice ซ้ำจะไม่ดึงไฟล์ของใบเก่ามาโชว์)
    const declRan = !!(d.doc_status || String(d.declaration_no ?? "").trim()
      || ["done", "partial", "running", "edited"].includes(d.status));
    loadDetailDocs(d.customer_name, d.invoice_number, declRan);
    loadDetailDocImages(d.customer_name, d.invoice_number);   // โชว์เอกสารต้นฉบับเป็นภาพ (ตรวจเทียบ)
    // ปุ่มรันใน modal — disable ถ้าข้อมูลไม่ครบ (validation.ok=false) เพื่อกันรันแล้วไม่ผ่าน
    const running = d.status === "running" || d.status === "queued";
    const invalid = r.validation && r.validation.ok === false;
    $("mdRun").disabled = running || invalid;
    $("mdRun").title = invalid ? "ข้อมูลยังไม่ครบ — กรุณาแก้ไขตามรายการด้านบนก่อนนำเข้า" : "";
    // ปุ่ม "แก้ไขและรัน RPA" — เปิดเฉพาะเมื่อมีเลขใบขน DCTK (ใช้ค้นใบเดิม)
    const hasDeclNo = !!String(d.declaration_no ?? "").trim();
    const mdEdit = $("mdEdit");
    mdEdit.disabled = running || !hasDeclNo;
    mdEdit.title = hasDeclNo ? "ค้นใบเดิมในระบบกรมฯ ด้วยเลขที่อ้างอิง แล้วแก้ไขข้อมูล" : "ต้องมีเลขที่อ้างอิงของกรมฯ ก่อน";
  } catch (e) { box.innerHTML = `<p class="note">โหลดไม่ได้: ${escapeHtml(e.message)}</p>`; }
}

// รายการสินค้า (Page 3 "ส่วนรายละเอียด") จัดกลุ่มตาม DCTK: สินค้า → ปริมาณ → น้ำหนัก → หีบห่อ → ราคา
//   entry: [key, label] | [key, label, {full}] | [label, {derived, section}] (derived = คำนวณอัตโนมัติ read-only)
//   {section:"..."} = ขึ้นหัวข้อกลุ่มก่อนช่องนี้; {full} = กว้างเต็มแถว
const ITEM_FIELDS = [
  ["description_eng", "รหัสสินค้า (คำค้น master)", { full: true }],
  ["description_eng_field", "คำอธิบายสินค้าภาษาอังกฤษ", { full: true }],
  ["product_description_thai", "คำอธิบายสินค้าภาษาไทย", { full: true }],
  ["brand_name", "ยี่ห้อสินค้า"],
  ["export_tariff", "พิกัดศุลกากร"],
  // --- ปริมาณ (ใบกำกับ = TO, ใบขน = TNE; จำนวนเท่ากัน) ---
  ["net_weight_ton", "ปริมาณในใบกำกับ — จำนวน", { section: "ปริมาณ" }],
  ["net_weight_unit_code", "ปริมาณในใบกำกับ — หน่วย"],
  ["__qty_dec", "ปริมาณในใบขน — จำนวน", { derived: (it) => it.net_weight_ton != null ? String(it.net_weight_ton) : "" }],
  ["customs_unit_code", "ปริมาณในใบขน — หน่วย"],
  // --- น้ำหนัก ---
  ["net_weight_kg", "น้ำหนักสุทธิ (KGM)", { section: "น้ำหนัก" }],
  ["gross_weight_kg", "น้ำหนักรวมหีบห่อ (KGM)"],
  // --- หีบห่อ ---
  ["container_or_volume_qty", "จำนวนหีบห่อ", { section: "หีบห่อ" }],
  ["container_unit_code", "หน่วยหีบห่อ"],
  // --- ราคา (สกุลเงิน = สกุลหลัก; ราคา/หน่วย = ราคา ÷ ปริมาณ) ---
  ["amount", "ราคา — จำนวน", { section: "ราคา" }],
  ["__unit_price", "ราคา/หน่วย (auto)", { derived: (it) => {
    const a = parseFloat(it.amount), q = parseFloat(it.net_weight_ton);
    return (a && q) ? (a / q).toFixed(5) : "";
  } }],
  ["insurance", "ค่าประกัน — จำนวน"],
];

// state ของ items ที่กำลังแก้ (mutable) — sync กับตารางในหน้า detail
let editItems = [];

function renderItemFieldCell(it, idx, k, label, opts) {
  const full = opts && opts.full ? "fld-full" : "";
  if (opts && typeof opts.derived === "function") {
    return `<div class="fld ${full}">
       <label>${escapeHtml(label)} <span class="fld-auto">อัตโนมัติ</span></label>
       <input class="inp inp-auto" value="${escapeHtml(opts.derived(it) || "")}" readonly tabindex="-1" />
     </div>`;
  }
  return `<div class="fld ${full}">
     <label>${escapeHtml(label)}</label>
     <input class="inp it-edit" data-i="${idx}" data-key="${k}" value="${escapeHtml(it[k] != null ? String(it[k]) : "")}" />
   </div>`;
}
/** 1 ช่องของรายการสินค้า จากนิยาม registry (ค่าเก็บใน editItems[idx] แบบ key ของ registry) */
function renderRegItemCell(it, idx, f) {
  const label = escapeHtml(f.label);
  const val = escapeHtml(it[f.key] != null ? String(it[f.key]) : "");
  const full = regIsMultiline(f) ? "fld-full" : "";
  if (f.computed) {
    return `<div class="fld ${full}"><label>${label} <span class="fld-auto">DCTK เติมเอง</span></label>
      <input class="inp inp-auto" value="${val}" readonly tabindex="-1" /></div>`;
  }
  const hint = (f.required ? '<span class="fld-req">*</span>' : "")
    + (f.fill ? "" : '<span class="fld-new" title="ช่องเสริม — กรอกด้วยตัวกรอกทั่วไป">ช่องเสริม</span>');
  if (f.options && f.options.length) {
    return `<div class="fld"><label>${label} ${hint}</label>
      ${regSelectHtml(f, val, "it-edit").replace('class="sel it-edit"', `class="sel it-edit" data-i="${idx}"`)}</div>`;
  }
  if (regIsMultiline(f)) {
    return `<div class="fld fld-full"><label>${label} ${hint}</label>
      <textarea class="inp it-edit" data-i="${idx}" data-key="${f.key}" rows="3">${val}</textarea></div>`;
  }
  if (f.type === "checkbox") {
    const on = /^(1|true|yes|y|on|ใช่)$/i.test(String(it[f.key] ?? ""));
    return `<div class="fld"><label>${label} ${hint}</label>
      <label class="switch switch-inline"><input type="checkbox" class="it-chk" data-i="${idx}" data-key="${f.key}" ${on ? "checked" : ""} /><span>เปิด</span></label></div>`;
  }
  return `<div class="fld ${full}"><label>${label} ${hint}</label>
    <input class="inp it-edit" data-i="${idx}" data-key="${f.key}" value="${val}" ${ruleAttrs(f)} /></div>`;
}

/** รหัสสินค้าของรายการหนึ่ง ๆ — ใน DCTK เก็บที่ช่อง "รหัสสินค้า" (คอลัมน์ description_eng)
 *  ใช้โชว์ที่หัวการ์ด เพื่อให้รู้ว่ากำลังดูรายการไหนโดยไม่ต้องเลื่อนหาในช่องนับสิบ */
function itemCodeBadge(it) {
  const code = String(it?.description_eng ?? it?.product_code ?? "").trim();
  if (!code) return "";
  return `<span class="chip-tag chip-product item-code" title="${escapeHtml(code)}">${escapeHtml(code)}</span>`;
}

function renderItemCard(it, idx, formPage = 3) {
  let html = "";
  if (REG_READY) {
    // ช่องของรายการสินค้าในหน้าที่ระบุ (3 = ทั่วไป · 4 = สิทธิประโยชน์)
    for (const g of regGroups(formPage, "item")) {
      html += `<div class="item-sec-title fld-full">${escapeHtml(g.title)}</div>`;
      for (const f of g.fields) html += renderRegItemCell(it, idx, f);
    }
  } else {
    for (const [k, label, opts] of ITEM_FIELDS) {
      if (opts && opts.section) html += `<div class="item-sec-title fld-full">${escapeHtml(opts.section)}</div>`;
      html += renderItemFieldCell(it, idx, k, label, opts);
    }
  }
  return `<div class="item-card">
    <div class="item-card-head">
      <span class="item-card-no">รายการ ${idx + 1}</span>
      ${itemCodeBadge(it)}
      <label class="item-foc-lbl"><input type="checkbox" class="it-foc" data-i="${idx}" ${it.is_foc ? "checked" : ""}> ของแถม (FOC)</label>
      <div style="flex:1"></div>
      <button class="btn btn-ghost btn-xs it-del" data-i="${idx}" title="ลบรายการ">${svgIcon("trash", 13)} ลบ</button>
    </div>
    <div class="item-grid">${html}</div>
  </div>`;
}

function renderItemsTable(formPage = 3) {
  const isP4 = formPage === 4;
  const cards = editItems.map((it, i) => renderItemCard(it, i, formPage)).join("")
    || '<div class="muted" style="padding:6px 0">ยังไม่มีรายการสินค้า — กด "เพิ่มรายการ" ในหน้า 3</div>';
  const title = isP4
    ? `สิทธิประโยชน์/ภาษีอากร — ต่อรายการสินค้า (${editItems.length})`
    : `รายการสินค้า (${editItems.length})`;
  const addBtn = isP4 ? "" : `<button class="btn btn-ghost btn-xs" id="itAdd">${svgIcon("plus", 12)} เพิ่มรายการ</button>`;
  const note = isP4
    ? '<p class="muted" style="margin:0 0 10px">ช่องเหล่านี้อยู่ในแท็บ "สิทธิประโยชน์/ภาษีอากร" ของหน้ารายการสินค้าในระบบกรมฯ · ตั้งค่าแยกได้ทีละรายการ</p>'
    : "";
  // ปุ่มบันทึกมีชุดเดียว (หน้า 3) — หน้า 4 แก้แล้วกดบันทึกที่หน้า 3 ได้เลย ข้อมูลชุดเดียวกัน
  const saveBtn = isP4 ? "" : `<button class="btn btn-primary btn-sm" id="itSave" style="margin-top:10px">${svgIcon("save", 13)} บันทึกรายการสินค้า</button>
    <span id="itSaved" class="saved" style="display:none">${svgIcon("check", 13)} บันทึกแล้ว</span>`;
  return `<div class="md-section">
    <div class="md-section-title">${title} ${addBtn}</div>
    ${note}
    <div class="item-cards" id="${isP4 ? "itBody4" : "itBody"}">${cards}</div>
    ${saveBtn}
  </div>`;
}

function bindItemsEvents() {
  bindOneItemsBody($("itBody"));
  bindOneItemsBody($("itBody4"));      // หน้า 4 = ข้อมูลชุดเดียวกัน คนละกลุ่มช่อง
  if ($("itAdd")) $("itAdd").onclick = () => { editItems.push({ description_eng: "", brand_name: "NO BRAND", is_foc: false }); refreshItemsTable(); };
  if ($("itSave")) $("itSave").onclick = saveItems;
}
function bindOneItemsBody(body) {
  if (!body) return;
  body.querySelectorAll(".it-edit").forEach((el) => (el.oninput = () => { editItems[+el.dataset.i][el.dataset.key] = el.value; }));
  body.querySelectorAll(".it-foc").forEach((el) => (el.onchange = () => { editItems[+el.dataset.i].is_foc = el.checked; }));
  body.querySelectorAll(".it-chk").forEach((el) => (el.onchange = () => { editItems[+el.dataset.i][el.dataset.key] = el.checked ? "1" : ""; }));
  body.querySelectorAll(".it-del").forEach((b) => (b.onclick = () => { editItems.splice(+b.dataset.i, 1); refreshItemsTable(); }));
}
function refreshItemsTable() {
  const sec = $("itBody")?.closest(".md-section");
  if (sec) sec.outerHTML = renderItemsTable(3);
  const sec4 = $("itBody4")?.closest(".md-section");
  if (sec4) sec4.outerHTML = renderItemsTable(4);
  bindItemsEvents();
}
async function saveItems() {
  if (!detailId) return;
  $("itSave").disabled = true;
  try {
    await api(`/api/declarations/${encodeURIComponent(detailId)}/items`, "PUT", { items: editItems });
    const sv = $("itSaved"); if (sv) { sv.style.display = "inline"; setTimeout(() => (sv.style.display = "none"), 2000); }
    toast("บันทึกรายการสินค้าแล้ว", "success");
  } catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
  finally { $("itSave").disabled = false; }
}

// ช่องที่ต้องกรอกได้หลายบรรทัด (textarea) — ให้ตรงกับเอกสารจริง เช่น เลขหมายหีบห่อ
const MULTILINE_FIELDS = { shipping_mark: 4, description_eng: 2 };
// entry รูปแบบ [key, label] หรือ [key, label, opts] — opts.derived(d)=ค่าคำนวณอัตโนมัติ (read-only ไม่บันทึก)
function renderFieldCell(k, label, d, opts) {
  // ช่องคำนวณอัตโนมัติ (สกุลเงินตามหลัก, หน่วย KGM ฯลฯ) — read-only ไม่บันทึก
  if (opts && typeof opts.derived === "function") {
    const dv = opts.derived(d) || "";
    return `<div class="fld">
      <label>${escapeHtml(label)} <span class="fld-auto">อัตโนมัติ</span></label>
      <input class="inp inp-auto" value="${escapeHtml(dv)}" readonly tabindex="-1" />
    </div>`;
  }
  const val = d[k] != null ? String(d[k]) : "";
  const rows = MULTILINE_FIELDS[k];
  if (rows) {
    return `<div class="fld fld-full">
      <label>${escapeHtml(label)}</label>
      <textarea class="inp md-edit" data-key="${k}" rows="${rows}" placeholder="ใส่ได้หลายบรรทัดตามเอกสาร">${escapeHtml(val)}</textarea>
    </div>`;
  }
  return `<div class="fld">
    <label>${escapeHtml(label)}</label>
    <input class="inp md-edit" data-key="${k}" value="${escapeHtml(val)}" />
  </div>`;
}
let detailPage = 1;   // แท็บหน้าที่เปิดอยู่ใน modal รายละเอียด (1/2/3)
function renderPageFields(pageNo, d) {
  return PAGE_FIELDS[pageNo].fields.map(([k, label, opts]) => renderFieldCell(k, label, d, opts)).join("");
}
function renderDetailForm(d, errorSummary, validation) {
  editItems = Array.isArray(d._items)
    ? d._items.map((it) => (REG_READY ? { line_no: it.line_no, ...rowToRegFields(it, "item") } : { ...it }))
    : [];
  // ใบนี้มีไฟล์ใบขน (ผลลัพธ์) ให้เปิดดูไหม — done/partial/มีเลขใบขน
  const declHasFile = !!(d.doc_status || d.status === "done" || d.status === "partial" || String(d.declaration_no ?? "").trim());
  // แบนเนอร์ขั้น wizard (แสดงเฉพาะตอนเข้ามาจากการอัปโหลด → ขั้นที่ 3 ตรวจสอบ)
  const wizardBanner = detailWizard
    ? `<div class="eta-note" style="width:100%;box-sizing:border-box;margin-bottom:14px">
         AI อ่านเอกสารเรียบร้อยแล้ว — <b>&nbsp;กรุณาตรวจทานข้อมูลทั้ง 4 หน้าให้ตรงกับเอกสารด้านซ้าย</b>&nbsp; จากนั้นกด "บันทึก" แล้วจึง "นำเข้าระบบกรมฯ"
       </div>`
    : "";
  // แท็บ 3 หน้า ตาม DCTK (Page 1/2/3)
  const tabs = `
    <div class="md-tabs">
      <button class="md-tab" data-page="1">หน้า 1 · ใบขนสินค้าขาออก</button>
      <button class="md-tab" data-page="2">หน้า 2 · ใบกำกับสินค้า</button>
      <button class="md-tab" data-page="3">หน้า 3 · รายการสินค้า (${editItems.length})</button>
      ${REG_READY ? '<button class="md-tab" data-page="4">หน้า 4 · สิทธิประโยชน์/ภาษีอากร</button>' : ""}
    </div>`;
  // ซ้าย = เอกสารต้นฉบับ (ภาพ) · ขวา = ข้อมูลที่สกัด (ตรวจ/แก้) แบ่งเป็น 3 แท็บ
  $("mdBody").innerHTML = `
    <div class="md-review">
      <div class="md-pane md-docs-col">
        <div class="md-pane-title" style="justify-content:space-between">
          <span>📄 เอกสารต้นฉบับ <span class="muted" style="font-weight:400">— เลื่อนดูทุกไฟล์ทุกหน้า</span></span>
          ${declHasFile ? `<button class="btn btn-dark btn-xs" id="mdViewDecl" title="เปิดไฟล์ใบขนสินค้า (PDF) ที่ได้จาก DCTK">${svgIcon("file", 13)} ดูใบขน PDF</button>` : ""}
        </div>
        <div id="mdDocsPane" class="doc-viewer"><div class="doc-empty">กำลังโหลดเอกสาร…</div></div>
      </div>
      <div class="md-pane md-form-col">
        <div class="md-pane-title">✏️ ข้อมูลที่สกัดได้ <span class="muted" style="font-weight:400">— ตรวจ/แก้ก่อนรัน</span></div>
        ${wizardBanner}
        <div class="md-status">สถานะ: ${statusBadge(d.status, d.status_message, d.doc_status)} ${d.status_message ? `<span class="muted">${escapeHtml(d.status_message)}</span>` : ""}</div>
        ${renderValidationBox(validation)}
        ${renderErrorBox(errorSummary, detailJobId)}
        ${tabs}
        <div class="md-tabpanel" data-page="1">${renderDetailPage(1, d)}</div>
        <div class="md-tabpanel" data-page="2">${renderDetailPage(2, d)}</div>
        <div class="md-tabpanel" data-page="3">${renderItemsTable()}</div>
        ${REG_READY ? `<div class="md-tabpanel" data-page="4">${renderItemsTable(4)}</div>` : ""}
        <div class="md-section"><div class="md-section-title">📎 ไฟล์ผลลัพธ์ (ใบขน/แคปหน้าจอ)</div><div id="mdDocs" class="att-list muted">กำลังโหลด…</div></div>
      </div>
    </div>
  `;
  bindItemsEvents();
  bindErrorBox(detailJobId);
  bindDetailTabs();
  bindRegToolbar($("mdBody"));
}

/** เนื้อหาแท็บหน้า 1/2 — ใช้ทะเบียนช่องถ้าโหลดได้ ไม่งั้น fallback ฟอร์มเดิม */
function renderDetailPage(n, d) {
  return REG_READY
    ? renderRegPage(n, d, "md-edit")
    : `<div class="md-grid">${renderPageFields(n, d)}</div>`;
}
// สลับแท็บหน้า 1/2/3 (โชว์ทีละหน้า) — ฟิลด์ทุกหน้ายังอยู่ใน DOM จึงบันทึกครบทุกหน้า
function bindDetailTabs() {
  const setPage = (n) => {
    detailPage = n;
    $("mdBody").querySelectorAll(".md-tab").forEach((t) => t.classList.toggle("active", +t.dataset.page === n));
    $("mdBody").querySelectorAll(".md-tabpanel").forEach((p) => (p.style.display = +p.dataset.page === n ? "" : "none"));
  };
  $("mdBody").querySelectorAll(".md-tab").forEach((t) => (t.onclick = () => setPage(+t.dataset.page)));
  setPage(detailPage);
  // ปุ่มดูใบขน PDF ในแผงเอกสาร (เปิดไฟล์ผลลัพธ์ของใบนี้)
  if ($("mdViewDecl")) $("mdViewDecl").onclick = () => openLatestPdf(detailId);
}

// ---- กล่อง "ข้อมูลที่ต้องแก้ก่อนรัน" (ตรวจก่อนรัน — กันรันแล้วไม่ผ่าน) ----
// validation มาจาก backend (validateDeclaration): { ok, issues:[{level,field,message,itemLine}] }
function renderValidationBox(validation) {
  if (!validation || !Array.isArray(validation.issues) || !validation.issues.length) return "";
  const errs = validation.issues.filter((i) => i.level === "error");
  const warns = validation.issues.filter((i) => i.level === "warn");
  if (!errs.length && !warns.length) return "";
  const li = (it) => {
    const icon = it.level === "error" ? "✗" : "⚠";
    return `<li class="vld-item vld-${it.level}"><span class="vld-ic">${icon}</span> ${escapeHtml(it.message)}</li>`;
  };
  const headClass = errs.length ? "vld-box-err" : "vld-box-warn";
  const title = errs.length
    ? `${svgIcon("x", 14)} ข้อมูลไม่ครบ — ต้องแก้ ${errs.length} จุดก่อนรัน`
    : `${svgIcon("list", 14)} ตรวจสอบข้อมูล (${warns.length} จุด)`;
  return `<div class="vld-box ${headClass}">
    <div class="vld-title">${title}</div>
    <ul class="vld-list">${errs.map(li).join("")}${warns.map(li).join("")}</ul>
    ${errs.length ? `<div class="vld-foot">แก้ไขในฟอร์ม/ตารางด้านล่าง แล้วกด "บันทึก" — ปุ่มรันจะเปิดเมื่อข้อมูลครบ</div>` : ""}
  </div>`;
}

// ---- กล่อง "สาเหตุที่ไม่สำเร็จ" (แสดงเฉพาะใบที่ error) ----
// summary มาจาก backend (summarizeJobError) — สรุปอ่านง่าย + ปุ่มดู log เต็ม
function renderErrorBox(summary, jobId) {
  if (!summary || !summary.failed) return "";
  // เด้งแดงช่องข้อมูลที่มีปัญหา (affectedFields จาก backend)
  if (Array.isArray(summary.affectedFields) && summary.affectedFields.length) {
    setTimeout(() => highlightFields(summary.affectedFields), 50);
  }
  // รายการเทคนิค (ซ่อนใต้ "รายละเอียดทางเทคนิค" — ลูกค้าไม่ต้องอ่าน)
  const issuesHtml = (summary.issues || []).map((it) => {
    const icon = it.level === "error" ? "✗" : "⚠";
    const where = it.where ? `<span class="err-where">${escapeHtml(it.where)}</span>` : "";
    return `<li class="err-item err-${it.level}"><span class="err-ic">${icon}</span> ${escapeHtml(it.text)} ${where}</li>`;
  }).join("");
  // คำแนะนำภาษาคน (humanHint) — เด่นสุด บอกว่าต้องทำอะไร
  const hint = summary.humanHint
    ? `<div class="err-hint">💡 ${escapeHtml(summary.humanHint)}</div>`
    : `<div class="err-hint">💡 แก้ไขข้อมูลตามที่แจ้ง แล้วกด "รัน" ใหม่อีกครั้ง</div>`;
  const logBtn = jobId
    ? `<button class="btn btn-ghost btn-xs" id="errLogBtn">${svgIcon("list", 12)} รายละเอียดทางเทคนิค</button>`
    : "";
  // กล่องสรุปสำหรับลูกค้า: พาดหัวภาษาคน + คำแนะนำ + (รายละเอียดเทคนิคซ่อนไว้)
  return `<div class="err-box">
    <div class="err-head">
      <span class="err-title">${svgIcon("x", 14)} ทำรายการไม่สำเร็จ</span>
    </div>
    <div class="err-headline">${escapeHtml(summary.headline || "")}</div>
    ${hint}
    <div class="err-foot">${logBtn}</div>
    <div id="errLogWrap" class="err-log-wrap" style="display:none">
      ${issuesHtml ? `<ul class="err-list">${issuesHtml}</ul>` : ""}
      <pre id="errLogPre" class="err-log">กำลังโหลด log…</pre>
    </div>
  </div>`;
}

// เด้งแดงช่องข้อมูลที่มีปัญหา (เพิ่ม class .fld-error ที่ input / ตารางรายการ)
function highlightFields(fields) {
  // เคลียร์ของเดิมก่อน
  document.querySelectorAll(".fld-error").forEach((el) => el.classList.remove("fld-error"));
  for (const f of fields) {
    if (f === "รายการสินค้า") {
      // เด้งแดงบล็อกการ์ดรายการสินค้าทั้งหมด
      const box = $("itBody");
      if (box) box.classList.add("fld-error");
      continue;
    }
    // เด้งแดง input ที่ data-key ตรงกับ field
    const inp = document.querySelector(`.md-edit[data-key="${f}"]`);
    if (inp) inp.closest(".fld")?.classList.add("fld-error");
  }
}

function bindErrorBox(jobId) {
  const btn = $("errLogBtn");
  if (!btn || !jobId) return;
  let loaded = false;
  btn.onclick = async () => {
    const wrap = $("errLogWrap");
    const open = wrap.style.display !== "none";
    wrap.style.display = open ? "none" : "block";
    if (open || loaded) return;
    loaded = true;
    try {
      const r = await api(`/api/jobs/${encodeURIComponent(jobId)}/logs`);
      const lines = r.lines || [];
      $("errLogPre").textContent = lines.length ? lines.join("\n") : "ไม่มี log";
    } catch (e) {
      $("errLogPre").textContent = "โหลด log ไม่ได้: " + e.message;
      loaded = false;
    }
  };
}

async function loadDetailDocs(customer, invoice, declRan) {
  const box = $("mdDocs");
  if (!box) return;
  // ใบนี้ยังไม่รัน → ไม่ต้องดึงไฟล์ (กันเอาไฟล์ของใบอื่นที่ invoice ซ้ำมาโชว์)
  if (!declRan) { box.innerHTML = '<span class="muted">ยังไม่มีไฟล์ — ไฟล์ใบขนจะปรากฏหลังนำเข้าระบบกรมฯ สำเร็จ</span>'; return; }
  try {
    // ผูก declId → ดึงเฉพาะไฟล์ผลลัพธ์ของใบนี้ (กันไฟล์ปนใบ invoice ซ้ำ)
    const res = await api(`/api/declaration-documents?customer=${encodeURIComponent(customer || "")}&invoice=${encodeURIComponent(invoice || "")}&declId=${encodeURIComponent(detailId || "")}`);
    const docs = res.documents || [];
    // ไฟล์ผลลัพธ์เท่านั้น (ใบขน/แคป) — ไม่รวม source (source โชว์เป็นภาพในแผงซ้ายแล้ว)
    const out = docs.filter((doc) => doc.kind !== "source");
    box.innerHTML = out.length
      ? out.map((doc) => `<a href="${dlUrl(doc.storage_path, doc.public_url)}" target="_blank" rel="noopener" class="att">${svgIcon("file", 14)} ${escapeHtml(doc.filename)}</a>`).join("")
      : '<span class="muted">ยังไม่มีไฟล์ — กด "นำเข้าระบบกรมฯ" เพื่อสร้างใบขน</span>';
  } catch { box.textContent = "โหลดเอกสารไม่ได้"; }
}

// โชว์ "เอกสารต้นฉบับ" (kind=source) เป็นภาพ/PDF ทุกไฟล์ทุกหน้า — ให้ user ตรวจเทียบข้อมูลที่ AI สกัด
//   รูป → <img>, PDF → <iframe> (เบราว์เซอร์เรนเดอร์ทุกหน้าให้เอง), อื่น ๆ → ลิงก์เปิด/ดาวน์โหลด
async function loadDetailDocImages(customer, invoice) {
  const pane = $("mdDocsPane");
  if (!pane) return;
  try {
    const res = await api(`/api/declaration-documents?customer=${encodeURIComponent(customer || "")}&invoice=${encodeURIComponent(invoice || "")}`);
    let sources = (res.documents || []).filter((doc) => doc.kind === "source");
    // dedupe ตามชื่อไฟล์ — เก็บอันล่าสุด (กันซ้ำจากการอัปโหลด invoice เดิมหลายรอบ)
    const byName = new Map();
    for (const doc of sources) {
      const key = (doc.filename || "").trim().toLowerCase();
      const prev = byName.get(key);
      if (!prev || String(doc.created_at || "") > String(prev.created_at || "")) byName.set(key, doc);
    }
    sources = [...byName.values()];
    if (!sources.length) { pane.innerHTML = '<div class="doc-empty">ไม่มีเอกสารต้นฉบับแนบมากับใบนี้</div>'; return; }
    pane.innerHTML = sources.map((doc) => {
      const url = dlUrl(doc.storage_path, doc.public_url);
      const name = doc.filename || "เอกสาร";
      const lower = name.toLowerCase();
      let inner;
      let excelId = "";
      if (/\.(png|jpe?g|gif|webp)$/i.test(lower)) {
        inner = `<a href="${url}" target="_blank" rel="noopener"><img src="${url}" class="doc-img" alt="${escapeHtml(name)}" loading="lazy"></a>`;
      } else if (lower.endsWith(".pdf")) {
        // ซ่อน toolbar/navpane ของ PDF viewer ให้สะอาด + fit ความกว้าง (เลื่อนดูทุกหน้าในเฟรม)
        inner = `<iframe class="doc-frame" src="${url}#toolbar=0&navpanes=0&statusbar=0&view=FitH" title="${escapeHtml(name)}" loading="lazy"></iframe>`;
      } else if (/\.(xlsx?|csv)$/i.test(lower)) {
        // Excel/CSV → เรนเดอร์เป็นตาราง (SheetJS, client-side) โหลด async
        excelId = "xls-" + Math.random().toString(36).slice(2, 9);
        inner = `<div id="${excelId}" class="doc-excel"><div class="doc-empty">กำลังอ่าน Excel…</div></div>`;
      } else {
        inner = `<div class="doc-other">${svgIcon("file", 28)}<div style="margin:8px 0">ไฟล์นี้เปิดดูเป็นภาพไม่ได้ (${escapeHtml(name.split(".").pop() || "")})</div>
          <a class="btn btn-ghost btn-xs" href="${url}" target="_blank" rel="noopener">${svgIcon("file", 13)} เปิด/ดาวน์โหลด</a></div>`;
      }
      if (excelId) setTimeout(() => renderExcelInto(excelId, url, name), 0);
      return `<div class="doc-file"><div class="doc-file-name">${svgIcon("file", 13)} ${escapeHtml(name)} <a href="${url}" target="_blank" rel="noopener" class="muted" style="margin-left:auto;text-decoration:none" title="เปิดเต็มจอ">↗</a></div>${inner}</div>`;
    }).join("");
  } catch (e) {
    pane.innerHTML = `<div class="doc-empty">โหลดเอกสารต้นฉบับไม่ได้: ${escapeHtml(e.message)}</div>`;
  }
}

// โหลด SheetJS (xlsx) แบบ lazy — โหลดครั้งเดียวเมื่อมีไฟล์ Excel ให้แสดง (ไม่ถ่วงหน้าอื่น)
let _xlsxPromise = null;
function loadXlsxLib() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (_xlsxPromise) return _xlsxPromise;
  _xlsxPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/xlsx.full.min.js";
    s.onload = () => resolve(window.XLSX);
    s.onerror = () => { _xlsxPromise = null; reject(new Error("โหลด xlsx lib ไม่ได้")); };
    document.head.appendChild(s);
  });
  return _xlsxPromise;
}
// อ่านไฟล์ Excel/CSV → เรนเดอร์เป็นตาราง HTML (ทุกชีต) ลงใน element id
async function renderExcelInto(elId, url, name) {
  const el = document.getElementById(elId);
  if (!el) return;
  try {
    const XLSX = await loadXlsxLib();
    const res = await fetch(url);
    if (!res.ok) throw new Error("โหลดไฟล์ไม่ได้ (HTTP " + res.status + ")");
    const buf = await res.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array" });
    const parts = wb.SheetNames.map((sn) => {
      const tab = wb.SheetNames.length > 1 ? `<div class="xls-sheet-name">📄 ${escapeHtml(sn)}</div>` : "";
      const ws = wb.Sheets[sn];
      // ⚠ ชีตที่ไม่มีเซลล์เลย (ชีตว่าง/ชีตที่มีแต่รูป) จะไม่มีช่วงข้อมูล "!ref"
      //   SheetJS เรียก indexOf บนค่าที่ไม่มี แล้วโยน "Cannot read properties of undefined"
      //   ของเดิมเรนเดอร์ทุกชีตในนิพจน์เดียว ชีตเสียชีตเดียว = ไม่เห็นเอกสารทั้งไฟล์
      //   (ลูกค้าแจ้งจริง: ไฟล์ IN03462 เปิดดูในหน้าเว็บไม่ได้เลย ต้องโหลดไปเปิดเอง)
      if (!ws || !ws["!ref"]) return tab + '<div class="doc-empty">— ชีตนี้ไม่มีข้อมูล —</div>';
      try {
        return tab + `<div class="xls-table">${XLSX.utils.sheet_to_html(ws, { editable: false })}</div>`;
      } catch (err) {
        return tab + `<div class="doc-empty">แสดงชีตนี้ไม่ได้: ${escapeHtml(err.message)}</div>`;
      }
    });
    el.innerHTML = parts.join("") || '<div class="doc-empty">ไฟล์ Excel ว่าง</div>';
  } catch (e) {
    el.innerHTML = `<div class="doc-other">${svgIcon("file", 24)}<div style="margin:8px 0">แสดง Excel ไม่ได้: ${escapeHtml(e.message)}</div>
      <a class="btn btn-ghost btn-xs" href="${url}" target="_blank" rel="noopener">${svgIcon("file", 13)} ดาวน์โหลด</a></div>`;
  }
}

function closeDetail() { $("modalDetail").style.display = "none"; detailId = null; }

// ── กด Escape ปิดหน้าต่างที่เปิดอยู่ ────────────────────────────────────
//   ผู้ใช้คาดหวังแบบนี้กับทุกเว็บ ก่อนหน้านี้ต้องเล็งกดปุ่ม × มุมขวาบนอย่างเดียว
//   ปิดเฉพาะตัวที่อยู่บนสุด (ซ้อนกันได้ เช่น กล่องยืนยันบนหน้าต่างแก้ไข)
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  // ⚠ ห้ามใช้ offsetParent เช็คว่ามองเห็นไหม — .modal เป็น position:fixed
  //   ซึ่ง offsetParent เป็น null เสมอ ทำให้กรองทิ้งหมดทุกอัน
  const open = [...document.querySelectorAll(".modal")]
    .filter((m) => getComputedStyle(m).display !== "none");
  if (!open.length) return;
  const top = open[open.length - 1];
  // ใช้ปุ่มปิดของหน้าต่างนั้นถ้ามี เพื่อให้ logic เคลียร์ค่าทำงานเหมือนกดเอง
  const x = top.querySelector(".modal-x");
  if (x) x.click(); else top.style.display = "none";
});
$("mdClose").onclick = closeDetail;

// ---- Modal ดูไฟล์ (ใบขน PDF + แคปหน้าจอ) จากหน้ารายการเลย ----
const isImgFile = (name) => /\.(png|jpe?g|gif|webp)$/i.test(name || "");
function closeFiles() { $("modalFiles").style.display = "none"; }
$("filesClose").onclick = closeFiles;
$("filesCloseBtn").onclick = closeFiles;

// เปิดไฟล์ใบขน PDF ล่าสุดตรงๆ จากหน้ารายการ (ไม่ต้องเปิด modal)
async function openLatestPdf(id) {
  const d = DECLS.find((x) => x.id === id);
  if (!d) return;
  try {
    const res = await api(`/api/declaration-documents?customer=${encodeURIComponent(d.customer_name || "")}&invoice=${encodeURIComponent(d.invoice_number || "")}&declId=${encodeURIComponent(id || "")}`);
    const docs = res.documents || [];
    // เลือกใบขน PDF (declaration) ล่าสุด; ถ้าไม่มีก็ใบล่าสุดอะไรก็ได้
    const pdf = docs.find((x) => x.kind === "declaration") || docs[0];
    if (!pdf) { toast("ยังไม่มีไฟล์ใบขนสำหรับใบนี้", "error"); return; }
    window.open(dlUrl(pdf.storage_path, pdf.public_url), "_blank", "noopener");
  } catch (e) {
    toast("เปิดไฟล์ไม่ได้: " + e.message, "error");
  }
}

async function openFiles(id) {
  const d = DECLS.find((x) => x.id === id);
  if (!d) return;
  $("filesTitle").textContent = `ไฟล์เอกสาร — ${d.customer_name || "—"} (${d.invoice_number || "—"})`;
  const body = $("filesBody");
  body.innerHTML = '<p class="muted">กำลังโหลด…</p>';
  $("modalFiles").style.display = "flex";
  try {
    const res = await api(`/api/declaration-documents?customer=${encodeURIComponent(d.customer_name || "")}&invoice=${encodeURIComponent(d.invoice_number || "")}&declId=${encodeURIComponent(id || "")}`);
    const docs = res.documents || [];
    // 📸 ใบที่มีเลขอ้างอิง DCTK แล้ว → แคปหน้าจอทุกหน้าได้เสมอ (อ่านอย่างเดียว)
    const capBox = String(d.declaration_no ?? "").trim()
      ? `<div class="files-section"><button class="btn btn-ghost btn-xs actCapture" data-id="${d.id}">${svgIcon("camera", 13)} แคปหน้าจอใบนี้ใน DCTK (ทุกหน้า)</button>
           <span class="muted" style="font-size:12px"> อ่านอย่างเดียว ไม่แก้ไขใบ · ใช้เวลา 1–3 นาที</span></div>`
      : "";
    const wireCapture = () => {
      const b = body.querySelector(".actCapture");
      if (b) b.onclick = async () => {
        try { await requestCapture({ declarationId: b.dataset.id }); closeFiles(); }
        catch (e) { toast("ส่งคำสั่งแคปหน้าจอไม่สำเร็จ: " + e.message, "error"); }
      };
    };
    if (!docs.length) { body.innerHTML = capBox + '<p class="muted">ยังไม่มีไฟล์เอกสารสำหรับใบนี้</p>'; wireCapture(); return; }
    // แยก 2 กลุ่ม: ใบขน PDF (declaration) · แคปหน้าจอ PDF รวม (capture)
    //   (ไม่แสดง screenshot PNG แยกอีกแล้ว — รวมเป็น PDF เดียวพอ)
    const pdfs = docs.filter((x) => x.kind === "declaration");
    const captures = docs.filter((x) => x.kind === "capture");
    const fileRow = (doc) => {
      const url = dlUrl(doc.storage_path, doc.public_url);
      const img = isImgFile(doc.filename);
      return `<div class="file-card">
        ${img ? `<a href="${url}" target="_blank" rel="noopener"><img src="${url}" class="file-thumb" alt="${escapeHtml(doc.filename)}" loading="lazy"></a>`
              : `<div class="file-pdf">${svgIcon("file", 32)}</div>`}
        <div class="file-meta">
          <div class="file-name" title="${escapeHtml(doc.filename)}">${escapeHtml(doc.filename)}</div>
          <div class="file-actions">
            <a class="btn btn-ghost btn-xs" href="${url}" target="_blank" rel="noopener">${svgIcon("file", 13)} ดู</a>
            <a class="btn btn-dark btn-xs" href="${url}" download>${svgIcon("download", 13)} ดาวน์โหลด</a>
          </div>
        </div>
      </div>`;
    };
    // ถ้ามีเลขใบขนแล้ว แต่ยังไม่มีไฟล์ใบขนจริง (declaration) — เสนอ "พิมพ์ใบขนซ้ำ"
    //   (เกิดตอน finalize พลาดเพราะ DCTK ค้าง: ใบสร้างใน DCTK แล้ว ได้แต่ capture)
    const hasDeclNo = !!String(d.declaration_no ?? "").trim();
    const needsReprint = hasDeclNo && !pdfs.length;
    const reprintBox = needsReprint
      ? `<div class="files-section">
           <p class="muted" style="margin:0 0 8px">⚠ ยังไม่มีไฟล์ใบขนจริง (มีแต่แคปหน้าจอ) — ใบขน ${escapeHtml(String(d.declaration_no))} ถูกสร้างใน DCTK แล้ว กดพิมพ์ใบขนจริงออกมาได้</p>
           <button class="btn btn-dark btn-xs actReprint" data-id="${d.id}">${svgIcon("play", 13)} พิมพ์ใบขนซ้ำ (ดึง PDF จริงจาก DCTK)</button>
         </div>`
      : "";
    body.innerHTML = `
      ${capBox}
      ${reprintBox}
      ${pdfs.length ? `<div class="files-section"><div class="files-section-title">📄 ใบขนสินค้า (PDF)</div><div class="files-grid">${pdfs.map(fileRow).join("")}</div></div>` : ""}
      ${captures.length ? `<div class="files-section"><div class="files-section-title">📸 แคปหน้าจอ (PDF รวมทุกหน้า)</div><div class="files-grid">${captures.map(fileRow).join("")}</div></div>` : ""}
    ` || '<p class="muted">ยังไม่มีไฟล์</p>';
    wireCapture();
    const reBtn = body.querySelector(".actReprint");
    if (reBtn) reBtn.onclick = () => reprintDeclaration(reBtn.dataset.id);
  } catch (e) {
    body.innerHTML = `<p class="muted">โหลดไฟล์ไม่ได้: ${escapeHtml(e.message)}</p>`;
  }
}

// พิมพ์ใบขนซ้ำ — ส่ง RPA ไปค้นใบเดิมใน DCTK แล้วพิมพ์ PDF จริง (ไม่สร้างใบใหม่)
// ============================================================
//  📸 แคปหน้าจอใบขน (อ่านอย่างเดียว) — ปุ่มในหน้าไฟล์ของใบ + เมนูแคปหน้าจอ
// ============================================================
async function requestCapture(body) {
  const r = await api("/api/captures", "POST", body);
  toast(`ส่งคำสั่งแคปหน้าจอ ${r.ref} แล้ว — ใช้เวลาประมาณ 1–3 นาที ไฟล์จะขึ้นที่เมนู "แคปหน้าจอใบขน"${r.declarationId ? " และในหน้าไฟล์ของใบนี้" : ""}`, "success");
  return r;
}
let capTimer = null;
const JOB_PROGRESS = {};   // jobId → ข้อความขั้นล่าสุด (มาจาก SSE job-progress)
async function cancelJobById(jobId) {
  const ok = await confirmDialog("ยกเลิกงานนี้?<br>ถ้ายังรอคิวจะยกเลิกทันที ถ้ากำลังทำจะหยุดที่ขั้นถัดไป (แคปหน้าจออ่านอย่างเดียว ไม่แตะอะไรในใบ)", "ยกเลิกงาน", "ยกเลิกงาน", "stop");
  if (!ok) return;
  try {
    const r = await api(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, "POST", {});
    JOB_PROGRESS[jobId] = r.was === "pending" ? "" : r.message;
    toast(r.message || "ส่งคำสั่งยกเลิกแล้ว", "info");
  } catch (e) { toast("ยกเลิกไม่สำเร็จ: " + e.message, "error"); }
  loadCaptures();
}
// ── รายการแคปหน้าจอ: 1 แถว = 1 ครั้งที่สั่ง (งาน + ไฟล์ที่ได้) ดูได้ทันทีว่าเสร็จหรือยัง ──
const CAP_LIVE = ["pending", "claimed", "processing", "running"];
let capPage = 1;
let capSize = pageSizeGet("captures", 20);
function capSelectText(sel) {
  if (!sel) return "ทุกหน้าของใบ";
  if (sel.allItems) {
    const t = [sel.allItems.general && "ทั่วไป", sel.allItems.privilege && "สิทธิประโยชน์"].filter(Boolean).join(" + ");
    return `ทุกรายการ (${t})`;
  }
  const pages = [sel.header && "หัวใบ", sel.list && "ตารางใบกำกับ/รายการ", sel.invoice && "ฟอร์มใบกำกับ", sel.exchange && "การแลกเปลี่ยนข้อมูล"].filter(Boolean);
  const items = sel.items || [];
  const g = items.filter((x) => x.general).length, pr = items.filter((x) => x.privilege).length;
  const it = items.length ? `รายการ ${rangesText(new Set(items.map((x) => x.no)))}${g && pr ? " (ทั่วไป + สิทธิประโยชน์)" : g ? " (ทั่วไป)" : " (สิทธิประโยชน์)"}` : "";
  return [it, pages.join(" · ")].filter(Boolean).join(" · ") || "—";
}
async function loadCaptures() {
  clearTimeout(capTimer);
  let d;
  try { d = await api("/api/captures"); } catch (e) { $("capList").textContent = "โหลดไม่ได้: " + e.message; return; }
  const jobs = d.jobs || [];
  const docs = (d.documents || []).slice();
  // งานเก่า (ก่อนแนบไฟล์ไว้กับงาน) → จับคู่ไฟล์ด้วยเวลาที่งานจบ
  const used = new Set();
  const rows = jobs.map((j) => {
    const r = j.result || {};
    let file = r.file && r.file.storage_path ? r.file : null;   // งานรุ่นแรกแนบแค่ชื่อไฟล์ → จับคู่ด้วยเวลาแทน
    if (file) used.add(file.storage_path);
    else if (j.status === "done" && r.done) {
      const end = new Date(j.finished_at || j.created_at).getTime();
      const hit = docs.find((x) => !used.has(x.storage_path) && Math.abs(new Date(x.created_at).getTime() - end) < 120000);
      if (hit) { used.add(hit.storage_path); file = hit; }
    }
    return { at: j.created_at, job: j, file };
  });
  // ไฟล์ที่ไม่มีงานคู่ (เช่น แคปตอนสร้างใบตามที่ตั้งใน Master) → แสดงเป็นแถวเสร็จแล้ว
  for (const x of docs) if (!used.has(x.storage_path)) rows.push({ at: x.created_at, job: null, file: x, doc: x });
  rows.sort((a, b) => new Date(b.at) - new Date(a.at));
  const total = rows.length;
  // นับจากทั้งหมด (ไม่ใช่แค่หน้านี้) — งานที่กำลังทำต้องรู้เสมอแม้อยู่หน้าอื่น
  const nDone = rows.filter((x) => x.file).length, nLive = rows.filter((x) => x.job && CAP_LIVE.includes(x.job.status)).length;
  $("capSummary").textContent = `เสร็จ ${nDone} · กำลังทำ ${nLive}`;
  const capPages = Math.max(1, Math.ceil(total / capSize));
  if (capPage > capPages) capPage = capPages;
  const pageRows = rows.slice((capPage - 1) * capSize, capPage * capSize);
  $("capList").innerHTML = pageRows.length ? `<div class="table-scroll"><table class="dt cap-table"><thead><tr>
      <th>เวลาที่สั่ง</th><th>ใบขน</th><th>ส่วนที่แคป</th><th>สถานะ</th><th class="ta-right">ไฟล์</th></tr></thead><tbody>${pageRows.map((x) => {
      const j = x.job, p = (j && j.payload) || {}, r = (j && j.result) || {};
      const live = j && CAP_LIVE.includes(j.status);
      const who = [x.doc ? x.doc.customer : p.customer, (x.file && x.file.invoice) || r.invoice || (x.doc && x.doc.invoice)].filter(Boolean).join(" · ");
      const ref = p.ref || (x.doc && x.doc.invoice) || "";
      let st;
      if (x.file) st = `<span class="st st-done">✓ เสร็จแล้ว</span>${r.shots ? ` <span class="muted cap-sub">${r.shots} ภาพ</span>` : ""}`;
      else if (live) st = `<span class="st st-running">${j.status === "pending" ? "รอคิว" : "กำลังแคป…"}</span><div class="st-progress" data-progress="${j.id}">${escapeHtml(JOB_PROGRESS[j.id] || "")}</div>`;
      else if (r.stopped || j.status === "cancel") st = `<span class="st st-cancelled">ยกเลิกแล้ว</span>`;
      else st = `<span class="st st-error">ไม่สำเร็จ</span>`;
      const notes = [...(r.notes || []), (!x.file && j && j.error) || ""].filter(Boolean).join(" · ");
      if (notes) st += `<div class="muted cap-sub" title="${escapeHtml(notes)}">${escapeHtml(notes.slice(0, 120))}</div>`;
      const url = x.file ? dlUrl(x.file.storage_path, x.file.public_url) : "";
      const act = x.file
        ? `<a class="btn btn-ghost btn-xs" href="${url}" target="_blank" rel="noopener">${svgIcon("file", 13)} ดู</a>
           <a class="btn btn-dark btn-xs" href="${url}" download>${svgIcon("download", 13)} ดาวน์โหลด</a>`
        : live ? `<button class="btn btn-ghost btn-xs capCancel" data-id="${j.id}">${svgIcon("stop", 13)} ยกเลิก</button>`
        : ref ? `<button class="btn btn-ghost btn-xs capAgain" data-ref="${escapeHtml(ref)}">${svgIcon("refresh", 13)} สั่งใหม่</button>` : "";
      return `<tr class="${x.file ? "cap-row-done" : ""}"><td class="nowrap">${new Date(x.at).toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" })}</td>
        <td><b>${escapeHtml(ref)}</b>${who ? `<div class="muted cap-sub">${escapeHtml(who)}</div>` : ""}</td>
        <td class="cap-sel">${escapeHtml(x.doc ? "แคปอัตโนมัติตอนสร้างใบ" : capSelectText(p.select || null))}</td>
        <td>${st}</td><td class="ta-right nowrap">${act}</td></tr>`;
    }).join("")}</tbody></table></div><div class="pager pager-plain" id="capPager"></div>`
    : '<p class="muted">ยังไม่มีงานแคปหน้าจอ</p>';
  renderPager($("capPager"), {
    page: capPage, size: capSize, total,
    onPage: (p) => { capPage = p; loadCaptures().then(() => scrollToTop($("capList"))); },
    onSize: (n) => { capSize = n; pageSizeSet("captures", n); capPage = 1; loadCaptures(); },
  });
  $("capList").querySelectorAll(".capCancel").forEach((b) => (b.onclick = () => cancelJobById(b.dataset.id)));
  $("capList").querySelectorAll(".capAgain").forEach((b) => (b.onclick = () => { $("capRef").value = b.dataset.ref; startCapScan(); }));
  // มีงานค้าง → รีเฟรชเองทุก 10 วินาทีตอนอยู่หน้านี้
  if (nLive && $("page-captures").style.display !== "none") capTimer = setTimeout(loadCaptures, 10000);
}

// ── ขั้นเลือก: ดึงข้อมูลใบ → แสดงหน้า/รายการให้ติ๊ก (ค่าเริ่มต้น = ทุกหน้า ทุกรายการ) → แคปตามที่เลือก ──
let capScan = null;   // { jobId, ref, timer, t0, data }
const CAP_PAGES = [
  ["header", "หน้า 1 · ใบขนสินค้าขาออก (หัวใบ)"],
  ["list", "หน้า 2 · ตารางใบกำกับ & รายการสินค้า"],
  ["invoice", "ฟอร์มใบกำกับสินค้า"],
  ["exchange", "หน้า 3 · การแลกเปลี่ยนข้อมูล"],
];
function capPickHtml(inner) { $("capPick").innerHTML = `<div class="cap-pick">${inner}</div>`; }
let capScanStarting = false;   // กด Enter + คลิกปุ่มพร้อมกัน = ส่งงานดึงข้อมูล 2 งาน แล้วตัวเลือกโดนรีเซ็ตทุก 3 วิ
async function startCapScan() {
  const ref = $("capRef").value.trim();
  if (!ref) { toast("กรุณาใส่เลขอ้างอิง DCTK / เลขใบขน / เลขใบกำกับ", "error"); return; }
  if (capScanStarting) return;
  capScanStarting = true;
  if (capScan && capScan.timer) clearInterval(capScan.timer);
  let r;
  try { r = await api("/api/captures", "POST", { ref, mode: "scan" }); }
  catch (e) { toast("ดึงข้อมูลใบไม่สำเร็จ: " + e.message, "error"); return; }
  finally { capScanStarting = false; }
  capScan = { jobId: r.jobId, ref: r.ref, declarationId: r.declarationId, t0: Date.now(), timer: null, data: null };
  renderCapScanning();
  const jobId = r.jobId;
  capScan.timer = setInterval(() => pollCapScan(jobId), 3000);
}
function renderCapScanning(msg) {
  const s = Math.round((Date.now() - capScan.t0) / 1000);
  capPickHtml(`<div class="cap-scanning"><span class="task-spin"></span>
    <div><b>กำลังดึงรายการสินค้าในใบ ${escapeHtml(capScan.ref)}</b>
      <div class="muted" style="font-size:12px">${escapeHtml(msg || JOB_PROGRESS[capScan.jobId] || "รอคิว…")} · ${s} วินาที</div></div>
    <button class="btn btn-ghost btn-xs" id="capScanStop">${svgIcon("x", 13)} ยกเลิก</button></div>`);
  $("capScanStop").onclick = async () => {
    clearInterval(capScan.timer);
    await api(`/api/jobs/${encodeURIComponent(capScan.jobId)}/cancel`, "POST", {}).catch(() => {});
    capScan = null; $("capPick").innerHTML = ""; toast("ยกเลิกการดึงรายการแล้ว", "info");
  };
}
async function pollCapScan(jobId) {
  if (!capScan || (jobId && capScan.jobId !== jobId)) return;   // งานเก่าที่ถูกแทนที่แล้ว — ห้ามวาดทับตัวเลือกปัจจุบัน
  if (capScan.data) { clearInterval(capScan.timer); capScan.timer = null; return; }
  if (Date.now() - capScan.t0 > 10 * 60 * 1000) {               // เกิน 10 นาที = worker ไม่ตอบ — หยุดถามซ้ำ
    clearInterval(capScan.timer); capScan.timer = null;
    capPickHtml(`<div class="cap-err">${svgIcon("info", 16)} ดึงรายการสินค้าในใบ ${escapeHtml(capScan.ref)} นานเกิน 10 นาที — worker อาจไม่ได้ทำงาน ลองใหม่อีกครั้ง</div>`);
    return;
  }
  let j;
  try { j = (await api(`/api/jobs/${encodeURIComponent(capScan.jobId)}`)).job; } catch { renderCapScanning(); return; }
  if (CAP_LIVE.includes(j.status)) { renderCapScanning(); return; }
  clearInterval(capScan.timer); capScan.timer = null;
  const res = j.result || {};
  if (j.status === "done" && res.scan) { capScan.data = res.scan; renderCapChoices(); return; }
  const why = (res.notes || [])[0] || j.error || (res.stopped || j.status === "cancel" ? "ยกเลิกแล้ว" : "ไม่ทราบสาเหตุ");
  capPickHtml(`<div class="cap-err">${svgIcon("info", 16)} ดึงรายการสินค้าในใบ ${escapeHtml(capScan.ref)} ไม่สำเร็จ — ${escapeHtml(why)}
    <div class="muted" style="font-size:12px;margin-top:4px">ตรวจเลขใบแล้วลองใหม่ หรือกด "แคปทุกรายการเลย" เพื่อแคปโดยไม่ต้องเลือก</div></div>`);
}
/** ชื่อลูกค้าที่มี ( ) + ฯลฯ ใช้สร้าง RegExp ตรง ๆ ไม่ได้ */
function reEscape(s) { return String(s ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** "8-15, 18 - 20, 66 96" → Set ของเลขรายการ (ตัดเลขที่ไม่มีในใบทิ้ง) */
function parseItemRanges(text, valid) {
  const out = new Set();
  const max = valid.size ? Math.max(...valid) : 0;
  // ⚠ รวมช่องว่างรอบขีดก่อนแยกคำ ไม่งั้น "8 - 15" กลายเป็น 8 กับ 15 (ไม่ได้ 9–14)
  const norm = String(text).replace(/\s*[-–]\s*/g, "-");
  for (const part of norm.split(/[,\s;]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)-(\d+)$/);
    if (m) { let [x, y] = [Number(m[1]), Number(m[2])]; if (x > y) [x, y] = [y, x]; y = Math.min(y, max); for (let n = x; n <= y; n++) if (valid.has(n)) out.add(n); }
    else if (/^\d+$/.test(part) && valid.has(Number(part))) out.add(Number(part));
  }
  return out;
}
/** Set ของเลขรายการ → "8-15, 18-20, 66" (ไว้โชว์สรุป) */
function rangesText(nums) {
  const a = [...nums].sort((x, y) => x - y), out = [];
  for (let i = 0; i < a.length; i++) {
    let j = i; while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++;
    out.push(j > i ? `${a[i]}-${a[j]}` : `${a[i]}`); i = j;
  }
  return out.join(", ");
}
// เมนูนี้แคป "หน้ารายการสินค้า" ที่เลือก (แท็บทั่วไป + สิทธิประโยชน์) — ไม่ใช่ทุกหน้าแบบตอนสร้างใบขน
//   หน้าอื่นของใบ (หัวใบ ฯลฯ) ไม่แคป เว้นแต่ผู้ใช้เปิดเลือกเอง
function renderCapChoices() {
  const d = capScan.data;
  const inv = d.invoices || [], items = d.items || [];
  const valid = new Set(items.map((x) => x.no));
  const boiNos = items.filter((x) => x.boi).map((x) => x.no);
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && v !== "" ? n.toLocaleString("en-US", { maximumFractionDigits: 3 }) : (v || ""); };
  const head = [d.referenceNo, inv.map((x) => x.no).join(", "), inv[0] && inv[0].consignee].filter(Boolean).map(escapeHtml).join(" · ");
  capPickHtml(`
    <div class="cap-head">${svgIcon("check", 16)} <b>${head}</b>
      <span class="muted">· รายการสินค้า ${items.length} รายการ${boiNos.length ? ` · ใช้สิทธิ BOI ${boiNos.length} รายการ` : ""}</span></div>
    <div class="cap-step">1. เลือกรายการที่จะแคป</div>
    <div class="cap-range">
      <input class="inp" id="capRange" placeholder="พิมพ์เลขรายการ เช่น 8-15, 18-20, 66-96" />
      <button class="btn btn-dark btn-sm" id="capRangeApply">เลือกตามนี้</button>
      <span class="cap-range-sep"></span>
      <button class="btn btn-ghost btn-sm" id="capPickAll">ทั้งหมด</button>
      <button class="btn btn-ghost btn-sm" id="capPickNone">ไม่เลือก</button>
      ${boiNos.length ? `<button class="btn btn-ghost btn-sm" id="capPickBoi">เฉพาะ BOI (${boiNos.length})</button>` : ""}
    </div>
    ${items.length ? `<div class="table-scroll cap-items-wrap"><table class="dt cap-items"><thead><tr>
        <th style="width:40px" class="ta-center"><input type="checkbox" id="capAllItems" checked/></th>
        <th style="width:44px">ที่</th><th>สินค้า</th><th>พิกัด</th><th class="ta-right">ปริมาณ</th><th class="ta-right">ราคา</th><th>BOI</th>
      </tr></thead><tbody>${items.map((it) => `<tr data-no="${it.no}">
        <td class="ta-center"><input type="checkbox" class="capItem" data-no="${it.no}" checked/></td>
        <td>${it.no}</td>
        <td><b>${escapeHtml(it.productCode || "")}</b>${it.description && it.description !== it.productCode ? `<div class="muted cap-sub">${escapeHtml(it.description.slice(0, 90))}</div>` : ""}</td>
        <td class="nowrap">${escapeHtml(it.tariff || "")}</td>
        <td class="ta-right nowrap">${escapeHtml(num(it.quantity))} ${escapeHtml(it.unit || "")}</td>
        <td class="ta-right nowrap">${escapeHtml(num(it.amount))} ${escapeHtml(it.currency || "")}</td>
        <td>${it.boi ? `<span class="st st-running" title="${escapeHtml(it.boiLicense || "")}">BOI</span>` : ""}</td></tr>`).join("")}</tbody></table></div>`
      : '<p class="muted">ไม่พบรายการสินค้าในใบนี้</p>'}
    <div class="cap-step">2. แท็บของแต่ละรายการ</div>
    <div class="cap-pages">
      <label class="cap-opt"><input type="checkbox" id="capTabGen" checked/> ทั่วไป</label>
      <label class="cap-opt"><input type="checkbox" id="capTabPriv" checked/> สิทธิประโยชน์/ภาษีอากร</label>
    </div>
    <details class="cap-more"><summary>หน้าอื่นของใบ (ไม่บังคับ — ปกติไม่ต้องใช้)</summary>
      <div class="cap-pages" style="margin-top:8px">${CAP_PAGES.map(([k, t]) => `<label class="cap-opt"><input type="checkbox" class="capPg" value="${k}"/> ${t}</label>`).join("")}</div>
    </details>
    <div class="cap-foot">
      <span class="muted" id="capCount"></span>
      <span style="flex:1"></span>
      <button class="btn btn-ghost btn-sm" id="capClose">ปิด</button>
      <button class="btn btn-dark" id="capGo">${svgIcon("camera", 15)} แคปตามที่เลือก</button>
    </div>`);
  const box = $("capPick");
  const picked = () => new Set([...box.querySelectorAll(".capItem:checked")].map((c) => Number(c.dataset.no)));
  const setPicked = (set) => { box.querySelectorAll(".capItem").forEach((c) => (c.checked = set.has(Number(c.dataset.no)))); count(); };
  const count = () => {
    const sel = picked();
    const tabs = ($("capTabGen").checked ? 1 : 0) + ($("capTabPriv").checked ? 1 : 0);
    const pages = box.querySelectorAll(".capPg:checked").length;
    const n = sel.size * tabs + pages;
    const all = $("capAllItems");
    if (all) { all.checked = sel.size === items.length && items.length > 0; all.indeterminate = sel.size > 0 && sel.size < items.length; }
    box.querySelectorAll(".cap-items tbody tr").forEach((tr) => tr.classList.toggle("is-off", !sel.has(Number(tr.dataset.no))));
    const mins = Math.max(1, Math.round((60 + sel.size * (6 + 3 * tabs) + pages * 5) / 60));
    $("capCount").textContent = !n ? (sel.size && !tabs ? "ยังไม่ได้เลือกแท็บ" : "ยังไม่ได้เลือกรายการ")
      : `รายการ ${sel.size === items.length ? "ทั้งหมด" : rangesText(sel) || "-"} · ${n} ภาพ · ประมาณ ${mins} นาที`;
    $("capGo").disabled = !n;
  };
  box.querySelectorAll("input[type=checkbox]").forEach((el) => (el.onchange = count));
  if ($("capAllItems")) $("capAllItems").onchange = () => setPicked($("capAllItems").checked ? new Set(valid) : new Set());
  $("capPickAll").onclick = () => setPicked(new Set(valid));
  $("capPickNone").onclick = () => setPicked(new Set());
  if ($("capPickBoi")) $("capPickBoi").onclick = () => setPicked(new Set(boiNos));
  const applyRange = () => {
    const txt = $("capRange").value.trim();
    if (!txt) { toast("พิมพ์เลขรายการก่อน เช่น 8-15, 18-20", "error"); return; }
    const set = parseItemRanges(txt, valid);
    if (!set.size) { toast(`ไม่มีรายการตามที่พิมพ์ — ใบนี้มีรายการ 1–${items.length}`, "error"); return; }
    setPicked(set);
  };
  $("capRangeApply").onclick = applyRange;
  $("capRange").addEventListener("keydown", (e) => { if (e.key === "Enter") applyRange(); });
  $("capClose").onclick = () => { capScan = null; $("capPick").innerHTML = ""; };
  $("capGo").onclick = async () => {
    const sel = picked();
    const general = $("capTabGen").checked, privilege = $("capTabPriv").checked;
    const pg = new Set([...box.querySelectorAll(".capPg:checked")].map((c) => c.value));
    const select = { header: pg.has("header"), list: pg.has("list"), invoice: pg.has("invoice"), exchange: pg.has("exchange"),
      items: (general || privilege) ? [...sel].sort((a, b) => a - b).map((no) => ({ no, general, privilege })) : [] };
    $("capGo").disabled = true;
    try {
      await requestCapture({ ref: capScan.ref, select });
      capScan = null; $("capPick").innerHTML = ""; $("capRef").value = "";
      loadCaptures();
    } catch (e) { $("capGo").disabled = false; toast("ส่งคำสั่งแคปหน้าจอไม่สำเร็จ: " + e.message, "error"); }
  };
  count();
}
$("btnCapScan").onclick = startCapScan;
$("capRef").addEventListener("keydown", (e) => { if (e.key === "Enter") startCapScan(); });
$("btnCapture").onclick = async () => {
  const ref = $("capRef").value.trim();
  if (!ref) { toast("กรุณาใส่เลขอ้างอิง DCTK / เลขใบขน / เลขใบกำกับ", "error"); return; }
  // ทุกรายการ ทั้ง 2 แท็บ — ไม่รวมหัวใบ/หน้าอื่น (ต่างจากการแคปตอนสร้างใบขน)
  try { await requestCapture({ ref, select: { allItems: { general: true, privilege: true } } }); $("capRef").value = ""; loadCaptures(); }
  catch (e) { toast("ส่งคำสั่งแคปหน้าจอไม่สำเร็จ: " + e.message, "error"); }
};
$("btnRefreshCaptures").onclick = loadCaptures;

async function reprintDeclaration(id) {
  const d = DECLS.find((x) => x.id === id);
  if (!d) return;
  if (!confirm(`พิมพ์ใบขนซ้ำ?\n\n${d.customer_name || ""} — เลขใบขน ${d.declaration_no || ""}\n\nRPA จะเข้า DCTK ค้นใบนี้แล้วพิมพ์ PDF จริง (ไม่สร้างใบใหม่)`)) return;
  try {
    await api(`/api/declarations/${encodeURIComponent(id)}/reprint`, "POST", {});
    closeFiles();
    toast("ส่งเข้าคิวพิมพ์ใบขนซ้ำแล้ว — รอ worker พิมพ์ (ดูสถานะที่รายการ)", "success");
    setDeclStatusLocal(id, "queued", "ส่งเข้าคิวพิมพ์ใบขนซ้ำ");
  } catch (e) {
    toast("ส่งคำสั่งพิมพ์ซ้ำไม่สำเร็จ: " + e.message, "error");
  }
}

$("mdSave").onclick = async () => {
  if (!detailId) return;
  const patch = {};
  $("mdBody").querySelectorAll(".md-edit").forEach((inp) => (patch[inp.dataset.key] = inp.value.trim()));
  $("mdSave").disabled = true;
  try {
    await api(`/api/declarations/${encodeURIComponent(detailId)}`, "POST", patch);
    // ⚠ ต้องบันทึก "รายการสินค้า" ด้วย — ของเดิมส่งแต่ช่องหัวใบ
    //   ผู้ใช้แก้คำอธิบายสินค้า/ปริมาณ/Part No ในหน้า 3 แล้วกดบันทึก ค่าหายทุกครั้ง
    //   (ลูกค้าแจ้งเข้ามา: "เมื่อแก้แล้วกดบันทึกก็ไม่ save ให้")
    if (editItems.length) {
      await api(`/api/declarations/${encodeURIComponent(detailId)}/items`, "PUT", { items: editItems });
    }
    const ok = $("mdSaved"); ok.style.display = "inline";
    setTimeout(() => (ok.style.display = "none"), 2500);
    // sync local
    const d = DECLS.find((x) => x.id === detailId);
    if (d) Object.assign(d, patch);
    renderList();
    toast("บันทึกแล้ว", "success");
  } catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
  finally { $("mdSave").disabled = false; }
};

$("mdRun").onclick = async () => {
  if (!detailId) return;
  const id = detailId;
  closeDetail();
  await runDeclaration(id);
};

// แก้ไขและรัน RPA: บันทึก patch + ส่ง RPA ไปแก้ใบเดิมใน DCTK
$("mdEdit").onclick = async () => {
  if (!detailId) return;
  const id = detailId;
  const patch = {};
  $("mdBody").querySelectorAll(".md-edit").forEach((inp) => (patch[inp.dataset.key] = inp.value.trim()));
  const d = DECLS.find((x) => x.id === id);
  const name = d ? `${d.customer_name || ""} / ${d.invoice_number || ""}` : "";
  if (!confirm(`ส่ง RPA ไปแก้ไขใบเดิมใน DCTK?\n\n${name}\nเลขใบขน: ${patch.declaration_no || (d && d.declaration_no) || ""}`)) return;
  closeDetail();
  try {
    await api(`/api/declarations/${encodeURIComponent(id)}/edit`, "POST", patch);
    toast("ส่งเข้าคิวแก้ไข RPA แล้ว", "info");
    setDeclStatusLocal(id, "queued", "ส่งเข้าคิวแก้ไข RPA");
  } catch (e) { toast("แก้ไขไม่สำเร็จ: " + e.message, "error"); }
};

$("mdDelete").onclick = async () => {
  if (!detailId) return;
  const ok = await confirmDialog("ต้องการลบรายการนี้ถาวร?", "ลบรายการ");
  if (!ok) return;
  try {
    await api(`/api/declarations/${encodeURIComponent(detailId)}`, "DELETE");
    DECLS = DECLS.filter((x) => x.id !== detailId);
    closeDetail(); renderList();
    toast("ลบแล้ว", "success");
  } catch (e) { toast("ลบไม่สำเร็จ: " + e.message, "error"); }
};

// ============================================================
//  Modal: อัปโหลดไฟล์ → AI
// ============================================================
let uploadFiles = [];
let customerNames = []; // รายชื่อลูกค้าจาก customer_settings (cache)
async function loadCustomerNames() {
  try {
    const d = await api("/api/customer-settings");
    customerNames = (d.settings || []).map((s) => s.customer_name).filter(Boolean).sort();
  } catch { customerNames = []; }
  const sel = $("upCustomer");
  if (sel) sel.innerHTML = '<option value="">— ให้ AI ระบุเอง —</option>' +
    customerNames.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
  if (sel) sel.onchange = () => fillUploadTemplates(sel.value);
  await fillUploadTemplates("");
}

/** เติมรายการ Master ในหน้าอัปโหลด — กรองตามลูกค้าที่เลือก */
let uploadTemplates = [];
async function fillUploadTemplates(customer) {
  const sel = $("upTemplate");
  if (!sel) return;
  if (!uploadTemplates.length) {
    try {
      const r = await api("/api/templates");
      uploadTemplates = r.enabled === false ? [] : (r.templates || []);
    } catch { uploadTemplates = []; }
  }
  const c = (customer || "").trim().toUpperCase();
  const list = c ? uploadTemplates.filter((t) => (t.customer_name || "").toUpperCase() === c) : uploadTemplates;
  // เลือกลูกค้าแล้วไม่ต้องเอาชื่อลูกค้ามาซ้ำในทุกบรรทัด — เหลือแค่ Consignee · สินค้า จะอ่านง่ายกว่ามาก
  const label = (t) => {
    const n = String(t.name || "");
    return c ? n.replace(new RegExp(`^${reEscape(t.customer_name)}\\s*—\\s*`, "i"), "") || n : n;
  };
  sel.innerHTML = '<option value="">— เลือกให้อัตโนมัติจาก Consignee/สินค้า —</option>' +
    list.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(label(t))}</option>`).join("");
  sel.disabled = !list.length;
}
// ---- จัดการขั้นตอน wizard ของ modal อัปโหลด ----
function setUploadStep(n) {
  // สลับหน้า step 1/2
  $("upStep1").style.display = n === 1 ? "" : "none";
  $("upStep2").style.display = n === 2 ? "" : "none";
  $("upFoot1").style.display = n === 1 ? "" : "none";
  // ไฮไลต์ตัวบอกขั้นตอน
  document.querySelectorAll("#upSteps .wz-step").forEach((el) => {
    const s = Number(el.dataset.step);
    el.classList.toggle("active", s === n);
    el.classList.toggle("done", s < n);
  });
}
function openUpload() {
  uploadFiles = []; renderFileList(); $("upProgress").textContent = "";

  setUploadStep(1); loadCustomerNames(); $("modalUpload").style.display = "flex";
}
function closeUpload() {
  // ปิดหน้าต่างระหว่าง AI กำลังอ่าน = ยกเลิกงาน (ไม่งั้นรายการจะโผล่ขึ้นมาเองทีหลังแบบงง ๆ)
  //   ยกเว้นช่วงกำลังบันทึก — ปล่อยให้บันทึกจนเสร็จ (รายการจะขึ้นในตารางเอง)
  if (upTask && !upTask.cancelled && !upTask.saving) {
    if (!confirm("AI กำลังอ่านเอกสารอยู่ — ปิดหน้าต่างจะยกเลิกงานนี้ ต้องการยกเลิกไหม?")) return;
    cancelUploadTask();
  }
  $("modalUpload").style.display = "none";
}
$("btnUpload").onclick = openUpload;
$("upClose").onclick = closeUpload;
$("upCancel").onclick = closeUpload;
$("dropzone").onclick = () => $("fileInput").click();
$("fileInput").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };
$("dropzone").ondragover = (e) => { e.preventDefault(); $("dropzone").classList.add("drag"); };
$("dropzone").ondragleave = () => $("dropzone").classList.remove("drag");
$("dropzone").ondrop = (e) => { e.preventDefault(); $("dropzone").classList.remove("drag"); addFiles(e.dataTransfer.files); };

function addFiles(fileList) {
  for (const f of fileList) uploadFiles.push(f);
  renderFileList();
}
function renderFileList() {
  $("fileList").innerHTML = uploadFiles.map((f, i) =>
    `<div class="file-item">${svgIcon("file", 14)} <span>${escapeHtml(f.name)}</span> <span class="muted">(${(f.size / 1024).toFixed(0)} KB)</span>
     <button class="fi-del" data-i="${i}">${svgIcon("x", 13)}</button></div>`).join("");
  $("fileList").querySelectorAll(".fi-del").forEach((b) => (b.onclick = () => { uploadFiles.splice(Number(b.dataset.i), 1); renderFileList(); }));
  // โชว์ ETA เมื่อมีไฟล์แล้ว (เวลาสกัดคร่าว ๆ)
  const eta = $("upEta");
  if (eta) eta.style.display = uploadFiles.length ? "inline-flex" : "none";
}
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}
// งานอัปโหลดที่กำลังทำ (ให้ปุ่มยกเลิก/ปิดหน้าต่างหยุดงานได้)
let upTask = null;
function cancelUploadTask() {
  if (!upTask || upTask.cancelled || upTask.saving) return;
  upTask.cancelled = true;
  try { upTask.ctrl.abort(); } catch { /* */ }
  api(`/api/tasks/${upTask.id}/cancel`, "POST", {}).catch(() => {});
  $("upProcTitle").textContent = "กำลังยกเลิก…";
  $("upStop").disabled = true;
}
$("upStop").onclick = cancelUploadTask;
$("upSubmit").onclick = async () => {
  if (!uploadFiles.length) { toast("เลือกไฟล์ก่อน", "error"); return; }
  $("upSubmit").disabled = true;
  // → ขั้นที่ 2: กำลังประมวลผล
  setUploadStep(2);
  $("upProcTitle").textContent = "กำลังอ่านไฟล์…";
  $("upProgress").textContent = "";
  $("upErr").textContent = "";
  $("upStop").disabled = false;
  const task = upTask = { id: "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), ctrl: new AbortController(), cancelled: false };
  const t0 = Date.now();
  const tick = () => { const s = Math.round((Date.now() - t0) / 1000); $("upElapsed").textContent = s >= 60 ? `${Math.floor(s / 60)} นาที ${s % 60} วินาที` : `${s} วินาที`; };
  tick();
  const timer = setInterval(tick, 1000);
  // ขั้นตอนที่เซิร์ฟเวอร์ทำอยู่ (ส่งมาทาง SSE) → แสดงบรรทัดล่าสุด
  TASK_LISTENERS[task.id] = (line) => {
    if (task.cancelled) return;
    $("upProgress").textContent = line;
    // เซิร์ฟเวอร์เริ่มบันทึกรายการแล้ว — ยกเลิกตอนนี้จะได้รายการค้างครึ่ง ๆ (หน้าเว็บบอกว่ายกเลิก แต่รายการถูกสร้างแล้ว)
    if (/บันทึกรายการ/.test(line)) { task.saving = true; $("upStop").disabled = true; }
  };
  try {
    const files = [];
    for (const f of uploadFiles) {
      if (task.cancelled) throw Object.assign(new Error("ยกเลิกแล้ว"), { name: "AbortError" });
      files.push({ filename: f.name, mimeType: f.type, dataBase64: await fileToBase64(f) });
    }
    $("upProcTitle").textContent = "AI กำลังอ่านและสกัดข้อมูลจากเอกสาร…";
    const customer = $("upCustomer").value || "";
    const templateId = ($("upTemplate") || {}).value || "";
    // อัปโหลด = นำเข้ากรมฯ ต่อเลยเสมอ (คุณแพรวขอ: ไม่ต้องมีให้ติ๊ก) — ระบบหยุดเองถ้าเจอจุดน่าสงสัย
    const autoRun = true;
    askNotifyPermission();
    const r = await api("/api/upload", "POST", { files, customer, templateId, taskId: task.id, autoRun }, { signal: task.ctrl.signal });
    // งานเสร็จแล้ว → ปลดก่อนปิดหน้าต่าง ไม่งั้น closeUpload() ถามว่า "ยกเลิกไหม" แล้วถ้าตอบไม่ หน้าต่างค้างหมุนทั้งที่สร้างรายการแล้ว
    if (upTask === task) upTask = null;
    clearInterval(timer);
    closeUpload();
    await loadDecls().catch(() => {});   // รายการสร้างแล้ว — โหลดตารางพลาดก็ไม่ใช่ "สกัดไม่สำเร็จ"
    // → ขั้นที่ 3: เปิดหน้าตรวจสอบ (detail modal + เอกสารต้นฉบับเป็นภาพ)
    // ระบบปรับหน่วย/สกุลเงินให้ตรงรหัสกรมฯ → บอกผู้ใช้ด้วย จะได้ตรวจว่าถูกไหม
    const held = r && r.autoRun && r.autoRun.held;
    if (r && r.id && r.autoRun && r.autoRun.queued) {
      // ไม่มีจุดต้องตรวจ → ส่งเข้าคิวแล้ว ไม่ต้องเปิดหน้าตรวจ · จบแล้วเด้งแจ้งเอง
      watchDecl(r.id, `${r.customer || ""} / ${r.invoice || ""}`);
      toast(`AI อ่านแล้ว ไม่พบจุดต้องตรวจ — ${r.customer || ""} ${r.invoice ? "/ " + r.invoice : ""} ส่งเข้าคิวนำเข้ากรมฯ อัตโนมัติ · เสร็จแล้วจะแจ้งเตือน`, "success", 10000);
    } else if (r && r.id) {
      openDetail(r.id, { wizard: true });
    } else {
      toast(`สร้างรายการแล้ว: ${r.customer || ""} ${r.invoice ? "/ " + r.invoice : ""}`, "success");
    }
    // แจ้งท้ายสุด ไม่ให้ข้อความอื่นทับ
    const fixes = (r && Array.isArray(r.codeFixes)) ? r.codeFixes : [];
    const codeOnly = fixes.filter((f) => !f.master);
    const byMaster = fixes.filter((f) => f.master);
    if (codeOnly.length) {
      const lines = codeOnly.slice(0, 4).map((f) => `${f.label}: ${f.from} → ${f.to}`).join(" · ");
      toast(`ปรับให้ตรงรหัสกรมฯ ${codeOnly.length} ช่อง — ${lines}`, "success");
    }
    // เอกสารเขียนไม่ตรง Master (เช่น พิกัด) → ระบบใช้ค่า Master แต่ผู้ใช้ต้องรู้และตรวจ
    if (byMaster.length) {
      const lines = [...new Set(byMaster.map((f) => `${f.label}: เอกสารเขียน ${f.from} → ใช้ ${f.to}`))].slice(0, 3).join(" · ");
      toast(`⚠ ใช้ค่าตาม Master แทนที่เอกสารเขียน ${byMaster.length} รายการ — ${lines} · ตรวจก่อนรัน`, "error", 10000);
    }
    // ระบบเจอค่าที่ขัดกับเอกสาร แต่แก้ให้เองไม่ได้ → ต้องให้ผู้ใช้แก้ (ขึ้นท้ายสุด ค้างนาน)
    const warns = (r && Array.isArray(r.warnings)) ? r.warnings : [];
    if (warns.length && !held) toast(`⚠ ${warns.join(" · ")}`, "error", 15000);
    if (held) {
      const reasons = r.autoRun.reasons || [];
      await confirmDialog(
        `ระบบยังไม่ส่งใบนี้เข้ากรมฯ อัตโนมัติ เพราะเจอจุดที่ต้องตรวจ:<ul class="held-list">${reasons.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>ตรวจ/แก้ในหน้ารายละเอียด แล้วกด <b>"นำเข้าระบบกรมฯ"</b>`,
        "ต้องตรวจก่อนนำเข้ากรมฯ", "เข้าใจแล้ว", "check", { tone: "warn", noCancel: true });
    }
  } catch (e) {
    // กลับไปขั้นที่ 1 ให้แก้ไฟล์/ลองใหม่ พร้อมข้อความ error
    setUploadStep(1);
    if (isCancelError(e, task)) {
      $("upErr").textContent = "ยกเลิกแล้ว — ยังไม่ได้สร้างรายการ เลือกไฟล์แล้วกดใหม่ได้";
      toast("ยกเลิกการอ่านเอกสารแล้ว", "info");
    } else {
      $("upErr").textContent = "✗ " + e.message;
      toast("สกัดข้อมูลไม่สำเร็จ: " + e.message, "error");
    }
  } finally {
    clearInterval(timer);
    delete TASK_LISTENERS[task.id];
    if (upTask === task) upTask = null;
    $("upSubmit").disabled = false;
  }
};

// ============================================================
//  Modal: สร้างรายการเอง
// ============================================================
// ฟอร์มสร้างรายการเอง = ทุกช่องหัวใบ + เลขที่/วันที่ใบกำกับ (ที่เอาออกจากฟอร์มตรวจสอบ แต่ยังจำเป็นตอนสร้าง)
const CREATE_FIELDS = [
  ["invoice_number", "เลขที่ใบกำกับฯ (Invoice)"],
  ["invoice_date", "วันที่ใบกำกับฯ"],
  ...DECL_FIELDS,
];
let createPage = 1;         // แท็บที่เปิดอยู่ในฟอร์มสร้างใหม่
let createItems = [];       // รายการสินค้าของใบที่กำลังสร้าง
let createFromTemplateId = ""; // Master ที่เลือกเป็นฐาน ("" = เริ่มจากว่าง)

function openCreate(templateId) {
  createPage = 1;
  createItems = [];
  createFromTemplateId = "";
  if (!REG_READY) {
    // fallback: ฟอร์มเดิม (กรณีโหลดทะเบียนช่องไม่ได้)
    $("crBody").innerHTML = `<div class="md-grid">${CREATE_FIELDS.map(([k, label]) => {
      const rows = MULTILINE_FIELDS[k];
      return rows
        ? `<div class="fld fld-full"><label>${escapeHtml(label)}</label><textarea class="inp cr-edit" data-key="${k}" rows="${rows}" placeholder="ใส่ได้หลายบรรทัดตามเอกสาร"></textarea></div>`
        : `<div class="fld"><label>${escapeHtml(label)}</label><input class="inp cr-edit" data-key="${k}" /></div>`;
    }).join("")}</div>`;
    $("modalCreate").style.display = "flex";
    return;
  }
  renderCreateForm({});
  $("modalCreate").style.display = "flex";
  // ⚠ ต้อง await — เดิมยิงทิ้งไว้ ทำให้ตอนกด "สร้างใบ" จาก Master
  //   การโหลดรอบนี้มาเขียนทับ <select> ทีหลัง แล้วตัวที่เลือกไว้หายกลายเป็นว่าง
  return loadCreateTemplates().then(async () => {
    if (!templateId) return;
    const sel = $("crTemplate");
    if (!sel) return;
    sel.value = templateId;
    await applyCreateTemplate();
  });
}

/** ฟอร์มสร้างใบใหม่ = ทุกช่อง 3 หน้า (เหมือนหน้า DCTK จริง) + เลือก Master เป็นฐานได้ */
function renderCreateForm(row) {
  $("crBody").innerHTML = `
    <div class="reg-master-bar">
      <label>เริ่มจาก Master</label>
      <select class="sel" id="crTemplate"><option value="">— เริ่มจากฟอร์มว่าง —</option></select>
      <button class="btn btn-ghost btn-sm" id="crApplyTpl">${svgIcon("copy", 13)} ใช้ค่าจาก Master</button>
      <span class="muted" id="crTplNote"></span>
    </div>
    <div class="md-tabs">
      <button class="md-tab" data-page="1">หน้า 1 · ใบขนสินค้าขาออก</button>
      <button class="md-tab" data-page="2">หน้า 2 · ใบกำกับสินค้า</button>
      <button class="md-tab" data-page="3">หน้า 3 · รายการสินค้า (${createItems.length})</button>
      <button class="md-tab" data-page="4">หน้า 4 · สิทธิประโยชน์/ภาษีอากร</button>
    </div>
    <div class="md-tabpanel" data-page="1">${renderRegPage(1, row, "cr-edit")}</div>
    <div class="md-tabpanel" data-page="2">${renderRegPage(2, row, "cr-edit")}</div>
    <div class="md-tabpanel" data-page="3">${renderCreateItems(3)}</div>
    <div class="md-tabpanel" data-page="4">${renderCreateItems(4)}</div>
  `;
  const setPage = (n) => {
    createPage = n;
    $("crBody").querySelectorAll(".md-tab").forEach((t) => t.classList.toggle("active", +t.dataset.page === n));
    $("crBody").querySelectorAll(".md-tabpanel").forEach((p) => (p.style.display = +p.dataset.page === n ? "" : "none"));
  };
  $("crBody").querySelectorAll(".md-tab").forEach((t) => (t.onclick = () => setPage(+t.dataset.page)));
  setPage(createPage);
  bindRegToolbar($("crBody"));
  bindCreateItems();
  if ($("crApplyTpl")) $("crApplyTpl").onclick = applyCreateTemplate;
}

function renderCreateItems(formPage = 3) {
  const isP4 = formPage === 4;
  const cards = createItems.map((it, i) => `
    <div class="item-card">
      <div class="item-card-head"><b>รายการที่ ${i + 1}</b>${itemCodeBadge(it)}<div style="flex:1"></div>
        ${isP4 ? "" : `<button class="btn btn-ghost btn-xs cri-del" data-i="${i}">${svgIcon("trash", 13)} ลบ</button>`}</div>
      <div class="item-grid">${regGroups(formPage, "item").map((g) =>
        `<div class="item-sec-title fld-full">${escapeHtml(g.title)}</div>` +
        g.fields.map((f) => renderRegItemCell(it, i, f)).join("")).join("")}</div>
    </div>`).join("") || `<div class="muted" style="padding:6px 0">ยังไม่มีรายการสินค้า — กด "เพิ่มรายการ"${isP4 ? " ในหน้า 3" : ""}</div>`;
  return `<div class="md-section">
    <div class="md-section-title">${isP4 ? "สิทธิประโยชน์/ภาษีอากร — ต่อรายการ" : "รายการสินค้า"} (${createItems.length})
      ${isP4 ? "" : `<button class="btn btn-ghost btn-xs" id="criAdd">${svgIcon("plus", 12)} เพิ่มรายการ</button>`}</div>
    <div class="item-cards" id="${isP4 ? "criBody4" : "criBody"}">${cards}</div>
  </div>`;
}

function bindCreateItems() {
  bindOneCreateBody($("criBody"));
  bindOneCreateBody($("criBody4"));
  if ($("criAdd")) $("criAdd").onclick = () => { createItems.push({ brand_name: "NO BRAND" }); refreshCreateItems(); };
}
function bindOneCreateBody(body) {
  if (!body) return;
  body.querySelectorAll(".it-edit").forEach((el) => (el.oninput = () => { createItems[+el.dataset.i][el.dataset.key] = el.value; }));
  body.querySelectorAll(".it-chk").forEach((el) => (el.onchange = () => { createItems[+el.dataset.i][el.dataset.key] = el.checked ? "1" : ""; }));
  body.querySelectorAll(".cri-del").forEach((b) => (b.onclick = () => { createItems.splice(+b.dataset.i, 1); refreshCreateItems(); }));
}
function refreshCreateItems() {
  const sec = $("criBody")?.closest(".md-section");
  if (sec) sec.outerHTML = renderCreateItems(3);
  const sec4 = $("criBody4")?.closest(".md-section");
  if (sec4) sec4.outerHTML = renderCreateItems(4);
  bindCreateItems();
  const tab = $("crBody")?.querySelector('.md-tab[data-page="3"]');
  if (tab) tab.textContent = `หน้า 3 · รายการสินค้า (${createItems.length})`;
}

/** เติม dropdown เลือก Master ในฟอร์มสร้างใหม่ */
async function loadCreateTemplates() {
  const sel = $("crTemplate");
  if (!sel) return;
  try {
    const r = await api("/api/templates");
    if (!r.enabled) { $("crTplNote").textContent = "ยังไม่ได้สร้างตาราง Master (รัน sql/11)"; return; }
    sel.innerHTML = '<option value="">— เริ่มจากฟอร์มว่าง —</option>' +
      (r.templates || []).map((t) =>
        // ชื่อ Master ขึ้นต้นด้วยชื่อลูกค้าอยู่แล้ว — ไม่ต้องต่อท้ายซ้ำอีก
        `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}${t.is_default ? " ★" : ""}</option>`).join("");
  } catch { /* ไม่มี Master ก็สร้างจากว่างได้ */ }
}

/** กด "ใช้ค่าจาก Master" → เติมค่าลงฟอร์ม (ค่าที่กรอกไว้แล้วไม่ถูกทับ) */
async function applyCreateTemplate() {
  const id = $("crTemplate").value;
  if (!id) { toast("เลือก Master ก่อน", "error"); return; }
  try {
    const t = await api(`/api/templates/${encodeURIComponent(id)}`);
    createFromTemplateId = id;
    // ค่าที่ผู้ใช้พิมพ์ไว้แล้วชนะ Master เสมอ
    const typed = collectRegValues($("crBody"), "cr-edit");
    const merged = { extra_fields: {} };
    for (const f of REGISTRY) {
      if (f.scope !== "header" || f.computed) continue;
      const v = (typed[f.key] || "").trim() || (t.header || {})[f.key] || "";
      if (v === "") continue;
      if (f.column) merged[f.column] = v; else merged.extra_fields[f.key] = v;
    }
    if (!createItems.length && Array.isArray(t.items) && t.items.length) createItems = t.items.map((it) => ({ ...it }));
    renderCreateForm(merged);
    // renderCreateForm วาด #crBody ใหม่ทั้งก้อน → <select> รายการ Master ถูกล้างไปด้วย
    //   ต้องเติมรายการกลับก่อน ไม่งั้น .value = id ไม่ติด (ไม่มี option ให้เลือก)
    //   แล้วผู้ใช้จะเห็นช่องว่าง ทั้งที่เติมค่าจาก Master ไปแล้ว
    await loadCreateTemplates();
    $("crTemplate").value = id;
    $("crTplNote").textContent = `ใช้ค่าจาก "${t.name}" แล้ว — แก้ได้ตามต้องการ`;
    toast(`เติมค่าจาก Master "${t.name}" แล้ว`, "success");
  } catch (e) { toast("ใช้ Master ไม่สำเร็จ: " + e.message, "error"); }
}
function closeCreate() { $("modalCreate").style.display = "none"; }
$("btnCreate").onclick = () => openCreate();   // ห้ามส่ง event เข้าไปเป็น templateId
$("crClose").onclick = closeCreate;
$("crCancel").onclick = closeCreate;
$("crSubmit").onclick = async () => {
  const rec = {};
  $("crBody").querySelectorAll(".cr-edit").forEach((inp) => {
    const v = inp.type === "checkbox" ? (inp.checked ? "1" : "") : String(inp.value ?? "").trim();
    if (v) rec[inp.dataset.key] = v;
  });
  if (createItems.length) rec._items = createItems;
  if (!rec.customer_name) { toast("กรอกชื่อลูกค้าก่อน", "error"); return; }
  $("crSubmit").disabled = true;
  try {
    await api("/api/declarations", "POST", rec);
    closeCreate();
    toast("สร้างรายการแล้ว", "success");
    await loadDecls();
  } catch (e) { toast("สร้างไม่สำเร็จ: " + e.message, "error"); }
  finally { $("crSubmit").disabled = false; }
};

// ---- ดึงอีเมล (เปิด modal เลือก subject) ----
function closePoll() { $("modalPoll").style.display = "none"; }
$("btnPollEmail").onclick = () => { $("pollSubject").value = ""; $("modalPoll").style.display = "flex"; setTimeout(() => $("pollSubject").focus(), 50); };
$("pollClose").onclick = closePoll;
$("pollCancel").onclick = closePoll;

$("pollSubmit").onclick = async () => {
  const subject = $("pollSubject").value.trim();
  const b = $("pollSubmit"); b.disabled = true;
  closePoll();
  toast(subject ? `กำลังดึงอีเมล subject: "${subject}"…` : "กำลังดึงอีเมล…", "info");
  try {
    const r = await api("/api/gas/run", "POST", subject ? { subject } : {});
    if (r.ok) {
      const s = r.summary || {};
      toast(`ดึงอีเมลเสร็จ — ใหม่ ${s.done ?? 0} · ข้าม ${s.skip ?? 0}`, "success");
      await loadDecls();
    } else toast("ดึงอีเมลล้มเหลว: " + (r.error || ""), "error");
  } catch (e) { toast("ดึงอีเมลล้มเหลว: " + e.message, "error"); }
  finally { b.disabled = false; }
};

// ---- toolbar ----
$("btnRefresh").onclick = loadDecls;
// เปลี่ยนตัวกรอง → กลับไปหน้า 1 แล้วโหลดจาก server
$("filterCustomer").onchange = () => { declPage = 1; loadDecls(); };
$("filterStatus").onchange = () => { declPage = 1; loadDecls(); };
// คลิกการ์ดสถิติ = กรองตามสถานะนั้น (คลิกซ้ำ = ยกเลิกกรอง)
document.querySelectorAll("#page-list .stat-card[data-status]").forEach((c) => (c.onclick = () => {
  const v = c.dataset.status;
  $("filterStatus").value = $("filterStatus").value === v ? "" : v;
  declPage = 1; loadDecls();
}));
$("checkAll").onchange = () => {
  const visible = filteredDecls();
  if ($("checkAll").checked) visible.forEach((d) => selected.add(d.id));
  else visible.forEach((d) => selected.delete(d.id));
  renderList();
};
$("btnRunSel").onclick = runSelected;
$("btnDeleteSel").onclick = deleteSelected;
$("btnClearSel").onclick = () => { selected.clear(); renderList(); };

// ============================================================
//  Page routing
// ============================================================
const PAGE_META = {
  list: { title: "รายการใบขน", sub: "จัดการใบขนสินค้าทั้งหมดในที่เดียว" },
  masters: { title: "คลัง Master", sub: "ชุดค่าที่ใช้ซ้ำได้ของลูกค้าแต่ละราย แยกตาม Consignee และรหัสสินค้า" },
  captures: { title: "แคปหน้าจอใบขน", sub: "เลือกรายการสินค้าในใบขน DCTK แล้วแคปเป็น PDF (อ่านอย่างเดียว)" },
  history: { title: "ประวัติงาน", sub: "ประวัติการนำเข้าและเอกสารที่ระบบสร้าง" },
  settings: { title: "ตั้งค่า", sub: "Allowlist · AI · ตารางเวลา · RPA · ลูกค้า" },
};
function isAdmin() { return CURRENT_USER && CURRENT_USER.role === "admin"; }
function showPage(page) {
  const target = document.querySelector(`.nav-item[data-page="${page}"]`);
  if (target && target.dataset.admin === "true" && !isAdmin()) page = "list";
  document.querySelectorAll(".page").forEach((p) => (p.style.display = "none"));
  const el = $("page-" + page); if (el) el.style.display = "";
  document.querySelectorAll(".nav-item[data-page]").forEach((n) => n.classList.toggle("active", n.dataset.page === page));
  const meta = PAGE_META[page] || PAGE_META.list;
  $("pageTitle").textContent = meta.title; $("pageSubtitle").textContent = meta.sub;
  if (page === "list") loadDecls();
  if (page === "history") { loadJobs(); }
  if (page === "captures") loadCaptures();
  if (page === "masters") loadMasters();
  if (page === "settings") { loadRules(); loadEmailSchedule(); loadModel(); loadEmailRules(); loadConfig(); loadLoadingRules(); }
}
document.querySelectorAll(".nav-item[data-page]").forEach((n) => (n.onclick = (e) => { e.preventDefault(); showPage(n.dataset.page); }));

// ---- กฎสถานที่รับบรรทุก (loading) — คำนวณจากสถานที่ตรวจปล่อย (release) ----
let loadingRulesState = []; // [{prefix, port}]
function renderLoadingRules() {
  const box = $("loadingRules");
  if (!box) return;
  box.innerHTML = loadingRulesState.length
    ? loadingRulesState.map((r, i) => `
      <div class="lr-row">
        <span class="muted">ตรวจปล่อยขึ้นต้นด้วย</span>
        <input class="inp lr-prefix" data-i="${i}" value="${escapeHtml(r.prefix)}" placeholder="28" style="width:90px" />
        <span class="muted">→ รับบรรทุก</span>
        <input class="inp lr-port" data-i="${i}" value="${escapeHtml(r.port)}" placeholder="2801" style="width:110px" />
        <button class="btn btn-ghost btn-xs lr-del" data-i="${i}" title="ลบกฎ">${svgIcon("trash", 13)}</button>
      </div>`).join("")
    : '<p class="muted" style="margin:0">ยังไม่มีกฎพิเศษ — ทุกใบจะใช้รับบรรทุก = ตรวจปล่อย</p>';
  box.querySelectorAll(".lr-prefix").forEach((el) => (el.oninput = () => (loadingRulesState[+el.dataset.i].prefix = el.value.trim())));
  box.querySelectorAll(".lr-port").forEach((el) => (el.oninput = () => (loadingRulesState[+el.dataset.i].port = el.value.trim())));
  box.querySelectorAll(".lr-del").forEach((b) => (b.onclick = () => { loadingRulesState.splice(+b.dataset.i, 1); renderLoadingRules(); }));
}
async function loadLoadingRules() {
  try {
    const r = await api("/api/config/loading-rules");
    loadingRulesState = Object.entries(r.rules || {}).map(([prefix, port]) => ({ prefix, port: String(port) }));
  } catch { loadingRulesState = []; }
  renderLoadingRules();
}
if ($("btnAddLoadRule")) $("btnAddLoadRule").onclick = () => { loadingRulesState.push({ prefix: "", port: "" }); renderLoadingRules(); };
if ($("btnSaveLoadRules")) $("btnSaveLoadRules").onclick = async () => {
  const rules = {};
  for (const r of loadingRulesState) {
    const p = String(r.prefix || "").trim(), v = String(r.port || "").trim();
    if (/^\d{1,6}$/.test(p) && /^\d{1,6}$/.test(v)) rules[p] = v;
  }
  try {
    await api("/api/config/loading-rules", "POST", { rules });
    const sv = $("loadRulesSaved"); if (sv) { sv.style.display = "inline"; setTimeout(() => (sv.style.display = "none"), 2000); }
    toast("บันทึกกฎสถานที่รับบรรทุกแล้ว", "success");
  } catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
};

// ---- Settings sub-tabs ----
function showTab(tab) {
  document.querySelectorAll(".tab[data-tab]").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  document.querySelectorAll(".tab-panel[data-panel]").forEach((p) => (p.style.display = p.dataset.panel === tab ? "" : "none"));
  if (tab === "users") loadUsers();
}
document.querySelectorAll(".tab[data-tab]").forEach((t) => (t.onclick = () => showTab(t.dataset.tab)));

// ============================================================
//  ตั้งค่า — จัดการผู้ใช้ (admin)
// ============================================================
const ROLE_LABEL = { admin: "ผู้ดูแล", user: "ผู้ใช้ทั่วไป" };
async function loadUsers() {
  const body = $("usersBody");
  if (!body) return;
  try {
    const d = await api("/api/users");
    const users = d.users || [];
    if (!users.length) { body.innerHTML = '<tr><td colspan="5" class="empty">ยังไม่มีผู้ใช้</td></tr>'; return; }
    body.innerHTML = users.map((u) => `<tr>
      <td>${escapeHtml(u.email)}</td>
      <td><span class="st ${u.role === "admin" ? "st-edited" : "st-ready"}">${ROLE_LABEL[u.role] || u.role}</span></td>
      <td class="muted-cell">${u.confirmed ? "ใช้งานได้" : "รอยืนยัน"}</td>
      <td class="muted-cell">${fmtDate(u.created_at)}</td>
      <td class="ta-right"><button class="btn btn-ghost btn-xs icon-only delUser" data-id="${u.id}" data-email="${escapeHtml(u.email)}" title="ลบผู้ใช้">${svgIcon("trash", 14)}</button></td>
    </tr>`).join("");
    body.querySelectorAll(".delUser").forEach((b) => (b.onclick = () => deleteUser(b.dataset.id, b.dataset.email)));
  } catch (e) {
    $("userNote").textContent = "โหลดผู้ใช้ไม่ได้: " + e.message;
  }
}

async function addUser() {
  const email = $("newUserEmail").value.trim();
  const password = $("newUserPass").value;
  const role = $("newUserRole").value;
  if (!email || !password) { toast("กรอกอีเมลและรหัสผ่าน", "error"); return; }
  if (password.length < 6) { toast("รหัสผ่านต้องอย่างน้อย 6 ตัว", "error"); return; }
  $("btnAddUser").disabled = true;
  try {
    await api("/api/users", "POST", { email, password, role });
    $("newUserEmail").value = ""; $("newUserPass").value = ""; $("newUserRole").value = "user";
    toast("สร้างผู้ใช้แล้ว", "success");
    loadUsers();
  } catch (e) { toast("สร้างไม่สำเร็จ: " + e.message, "error"); }
  finally { $("btnAddUser").disabled = false; }
}

async function deleteUser(id, email) {
  const ok = await confirmDialog(`ต้องการลบผู้ใช้นี้ถาวร?<br><b>${escapeHtml(email)}</b>`, "ลบผู้ใช้");
  if (!ok) return;
  try {
    await api(`/api/users/${encodeURIComponent(id)}`, "DELETE");
    toast("ลบผู้ใช้แล้ว", "success");
    loadUsers();
  } catch (e) { toast("ลบไม่สำเร็จ: " + e.message, "error"); }
}

if ($("btnAddUser")) $("btnAddUser").onclick = addUser;

// ============================================================
//  ตั้งค่า — AI setup ลูกค้าใหม่ (subject → AI ร่าง logic → แก้ → บันทึก)
// ============================================================
let aiLastSampleCount = 0;
async function aiDraftRun(isRevise) {
  const customer = $("aiCustName").value.trim();
  const subject = $("aiSubject").value.trim();
  if (!subject) { toast("ใส่ Subject อีเมลตัวอย่างก่อน", "error"); return; }
  const note = $("aiSetupNote");
  const btn = isRevise ? $("btnAiRevise") : $("btnAiDraft");
  btn.disabled = true;
  note.textContent = "🤖 AI กำลังดึงอีเมล + วิเคราะห์… (อาจใช้เวลาสักครู่)";
  const task = startTask(isRevise ? "AI กำลังปรับคู่มือ" : "AI กำลังร่างคู่มือลูกค้า");
  task.update({ detail: "กำลังดึงอีเมลตัวอย่าง…" });
  TASK_LISTENERS[task.id] = (line) => { if (!task.cancelled) task.update({ detail: line }); };
  try {
    const payload = { customer_name: customer, subject, taskId: task.id };
    if (isRevise) { payload.comment = $("aiComment").value.trim(); payload.previousDraft = $("aiDraftText").value; }
    const r = await api("/api/customer-settings/ai-draft", "POST", payload, { signal: task.signal });
    $("aiDraftText").value = r.rules || "";
    $("aiDraftBox").style.display = "block";
    aiLastSampleCount = r.sampleCount || 0;
    $("aiSampleInfo").textContent = `วิเคราะห์จาก ${aiLastSampleCount} อีเมลตัวอย่าง`;
    if (isRevise) $("aiComment").value = "";
    note.textContent = "";
    toast(isRevise ? "AI ปรับคู่มือแล้ว" : "AI ร่างคู่มือเสร็จ — ตรวจ/แก้ได้", "success");
  } catch (e) {
    if (isCancelError(e, task)) { note.textContent = "ยกเลิกแล้ว"; toast("ยกเลิกแล้ว", "info"); }
    else { note.textContent = "✗ " + e.message; toast("AI วิเคราะห์ไม่สำเร็จ: " + e.message, "error"); }
  } finally {
    task.finish();
    delete TASK_LISTENERS[task.id];
    btn.disabled = false;
  }
}

async function aiSaveCustomer() {
  const customer = $("aiCustName").value.trim();
  const rules = $("aiDraftText").value.trim();
  if (!customer) { toast("ใส่ชื่อลูกค้าก่อน", "error"); return; }
  if (!rules) { toast("ยังไม่มีคู่มือให้บันทึก", "error"); return; }
  $("btnAiSave").disabled = true;
  try {
    // บันทึกเฉพาะ extraction_rules (allowed_fields/presets default ว่าง — ตั้งเพิ่มในตารางด้านล่างได้)
    await api("/api/customer-settings", "POST", { customer_name: customer, extraction_rules: rules });
    toast(`บันทึกลูกค้า "${customer}" แล้ว`, "success");
    // reset + โหลดตาราง field rules ใหม่ (ลูกค้าจะโผล่ในรายการด้านล่าง)
    $("aiDraftBox").style.display = "none";
    $("aiCustName").value = ""; $("aiSubject").value = ""; $("aiDraftText").value = "";
    if (typeof loadRules === "function") loadRules();
  } catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
  finally { $("btnAiSave").disabled = false; }
}

if ($("btnAiDraft")) $("btnAiDraft").onclick = () => aiDraftRun(false);
if ($("btnAiRevise")) $("btnAiRevise").onclick = () => aiDraftRun(true);
if ($("btnAiSave")) $("btnAiSave").onclick = aiSaveCustomer;

// ============================================================
//  ประวัติงาน + เอกสาร
// ============================================================
// ---- ประวัติงาน: filter ประเภท + แบ่งหน้า 10 รายการ/หน้า ----
let JOBS_PER_PAGE = pageSizeGet("jobs", 20);
let JOBS_ALL = [];     // ทุก job ที่โหลดมา (กรองแล้วตามประเภท)
let jobsPage = 1;
const JOB_TYPE_MAP = { rpa_import: "นำเข้าข้อมูล", rpa_edit: "แก้ไขใบเดิม", get_email: "ดึงอีเมล" };
const JOB_STATUS_MAP = { pending: "รอคิว", processing: "กำลังทำ", done: "เสร็จ", error: "ผิดพลาด", cancel: "ยกเลิก" };

async function loadJobs() {
  const type = ($("jobFilterType") && $("jobFilterType").value) || "";
  try {
    const d = await api(`/api/jobs${type ? `?type=${encodeURIComponent(type)}` : ""}`);
    JOBS_ALL = d.jobs || [];
    jobsPage = 1;
    renderJobs();
  } catch { /* ignore */ }
}

function renderJobs() {
  const body = $("jobsBody");
  if (!JOBS_ALL.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">ยังไม่มีประวัติ</td></tr>';
    $("jobsPager").innerHTML = "";
    return;
  }
  const totalPages = Math.max(1, Math.ceil(JOBS_ALL.length / JOBS_PER_PAGE));
  if (jobsPage > totalPages) jobsPage = totalPages;
  const start = (jobsPage - 1) * JOBS_PER_PAGE;
  const pageJobs = JOBS_ALL.slice(start, start + JOBS_PER_PAGE);
  body.innerHTML = pageJobs.map((j) => {
    const hasErr = j.status === "error" || (j.result && (j.result.errors ?? 0) > 0);
    const r = j.result
      ? `เสร็จ ${j.result.done ?? 0} · ผิด ${j.result.errors ?? 0}`
      : (j.error ? `<span class="job-err" title="${escapeHtml(String(j.error))}">${escapeHtml(String(j.error).slice(0, 50))}</span>` : "—");
    const by = j.trigger_source === "schedule" ? "ตั้งเวลา" : "ผู้ใช้";
    const stCls = j.status === "done" ? "st-done" : j.status === "error" ? "st-error" : j.status === "processing" ? "st-running" : "st-queued";
    return `<tr class="job-row${hasErr ? " job-row-err" : ""}" data-id="${j.id}" title="คลิกดู log ของงานนี้">
      <td class="muted-cell">${fmtDate(j.created_at)}</td>
      <td>${JOB_TYPE_MAP[j.type] || j.type}</td>
      <td><span class="st ${stCls}">${JOB_STATUS_MAP[j.status] || j.status}</span></td>
      <td>${r}</td>
      <td class="muted-cell">${by}</td>
    </tr>`;
  }).join("");
  body.querySelectorAll(".job-row").forEach((tr) => (tr.onclick = () => openJobLog(tr.dataset.id)));
  renderPager($("jobsPager"), {
    page: jobsPage, size: JOBS_PER_PAGE, total: JOBS_ALL.length,
    onPage: (p) => { jobsPage = p; renderJobs(); scrollToTop($("page-history")); },
    onSize: (n) => { JOBS_PER_PAGE = n; pageSizeSet("jobs", n); jobsPage = 1; renderJobs(); },
  });
}

// ---- Modal: ดู log + สรุปสาเหตุของงาน 1 งาน (จากประวัติงาน) ----
async function openJobLog(jobId) {
  if (!jobId) return;
  $("modalJobLog").style.display = "flex";
  const body = $("jlBody");
  body.innerHTML = '<p class="muted">กำลังโหลด log…</p>';
  try {
    const r = await api(`/api/jobs/${encodeURIComponent(jobId)}/logs`);
    const s = r.summary || {};
    const lines = r.lines || [];
    const summaryHtml = s.failed ? renderErrorBox(s, null) : "";
    const logHtml = lines.length
      ? `<pre class="err-log">${escapeHtml(lines.join("\n"))}</pre>`
      : '<p class="muted">ไม่มี log สำหรับงานนี้</p>';
    body.innerHTML = `
      ${summaryHtml}
      <div class="md-section-title" style="margin-top:14px">📜 Log ทั้งหมด (${lines.length} บรรทัด)</div>
      ${logHtml}
    `;
  } catch (e) {
    body.innerHTML = `<p class="note">โหลด log ไม่ได้: ${escapeHtml(e.message)}</p>`;
  }
}
function closeJobLog() { $("modalJobLog").style.display = "none"; }
if ($("jlClose")) $("jlClose").onclick = closeJobLog;
if ($("jlCloseBtn")) $("jlCloseBtn").onclick = closeJobLog;
if ($("modalJobLog")) $("modalJobLog").onclick = (e) => { if (e.target === $("modalJobLog")) closeJobLog(); };


$("btnRefreshJobs").onclick = loadJobs;
$("msFilterCust").onchange = () => renderMasters();
{ let t; $("msSearch").oninput = () => { clearTimeout(t); t = setTimeout(() => renderMasters(), 200); }; }
if ($("jobFilterType")) $("jobFilterType").onchange = loadJobs;

// (loadDocuments ถูกย้ายไป modal "ดูไฟล์" ต่อใบในหน้ารายการแล้ว — ดู openFiles)

// ============================================================
//  ตั้งค่า — Email schedule
// ============================================================
// 🔒 ดึงอีเมลอัตโนมัติถูกล็อกไว้ — แสดงได้แต่เปิดไม่ได้
const EMAIL_POLL_LOCKED = true;
async function loadEmailSchedule() {
  try {
    const s = await api("/api/email-schedule");
    $("epEnabled").checked = !!s.enabled;
    // แปลงเป็นนาทีเสมอ (ถ้าค่าเก่าเป็น hours → คูณ 60)
    $("epEvery").value = s.mode === "hours" ? (s.every || 1) * 60 : (s.every || 5);
    if (EMAIL_POLL_LOCKED) {
      $("epEnabled").checked = false;
      $("epEnabled").disabled = true;
      $("epEvery").disabled = true;
      $("btnSaveEmailSch").disabled = true;
      $("epStatus").textContent = "สถานะ: 🔒 ล็อกไว้ — ปิดดึงอีเมลอัตโนมัติ";
      return;
    }
    let status = s.enabled ? "เปิด — " + (s.human || "") : "ปิดอยู่";
    if (!s.ready) status += " (⚠ ยังไม่ได้ตั้ง Gmail/Gemini)";
    if (s.lastRunAt) status += " · ล่าสุด " + fmtDate(new Date(s.lastRunAt).toISOString());
    $("epStatus").textContent = "สถานะ: " + status;
  } catch (e) { $("epStatus").textContent = "โหลดไม่ได้: " + e.message; }
}
$("btnSaveEmailSch").onclick = async () => {
  if (EMAIL_POLL_LOCKED) { toast("ฟังก์ชันดึงอีเมลอัตโนมัติถูกล็อกไว้ ยังเปิดใช้งานไม่ได้", "error"); return; }
  const body = { enabled: $("epEnabled").checked, mode: "minutes", every: Math.max(1, Number($("epEvery").value) || 5) };
  try {
    const s = await api("/api/email-schedule", "POST", body);
    $("epStatus").textContent = "สถานะ: " + (s.enabled ? "เปิด — " + (s.human || "") : "ปิดอยู่");
    const sv = $("epSaved"); sv.style.display = "inline"; setTimeout(() => (sv.style.display = "none"), 2000);
    updatePollStatus();
  } catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
};

// ---- Allowlist ----
let emailRules = [];
function renderEmailRules() {
  const body = $("emailRulesBody");
  if (!emailRules.length) { body.innerHTML = '<tr><td colspan="2" class="empty">ยังไม่มีผู้ส่ง</td></tr>'; return; }
  body.innerHTML = emailRules.map((r, i) => `<tr><td>${escapeHtml(r.sender)}</td>
    <td><button class="btn btn-ghost btn-xs erDel" data-i="${i}">ลบ</button></td></tr>`).join("");
  body.querySelectorAll(".erDel").forEach((b) => (b.onclick = async () => {
    const r = emailRules[Number(b.dataset.i)];
    if (!(await confirmDialog(`ลบผู้ส่ง <b>${escapeHtml(r.sender)}</b>?`, "ลบผู้ส่ง"))) return;
    try { await api(`/api/email-rules?sender=${encodeURIComponent(r.sender)}`, "DELETE"); emailRules.splice(Number(b.dataset.i), 1); renderEmailRules(); }
    catch (e) { toast("ลบไม่สำเร็จ: " + e.message, "error"); }
  }));
}
async function loadEmailRules() {
  const note = $("emailRulesNote");
  try {
    const data = await api("/api/email-rules");
    if (!data.enabled) { note.textContent = "⚠ ยังไม่ได้ตั้งค่า Supabase"; emailRules = []; renderEmailRules(); return; }
    note.textContent = ""; emailRules = data.rules || []; renderEmailRules();
  } catch (e) { note.textContent = "โหลดไม่ได้: " + e.message; }
}
$("btnReloadEmailRules").onclick = loadEmailRules;
$("btnAddEmailRule").onclick = async () => {
  const sender = $("erSender").value.trim();
  if (!sender) { toast("ใส่อีเมลผู้ส่งก่อน", "error"); return; }
  try { await api("/api/email-rules", "POST", { sender, subject: "" }); $("erSender").value = ""; await loadEmailRules(); }
  catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
};

// ---- AI Model ----
const MODEL_PRESETS = ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"];
async function loadModel() {
  try {
    const d = await api("/api/model");
    const sel = $("modelSel"), custom = $("modelCustom");
    if (MODEL_PRESETS.includes(d.model)) { sel.value = d.model; custom.style.display = "none"; }
    else { sel.value = "__custom__"; custom.style.display = ""; custom.value = d.model || ""; }
    if (!d.enabled) $("modelNote").textContent = "⚠ ยังไม่ได้ตั้งค่า Supabase";
  } catch { /* ignore */ }
}
$("modelSel").onchange = () => { $("modelCustom").style.display = $("modelSel").value === "__custom__" ? "" : "none"; };
$("btnSaveModel").onclick = async () => {
  const sel = $("modelSel").value;
  const model = sel === "__custom__" ? $("modelCustom").value.trim() : sel;
  if (!model) { toast("ใส่ชื่อ model ก่อน", "error"); return; }
  try { await api("/api/model", "POST", { model }); const sv = $("modelSaved"); sv.style.display = "inline"; setTimeout(() => (sv.style.display = "none"), 2000); }
  catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
};

// ---- RPA config ----
async function loadConfig() {
  try {
    const c = await api("/api/config");
    $("cfgUrl").value = c.url || ""; $("cfgUser").value = c.username || ""; $("cfgPass").value = "";
    $("cfgSlow").value = c.slow_mo_ms ?? 0; $("cfgTimeout").value = c.default_timeout_ms ?? 30000;
    $("cfgHeadless").checked = !!c.headless;
    $("cfgEmail").checked = !!(c.email && c.email.enabled); $("cfgRecipient").value = (c.email && c.email.recipient) || "";
  } catch { /* ignore */ }
}
$("btnSaveCfg").onclick = async () => {
  const body = {
    url: $("cfgUrl").value, username: $("cfgUser").value,
    slow_mo_ms: Number($("cfgSlow").value), default_timeout_ms: Number($("cfgTimeout").value),
    headless: $("cfgHeadless").checked,
    email: { enabled: $("cfgEmail").checked, recipient: $("cfgRecipient").value },
  };
  if ($("cfgPass").value) body.password = $("cfgPass").value;
  try { await api("/api/config", "POST", body); const sv = $("cfgSaved"); sv.style.display = "inline"; setTimeout(() => (sv.style.display = "none"), 1800); }
  catch (e) { toast("บันทึก config ไม่สำเร็จ: " + e.message, "error"); }
};

// ---- Customer field rules (config/AI per field) ----
let ruleFields = [], catalogFields = [], custSettings = [];
let csOpen = new Set();       // ชื่อลูกค้าที่ accordion เปิดอยู่ (คงสถานะข้าม re-render)
// คืน config object ตาม caseIdx: -1 = default (customer), 0..N = s.cases[idx] — ทุกตัวมี allowed(Set)/presets/rules/capture
function cfgOf(s, ci) { return ci < 0 ? s : s.cases[ci]; }

function renderCustomerSettings() {
  const c = $("rulesContainer");
  if (!custSettings.length) { c.innerHTML = '<p class="empty" style="padding:20px">ยังไม่มีลูกค้า — เพิ่มด้านบน</p>'; return; }

  c.innerHTML = `<div class="cs-note">
      การคุมว่า <b>ช่องไหนใช้ค่าตายตัว · ช่องไหนให้ AI อ่าน · ช่องไหนไม่กรอก</b>
      ย้ายไปอยู่ที่ <a href="#masters">คลัง Master</a> แล้ว เพราะตั้งได้ละเอียดกว่า (แยกราย Consignee และรายสินค้า)
      หน้านี้เหลือไว้เฉพาะสิ่งที่เป็นของ “ลูกค้าทั้งราย” ไม่ผูกกับใบขนใบใด
    </div>` + custSettings.map((s, si) => {
    const nRules = (s.extraction_rules || "").trim().length;
    return `<details class="cs-cust" data-cust="${escapeHtml(s.customer_name)}" ${csOpen.has(s.customer_name) ? "open" : ""}>
      <summary class="cs-cust-sum">
        <span class="cs-name">${escapeHtml(s.customer_name)}</span>
        <span class="cs-cust-meta">${nRules ? `กฎสั่ง AI ${nRules.toLocaleString()} ตัวอักษร` : "ยังไม่มีกฎสั่ง AI"}</span>
        <span class="cs-cust-actions">
          <label class="chk-inline" onclick="event.stopPropagation()"><input type="checkbox" class="csCapture" data-s="${si}" data-c="-1" ${s.request_screenshot ? "checked" : ""}/> ขอภาพหน้าจอ</label>
          <button class="btn btn-ghost btn-xs csDel" data-s="${si}" onclick="event.stopPropagation()">ลบ</button>
        </span>
      </summary>
      <div class="cs-cust-body">
        <div class="fld">
          <label>กฎสั่ง AI ตอนอ่านเอกสารของลูกค้ารายนี้</label>
          <textarea class="csRules inp" data-s="${si}" data-c="-1" rows="12"
            placeholder="เช่น: ชื่อสินค้าให้ใช้บรรทัดแรกของ description · น้ำหนักสุทธิอยู่คอลัมน์ N.W. · ถ้าไม่มีเลข PO ให้เว้นว่าง"
          >${escapeHtml(s.extraction_rules || "")}</textarea>
        </div>
      </div>
    </details>`;
  }).join("");

  c.querySelectorAll(".csRules").forEach((el) => (el.oninput = () => {
    cfgOf(custSettings[+el.dataset.s], +el.dataset.c).extraction_rules = el.value;
  }));
  c.querySelectorAll(".csCapture").forEach((el) => (el.onchange = () => {
    cfgOf(custSettings[+el.dataset.s], +el.dataset.c).request_screenshot = el.checked;
  }));
  // จำสถานะเปิด/ปิด accordion ข้าม re-render
  c.querySelectorAll(".cs-cust").forEach((el) => (el.ontoggle = () => {
    if (el.open) csOpen.add(el.dataset.cust); else csOpen.delete(el.dataset.cust);
  }));
  c.querySelectorAll(".csDel").forEach((b) => (b.onclick = async () => {
    const s = custSettings[+b.dataset.s];
    if (!(await confirmDialog(`ลบการตั้งค่าของ <b>${escapeHtml(s.customer_name)}</b>?`, "ลบลูกค้า"))) return;
    try { await api(`/api/customer-settings?customer=${encodeURIComponent(s.customer_name)}`, "DELETE"); custSettings.splice(+b.dataset.s, 1); renderCustomerSettings(); }
    catch (e) { toast("ลบไม่สำเร็จ: " + e.message, "error"); }
  }));
}
// จัด 25 ช่องหลักเข้า 3 หน้า DCTK (key → page)
const FIELD_PAGE = {
  // หน้า 1 — หัวใบขน
  customer_name: 1, consignee_name: 1, buyer_country_code: 1, destination_country_code: 1,
  vessel_name: 1, voyage_number: 1, release_port_code: 1, loading_port_code: 1,
  tax_payment_method_code: 1, etd: 1, transport_mode: 1, mawb: 1, hawb: 1, reference_no: 1, exdec_doc_type: 1,
  // หน้า 2 — ใบกำกับ/Invoice
  invoice_number: 2, invoice_date: 2, incoterms: 2, currency: 2, total_goods_amount: 2,
  freight_charge: 2, insurance_charge: 2, shipping_mark: 2, freight_alloc: 2,
  // หน้า 3 — รายละเอียดสินค้า
  description_eng: 3, net_weight_kg: 3, gross_weight_kg: 3, net_weight_ton: 3, net_weight_unit_code: 3,
  container_or_volume_qty: 3, container_unit_code: 3, customs_unit_code: 3, export_tariff: 3,
};

async function loadRules() {
  const note = $("rulesNote");
  try {
    const data = await api("/api/customer-settings");
    // ใช้ 25 ช่องหลัก (RULE_FIELDS จาก backend) ที่ RPA กรอกได้จริง + ใส่หน้า
    ruleFields = (data.fields || []).map((f) => ({ ...f, page: FIELD_PAGE[f.key] || 1 }));
    if (!data.enabled) { note.textContent = "⚠ ยังไม่ได้ตั้งค่า Supabase"; custSettings = []; renderCustomerSettings(); return; }
    note.textContent = "";
    // หน้านี้เหลือแค่ "กฎสั่ง AI" กับ "ขอภาพหน้าจอ" — ช่องอนุญาต/ค่าตายตัว/กรณีย่อย ย้ายไป Master แล้ว
    custSettings = (data.settings || []).map((s) => ({
      customer_name: s.customer_name,
      extraction_rules: s.extraction_rules || "",
      request_screenshot: !!s.request_screenshot,
    }));
    renderCustomerSettings();
  } catch (e) { note.textContent = "โหลดไม่ได้: " + e.message; }
}
$("btnAddCustomer").onclick = () => {
  const inp = $("newCustomer"), name = inp.value.trim();
  if (!name) { toast("ใส่ชื่อลูกค้าก่อน", "error"); return; }
  if (custSettings.some((s) => s.customer_name.toUpperCase() === name.toUpperCase())) { toast("มีลูกค้านี้แล้ว", "error"); return; }
  custSettings.unshift({ customer_name: name, extraction_rules: "", request_screenshot: false });
  inp.value = ""; renderCustomerSettings();
};
$("btnReloadRules").onclick = loadRules;
$("btnSaveRules").onclick = async () => {
  try {
    for (const s of custSettings)
      // ส่ง allowed_fields/presets/cases เป็นว่างเสมอ — เลิกใช้แล้ว ให้ Master คุมแทน
      //   (ถ้าส่งค่ากลับไป จะกลายเป็นตัวคุมซ้อนกับ Master แล้วแก้ที่ Master ไม่มีผล)
      await api("/api/customer-settings", "POST", {
        customer_name: s.customer_name,
        allowed_fields: [], presets: {}, cases: [], split_field: "",
        extraction_rules: s.extraction_rules || "", request_screenshot: !!s.request_screenshot,
      });
    const sv = $("rulesSaved"); sv.style.display = "inline"; setTimeout(() => (sv.style.display = "none"), 2000);
    toast("บันทึกการตั้งค่าลูกค้าแล้ว", "success");
  } catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
};

// ============================================================
//  SSE — อัปเดตสถานะแบบ real-time
// ============================================================
function connectSSE() {
  const tok = authToken();
  const url = tok ? `/api/events?token=${encodeURIComponent(tok)}` : "/api/events";
  const es = new EventSource(url);
  es.addEventListener("decl-status", (e) => {
    const r = JSON.parse(e.data);
    setDeclStatusLocal(r.id, r.status, r.message);
  });
  es.addEventListener("decl-changed", () => { loadDecls(); });
  // ขั้นที่ x/y ของงาน RPA ที่ไม่ผูกกับใบ (เช่น แคปหน้าจอ) → อัปเดตช่องหมายเหตุสด ๆ
  es.addEventListener("job-progress", (e) => {
    const r = JSON.parse(e.data);
    if (r.done) {
      delete JOB_PROGRESS[r.jobId];
      if (capScan && capScan.jobId === r.jobId) { pollCapScan(); return; }   // ดึงข้อมูลใบเสร็จ → โชว์ตัวเลือกทันที
      if ($("page-captures") && $("page-captures").style.display !== "none") loadCaptures();
      return;
    }
    if (r.text) JOB_PROGRESS[r.jobId] = r.text;
    const cell = document.querySelector(`[data-progress="${r.jobId}"]`);
    if (cell && r.text) cell.textContent = r.text;
  });
  // ข้อความความคืบหน้าของงานบนเว็บ (AI อ่านเอกสาร ฯลฯ) → การ์ดความคืบหน้าของงานนั้น
  es.addEventListener("task-progress", (e) => {
    const r = JSON.parse(e.data);
    const fn = TASK_LISTENERS[r.taskId];
    if (fn) fn(r.line);
  });
  es.addEventListener("decl-meta", (e) => {
    // RPA capture เลขใบขน DCTK → อัปเดต local
    const r = JSON.parse(e.data);
    const d = DECLS.find((x) => x.id === r.id);
    if (d) d.declaration_no = r.declaration_no;
  });
  es.addEventListener("document", () => { /* เอกสารใหม่ — ถ้าเปิดหน้าประวัติอยู่ค่อยโหลด */ });
  es.onerror = () => { /* browser reconnect เอง */ };
}

// ============================================================
//  init
// ============================================================
let CURRENT_USER = null;
function applyRoleUI() {
  const admin = isAdmin();
  document.querySelectorAll('.nav-item[data-admin="true"]').forEach((n) => (n.style.display = admin ? "" : "none"));
  const badge = $("userBadge");
  if (CURRENT_USER && badge) badge.textContent = `${CURRENT_USER.email} · ${CURRENT_USER.role === "admin" ? "ผู้ดูแล" : "ผู้ใช้"}`;
  $("btnLogout").onclick = () => { localStorage.removeItem("sb_access_token"); localStorage.removeItem("sb_refresh_token"); location.href = "/login.html"; };
}

async function updatePollStatus() {
  try {
    const s = await api("/api/email-schedule");
    const el = $("pollStatus");
    if (s.enabled && s.ready) el.innerHTML = `${svgIcon("refresh", 13)} ดึงอีเมลอัตโนมัติ: ${escapeHtml(s.human || "")}`;
    else if (!s.ready) el.innerHTML = `${svgIcon("alert-circle", 13)} ยังไม่ได้ตั้ง Gmail/Gemini`;
    else el.innerHTML = `${svgIcon("circle", 13)} ดึงอีเมลอัตโนมัติ: ปิด`;
  } catch { /* ignore */ }
}

async function bootstrap() {
  try { const me = await api("/api/me"); CURRENT_USER = me.user || null; }
  catch { return; }
  applyRoleUI();
  await loadFieldRegistry();
  showPage("list");
  connectSSE();
  updatePollStatus();
}
bootstrap();

// ============================================================
//  คลัง Master ข้อมูล
//  Master = ชุดค่าตั้งต้น + "โหมดรายช่อง" ที่ตั้งไว้ล่วงหน้าว่าช่องนั้น
//    ใช้ค่า Master  → ทับค่าที่ AI สกัดมาเสมอ
//    จาก AI        → ปล่อย AI สกัด (Master เติมให้เฉพาะช่องที่ AI ไม่ได้ค่า)
//    ไม่กรอก        → ข้ามช่องนี้ ไม่กรอกลง DCTK
// ============================================================
let MASTERS = [];
let msEditing = null;      // Master ที่กำลังแก้ (null = สร้างใหม่)
let msItems = [];          // รายการสินค้าของ Master ที่กำลังแก้
let msPage = 1;

const MODE_LABEL = { master: "ใช้ค่า Master", ai: "อ่านจากเอกสาร", off: "ไม่กรอก", rule: "AI ทำตามคำสั่ง" };

// โหมด "AI ทำตามคำสั่ง" (เฉพาะช่องหัวใบ): ช่องค่าใน Master กลายเป็น "คำสั่ง" ที่ AI ทำทุกใบ
//   ใช้กับช่องที่เปลี่ยนทุกใบแต่มีรูปแบบตายตัว เช่น เลขหมายหีบห่อ "AS PER INVOICE NO.<เลขใบ> DATE: <วันที่>"
function ruleExample(f) {
  if (f.key === "shipping_mark") return "เช่น AS PER INVOICE NO. ตามด้วยเลขที่ใบกำกับ แล้วขึ้นบรรทัดใหม่ DATE: วันที่ใบกำกับ แบบ วว/ดด/ปปปป";
  if (f.type === "date") return "เช่น ใช้วัน ETD ในใบ Booking (ไม่ใช่วันที่ในใบกำกับ)";
  return "บอก AI ว่าช่องนี้เอาค่าจากเอกสารส่วนไหน และเขียนรูปแบบไหน";
}
/** สลับหน้าตาช่องตามโหมด — โหมดคำสั่งใช้กล่องข้อความใหญ่ + คำอธิบาย */
function applyRuleUi(fld, f, isRule) {
  if (!fld) return;
  let el = fld.querySelector(".ms-edit, .msi-edit");
  if (!el) return;
  // ช่องในรายการที่มีช่องชื่อเดียวกันในหัวใบ (เช่น เลขหมายหีบห่อ) — โหมดใช้ร่วมกัน
  //   ตั้งคำสั่งที่หน้า 1 ช่องเดียว ผลที่ได้ใช้กับทุกรายการ → ช่องในรายการไม่ต้องกรอก (ค่าเก่าไม่ถูกใช้)
  const shared = f.scope === "item" && REGISTRY.some((x) => x.key === f.key && x.scope === "header");
  if (isRule && !shared && el.tagName !== "TEXTAREA") {
    const ta = document.createElement("textarea");
    ta.className = el.className; ta.rows = 3; ta.value = el.value;
    Object.assign(ta.dataset, el.dataset);
    if (el.classList.contains("msi-edit")) ta.oninput = () => { msItems[+ta.dataset.i][ta.dataset.key] = ta.value; };
    el.replaceWith(ta); el = ta;
  }
  if (isRule && !shared && el.rows < 3) el.rows = 3;
  el.disabled = isRule && shared;
  el.classList.toggle("is-rule", isRule);
  el.placeholder = isRule && !shared ? ruleExample(f) : "";
  let hint = fld.querySelector(".rule-hint");
  if (!isRule) { if (hint) hint.remove(); return; }
  if (!hint) { hint = document.createElement("div"); hint.className = "rule-hint"; fld.appendChild(hint); }
  hint.textContent = shared
    ? "🤖 ใช้ผลเดียวกับช่องนี้ในหน้า 1 (AI ทำตามคำสั่ง) — ค่าในช่องนี้ไม่ถูกใช้ เขียนคำสั่งที่หน้า 1"
    : f.scope === "item"
      ? "🤖 คำสั่งให้ AI สำหรับรายการนี้ — AI อ่านเอกสารแล้วเขียนค่าของสินค้ารายการนี้ตามคำสั่ง"
      : "🤖 ช่องนี้คือคำสั่งให้ AI — ทุกใบที่ใช้ Master นี้ AI จะอ่านเอกสารแล้วเขียนค่าตามคำสั่ง (ค่าที่ได้ตรวจ/แก้ได้ในหน้ารายละเอียดใบ)";
}

/** โหมดที่ใช้จริงของช่อง (ตามที่ตั้งไว้ หรือเดาจากการมีค่า) — ตรงกับ effectiveMode ฝั่ง server */
function msMode(tpl, key) {
  const m = (tpl.field_modes || {})[key];
  if (m === "master" || m === "ai" || m === "off" || m === "rule") return m;
  // ⚠ ช่องระดับรายการสินค้าเก็บค่าไว้ใน items ไม่ใช่ header
  //   ถ้าเดาจาก header อย่างเดียว ช่องรายการจะขึ้นว่า "อ่านจากเอกสาร" เสมอ
  //   ทั้งที่ฝั่งเซิร์ฟเวอร์ถือว่า "รายการมีค่า = ใช้ค่า Master" → หน้าจอโกหกผู้ใช้
  const v = (tpl.header || {})[key] ?? ((tpl.items || [])[0] || {})[key];
  return v == null || String(v).trim() === "" ? "ai" : "master";
}

async function loadMasters() {
  const note = $("mastersNote");
  const body = $("mastersBody");
  try {
    const r = await api("/api/templates");
    if (!r.enabled) {
      note.textContent = "⚠ ยังไม่ได้สร้างตาราง Master — เปิด Supabase SQL Editor แล้วรัน rpa-web/sql/11_extra_fields_and_masters.sql";
      body.innerHTML = '<tr><td colspan="6" class="empty">—</td></tr>';
      return;
    }
    note.textContent = "";
    MASTERS = r.templates || [];
    renderMasters();
  } catch (e) {
    note.textContent = "โหลดไม่ได้: " + e.message;
  }
}

function renderMasters() {
  const body = $("mastersBody");
  if (!MASTERS.length) {
    body.innerHTML = `<tr><td colspan="5" class="empty">
      <div style="font-weight:600;margin-bottom:6px">ยังไม่มี Master ในระบบ</div>
      <div class="muted" style="margin-bottom:12px">Master คือชุดค่าที่ใช้ซ้ำได้ของลูกค้าแต่ละราย — สร้างใบขนใหม่แล้วแก้เฉพาะส่วนที่เปลี่ยน</div>
      <button class="btn btn-primary btn-sm" onclick="document.getElementById('btnNewMaster').click()">สร้าง Master ใหม่</button>
    </td></tr>`;
    return;
  }

  // ตัวกรองลูกค้า + ค้นหา (Master เยอะแล้ว ไม่ต้องเลื่อนหายาว)
  const fSel = $("msFilterCust");
  const custNames = [...new Set(MASTERS.map((t) => (t.customer_name || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "th"));
  const curCust = fSel.value;
  fSel.innerHTML = '<option value="">ทุกลูกค้า</option>' + custNames.map((n) =>
    `<option value="${escapeHtml(n)}">${escapeHtml(n)} (${MASTERS.filter((t) => (t.customer_name || "").trim() === n).length})</option>`).join("");
  if (custNames.includes(curCust)) fSel.value = curCust;
  const q = ($("msSearch").value || "").trim().toUpperCase();
  const shown = MASTERS.filter((t) => {
    if (fSel.value && (t.customer_name || "").trim() !== fSel.value) return false;
    if (!q) return true;
    const hay = [t.name, t.label, t.customer_name, ...(t.consignee_names || []), ...(t.product_codes || [])].join(" ").toUpperCase();
    return hay.includes(q);
  });
  $("msCount").textContent = shown.length === MASTERS.length ? `${MASTERS.length} Master` : `แสดง ${shown.length} จาก ${MASTERS.length} Master`;
  if (!shown.length) {
    body.innerHTML = `<tr><td colspan="5" class="empty">ไม่พบ Master ตามที่ค้นหา</td></tr>`;
    return;
  }

  // จัดกลุ่มตามลูกค้า — เรียงตามชื่อ และให้กลุ่มที่มี Master มากอยู่บน
  const groups = new Map();
  for (const t of shown) {
    const key = (t.customer_name || "").trim() || "— ไม่ระบุลูกค้า —";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], "th"));

  const rowsFor = (cust, list) => list
    .sort((a, b) => (a.name || "").localeCompare(b.name || "", "th"))
    .map((t) => {
      // นับ "โหมดที่มีผลจริง" — ช่องที่มีค่าแต่ไม่ได้ตั้งโหมด = ใช้ค่า Master โดยปริยาย
      const allKeys = new Set([...Object.keys(t.header || {}), ...Object.keys(t.field_modes || {})]);
      let nMaster = 0, nOff = 0;
      for (const k of allKeys) {
        const m = msMode(t, k);
        if (m === "master") nMaster++; else if (m === "off") nOff++;
      }
      const nVals = Object.keys(t.header || {}).length;
      // ชื่อขึ้นต้นด้วยชื่อลูกค้าอยู่แล้ว — ตัดออกเพราะอยู่ในหัวกลุ่มแล้ว
      const autoName = String(t.name || "").replace(new RegExp(`^${reEscape(cust)}\\s*—\\s*`, "i"), "") || t.name;
      // ผู้ใช้ตั้งชื่อเองได้ (sql/13) — ถ้ามี ให้ชื่อนั้นเป็นตัวหลัก ส่วนชื่ออัตโนมัติไปอยู่บรรทัดรอง
      const userLabel = String(t.label || "").trim();
      const shortName = userLabel || autoName;
      const consignees = t.consignee_names || [];
      const products = t.product_codes || [];
      // ชื่อ Master ที่ระบบตั้งให้ = "ผู้รับสินค้า · สินค้า" อยู่แล้ว
      //   ถ้าโชว์ป้ายซ้ำอีกจะอ่านยากและแถวสูงเกินจำเป็น → โชว์เฉพาะที่ยังไม่อยู่ในชื่อ
      const inName = (v) => shortName.toUpperCase().includes(String(v).toUpperCase());
      const chips = [
        ...consignees.filter((c) => !inName(c)).map((c) => `<span class="chip-tag chip-consignee">${escapeHtml(c)}</span>`),
        ...products.filter((c) => !inName(c)).map((c) => `<span class="chip-tag chip-product">${escapeHtml(c)}</span>`),
      ];
      if (String((t.header || {}).__capture ?? "") === "1") chips.unshift(`<span class="chip-tag chip-capture">📸 แคปหน้าจอ</span>`);
      const scope = chips.length
        ? chips.join("")
        : (consignees.length || products.length
            ? ""
            : `<span class="chip-tag chip-any">ใช้ได้กับทุกใบของลูกค้ารายนี้</span>`);
      return `<tr>
        <td>
          <div class="ms-name">${escapeHtml(shortName)}${t.is_default ? ' <span class="st st-done" title="ใช้เมื่อไม่มี Master อื่นที่ตรงกว่า">★ ค่าเริ่มต้น</span>' : ""}</div>
          ${userLabel ? `<div class="muted-cell ms-desc">${escapeHtml(autoName)}</div>` : ""}
          <div class="ms-scope">${scope}</div>
          ${t.description ? `<div class="muted-cell ms-desc">${escapeHtml(String(t.description).replace(/^ดึงจาก DCTK ด้วย ?เลขที่ใบกำกับสินค้า/, "ที่มา: ใบกำกับ"))}</div>` : ""}
        </td>
        <td class="muted-cell ms-stats">
          <div><b>${nVals}</b> ช่องมีค่า</div>
          <div class="ms-sub">ใช้ค่า Master ${nMaster} · ไม่กรอก ${nOff}</div>
        </td>
        <td class="muted-cell ta-center">${(t.items || []).length}</td>
        <td class="muted-cell">${fmtDate(t.updated_at)}</td>
        <td class="ta-right">
          <div class="ms-actions">
            <button class="btn btn-primary btn-xs msUse" data-id="${t.id}" title="สร้างใบขนใหม่โดยใช้ Master นี้">${svgIcon("plus", 12)} สร้างใบขน</button>
            <button class="btn btn-ghost btn-xs msEdit" data-id="${t.id}" title="แก้ไขค่าใน Master">${svgIcon("settings", 12)} แก้ไข</button>
            <button class="btn btn-ghost btn-xs icon-only msDup" data-id="${t.id}" title="ทำสำเนา Master นี้">${svgIcon("copy", 12)}</button>
            <button class="btn btn-ghost btn-xs icon-only msDel" data-id="${t.id}" title="ลบ Master นี้">${svgIcon("trash", 12)}</button>
          </div>
        </td>
      </tr>`;
    }).join("");

  body.innerHTML = ordered.map(([cust, list]) => `
    <tr class="ms-group"><td colspan="5">
      <span class="ms-group-name">${escapeHtml(cust)}</span>
      <span class="ms-group-count">${list.length} Master</span>
    </td></tr>
    ${rowsFor(cust, list)}`).join("");

  body.querySelectorAll(".msEdit").forEach((b) => (b.onclick = () => openMaster(MASTERS.find((t) => t.id === b.dataset.id))));
  body.querySelectorAll(".msUse").forEach((b) => (b.onclick = () => useMaster(b.dataset.id)));
  body.querySelectorAll(".msDup").forEach((b) => (b.onclick = () => {
    const t = MASTERS.find((x) => x.id === b.dataset.id);
    // __copyOf = ภาพของผู้ซื้อเดิม ไว้เทียบตอนบันทึก (ไม่ได้ส่งไปเก็บ — payload สร้างทีละช่อง)
    openMaster({ ...t, id: undefined, name: `${t.name} (สำเนา)`, is_default: false,
      __copyOf: { name: String(t.label || "").trim() || t.name, header: { ...(t.header || {}) },
                  consignee_names: [...(t.consignee_names || [])],
                  items: (t.items || []).map((it) => ({ ...it })) } });
  }));
  body.querySelectorAll(".msDel").forEach((b) => (b.onclick = async () => {
    const t = MASTERS.find((x) => x.id === b.dataset.id);
    if (!(await confirmDialog(`ลบ Master <b>${escapeHtml(t.name)}</b>?`, "ลบ Master"))) return;
    try { await api(`/api/templates/${encodeURIComponent(t.id)}`, "DELETE"); toast("ลบแล้ว", "success"); loadMasters(); }
    catch (e) { toast("ลบไม่สำเร็จ: " + e.message, "error"); }
  }));
}

/** สร้างใบขนใหม่จาก Master → เปิดฟอร์มสร้างพร้อมค่าที่เติมไว้ให้ (แก้ได้ก่อนบันทึก) */
async function useMaster(id) {
  showPage("list");
  await openCreate(id);   // openCreate จัดลำดับโหลด→เลือก→เติมค่าให้ครบในรอบเดียว
}

// ---- Modal สร้าง/แก้ Master ----
function openMaster(tpl) {
  msEditing = tpl ? JSON.parse(JSON.stringify(tpl)) : { name: "", customer_name: "", description: "", header: {}, items: [], field_modes: {}, is_default: false };
  msItems = Array.isArray(msEditing.items) ? msEditing.items.map((it) => ({ ...it })) : [];
  msPage = 1;
  $("msTitle").textContent = msEditing.id
    ? `แก้ไข Master — ${String(msEditing.label || "").trim() || msEditing.name}` : "สร้าง Master ใหม่";
  renderMasterForm();
  $("modalMaster").style.display = "flex";
}
function closeMaster() { $("modalMaster").style.display = "none"; msEditing = null; }

/** ฟอร์ม Master = ทุกช่อง 3 หน้า + ตัวเลือกโหมดต่อช่อง */
function renderMasterForm() {
  const t = msEditing;
  const custOpts = [...new Set([...DECL_CUSTOMERS, ...DECLS.map((d) => d.customer_name)].filter(Boolean))].sort();
  // row สำหรับอ่านค่าเดิม: header เก็บด้วย key ของ registry อยู่แล้ว → ใส่เป็น extra_fields ให้ regValue อ่านเจอทุกช่อง
  const row = { extra_fields: { ...(t.header || {}) } };
  for (const f of REGISTRY) if (f.column && (t.header || {})[f.key] != null) row[f.column] = t.header[f.key];

  // ที่มาของ Master — ผู้ใช้ต้องรู้ว่าค่าพวกนี้ถอดมาจากใบขนใบไหน ถึงจะตรวจได้ว่าถูกไหม
  //   เก็บไว้ 2 ที่: source.value (ตัวใหม่) และท้ายข้อความ description (ตัวเก่า)
  const srcInv = String(((t.source || {}).value) || "").trim()
    || (String(t.description || "").match(/"([^"]+)"/) || [])[1] || "";
  const srcLine = t.__copyOf
    ? `<div class="ms-src ms-copy-warn">⚠ สำเนาจาก Master <b>${escapeHtml(t.__copyOf.name)}</b> — ถ้าจะใช้กับผู้ซื้อรายอื่น ต้องแก้ให้ครบทุกช่องของผู้ซื้อ:
       ชื่อผู้ซื้อ + ที่อยู่ (หน้า 2) · ประเทศผู้ซื้อ/ปลายทาง (หน้า 1 และในรายการสินค้า) · "Consignee ที่ใช้ Master นี้" (ข้างล่าง)
       <br><span class="muted">พิมพ์ชื่อผู้ซื้อใหม่แล้ว ช่อง Consignee จะเปลี่ยนตามให้เอง · ตอนบันทึกระบบจะเตือนถ้ายังมีช่องที่เป็นของผู้ซื้อเดิม</span></div>`
    : srcInv
    ?`<div class="ms-src">ถอดมาจากใบขนของใบกำกับ <b>${escapeHtml(srcInv)}</b> — ค่าที่ตั้งไว้ทั้งหมดมาจากใบนั้น</div>`
    : `<div class="ms-src muted">ไม่ได้บันทึกว่าถอดมาจากใบกำกับใด (สร้างเอง หรือทำสำเนามา)</div>`;

  // 📸 แคปหน้าจอ — ตั้งราย Master (ไม่ตั้ง = ใช้ค่าที่ตั้งไว้ของลูกค้า) · เก็บใน header.__capture = "1" / "0"
  const cap = String((t.header || {}).__capture ?? "");
  const capOpt = (v, txt) => `<label class="cap-opt${cap === v ? " on" : ""}"><input type="radio" name="msCapture" value="${v}" ${cap === v ? "checked" : ""}/> ${txt}</label>`;
  $("msBody").innerHTML = `
    ${srcLine}
    <div class="cap-box">
      <div class="cap-title">📸 แคปหน้าจอทุกหน้าตอนสร้างใบขน</div>
      <div class="cap-opts">${capOpt("1", "แคปทุกครั้ง")}${capOpt("0", "ไม่แคป")}${capOpt("", "ตามที่ตั้งไว้ของลูกค้า")}</div>
      <div class="muted cap-help">ได้ไฟล์ PDF รวมภาพหน้า 1, หน้า 2 และทุกรายการในหน้า 3 แนบไว้ที่ใบขนนั้น</div>
    </div>
    <div class="md-grid" style="margin-bottom:12px">
      <div class="fld"><label>ชื่อที่ใช้เรียก (ตั้งเอง)</label>
        <input class="inp" id="msLabel" value="${escapeHtml(t.label || "")}" placeholder="ชื่อสั้น ๆ ที่ทีมเรียกกัน เช่น ALF ตู้น้ำมันเวียดนาม" /></div>
      <div class="fld"><label>ชื่อเต็ม * <span class="muted">(ระบบตั้งจากผู้รับ+สินค้า ใช้อ้างอิง)</span></label>
        <input class="inp" id="msName" value="${escapeHtml(t.name || "")}" placeholder="เช่น THANAKORN — AN LONG FOOD · REFINED SOYBEAN OIL" /></div>
      <div class="fld"><label>ลูกค้า (ว่าง = ใช้ได้ทุกลูกค้า)</label>
        <input class="inp" id="msCustomer" list="msCustList" value="${escapeHtml(t.customer_name || "")}" placeholder="เช่น THANAKORN" />
        <datalist id="msCustList">${custOpts.map((c) => `<option value="${escapeHtml(c)}">`).join("")}</datalist></div>
      <div class="fld fld-full"><label>คำอธิบาย</label><input class="inp" id="msDesc" value="${escapeHtml(t.description || "")}" placeholder="ใช้เมื่อใด และต่างจาก Master อื่นอย่างไร" /></div>
    </div>

    <details class="reg-scope"${t.__copyOf ? " open" : ""}>
      <summary><b>Master นี้ใช้กับใคร</b> <span class="muted">${(t.consignee_names || []).length || (t.product_codes || []).length
        ? escapeHtml([...(t.consignee_names || []), ...(t.product_codes || [])].join(" · ").slice(0, 60))
        : "ทุก Consignee / ทุกสินค้าของลูกค้ารายนี้"}</span></summary>
    <div class="reg-mode-help">
      ระบบเลือก Master ให้อัตโนมัติจาก 3 ระดับ:
      ลูกค้า → Consignee → รหัสสินค้า · <b>ยิ่งระบุเจาะจง ยิ่งถูกเลือกก่อน</b> · เว้นว่างไว้หมายถึงใช้ได้กับทุกราย
    </div>
    <div class="md-grid" style="margin-bottom:12px">
      <div class="fld fld-full"><label>Consignee ที่ใช้ Master นี้ <span class="muted">(หลายรายให้คั่นด้วยเครื่องหมายจุลภาค)</span></label>
        <input class="inp" id="msConsignees" value="${escapeHtml((t.consignee_names || []).join(", "))}"
               placeholder="เช่น DK&amp;N VIETNAM LTD, ABC CO — หลายรายใช้ Master เดียวกันได้" /></div>
      <div class="fld fld-full"><label>รหัสสินค้าที่ใช้ Master นี้ <span class="muted">(หลายรายการให้คั่นด้วยเครื่องหมายจุลภาค)</span></label>
        <input class="inp" id="msProducts" value="${escapeHtml((t.product_codes || []).join(", "))}"
               placeholder="เช่น REFINED BLEACHED — Consignee เดียวกันแต่คนละสินค้า ใช้คนละ Master ได้" /></div>
      <div class="fld"><label>ลำดับความสำคัญ <span class="muted">(ค่าสูงกว่าจะถูกเลือกก่อนเมื่อเงื่อนไขเท่ากัน)</span></label>
        <input class="inp" id="msPriority" type="number" value="${Number(t.priority || 0)}" /></div>
    </div>
    <label class="switch"><input type="checkbox" id="msDefault" ${t.is_default ? "checked" : ""} />
      <span>ตั้งเป็นค่าเริ่มต้นของลูกค้ารายนี้ — ใช้เมื่อไม่มี Master อื่นที่ตรงกว่า (ลูกค้าหนึ่งรายตั้งได้หนึ่ง Master)</span></label>
    </details>

    <details class="reg-scope">
      <summary><b>การกำหนดที่มาของข้อมูลรายช่อง</b> <span class="muted">ตั้งล่วงหน้าได้ว่าแต่ละช่องจะใช้ค่าจากที่ใด</span></summary>
      <div class="reg-mode-help">
        <span class="mode-pill m-master">ใช้ค่า Master</span> ใช้ค่านี้เสมอ แม้ AI จะอ่านค่าอื่นมา ·
        <span class="mode-pill m-ai">อ่านจากเอกสาร</span> ใช้ค่าที่ AI อ่านได้ หากอ่านไม่ได้จึงใช้ค่าใน Master ·
        <span class="mode-pill m-off">ไม่กรอก</span> ข้ามช่องนี้ ไม่กรอกลงระบบกรมฯ
      </div>
    </details>

    <div class="md-tabs">
      <button class="md-tab" data-page="1">หน้า 1 · ใบขนสินค้าขาออก</button>
      <button class="md-tab" data-page="2">หน้า 2 · ใบกำกับสินค้า</button>
      <button class="md-tab" data-page="3">หน้า 3 · รายการสินค้า (${msItems.length})</button>
      <button class="md-tab" data-page="4">หน้า 4 · สิทธิประโยชน์/ภาษีอากร</button>
    </div>
    <div class="md-tabpanel" data-page="1">${renderMasterPage(1, row)}</div>
    <div class="md-tabpanel" data-page="2">${renderMasterPage(2, row)}</div>
    <div class="md-tabpanel" data-page="3">${renderMasterItems(3)}</div>
    <div class="md-tabpanel" data-page="4">${renderMasterItems(4)}</div>
  `;
  const setPage = (n) => {
    msPage = n;
    $("msBody").querySelectorAll(".md-tab").forEach((x) => x.classList.toggle("active", +x.dataset.page === n));
    $("msBody").querySelectorAll(".md-tabpanel").forEach((p) => (p.style.display = +p.dataset.page === n ? "" : "none"));
  };
  $("msBody").querySelectorAll(".md-tab").forEach((x) => (x.onclick = () => setPage(+x.dataset.page)));
  setPage(msPage);
  bindRegToolbar($("msBody"));
  bindMasterItems();
  bindCopyConsigneeSync();
}

// ── สำเนา Master: กันลืมแก้ช่องของผู้ซื้อเดิม ──────────────────────────
//   เจอซ้ำ 3 ครั้ง (CFK 10 พ.ย. · LOK · MEK/SOYBEAN LECITHIN): สำเนา Master แล้วแก้แค่ชื่อ
//   แต่ "Consignee ที่ใช้ Master นี้" / ที่อยู่ / ประเทศ ยังเป็นของผู้ซื้อเดิม → ใบยื่นไปเป็นประเทศผิด
const BUYER_KEYS = {
  consignee_name: "ชื่อผู้ซื้อ",
  consignee_street_and_no: "ที่อยู่/อาคาร, ถนน",
  consignee_district_name: "ตำบล/แขวง",
  consignee_sub_province_name: "อำเภอ/เขต",
  consignee_province_name: "จังหวัด",
  consignee_post_code: "รหัสไปรษณีย์",
  consignee_email_address: "อีเมลผู้ซื้อ",
  pur_country_code: "ประเทศผู้ซื้อ",
  pur_country_name: "ชื่อประเทศผู้ซื้อ",
  dest_country_code: "ประเทศปลายทาง",
  dest_country_name: "ชื่อประเทศปลายทาง",
};
const nmBuyer = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9ก-๙]/g, "");
const sameList = (a, b) => a.map(nmBuyer).sort().join("|") === b.map(nmBuyer).sort().join("|");

/** พิมพ์ชื่อผู้ซื้อใหม่ → ช่อง Consignee เปลี่ยนตาม (จนกว่าผู้ใช้จะแก้ช่อง Consignee เอง) */
function bindCopyConsigneeSync() {
  const src = msEditing && msEditing.__copyOf;
  const nameEl = $("msBody").querySelector('.ms-edit[data-key="consignee_name"]');
  const scopeEl = $("msConsignees");
  if (!src || !nameEl || !scopeEl) return;
  let userTouched = false;
  scopeEl.addEventListener("input", () => { userTouched = true; });
  nameEl.addEventListener("input", () => {
    if (userTouched) return;
    const v = nameEl.value.trim();
    // ชื่อกลับเป็นของเดิม = คืนรายการเดิม
    scopeEl.value = nmBuyer(v) === nmBuyer(src.header.consignee_name) ? src.consignee_names.join(", ") : v;
  });
}

/** ช่องที่ยังเป็นค่าของผู้ซื้อเดิม ทั้งที่สำเนานี้เปลี่ยนผู้ซื้อแล้ว · ไม่ได้เปลี่ยนผู้ซื้อ (สำเนาไปทำสินค้าอื่น) = [] */
function staleBuyerFields(src, header, scope, items) {
  const nameChanged = nmBuyer(header.consignee_name) !== nmBuyer(src.header.consignee_name);
  const scopeChanged = !sameList(scope, src.consignee_names);
  if (!nameChanged && !scopeChanged) return [];
  const stale = [];
  for (const [k, label] of Object.entries(BUYER_KEYS)) {
    const old = String(src.header[k] ?? "").trim();
    // N/A / - = ค่าว่างแบบตั้งใจ ใช้ได้กับทุกผู้ซื้อ ไม่นับ
    if (old && !/^(N\/?A|-+|X+)$/i.test(old) && nmBuyer(header[k]) === nmBuyer(old)) stale.push(`${label} (${old})`);
  }
  if (src.consignee_names.length && !scopeChanged) stale.push(`Consignee ที่ใช้ Master นี้ (${src.consignee_names.join(", ")})`);
  // ประเทศผู้ซื้อในรายการสินค้า (หน้า 3) — แถวที่ยังเป็นค่าเดิม
  const oldItemCty = new Set(src.items.map((it) => nmBuyer(it.pur_country_code)).filter(Boolean));
  const rows = items.map((it, i) => (oldItemCty.has(nmBuyer(it.pur_country_code)) ? i + 1 : 0)).filter(Boolean);
  if (rows.length && nmBuyer(header.pur_country_code) !== nmBuyer(src.header.pur_country_code)) {
    stale.push(`ประเทศผู้ซื้อในรายการสินค้า แถว ${rows.join(", ")} (${src.items[rows[0] - 1]?.pur_country_code || ""})`);
  }
  return stale;
}

/** 1 หน้าในฟอร์ม Master = ช่อง + ตัวเลือกโหมด */
function renderMasterPage(pageNo, row) {
  const groups = regGroups(pageNo, "header");
  return regToolbar(pageNo) + groups.map((g) => {
    const editable = g.fields.filter((f) => !f.computed);
    if (!editable.length) return "";   // กลุ่มที่ DCTK เติมเองทั้งหมด — ไม่ต้องโชว์หัวข้อเปล่า ๆ
    // "ตั้งแล้ว" = ช่องที่มีค่า หรือสั่ง "ไม่กรอก" ไว้ — กลุ่มที่ยังไม่แตะเลยให้ยุบไว้ก่อน
    //   (Master เต็ม ๆ มี 221 ช่อง ถ้ากางหมดจะหาไม่เจอว่าตั้งอะไรไว้บ้าง)
    const nSet = editable.filter((f) => String(regValue(row, f) ?? "").trim() !== ""
      || msMode(msEditing, f.key) === "off").length;
    return `
    <details class="reg-group" data-group="${escapeHtml(g.title)}" data-defopen="${nSet ? 1 : 0}" ${nSet ? "open" : ""}>
      <summary class="reg-group-title">${escapeHtml(g.title)}
        <span class="muted">(${editable.length})</span>
        <span class="grp-count ${nSet ? "has-set" : ""}">ตั้งแล้ว ${nSet}/${editable.length}</span>
      </summary>
      <div class="md-grid">${g.fields.map((f) => {
        if (f.computed) return "";   // DCTK เติมเอง — ตั้งใน Master ไม่มีความหมาย
        const val = escapeHtml(regValue(row, f));
        const mode = msMode(msEditing, f.key);
        return `<div class="fld reg-fld" data-key="${f.key}" data-group="${escapeHtml(f.group)}" data-label="${escapeHtml(f.label)}">
          <label>${escapeHtml(f.label)}</label>
          <div class="ms-row">
            ${regIsMultiline(f)
              ? `<textarea class="inp ms-edit" data-key="${f.key}" rows="2">${val}</textarea>`
              : `<input class="inp ms-edit" data-key="${f.key}" value="${val}" />`}
            <select class="sel sel-sm ms-mode m-${mode}" data-key="${f.key}" data-scope="header">
              <option value="master" ${mode === "master" ? "selected" : ""}>ใช้ค่า Master</option>
              <option value="ai" ${mode === "ai" ? "selected" : ""}>อ่านจากเอกสาร</option>
              <option value="rule" ${mode === "rule" ? "selected" : ""}>AI ทำตามคำสั่ง</option>
              <option value="off" ${mode === "off" ? "selected" : ""}>ไม่กรอก</option>
            </select>
          </div>
        </div>`;
      }).join("")}</div>
    </details>`;
  }).join("");
}

function renderMasterItems(formPage = 3) {
  const isP4 = formPage === 4;
  const cards = msItems.map((it, i) => `
    <div class="item-card">
      <div class="item-card-head"><b>รายการที่ ${i + 1}</b>${itemCodeBadge(it)}<div style="flex:1"></div>
        ${isP4 ? "" : `<button class="btn btn-ghost btn-xs msi-del" data-i="${i}">${svgIcon("trash", 13)} ลบ</button>`}</div>
      <div class="item-grid">${regGroups(formPage, "item").map((g) =>
        `<div class="item-sec-title fld-full">${escapeHtml(g.title)}</div>` +
        // ช่องระดับรายการก็ต้องตั้งโหมดได้เหมือนช่องหัวใบ
        //   (รหัสสินค้า/พิกัด/หน่วย = ของตายตัวต่อ consignee · น้ำหนัก/ยอดเงิน = ต้องมาจากเอกสาร)
        g.fields.filter((f) => !f.computed).map((f) => {
          const mode = msMode(msEditing, f.key);
          return `<div class="fld"><label>${escapeHtml(f.label)}</label>
             <div class="ms-row">
               ${regIsMultiline(f)
                 ? `<textarea class="inp msi-edit" data-i="${i}" data-key="${f.key}" rows="2">${escapeHtml(it[f.key] != null ? String(it[f.key]) : "")}</textarea>`
                 : `<input class="inp msi-edit" data-i="${i}" data-key="${f.key}" value="${escapeHtml(it[f.key] != null ? String(it[f.key]) : "")}" />`}
               <select class="sel sel-sm ms-mode m-${mode}" data-key="${f.key}" data-scope="item">
                 <option value="master" ${mode === "master" ? "selected" : ""}>ใช้ค่า Master</option>
                 <option value="ai" ${mode === "ai" ? "selected" : ""}>อ่านจากเอกสาร</option>
                 <option value="rule" ${mode === "rule" ? "selected" : ""}>AI ทำตามคำสั่ง</option>
                 <option value="off" ${mode === "off" ? "selected" : ""}>ไม่กรอก</option>
               </select>
             </div></div>`;
        }).join("")
      ).join("")}</div>
    </div>`).join("") || '<div class="muted" style="padding:6px 0">ยังไม่มีรายการสินค้าใน Master นี้</div>';
  return `<div class="md-section">
    <div class="md-section-title">${isP4 ? "สิทธิประโยชน์/ภาษีอากร — ต่อรายการ" : "รายการสินค้าใน Master"} (${msItems.length})
      ${isP4 ? "" : `<button class="btn btn-ghost btn-xs" id="msiAdd">${svgIcon("plus", 12)} เพิ่มรายการ</button>`}</div>
    <div class="item-cards" id="${isP4 ? "msiBody4" : "msiBody"}">${cards}</div>
  </div>`;
}
function bindMasterItems() {
  for (const body of [$("msiBody"), $("msiBody4")]) {
    if (!body) continue;
    body.querySelectorAll(".msi-edit").forEach((el) => (el.oninput = () => { msItems[+el.dataset.i][el.dataset.key] = el.value; }));
    body.querySelectorAll(".msi-del").forEach((b) => (b.onclick = () => { msItems.splice(+b.dataset.i, 1); refreshMasterItems(); }));
  }
  if ($("msiAdd")) $("msiAdd").onclick = () => { msItems.push({ brand_name: "NO BRAND" }); refreshMasterItems(); };
  // สีของ dropdown โหมดเปลี่ยนตามค่าที่เลือก (อ่านง่ายเวลามี 100+ ช่อง)
  //   โหมดเก็บเป็นค่าเดียวต่อ key (ใช้ร่วมกันทั้งหัวใบ/ทุกรายการ) → เปลี่ยนที่ไหน dropdown ของ key เดียวกันต้องเปลี่ยนตาม
  //   ไม่งั้นหน้าจอโชว์คนละโหมด แต่ตอนบันทึกได้โหมดเดียว (เดิมหน้า 3 โชว์ "ใช้ค่า Master" ทั้งที่หน้า 1 เป็นคำสั่ง)
  const ruleUiFor = (sel) => {
    const f = REGISTRY.find((x) => x.key === sel.dataset.key && x.scope === (sel.dataset.scope || "header"));
    if (f) applyRuleUi(sel.closest(".fld"), f, sel.value === "rule");
  };
  $("msBody").querySelectorAll(".ms-mode").forEach((sel) => (sel.onchange = () => {
    const key = sel.dataset.key, val = sel.value;
    msEditing.field_modes = { ...(msEditing.field_modes || {}), [key]: val };
    $("msBody").querySelectorAll(`.ms-mode[data-key="${key}"]`).forEach((s) => {
      s.value = val;
      s.className = `sel sel-sm ms-mode m-${val}`;
      ruleUiFor(s);
    });
  }));
  // ช่องที่ตั้งโหมดคำสั่งไว้แล้ว → แสดงเป็นกล่องคำสั่งตั้งแต่เปิดฟอร์ม
  $("msBody").querySelectorAll(".ms-mode").forEach((sel) => { if (sel.value === "rule") ruleUiFor(sel); });
}
function refreshMasterItems() {
  const sec = $("msiBody")?.closest(".md-section");
  if (sec) sec.outerHTML = renderMasterItems(3);
  const sec4 = $("msiBody4")?.closest(".md-section");
  if (sec4) sec4.outerHTML = renderMasterItems(4);
  bindMasterItems();
  const tab = $("msBody")?.querySelector('.md-tab[data-page="3"]');
  if (tab) tab.textContent = `หน้า 3 · รายการสินค้า (${msItems.length})`;
}

async function saveMaster() {
  const name = $("msName").value.trim();
  if (!name) { toast("กรุณาตั้งชื่อ Master ก่อนบันทึก", "error"); return; }
  // ⚠ เริ่มจากค่าเดิมของ Master เสมอ แล้วค่อยทับด้วยสิ่งที่ฟอร์มแสดง
  //   ของเดิมสร้าง header ใหม่จากศูนย์ → ช่องที่ฟอร์มไม่ได้แสดง (เช่นช่องที่ DCTK เติมเอง
  //   หรือช่องที่ไม่ได้อยู่ในหน้า 1-4) ถูกลบทิ้งทุกครั้งที่กดบันทึก โดยไม่มีใครรู้
  //   (เจอจริง 10 ต.ค. 2569: กดบันทึกเฉย ๆ แล้วช่องหัวใบหายไป 2 ช่อง)
  const header = { ...(msEditing.header || {}) };
  const capPick = $("msBody").querySelector('input[name="msCapture"]:checked');
  if (capPick && capPick.value) header.__capture = capPick.value;
  else delete header.__capture;
  $("msBody").querySelectorAll(".ms-edit").forEach((el) => {
    const v = String(el.value ?? "").trim();
    if (v) header[el.dataset.key] = v;
    else delete header[el.dataset.key];      // ผู้ใช้ล้างช่องเอง = ตั้งใจให้ว่าง
  });
  const field_modes = {};
  // ⚠ เก็บโหมด "ทุกช่อง" ห้ามตัดช่องที่คิดว่าเป็นค่าปริยายออก
  //   ของเดิมตัดออกโดยเดาค่าปริยายจาก header เท่านั้น → ช่องระดับรายการ
  //   (น้ำหนัก ปริมาณ จำนวนหีบห่อ ราคา/หน่วย) ที่ตั้ง "อ่านจากเอกสาร" ไว้ถูกตัดทิ้งทุกครั้งที่บันทึก
  //   แล้วเซิร์ฟเวอร์ตีความใหม่เป็น "ใช้ค่า Master" → ใบใหม่ได้น้ำหนัก/ปริมาณของชิปเมนต์เก่า
  //   (เจอจริง 8 ก.ย. 2569: Master ของ COCOS ที่ผู้ใช้เปิดแก้แล้วกดบันทึก เสียโหมดทั้ง 6 อัน)
  $("msBody").querySelectorAll(".ms-mode").forEach((el) => {
    // ช่องที่มีทั้งหัวใบและในรายการ (เช่น เลขหมายหีบห่อ) ใช้ key เดียวกัน
    //   โหมด "AI ทำตามคำสั่ง" ตั้งได้เฉพาะหัวใบ → dropdown ในรายการต้องไม่ทับ
    if (field_modes[el.dataset.key] === "rule" && el.dataset.scope !== "header") return;
    field_modes[el.dataset.key] = el.value;
  });
  const splitList = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
  const payload = {
    id: msEditing.id, name,
    label: ($("msLabel")?.value ?? "").trim(),
    customer_name: $("msCustomer").value.trim(),
    description: $("msDesc").value.trim(),
    consignee_names: splitList($("msConsignees")?.value),
    product_codes: splitList($("msProducts")?.value),
    priority: Number($("msPriority")?.value || 0),
    header, items: msItems, field_modes,
    is_default: $("msDefault").checked,
  };
  if (msEditing.__copyOf) {
    const stale = staleBuyerFields(msEditing.__copyOf, header, payload.consignee_names, msItems);
    if (stale.length) {
      const ok = await confirmDialog(
        `Master นี้สำเนามาจาก <b>${escapeHtml(msEditing.__copyOf.name)}</b> และเปลี่ยนผู้ซื้อแล้ว
         แต่ช่องเหล่านี้ยังเป็นค่าของผู้ซื้อเดิม:<ul style="margin:8px 0 8px 18px;text-align:left">${
           stale.map((s) => `<li style="list-style:none">• ${escapeHtml(s)}</li>`).join("")}</ul>
         ถ้าไม่แก้ ใบขนที่ใช้ Master นี้จะได้ที่อยู่/ประเทศของผู้ซื้อเดิม`,
        "ยังแก้ผู้ซื้อไม่ครบ", "บันทึกทั้งอย่างนี้", "alert-triangle", { tone: "warn" });
      if (!ok) return;
    }
  }
  $("msSave").disabled = true;
  try {
    const res = await api("/api/templates", "POST", payload);
    const sv = $("msSaved"); sv.style.display = "inline"; setTimeout(() => (sv.style.display = "none"), 2000);
    // ผลตรวจ Master ที่เซิร์ฟเวอร์ตรวจให้ตอนบันทึก — ตั้งผิดทีเดียวใบพังทุกใบ ต้องเห็นทันที
    const chk = res && res.check;
    const errs = chk ? chk.issues.filter((i) => i.level === "error") : [];
    const warns = chk ? chk.issues.filter((i) => i.level === "warn") : [];
    if (errs.length) {
      toast(`บันทึกแล้ว แต่ Master มีปัญหา ${errs.length} ข้อ — ${errs[0].label}: ${errs[0].message}`, "error");
    } else if (warns.length) {
      toast(`บันทึก Master แล้ว · มีข้อควรดู ${warns.length} ข้อ — ${warns[0].label}: ${warns[0].message}`, "warn");
    } else {
      toast("บันทึก Master แล้ว · ตรวจแล้วไม่พบปัญหา", "success");
    }
    closeMaster();
    loadMasters();
  } catch (e) { toast("บันทึกไม่สำเร็จ: " + e.message, "error"); }
  finally { $("msSave").disabled = false; }
}

$("btnNewMaster").onclick = () => openMaster(null);

/**
 * ให้ AI ช่วยสร้าง Master — อัปเอกสารของชิปเมนต์หนึ่ง แล้วให้ AI ร่างให้
 *   ร่างที่ได้ยัง "ไม่บันทึก" — เปิดฟอร์มให้ตรวจก่อน แล้วผู้ใช้กดบันทึกเอง
 *   ค่าที่เปลี่ยนทุกชิปเมนต์ (ยอดเงิน น้ำหนัก วันที่ เรือ) ถูกตัดออกให้แล้ว
 */
$("btnAiMaster").onclick = () => $("aiMasterFiles").click();
$("aiMasterFiles").onchange = async (ev) => {
  const files = [...(ev.target.files || [])];
  ev.target.value = "";
  if (!files.length) return;
  const cust = (prompt("Master นี้ของลูกค้ารายไหน? (ใส่คำค้นบริษัทใน DCTK เช่น THANAKORN)", "") || "").trim();
  if (!cust) { toast("ยกเลิก — ต้องระบุลูกค้าก่อน", "warn"); return; }
  const btn = $("btnAiMaster"); btn.disabled = true;
  const task = startTask(`AI ร่าง Master จาก ${files.length} ไฟล์`);
  task.update({ detail: "กำลังเตรียมไฟล์…" });
  TASK_LISTENERS[task.id] = (line) => { if (!task.cancelled) task.update({ detail: line }); };
  try {
    const payload = { customer: cust, files: [], taskId: task.id };
    for (const f of files) {
      payload.files.push({ filename: f.name, mimeType: f.type || "application/octet-stream", dataBase64: await fileToBase64(f) });
    }
    if (task.cancelled) return;
    task.update({ detail: "AI กำลังอ่านเอกสาร…" });
    const r = await api("/api/templates/ai-draft", "POST", payload, { signal: task.signal });
    const d = r.draft;
    openMaster(d);
    const miss = (d._guessed || []);
    toast(miss.length
      ? `ร่าง Master ให้แล้ว — ยังขาด: ${miss.join(" · ")} กรุณาเติมก่อนบันทึก`
      : "ร่าง Master ให้แล้ว — ตรวจแล้วกดบันทึกได้เลย", miss.length ? "warn" : "success");
  } catch (e) {
    if (isCancelError(e, task)) toast("ยกเลิกการร่าง Master แล้ว", "info");
    else toast("ให้ AI ร่างไม่สำเร็จ: " + e.message, "error");
  } finally {
    task.finish();
    delete TASK_LISTENERS[task.id];
    btn.disabled = false;
  }
};
$("btnReloadMasters").onclick = loadMasters;

/** ตรวจ Master ทุกอันด้วยกฎของกรมฯ แล้วสรุปให้ดูทีเดียว — ตรวจทีละอัน มีความคืบหน้า กดยกเลิกได้ */
async function checkAllMasters() {
  const btn = $("btnCheckMasters");
  btn.disabled = true;
  let task = null;
  try {
    const list = await api("/api/templates");
    if (!list.enabled) { toast("ยังไม่ได้เปิดใช้คลัง Master", "error"); return; }
    const masters = list.templates || [];
    if (!masters.length) { toast("ยังไม่มี Master ให้ตรวจ", "info"); return; }
    task = startTask("ตรวจ Master ทั้งหมด", { total: masters.length });
    const results = [];
    for (let i = 0; i < masters.length && !task.cancelled; i++) {
      const m = masters[i];
      task.update({ done: i, detail: m.name || "" });
      try {
        const r = await api(`/api/templates/${encodeURIComponent(m.id)}/check`, "GET", undefined, { signal: task.signal });
        results.push({ id: m.id, name: r.name || m.name, customer_name: m.customer_name, ok: r.ok, issues: r.issues || [] });
      } catch (e) {
        if (isCancelError(e, task)) break;
        results.push({ id: m.id, name: m.name, ok: false, issues: [{ level: "error", label: "ตรวจไม่ได้", message: e.message }] });
      }
    }
    const stopped = task.cancelled;
    task.finish(); task = null;
    showMasterCheckResult(results, masters.length, stopped);
  } catch (e) {
    if (!isCancelError(e, task)) toast("ตรวจไม่สำเร็จ: " + e.message, "error");
  } finally {
    if (task) task.finish();
    btn.disabled = false;
  }
}
function showMasterCheckResult(results, total, stopped) {
  const bad = results.filter((x) => !x.ok);
  const warn = results.filter((x) => x.ok && x.issues.length);
  const lines = [];
  for (const x of [...bad, ...warn]) {
    lines.push(`${x.ok ? "⚠" : "⛔"} ${x.name}`);
    for (const i of x.issues) {
      lines.push(`      ${i.level === "error" ? "⛔" : "⚠"} ${i.label}${i.itemLine ? ` (แถว ${i.itemLine})` : ""}: ${i.message}`);
    }
  }
  const head = stopped
    ? `ยกเลิกแล้ว — ตรวจไปได้ ${results.length} จาก ${total} Master`
    : `ตรวจ ${results.length} Master`;
  const prev = document.getElementById("msCheckBox");
  if (prev) prev.remove();
  if (!lines.length) {
    toast(`${head} — ไม่พบปัญหา`, stopped ? "info" : "success");
    return;
  }
  // แสดงเป็นบล็อกอ่านง่ายในหน้าเดียวกัน (ไม่ใช้ alert เพราะข้อความยาว)
  const box = document.createElement("div");
  box.className = "card";
  box.style.cssText = "margin:12px 0;white-space:pre-wrap;font-size:13px;line-height:1.7";
  box.textContent = `${head} · มีปัญหาร้ายแรง ${bad.length} อัน · ควรดูเพิ่ม ${warn.length} อัน\n\n` + lines.join("\n");
  box.id = "msCheckBox";
  const note = $("mastersNote");
  note.parentNode.insertBefore(box, note.nextSibling);
  toast(`${head} · พบปัญหาร้ายแรง ${bad.length} อัน`, bad.length ? "error" : "warn");
}
$("btnCheckMasters").onclick = checkAllMasters;
$("msClose").onclick = closeMaster;
$("msCancel").onclick = closeMaster;
$("msSave").onclick = saveMaster;

/** ปุ่ม "บันทึกเป็น Master" ในหน้ารายละเอียดใบขน — เก็บค่าทั้งใบไว้ใช้ครั้งหน้า */
$("mdSaveMaster").onclick = async () => {
  if (!detailId) return;
  const d = DECLS.find((x) => x.id === detailId) || {};
  const suggested = `${d.customer_name || "Master"}${d.consignee_name ? " — " + d.consignee_name : ""}`;
  const name = prompt("ตั้งชื่อ Master นี้:", suggested);
  if (name === null) return;
  if (!name.trim()) { toast("ต้องตั้งชื่อก่อน", "error"); return; }
  try {
    // บันทึกค่าที่กำลังแก้อยู่ในฟอร์มก่อน แล้วค่อยเก็บเป็น Master (ได้ค่าล่าสุดเสมอ)
    const patch = {};
    $("mdBody").querySelectorAll(".md-edit").forEach((inp) => {
      patch[inp.dataset.key] = inp.type === "checkbox" ? (inp.checked ? "1" : "") : String(inp.value ?? "").trim();
    });
    await api(`/api/declarations/${encodeURIComponent(detailId)}`, "POST", patch);
    if (editItems.length) await api(`/api/declarations/${encodeURIComponent(detailId)}/items`, "PUT", { items: editItems });
    const t = await api(`/api/declarations/${encodeURIComponent(detailId)}/save-as-template`, "POST", {
      name: name.trim(), customer_name: d.customer_name || "",
    });
    toast(`บันทึกเป็น Master "${t.name}" แล้ว — ดูได้ที่เมนู "คลัง Master"`, "success");
  } catch (e) { toast("บันทึกเป็น Master ไม่สำเร็จ: " + e.message, "error"); }
};
