// ============================================================
//  Master ข้อมูล — ตรรกะการนำ Master มาใช้กับใบขน
//
//  โหมดรายช่อง (ตั้งไว้ล่วงหน้าตอนสร้าง Master):
//    'master' → ใช้ค่าใน Master เสมอ ทับค่าที่ AI สกัดมา
//    'ai'     → ปล่อยให้ AI สกัด; Master เติมให้เฉพาะช่องที่ AI ไม่ได้ค่า
//    'off'    → ไม่กรอกช่องนี้ลง DCTK (worker ข้าม)
//    'rule'   → ให้ AI ทำตามคำสั่ง: ค่าใน Master ของช่องนี้ "คือคำสั่ง" ไม่ใช่ค่าที่จะกรอก
//               (เช่น เลขหมายหีบห่อ = "AS PER INVOICE NO.<เลขใบกำกับ> DATE: <วันที่ใบกำกับ>")
//               AI อ่านเอกสารอีกรอบเฉพาะช่องพวกนี้หลังเลือก Master ได้แล้ว — ดู fillRuleFields()
//
//  ไม่ระบุโหมด = เดาให้อัตโนมัติ: Master มีค่า → 'master', ไม่มีค่า → 'ai'
// ============================================================
import type { DeclarationTemplate, FieldMode } from "./supabase.js";

/** ช่องที่ผูกกับคอลัมน์ระบุตัวตนของใบ — โหมด "ไม่กรอก" ต้องไม่ล้างค่าพวกนี้ */
const PROTECTED_KEYS = new Set(["cmp_name_thai", "invoice_no"]);

const isEmpty = (v: unknown): boolean =>
  v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** โหมดที่ใช้จริงของช่องหนึ่ง (ตามที่ตั้งไว้ หรือเดาจากการมีค่าใน Master) */
export function effectiveMode(tpl: DeclarationTemplate, key: string): FieldMode {
  const set = tpl.field_modes?.[key];
  if (set === "master" || set === "ai" || set === "off" || set === "rule") return set;
  return isEmpty(tpl.header?.[key]) ? "ai" : "master";
}

export interface ApplyResult {
  /** record หลังผสม Master แล้ว (พร้อมส่งเข้า createDeclaration) */
  record: Record<string, unknown>;
  /** โหมดรายช่องที่ต้องบันทึกติดไปกับใบ (worker ใช้ตอนกรอก) */
  fieldModes: { [key: string]: FieldMode };
  /** ช่องที่ Master เขียนทับค่าเดิม */
  overridden: string[];
  /** ช่องที่ Master เติมให้เพราะเดิมว่าง */
  filled: string[];
  /** ช่องโหมด 'rule' + คำสั่งที่ต้องให้ AI ทำ (ยังไม่ได้ค่า — ผู้เรียกต้องไปถาม AI ต่อ) */
  rules: { key: string; instruction: string }[];
}

/**
 * ผสม Master เข้ากับ record (ค่าที่ AI สกัดมา / ที่ผู้ใช้กรอก)
 *
 * @param tpl     Master ที่เลือก
 * @param base    record ตั้งต้น ({} = สร้างใบใหม่จาก Master ล้วน ๆ)
 * @param opts.includeItems  คัดลอกรายการสินค้าจาก Master เมื่อ base ยังไม่มีรายการ
 * @param opts.noFillKeys    ช่องโหมด 'ai' ที่ห้ามเอาค่าจาก Master มาเติมแม้ช่องว่าง (ดู SHIPMENT_KEYS)
 */
