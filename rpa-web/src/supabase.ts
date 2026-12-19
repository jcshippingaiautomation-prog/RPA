// ============================================================
//  Supabase — เก็บ/ดึงเอกสาร PDF ที่ RPA สร้าง
//  ถ้าไม่ได้ตั้งค่า key จะ disabled แบบ graceful (ไม่ throw)
// ============================================================
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config.js";
import { splitRecord, rowToFields, loadRegistry } from "./field-registry.js";
import { applyTemplate, SHIPMENT_KEYS } from "./master-template.js";
import { normalizeToDctkCodes } from "./normalize-codes.js";
import type { InlineFile } from "./getemail/gemini.js";

export interface DocumentRecord {
  id?: string;
  customer: string | null;
  invoice: string | null;
  kind: string; // 'declaration' | 'capture'
  filename: string;
  storage_path: string;
  public_url: string | null;
  created_at?: string;
}

let client: SupabaseClient | null = null;
function getClient(): SupabaseClient | null {
  if (!config.supabase.enabled) return null;
  if (!client) {
    client = createClient(config.supabase.url, config.supabase.serviceKey, {
      auth: { persistSession: false },
    });
  }
  return client;
}

export function supabaseEnabled(): boolean {
  return config.supabase.enabled;
}

/** อ่านค่า global config (app_config) ตาม key — คืน null ถ้าไม่มี/ปิด Supabase */
export async function getAppConfig<T = unknown>(key: string): Promise<T | null> {
  const sb = getClient();
  if (!sb) return null;
  try {
    const { data, error } = await sb.from("app_config").select("value").eq("key", key).maybeSingle();
    if (error) throw error;
    return (data?.value ?? null) as T | null;
  } catch (err) {
    console.error("[web] getAppConfig error:", err);
    return null;
  }
}

/** เขียนค่า global config (upsert) */
export async function setAppConfig(key: string, value: unknown): Promise<boolean> {
  const sb = getClient();
  if (!sb) return false;
  try {
    const { error } = await sb.from("app_config")
      .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[web] setAppConfig error:", err);
    return false;
  }
}

/** ดึงข้อความ error ที่อ่านง่ายจาก error object ของ Supabase */
function errMsg(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { message?: string; error?: string; hint?: string; code?: string };
    return e.message || e.error || e.hint || e.code || JSON.stringify(err);
  }
  return String(err);
}

/**
 * อัป PDF จาก path ในเครื่อง → Supabase Storage + บันทึก metadata
 * คืน record (หรือ null ถ้า disabled/ล้มเหลว — ไม่ throw เพื่อไม่ให้ RPA ล่ม)
 */
export async function uploadDocument(
  filePath: string,
  meta: { customer?: string | null; invoice?: string | null; kind: string },
): Promise<DocumentRecord | null> {
  const sb = getClient();
  if (!sb) return null;

  try {
    const filename = path.basename(filePath);
    const bytes = await readFile(filePath);
    // วาง path เป็น <kind>/<yyyy-mm>/<filename> กันชื่อชนกัน
    const d = new Date();
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const storagePath = `${meta.kind}/${ym}/${Date.now()}_${filename}`;

    const up = await sb.storage
      .from(config.supabase.bucket)
      .upload(storagePath, bytes, {
        contentType: "application/pdf",
        upsert: false,
      });
    if (up.error) throw up.error;

    const { data: pub } = sb.storage
      .from(config.supabase.bucket)
      .getPublicUrl(storagePath);

    const record: DocumentRecord = {
      customer: meta.customer ?? null,
      invoice: meta.invoice ?? null,
      kind: meta.kind,
      filename,
      storage_path: storagePath,
      public_url: pub?.publicUrl ?? null,
    };

    const ins = await sb.from("documents").insert(record).select().single();
    if (ins.error) throw ins.error;
    return ins.data as DocumentRecord;
  } catch (err) {
    console.error("[supabase] uploadDocument error:", errMsg(err));
    return null;
  }
}

/**
 * อัปไฟล์จาก Buffer (ไม่ใช่ path) → Storage + insert documents
 * ใช้สำหรับไฟล์แนบอีเมล (Get Email) ที่อยู่ในหน่วยความจำ
 */
export async function uploadBytes(
  bytes: Buffer | Uint8Array,
  filename: string,
  meta: { customer?: string | null; invoice?: string | null; kind: string },
): Promise<DocumentRecord | null> {
  const sb = getClient();
  if (!sb) return null;
  try {
    const lower = filename.toLowerCase();
    const ct = lower.endsWith(".pdf") ? "application/pdf"
      : lower.endsWith(".png") ? "image/png"
      : lower.match(/\.jpe?g$/) ? "image/jpeg"
      : lower.endsWith(".xlsx") ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : lower.endsWith(".xls") ? "application/vnd.ms-excel"
      : lower.endsWith(".docx") ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      : "application/octet-stream";
    const d = new Date();
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const storagePath = `${meta.kind}/${ym}/${Date.now()}_${filename}`;
    const up = await sb.storage.from(config.supabase.bucket).upload(storagePath, bytes, { contentType: ct, upsert: false });
    if (up.error) throw up.error;
    const { data: pub } = sb.storage.from(config.supabase.bucket).getPublicUrl(storagePath);
    const record: DocumentRecord = {
      customer: meta.customer ?? null, invoice: meta.invoice ?? null, kind: meta.kind,
      filename, storage_path: storagePath, public_url: pub?.publicUrl ?? null,
    };
    const ins = await sb.from("documents").insert(record).select().single();
    if (ins.error) throw ins.error;
    return ins.data as DocumentRecord;
  } catch (err) {
    console.error("[supabase] uploadBytes error:", errMsg(err));
    return null;
  }
}

/** list เอกสารของ declaration (จับคู่ด้วย customer+invoice) */
export async function listDocumentsFor(
  customer: string,
  invoice: string,
  declId?: string,
): Promise<DocumentRecord[]> {
  const sb = getClient();
  if (!sb) return [];
  try {
    // ผูกไฟล์กับใบเจาะจง (declaration_id) — ดึงเฉพาะไฟล์ของใบนี้ กันไฟล์ปนใบ invoice ซ้ำ
    if (declId) {
      try {
        const { data, error } = await sb.from("documents").select("*")
          .eq("declaration_id", declId).order("created_at", { ascending: false });
        if (error) throw error;
        // ถ้ามีไฟล์ผูก declaration_id แล้ว (ใบที่รันหลัง migration) → คืนเฉพาะของใบนี้
        if (data && data.length) return data as DocumentRecord[];
        // ไม่มี → ใบเก่าที่ยังไม่ผูก id → fallback ไป customer+invoice (พฤติกรรมเดิม)
      } catch (e) {
        // คอลัมน์ declaration_id ยังไม่มี (ยังไม่รัน sql/09) → fallback ไป customer+invoice
        console.error("[supabase] declaration_id query fallback:", errMsg(e));
      }
    }
    let q = sb.from("documents").select("*").order("created_at", { ascending: false });
    if (customer) q = q.eq("customer", customer);
    if (invoice) q = q.eq("invoice", invoice);
    const { data, error } = await q;
    if (error) throw error;
    return (data ?? []) as DocumentRecord[];
  } catch (err) {
    console.error("[supabase] listDocumentsFor error:", errMsg(err));
    return [];
  }
}

/** list เอกสารล่าสุด (ใหม่สุดก่อน) */
export async function listDocuments(limit = 100): Promise<DocumentRecord[]> {
  const sb = getClient();
  if (!sb) return [];
  try {
    const { data, error } = await sb
      .from("documents")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    return (data ?? []) as DocumentRecord[];
  } catch (err) {
    console.error("[supabase] listDocuments error:", errMsg(err));
    return [];
  }
}

// ============================================================
//  Field rules — ลูกค้ารายไหนต้องกรอก field ไหนบ้าง
// ============================================================

/** รายชื่อ field ทั้งหมดที่ติ๊กได้ (ตรงกับ mapping ใน rpa-import-node) */
export const RULE_FIELDS: { key: string; label: string }[] = [
  { key: "customer_name", label: "ชื่อลูกค้า (buyer search)" },
  { key: "consignee_name", label: "Consignee" },
  { key: "buyer_country_code", label: "ประเทศผู้ซื้อ" },
  { key: "destination_country_code", label: "ประเทศปลายทาง" },
  { key: "vessel_name", label: "ชื่อเรือ" },
  { key: "voyage_number", label: "เที่ยวเรือ" },
  { key: "release_port_code", label: "ท่าตรวจปล่อย" },
  { key: "loading_port_code", label: "ท่ารับบรรทุก" },
  { key: "shipping_mark", label: "Shipping mark" },
  { key: "tax_payment_method_code", label: "วิธีชำระภาษี" },
  { key: "etd", label: "ETD" },
  { key: "invoice_number", label: "เลขที่ Invoice" },
  { key: "invoice_date", label: "วันที่ Invoice" },
  { key: "incoterms", label: "Incoterms" },
  { key: "currency", label: "สกุลเงิน" },
  { key: "total_goods_amount", label: "มูลค่าสินค้า" },
  { key: "freight_charge", label: "ค่าระวาง" },
  { key: "insurance_charge", label: "ค่าประกัน" },
  { key: "net_weight_kg", label: "น้ำหนักสุทธิ (kg)" },
  { key: "gross_weight_kg", label: "น้ำหนักรวม (kg)" },
  { key: "description_eng", label: "รายละเอียดสินค้า" },
  { key: "net_weight_ton", label: "น้ำหนักสุทธิ (ton)" },
  { key: "net_weight_unit_code", label: "หน่วยน้ำหนัก" },
  { key: "container_or_volume_qty", label: "จำนวน/ปริมาณตู้" },
  { key: "container_unit_code", label: "หน่วยตู้" },
  { key: "customs_unit_code", label: "หน่วยปริมาณในใบขน (หลังพิกัด เช่น C62)" },
  { key: "freight_alloc", label: "วิธีลงค่าระวาง/รายการ (zero|first|each)" },
  // ช่อง Page 1 เพิ่มเติม
  { key: "transport_mode", label: "วิธีขนส่ง (Page 1)" },
  { key: "mawb", label: "MAWB (Page 1)" },
  { key: "hawb", label: "HAWB/BL (Page 1)" },
  { key: "reference_no", label: "เลขอ้างอิงในการขนส่ง (Page 1)" },
  { key: "exdec_doc_type", label: "ชนิดเอกสารใบขนขาออก (Page 1)" },
];

/** 1 กรณีย่อยของลูกค้า (เลือกด้วยค่าของ split_field) — override config ของ default */
export interface CustomerCase {
  name: string;                            // ชื่อกรณี เช่น "DK&N VIETNAM"
  match_value: string;                     // ค่าที่ต้องตรงกับ split_field (เช่น consignee = "DK&N")
  allowed_fields: string[];
  presets: { [field: string]: string };
  extraction_rules?: string;
  request_screenshot?: boolean;
}
export interface CustomerSetting {
  customer_name: string;
  allowed_fields: string[];                // = กรณีเริ่มต้น (default)
  presets: { [field: string]: string };
  extraction_rules?: string;
  request_screenshot?: boolean;
  split_field?: string;                    // ช่องที่ใช้แยกกรณี ("" = ไม่แยก)
  cases?: CustomerCase[];
}

/** config ที่ resolve แล้ว (default หรือ กรณีที่ match) */
export interface EffectiveConfig {
  case_name: string;                       // "" = default
  allowed_fields: string[];
  presets: { [field: string]: string };
  extraction_rules: string;
  request_screenshot: boolean;
}
/**
 * เลือก config ที่ใช้จริงจาก setting ตามค่าของ split_field ใน record
 *   - split_field ว่าง/ไม่มี cases → ใช้ default (คอลัมน์เดิม)
 *   - มี cases → หา case ที่ match_value ตรงกับ record[split_field] (ไม่สนตัวพิมพ์ + contains 2 ทาง)
 *   - ไม่เข้ากรณีไหน → default
 */
export function selectCaseConfig(
  s: CustomerSetting,
  record: { [k: string]: unknown },
): EffectiveConfig {
  const def: EffectiveConfig = {
    case_name: "",
    allowed_fields: s.allowed_fields ?? [],
    presets: s.presets ?? {},
    extraction_rules: s.extraction_rules ?? "",
    request_screenshot: !!s.request_screenshot,
  };
  const field = (s.split_field ?? "").trim();
  if (!field || !Array.isArray(s.cases) || !s.cases.length) return def;
  const val = String(record[field] ?? "").trim().toLowerCase();
  if (!val) return def;
  const matched = s.cases.find((c) => {
    const mv = String(c.match_value ?? "").trim().toLowerCase();
    return mv && (val === mv || val.includes(mv) || mv.includes(val));
  });
  if (!matched) return def;
  return {
    case_name: matched.name || matched.match_value || "",
    allowed_fields: matched.allowed_fields ?? [],
    presets: matched.presets ?? {},
    extraction_rules: matched.extraction_rules ?? "",
    request_screenshot: !!matched.request_screenshot,
  };
}

/** อ่าน customer settings ทั้งหมด (allowed_fields + presets + extraction_rules) */
export async function listCustomerSettings(): Promise<CustomerSetting[]> {
  const sb = getClient();
  if (!sb) return [];
  try {
    const { data, error } = await sb
      .from("customer_settings")
      .select("customer_name, allowed_fields, presets, extraction_rules, request_screenshot, split_field, cases")
      .order("customer_name", { ascending: true });
    if (error) throw error;
    return (data ?? []).map((r) => ({
      customer_name: r.customer_name,
      allowed_fields: r.allowed_fields ?? [],
      presets: r.presets ?? {},
      extraction_rules: r.extraction_rules ?? "",
      request_screenshot: r.request_screenshot ?? false,
      split_field: r.split_field ?? "",
      cases: Array.isArray(r.cases) ? r.cases : [],
    })) as CustomerSetting[];
  } catch (err) {
    console.error("[supabase] listCustomerSettings error:", errMsg(err));
    return [];
  }
}

/** บันทึก (upsert) setting ของลูกค้า 1 ราย */
export async function upsertCustomerSetting(s: CustomerSetting): Promise<boolean> {
  const sb = getClient();
  if (!sb) return false;
  try {
    const row: Record<string, unknown> = {
      customer_name: s.customer_name.trim(),
      allowed_fields: s.allowed_fields,
      presets: s.presets ?? {},
      updated_at: new Date().toISOString(),
    };
    // อัปเดต extraction_rules เฉพาะเมื่อส่งมา (กันเขียนทับด้วยค่าว่างโดยไม่ตั้งใจ)
    if (s.extraction_rules !== undefined) row.extraction_rules = s.extraction_rules;
    if (s.request_screenshot !== undefined) row.request_screenshot = s.request_screenshot;
    if (s.split_field !== undefined) row.split_field = s.split_field;
    if (s.cases !== undefined) row.cases = s.cases;
    let { error } = await sb
      .from("customer_settings")
      .upsert(row, { onConflict: "customer_name" });
    if (error) {
      // คอลัมน์ split_field/cases ยังไม่มี (ยังไม่รัน sql/10) → ลองใหม่โดยตัดออก (กันบันทึกพัง)
      delete row.split_field; delete row.cases;
      ({ error } = await sb.from("customer_settings").upsert(row, { onConflict: "customer_name" }));
      if (error) throw error;
    }
    return true;
  } catch (err) {
    console.error("[supabase] upsertCustomerSetting error:", errMsg(err));
    return false;
  }
}

/** ลบ setting ของลูกค้า */
export async function deleteCustomerSetting(customerName: string): Promise<boolean> {
  const sb = getClient();
  if (!sb) return false;
  try {
    const { error } = await sb
      .from("customer_settings")
      .delete()
      .eq("customer_name", customerName);
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] deleteCustomerSetting error:", errMsg(err));
    return false;
  }
}

/**
 * ดึง extraction_rules ของลูกค้า (สำหรับ tool Get_Customer_Rules ใน Get Email)
 * จับคู่ customer_name แบบ contains สองทาง (เหมือน GAS lookupCustomerByKeyword)
 * คืน { customer_name, extraction_rules } หรือ null
 */
export async function getExtractionRulesByKeyword(
  keyword: string,
): Promise<CustomerSetting | null> {
  const sb = getClient();
  if (!sb || !keyword) return null;
  try {
    const all = await listCustomerSettings();
    const kw = keyword.trim().toUpperCase();
    for (const s of all) {
      const cn = String(s.customer_name || "").trim().toUpperCase();
      if (cn && (cn === kw || cn.includes(kw) || kw.includes(cn))) return s;
    }
    return null;
  } catch (err) {
    console.error("[supabase] getExtractionRulesByKeyword error:", errMsg(err));
    return null;
  }
}

// ============================================================
//  App settings — key/value JSON store (เช่น schedule config)
// ============================================================
export async function getAppSetting<T = unknown>(key: string): Promise<T | null> {
  const sb = getClient();
  if (!sb) return null;
  try {
    const { data, error } = await sb
      .from("app_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();
    if (error) throw error;
    return (data?.value ?? null) as T | null;
  } catch (err) {
    console.error("[supabase] getAppSetting error:", errMsg(err));
    return null;
  }
}

export async function setAppSetting(key: string, value: unknown): Promise<boolean> {
  const sb = getClient();
  if (!sb) return false;
  try {
    const { error } = await sb
      .from("app_settings")
      .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] setAppSetting error:", errMsg(err));
    return false;
  }
}

// ============================================================
//  Email rules — กรองอีเมล Get Email (sender + subject keyword)
// ============================================================
export interface EmailRule {
  sender: string;
  subject: string;
  note?: string;
}

export async function listEmailRules(): Promise<EmailRule[]> {
  const sb = getClient();
  if (!sb) return [];
  try {
    const { data, error } = await sb
      .from("email_rules")
      .select("sender, subject, note")
      .order("sender", { ascending: true });
    if (error) throw error;
    return (data ?? []) as EmailRule[];
  } catch (err) {
    console.error("[supabase] listEmailRules error:", errMsg(err));
    return [];
  }
}

export async function upsertEmailRule(r: EmailRule): Promise<boolean> {
  const sb = getClient();
  if (!sb) return false;
  try {
    const { error } = await sb.from("email_rules").upsert(
      { sender: r.sender.trim(), subject: r.subject ?? "", note: r.note ?? "" },
      { onConflict: "sender" },
    );
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] upsertEmailRule error:", errMsg(err));
    return false;
  }
}

export async function deleteEmailRule(sender: string): Promise<boolean> {
  const sb = getClient();
  if (!sb) return false;
  try {
    const { error } = await sb.from("email_rules").delete().eq("sender", sender);
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] deleteEmailRule error:", errMsg(err));
    return false;
  }
}

/** แนบ "รหัสสินค้า" ของแต่ละใบ (ดึงเฉพาะคอลัมน์เดียว ไม่ดึงรายการทั้งก้อน)
 *  ใน DCTK ช่องรหัสสินค้าเก็บที่คอลัมน์ description_eng ของ declaration_items */
async function attachProductCodes(rows: Record<string, unknown>[]): Promise<void> {
  const sb = getClient();
  if (!sb) return;
  const ids = rows.map((r) => String(r.id)).filter(Boolean);
  if (!ids.length) return;
  const { data: items } = await sb
    .from("declaration_items")
    .select("declaration_id, description_eng")
    .in("declaration_id", ids);
  const byDecl = new Map<string, string[]>();
  for (const it of items ?? []) {
    const k = String((it as { declaration_id?: unknown }).declaration_id ?? "");
    const v = String((it as { description_eng?: unknown }).description_eng ?? "").trim();
    if (!k || !v) continue;
    const arr = byDecl.get(k) ?? [];
    if (!arr.includes(v)) arr.push(v);
    byDecl.set(k, arr);
  }
  for (const r of rows) r.product_codes = byDecl.get(String(r.id)) ?? [];
}

/** อ่านใบขนล่าสุดจาก declarations (สำหรับแสดงในเว็บ) — ใส่ status เสมอ (derive ถ้าไม่มีคอลัมน์) */
export async function listDeclarations(limit = 100): Promise<Record<string, unknown>[]> {
  const sb = getClient();
  if (!sb) return [];
  try {
    const { data, error } = await sb
      .from("declarations")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    const rows = (data ?? []).map((r) => ({ ...r, status: deriveStatus(r) })) as Record<string, unknown>[];

    await attachProductCodes(rows);
    return rows;
  } catch (err) {
    console.error("[supabase] listDeclarations error:", errMsg(err));
    return [];
  }
}

