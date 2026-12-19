// ============================================================
//  Get Email orchestration — port จาก GAS 01_Main.gs
//  processInbox → ทุก message: allowlist → AI classify → lookup →
//  extract → postProcess → insert declarations (+ items) → label dedup
// ============================================================
import { dateFactsBlock, keepSheets, sheetItemRows, type SheetItemRow } from "./sheet-dates.js";
import { config } from "../config.js";
import {
  supabaseEnabled,
  isSenderAllowed,
  getAllowlistSenders,
  getExtractionRulesByKeyword,
  selectCaseConfig,
  insertDeclaration,
  uploadBytes,
} from "../supabase.js";
import {
  searchMessages,
  getMessage,
  getOrCreateLabelId,
  labelMessage,
  parseSenderEmail,
  gmailEnabled,
  type GmailMessage,
} from "./gmail.js";
import type { RawAttachment } from "./files.js";
import { prepareFilesForAI } from "./files.js";
import { classifyCustomer, extractDeclaration } from "./agents.js";
import { postProcess, type DeclarationRecord } from "./postprocess.js";
import type { InlineFile } from "./gemini.js";

export interface InboxSummary {
  threads: number;
  done: number;
  skip: number;
  retry: number;
  error: number;
  finishedAt?: string;
}

type Log = (line: string) => void;

/** สร้าง Gmail query — กรอง allowlist sender (ประหยัด AI) */
async function buildSearchQuery(): Promise<string> {
  const senders = await getAllowlistSenders();
  const base = config.gmail.searchQuery;
  if (!senders.length) return base;
  return `${base} from:(${senders.join(" OR ")})`;
}

/**
 * สกัด declaration จากไฟล์แนบดิบ (ใช้โดย upload ในเว็บ — ไม่ผ่าน Gmail/allowlist)
 * @param customerHint ถ้า user เลือกลูกค้ามา → ข้าม classify ใช้กฎลูกค้านั้นตรง ๆ (แม่นกว่า)
 * คืน { record, customer } หรือโยน error ถ้าสกัดไม่ได้
 */