export function applyTemplate(
  tpl: DeclarationTemplate,
  base: Record<string, unknown> = {},
  opts: { includeItems?: boolean; noFillKeys?: ReadonlySet<string> } = {},
): ApplyResult {
  const record: Record<string, unknown> = { ...base };
  const fieldModes: { [key: string]: FieldMode } = {};
  const overridden: string[] = [];
  const filled: string[] = [];
  const rules: { key: string; instruction: string }[] = [];

  const header = tpl.header ?? {};
  // ครอบคลุมทั้งช่องที่ Master มีค่า และช่องที่ตั้งโหมดไว้แต่ไม่มีค่า (เช่นตั้ง 'off')
  const keys = new Set([...Object.keys(header), ...Object.keys(tpl.field_modes ?? {})]);

  for (const key of keys) {
    const mode = effectiveMode(tpl, key);
    // ใบขนเก็บเป็น 'ai' — worker/ส่วนอื่นรู้จักแค่ master/ai/off และค่าของช่องนี้มาจาก AI จริง ๆ
    fieldModes[key] = mode === "rule" ? "ai" : mode;
    const tplVal = header[key];

    if (mode === "rule") {
      // ห้ามเอาคำสั่งไปกรอกเป็นค่าเด็ดขาด — คงค่าที่ AI อ่านรอบแรกไว้ก่อน (ใช้ต่อถ้ารอบคำสั่งล้มเหลว)
      if (!isEmpty(tplVal)) rules.push({ key, instruction: String(tplVal) });
      continue;
    }

    if (mode === "off") {
      // ไม่กรอกช่องนี้ — ล้างค่าที่ติดมาจาก AI ด้วย กันหลุดลง DCTK
      //   ⚠ ยกเว้น "ช่องที่เป็นตัวระบุตัวตนของใบ" ห้ามล้างเด็ดขาด
      //   cmp_name_thai → คอลัมน์ customer_name (ใช้ค้นบริษัทผู้ส่งออกใน DCTK)
      //   invoice_no    → คอลัมน์ invoice_number (ใช้ระบุใบ + กันสร้างซ้ำ)
      //   ถ้าล้าง ใบจะกลายเป็น null/null รันไม่ได้และหาไม่เจอ
      //   (เจอจริง: user ตั้ง 2 ช่องนี้เป็น "ไม่กรอก" ใน Master ของ Q-Cine
      //    แล้วทุกใบที่อัปโหลดหลังจากนั้นเสียหมด)
      //   การ "ไม่กรอกลง DCTK" ทำได้อยู่แล้วผ่าน fieldModes ที่ worker อ่าน ไม่ต้องล้างค่า
      if (!PROTECTED_KEYS.has(key)) {
        if (!isEmpty(record[key])) overridden.push(key);
        record[key] = "";
      }
      continue;
    }
    if (isEmpty(tplVal)) continue;               // Master ไม่มีค่าให้ใช้

    if (mode === "master") {
      if (!isEmpty(record[key]) && String(record[key]) !== String(tplVal)) overridden.push(key);
      record[key] = tplVal;
    } else if (isEmpty(record[key]) && !opts.noFillKeys?.has(key)) {   // mode 'ai' → เติมเฉพาะช่องว่าง
      record[key] = tplVal;
      filled.push(key);
    }
  }

  // รายการสินค้า: ใช้ของ Master เมื่อ record ยังไม่มีรายการเลย
  const curItems = (record._items as unknown[] | undefined) ?? [];
  if (opts.includeItems !== false && !curItems.length && (tpl.items?.length ?? 0) > 0) {
    record._items = tpl.items.map((it) => ({ ...it }));
  }

  return { record, fieldModes, overridden, filled, rules };
}

/**
 * ช่องหัวใบที่เป็น "ค่าเฉพาะของเที่ยวขนส่งนั้น" — เปลี่ยนทุกใบ
 *   Master ส่วนใหญ่ดึงมาจากใบขนเก่า ค่าพวกนี้จึงค้างเป็นของใบต้นแบบ (เรือ ท่า วันที่ ยอด น้ำหนัก)
 *   ถ้าโหมด 'ai' แล้ว AI อ่านไม่เจอ เดิมเอาค่าเก่ามาเติมเงียบ ๆ → ใบขนได้เรือ/ท่า/วันที่ของเที่ยวอื่น
 *   เจอจริง 2 ธ.ค. 2569: Master ANF ก๊อปจากใบ AIP 03(A) ยังมีท่า 2829 (แหลมฉบัง) เรือ BRIGHT SAKURA
 *   ทั้งที่ใบ ANF ส่งจากกรุงเทพ — มี Master ลักษณะนี้ 6 ตัว (ANF, CFK, KPI, LOK×2, TVOP)
 *   → ตอนสร้างใบจากเอกสาร ช่องพวกนี้ห้ามเติมจาก Master: ว่าง = ว่าง ให้ตัวตรวจ/ผู้ใช้เห็น
 *   (ปุ่ม "สร้างใบจาก Master" ยังเติมให้ตามเดิม เพราะผู้ใช้เห็นและแก้ทุกช่องในฟอร์มเอง)
 *   ช่องที่ล็อก "ใช้ค่า Master" ไม่กระทบ — เช่น COCOS/THAIXING ล็อกเรือเป็น "xxx" ไว้
 *   ⚠ "ท่า" (released_port/loaded_port) ไม่อยู่ในชุดนี้ — ท่าคงที่ตามเส้นทางของผู้ซื้อแต่ละราย
 *     ใบที่ไม่แนบ Booking พึ่งท่าจาก Master อยู่จริง (SPS 07/2026 ยื่นด้วยท่า 2814/2801 จาก Master SPS)
 *     ท่าผิดเกิดเฉพาะ Master ที่ก๊อปข้ามผู้ซื้อ → แก้ที่ข้อมูล Master ตัวนั้นแทน
 */
export const SHIPMENT_KEYS: ReadonlySet<string> = new Set([
  "invoice_no", "invoice_date", "departure_date", "vessel_name", "voyage",
  "mawb", "reference_no_common",
  "amount_foreign", "freight_foreign", "insurance_foreign",
  "total_package", "total_net_weight", "total_gross_weight", "total_quantity",
]);

/** ช่องที่สั่ง "ไม่กรอก" — worker เอาไปข้ามตอนกรอกฟอร์ม */
export function offFields(modes: { [key: string]: FieldMode } | null | undefined): string[] {
  if (!modes) return [];
  return Object.entries(modes).filter(([, m]) => m === "off").map(([k]) => k);
}