/**
 * สถานะที่หน้าเว็บแสดง (effStatus ใน app.js) → เงื่อนไข PostgREST
 *   done  = status=done หรือ (มีไฟล์ใบขน และไม่ได้กำลังรัน/แก้)
 *   ready = ยังไม่รัน/ยกเลิก และยังไม่มีไฟล์ใบขน
 *   อื่น ๆ = status ตรงตัว (error/partial ต้องยังไม่มีไฟล์ใบขน)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyDeclStatusFilter(q: any, status: string): any {
  const BUSY = "(running,queued,edited)";
  if (status === "done") {
    return q.or(`status.eq.done,and(doc_status.is.true,or(status.is.null,status.not.in.${BUSY}))`);
  }
  if (status === "ready") {
    return q.or("status.is.null,status.in.(new,cancelled,ready)").not("doc_status", "is", true);
  }
  if (status === "error" || status === "partial") return q.eq("status", status).not("doc_status", "is", true);
  return q.eq("status", status);
}

export interface DeclarationPage {
  declarations: Record<string, unknown>[];
  total: number;                      // จำนวนตามตัวกรอง (ทั้งลูกค้า + สถานะ) — ใช้แบ่งหน้า
  page: number;
  size: number;
  counts: { total: number; ready: number; done: number; error: number }; // ตามตัวกรองลูกค้าเท่านั้น
  customers: string[];                // รายชื่อลูกค้าทั้งหมด (สำหรับ dropdown)
}

/** ใบขนแบบแบ่งหน้า — กรองลูกค้า/สถานะที่ฐานข้อมูล ไม่ต้องโหลดทั้งหมดมาที่เว็บ */
export async function listDeclarationsPage(opts: {
  page?: number; size?: number; customer?: string; status?: string;
}): Promise<DeclarationPage> {
  const size = Math.min(Math.max(Math.floor(opts.size || 20), 5), 200);
  const page = Math.max(Math.floor(opts.page || 1), 1);
  const customer = (opts.customer || "").trim();
  const status = (opts.status || "").trim();
  const empty: DeclarationPage = { declarations: [], total: 0, page, size, counts: { total: 0, ready: 0, done: 0, error: 0 }, customers: [] };
  const sb = getClient();
  if (!sb) return empty;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const base = (sel: string, head = false): any => {
      let q = sb.from("declarations").select(sel, head ? { count: "exact", head: true } : { count: "exact" });
      if (customer) q = q.eq("customer_name", customer);
      return q;
    };
    let main = base("*");
    if (status) main = applyDeclStatusFilter(main, status);
    const from = (page - 1) * size;
    const [pg, cAll, cReady, cDone, cErr, custs] = await Promise.all([
      main.order("created_at", { ascending: false }).range(from, from + size - 1),
      base("id", true),
      applyDeclStatusFilter(base("id", true), "ready"),
      applyDeclStatusFilter(base("id", true), "done"),
      applyDeclStatusFilter(base("id", true), "error"),
      sb.from("declarations").select("customer_name").not("customer_name", "is", null).limit(10000),
    ]);
    const customers = [...new Set(((custs.data ?? []) as { customer_name?: string }[])
      .map((r) => String(r.customer_name || "").trim()).filter(Boolean))].sort();
    const counts = { total: cAll.count ?? 0, ready: cReady.count ?? 0, done: cDone.count ?? 0, error: cErr.count ?? 0 };
    // ขอหน้าที่เกินจำนวนจริง (เช่น เพิ่งลบใบสุดท้ายของหน้า) → ไม่ใช่ error: คืนแถวว่าง + จำนวนจริง ให้หน้าเว็บถอยหน้าเอง
    if (pg.error && /range not satisfiable/i.test(String(pg.error.message))) {
      let cq = base("id", true);
      if (status) cq = applyDeclStatusFilter(cq, status);
      const c = await cq;
      return { declarations: [], total: c.count ?? 0, page, size, counts, customers };
    }
    if (pg.error) throw pg.error;
    const rows = ((pg.data ?? []) as Record<string, unknown>[]).map((r) => ({ ...r, status: deriveStatus(r) })) as Record<string, unknown>[];
    await attachProductCodes(rows);
    return {
      declarations: rows,
      total: pg.count ?? rows.length,
      page, size,
      counts,
      customers,
    };
  } catch (err) {
    console.error("[supabase] listDeclarationsPage error:", errMsg(err));
    return empty;
  }
}

/** อ่านใบขน 1 ใบ (พร้อม items) */
export async function getDeclaration(id: string): Promise<Record<string, unknown> | null> {
  const sb = getClient();
  if (!sb || !id) return null;
  try {
    const { data, error } = await sb.from("declarations").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!data) return null;
    const { data: items } = await sb
      .from("declaration_items")
      .select("*")
      .eq("declaration_id", id)
      .order("line_no", { ascending: true });
    return { ...data, status: deriveStatus(data), _items: items ?? [] };
  } catch (err) {
    console.error("[supabase] getDeclaration error:", errMsg(err));
    return null;
  }
}

/** สร้าง declaration ใหม่ (manual create หรือ upload) — คืน id */
/**
 * เติมจำนวนหีบห่อที่ขาดคืนให้แถวของแถม/ตัวอย่าง เพื่อให้ผลรวมรายการเท่ากับยอดหัวใบ
 *
 * ทำเฉพาะเมื่อมั่นใจว่าเป็นอาการ "อ่านคอลัมน์เลื่อน" เท่านั้น:
 *   - หัวใบมียอด และผลรวมรายการน้อยกว่าหัวใบ
 *   - ส่วนต่างเล็กมาก (ไม่เกิน 10 กล่อง และไม่เกิน 1% ของยอดทั้งใบ)
 *   - มีแถวของแถม (FOC) ที่จำนวนกล่องเป็น 0 ให้เติม
 * นอกเหนือจากนี้ไม่แตะ — ปล่อยให้ขึ้นเตือนในหน้าตรวจข้อมูลให้ผู้ใช้ตัดสินใจเอง
 */
function reconcilePackageCount(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  fromItems = false,
  alloc = "",
): void {
  const items = record._items ?? [];
  if (!items.length) return;
  const n = (v: unknown) => {
    const x = Number(String(v ?? "").replace(/,/g, ""));
    return Number.isFinite(x) ? x : 0;
  };
  const sum0 = items.reduce((a, it) => a + n(it.container_or_volume_qty), 0);
  const headQty = n(record.container_or_volume_qty);
  // ใบขนรวมหลายใบกำกับ → หีบห่อแยกตามใบกำกับ: ยอดของใบกำกับนั้นอยู่ที่รายการแรกของใบ รายการอื่น 0
  //   (ใบจริง ZECK DCTK000036752: 2611139 = 2 · 2611140 = 1 · PI2611003 = 1 รวมหัวใบ 4)
  //   รายการแรกของใบอาจเป็นของแถมก็ได้ (PI2611003 มีแต่ของแถม) — ใบจริงก็ใส่ 1 ไว้ที่รายการนั้น
  const invList = invoiceList(record);
  if (invList.length >= 2) {
    let total = 0;
    for (const inv of invList) {
      const group = items.filter((it) => itemInvoiceNo(it, invList) === inv.no);
      if (!group.length) continue;
      const qty = n(inv.packages) || group.reduce((a, it) => a + n(it.container_or_volume_qty), 0);
      group.forEach((it, i) => { it.container_or_volume_qty = i === 0 ? qty : 0; });
      total += qty;
    }
    if (total > 0) {
      if (headQty > 0 && headQty !== total) console.log(`[กระทบยอด] จำนวนหีบห่อ: หัวใบ ${headQty} ≠ ผลรวมรายใบกำกับ ${total} → ใช้ ${total}`);
      record.container_or_volume_qty = total;
      console.log(`[กระทบยอด] จำนวนหีบห่อแยกตามใบกำกับ: ${invList.map((i) => `${i.no}=${n(i.packages)}`).join(" · ")}`);
      return;
    }
  }
  // ลูกค้าตั้งไว้ว่า "ยอดหีบห่อทั้งหมดอยู่ที่รายการแรก รายการอื่น 0" (preset __package_alloc=first)
  //   ZECK: สินค้าหลายรายการบรรจุรวมกัน (ลวดสลิงกับม้วนเหล็กอยู่ในลังเดียวกัน) เจ้าหน้าที่ใส่ยอดรวมไว้รายการแรก
  //   ยอดรวม = หัวใบ (ตามเอกสาร) ถ้าหัวใบว่างใช้ผลรวมรายการ
  if (alloc.trim().toLowerCase() === "first") {
    const total = headQty > 0 ? headQty : sum0;
    if (total > 0) {
      items.forEach((it, i) => { it.container_or_volume_qty = i === 0 ? total : 0; });
      record.container_or_volume_qty = total;
      console.log(`[กระทบยอด] จำนวนหีบห่อ: ใส่ยอดรวม ${total} ไว้รายการแรก รายการอื่น 0 (ตั้งค่าลูกค้า __package_alloc=first)`);
      return;
    }
  }
  // ทุกรายการเป็น 0 แต่หัวใบมียอด (เอกสารบอกจำนวนหีบห่อรวมอย่างเดียว ไม่แยกรายการ)
  //   → ใส่ยอดรวมไว้รายการแรก ไม่งั้นผลรวมรายรายการ (0) ไม่ตรงหัวใบ แล้วกรมฯ ไม่รับ
  //   (เจอจริง ZECK 2611135: หัวใบ 8 DR · ทั้ง 4 รายการเป็น 0)
  if (sum0 === 0 && headQty > 0) {
    items[0].container_or_volume_qty = headQty;
    console.log(`[กระทบยอด] จำนวนหีบห่อ: ทุกรายการเป็น 0 แต่หัวใบ ${headQty} → ใส่ไว้รายการแรก`);
    return;
  }
  if (items.length < 2) return;
  // หัวใบไม่มีจำนวนหีบห่อ แต่รายการมี → ใช้ผลรวมรายการ
  //   (เอกสารบางราย เช่น สยามฮิตาชิ ไม่มีแถวสรุปจำนวนลัง ต้องรวมเอง
  //    ไม่งั้นช่องบังคับของ DCTK ว่างแล้วบันทึกหน้า 1 ไม่ผ่าน)
  if (n(record.container_or_volume_qty) <= 0 && sum0 > 0) {
    record.container_or_volume_qty = sum0;
    console.log(`[กระทบยอด] จำนวนหีบห่อหัวใบว่าง → ใช้ผลรวมรายการ ${sum0}`);
  }
  // ลูกค้าที่เอกสารเขียนจำนวนกล่องไม่เป็นมาตรฐาน (สยามฮิตาชิ: บางชุดเป็นตัวเลข
  //   บางชุดปนตัวอักษรอย่าง "TE1") — ตกลงกับ user ว่าให้เชื่อเลขรายรายการ
  //   แล้วให้ยอดหัวใบเดินตามผลรวม จะได้สอดคล้องกันเองและบันทึกผ่านเสมอ
  if (fromItems && sum0 > 0 && Math.abs(n(record.container_or_volume_qty) - sum0) > 0.001) {
    console.log(`[กระทบยอด] จำนวนหีบห่อ: หัวใบ ${n(record.container_or_volume_qty)} → ใช้ผลรวมรายการ ${sum0}`);
    record.container_or_volume_qty = sum0;
    return;
  }
  const head = n(record.container_or_volume_qty);
  if (head <= 0) return;
  const sum = sum0;
  const gap = head - sum;
  if (gap <= 0 || gap > 10 || gap > head * 0.01) return;

  const target = items.find((it) => it.is_foc === true && n(it.container_or_volume_qty) === 0);
  if (!target) return;
  target.container_or_volume_qty = gap;
  console.log(`[กระทบยอด] จำนวนหีบห่อ: หัวใบ ${head} · รวมรายการ ${sum} — เติม ${gap} กล่องให้รายการของแถม "${String(target.description_eng_field ?? target.description_eng ?? "").slice(0, 40)}"`);
}

/**
 * เลือกแถวใน Master ที่ "เป็นสินค้าตัวเดียวกัน" กับรายการจากเอกสาร
 *
 * ใช้คำที่ใช้ร่วมกันเป็นเกณฑ์ เพราะชื่อในเอกสารกับในคลัง DCTK เขียนไม่เหมือนกัน
 * และแถวตัวอย่าง (SAMPLE) ของบางผู้รับมีรหัสสินค้าแยกต่างหาก
 * ถ้าไม่มีแถวไหนใกล้พอ ใช้แถวแรกเป็นต้นแบบ (เป็นสินค้าหลักของผู้รับรายนั้น)
 */
/** แถวใน Master ที่เป็นสินค้าตัวเดียวกันจริงไหม (false = ใช้แถวแรกแทนเพราะหาไม่เจอ) */
function masterItemMatches(aiItem: Record<string, unknown>, tplItems: Record<string, unknown>[], picked: Record<string, unknown>): boolean {
  if (tplItems.length <= 1) return true;                 // Master สินค้าเดียว = ใช้กับทุกรายการ
  const words = (v: unknown) =>
    new Set(String(v ?? "").toUpperCase().replace(/[^A-Z0-9ก-๙ ]/g, " ").split(/\s+/).filter((w) => w.length >= 2));
  const need = new Set<string>();
  for (const k of ["description_eng_field", "description_eng", "product_description_eng"]) for (const w of words(aiItem[k])) need.add(w);
  const have = new Set<string>();
  for (const k of ["product_description_eng", "product_code"]) for (const w of words(picked[k])) have.add(w);
  if (!need.size || !have.size) return false;
  let hit = 0;
  for (const w of have) if (need.has(w)) hit++;
  return hit / Math.min(have.size, need.size) >= 0.5;
}

function pickMasterItem(
  aiItem: Record<string, unknown>,
  tplItems: Record<string, unknown>[],
): Record<string, unknown> {
  if (!tplItems.length) return {};
  if (tplItems.length === 1) return tplItems[0];
  const words = (v: unknown) =>
    new Set(String(v ?? "").toUpperCase().replace(/[^A-Z0-9ก-๙ ]/g, " ").split(/\s+/).filter((w) => w.length >= 2));
  const need = new Set<string>();
  for (const k of ["description_eng_field", "description_eng", "product_description_eng"]) {
    for (const w of words(aiItem[k])) need.add(w);
  }
  if (!need.size) return tplItems[0];
  let best = tplItems[0], bestScore = 0;
  for (const t of tplItems) {
    const have = new Set<string>();
    for (const k of ["product_description_eng", "product_code"]) for (const w of words(t[k])) have.add(w);
    if (!have.size) continue;
    let hit = 0;
    for (const w of have) if (need.has(w)) hit++;
    const score = hit / Math.min(have.size, need.size);
    if (score > bestScore) { bestScore = score; best = t; }
  }
  return bestScore >= 0.5 ? best : tplItems[0];
}

/**
 * จัดข้อความ/รหัสระดับรายการให้ตรงกับที่กรมฯ ต้องการ — คำนวณเอง ไม่พึ่ง Master
 *
 * 1) รายการของแถม (nature_trans): 21 ถ้าเป็นของแถม · 11 ถ้าไม่ใช่
 *    เดิมเอามาจาก Master ตามลำดับแถว ซึ่งผิดทันทีที่เอกสารใหม่มีจำนวนรายการไม่เท่าเดิม
 * 2) คำอธิบายสินค้าภาษาอังกฤษ: ใบขนจริงเขียน "รหัสสินค้า" ขึ้นบรรทัดแรก
 *    แล้วต่อด้วยถ้อยคำจากใบกำกับ (ดูใบที่ยื่นจริง CTN2649)
 *    ถ้าขาดบรรทัดแรกไป ใบขนจะไม่ตรงกับที่เจ้าหน้าที่ทำมือ
 */
/**
 * รหัสสถิติสินค้าของพิกัดที่ "ไม่ใช่ 000"
 *   ถอดจากใบขนที่เจ้าหน้าที่ยื่นกรมฯ จริง — เติมเพิ่มได้เมื่อเจอพิกัดใหม่
 *   (ที่เห็นมาทั้งหมดเป็น 000 ยกเว้นรายการนี้)
 */
const TARIFF_STAT: { [tariff8: string]: string } = {
  "90328939": "090",   // เซ็นเซอร์ป้องกันประตูลิฟท์ — ใบจริง DCTK000035696 / 035738 ลง 090
  // ZECK: ใบจริงทุกใบที่ใช้พิกัดนี้โดยไม่ได้มาจากคลังสินค้าของรายการนั้น ลง 090
  //   (STEEL REEL / CROSS PLATES / FIXED JOINT ใน DCTK000036713 · DRUM STAND SPARE PARTS ใน 036752)
  //   ⚠ 001 ของ STEEL DRUM 84 มาจากคลังสินค้าเอง — ไม่ใช้ตารางนี้ เพราะพิกัดไม่ได้ถูกเปลี่ยน
  "73269099": "090",
  "84254920": "090",
};

/** รายชื่อใบกำกับของใบขนที่รวมหลายใบ (extra_fields.__invoices) — ใบกำกับเดียว = [] */
export function invoiceList(record: Record<string, unknown>): { no: string; date: string; packages: string }[] {
  const raw = ((record.extra_fields ?? {}) as Record<string, unknown>).__invoices;
  return Array.isArray(raw) ? raw.filter((x) => x && String((x as { no?: unknown }).no ?? "").trim()) as { no: string; date: string; packages: string }[] : [];
}

/** ใบกำกับที่รายการนี้สังกัด — ไม่ระบุ/ไม่ตรงรายชื่อ = ใบแรก (RPA จัดกลุ่มแบบเดียวกัน) */
function itemInvoiceNo(it: Record<string, unknown>, list: { no: string }[]): string {
  const v = String(((it.extra_fields ?? {}) as Record<string, unknown>).__invoice_no ?? "").trim().toUpperCase();
  return list.find((i) => i.no.toUpperCase() === v)?.no ?? list[0]?.no ?? "";
}

/**
 * ปริมาณรวมหัวใบ = ผลรวมปริมาณของทุกรายการ (หน่วยเดียวกับในใบขน)
 *
 * ช่องนี้เคยผูกไว้กับคอลัมน์น้ำหนักเป็นตัน ซึ่งถูกเฉพาะลูกค้าที่หน่วยเป็น TNE
 * ใบที่หน่วยเป็นกระสอบ/กล่องจะโชว์เลขผิดคนละเรื่อง (DE HEUS: ใบจริง 5,000 BG แต่เราโชว์ 250)
 * DCTK คำนวณช่องนี้เองจากรายการสินค้าอยู่แล้ว — เราคำนวณให้ตรงกันไว้เพื่อให้หน้าเว็บตรงกับใบจริง
 */
function reconcileTotalQuantity(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
): void {
  const items = record._items ?? [];
  if (!items.length) return;
  let sum = 0;
  for (const it of items) {
    const ex = (it.extra_fields ?? {}) as Record<string, unknown>;
    const n = Number(String(ex.quantity ?? "").replace(/,/g, ""));
    if (!Number.isFinite(n) || n <= 0) return;      // รายการไหนไม่มีปริมาณ = ไม่เดารวม
    sum += n;
  }
  const extra = (record.extra_fields ?? {}) as Record<string, unknown>;
  extra.total_quantity = String(Number(sum.toFixed(3)));
  record.extra_fields = extra;
}

/**
 * แปลงถ้อยคำในเอกสาร → รหัสสินค้าในคลัง DCTK ด้วยตาราง (preset __product_map) แทนการให้ AI เดา
 *   รูปแบบ: บรรทัดละกฎ "คำในเอกสาร (regex ไม่สนตัวพิมพ์) => รหัสสินค้า [| หน่วยปริมาณในใบขน]" กฎแรกที่ตรงชนะ
 *   หน่วย (ถ้าใส่) = หน่วยหลังพิกัดที่ใบจริงใช้ (เช่น STEEL DRUM 84 | RL) — AI เดาเป็น SET บ้าง C62 บ้าง
 *   ทำก่อนผสม Master เพื่อให้จับคู่แถวใน Master ด้วยรหัสที่ถูก
 *   (เจอจริง ZECK 7 พ.ย.: เอกสารเดียวกัน AI ตอบ "Steel Drum 90"" เป็น DRUM STAND / STEEL DRUM / STEEL DRUM 84", US PAINTED
 *    สลับกันไปแต่ละรอบ ทั้งที่ใบที่ยื่นจริงใช้ STEEL DRUM 84 ทุกใบ)
 */
function applyProductMap(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  preset: string,
): void {
  const rules: { re: RegExp; code: string; unit?: string }[] = [];
  for (const line of preset.split(/\n|;/)) {
    const m = line.match(/^\s*(.+?)\s*=>\s*(.+?)\s*$/);
    if (!m) continue;
    const [code, unit] = m[2].split("|").map((x) => x.trim());
    try { rules.push({ re: new RegExp(m[1], "im"), code, unit: unit || undefined }); } catch { console.warn(`[สินค้า] กฎ __product_map ใช้ไม่ได้: ${line}`); }
  }
  if (!rules.length) return;
  (record._items ?? []).forEach((it, i) => {
    // ถ้อยคำจากเอกสาร (AI ใส่ไว้ใน description_eng_field) — ไม่มีก็ใช้รหัสที่ AI ตอบ
    const text = String(it.description_eng_field ?? "").trim() || String(it.description_eng ?? "");
    const hit = rules.find((r) => r.re.test(text));
    if (!hit) return;
    const before = String(it.description_eng ?? "");
    if (before !== hit.code) {
      it.description_eng = hit.code;
      console.log(`[สินค้า] รายการ ${i + 1}: "${text.slice(0, 40)}" → รหัสสินค้า ${hit.code} (เดิม AI ตอบ "${before}")`);
    }
    if (hit.unit && String(it.customs_unit_code ?? "") !== hit.unit) {
      console.log(`[สินค้า] รายการ ${i + 1}: หน่วยปริมาณในใบขน ${String(it.customs_unit_code ?? "-")} → ${hit.unit}`);
      it.customs_unit_code = hit.unit;
    }
  });
}

/**
 * ยอดเงินหัวใบ = ผลรวมรายการ (preset __sum_items_to_header) — ราคา + ค่าขนส่งโรงงาน
 *   ลูกค้าที่หัวใบคือผลรวมของทุกแถวเสมอ (ZECK: EXW ทุกแถวรวมของแถม) ให้โค้ดบวกเอง ไม่ให้ AI บวก
 *   (live 13 ธ.ค. ชุด 3 ใบกำกับ: AI บวกได้ 114,611 ทั้งที่ 105,000 + 8,805 + 1,306 = 115,111)
 */