export async function extractFromAttachments(
  attachments: RawAttachment[],
  log: Log = () => {},
  customerHint?: string,
): Promise<{ record: DeclarationRecord; customer: string; files: InlineFile[] }> {
  // ลูกค้าบางรายให้อ่านเฉพาะบางชีตในไฟล์ Excel (preset __xlsx_keep_sheets) — ตัดชีตอื่นทิ้งก่อนแปลงไฟล์
  const trimSheets = (list: RawAttachment[], pattern: string): RawAttachment[] => list.map((a) => {
    const kept = keepSheets(a.filename, a.bytes, pattern);
    if (!kept) return a;
    log(`ใช้เฉพาะชีตที่ตรง /${pattern}/ ใน ${a.filename}`);
    return { ...a, bytes: kept };
  });
  const sheetPattern = async (kw: string) => kw
    ? String(((await getExtractionRulesByKeyword(kw))?.presets as Record<string, unknown> | undefined)?.__xlsx_keep_sheets ?? "")
    : "";

  // ลูกค้า: ใช้ที่ user เลือก (ถ้ามี) ไม่งั้นให้ AI classify
  let keyword = (customerHint || "").trim();
  if (keyword) attachments = trimSheets(attachments, await sheetPattern(keyword));
  let files = await prepareFilesForAI(attachments, log);
  if (!files.length) throw new Error("ไม่มีไฟล์ที่ AI อ่านได้");
  if (keyword) {
    log(`ลูกค้า (เลือกเอง): ${keyword}`);
  } else {
    const classification = await classifyCustomer(files);
    keyword = classification?.search_keyword || "";
    if (keyword) log(`ระบุลูกค้า (AI): ${keyword}`);
    const pat = await sheetPattern(keyword);
    if (pat) {
      const trimmed = trimSheets(attachments, pat);
      if (trimmed.some((a, i) => a !== attachments[i])) {
        attachments = trimmed;
        files = await prepareFilesForAI(attachments, log);
      }
    }
  }

  // อ่านวันที่จากไฟล์ Excel ด้วยโค้ดก่อน แล้วบอก AI ไปเลย
  //   ลูกค้าเขียนวันที่หลายรูปแบบปนกัน (เลขลำดับวันของ Excel / วัน-เดือน / เดือน-วัน)
  //   ปล่อยให้ AI เดา ได้ผลไม่คงที่ — ไฟล์เดิมอัปซ้ำได้คนละวัน
  const dateFacts = dateFactsBlock(attachments.map((a) => ({ filename: a.filename, bytes: a.bytes })));
  if (dateFacts) log("อ่านวันที่จากไฟล์ Excel ให้ AI แล้ว");

  // ดึง setting ของลูกค้า (จับคู่ keyword) → ให้ AI ถอดตามกฎลูกค้านั้น
  const cs = keyword ? await getExtractionRulesByKeyword(keyword) : null;
  const rule = cs
    ? { Customer_Name: cs.customer_name, Extraction_Rules: cs.extraction_rules || "" }
    : (keyword ? { Customer_Name: keyword, Extraction_Rules: "" } : null);

  // รอบ 1: สกัดด้วยกฎ default ของลูกค้า
  const extraKeys = String((cs?.presets as Record<string, unknown> | undefined)?.__extra_keys ?? "");
  const raw = await extractDeclaration(files, rule, "", dateFacts, extraKeys);
  // เก็บคำตอบดิบไว้ดูเวลาไล่บั๊ก (เปิดด้วย AI_DEBUG=1) — ช่วยแยกว่า "AI อ่านผิด" หรือ "เราแปลงผิด"
  if (process.env.AI_DEBUG) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(process.env.AI_DEBUG, String(raw), "utf-8").catch(() => {});
    log(`เก็บคำตอบดิบของ AI ไว้ที่ ${process.env.AI_DEBUG}`);
  }
  let record = postProcess(raw);
  if (record._has_error) throw new Error("AI สกัดข้อมูลไม่สำเร็จ (parse ล้มเหลว)");

  // เลือก "กรณีย่อย" จากค่า split_field (เช่น consignee) → ถ้ากรณีมีกฎสกัดต่างจาก default → สกัดรอบ 2
  if (cs) {
    const eff = selectCaseConfig(cs, record);
    if (eff.case_name && eff.extraction_rules && eff.extraction_rules !== (cs.extraction_rules ?? "")) {
      log(`เข้ากรณี "${eff.case_name}" → สกัดรอบ 2 ด้วยกฎของกรณีนี้`);
      const raw2 = await extractDeclaration(files, { Customer_Name: cs.customer_name, Extraction_Rules: eff.extraction_rules }, "", dateFacts, extraKeys);
      const rec2 = postProcess(raw2);
      if (!rec2._has_error) record = rec2;
    } else if (eff.case_name) {
      log(`เข้ากรณี "${eff.case_name}" (ใช้กฎสกัดเดิม; preset/allowed จะใช้ตอน RPA)`);
    }
  }

  // ลูกค้าที่ชีตราคามีรูปแบบตายตัว (preset __sheet_items=en_name) → ใช้ตัวเลข/ชื่อที่โค้ดอ่านจากชีตแทนค่าของ AI
  if (String((cs?.presets as Record<string, unknown> | undefined)?.__sheet_items ?? "").trim().toLowerCase() === "en_name") {
    const rows = attachments.flatMap((a) => sheetItemRows(a.filename, a.bytes));
    const msg = applySheetRows(record, rows);
    if (msg) log(msg);
  }

  // ถ้า user เลือกลูกค้ามา → ใช้ชื่อนั้นเป็นหลัก (กัน AI สกัดชื่อเพี้ยน)
  const finalCustomer = cs?.customer_name || keyword || String(record.customer_name ?? "");
  if (finalCustomer) record.customer_name = finalCustomer;
  // ส่งไฟล์ที่เตรียมให้ AI แล้วกลับไปด้วย — ใช้ต่อกับช่องที่ Master สั่งให้ AI ทำตามคำสั่ง (ไม่ต้องแปลงไฟล์ซ้ำ)
  return { record, customer: finalCustomer, files };
}

/**
 * ประมวลผล 1 อีเมล (1 message) → "DONE" | "SKIP" | "RETRY"
 * - 1 อีเมล = 1 declaration ใช้ไฟล์แนบของข้อความนั้นเท่านั้น (ไม่รวม reply/ทั้งเธรด)
 */