function sumItemsToHeader(record: Record<string, unknown> & { _items?: Record<string, unknown>[] }): void {
  const items = record._items ?? [];
  if (!items.length) return;
  const n = (v: unknown) => { const x = Number(String(v ?? "").replace(/,/g, "")); return Number.isFinite(x) ? x : 0; };
  const amt = Number(items.reduce((a, it) => a + n(it.amount), 0).toFixed(2));
  const fwd = Number(items.reduce((a, it) => a + n(((it.extra_fields ?? {}) as Record<string, unknown>).forward_foreign), 0).toFixed(2));
  if (amt > 0 && Math.abs(amt - n(record.total_goods_amount)) >= 0.005) {
    console.log(`[กระทบยอด] ราคาหัวใบ ${n(record.total_goods_amount)} → ${amt} (ผลรวมรายการ · __sum_items_to_header)`);
    record.total_goods_amount = amt;
  }
  const extra = (record.extra_fields ?? {}) as Record<string, unknown>;
  if (fwd > 0 && Math.abs(fwd - n(extra.forward_foreign)) >= 0.005) {
    console.log(`[กระทบยอด] ค่าขนส่งโรงงานหัวใบ ${n(extra.forward_foreign)} → ${fwd} (ผลรวมรายการ)`);
    extra.forward_foreign = String(fwd);
    record.extra_fields = extra;
  }
}

/**
 * เลือกพิกัดศุลกากรด้วยกฎตายตัว แทนการให้ AI ตัดสินเอง (preset __tariff_pick = "sheet6")
 *   ZECK: เทียบ HS ในชีต (AI ตอบมาเป็น sheet_hs_code) กับพิกัดในคลังของรหัสสินค้าที่เลือก
 *     6 หลักแรกตรง → พิกัดในคลัง (ชีตมักเป็นเลขย่อที่กรมฯ ไม่มี เช่น 84254900 → 84254920)
 *     6 หลักแรกไม่ตรง → HS ในชีต (FIXED JOINT FOR ROPE คลัง 73121099 · ใบจริง 036713 ใช้ 73269099)
 *     ไม่ได้เลือกจากคลัง → HS ในชีต (PULLER 84253900 ใน 036752)
 *   AI ทำกฎนี้พลาดแม้เขียนไว้ในบรีฟพร้อมตัวอย่าง (live 13 ธ.ค.: FIXED JOINT ได้ 73121099)
 *   พิกัดในคลังอ่านจากหัวข้อ [คลังสินค้า ...] ในบรีฟเอง ("ชื่อ=พิกัด 8 หลัก") — แก้คลังที่เดียว
 *   ข้อยกเว้นรายสินค้า preset __tariff_map: บรรทัดละ "regex => พิกัด 8 หลัก" (DRUM STAND / อะไหล่ → 84254920)
 */
async function applyTariffPick(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  customer: string,
): Promise<void> {
  const mode = (await customerPreset(customer, "__tariff_pick")).trim().toLowerCase();
  const mapSpec = await customerPreset(customer, "__tariff_map");
  if (mode !== "sheet6" && !mapSpec.trim()) return;
  const catalog = new Map<string, string>();
  if (mode === "sheet6") {
    const brief = String((await getExtractionRulesByKeyword(customer).catch(() => null))?.extraction_rules ?? "");
    const at = brief.lastIndexOf("[คลังสินค้า");          // หัวข้อคลังอยู่ท้ายบรีฟ (คำนี้โผล่ในกฎข้างบนด้วย)
    if (at >= 0) {
      for (const m of brief.slice(at).matchAll(/([A-Z0-9][^=·\n\[\]]*?)\s*=\s*(\d{8})\b/g)) catalog.set(m[1].trim().toUpperCase(), m[2]);
    }
  }
  const rules: { re: RegExp; t: string }[] = [];
  for (const line of mapSpec.split(/\n|;/)) {
    const m = line.match(/^\s*(.+?)\s*=>\s*(\d{8})\s*$/);
    if (!m) continue;
    try { rules.push({ re: new RegExp(m[1], "im"), t: m[2] }); } catch { console.warn(`[พิกัด] กฎ __tariff_map ใช้ไม่ได้: ${line}`); }
  }
  (record._items ?? []).forEach((it, i) => {
    const ex = (it.extra_fields ?? {}) as Record<string, unknown>;
    const before = String(it.tariff_code ?? ex.tariff_code ?? "").replace(/\D/g, "").slice(-8);
    let t = before;
    let why = "";
    if (mode === "sheet6") {
      let code = String(it.description_eng ?? "").trim().toUpperCase();
      // ชื่อในคลังบางตัวยาวกว่ารหัสที่ใช้ค้น (STEEL DRUM 84 → 'STEEL DRUM 84", US PAINTED') → ยอมรับถ้าเป็นคำนำหน้า
      const catKey = code ? (catalog.has(code) ? code : [...catalog.keys()].find((k) => k.startsWith(code))) : undefined;
      // AI ตอบรหัสที่ไม่มีในคลังเลย (live 13 ธ.ค.: "PULLER") → DCTK ค้นไม่เจอแล้วหยุดที่หน้า 3 แน่นอน
      //   ใบจริงของสินค้าที่ไม่มีในคลังเว้นรหัสว่าง → ทำแบบเดียวกัน แล้วใช้พิกัดตามชีต
      if (code && catalog.size && !catKey) {
        console.log(`[สินค้า] รายการ ${i + 1}: รหัส "${code}" ไม่มีในคลังสินค้า DCTK ของลูกค้า → เว้นว่าง (กรอกพิกัดเอง)`);
        it.description_eng = "";
        code = "";
      }
      const cat = catKey ? catalog.get(catKey) : undefined;
      // AI ไม่ได้ตอบ sheet_hs_code มา (คำตอบรุ่นเก่า/บางรอบลืม) → ใช้พิกัดที่ AI อ่านมาเองแทนเลขในชีต
      const doc = String(ex.__doc_hs ?? "").replace(/\D/g, "").slice(0, 8) || (before.length === 8 && !/^0+$/.test(before) ? before : "");
      if (cat) {
        if (doc.length === 8 && doc.slice(0, 6) !== cat.slice(0, 6)) { t = doc; why = `คลัง ${cat} ≠ ชีต 6 หลัก → ใช้ชีต`; }
        else { t = cat; why = doc ? "ชีตตรงคลัง 6 หลัก → ใช้คลัง" : "ชีตไม่มี HS → ใช้คลัง"; }
      } else if (!code && doc.length === 8) { t = doc; why = "ไม่ได้เลือกจากคลัง → ใช้ชีต"; }
    }
    const text = `${String(it.description_eng_field ?? "")}\n${String(it.description_eng ?? "")}`;
    const hit = rules.find((r) => r.re.test(text));
    if (hit) { t = hit.t; why = "ข้อยกเว้นรายสินค้า (__tariff_map)"; }
    if (t && t !== before) {
      it.tariff_code = t.padStart(12, "0");
      if ("tariff_code" in ex) ex.tariff_code = it.tariff_code;
      console.log(`[พิกัด] รายการ ${i + 1}: ${before || "-"} → ${t} (${why})`);
    }
  });
}

function normalizeItemText(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  productCodeFrom = "",
  skipCatalog = false,
  plainText = false,
  /** preset __eng_desc_prefix=off — ไม่เติมชื่อในคลังสินค้านำหน้าคำอธิบายอังกฤษ (ZECK: ใบจริงเขียนแค่ "BICYCLE FOR SINGLE CONDUCTOR") */
  noEngPrefix = false,
): void {
  for (const it of record._items ?? []) {
    const extra = (it.extra_fields ?? {}) as Record<string, unknown>;
    extra.nature_trans = it.is_foc === true ? "21" : "11";

    // ช่อง "ปริมาณในใบกำกับ / ปริมาณในใบขน" — ตัวเลขต้องเป็นไปตาม "หน่วย" ของช่องนั้นเสมอ
    //   TNE → จำนวนตัน · KGM/LTR → จำนวนกิโลกรัม · หน่วยหีบห่อ/ชิ้น (CT/BX/C62/MTK) → จำนวนหีบห่อ
    //   ลูกค้า Q-Cine แจ้งมาจากใบจริง: หน่วย CT แล้วต้องใส่เท่ากับจำนวนหีบห่อ (2,000 CT ไม่ใช่ 14.184)
    //   เดิมช่องนี้ผูกไว้กับคอลัมน์น้ำหนักเป็นตัน จึงโชว์ 14.184 ในหน้าเว็บทั้งที่หน่วยเป็น CT
    const num = (v: unknown) => {
      const x = Number(String(v ?? "").replace(/,/g, ""));
      return Number.isFinite(x) ? x : 0;
    };
    // ปริมาณที่ "เอกสารเขียนมาเอง" ต่อแถว (เช่น 10 ชิ้น C62 ของสยามฮิตาชิ · 90.246 ตร.ม. MTK ของไทยซิง)
    //   ⚠ ค่านี้ต้องมาก่อนเสมอ ห้ามเอาจำนวนหีบห่อไปทับ — กล่องเดียวอาจมีสินค้า 10 ชิ้น
    const docQty = num(extra.quantity ?? it.quantity ?? extra.inv_quantity ?? it.inv_quantity);
    const packQty = num(it.container_or_volume_qty);
    const packUnit = String(it.container_unit_code ?? "").trim().toUpperCase();
    const qtyForUnit = (u: unknown): string => {
      const unit = String(u ?? "").trim().toUpperCase();
      if (!unit) return "";
      if (["TNE", "TON", "TO", "MT"].includes(unit)) {
        const t = num(it.net_weight_ton) || num(it.net_weight_kg) / 1000;
        return t > 0 ? String(t) : "";
      }
      if (["KGM", "KG", "LTR", "L"].includes(unit)) {
        const kg = num(it.net_weight_kg);
        return kg > 0 ? String(kg) : "";
      }
      // หน่วยนับชิ้น/หีบห่อ/พื้นที่ — ใช้เลขในเอกสารก่อน ถ้าไม่มีค่อยใช้จำนวนหีบห่อ
      //   และใช้จำนวนหีบห่อได้เฉพาะเมื่อ "หน่วยตรงกับหน่วยหีบห่อ" เท่านั้น (ไม่งั้นคนละของกัน)
      if (docQty > 0 && unit !== packUnit) return String(docQty);
      if (packQty > 0 && (unit === packUnit || !packUnit)) return String(packQty);
      return docQty > 0 ? String(docQty) : "";
    };
    const invQty = qtyForUnit(it.net_weight_unit_code);          // ช่องบน (หน่วยเดียวกับน้ำหนักสุทธิ)
    const dclQty = qtyForUnit(it.customs_unit_code ?? it.net_weight_unit_code); // ช่องล่าง (หน่วยในใบขน)
    if (invQty) extra.inv_quantity = invQty; else delete extra.inv_quantity;
    if (dclQty) extra.quantity = dclQty; else delete extra.quantity;
    delete it.quantity;                                          // ไม่มีคอลัมน์นี้ในตาราง
    delete it.inv_quantity;

    // ลูกค้าบางรายลงทะเบียนสินค้าใน DCTK ด้วย "รหัสผู้ผลิต (MFG)" ของตัวเอง
    //   เช่น สยามฮิตาชิ: "XP0659-JP แผงวงจรไฟฟ้า PCB …" · "ST05371-PH ประตูนอก …"
    //   ช่องค้น combo จึงต้องใช้รหัสนั้น ไม่ใช่ชื่อสินค้า ไม่งั้นค้นไม่เจอทุกรายการ
    // รหัสสถิติสินค้า — ปกติ DCTK เติมให้เองจากคลังสินค้า
    //   แต่ถ้าไม่ได้เลือกจากคลัง (ช่องรหัสสินค้าว่าง) จะไม่มีใครเติม แล้วแถวนั้นจะไม่ถูกบันทึก
    //   เงียบ ๆ (DCTK บันทึกแถวอื่นได้แต่ทิ้งแถวนี้ → ผลรวมไม่ตรงหัวใบ)
    //   เท่าที่เห็นจากใบที่ยื่นจริง ค่าปกติคือ "000" มีเฉพาะบางพิกัดที่ต่างออกไป
    //   ถ้าเดาผิด DCTK จะตีกลับให้เห็นทันที ไม่ใช่ความผิดพลาดแบบเงียบ
    // ค่าจาก AI อาจยังอยู่ระดับบนของ item (ย้ายลง extra_fields ตอนบันทึก) — อ่านทั้งสองที่
    const tariff8 = String(extra.tariff_code ?? it.tariff_code ?? "").replace(/\D/g, "").slice(-8);
    if (skipCatalog) it.description_eng = "";             // ไม่ต้องไปค้นในคลังสินค้าของ DCTK
    // รายการที่ไม่ได้เลือกจากคลัง (ตั้งใจเว้นว่าง เช่น ZECK สินค้าที่ไม่มีในคลัง PULLER) ก็ไม่มีใครเติมรหัสสถิติเหมือนกัน
    if ((skipCatalog || !String(it.description_eng ?? "").trim()) && tariff8 && !String(extra.statistical_code ?? "").trim()) {
      extra.statistical_code = TARIFF_STAT[tariff8] ?? "000";
    }
    // เลือกจากคลังแล้วแต่พิกัดของรายการนี้ต่างจากพิกัดในคลัง (ZECK FIXED JOINT FOR ROPE: คลัง 73121099 · ใบจริง 73269099)
    //   DCTK เติมรหัสสถิติของพิกัดในคลังไว้ (000) พอเราเปลี่ยนพิกัด รหัสเดิมใช้ไม่ได้ → "ค้นหาข้อมูลไม่พบ (รหัสสถิติสินค้า)"
    //   RPA รู้ตอนกรอกว่าพิกัดถูกเปลี่ยนจริงไหม → ฝากค่าที่จะใช้ไว้ ใช้เฉพาะตอนเปลี่ยนพิกัดและไม่มีรหัสสถิติระบุมา
    if (tariff8) extra.__stat_default = TARIFF_STAT[tariff8] ?? "000"; else delete extra.__stat_default;

    if (!skipCatalog && productCodeFrom === "customs_product_code") {
      // ⚠ ค่าจาก AI ยังอยู่ระดับบนของ item ตอนนี้ — ย้ายลง extra_fields ทีหลังตอนบันทึก
      //   ถ้าอ่านจาก extra อย่างเดียวจะได้ค่าว่างเสมอ
      const mfg = String(extra.customs_product_code ?? it.customs_product_code ?? "").trim();
      if (mfg && mfg.toUpperCase() !== "XX") it.description_eng = mfg;
    }

    // สกุลเงินของรายการต้องเป็นสกุลเดียวกับทั้งใบเสมอ
    //   ถ้าไม่ตรง DCTK คำนวณยอดบาทคนละอัตราแล้วตีกลับตอนบันทึกหน้า 3:
    //   "ราคาสินค้าบาท: ผลรวมส่วนรายละเอียดไม่เท่ากับส่วนควบคุม"
    //   (เจอจริงกับไทยซิง: หัวใบเป็น USD แต่รายการติด CNY มาจาก Master → บันทึกไม่ผ่านทุกครั้ง)
    const cur = String(record.currency ?? "").trim().toUpperCase();
    if (cur) {
      // ราคาสินค้า/ราคาต่อหน่วย: ตั้งเสมอ แม้เอกสารไม่ได้เขียนสกุลซ้ำในแต่ละแถว
      //   (ปล่อยว่างแล้ว DCTK จะใช้ค่าปริยายของมันเอง แล้วยอดบาทไม่ตรงอีกแบบ)
      extra.amount_currency = cur;
      extra.unit_price = cur;
      // ค่าใช้จ่ายอื่น: เติมเฉพาะช่องที่ใบนี้มีค่าอยู่แล้ว ไม่ไปเปิดช่องที่ไม่ได้ใช้
      for (const k of ["freight", "insurance_currency", "pack", "inland", "landing", "extra1", "extra2"]) {
        if (String(extra[k] ?? "").trim()) extra[k] = cur;
      }
    }

    it.extra_fields = extra;

    //   ⚠ ลูกค้าบางรายไม่ต้องการให้เติมอะไรนำหน้า (preset __item_text_mode = "plain")
    //      Q-Cine: ใบขนจริงเขียน "5410 OATMEAL WITH COCONUT MILK AND CHIA SEEDS (FROZEN FULLY COOKED)"
    //      บรรทัดเดียว ไม่มีชื่อจากคลังสินค้าซ้ำข้างหน้า และคำอธิบายไทยไม่มีรหัสนำหน้า
    const code = String(it.description_eng ?? "").trim();
    const desc = String(it.description_eng_field ?? "").trim();
    if (!plainText && !noEngPrefix && code && desc && !desc.toUpperCase().startsWith(code.toUpperCase())) {
      it.description_eng_field = `${code}\n${desc}`;
    }

    // 3) คำอธิบายภาษาไทย: ลูกค้าบางรายต้องขึ้นต้นด้วยรหัสสินค้าของตัวเอง (Part No) ของรายการนั้น
    //    แล้วตามด้วยชื่อสินค้าภาษาไทย — Part No เปลี่ยนทุกรายการ จะเก็บไว้ใน Master ไม่ได้
    //    (ลูกค้าแผงวงจรพิมพ์: "PCB-20260407-016" ขึ้นบรรทัดแรก แล้วต่อด้วย "แผงวงจรพิมพ์")
    // Part No อาจอยู่ได้ 2 ที่: ระดับบนของ item (ตอน AI เพิ่งสกัดมา) หรือใน extra_fields (หลังบันทึกแล้ว)
    const partNo = String(
      it.customs_product_code
      ?? ((it.extra_fields ?? {}) as Record<string, unknown>).customs_product_code
      ?? "",
    ).trim();
    const thai = String(it.product_description_thai ?? "").trim();
    if (plainText) {
      // ตัดรหัสที่ติดมานำหน้าออก เหลือเฉพาะชื่อสินค้าภาษาไทย
      if (thai.includes("\n")) it.product_description_thai = thai.split("\n").slice(1).join("\n").trim() || thai;
      delete extra.customs_product_code;        // ลูกค้าแจ้งว่าช่อง Part No ไม่ต้องใส่
      delete it.customs_product_code;
    } else if (partNo && thai) {
      // ตัดบรรทัด Part No เดิมที่ติดมากับ Master ออกก่อน (เป็นของชิปเมนต์เก่า)
      //   + บรรทัด "PART NO. <partNo>" ที่ AI เขียนมาเอง (ZECK ลวดสลิง: ได้ "SWR-12-16⏎PART NO. SWR-12-16⏎…" ซ้ำ)
      const pn = partNo.toUpperCase();
      const isPartLine = (l: string) => {
        const t = l.trim();
        if (/^[A-Z]{2,}-\d/i.test(t)) return true;
        const m = t.match(/^PART\s*NO\.?\s*:?\s*(.+)$/i);
        return !!m && m[1].trim().toUpperCase() === pn;
      };
      const body = thai.split("\n").filter((l) => !isPartLine(l)).join("\n").trim();
      it.product_description_thai = body ? `${partNo}\n${body}` : partNo;
    }
  }
}

/**
 * จัดน้ำหนักรายรายการและยอดรวมหัวใบให้สอดคล้องกัน
 *
 * ใบแนบของลูกค้าบางรายมี "น้ำหนักรวมหีบห่อ" เฉพาะยอดรวมท้ายตาราง ไม่มีรายแถว
 * ใบขนที่เจ้าหน้าที่ทำจริงจะใส่น้ำหนักสุทธิลงทั้งสองช่องของแถวนั้น
 * แล้วยอดหัวใบก็เท่ากับผลรวมรายแถว (ดูใบจริง DCTK000035584: 696+175.5 = 871.5 ทั้งสุทธิและรวม)
 * ถ้าไม่ทำ กรมฯ จะตีกลับตอนกระทบยอด "ส่วนควบคุม vs ส่วนรายละเอียด"
 */
/**
 * ยอดเงินรายรายการ vs ยอดหัวใบ — บางลูกค้ายอดรวมในใบกำกับ "รวมค่าระวาง/ค่าประกัน" ไว้แล้ว
 *   DCTK เทียบผลรวมรายการกับยอดหัวใบ ถ้าไม่เท่าจะตีกลับตอนบันทึกหน้า 3
 *   ส่วนต่างต้องกระจายลงรายการ แต่ "วิธีกระจาย" ต่างกันตามที่ลูกค้าทำมาจริง:
 *     equal = เฉลี่ยเท่ากันทุกรายการ แล้วใส่เป็นค่าระวางรายรายการด้วย
 *             (Q-Cine: ค่าระวาง 450 / 10 รายการ → ใบขนจริงขึ้น F=USD 45.00 ทุกแถว)
 *     first = บวกรวมไว้ที่รายการแรกรายการเดียว ไม่ต้องกรอกค่าระวางรายรายการ
 *             (สยามฮิตาชิ: ค่า C/O + ค่าระวาง+ประกัน ไปรวมแถวแรก แล้ว DCTK เฉลี่ยเอง
 *              KW000985 แถวแรก 211.80 + 30.00 + 860.51 = 1,102.31 ตรงกับใบขนจริง)
 *   ลูกค้าที่ไม่ได้ตั้งค่า = ไม่แตะ (พฤติกรรมเดิม)
 */
/** อ่านค่า preset ของลูกค้า (ใช้เก็บกฎเฉพาะราย เช่น วิธีกระจายยอด/ที่มาของรหัสสินค้า) */
async function customerPreset(customer: string, key: string): Promise<string> {
  if (!customer.trim()) return "";
  try {
    const s = await getExtractionRulesByKeyword(customer);
    return String((s?.presets as { [k: string]: unknown } | undefined)?.[key] ?? "");
  } catch { return ""; }
}

/** แปลงหน่วยปริมาณตามตารางของลูกค้า ("PC=C62,PCS=C62,REEL=RL") — หัวใบและทุกรายการ */
function applyUnitMap(record: Record<string, unknown> & { _items?: Record<string, unknown>[] }, spec: string): void {
  const map = new Map<string, string>();
  for (const pair of String(spec || "").split(/[,;\n]+/)) {
    const [from, to] = pair.split("=").map((x) => x.trim().toUpperCase());
    if (from && to) map.set(from, to);
  }
  if (!map.size) return;
  const fix = (o: Record<string, unknown>) => {
    for (const k of ["net_weight_unit_code", "customs_unit_code"]) {
      const v = String(o[k] ?? "").trim().toUpperCase();
      if (map.has(v)) o[k] = map.get(v);
    }
  };
  fix(record);
  for (const it of record._items ?? []) fix(it);
}

/** ลูกค้ารายนี้ให้ยอดหีบห่อหัวใบเดินตามผลรวมรายการไหม — เก็บใน presets ของตั้งค่าลูกค้า */
async function packageFromItems(customer: string): Promise<boolean> {
  if (!customer.trim()) return false;
  try {
    const s = await getExtractionRulesByKeyword(customer);
    return /^(1|true|yes)$/i.test(String(s?.presets?.__package_from_items ?? ""));
  } catch { return false; }
}

/** วิธีกระจายส่วนต่างยอดเงินของลูกค้ารายนี้ — เก็บใน presets ของตั้งค่าลูกค้า */
async function extraAmountAlloc(customer: string): Promise<string> {
  if (!customer.trim()) return "";
  try {
    const s = await getExtractionRulesByKeyword(customer);
    return String(s?.presets?.__extra_amount_alloc ?? "");
  } catch { return ""; }
}

function reconcileItemAmounts(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  alloc: string,
): void {
  const mode = alloc.trim().toLowerCase();
  if (mode !== "equal" && mode !== "first") return;
  const items = record._items ?? [];
  if (!items.length) return;
  const n = (v: unknown) => {
    const x = Number(String(v ?? "").replace(/,/g, ""));
    return Number.isFinite(x) ? x : 0;
  };
  const r2 = (x: number) => Number(x.toFixed(2));
  const sumAmt = () => r2(items.reduce((a, it) => a + n(it.amount), 0));

  if (mode === "equal") {
    // ค่าระวางหารเท่ากันทุกรายการ แล้วบวกเข้ายอดของแต่ละรายการ
    //   ใบกำกับของ Q-Cine มีคอลัมน์ที่บวกไว้ให้แล้วบ้าง ไม่มีบ้าง → เช็คก่อนว่าบวกไปหรือยัง
    const frt = n(record.freight_charge);
    if (frt <= 0) return;
    const share = r2(frt / items.length);
    const already = Math.abs(sumAmt() - r2(n(record.total_goods_amount) + frt)) < 0.05;
    let used = 0;
    items.forEach((it, i) => {
      const add = i === items.length - 1 ? r2(frt - used) : share;
      used = r2(used + add);
      if (!already) it.amount = r2(n(it.amount) + add);
      const ex = (it.extra_fields ?? {}) as Record<string, unknown>;
      ex.freight_foreign = add.toFixed(2);
      it.extra_fields = ex;
    });
    console.log(`[ยอดเงิน] ค่าระวาง ${frt.toLocaleString()} หารลง ${items.length} รายการ รายการละ ${share}` +
      (already ? " (ยอดในเอกสารบวกไว้ให้แล้ว — เติมเฉพาะช่องค่าระวาง)" : " (บวกเข้ายอดรายการด้วย)"));
  } else {
    // ส่วนที่ไม่ใช่สินค้า (ค่าระวาง/ประกัน/ค่า C-O) รวมไว้ที่รายการแรก แล้วให้ DCTK เฉลี่ยเอง
    //   ยอดที่กรอกทั้งใบต้องเป็น "ยอด Total ของใบกำกับ" = ราคาสินค้า + ค่าระวาง + ค่าประกัน
    //   DCTK จะถอดค่าระวาง/ประกันออกเองแล้วได้ราคา FOB กลับมา
    //   (AI มักอ่านยอดหัวใบเป็นผลรวมเฉพาะสินค้า จึงคำนวณเป้าหมายเองจากผลรวมรายการ)
    const charges = r2(n(record.freight_charge) + n(record.insurance_charge));
    if (charges <= 0.005) return;
    const head = n(record.total_goods_amount);
    const sum = sumAmt();
    // ส่วนต่างที่ต้องบวกเข้ารายการที่ 1
    //   บรีฟสั่งให้ AI ส่ง "ยอดสินค้าล้วน" ทั้งหัวใบและรายรายการ → ส่วนต่างคือค่าระวาง+ค่าประกัน
    //   แต่บางรอบ AI ส่งยอดหัวใบเป็นยอด Total ของใบกำกับ (รวมค่าใช้จ่ายแล้ว) → ใช้ส่วนต่างที่คำนวณได้แทน
    let gap = head > 0 ? r2(head - sum) : 0;
    if (gap <= 0.005) gap = charges;
    if (gap <= 0.005) return;
    items[0].amount = r2(n(items[0].amount) + gap);
    console.log(`[ยอดเงิน] ค่าใช้จ่ายนอกราคาสินค้า ${gap.toLocaleString()} → บวกเข้ารายการที่ 1 เป็น ${items[0].amount}`);
  }

  // ยอดหัวใบต้องเท่าผลรวมรายการเสมอ — DCTK เทียบสองยอดนี้ตอนบันทึกหน้า 3
  const sum = sumAmt();
  if (sum > 0 && Math.abs(sum - n(record.total_goods_amount)) > 0.02) {
    console.log(`[ยอดเงิน] ราคาสินค้าหัวใบ ${n(record.total_goods_amount).toLocaleString()} → ใช้ผลรวมรายการ ${sum.toLocaleString()}`);
    record.total_goods_amount = sum;
  }
}

/**
 * พิกัด 2 ค่าเป็น "คนละสินค้า" ไหม — เทียบระดับ HS 6 หลัก (ส่วนที่ใบกำกับพิมพ์มา)
 *   ค่าที่เข้ามาถูกเติม 0 ข้างหน้าจนครบ 12 หลักแบบ DCTK: 1507.90 → "000000150790" · 15079090 → "000015079090"
 *   → ตัด 0 ที่เติมออก แล้วเติมคืน 1 ตัวถ้าจำนวนหลักเป็นเลขคี่ (พิกัดตอน 01-09 ขึ้นต้นด้วย 0 เช่น 0306.17)
 *   ข้อมูลน้อยกว่า 4 หลัก = เทียบไม่ได้ → ถือว่าไม่ต่าง (ไม่เตือนมั่ว)
 */
export function hsDiffers(a: string, b: string): boolean {
  const hs = (s: string) => {
    let d = String(s ?? "").replace(/\D/g, "").replace(/^0+/, "");
    if (d.length % 2 === 1) d = "0" + d;
    return d;
  };
  const x = hs(a), y = hs(b);
  const n = Math.min(6, x.length, y.length);
  if (n < 4) return false;
  return x.slice(0, n) !== y.slice(0, n);
}

/** เทียบชื่อบริษัท 2 ชื่อแบบผ่อนปรน (ตัวเดียวกับที่ scoreTemplate ใช้เทียบ consignee) */
function companyNameHit(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 8 && b.length >= 8 && (a.startsWith(b) || b.startsWith(a))) return true;
  const tok = (x: string) => x.replace(/[^A-Z0-9ก-๙ ]/g, " ").split(/\s+/).filter(Boolean);
  const A = tok(a), B = tok(b);
  if (A.length < 2 || B.length < 2 || A[0] !== B[0]) return false;
  const setB = new Set(B);
  const hit = A.filter((w) => setB.has(w)).length;
  return hit / Math.min(A.length, B.length) >= 0.8;
}

/**
 * เอกสารบางราย (เช่น THANAKORN MEK/SAVO) มี 2 บริษัทคนละราย — "Sold to Messrs" (ผู้ซื้อในประเทศปลายทาง)
 * กับ "Notify Party" (ตัวแทนการค้า เช่น AUSTRALASIAN COMMODITIES) — ผู้ซื้อตัวจริงที่กรมฯ ต้องใช้คือ
 * "ฝ่ายที่มี Master ลงทะเบียนไว้แล้ว" ซึ่งมักเป็น Notify Party แต่ AI เลือกไม่คงที่ (บางรอบจับ Sold to)
 *   เจอจริง 23 พ.ย. MEK 20(E)/2026: AI บางรอบได้ "MEKONG COMMODITIES JSC" (Sold to) แทน
 *   "AUSTRALASIAN COMMODITIES PTY LTD." (Notify Party, มี Master จริง) → Master หาไม่เจอ ใบขาดค่าคงที่ทั้งใบ
 * กฎ: สลับไปใช้ Notify Party เฉพาะเมื่อ "AI เลือกมาไม่มี Master รู้จัก" แต่ "Notify Party มี Master รู้จัก"
 *   (ไม่ยุ่งถ้าทั้งคู่มี/ไม่มี Master รู้จักเหมือนกัน — กันไม่ให้สลับผิดโดยไม่มีหลักฐาน)
 */
async function preferKnownNotifyParty(
  record: Record<string, unknown> & { extra_fields?: Record<string, unknown> },
  customer: string,
): Promise<void> {
  const notify = String(record.extra_fields?.__doc_notify_party ?? "").trim().toUpperCase();
  const current = String(record.consignee_name ?? "").trim().toUpperCase();
  if (!notify || !current || notify === current) return;
  const masters = await listTemplates(customer).catch(() => []);
  const knownNames = masters.flatMap((t) => (t.consignee_names ?? []).map((c) => String(c).trim().toUpperCase())).filter(Boolean);
  if (!knownNames.length) return;
  const currentKnown = knownNames.some((k) => companyNameHit(k, current));
  const notifyKnown = knownNames.some((k) => companyNameHit(k, notify));
  if (!currentKnown && notifyKnown) {
    console.log(`[ผู้ซื้อ] AI เลือก "${record.consignee_name}" แต่ไม่มี Master รู้จัก ส่วน Notify Party "${notify}" มี Master รู้จัก → ใช้ Notify Party แทน`);
    record.consignee_name = String(record.extra_fields?.__doc_notify_party ?? "").trim();
  }
}

/**
 * จัดรูปแบบชื่อเรือ/เที่ยวเรือ ให้เป็นแบบที่ชิปปิ้งยื่นจริง (คุณแพรวสั่ง 20 พ.ย. — ใช้กับทุกลูกค้า)
 *   1) เที่ยวเรือไม่มีคำนำหน้า "V." — DCTK เติม "V." ให้เองตอนพิมพ์ใบขน
 *      เจอจริง DKN 28(B)/2026: Booking "DONGJIN CONFIDENT V.0154N" → AI ได้ "V.0154N" → ใบขนพิมพ์ "V.V.0154N"
 *   2) ตัด 0 นำหน้า "เฉพาะที่ตามด้วยตัวเลข": 0154N → 154N · 015W → 15W
 *      ⚠ ห้ามแตะ 0MDGLW1MA (เที่ยวเรือ CMA ของ COCOS: 0 ตามด้วยตัวอักษร = ส่วนหนึ่งของรหัส)
 *      ⚠ ห้ามตัด "V" ของ FV647N / GU647W (MSC — ตัวอักษรเป็นส่วนของรหัส)
 *   3) ชื่อเรือที่ติด "V." ท้ายชื่อ (DP WORLD JEBEL ALI V. · MAERSK ALGOL V. 647E) → ตัดออก
 *      ถ้าเที่ยวเรือยังว่าง ใช้เลขที่ติดมาเป็นเที่ยวเรือ
 */
export function normalizeVesselVoyage(record: Record<string, unknown>): void {
  const cleanVoyage = (v: string): string => {
    let s = v.trim();
    for (let i = 0; i < 3; i++) {
      const next = s
        .replace(/^VOY(?:AGE)?\.?\s*(?=[0-9A-Z])/i, "")
        .replace(/^V\.\s*/i, "")
        .replace(/^V\s*(?=\d)/i, "")
        .trim();
      if (next === s) break;
      s = next;
    }
    return s.replace(/^0+(?=\d)/, "");
  };

  const vessel = String(record.vessel_name ?? "").trim();
  if (vessel) {
    const m = vessel.match(/^(.*?\S)\s+(?:V|VOY|VOYAGE)\.\s*([0-9A-Z][0-9A-Z-]*)?\s*$/i)
      ?? vessel.match(/^(.*?\S)\s+(?:V|VOY)\s+(\d[0-9A-Z-]*)\s*$/i);
    if (m) {
      record.vessel_name = m[1].trim();
      const cur = String(record.voyage_number ?? record.voyage ?? "").trim();
      if (!cur && m[2]) record.voyage_number = m[2];
      console.log(`[เรือ] ชื่อเรือติดเที่ยวเรือมา "${vessel}" → "${record.vessel_name}"`);
    }
  }
  for (const key of ["voyage_number", "voyage"]) {
    const raw = record[key];
    if (typeof raw !== "string" || !raw.trim()) continue;
    const out = cleanVoyage(raw);
    if (out && out !== raw) {
      record[key] = out;
      console.log(`[เรือ] เที่ยวเรือ "${raw}" → "${out}"`);
    }
  }
}

/**
 * ใบ CIF/CFR ที่ท้ายใบกำกับ "ถอดกลับเป็น FOB" (ยอด CIF − ค่าระวาง − ประกัน = FOB ตัวหนาบรรทัดล่างสุด)
 *   AI ชอบหยิบบรรทัด FOB มาใส่ยอดหัวใบ ทั้งที่รายการสินค้าได้ยอด CIF ถูก
 *   → หัวใบ ≠ ผลรวมรายการ → DCTK ตีกลับหน้า 3 ("ผลรวมราคาสินค้าบาทไม่เท่ากับส่วนควบคุม")
 *   เจอจริง 20 พ.ย. THANAKORN MEK 20(B)/2026: หัวใบ 119,214.81 (FOB) · รายการ 119,680 (CIF) · ค่าระวาง 350 + ประกัน 115.19
 *   แก้เฉพาะเมื่อ "หัวใบ + ค่าระวาง + ประกัน = ผลรวมรายการ" พอดี (แปลว่าหัวใบเป็น FOB แน่ ๆ) — ไม่เข้าเงื่อนไขนี้ไม่แตะ
 */
function fixFobHeaderOnCifInvoice(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
): { scope: "header"; key: string; label: string; from: string; to: string; listLabel: string } | null {
  const term = String(record.incoterms ?? "").trim().toUpperCase();
  if (!["CIF", "CFR", "CNF", "C&F"].includes(term)) return null;
  const items = record._items ?? [];
  if (!items.length) return null;
  const n = (v: unknown) => {
    const x = Number(String(v ?? "").replace(/,/g, ""));
    return Number.isFinite(x) ? x : 0;
  };
  const r2 = (x: number) => Number(x.toFixed(2));
  const head = n(record.total_goods_amount);
  const charges = n(record.freight_charge) + n(record.insurance_charge);
  const sum = r2(items.reduce((a, it) => a + n(it.amount), 0));
  if (head <= 0 || charges <= 0 || sum <= 0) return null;
  if (Math.abs(head - sum) <= 0.05) return null;                 // ตรงกันอยู่แล้ว
  if (Math.abs(head + charges - sum) > 0.05) return null;        // ไม่ใช่รูปแบบ FOB ที่หักค่าใช้จ่ายออก
  record.total_goods_amount = sum;
  console.log(`[ยอดเงิน] ${term}: ยอดหัวใบ ${head.toLocaleString()} เป็นยอด FOB (หักค่าระวาง/ประกันแล้ว) → ใช้ยอด ${term} ${sum.toLocaleString()} ตามรายการ`);
  return { scope: "header", key: "total_goods_amount", label: "มูลค่าสินค้า", from: head.toFixed(2), to: sum.toFixed(2), listLabel: `ยอด ${term} (เอกสารหักเป็น FOB ไว้)` };
}

/** คืนคำเตือนที่ผู้ใช้ต้องตรวจก่อนรัน (ไม่แก้ค่าเงียบ ๆ เมื่อเดาไม่ได้แน่) */
function reconcileWeights(record: Record<string, unknown> & { _items?: Record<string, unknown>[] }): string[] {
  const warnings: string[] = [];
  const items = record._items ?? [];
  if (!items.length) return warnings;
  const n = (v: unknown) => {
    const x = Number(String(v ?? "").replace(/,/g, ""));
    return Number.isFinite(x) ? x : 0;
  };
  // 0) AI เอา "น้ำหนักรวม" มาใส่เป็น "น้ำหนักสุทธิ" ทุกแถว
  //   เจอจริง COCOS CTN2664 / CTN2658: คอลัมน์สุทธิเขียนเป็นลิตร ("12060.00 L") ส่วนน้ำหนักรวมเขียน "KG"
  //   AI จึงหยิบคอลัมน์ KG มาใส่ทั้งสองช่อง → ผลรวมรายแถว = น้ำหนักรวมของเอกสาร
  //   แล้วขั้นที่ 2 ข้างล่างจะทับยอดสุทธิที่อ่านถูกบนหัวใบ (20,598) ด้วยผลรวมที่ผิด (24,840.66)
  //   แก้รายแถวให้ถูกไม่ได้ (เอกสารไม่ได้บอกสัดส่วน) → คงยอดหัวใบตามเอกสาร + เตือนให้แก้รายแถว
  {
    const docNet = n(record.net_weight_kg), docGross = n(record.gross_weight_kg);
    const sNet = items.reduce((a, it) => a + n(it.net_weight_kg), 0);
    const tolW = Math.max(0.05, docGross * 0.0005);
    const allSame = items.every((it) => Math.abs(n(it.net_weight_kg) - n(it.gross_weight_kg)) < 0.005);
    if (docNet > 0 && docGross > docNet * 1.005 && allSame && Math.abs(sNet - docGross) < tolW) {
      const msg = `น้ำหนักสุทธิรายรายการเท่ากับน้ำหนักรวมทุกแถว (รวม ${sNet.toLocaleString()} kg) แต่เอกสารระบุน้ำหนักสุทธิรวม ${docNet.toLocaleString()} kg — AI น่าจะอ่านผิดคอลัมน์ แก้น้ำหนักสุทธิ/ปริมาณรายรายการก่อนรัน`;
      console.log(`[น้ำหนัก] ⚠ ${msg}`);
      warnings.push(msg);
      return warnings;   // ไม่กระทบยอดต่อ — ถ้าทำต่อจะทับยอดสุทธิที่ถูกด้วยผลรวมที่ผิด
    }
  }
  // 1) แถวไหนไม่มีน้ำหนักรวม → ใช้น้ำหนักสุทธิของแถวนั้น (เอกสารให้มาแค่นั้น)
  for (const it of items) {
    if (n(it.gross_weight_kg) <= 0 && n(it.net_weight_kg) > 0) {
      it.gross_weight_kg = n(it.net_weight_kg);
      console.log(`[น้ำหนัก] รายการ "${String(it.description_eng_field ?? it.description_eng ?? "").slice(0, 34)}" ไม่มีน้ำหนักรวมในเอกสาร → ใช้น้ำหนักสุทธิ ${it.gross_weight_kg}`);
    }
  }
  // 1.5) เอกสารบอก "น้ำหนักรวมทั้งใบ" ไว้ แต่คอลัมน์รายแถวว่าง
  //   → เกลี่ยยอดของเอกสารตามสัดส่วนน้ำหนักสุทธิ ไม่ใช่ทิ้งยอดเอกสารแล้วใช้ผลรวมสุทธิแทน
  //   (เจอจริง ไทยซิงชุด 9: ใบแพ็คกิ้งเขียน G/W รวม 186.50 แต่รายแถวว่าง
  //    ของเดิมทับหัวใบเป็น 171.50 = น้ำหนักสุทธิ ซึ่งไม่ตรงเอกสาร)
  const headGross = n(record.gross_weight_kg);
  const sumNet = items.reduce((a, it) => a + n(it.net_weight_kg), 0);
  const sumGross = items.reduce((a, it) => a + n(it.gross_weight_kg), 0);
  const tol = Math.max(0.02, sumNet * 0.0005);
  // "ไม่มีน้ำหนักรวมรายแถวจริง" = ผลรวมรายแถวเท่ากับน้ำหนักสุทธิพอดี
  //   (ไม่ว่าจะเพราะเราเติมให้เอง หรือ AI อ่านคอลัมน์สุทธิมาใส่ทั้งสองช่อง)
  const noRowGross = Math.abs(sumGross - sumNet) < tol;
  if (noRowGross && headGross > 0 && sumNet > 0 && headGross > sumNet + tol) {
    let used = 0;
    items.forEach((it, i) => {
      const v = i === items.length - 1
        ? Number((headGross - used).toFixed(2))
        : Number((headGross * n(it.net_weight_kg) / sumNet).toFixed(2));
      it.gross_weight_kg = v;
      used = Number((used + v).toFixed(2));
    });
    console.log(`[น้ำหนัก] เอกสารให้น้ำหนักรวมทั้งใบ ${headGross} แต่ไม่แยกรายแถว → เกลี่ยตามสัดส่วนน้ำหนักสุทธิ: ${items.map((it) => it.gross_weight_kg).join(" + ")}`);
  }
  // 2) ยอดหัวใบต้องเท่ากับผลรวมรายแถว (กรมฯ เทียบสองยอดนี้)
  for (const [col, label] of [["net_weight_kg", "น้ำหนักสุทธิ"], ["gross_weight_kg", "น้ำหนักรวม"]] as const) {
    const sum = items.reduce((a, it) => a + n(it[col]), 0);
    if (sum <= 0) continue;
    const head = n(record[col]);
    if (Math.abs(sum - head) < Math.max(0.02, sum * 0.0005)) continue;
    console.log(`[กระทบยอด] ${label}: หัวใบ ${head.toLocaleString()} → ใช้ผลรวมรายการ ${sum.toLocaleString()}`);
    record[col] = Number(sum.toFixed(3));
    if (col === "net_weight_kg") record.net_weight_ton = Number((sum / 1000).toFixed(3));
  }
  return warnings;
}