async function processMessage(
  msg: GmailMessage,
  log: Log,
): Promise<"DONE" | "SKIP" | "RETRY"> {
  // Step 1 — allowlist
  const email = parseSenderEmail(msg.from);
  if (!email || !(await isSenderAllowed(email))) {
    log(`sender ไม่อยู่ใน allowlist — skip: ${email}`);
    return "SKIP";
  }

  // Step 2 — ไฟล์แนบของข้อความนี้ (ข้ามรูป inline) — กันชื่อ+ขนาดซ้ำ
  const seen = new Set<string>();
  const atts: RawAttachment[] = [];
  for (const att of msg.attachments) {
    if (/^(image00|~wrd)/i.test(att.filename)) continue;
    const key = `${att.filename}:${att.bytes.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    atts.push(att);
  }

  // Step 3 — attachments → AI-ready
  const files = await prepareFilesForAI(atts, log);
  if (!files.length) { log("ไม่มีไฟล์แนบที่ใช้ได้ — skip"); return "SKIP"; }

  // Step 4 — classify
  const classification = await classifyCustomer(files);
  if (!classification?.search_keyword) {
    log("classifier ล้มเหลว — retry รอบหน้า");
    return "RETRY";
  }
  log(`keyword: ${classification.search_keyword}`);

  // Step 5 — ต้องเป็นลูกค้าที่ลงทะเบียน
  const cs = await getExtractionRulesByKeyword(classification.search_keyword);
  if (!cs) {
    log(`ไม่ใช่ลูกค้าที่ลงทะเบียน — skip: ${classification.search_keyword}`);
    return "SKIP";
  }
  const rule = { Customer_Name: cs.customer_name, Extraction_Rules: cs.extraction_rules || "" };

  // Step 6 — extract (ไฟล์ของอีเมลนี้ + body ของอีเมลนี้)
  const raw = await extractDeclaration(files, rule, msg.plainBody || "");

  // Step 7 — post-process
  const record = postProcess(raw);
  if (record._has_error) {
    log(`extractor parse พัง — retry รอบหน้า. raw=${String(raw).slice(0, 300)}`);
    return "RETRY";
  }

  // Step 8 — insert
  const res = await insertDeclaration(record as Record<string, unknown> & { _items?: Record<string, unknown>[] });
  if (!res.inserted) {
    log(`ข้าม insert: ${res.reason} (${record.customer_name}/${record.invoice_number})`);
    return "DONE"; // ถือว่าจัดการแล้ว (ติด label กันซ้ำ)
  }
  log(
    `✓ บันทึก declaration: ${record.customer_name} / inv ${record.invoice_number}` +
      (record._needs_review ? " (ต้องตรวจสอบ)" : ""),
  );

  // Step 9 — เก็บไฟล์แนบต้นฉบับของอีเมลนี้ขึ้น Supabase
  const custName = String(record.customer_name ?? "");
  const inv = String(record.invoice_number ?? "");
  let upN = 0;
  for (const att of atts) {
    const rec = await uploadBytes(att.bytes, att.filename, { customer: custName, invoice: inv, kind: "source" });
    if (rec) upN++;
  }
  if (upN) log(`  📎 เก็บไฟล์แนบต้นฉบับ ${upN} ไฟล์`);
  return "DONE";
}

/**
 * Entry — ค้นอีเมล (allowlist หรือ subject override) แล้วประมวลผลทุกฉบับ
 */
export async function processInbox(subjectOverride: string | undefined, log: Log): Promise<InboxSummary> {
  if (!supabaseEnabled()) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
  if (!gmailEnabled()) throw new Error("ยังไม่ได้ตั้งค่า Gmail OAuth (GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN)");

  let query: string;
  if (subjectOverride && subjectOverride.trim()) {
    query = `has:attachment subject:("${subjectOverride.trim()}")`;
    log("[TEST MODE] ค้นด้วย subject");
  } else {
    query = await buildSearchQuery();
  }
  log(`query: ${query}`);

  const ids = await searchMessages(query, config.gmail.maxThreads);
  log(`พบ ${ids.length} อีเมล`);

  // 1 อีเมล = 1 รายการ — ประมวลทีละข้อความ (ใช้ไฟล์ของอีเมลนั้น ไม่รวม reply/ทั้งเธรด)
  const summary: InboxSummary = { threads: ids.length, done: 0, skip: 0, retry: 0, error: 0 };
  const labelId = await getOrCreateLabelId(config.gmail.processedLabel);

  for (const id of ids) {
    try {
      const msg = await getMessage(id);
      const result = await processMessage(msg, log);
      if (result === "DONE") { summary.done++; await labelMessage(id, labelId); }
      else if (result === "SKIP") { summary.skip++; await labelMessage(id, labelId); }
      else { summary.retry++; log("จะลองใหม่รอบหน้า (ไม่ติด label)"); }
    } catch (e) {
      summary.error++;
      log(`error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  summary.finishedAt = new Date().toISOString();
  log(`summary: ${JSON.stringify(summary)}`);
  return summary;
}

/**
 * เอาค่าที่อ่านจากชีตด้วยโค้ดทับค่าของ AI (ราคา EXW · ส่วนบวก · ชื่อ EN NAME · HS ในชีต)
 *   จับคู่ตามลำดับแถว — ต้องจำนวนเท่ากันและทุกคู่ "น่าจะเป็นแถวเดียวกัน" (ชื่อคล้าย หรือราคาใกล้กัน)
 *   ไม่งั้นไม่แตะเลย (AI อาจแยก/รวมแถวต่างจากชีต — ใช้ค่าของ AI ดีกว่าจับคู่ผิด)
 *   คืนข้อความสำหรับ log · "" = ไม่มีอะไรทำ
 */
export function applySheetRows(record: DeclarationRecord, rows: SheetItemRow[]): string {
  const items = record._items ?? [];
  if (!rows.length || !items.length) return "";
  if (rows.length !== items.length) return `ชีตราคามี ${rows.length} รายการ แต่ AI ได้ ${items.length} — ใช้ค่าของ AI`;
  const norm = (s: unknown) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const word1 = (s: unknown) => String(s ?? "").toUpperCase().trim().split(/\s+/)[0] ?? "";
  for (let i = 0; i < rows.length; i++) {
    const it = items[i];
    const ex = (it.extra_fields ?? {}) as Record<string, unknown>;
    const aiName = ex.__doc_en_name ?? it.description_eng_field ?? "";
    const nameOk = norm(aiName) === norm(rows[i].name) || (word1(aiName) !== "" && word1(aiName) === word1(rows[i].name));
    const amt = Number(it.amount) || 0;
    const amtOk = Math.abs(amt - rows[i].exw) <= Math.max(1, rows[i].exw * 0.01);
    if (!nameOk && !amtOk) return `ชีตราคาแถว ${i + 1} (${rows[i].name}) ไม่ตรงกับรายการของ AI (${String(aiName)}) — ใช้ค่าของ AI`;
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const changed: string[] = [];
  rows.forEach((row, i) => {
    const it = items[i];
    const ex = { ...((it.extra_fields ?? {}) as Record<string, unknown>) };
    if (r2(Number(it.amount) || 0) !== r2(row.exw)) changed.push(`แถว ${i + 1} ราคา ${it.amount} → ${r2(row.exw)}`);
    it.amount = r2(row.exw);
    if (row.fwd > 0) ex.forward_foreign = String(r2(row.fwd));
    if (ex.__doc_en_name && ex.__doc_en_name !== row.name) changed.push(`แถว ${i + 1} ชื่อ ${String(ex.__doc_en_name)} → ${row.name}`);
    ex.__doc_en_name = row.name;
    if (row.hs) ex.__doc_hs = row.hs;
    // คำอธิบายไทย + Part No จากชีต (AI สลับรูปแบบไปมา — live 19 ธ.ค. ได้ 3 แบบใน 3 รอบ)
    //   ลวดสลิง (PRODUCT CODE = SWR-xx-xx / HDR-xx-xx): "SWR-12-16⏎ชื่อไทย" + ช่อง Part No = รหัสลวด (ใบจริง 36713)
    //   อื่น ๆ: "PART NO. <ตามชีต>⏎ชื่อไทย" ไม่มีช่อง Part No (ใบจริง 36713 · 36752)
    if (row.thai) {
      const wire = /^(SWR|HDR)-/i.test(row.productCode);
      const pn = row.partNo.replace(/\s*;\s*/g, "; ");
      const thai = wire ? `${row.productCode}\n${row.thai}` : pn ? `PART NO. ${pn}\n${row.thai}` : row.thai;
      if (String(it.product_description_thai ?? "") !== thai) changed.push(`แถว ${i + 1} คำอธิบายไทย → ${thai.replace(/\n/g, " / ")}`);
      it.product_description_thai = thai;
      it.customs_product_code = wire ? row.productCode : "";
      delete ex.customs_product_code;
    }
    it.extra_fields = ex;
  });
  return `ใช้ราคา/ชื่อสินค้าจากชีตราคา ${rows.length} รายการ` + (changed.length ? ` (แก้: ${changed.join(" · ")})` : "");
}