/**
 * Master เปลี่ยน "ตัวตนผู้ซื้อ" ของใบให้ต่างจากเอกสาร → เตือน (ไม่แก้กลับเอง เพราะบางครั้ง Master ตั้งใจล็อก)
 *   เจอจริง 10 พ.ย. CFK 01/2026: Master สำเนามาจาก Master ของผู้ซื้ออีกราย (AUSTRALASIAN ออสเตรเลีย)
 *   เอกสารเป็น CHARMFREGS เกาหลี แต่ใบออกมาเป็นประเทศผู้ซื้อ AU ปลายทาง VN ที่อยู่ออสเตรเลีย — ยื่นไปแล้วไม่มีใครเห็น
 */
function identityWarnings(
  doc: { consignee: string; buyer: string; dest: string },
  record: Record<string, unknown>,
  templateName?: string,
): string[] {
  if (!templateName) return [];
  const out: string[] = [];
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9ก-๙]/g, "");
  const after = {
    consignee: String(record.consignee_name ?? "").trim(),
    buyer: String(record.buyer_country_code ?? "").trim().toUpperCase(),
    dest: String(record.destination_country_code ?? "").trim().toUpperCase(),
  };
  const a = norm(doc.consignee), b = norm(after.consignee);
  if (a && b && !a.includes(b) && !b.includes(a)) {
    out.push(`ผู้ซื้อ: เอกสารเป็น "${doc.consignee}" แต่ Master "${templateName}" ตั้งเป็น "${after.consignee}"`);
  }
  // ประเทศ: ไม่เตือนแล้ว (user สั่ง 21 พ.ย. — เชื่อ Master)
  //   AI อ่านประเทศพลาดบ่อยกับผู้ซื้อที่ซื้อประเทศหนึ่งแต่ส่งของไปอีกประเทศ
  //   (SAVO 10(B)/2026: ผู้ซื้อ AUSTRALASIAN ออสเตรเลีย ส่งเวียดนาม → หยุดรันทั้งที่ Master AU/VN ถูก)
  //   ยังกันเคส CFK ได้ด้วยการเทียบ "ชื่อผู้ซื้อ" ข้างบน (ชื่อบริษัท AI อ่านแม่น และต่างกันชัดเมื่อ Master ผิดราย)
  if (out.length) {
    out.push("Master นี้อาจเป็นของผู้ซื้อรายอื่น (เช่นสำเนามาแล้วยังแก้ไม่ครบ) — ตรวจผู้ซื้อ/ที่อยู่/ประเทศก่อนรัน");
    console.log(`[master] ⚠ ${out.join(" · ")}`);
  }
  return out;
}

/**
 * ให้ AI กรอกช่องที่ Master ตั้งโหมด "AI ทำตามคำสั่ง" (rule) — แก้ record ในที่
 *   คืนคำเตือนสำหรับช่องที่ทำไม่ได้ (ไม่มีเอกสาร / AI หาไม่เจอ / ตอบผิดรูปแบบ)
 *   ทำไม่ได้ = คงค่าที่ AI อ่านรอบแรกไว้ (ไม่เอาคำสั่งไปกรอกเป็นค่าเด็ดขาด)
 */
export async function fillRuleFields(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  rules: { key: string; instruction: string }[],
  files: InlineFile[] | undefined,
  itemRules: { idx: number; key: string; instruction: string }[] = [],
): Promise<string[]> {
  if (!rules.length && !itemRules.length) return [];
  const registry = await loadRegistry();
  const reg = new Map(registry.filter((f) => f.scope === "header").map((f) => [f.key, f]));
  const regItem = new Map(registry.filter((f) => f.scope === "item").map((f) => [f.key, f]));
  const warnings: string[] = [];
  const headerVals: Record<string, string> = {};

  // ── 1) หัวใบ ──
  if (rules.length) {
    const fields = rules.map((r) => ({
      key: r.key, instruction: r.instruction,
      label: reg.get(r.key)?.label ?? r.key, type: reg.get(r.key)?.type ?? "text",
    }));
    const names = fields.map((f) => f.label).join(", ");
    if (!files?.length) {
      console.log(`[master] ช่อง ${names} ตั้งให้ AI ทำตามคำสั่ง แต่ไม่มีเอกสารให้อ่าน — ข้าม`);
      warnings.push(`${names}: Master ตั้งให้ AI ทำตามคำสั่ง แต่ไม่มีเอกสารให้อ่าน — กรอกเองก่อนรัน`);
    } else {
      let vals: Record<string, string> = {};
      try {
        const { fillFieldsByInstruction } = await import("./getemail/agents.js");
        vals = await fillFieldsByInstruction(files, fields, await rowToFields(record, "header"));
      } catch (e) {
        console.warn(`[master] AI ทำตามคำสั่งไม่สำเร็จ: ${errMsg(e)}`);
        warnings.push(`${names}: AI ทำตามคำสั่งไม่สำเร็จ (${errMsg(e).slice(0, 80)}) — ตรวจช่องนี้ก่อนรัน`);
      }
      const patch: Record<string, unknown> = {};
      for (const f of fields) {
        let v = vals[f.key] ?? "";
        if (v && f.type === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
          warnings.push(`${f.label}: AI ตอบ "${v}" ไม่ใช่วันที่ — ใช้ค่าที่อ่านจากเอกสารแทน ตรวจก่อนรัน`);
          v = "";
        }
        if (!v) {
          if (!warnings.some((w) => w.startsWith(f.label + ":"))) {
            warnings.push(`${f.label}: AI หาค่าตามคำสั่งใน Master ไม่เจอ — ใช้ค่าที่อ่านจากเอกสารแทน ตรวจก่อนรัน`);
          }
          continue;
        }
        patch[f.key] = v;
        headerVals[f.key] = v;
        console.log(`[master] ${f.label} (AI ทำตามคำสั่ง): ${JSON.stringify(v)}`);
      }
      if (Object.keys(patch).length) {
        const sp = await splitRecord(patch, "header");
        Object.assign(record, sp.columns);
        if (Object.keys(sp.extra).length) {
          record.extra_fields = { ...((record.extra_fields ?? {}) as object), ...sp.extra };
        }
      }
    }
  }

  const items = record._items ?? [];
  const setItem = async (idx: number, key: string, v: string) => {
    const it = items[idx];
    if (!it) return;
    const sp = await splitRecord({ [key]: v }, "item");
    Object.assign(it, sp.columns);
    if (Object.keys(sp.extra).length) it.extra_fields = { ...((it.extra_fields ?? {}) as object), ...sp.extra };
  };

  // ── 2) ช่องที่มีทั้งหัวใบและในรายการ (เช่น เลขหมายหีบห่อ) — ใช้ผลเดียวกับหัวใบ ไม่ถาม AI ซ้ำ ──
  //   field_modes ใช้ key เดียวกันทั้งสองระดับ คำสั่งอยู่ที่หัวใบ · ค่าเก่าในแถว Master ไม่ใช้
  const sharedKeys = new Set(rules.map((r) => r.key).filter((k) => regItem.has(k)));
  for (const k of sharedKeys) {
    if (!headerVals[k]) continue;
    for (let i = 0; i < items.length; i++) await setItem(i, k, headerVals[k]);
  }

  // ── 3) ช่องเฉพาะในรายการ — ถาม AI ครั้งเดียวทุกรายการ ──
  const own = itemRules.filter((r) => !sharedKeys.has(r.key) && items[r.idx]);
  if (own.length) {
    const label = (k: string) => regItem.get(k)?.label ?? k;
    const names = [...new Set(own.map((r) => label(r.key)))].join(", ");
    if (!files?.length) {
      warnings.push(`${names} (รายการสินค้า): Master ตั้งให้ AI ทำตามคำสั่ง แต่ไม่มีเอกสารให้อ่าน — กรอกเองก่อนรัน`);
    } else {
      try {
        const { fillItemFieldsByInstruction } = await import("./getemail/agents.js");
        const asks = own.map((r) => ({
          idx: r.idx, key: r.key, label: label(r.key), type: regItem.get(r.key)?.type ?? "text", instruction: r.instruction,
        }));
        const got = await fillItemFieldsByInstruction(files, asks, await rowToFields(record, "header"),
          items.map((it) => ({
            line: Number(it.line_no ?? 0) || undefined,
            product: String(it.description_eng ?? ""),
            description: String(it.description_eng_field ?? "").slice(0, 200),
          })));
        for (const a of asks) {
          const v = got[`${a.idx}|${a.key}`] ?? "";
          if (!v) {
            warnings.push(`รายการ ${a.idx + 1} ${a.label}: AI หาค่าตามคำสั่งใน Master ไม่เจอ — ใช้ค่าที่อ่านจากเอกสารแทน ตรวจก่อนรัน`);
            continue;
          }
          await setItem(a.idx, a.key, v);
          console.log(`[master] รายการ ${a.idx + 1} ${a.label} (AI ทำตามคำสั่ง): ${JSON.stringify(v)}`);
        }
      } catch (e) {
        console.warn(`[master] AI ทำตามคำสั่ง (รายการสินค้า) ไม่สำเร็จ: ${errMsg(e)}`);
        warnings.push(`${names} (รายการสินค้า): AI ทำตามคำสั่งไม่สำเร็จ — ตรวจช่องนี้ก่อนรัน`);
      }
    }
  }
  return warnings;
}

/**
 * ประกอบ "ใบขนที่พร้อมบันทึก" จากสิ่งที่ AI อ่านมา — แยกออกจากการบันทึกลงฐานข้อมูล
 *   เพื่อให้ทดสอบได้โดยไม่ต้องเขียนข้อมูลจริง (ชุดทดสอบถอยหลัง golden-cli)
 *   ขั้นตอนทั้งหมดต้องเหมือนกับตอนอัปโหลดจริงเป๊ะ ๆ ไม่งั้นทดสอบไปก็ไม่ตรงของจริง
 */
export async function prepareDeclarationRecord(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  opts: {
    fieldModes?: { [k: string]: string }; templateId?: string; skipMaster?: boolean;
    /** ไฟล์ที่เตรียมให้ AI แล้ว — ใช้กับช่องที่ Master ตั้ง "AI ทำตามคำสั่ง" (ไม่มี = ข้ามขั้นนี้ + เตือน) */
    aiFiles?: InlineFile[];
  } = {},
): Promise<{
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] };
  fieldModes: { [k: string]: string };
  codeFixes: { label: string; from: string; to: string; scope?: string; itemLine?: number; listLabel?: string }[];
  /** สิ่งที่ระบบเดาแก้ให้ไม่ได้ ผู้ใช้ต้องตรวจเองก่อนรัน */
  warnings: string[];
  templateName?: string;
}> {

    // ── ผสม Master ก่อนบันทึก ────────────────────────────────────────────
    //   เดิมขั้นนี้อยู่ใน insertDeclaration ซึ่งไม่มีใครเรียก → อัปโหลดเอกสารแล้วไม่เคยได้ค่าจาก Master
    // ── ปรับหน่วย/สกุลเงิน/รหัสประเทศ ให้ตรงรหัสที่กรมฯ รับ ก่อนบันทึก ──
    //   AI อ่านตามที่เขียนในเอกสาร ("TON", "KGS") แต่ DCTK รับเฉพาะรหัสของตัวเอง
    //   ปรับตั้งแต่ตอนนี้ ผู้ใช้จะเห็นค่าที่ถูกในหน้าตรวจสอบ และ RPA ค้นคอมโบเจอ
    // หน่วยที่เอกสารลูกค้ารายนี้เขียน แต่รหัสกรมฯ ตีความคนละอย่าง (preset __unit_map เช่น "PC=C62,REEL=RL")
    //   ZECK TSE: เอกสารเขียน PC = ชิ้น แต่รหัส PC ของกรมฯ = PARCEL → ตัวแปลงรหัสกลางไม่แตะเพราะเป็นรหัสที่มีอยู่จริง
    applyUnitMap(record, await customerPreset(String(record.customer_name ?? ""), "__unit_map"));
    // ชื่อสินค้าภาษาอังกฤษจากชีตราคา (preset __eng_desc_from = sheet) — ทำก่อนแปลงรหัสสินค้า เพราะตารางรหัสจับคู่จากชื่อนี้
    if ((await customerPreset(String(record.customer_name ?? ""), "__eng_desc_from")).trim().toLowerCase() === "sheet") {
      (record._items ?? []).forEach((it, i) => {
        const en = String(((it.extra_fields ?? {}) as Record<string, unknown>).__doc_en_name ?? "").trim();
        if (en && en !== String(it.description_eng_field ?? "")) {
          console.log(`[สินค้า] รายการ ${i + 1}: คำอธิบายอังกฤษ "${String(it.description_eng_field ?? "").slice(0, 40)}" → "${en}" (ชื่อตามชีตราคา)`);
          it.description_eng_field = en;
        }
      });
    }
    applyProductMap(record, await customerPreset(String(record.customer_name ?? ""), "__product_map"));
    await applyTariffPick(record, String(record.customer_name ?? ""));
    // หน่วยในใบกำกับ = หน่วยปริมาณในใบขนเสมอ (preset __inv_unit_same=1)
    //   ZECK: ใบจริงที่ยื่นแล้วทุกรายการ InvQuantityUnit = QuantityUnit (MTR/RL/SET/C62)
    //   แต่ schema กลางสอน AI ว่าหน่วยใบกำกับ "ปกติ TO" → ได้ TNE + ปริมาณเป็นตัน (2 ชิ้น → 4 ตัน)
    if ((await customerPreset(String(record.customer_name ?? ""), "__inv_unit_same")).trim() === "1") {
      (record._items ?? []).forEach((it, i) => {
        const cu = String(it.customs_unit_code ?? "").trim();
        if (cu && String(it.net_weight_unit_code ?? "").trim() !== cu) {
          console.log(`[หน่วย] รายการ ${i + 1}: หน่วยในใบกำกับ ${String(it.net_weight_unit_code ?? "-")} → ${cu} (เท่าหน่วยในใบขน)`);
          it.net_weight_unit_code = cu;
        }
      });
    }
    const codeFixes = await normalizeToDctkCodes(record);
    for (const f of codeFixes) {
      console.log(`[code] ${f.scope === "item" ? `รายการ ${f.itemLine}: ` : ""}${f.label}: "${f.from}" → "${f.to}" (${f.listLabel})`);
    }

    // AI เลือกผู้ซื้อผิดฝั่ง (Sold to แทน Notify Party) ไม่คงที่ — สลับไปใช้ฝั่งที่มี Master รู้จักก่อนค้นหา Master
    await preferKnownNotifyParty(record, String(record.customer_name ?? ""));

    // ค่าที่เอกสารบอกก่อนผสม Master — ไว้เทียบว่า Master ไปเปลี่ยน "ตัวตนผู้ซื้อ" ของใบหรือเปล่า
    const docIdentity = {
      consignee: String(record.consignee_name ?? "").trim(),
      buyer: String(record.buyer_country_code ?? "").trim().toUpperCase(),
      dest: String(record.destination_country_code ?? "").trim().toUpperCase(),
    };
    // skipMaster: ค่ามาจาก Master + ผู้ใช้แก้ในฟอร์มแล้ว (สร้างใบจาก Master) — ผสม Master ซ้ำจะทับค่าที่ผู้ใช้แก้
    const mastered = opts.skipMaster
      ? { record, fieldModes: undefined, templateName: undefined, masterNotes: [] }
      : await applyMasterToRecord(
        record,
        String(record.customer_name ?? ""),
        String(record.invoice_number ?? ""),
        opts.templateId,
      );
    record = mastered.record;
    const fieldModes = { ...(mastered.fieldModes ?? {}), ...(opts.fieldModes ?? {}) };
    // เอกสารเขียนไม่ตรง Master → ใช้ค่า Master แต่ต้องบอกผู้ใช้ (ไม่แก้เงียบ ๆ)
    for (const n of mastered.masterNotes ?? []) {
      codeFixes.push({ key: n.key, label: n.label, from: n.from, to: n.to, scope: "item", itemLine: n.itemLine, listLabel: "ตาม Master" });
    }
    // ── ช่องที่ Master สั่งให้ "AI ทำตามคำสั่ง" ─────────────────────────
    //   เช่น เลขหมายหีบห่อ = "AS PER INVOICE NO.<เลขใบกำกับ> DATE: <วันที่>" — เปลี่ยนทุกใบ ตรึงค่าใน Master ไม่ได้
    //   (เจอจริง THANAKORN ALF 03(A)/2026: Master ตรึง "AS PER INVOICE NO.ALF 02/2026" ไว้ ใบใหม่ได้เลขใบเก่า)
    const ruleWarnings = await fillRuleFields(record, mastered.rules ?? [], opts.aiFiles,
      (mastered as { itemRules?: { idx: number; key: string; instruction: string }[] }).itemRules ?? []);
    ruleWarnings.push(...identityWarnings(docIdentity, record, mastered.templateName));
    // หลังผสม Master + ช่อง "AI ทำตามคำสั่ง" → ค่าเรือ/เที่ยวเรือทุกแหล่งผ่านรูปแบบเดียวกัน
    normalizeVesselVoyage(record);

    // ── หัวใบสรุปหน่วยจากรายการสินค้า ────────────────────────────────
    //   DCTK บังคับให้ "ส่วนควบคุม" (หัวใบ) มีหน่วยด้วย ไม่ใช่แค่ในรายการ
    //   ใบหลายรายการ AI มักใส่หน่วยเฉพาะในรายการ → หัวใบว่าง แล้วติด validation ทุกใบ
    //   (เจอจริงกับ COCOS ทั้ง 4 ใบ: รายการมี LTR แต่หัวใบว่าง)
    //   เติมให้เฉพาะตอน "หัวใบว่าง" และ "ทุกรายการใช้หน่วยเดียวกัน" — ไม่เดาเมื่อไม่ตรงกัน
    const UNIT_COLS = ["customs_unit_code", "net_weight_unit_code", "container_unit_code"];
    const itemsForUnit = (record._items ?? []) as Record<string, unknown>[];
    if (itemsForUnit.length) {
      for (const col of UNIT_COLS) {
        if (String(record[col] ?? "").trim()) continue;             // หัวใบมีค่าแล้ว ไม่แตะ
        const vals = new Set(itemsForUnit
          .map((it) => String(it[col] ?? "").trim())
          .filter(Boolean));
        if (vals.size === 1) {
          record[col] = [...vals][0];
          console.log(`[unit] หัวใบ ${col} ว่าง → ใช้ค่าจากรายการสินค้า "${record[col]}"`);
        }
      }
    }

    // ── กระทบยอด "จำนวนหีบห่อ" หัวใบ vs รายการ ──────────────────────
    //   กรมฯ เทียบส่วนควบคุมกับผลรวมรายรายการ ถ้าไม่ตรงจะยื่นไม่ผ่าน
    //   ปัญหาที่เจอซ้ำ: ในใบแนบ แถวของแถม/ตัวอย่างเว้นช่อง "Pallet No." ว่าง
    //   ทำให้คอลัมน์เลื่อน AI จึงอ่านจำนวนกล่องของแถวนั้นเป็น 0 ทั้งที่เอกสารมี 1 กล่อง
    //   (ยืนยันกับใบขนที่ยื่นกรมฯ จริง CTN2648: แถวตัวอย่างแถวแรก = 1 กล่อง)
    //   → เติมส่วนต่างคืนให้แถวของแถมแถวแรกที่เป็น 0 เมื่อส่วนต่างเล็กเท่านั้น
    reconcilePackageCount(record, await packageFromItems(String(record.customer_name ?? "")),
      await customerPreset(String(record.customer_name ?? ""), "__package_alloc"));
    const warnings = [...ruleWarnings, ...reconcileWeights(record)];
    reconcileItemAmounts(record, await extraAmountAlloc(String(record.customer_name ?? "")));
    if (/^(1|true|yes|on)$/i.test((await customerPreset(String(record.customer_name ?? ""), "__sum_items_to_header")).trim())) sumItemsToHeader(record);
    const fobFix = fixFobHeaderOnCifInvoice(record);
    if (fobFix) codeFixes.push(fobFix);
    normalizeItemText(record,
      await customerPreset(String(record.customer_name ?? ""), "__product_code_from"),
      /^(1|true|yes)$/i.test(await customerPreset(String(record.customer_name ?? ""), "__skip_product_catalog")),
      (await customerPreset(String(record.customer_name ?? ""), "__item_text_mode")) === "plain",
      /^(off|0|false|no)$/i.test((await customerPreset(String(record.customer_name ?? ""), "__eng_desc_prefix")).trim()));
    reconcileTotalQuantity(record);


  return { record, fieldModes, codeFixes, warnings, templateName: mastered.templateName };
}

export async function createDeclaration(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  opts: {
    source?: string; status?: string; fieldModes?: { [k: string]: string };
    /** บังคับใช้ Master ตัวนี้ (ผู้ใช้เลือกเองตอนอัปโหลด) — ไม่ต้องให้ระบบจับคู่เอง */
    templateId?: string;
    /** "full" (ปกติ) · "noMaster" ไม่ผสม Master ซ้ำ · "none" บันทึกตามที่ส่งมา (สำเนาใบที่เตรียมแล้ว) */
    prepare?: "full" | "noMaster" | "none";
    /** ไฟล์ที่เตรียมให้ AI แล้ว (จาก extractFromAttachments) — ใช้กับช่อง "AI ทำตามคำสั่ง" ใน Master */
    aiFiles?: InlineFile[];
  } = {},
): Promise<{ id: string; codeFixes?: { label: string; from: string; to: string; master?: boolean }[]; warnings?: string[]; templateName?: string } | null> {
  const sb = getClient();
  if (!sb) return null;
  try {
    // ⚠ สำเนาใบ: ข้อมูลผ่านการเตรียมมาแล้ว — เตรียมซ้ำจะบวกค่าระวาง/ค่าใช้จ่ายเข้ายอดซ้ำ (reconcileItemAmounts ไม่ idempotent)
    //   และผสม Master ทับค่าที่ผู้ใช้แก้ไปแล้วในใบต้นฉบับ
    const prepared = opts.prepare === "none"
      ? { record, fieldModes: opts.fieldModes ?? {}, codeFixes: [] as Awaited<ReturnType<typeof prepareDeclarationRecord>>["codeFixes"], warnings: [] as string[], templateName: undefined }
      : await prepareDeclarationRecord(record, {
        fieldModes: opts.fieldModes, templateId: opts.templateId, skipMaster: opts.prepare === "noMaster",
        aiFiles: opts.aiFiles,
      });
    record = prepared.record;
    const fieldModes = prepared.fieldModes;
    const codeFixes = prepared.codeFixes;

    const payload: Record<string, unknown> = {};
    for (const col of DECL_COLUMNS) if (record[col] !== undefined) payload[col] = record[col] ?? null;
    const extra = await availableExtraColumns();
    for (const col of extra) if (record[col] !== undefined) payload[col] = record[col] ?? null;
    // ฟอร์มใหม่ส่งมาเป็น "key ของ registry" (เช่น amount_currency → คอลัมน์ currency)
    //   + ช่องที่ยังไม่มีคอลัมน์จริง → เก็บก้อนเดียวใน extra_fields jsonb
    const split = await splitRecord(record, "header");
    const knownCols = new Set([...DECL_COLUMNS, ...extra]);
    for (const [c, v] of Object.entries(split.columns)) if (knownCols.has(c)) payload[c] = v ?? null;
    if (Object.keys(split.extra).length && (await extraFieldsEnabled("declarations"))) {
      payload.extra_fields = split.extra;
    }
    // โหมดรายช่องที่ติดมาจาก Master ('master'/'ai'/'off') — worker ใช้ตอนกรอก
    if (Object.keys(fieldModes).length && (await fieldModesEnabled())) {
      payload.field_modes = fieldModes;
    }
    payload.source = opts.source ?? "manual";
    payload.doc_status = false;
    // เอกสารเขียนค่าไม่ตรงกับ Master → ค้างคำเตือนไว้ในใบ (หน้ารายละเอียดโชว์) ให้ผู้ใช้ตรวจก่อนรัน
    const mNotes = codeFixes.filter((f) => f.listLabel === "ตาม Master");
    if (mNotes.length && (await declarationStatusEnabled())) {
      const uniq = [...new Set(mNotes.map((f) => `${f.label}: เอกสารเขียน ${f.from} → ใช้ ${f.to}`))];
      payload.status_message = `⚠ ใช้ค่าตาม Master แทนที่เอกสารเขียน (${mNotes.length} รายการ) — ${uniq.slice(0, 3).join(" · ")} · ตรวจก่อนรัน`;
    }
    // ระบบเจอค่าที่ขัดกับเอกสารแต่แก้ให้เองไม่ได้ (เช่น น้ำหนักสุทธิ = น้ำหนักรวม) → ขึ้นก่อนคำเตือนอื่น
    if (prepared.warnings.length && (await declarationStatusEnabled())) {
      payload.status_message = [`⚠ ${prepared.warnings.join(" · ")}`, payload.status_message].filter(Boolean).join(" · ");
    }
    if (await declarationStatusEnabled()) {
      // ไม่ใช้ "new" — เริ่มที่ "ready" (พร้อมรัน) เสมอ
      const st = opts.status ?? "ready";
      payload.status = st === "new" ? "ready" : st;
      payload.updated_at = new Date().toISOString();
    }
    const ins = await sb.from("declarations").insert(payload).select("id").single();
    if (ins.error) throw ins.error;
    const declId = ins.data?.id as string;
    const items = record._items ?? [];
    if (declId && items.length) await insertItems(declId, items);
    // คืนรายการที่ระบบปรับค่าให้ด้วย — ผู้ใช้ควรรู้ว่าเราแก้อะไรไป ไม่ใช่แก้เงียบ ๆ
    return { id: declId, codeFixes: codeFixes.map((f) => ({ label: f.label, from: f.from, to: f.to, master: f.listLabel === "ตาม Master" })), warnings: prepared.warnings, templateName: prepared.templateName };
  } catch (err) {
    console.error("[supabase] createDeclaration error:", errMsg(err));
    return null;
  }
}

/** insert declaration_items (ใช้ร่วม insert/create) */
// cache: declaration_items มีคอลัมน์ export_tariff/customs_unit_code ไหม (sql/04)
let _itemExtra: boolean | null = null;
// cache: มีคอลัมน์ multi-item ไหม (description_eng_field/net_weight_unit_code/insurance/product_description_thai — sql/07)
let _itemMulti: boolean | null = null;
async function itemMultiEnabled(): Promise<boolean> {
  if (_itemMulti !== null) return _itemMulti;
  const sb = getClient();
  if (!sb) { _itemMulti = false; return false; }
  const { error } = await sb.from("declaration_items").select("description_eng_field").limit(1);
  _itemMulti = !error;
  return _itemMulti;
}
async function itemExtraEnabled(): Promise<boolean> {
  if (_itemExtra !== null) return _itemExtra;
  const sb = getClient();
  if (!sb) { _itemExtra = false; return false; }
  const { error } = await sb.from("declaration_items").select("export_tariff").limit(1);
  _itemExtra = !error;
  return _itemExtra;
}

async function insertItems(declId: string, items: Record<string, unknown>[]): Promise<void> {
  const sb = getClient();
  if (!sb) return;
  const hasExtra = await itemExtraEnabled();
  const hasMulti = await itemMultiEnabled();
  const hasJson = await extraFieldsEnabled("declaration_items");
  // ฟอร์มใหม่ส่ง key ของ registry (เช่น item_net_weight_kg → คอลัมน์ net_weight_kg)
  //   → แยกเป็นคอลัมน์จริง + extra_fields ก่อนประกอบแถว
  const splits = await Promise.all(items.map((it) => splitRecord(it, "item", ["line_no", "is_foc"])));
  const rows = items.map((it, i) => {
    const row: Record<string, unknown> = {
      declaration_id: declId,
      // ⚠ ไล่เลขลำดับใหม่เสมอตามลำดับที่ส่งมา — ไม่ใช้ line_no ที่ AI ให้มา
      //   AI เคยให้เลขซ้ำ (เช่น 1,2,2) แล้วรายการหายไปตอนเรียงลำดับ/แสดงผล
      line_no: i + 1,
      description_eng: it.description_eng,
      brand_name: it.brand_name,
      container_or_volume_qty: it.container_or_volume_qty,
      container_unit_code: it.container_unit_code,
      net_weight_kg: it.net_weight_kg,
      gross_weight_kg: it.gross_weight_kg,
      net_weight_ton: it.net_weight_ton,
      amount: it.amount,
      is_foc: it.is_foc,
    };
    if (hasExtra) {
      row.export_tariff = it.export_tariff ?? null;
      row.customs_unit_code = it.customs_unit_code ?? null;
    }
    if (hasMulti) {
      // multi-item: คำอธิบายอังกฤษอิสระต่อรายการ + หน่วย/ประกัน/คำอธิบายไทย ต่อรายการ
      row.description_eng_field = it.description_eng_field ?? null;
      row.net_weight_unit_code = it.net_weight_unit_code ?? null;
      row.insurance = it.insurance ?? null;
      row.product_description_thai = it.product_description_thai ?? null;
    }
    // ค่าที่มาจากฟอร์มใหม่ (key ของ registry) — เขียนทับเฉพาะคอลัมน์ที่ DB มีจริง
    const okCols = new Set<string>([
      "description_eng", "brand_name", "container_or_volume_qty", "container_unit_code",
      "net_weight_kg", "gross_weight_kg", "net_weight_ton", "amount", "is_foc",
      ...(hasExtra ? ["export_tariff", "customs_unit_code"] : []),
      ...(hasMulti ? ["description_eng_field", "net_weight_unit_code", "insurance", "product_description_thai"] : []),
    ]);
    for (const [c, v] of Object.entries(splits[i].columns)) {
      if (okCols.has(c)) row[c] = v ?? null;
    }
    // ช่อง Page 3 ที่ยังไม่มีคอลัมน์จริง (พิกัด/สิทธิ/ต้นกำเนิด/หมายเหตุ ฯลฯ)
    if (hasJson && Object.keys(splits[i].extra).length) row.extra_fields = splits[i].extra;
    return row;
  });
  const r = await sb.from("declaration_items").insert(rows);
  if (r.error) console.error("[supabase] insertItems error:", errMsg(r.error));
}

/** แทนที่ declaration_items ทั้งชุด (ลบเก่า → insert ใหม่) — สำหรับแก้รายการสินค้าจากหน้าเว็บ */
export async function replaceItems(declId: string, items: Record<string, unknown>[]): Promise<boolean> {
  const sb = getClient();
  if (!sb || !declId) return false;
  try {
    await sb.from("declaration_items").delete().eq("declaration_id", declId);
    if (Array.isArray(items) && items.length) await insertItems(declId, items);
    return true;
  } catch (err) {
    console.error("[supabase] replaceItems error:", errMsg(err));
    return false;
  }
}

/** ลบ declaration (+ items cascade) */
export async function deleteDeclaration(id: string): Promise<boolean> {
  const sb = getClient();
  if (!sb || !id) return false;
  try {
    await sb.from("declaration_items").delete().eq("declaration_id", id);
    const { error } = await sb.from("declarations").delete().eq("id", id);
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] deleteDeclaration error:", errMsg(err));
    return false;
  }
}

/** ตั้งสถานะ workflow ของใบขน (graceful — เงียบถ้ายังไม่มีคอลัมน์) */
export async function setDeclarationStatus(
  id: string,
  status: string,
  message?: string | null,
  jobId?: string | null,
): Promise<boolean> {
  const sb = getClient();
  if (!sb || !id) return false;
  if (!(await declarationStatusEnabled())) return false;
  try {
    const patch: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
    if (message !== undefined) patch.status_message = message;
    if (jobId !== undefined) patch.last_job_id = jobId;
    const { error } = await sb.from("declarations").update(patch).eq("id", id);
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] setDeclarationStatus error:", errMsg(err));
    return false;
  }
}

/**
 * สร้าง signed URL อายุสั้นสำหรับดาวน์โหลด (กรณี bucket เป็น private)
 * ถ้าทำไม่ได้ คืน public_url แทน
 */
export async function getDownloadUrl(
  storagePath: string,
  fallback: string | null,
): Promise<string | null> {
  const sb = getClient();
  if (!sb) return fallback;
  try {
    const { data, error } = await sb.storage
      .from(config.supabase.bucket)
      .createSignedUrl(storagePath, 3600);
    if (error || !data) return fallback;
    return data.signedUrl;
  } catch {
    return fallback;
  }
}

// ============================================================
//  Declarations insert (Get Email) — mirror GAS insertDeclaration_
//  กันซ้ำด้วย customer+invoice, insert items ต่อท้าย
// ============================================================
const DECL_COLUMNS = [
  "customer_name", "consignee_name", "buyer_country_code", "destination_country_code",
  "invoice_number", "invoice_date", "tax_payment_method_code", "vessel_name",
  "voyage_number", "etd", "release_port_code", "loading_port_code", "incoterms",
  "currency", "total_goods_amount", "freight_charge", "insurance_charge", "shipping_mark",
  "description_eng", "net_weight_kg", "gross_weight_kg", "net_weight_ton",
  "net_weight_unit_code", "container_or_volume_qty", "container_unit_code",
];
// คอลัมน์เพิ่มเติม (sql/04) — ใช้แบบ graceful: insert เฉพาะที่ DB มีจริง
const DECL_EXTRA_COLUMNS = [
  "export_tariff", "customs_unit_code", "freight_alloc", "transport_mode",
  "mawb", "hawb", "reference_no", "exdec_doc_type", "product_description_thai",
  "declaration_no",
];
// cache เซ็ตคอลัมน์ extra ที่มีจริงใน DB (null = ยังไม่ตรวจ)
let _extraCols: Set<string> | null = null;
async function availableExtraColumns(): Promise<Set<string>> {
  if (_extraCols) return _extraCols;
  const sb = getClient();
  _extraCols = new Set();
  if (!sb) return _extraCols;
  for (const col of DECL_EXTRA_COLUMNS) {
    const { error } = await sb.from("declarations").select(col).limit(1);
    if (!error) _extraCols.add(col);
  }
  if (_extraCols.size < DECL_EXTRA_COLUMNS.length) {
    console.warn(`[supabase] บางคอลัมน์ยังไม่มี — โปรดรัน sql/04_declarations_extra_fields.sql (มี ${_extraCols.size}/${DECL_EXTRA_COLUMNS.length})`);
  }
  return _extraCols;
}

// คอลัมน์ extra_fields (jsonb) — sql/11 · ใช้เก็บทุกช่อง DCTK ที่ยังไม่มีคอลัมน์จริง
//   graceful: ถ้ายังไม่ได้รัน sql/11 ระบบทำงานต่อได้ (แค่ไม่เก็บช่องใหม่)
const _extraJson: { [table: string]: boolean } = {};
export async function extraFieldsEnabled(table: "declarations" | "declaration_items"): Promise<boolean> {
  if (table in _extraJson) return _extraJson[table];
  const sb = getClient();
  if (!sb) { _extraJson[table] = false; return false; }
  const { error } = await sb.from(table).select("extra_fields").limit(1);
  _extraJson[table] = !error;
  if (error) console.warn(`[supabase] ${table}.extra_fields ยังไม่มี — โปรดรัน sql/11_extra_fields_and_masters.sql`);
  return _extraJson[table];
}

// คอลัมน์ field_modes (jsonb) — sql/11 · โหมดรายช่องที่คัดลอกมาจาก Master
let _fieldModesOk: boolean | null = null;
export async function fieldModesEnabled(): Promise<boolean> {
  if (_fieldModesOk !== null) return _fieldModesOk;
  const sb = getClient();
  if (!sb) { _fieldModesOk = false; return false; }
  const { error } = await sb.from("declarations").select("field_modes").limit(1);
  _fieldModesOk = !error;
  return _fieldModesOk;
}

// คอลัมน์ workflow (เพิ่มใน sql/03) — ใช้แบบ graceful: ถ้ายังไม่ได้รัน SQL ระบบยังทำงานได้
const STATUS_COLUMNS = ["status", "status_message", "last_job_id", "updated_at"];
// cache ว่าคอลัมน์ status มีจริงไหม (กันยิงซ้ำ) — null = ยังไม่ได้ตรวจ
let _statusColExists: boolean | null = null;

/** ตรวจครั้งเดียวว่า declarations มีคอลัมน์ status ไหม (รัน sql/03 แล้วหรือยัง) */
export async function declarationStatusEnabled(): Promise<boolean> {
  if (_statusColExists !== null) return _statusColExists;
  const sb = getClient();
  if (!sb) { _statusColExists = false; return false; }
  const { error } = await sb.from("declarations").select("status").limit(1);
  _statusColExists = !error;
  if (error) console.warn("[supabase] คอลัมน์ status ยังไม่มี — โปรดรัน sql/03_declarations_status.sql (ตอนนี้ใช้สถานะคำนวณชั่วคราว)");
  return _statusColExists;
}

/** คำนวณสถานะจากข้อมูล (ใช้เมื่อยังไม่มีคอลัมน์ status) */
function deriveStatus(r: Record<string, unknown>): string {
  // ไม่มีสถานะ "new" (ใหม่·ต้องตรวจ) — ทุกใบเริ่มที่ "ready" (พร้อมรัน) เสมอ
  //   สถานะที่ใช้: ready (พร้อมรัน) / queued / running / done (เสร็จ) / edited / error
  const s = r.status ? String(r.status) : "";
  if (!s || s === "new") return "ready";
  return s;
}

/** เช็คว่ามี declaration ของ customer+invoice อยู่แล้วไหม (กันซ้ำ) */
async function declarationExists(customer: string, invoice: string): Promise<boolean> {
  const sb = getClient();
  if (!sb || !customer || !invoice) return false;
  const { data } = await sb
    .from("declarations")
    .select("id")
    .eq("customer_name", customer)
    .eq("invoice_number", invoice)
    .limit(1);
  return !!(data && data.length);
}

/**
 * insert declaration + items (จาก Get Email) — คืน { inserted, skipped }
 * record มี _items?: [] แนบมาด้วย
 */

/**
 * เลือก Master ที่เหมาะกับใบนี้แล้วผสมค่าลงไป
 *
 * ลำดับการเลือก:
 *   1. Master ที่ผู้ใช้เลือกเองตอนอัปโหลด (templateId) — ชนะทุกอย่าง ไม่ต้องเดา
 *   2. จับคู่ 3 ระดับ: ลูกค้า → consignee → รหัสสินค้า (ตามที่ตกลงในที่ประชุม)
 *   3. Master ค่าเริ่มต้นของลูกค้า
 * โหมดรายช่องตัดสินว่าใช้ค่าไหน: 'master' ทับค่า AI · 'ai' เติมเฉพาะช่องว่าง · 'off' ไม่กรอก
 *
 * แยกออกมาเป็นฟังก์ชันเพราะเดิมโค้ดนี้ฝังอยู่ใน insertDeclaration ตัวเดียว
 * ซึ่ง "ไม่มีใครเรียก" → การอัปโหลดเอกสารจึงไม่เคยใช้ Master เลย
 */
export async function applyMasterToRecord(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
  customer: string,
  invoice: string,
  templateId?: string,
): Promise<{
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] };
  fieldModes?: { [k: string]: FieldMode };
  templateName?: string;
  /** ช่องที่เอกสารเขียนค่ามาไม่ตรงกับที่ Master ล็อกไว้ → ใช้ค่า Master (ให้ผู้ใช้ตรวจ) */
  masterNotes?: { key: string; label: string; from: string; to: string; itemLine: number }[];
  /** ช่องหัวใบที่ Master สั่งให้ AI ทำตามคำสั่ง (โหมด 'rule') — key ของ registry */
  rules?: { key: string; instruction: string }[];
  /** ช่องในรายการที่ Master สั่งให้ AI ทำตามคำสั่ง — idx = ลำดับรายการ (0 = รายการแรก) */
  itemRules?: { idx: number; key: string; instruction: string }[];
}> {
  const consigneeName = String(record.consignee_name ?? "");
  const destCountry = String(record.destination_country_code ?? record.dest_country_code ?? "");
  const productCodes = (record._items ?? [])
    .map((it) => String((it as Record<string, unknown>).description_eng ?? ""))
    .filter(Boolean);

  let tpl: DeclarationTemplate | null = null;
  if (templateId) {
    tpl = await getTemplate(templateId);
    if (tpl) console.log(`[master] ใช้ Master ที่ผู้ใช้เลือก: "${tpl.name}"`);
    else console.warn(`[master] ไม่พบ Master id=${templateId} — ถอยไปจับคู่อัตโนมัติ`);
  }
  if (!tpl) {
    tpl = (await templateLevelsEnabled())
      ? (await findBestTemplate(customer, consigneeName, productCodes, destCountry)) ?? (await getDefaultTemplate(customer))
      : await getDefaultTemplate(customer);
  }
  if (!tpl) {
    // ⚠ ไม่มี Master = ใบนี้จะขาดค่าที่ Master เก็บไว้ทั้งหมด (พิกัด ท่า รหัสสิทธิ หน่วย ชื่อไทย)
    //   ของเดิมเงียบสนิท — ผู้ใช้เห็นอีกทีตอน RPA กรอกไม่ผ่าน หรือใบขนออกมาผิด
    const all = await listTemplates(customer).catch(() => []);
    if (all.length) {
      console.warn(
        `[master] ⚠ ไม่พบ Master ที่เข้ากับใบนี้ (${customer}/${invoice || "-"} · ผู้รับ "${consigneeName || "-"}"` +
        `${destCountry ? " → " + destCountry : ""}) ทั้งที่ลูกค้ารายนี้มี Master อยู่ ${all.length} อัน — ` +
        `ใบจะขาดพิกัด/ท่า/รหัสสิทธิ ตรวจชื่อผู้รับกับชื่อสินค้าให้ตรงกับ Master ก่อนรัน`,
      );
    }
    return { record };
  }

  const cur = await rowToFields(record, "header");             // คอลัมน์ → key ของ registry
  // ใบจากเอกสาร: ค่าเฉพาะเที่ยวขนส่ง (เรือ วันที่ ยอด น้ำหนัก) ห้ามเติมจากค่าเก่าใน Master — ดู SHIPMENT_KEYS
  const applied = applyTemplate(tpl, cur, { includeItems: false, noFillKeys: SHIPMENT_KEYS });
  const split = await splitRecord(applied.record, "header");   // กลับเป็นคอลัมน์ + extra
  const out: Record<string, unknown> & { _items?: Record<string, unknown>[] } = {
    ...record,
    ...split.columns,
    extra_fields: { ...((record.extra_fields ?? {}) as object), ...split.extra },
  };
  // 📸 Master ตั้งแคปหน้าจอไว้เอง ("1" แคป / "0" ไม่แคป) → ส่งต่อให้ RPA ผ่าน extra_fields
  //   ไม่ได้ตั้ง = RPA ใช้ค่าที่ตั้งไว้ของลูกค้าเหมือนเดิม
  {
    const ef = out.extra_fields as Record<string, unknown>;
    const cap = String((tpl.header ?? {}).__capture ?? "").trim();
    if (cap === "1" || cap === "0") ef.__capture = cap; else delete ef.__capture;
  }
  // ── รายการสินค้า ────────────────────────────────────────────────────
  //   เดิมเป็นแบบ "ทั้งหมดหรือไม่เอาเลย": ถ้า AI อ่านรายการได้ ค่าของ Master จะไม่ถูกใช้เลย
  //   ซึ่งทำให้ พิกัดศุลกากร / หน่วย / รหัสสินค้า ที่ตั้งไว้ใน Master ไม่มีผลกับใบที่มาจากเอกสาร
  //   (ตรงข้ามกับที่ตกลงไว้ว่า "ของตายตัวต่อ consignee ให้มาจาก Master")
  //   → ผสมทีละช่องตามโหมด: master = ทับค่า AI · ai = เติมเฉพาะช่องว่าง · off = ไม่กรอก
  const tplItems = tpl.items ?? [];
  // ช่องในรายการที่ Master ตั้ง "AI ทำตามคำสั่ง" — คำสั่งอยู่ในแถว Master ที่จับคู่ได้ (แต่ละแถวสั่งต่างกันได้)
  const itemRules: { idx: number; key: string; instruction: string }[] = [];
  const masterNotes: { key: string; label: string; from: string; to: string; itemLine: number }[] = [];
  if (!(record._items?.length)) {
    if (tplItems.length) out._items = tplItems.map((it) => ({ ...it }));
  } else if (tplItems.length) {
    const aiItems = record._items as Record<string, unknown>[];
    const labels = new Map((await loadRegistry()).filter((f) => f.scope === "item").map((f) => [f.key, f.label]));
    // ลูกค้าที่ใบกำกับพิมพ์พิกัดคนละ 6 หลักกับที่ชิปปิ้งยื่นจริง "เป็นปกติ" → ไม่เทียบพิกัด (preset __tariff_check = off)
    //   COCOS: ใบกำกับ 2009.89.90 ทุกใบ แต่ยื่นจริง 2009.11.00 ทุกรายการ (15/15 รายการที่ยื่นแล้ว) — DCTK ไม่มี 2009.89.90
    const tariffCheckOff = /^(off|0|false|no)$/i.test((await customerPreset(customer, "__tariff_check")).trim());
    out._items = await Promise.all(aiItems.map(async (aiIt, i) => {
      // จับคู่แถวใน Master ด้วย "ชื่อสินค้า" ไม่ใช่ "ลำดับที่"
      //   ชิปเมนต์แต่ละครั้งมีสินค้าไม่เหมือนกันและไม่เรียงเหมือนกัน
      //   (เจอจริง CTN2649: เอกสารมี น้ำมะพร้าว → ครีมสมูทตี้ → ตัวอย่าง
      //    แต่ Master เรียง น้ำมะพร้าว250 → น้ำมะพร้าว500 → ครีม → ตัวอย่าง ×2
      //    จับคู่ตามลำดับแล้วได้ชื่อสินค้าของแถวอื่นมาทับ ผิดทั้งใบ)
      const raw = pickMasterItem(aiIt, tplItems);
      // ระดับรายการเอาเฉพาะช่องโหมด "ใช้ค่า Master" เท่านั้น — ไม่เติมช่องว่างจาก Master
      //   เพราะช่องที่ว่างในรายการมักเป็นยอดเงิน/ปริมาณของชิปเมนต์นั้น
      //   ถ้าเอาค่าเก่ามาเติม จะได้ยอดที่ไม่ตรงกับหัวใบ แล้ว DCTK ตีกลับตอนกระทบยอด
      //   (เจอจริง: ค่าระวางหัวใบ 140 แต่รายการกลายเป็น 260 ของใบต้นแบบ)
      const base: Record<string, unknown> = {};
      for (const k of Object.keys(raw)) {
        if (tpl.field_modes?.[k] === "rule") {
          const ins = String((raw as Record<string, unknown>)[k] ?? "").trim();
          if (ins) itemRules.push({ idx: i, key: k, instruction: ins });
          continue;
        }
        // ⚠ effectiveMode() เดาโหมดปริยายจาก tpl.header — ใช้กับช่อง "ในรายการ" ไม่ได้
        //   เพราะค่าของรายการอยู่ใน tpl.items ไม่ใช่ header → จะได้ 'ai' หมดแล้วไม่มีอะไรผ่านเลย
        //   ที่ถูกคือ: ตั้งไว้ชัดเจนก็ใช้ตามนั้น · ไม่ได้ตั้งแต่รายการมีค่า = "ใช้ค่า Master"
        const set = tpl.field_modes?.[k];
        // 'rule' (AI ทำตามคำสั่ง) ใช้ได้เฉพาะช่องหัวใบ — ในรายการถือเป็น "อ่านจากเอกสาร" ห้ามเอาคำสั่งมาเป็นค่า
        const mode = (set === "master" || set === "ai" || set === "off")
          ? set
          : (String((raw as Record<string, unknown>)[k] ?? "").trim() ? "master" : "ai");
        if (mode === "master") base[k] = (raw as Record<string, unknown>)[k];
      }
      const cur = await rowToFields(aiIt, "item");
      const merged = applyTemplate({ ...tpl, header: base }, cur, { includeItems: false });
      const sp = await splitRecord(merged.record, "item", ["line_no", "is_foc"]);
      const outIt: Record<string, unknown> = {
        ...aiIt,
        ...sp.columns,
        extra_fields: { ...((aiIt.extra_fields ?? {}) as object), ...sp.extra },
      };
      // ⚠ AI ส่งช่องเสริม (พิกัด/รหัสสถิติ ฯลฯ) มาที่ระดับบนของรายการ — ตอนบันทึกค่าระดับบนชนะ extra_fields
      //   ช่องที่ Master ล็อกไว้จึงโดนค่าจากเอกสารทับเงียบ ๆ
      //   เจอจริง COCOS CTN2663: Master 000020091100 แต่ใบได้ 000020098990 จากใบกำกับ → DCTK หาพิกัดไม่เจอ
      //   → เอกสารเขียนค่ามา = ใช้ค่า Master + บันทึกคำเตือนให้ผู้ใช้ตรวจ
      //   → AI ตอบว่าง = คงไว้แบบเดิม (DCTK เติมเองจากคลังสินค้า ซึ่งเป็นค่าที่ยื่นจริงอยู่ทุกวันนี้
      //     ตรวจกับ PDF ใบขน 55 ใบแล้ว 1 พ.ย.: Master บางราย เช่น THANAKORN KPV/ALF/VSI ไม่ตรงกับที่ยื่นจริง)
      // สินค้านี้ไม่ตรงกับแถวไหนใน Master (ระบบหยิบแถวแรกมาแทน) → ไม่เอาค่าของสินค้าอื่นมาทับค่าจากเอกสาร
      const sameProduct = masterItemMatches(aiIt, tplItems, raw as Record<string, unknown>);
      for (const k of Object.keys(base)) {
        if (!sameProduct) break;
        if (!(k in sp.extra) || !(k in aiIt)) continue;
        const docVal = String(aiIt[k] ?? "").trim();
        if (!docVal) continue;
        delete outIt[k];
        const mv = String(sp.extra[k] ?? "").trim();
        const digits = (s: string) => s.replace(/[^0-9A-Z]/gi, "").toUpperCase();
        // พิกัด: เทียบแค่ 6 หลักแรก (HS สากล) — ใบกำกับพิมพ์แค่ 6 หลัก ส่วน 2 หลักท้ายชิปปิ้งเลือกเอง
        //   ต่างกันที่ 6 หลัก = คนละสินค้าจริง → เตือน · ตรงกัน = Master ถูก ไม่ต้องเตือน (user สั่ง 21 พ.ย.)
        //   เจอจริง WIS 16(D)/2026: ใบกำกับ 1507.90 (บริสุทธิ์) แต่ Master ตอนนั้นให้ 15071000 (ดิบ) → ยื่นผิดสินค้า
        //   เดิมเทียบทั้งก้อน ("000000150790" vs "000015079090") → เตือนทุกใบแม้ Master ถูก จนคนชินกดข้าม
        if (k === "tariff_code") {
          if (mv && !tariffCheckOff && hsDiffers(docVal, mv)) {
            masterNotes.push({ key: k, label: labels.get(k) ?? k, from: docVal, to: mv, itemLine: i + 1 });
          }
          continue;
        }
        if (mv && digits(docVal) !== digits(mv) && !digits(mv).endsWith(digits(docVal))) {
          masterNotes.push({ key: k, label: labels.get(k) ?? k, from: docVal, to: mv, itemLine: i + 1 });
        }
      }
      return outIt;
    }));
    console.log(`[master] ผสมค่าจาก Master ลงรายการสินค้า ${aiItems.length} รายการ`);
  }
  const changed = applied.overridden.length + applied.filled.length;
  if (changed) {
    console.log(`[master] ใช้ Master "${tpl.name}" กับ ${customer}/${invoice} — ทับ ${applied.overridden.length} · เติม ${applied.filled.length} ช่อง`);
  }
  for (const n of masterNotes) {
    console.log(`[master] ⚠ รายการ ${n.itemLine}: ${n.label} เอกสารเขียน "${n.from}" → ใช้ "${n.to}" ตาม Master`);
  }
  return { record: out, fieldModes: applied.fieldModes, templateName: tpl.name, masterNotes, rules: applied.rules, itemRules };
}

export async function insertDeclaration(
  record: Record<string, unknown> & { _items?: Record<string, unknown>[] },
): Promise<{ inserted: boolean; reason?: string; id?: string }> {
  const sb = getClient();
  if (!sb) return { inserted: false, reason: "supabase ปิด" };
  const customer = String(record.customer_name ?? "");
  const invoice = String(record.invoice_number ?? "");
  if (await declarationExists(customer, invoice)) {
    return { inserted: false, reason: "ซ้ำ (customer+invoice มีอยู่แล้ว)" };
  }
  try {
    // ── ผสม Master ที่ตั้งเป็นค่าเริ่มต้นของลูกค้า (ถ้ามี) ──────────────
    //   โหมดรายช่องตัดสินว่าใช้ค่าไหน: 'master' ทับค่า AI · 'ai' เติมเฉพาะช่องว่าง · 'off' ไม่กรอก
    let rec: Record<string, unknown> & { _items?: Record<string, unknown>[] } = record;
    const applied = await applyMasterToRecord(record, customer, invoice);
    let fieldModes = applied.fieldModes;
    rec = applied.record;

    // ── กระทบยอด/จัดรูปรายการ เหมือนทางอัปโหลดเอกสาร ────────────────
    //   เดิมทางนี้ (Get Email) ข้ามไปทั้งชุด ใบที่มาจากอีเมลจึงไม่ได้กระทบยอด
    //   จำนวนหีบห่อ/น้ำหนัก และรายการยังติดสกุลเงินของ Master → DCTK ตีกลับหน้า 3
    reconcilePackageCount(rec, await packageFromItems(customer), await customerPreset(customer, "__package_alloc"));
    const weightWarnings = reconcileWeights(rec);
    reconcileItemAmounts(rec, await extraAmountAlloc(customer));
    normalizeItemText(rec, await customerPreset(customer, "__product_code_from"),
      /^(1|true|yes)$/i.test(await customerPreset(customer, "__skip_product_catalog")),
      (await customerPreset(customer, "__item_text_mode")) === "plain",
      /^(off|0|false|no)$/i.test((await customerPreset(customer, "__eng_desc_prefix")).trim()));
    reconcileTotalQuantity(rec);

    const payload: Record<string, unknown> = {};
    for (const col of DECL_COLUMNS) payload[col] = rec[col] ?? null;
    // extra columns — ใส่เฉพาะที่ DB มีจริง (graceful)
    const extra = await availableExtraColumns();
    for (const col of extra) if (rec[col] != null) payload[col] = rec[col];
    // ช่องที่ยังไม่มีคอลัมน์จริง → extra_fields jsonb
    const extraJson = (rec.extra_fields ?? {}) as Record<string, unknown>;
    if (Object.keys(extraJson).length && (await extraFieldsEnabled("declarations"))) {
      payload.extra_fields = extraJson;
    }
    if (fieldModes && Object.keys(fieldModes).length && (await fieldModesEnabled())) {
      payload.field_modes = fieldModes;
    }
    payload.source = "get-email";
    payload.doc_status = false;
    if (weightWarnings.length) payload.status_message = `⚠ ${weightWarnings.join(" · ")}`;
    // ไม่ใช้ "new" — ทุกใบเริ่มที่ "ready" (พร้อมรัน) เสมอ
    if (await declarationStatusEnabled()) {
      payload.status = "ready";
      payload.updated_at = new Date().toISOString();
    }

    const ins = await sb.from("declarations").insert(payload).select("id").single();
    if (ins.error) throw ins.error;
    const declId = ins.data?.id as string;

    const items = rec._items ?? [];
    if (declId && items.length) await insertItems(declId, items);
    return { inserted: true, id: declId };
  } catch (err) {
    console.error("[supabase] insertDeclaration error:", errMsg(err));
    return { inserted: false, reason: errMsg(err) };
  }
}

/** แก้ไข declaration (จากหน้า preview) — รับเฉพาะคอลัมน์ที่อนุญาต */
export async function updateDeclaration(
  id: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const sb = getClient();
  if (!sb || !id) return false;
  // อนุญาตแก้เฉพาะคอลัมน์ใน declarations + extra + status (กันยิง field มั่ว)
  const extra = await availableExtraColumns();
  const allowed = new Set([...DECL_COLUMNS, ...extra, "status", "status_message"]);
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (allowed.has(k)) clean[k] = v === "" ? null : v;
  }
  // ฟอร์มใหม่: key ของ registry → คอลัมน์จริง + ช่องที่ไม่มีคอลัมน์ → extra_fields
  const split = await splitRecord(patch, "header");
  for (const [c, v] of Object.entries(split.columns)) {
    if (allowed.has(c)) clean[c] = v === "" ? null : v;
  }
  if (Object.keys(split.extra).length && (await extraFieldsEnabled("declarations"))) {
    // merge กับของเดิม (ฟอร์มอาจส่งมาบางส่วน — ห้ามล้างช่องอื่นที่ไม่ได้แก้)
    const cur = await sb.from("declarations").select("extra_fields").eq("id", id).maybeSingle();
    const before = (cur.data?.extra_fields ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...before };
    for (const [k, v] of Object.entries(split.extra)) {
      if (v === "" || v === null || v === undefined) delete merged[k];  // ล้างค่า = ลบ key
      else merged[k] = v;
    }
    clean.extra_fields = merged;
  }
  if (!Object.keys(clean).length) return false;
  // ถ้าไม่มีคอลัมน์ status → ตัดออกกัน error
  if (!(await declarationStatusEnabled())) {
    delete clean.status; delete clean.status_message;
    if (!Object.keys(clean).length) return false;
  } else {
    clean.updated_at = new Date().toISOString();
  }
  try {
    const { error } = await sb.from("declarations").update(clean).eq("id", id);
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] updateDeclaration error:", errMsg(err));
    return false;
  }
}

/** เช็ค sender อยู่ใน allowlist (email_rules) ไหม */
export async function isSenderAllowed(email: string): Promise<boolean> {
  const sb = getClient();
  if (!sb || !email) return false;
  const { data } = await sb
    .from("email_rules")
    .select("sender")
    .ilike("sender", email)
    .limit(1);
  return !!(data && data.length);
}

/** ดึง allowlist senders ทั้งหมด (สำหรับ build Gmail query) */
export async function getAllowlistSenders(): Promise<string[]> {
  const sb = getClient();
  if (!sb) return [];
  const { data } = await sb.from("email_rules").select("sender");
  return (data ?? []).map((r) => r.sender).filter(Boolean);
}

// ============================================================
//  Job queue (Phase C) — web enqueue งาน, worker (VM) มาหยิบทำ
// ============================================================
export type JobType = "rpa_import" | "get_email" | "rpa_edit" | "rpa_print" | "rpa_capture";
export type JobStatus = "pending" | "processing" | "done" | "error" | "cancel";

export interface JobRow {
  id: string;
  type: JobType;
  status: JobStatus;
  payload: Record<string, unknown>;
  dry_run: boolean;
  triggered_by: string | null;
  trigger_source: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
  claimed_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
}

export interface JobLogRow {
  id: number;
  job_id: string;
  kind: string;
  payload: unknown;
  created_at: string;
}

/** สร้างงานใหม่ลงคิว — คืน job id (null ถ้า Supabase ปิด) */
export async function enqueueJob(
  type: JobType,
  payload: Record<string, unknown>,
  opts: { dryRun?: boolean; triggeredBy?: string | null; triggerSource?: string } = {},
): Promise<string | null> {
  const sb = getClient();
  if (!sb) return null;
  try {
    const { data, error } = await sb
      .from("job_queue")
      .insert({
        type,
        payload,
        dry_run: !!opts.dryRun,
        // ต้องเป็น uuid ของผู้ใช้จริง — โหมดทดสอบที่ปิดล็อกอินใช้ "dev" ซึ่งฐานข้อมูลไม่รับ ทั้งงานจะเข้าคิวไม่ได้
        triggered_by: /^[0-9a-f-]{36}$/i.test(String(opts.triggeredBy ?? "")) ? opts.triggeredBy : null,
        trigger_source: opts.triggerSource ?? "manual",
      })
      .select("id")
      .single();
    if (error) throw error;
    return (data?.id as string) ?? null;
  } catch (err) {
    console.error("[supabase] enqueueJob error:", errMsg(err));
    return null;
  }
}

/** สั่งยกเลิกงาน (worker จะหยุดก่อนแถวถัดไป) — ตั้ง status=cancel เฉพาะที่ยัง pending/processing */
export async function cancelActiveJobs(type?: JobType): Promise<number> {
  const sb = getClient();
  if (!sb) return 0;
  try {
    let q = sb
      .from("job_queue")
      .update({ status: "cancel" })
      .in("status", ["pending", "processing"]);
    if (type) q = q.eq("type", type);
    const { data, error } = await q.select("id");
    if (error) throw error;
    return (data ?? []).length;
  } catch (err) {
    console.error("[supabase] cancelActiveJobs error:", errMsg(err));
    return 0;
  }
}

/**
 * ยกเลิกงานเดียว (ปุ่ม "ยกเลิก" บนเว็บ)
 *   pending    → worker จะไม่หยิบไปทำเลย
 *   processing → worker เห็นภายใน ~2 วินาที แล้วหยุดที่จุดหยุดได้ถัดไป
 * @return สถานะ "ก่อน" ยกเลิก (null = ไม่พบ / จบไปแล้ว ยกเลิกไม่ได้)
 */
export async function cancelJob(jobId: string): Promise<{ was: string; job: JobRow } | null> {
  const sb = getClient();
  if (!sb || !jobId) return null;
  try {
    const job = await getJob(jobId);
    if (!job || !["pending", "processing"].includes(job.status)) return null;
    const { data, error } = await sb
      .from("job_queue")
      .update({ status: "cancel" })
      .eq("id", jobId)
      .in("status", ["pending", "processing"])
      .select("id");
    if (error) throw error;
    if (!(data ?? []).length) return null;
    return { was: job.status, job };
  } catch (err) {
    console.error("[supabase] cancelJob error:", errMsg(err));
    return null;
  }
}

/** อ่านรายการงานล่าสุด (history) */
export async function listJobs(limit = 30, type?: JobType): Promise<JobRow[]> {
  const sb = getClient();
  if (!sb) return [];
  try {
    let q = sb.from("job_queue").select("*").order("created_at", { ascending: false }).limit(limit);
    if (type) q = q.eq("type", type);
    const { data, error } = await q;
    if (error) throw error;
    return (data ?? []) as JobRow[];
  } catch (err) {
    console.error("[supabase] listJobs error:", errMsg(err));
    return [];
  }
}

/** อ่านงานล่าสุด 1 งานตาม type (เช่น get_email สำหรับหน้าสถานะ) */
export async function latestJob(type: JobType): Promise<JobRow | null> {
  const jobs = await listJobs(1, type);
  return jobs[0] ?? null;
}

/** อ่าน job เดียวตาม id */
export async function getJob(id: string): Promise<JobRow | null> {
  const sb = getClient();
  if (!sb) return null;
  try {
    const { data, error } = await sb.from("job_queue").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return (data as JobRow) ?? null;
  } catch (err) {
    console.error("[supabase] getJob error:", errMsg(err));
    return null;
  }
}

/** อ่าน log ของงาน (replay) — id > afterId สำหรับ polling แบบเพิ่ม */
export async function getJobLogs(jobId: string, afterId = 0): Promise<JobLogRow[]> {
  const sb = getClient();
  if (!sb) return [];
  try {
    const { data, error } = await sb
      .from("job_logs")
      .select("*")
      .eq("job_id", jobId)
      .gt("id", afterId)
      .order("id", { ascending: true });
    if (error) throw error;
    return (data ?? []) as JobLogRow[];
  } catch (err) {
    console.error("[supabase] getJobLogs error:", errMsg(err));
    return [];
  }
}

/** subscribe Realtime: log ใหม่ของงาน (คืนฟังก์ชัน unsubscribe) */
export function subscribeJobLogs(
  onLog: (row: JobLogRow) => void,
  onJobChange?: (row: JobRow) => void,
): () => void {
  const sb = getClient();
  if (!sb) return () => {};
  const ch = sb
    .channel("job-stream")
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "job_logs" },
      (payload) => onLog(payload.new as JobLogRow),
    );
  if (onJobChange) {
    ch.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "job_queue" },
      (payload) => onJobChange(payload.new as JobRow),
    );
  }
  ch.subscribe();
  return () => {
    sb.removeChannel(ch);
  };
}

// ============================================================
//  Master ข้อมูล (declaration_templates) — sql/11
//  ชุดค่าตั้งต้นที่บันทึกไว้ ใช้สร้างใบใหม่ / เติมช่องว่างให้ใบที่มาจากอีเมล
//  field_modes = โหมดรายช่อง:
//    'master' ใช้ค่าใน Master เสมอ (ทับค่าที่ AI สกัดมา)
//    'ai'     ปล่อยให้ AI สกัด — Master เติมให้เฉพาะตอนที่ AI ไม่ได้ค่า
//    'off'    ไม่กรอกช่องนี้
// ============================================================
export type FieldMode = "master" | "ai" | "off" | "rule";

export interface DeclarationTemplate {
  id?: string;
  /** ชื่ออัตโนมัติจากผู้รับ+สินค้า (ใช้อ้างอิง/ค้นหา) */
  name: string;
  /** ชื่อที่ผู้ใช้ตั้งเอง — ใช้แสดงแทน name ถ้ามี (sql/13) */
  label?: string | null;
  customer_name: string;
  description?: string | null;
  /** ระดับ 2 — consignee ที่ Master นี้ใช้ได้ (ว่าง = ทุกราย) */
  consignee_names?: string[];
  /** ระดับ 3 — รหัสสินค้าที่ Master นี้ใช้ได้ (ว่าง = ทุกสินค้า) */
  product_codes?: string[];
  /** ลำดับความสำคัญเมื่อคะแนนเท่ากัน */
  priority?: number;
  source?: Record<string, unknown>;
  header: Record<string, unknown>;
  items: Record<string, unknown>[];
  field_modes: { [key: string]: FieldMode };
  is_default: boolean;
  created_at?: string;
  updated_at?: string;
}

let _templatesOk: boolean | null = null;
/** ตารางคลัง Master มีจริงไหม (รัน sql/11 แล้วหรือยัง) */
export async function templatesEnabled(): Promise<boolean> {
  if (_templatesOk !== null) return _templatesOk;
  const sb = getClient();
  if (!sb) { _templatesOk = false; return false; }
  const { error } = await sb.from("declaration_templates").select("id").limit(1);
  _templatesOk = !error;
  if (error) console.warn("[supabase] ยังไม่มีตาราง declaration_templates — โปรดรัน sql/11_extra_fields_and_masters.sql");
  return _templatesOk;
}

export async function listTemplates(customer?: string): Promise<DeclarationTemplate[]> {
  const sb = getClient();
  if (!sb || !(await templatesEnabled())) return [];
  try {
    let q = sb.from("declaration_templates").select("*").order("updated_at", { ascending: false });
    if (customer) q = q.eq("customer_name", customer);
    const { data, error } = await q;
    if (error) throw error;
    return (data ?? []) as DeclarationTemplate[];
  } catch (err) {
    console.error("[supabase] listTemplates error:", errMsg(err));
    return [];
  }
}

export async function getTemplate(id: string): Promise<DeclarationTemplate | null> {
  const sb = getClient();
  if (!sb || !id || !(await templatesEnabled())) return null;
  try {
    const { data, error } = await sb.from("declaration_templates").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return (data ?? null) as DeclarationTemplate | null;
  } catch (err) {
    console.error("[supabase] getTemplate error:", errMsg(err));
    return null;
  }
}

/** Master ที่ตั้งเป็นค่าเริ่มต้นของลูกค้า (ใช้เติมใบที่มาจากอีเมลอัตโนมัติ) */
export async function getDefaultTemplate(customer: string): Promise<DeclarationTemplate | null> {
  const sb = getClient();
  if (!sb || !customer || !(await templatesEnabled())) return null;
  try {
    const { data, error } = await sb.from("declaration_templates").select("*")
      .eq("customer_name", customer).eq("is_default", true).maybeSingle();
    if (error) throw error;
    return (data ?? null) as DeclarationTemplate | null;
  } catch (err) {
    console.error("[supabase] getDefaultTemplate error:", errMsg(err));
    return null;
  }
}

/** สร้าง/แก้ Master — ส่ง id มา = แก้ของเดิม, ไม่ส่ง = สร้างใหม่ */
export async function saveTemplate(
  t: Partial<DeclarationTemplate> & { name: string },
  userId?: string | null,
): Promise<DeclarationTemplate | null> {
  const sb = getClient();
  if (!sb || !(await templatesEnabled())) return null;
  const payload: Record<string, unknown> = {
    name: t.name,
    customer_name: t.customer_name ?? "",
    description: t.description ?? null,
    header: t.header ?? {},
    items: t.items ?? [],
    field_modes: t.field_modes ?? {},
    is_default: !!t.is_default,
  };
  // ฟิลด์ 3 ระดับ (sql/12) — ใส่เฉพาะเมื่อ DB มีคอลัมน์แล้ว กันพังถ้ายังไม่ได้รัน
  if (await templateLevelsEnabled()) {
    payload.consignee_names = (t.consignee_names ?? []).map((x) => String(x).trim()).filter(Boolean);
    payload.product_codes = (t.product_codes ?? []).map((x) => String(x).trim()).filter(Boolean);
    payload.priority = Number(t.priority ?? 0);
    if (t.source) payload.source = t.source;
  }
  // ชื่อที่ผู้ใช้ตั้งเอง — ใส่เฉพาะเมื่อ DB มีคอลัมน์แล้ว (กันพังถ้ายังไม่ได้รัน sql/13)
  if (await templateLabelEnabled()) payload.label = (t.label ?? "").toString().trim() || null;
  try {
    // 1 ลูกค้ามี default ได้อันเดียว → ปลด default เดิมก่อน (unique index จะไม่ให้ insert ซ้อน)
    if (payload.is_default && payload.customer_name) {
      let clear = sb.from("declaration_templates").update({ is_default: false })
        .eq("customer_name", payload.customer_name).eq("is_default", true);
      if (t.id) clear = clear.neq("id", t.id);
      await clear;
    }
    if (t.id) {
      const { data, error } = await sb.from("declaration_templates")
        .update(payload).eq("id", t.id).select().single();
      if (error) throw error;
      return data as DeclarationTemplate;
    }
    payload.created_by = userId ?? null;
    const { data, error } = await sb.from("declaration_templates")
      .insert(payload).select().single();
    if (error) throw error;
    return data as DeclarationTemplate;
  } catch (err) {
    console.error("[supabase] saveTemplate error:", errMsg(err));
    return null;
  }
}


let _tplLevels: boolean | null = null;
/** ตาราง Master มีคอลัมน์ 3 ระดับแล้วไหม (รัน sql/12 หรือยัง) */
let _tplLabel: boolean | null = null;
/** DB มีคอลัมน์ชื่อที่ผู้ใช้ตั้งเองแล้วหรือยัง (sql/13) */
export async function templateLabelEnabled(): Promise<boolean> {
  if (_tplLabel !== null) return _tplLabel;
  const sb = getClient();
  if (!sb) { _tplLabel = false; return false; }
  const { error } = await sb.from("declaration_templates").select("label").limit(1);
  _tplLabel = !error;
  if (error) console.warn("[supabase] Master ยังไม่มีคอลัมน์ชื่อที่ตั้งเอง — โปรดรัน sql/13_master_label.sql");
  return _tplLabel;
}

export async function templateLevelsEnabled(): Promise<boolean> {
  if (_tplLevels !== null) return _tplLevels;
  const sb = getClient();
  if (!sb) { _tplLevels = false; return false; }
  const { error } = await sb.from("declaration_templates").select("consignee_names").limit(1);
  _tplLevels = !error;
  if (error) console.warn("[supabase] Master ยังไม่มีคอลัมน์ 3 ระดับ — โปรดรัน sql/12_master_3_levels.sql");
  return _tplLevels;
}

/**
 * เลือก Master ที่ "ตรงที่สุด" สำหรับใบนี้ — ตามที่ตกลงในที่ประชุม (3 ระดับ)
 *   คะแนน = ตรงรหัสสินค้า ×4 + ตรง consignee ×2 + เป็นค่าเริ่มต้น ×1 + priority
 *   ไม่ตรงเลยและไม่ใช่ค่าเริ่มต้น = ไม่เอา (กัน Master ของ consignee อื่นมาใช้ผิด)
 */
export function scoreTemplate(
  t: DeclarationTemplate,
  consignee: string,
  productCodes: string[],
  destCountry = "",
): number | null {
  const norm = (s: unknown) => String(s ?? "").trim().toUpperCase();
  const cons = norm(consignee);
  const prods = new Set(productCodes.map(norm).filter(Boolean));
  const tCons = (t.consignee_names ?? []).map(norm).filter(Boolean);
  const tProds = (t.product_codes ?? []).map(norm).filter(Boolean);

  // เทียบชื่อผู้รับสินค้าแบบ "ผ่อนปรน" — AI อ่านชื่อมาสั้น/ยาวกว่าที่บันทึกไว้ได้
  //   (เจอจริง: Master เก็บ "AL ACCAD DEPARTMENT STORE OWNED BY ORGANIC F AND C"
  //    แต่ในเอกสารเขียนแค่ "AL ACCAD DEPARTMENT STORE" → เทียบเป๊ะแล้วไม่ตรง Master ถูกทิ้ง)
  //   ยังไม่เดาสุ่ม: ต้องมีฝ่ายหนึ่งเป็นส่วนขึ้นต้นของอีกฝ่าย และยาวพอที่จะไม่บังเอิญ
  const consHit = (a: string, b: string) => {
    if (a === b) return true;
    if (a.length >= 8 && b.length >= 8 && (a.startsWith(b) || b.startsWith(a))) return true;
    // สะกดต่างกันเล็กน้อย — ชื่อที่พิมพ์ไว้ใน DCTK กับในใบกำกับไม่ตรงกันเสมอไป
    //   (เจอจริง: ใบกำกับ "NORTH CONTINENTAL…" แต่ใน DCTK พิมพ์ "NORTH CONTINENTIAL…")
    //   เกณฑ์เข้ม: ต้องขึ้นต้นด้วยคำเดียวกัน และคำส่วนใหญ่ต้องตรงกัน
    const tok = (x: string) => x.replace(/[^A-Z0-9ก-๙ ]/g, " ").split(/\s+/).filter(Boolean);
    const A = tok(a), B = tok(b);
    if (A.length < 2 || B.length < 2 || A[0] !== B[0]) return false;
    const setB = new Set(B);
    const hit = A.filter((w) => setB.has(w)).length;
    return hit / Math.min(A.length, B.length) >= 0.8;
  };

  // null = Master ไม่ได้ระบุระดับนี้ → ใช้ได้กับทุกค่า
  const consMatch = tCons.length ? (!!cons && tCons.some((c) => consHit(c, cons))) : null;

  // ชื่อสินค้าเทียบเป๊ะไม่ได้ — ชื่อที่ลงทะเบียนใน DCTK กับที่เขียนในใบกำกับคนละแบบเสมอ
  //   DCTK "REFINED BLEACHED"        ↔ ใบกำกับ "REFINED BLEACHED DEODORIZED SOYBEAN OIL (RBDSBO)"
  //   DCTK "FROZEN COCONUT WATER"    ↔ ใบกำกับ "100% Raw Coconut Water by Mono 470ml"
  //   → ให้คะแนนความใกล้เคียงด้วยคำที่ใช้ร่วมกัน แทนการเทียบตัวอักษร
  //   วัดแบบ "คำที่ตรงกัน ÷ จำนวนคำของฝั่งที่สั้นกว่า" เพราะฝั่ง DCTK มักสั้นกว่ามาก
  const words = (s: string) =>
    new Set(s.replace(/[^A-Z0-9ก-๙ ]/g, " ").split(/\s+/).filter((w) => w.length >= 2));
  const similarity = (a: string, b: string): number => {
    const A = words(a), B = words(b);
    if (!A.size || !B.size) return 0;
    let hit = 0;
    for (const w of A) if (B.has(w)) hit++;
    return hit / Math.min(A.size, B.size);
  };
  const prodSim = tProds.length && prods.size
    ? Math.max(...tProds.map((p) => Math.max(...[...prods].map((q) => similarity(p, q)))))
    : null;
  // คำค้นสั้นกว่า "ตรงเป๊ะ" กับคำค้นยาวกว่าที่มีคำสั้นนั้นครอบคลุมอยู่ทั้งหมด จะได้คะแนน similarity() เท่ากัน (1.0)
  //   เพราะสูตรหารด้วยฝั่งที่สั้นกว่าเสมอ — แยกไม่ออกว่า Master ไหนตรงกว่ากัน
  //   (เจอจริง THANAKORN MEK: AI อ่าน "SOYBEAN LECITHIN" ตรง Master "MEK / SOYBEAN LECITHIN" พอดี
  //    แต่ไปเสมอกับ Master "MEK / SOYBEAN LECITHIN (COOK LECI-MAX)" เพราะคำ 2 คำแรกอยู่ในนั้นครบ)
  //   → ถ้ามีคู่ไหน "คำชุดเดียวกันเป๊ะ" (ไม่ใช่แค่ครอบคลุม) ให้คะแนนสูงกว่าเคสครอบคลุมเฉย ๆ เสมอ
  const prodExact = tProds.length && prods.size
    ? tProds.some((p) => {
        const A = words(p);
        return [...prods].some((q) => {
          const B = words(q);
          return A.size > 0 && A.size === B.size && [...A].every((w) => B.has(w));
        });
      })
    : false;

  // ผู้รับสินค้าระบุไว้แล้วไม่ตรง → ใช้ Master นี้ไม่ได้ (ชื่อผู้รับเชื่อถือได้)
  if (consMatch === false) return null;
  // สินค้าคนละอย่างชัดเจน (แทบไม่มีคำร่วมกันเลย) → ไม่ใช้
  //   กันเคสผู้รับรายเดียวซื้อหลายสินค้า แล้วเอา Master ของสินค้าอื่นมาใส่พิกัดผิด
  //   ⚠ ยกเว้นเมื่อ "ชื่อผู้รับตรง" — ชื่อสินค้าที่ AI อ่านมาไม่แน่นอนพอจะใช้ตัดทิ้ง
  //     (เจอจริง DE HEUS: ใบกำกับเขียน "RAW MATERIAL FOR ANIMAL FEED SOYBEAN MEAL"
  //      บางรอบ AI ส่งมาแค่ "RAW MATERIAL FOR ANIMAL FEED" → ไม่มีคำร่วมกับ "SOYBEAN MEAL"
  //      แล้ว Master ของผู้รับรายนั้นถูกทิ้งเงียบ ๆ ใบขนเลยขาดพิกัด/ท่า/รหัสสิทธิทั้งใบ)
  //     ผู้รับตรงแต่สินค้าไม่ตรง = ให้คะแนนต่ำไว้ ถ้ามี Master อื่นของผู้รับรายเดียวกัน
  //     ที่สินค้าตรงกว่า อันนั้นจะชนะเอง
  if (prodSim !== null && prodSim < 0.25 && consMatch !== true) return null;

  // ประเทศปลายทาง — ใช้ "เพิ่มคะแนน" อย่างเดียว ไม่ใช้ตัดทิ้ง
  //   จำเป็นเมื่อผู้รับรายเดียวส่งหลายประเทศ (เจอจริง: FFF ส่งทั้ง NL และ IT)
  //   ไม่ใช้ตัดทิ้งเพราะ AI มักสับสนระหว่าง "ประเทศของผู้รับ" กับ "ประเทศปลายทาง"
  const tDest = norm((t.header ?? {}).dest_country_code);
  const destMatch = tDest && norm(destCountry) ? tDest === norm(destCountry) : null;

  let score = 0;
  if (prodExact) score += 5;                                                  // ตรงเป๊ะชนะครอบคลุมเฉย ๆ เสมอ
  else if (prodSim !== null) score += prodSim >= 0.6 ? 4 : prodSim >= 0.4 ? 2 : 1;  // ระดับ 3 = สินค้า
  if (destMatch === true) score += 3;      // ปลายทางตรง
  if (consMatch === true) score += 2;      // ระดับ 2 ตรง
  if (t.is_default) score += 1;            // ค่าเริ่มต้นของลูกค้า
  score += Number(t.priority ?? 0);
  // ไม่ตรงอะไรเลยและไม่ใช่ค่าเริ่มต้น → ไม่เดาสุ่ม
  return score === 0 ? null : score;
}

export async function findBestTemplate(
  customer: string,
  consignee: string,
  productCodes: string[] = [],
  destCountry = "",
): Promise<DeclarationTemplate | null> {
  if (!customer) return null;
  const all = await listTemplates(customer);
  if (!all.length) return null;
  let best: { score: number; tpl: DeclarationTemplate } | null = null;
  for (const t of all) {
    const score = scoreTemplate(t, consignee, productCodes, destCountry);
    if (score === null) continue;
    if (!best || score > best.score) best = { score, tpl: t };
  }
  if (best) {
    console.log(`[master] เลือก "${best.tpl.name}" (คะแนน ${best.score}) สำหรับ ${customer}/${consignee || "-"}${destCountry ? " → " + destCountry : ""}`);
  }
  return best?.tpl ?? null;
}

export async function deleteTemplate(id: string): Promise<boolean> {
  const sb = getClient();
  if (!sb || !id || !(await templatesEnabled())) return false;
  try {
    const { error } = await sb.from("declaration_templates").delete().eq("id", id);
    if (error) throw error;
    return true;
  } catch (err) {
    console.error("[supabase] deleteTemplate error:", errMsg(err));
    return false;
  }
}

// ── แคปหน้าจอใบขน ─────────────────────────────────────────────────

/** หาใบในระบบเราจากเลขที่ผู้ใช้พิมพ์ (เลขอ้างอิง DCTK หรือเลขใบกำกับ) — ไว้ผูกไฟล์แคปกับใบ */
export async function findDeclarationByRef(ref: string): Promise<{ id: string; customer_name: string | null; invoice_number: string | null; declaration_no: string | null } | null> {
  const sb = getClient();
  const r = ref.trim();
  if (!sb || !r) return null;
  for (const col of ["declaration_no", "invoice_number"]) {
    const { data } = await sb.from("declarations").select("id,customer_name,invoice_number,declaration_no")
      .eq(col, r).order("created_at", { ascending: false }).limit(1);
    if (data && data.length) return data[0] as never;
  }
  return null;
}

/** ไฟล์แคปหน้าจอล่าสุด + งานแคปที่ยังไม่เสร็จ (สำหรับเมนู "แคปหน้าจอใบขน") */
export async function listCaptures(limit = 300): Promise<{ documents: DocumentRecord[]; jobs: Record<string, unknown>[] }> {
  const sb = getClient();
  if (!sb) return { documents: [], jobs: [] };
  const [docs, jobs] = await Promise.all([
    sb.from("documents").select("*").eq("kind", "capture").order("created_at", { ascending: false }).limit(limit),
    sb.from("job_queue").select("id,type,status,payload,result,error,created_at,started_at,finished_at")
      .in("type", ["rpa_capture", "rpa_import"]).order("created_at", { ascending: false }).limit(500),
  ]);
  // งาน "ดึงข้อมูลใบให้เลือก" ไม่ใช่งานแคป — ไม่ต้องขึ้นในรายการ
  const capJobs = (jobs.data ?? []).filter((j) => (j.type === "rpa_capture" || (j.payload as { capture?: boolean })?.capture)
    && (j.payload as { mode?: string })?.mode !== "scan");
  // หน้าเว็บแบ่งหน้าเอง — ส่งย้อนหลังพอสมควร
  return { documents: (docs.data ?? []) as DocumentRecord[], jobs: capJobs.slice(0, 300) };
}

// ============================================================
//  รหัสสินค้า "คล้ายแต่ไม่ตรง" กับที่เคยยื่นผ่าน
//   ช่องรหัสสินค้าใน DCTK ต้องเลือกจากคลังสินค้าของบริษัท พิมพ์ต่างไปนิดเดียวก็ค้นไม่เจอ แล้วใบหยุดที่หน้า 3
//   เจอจริง 18 พ.ย. MEK 19(G)/2026: Master ตั้ง "REFINED SOYBEAN OIL (REGULAR)" แต่คลังมีแค่ "REFINED SOYBEAN OIL"
//   (ใบ THANAKORN ที่ผ่าน 10 ใบใช้ชื่อหลัง) → เตือนเฉพาะรหัสที่ "มีรหัสที่ผ่านแล้วซ้อนอยู่ข้างใน หรือกลับกัน"
//   ไม่เตือนสินค้าใหม่ที่ไม่คล้ายอะไรเลย (เช่น ZECK ที่เพิ่งเริ่ม) — พวกนั้นตัดสินจากประวัติไม่ได้
// ============================================================
const _usedCodesCache = new Map<string, { at: number; codes: string[] }>();
async function usedProductCodes(customer: string): Promise<string[]> {
  const key = customer.trim().toUpperCase();
  const hit = _usedCodesCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.codes;
  const sb = getClient();
  if (!sb || !key) return [];
  const { data } = await sb.from("declarations")
    .select("declaration_items(description_eng)")
    .eq("customer_name", customer).eq("doc_status", true).limit(2000);
  const codes = [...new Set(((data ?? []) as { declaration_items?: { description_eng?: string }[] }[])
    .flatMap((d) => (d.declaration_items ?? []).map((it) => String(it.description_eng ?? "").trim()))
    .filter(Boolean))];
  _usedCodesCache.set(key, { at: Date.now(), codes });
  return codes;
}

export async function productCodeSuspects(
  customer: string,
  codes: string[],
): Promise<{ code: string; near: string[] }[]> {
  const used = await usedProductCodes(customer).catch(() => []);
  if (!used.length) return [];
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9ก-๙]+/g, " ").trim();
  const usedN = used.map((u) => ({ raw: u, n: norm(u) }));
  const out: { code: string; near: string[] }[] = [];
  for (const code of [...new Set(codes.map((c) => c.trim()).filter(Boolean))]) {
    const c = norm(code);
    if (!c || usedN.some((u) => u.n === c)) continue;          // เคยผ่านแล้ว
    const near = usedN.filter((u) => u.n.length >= 4 && (c.includes(u.n) || u.n.includes(c))).map((u) => u.raw);
    if (near.length) out.push({ code, near: near.slice(0, 3) });
  }
  return out;
}
