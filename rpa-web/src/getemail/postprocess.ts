// ============================================================
//  Post-process + fallback — port จาก GAS 09_PostProcess.gs
// ============================================================
import { safeParseJson, toStr, toNumber, round } from "./utils.js";
import { OUTPUT_COLUMNS } from "./prompts.js";

export interface DeclarationItem {
  [k: string]: unknown;
  line_no: number;
  description_eng: string;              // รหัสสินค้า (combo เลือก master)
  description_eng_field?: string;       // คำอธิบายอังกฤษอิสระต่อรายการ
  product_description_thai?: string;    // คำอธิบายไทยต่อรายการ
  brand_name: string;
  container_or_volume_qty: string;
  container_unit_code: string;
  net_weight_kg: number;
  gross_weight_kg: number;
  net_weight_ton: number;
  net_weight_unit_code?: string;        // หน่วยน้ำหนัก/ปริมาณต่อรายการ
  amount: number;
  insurance?: number;                   // ค่าประกันต่อรายการ
  export_tariff?: string;
  customs_unit_code?: string;
  is_foc: boolean;
}

export interface DeclarationRecord {
  [k: string]: unknown;
  _items?: DeclarationItem[];
  _has_error?: boolean;
  _error_message?: string;
  _needs_review?: boolean;
}

/** พิกัดศุลกากร → ตัวเลขล้วนเติมศูนย์หน้าครบ 12 หลัก ("8431.31.20-000" → "000084313120") */
function tariffCode(v: string): string {
  const digits = v.replace(/\D/g, "");
  if (!digits) return "";
  const core = digits.length > 12 ? digits.slice(0, 12) : digits;
  return core.padStart(12, "0");
}

/** ดึงเฉพาะตัวเลขออกจากข้อความ เช่น "TE1" → "1" (ไม่มีตัวเลข = คืนค่าเดิม) */
function digitsOnly(v: string): string {
  const t = v.trim();
  if (!t || /^[\d.,]+$/.test(t)) return t;
  const m = t.match(/\d+(?:[.,]\d+)?/);
  return m ? m[0].replace(/,/g, "") : t;
}

/** ชื่อประเทศเต็ม → รหัส 2 ตัว (เอกสารลูกค้าเขียนเต็มคำ เช่น THAILAND / JAPAN / CHINA) */
const ORIGIN_MAP: { [k: string]: string } = {
  THAILAND: "TH", THAI: "TH", JAPAN: "JP", CHINA: "CN", "P.R.CHINA": "CN",
  SINGAPORE: "SG", MALAYSIA: "MY", INDIA: "IN", KOREA: "KR", TAIWAN: "TW",
  VIETNAM: "VN", INDONESIA: "ID", PHILIPPINES: "PH", "UNITED STATES": "US", USA: "US",
};
function originCode(v: string): string {
  const t = v.trim().toUpperCase().replace(/\./g, "").replace(/\s+/g, " ");
  if (!t) return "";
  if (/^[A-Z]{2}$/.test(t)) return t;                       // เป็นรหัสอยู่แล้ว
  return ORIGIN_MAP[t] ?? ORIGIN_MAP[t.replace(/ /g, "")] ?? t.slice(0, 2);
}

export function postProcess(rawText: string): DeclarationRecord {
  const parsed = safeParseJson(rawText);
  if (!parsed) {
    const empty = emptyRecord();
    empty._has_error = true;
    empty._error_message = "Parse Failed";
    return empty;
  }

  const r: DeclarationRecord = {
    customer_name: toStr(parsed.customer_name),
    consignee_name: toStr(parsed.consignee_name),
    buyer_country_code: toStr(parsed.buyer_country_code).toUpperCase(),
    destination_country_code: toStr(parsed.destination_country_code).toUpperCase(),
    invoice_number: toStr(parsed.invoice_number),
    invoice_date: toStr(parsed.invoice_date),
    tax_payment_method_code: toStr(parsed.tax_payment_method_code) || "A",
    vessel_name: toStr(parsed.vessel_name),
    voyage_number: toStr(parsed.voyage_number),
    etd: toStr(parsed.etd),
    release_port_code: toStr(parsed.release_port_code),
    loading_port_code: toStr(parsed.loading_port_code),
    incoterms: toStr(parsed.incoterms).toUpperCase(),
    currency: toStr(parsed.currency).toUpperCase(),
    total_goods_amount: toNumber(parsed.total_goods_amount),
    freight_charge: toNumber(parsed.freight_charge),
    insurance_charge: toNumber(parsed.insurance_charge),
    shipping_mark: toStr(parsed.shipping_mark),
    description_eng: toStr(parsed.description_eng),
    net_weight_kg: toNumber(parsed.net_weight_kg),
    gross_weight_kg: toNumber(parsed.gross_weight_kg),
    net_weight_ton: toNumber(parsed.net_weight_ton),
    net_weight_unit_code: toStr(parsed.net_weight_unit_code) || "TO",
    container_or_volume_qty: toStr(parsed.container_or_volume_qty),
    container_unit_code: toStr(parsed.container_unit_code),
    // ช่องเพิ่มเติม (Page 1 + พิกัด) — เก็บถ้า AI สกัดมา
    export_tariff: toStr(parsed.export_tariff),
    customs_unit_code: toStr(parsed.customs_unit_code),
    transport_mode: toStr(parsed.transport_mode),
    mawb: toStr(parsed.mawb),
    hawb: toStr(parsed.hawb),
    reference_no: toStr(parsed.reference_no),
    exdec_doc_type: toStr(parsed.exdec_doc_type),
    product_description_thai: toStr(parsed.product_description_thai),
  };

  applyFallbacks(r);
  flagIfIncomplete(r);
  // ค่าขนส่งโรงงาน (ส่วนบวก EXW→FOB) — ไม่มีคอลัมน์ของตัวเอง เก็บใน extra_fields (RPA กรอกช่อง _ForwardForeign)
  const fwdHead = toNumber(parsed.forward_charge);
  if (fwdHead > 0) r.extra_fields = { ...((r.extra_fields ?? {}) as Record<string, unknown>), forward_foreign: String(fwdHead) };
  // ที่อยู่ผู้ซื้อจากเอกสาร — เก็บเป็น "ค่าสำรอง" (__doc_*) ไม่ใช่ช่องจริง
  //   RPA พิมพ์ให้เฉพาะตอนที่ DCTK ไม่มีที่อยู่ของผู้ซื้อรายนี้ (ผู้ซื้อรายใหม่) — ไม่ทับที่อยู่ที่ DCTK ดึงจากทะเบียนผู้ซื้อ
  //   (เจอจริง ZECK 2611135/2611137: ผู้ซื้อใหม่ ที่อยู่ว่าง → DCTK ไม่ให้บันทึกหน้า 2 ทั้งใบพัง)
  const addr = String(parsed.consignee_address ?? "").replace(/\s+/g, " ").trim();
  const post = String(parsed.consignee_post_code ?? "").trim();
  if (addr || post) {
    r.extra_fields = {
      ...((r.extra_fields ?? {}) as Record<string, unknown>),
      ...(addr ? { __doc_consignee_address: addr } : {}),
      ...(post ? { __doc_consignee_post_code: post } : {}),
    };
  }
  // ชื่อบริษัทในช่อง "Notify Party" (ถ้าเอกสารมีแยกจาก Sold to/Consignee) — เก็บไว้เทียบใน prepareDeclarationRecord
  //   เอกสารบางรายการ (เช่น THANAKORN MEK/SAVO) มี 2 บริษัทคนละราย AI เลือก "ผู้ซื้อ" ไม่คงที่
  //   (บางรอบจับ Sold to บางรอบจับ Notify) → เก็บทั้งคู่ไว้ให้โค้ดตัดสินแทน ไม่พึ่ง AI เลือกเอง
  const notifyParty = String(parsed.notify_party_name ?? "").replace(/\s+/g, " ").trim();
  if (notifyParty) {
    r.extra_fields = { ...((r.extra_fields ?? {}) as Record<string, unknown>), __doc_notify_party: notifyParty };
  }

  // items[] — normalize แต่ละรายการ
  r._items = [];
  const items = (parsed.items as unknown[]) || [];
  for (let i = 0; i < items.length; i++) {
    const it = (items[i] as Record<string, unknown>) || {};
    const item: DeclarationItem = {
      line_no: i + 1,
      description_eng: toStr(it.description_eng).toUpperCase(),                    // รหัสสินค้า (combo master)
      description_eng_field: toStr(it.description_eng_field).toUpperCase(),        // คำอธิบายอังกฤษอิสระต่อรายการ
      product_description_thai: toStr(it.product_description_thai),                // คำอธิบายไทยต่อรายการ
      brand_name: toStr(it.brand_name) || "NO BRAND",
      // บางเอกสารเขียนช่องจำนวนหีบห่อปนตัวอักษร (สยามฮิตาชิ: "TE1" / "TC1") → เอาเฉพาะตัวเลข
      container_or_volume_qty: digitsOnly(toStr(it.container_or_volume_qty)),
      container_unit_code: toStr(it.container_unit_code) || (r.container_unit_code as string),
      net_weight_kg: toNumber(it.net_weight_kg),
      gross_weight_kg: toNumber(it.gross_weight_kg),
      net_weight_ton: toNumber(it.net_weight_ton),
      net_weight_unit_code: toStr(it.net_weight_unit_code),                        // หน่วยต่อรายการ
      amount: toNumber(it.amount),
      insurance: toNumber(it.insurance),                                          // ค่าประกันต่อรายการ
      export_tariff: toStr(it.export_tariff),
      customs_unit_code: toStr(it.customs_unit_code),
      // ปริมาณตามหน่วยที่ใบกำกับใช้จริง (MTK/C62/PCS) — คนละเรื่องกับน้ำหนัก
      //   และรหัสสินค้าของลูกค้าเอง (Part No) ที่เปลี่ยนทุกรายการ
      //   สองช่องนี้ยังไม่มีคอลัมน์ของตัวเอง จะถูกเก็บลง extra_fields ตอนบันทึก
      quantity: toStr(it.quantity),
      customs_product_code: toStr(it.customs_product_code),
      // ประเทศต้นกำเนิดต่อรายการ — ใบเดียวกันมีได้หลายประเทศ (สยามฮิตาชิ: TH/JP/CN)
      origin_country_code: originCode(toStr(it.origin_country_code)),
      // พิกัดศุลกากรของรายการนี้ — เติมศูนย์หน้าให้ครบ 12 หลัก (DCTK ค้นด้วยรูปแบบนี้)
      tariff_code: tariffCode(toStr(it.tariff_code)),
      is_foc: !!it.is_foc,
    };
    // ถ้า item ไม่มีพิกัด ใช้พิกัดระดับบนเป็น fallback
    if (!item.export_tariff && r.export_tariff) item.export_tariff = r.export_tariff as string;
    // ⚠ "export_tariff" ใน DCTK คือ ประเภทพิกัด (เช่น 9PART3) ไม่ใช่เลขพิกัดศุลกากร
    //   แต่บรีฟสั่ง AI ให้ตอบเลข HS 8 หลักมาในช่องนี้ → ค่าชนกัน
    //   ลูกค้าที่พิกัดตายตัว (Master ใส่ 9PART3 ไว้) เลขจาก AI จะถูกทับหายไปเงียบ ๆ
    //   (เจอจริง Q-Cine: 10 รายการ พิกัดต่างกัน 4 ค่า แต่ในใบไม่เหลือเลขพิกัดเลย)
    //   → ถ้าเป็นตัวเลขล้วน 8 หลัก ให้ย้ายไปช่องพิกัดศุลกากรจริง เติมศูนย์หน้าให้ครบ 12 หลัก
    const etRaw = String(item.export_tariff ?? "").trim();
    if (/^\d{8}$/.test(etRaw)) {
      // ⚠ ใส่ที่ระดับบนของ item (ช่องเดียวกับที่ AI ตอบ tariff_code) — ถ้าใส่ใน extra_fields
      //   ค่า tariff_code ว่าง ๆ ที่ระดับบนจะชนะตอนบันทึก แล้วเลขพิกัดหายเงียบ ๆ
      if (!String(item.tariff_code ?? "").trim()) item.tariff_code = etRaw.padStart(12, "0");
      item.export_tariff = "";        // ปล่อยให้ Master/preset เป็นคนใส่ "ประเภทพิกัด"
    }
    if (!item.customs_unit_code && r.customs_unit_code) item.customs_unit_code = r.customs_unit_code as string;
    const fwdItem = toNumber(it.forward);
    if (fwdItem > 0) item.extra_fields = { ...((item.extra_fields ?? {}) as Record<string, unknown>), forward_foreign: String(fwdItem) };
    // ช่องต่อรายการที่บรีฟของลูกค้าบางรายสั่งให้ตอบ (ไม่อยู่ใน schema กลาง)
    //   invoice_number = ใบกำกับที่รายการนี้สังกัด (ใบขนเดียวรวมหลายใบกำกับ — ZECK สูงสุด 3 ใบ)
    //   shipping_mark  = เลขหมายหีบห่อของรายการนี้ (ใบหลายใบกำกับ ใบขนจริงเขียน "AS PER INVOICE NO. <ใบของรายการนั้น>")
    //   boi_license_no = เลขบัตรส่งเสริม BOI ของรายการนี้ (ZECK: ลวดสลิงที่ชีตมีแถว BOI)
    const itemExtra: Record<string, unknown> = {};
    const invOfItem = toStr(it.invoice_number).trim();
    if (invOfItem) itemExtra.__invoice_no = invOfItem;
    const markOfItem = toStr(it.shipping_mark).trim();
    if (markOfItem) itemExtra.shipping_mark = markOfItem;
    const boi = toStr(it.boi_license_no).trim();
    if (boi) { itemExtra.chk_use_boi = "1"; itemExtra.list_boi_license_no = boi; }
    //   sheet_hs_code = พิกัดตามที่เอกสารเขียน (ก่อนเทียบคลัง) — ให้โค้ดเลือกพิกัดตามกฎของลูกค้า (preset __tariff_pick)
    const docHs = toStr(it.sheet_hs_code).replace(/\D/g, "");
    if (docHs.length >= 8) itemExtra.__doc_hs = docHs.slice(0, 8);
    //   sheet_en_name = ชื่อสินค้าภาษาอังกฤษตามชีตราคา (ZECK: บรรทัด EN NAME) — preset __eng_desc_from=sheet ใช้แทน description_eng_field
    //   (AI ยึดกฎกลาง "บรรทัดแรกใต้ Description" แล้วเอาชื่อจาก Packing List มาแทน แม้บรีฟสั่งไว้)
    const enName = toStr(it.sheet_en_name).replace(/\s+/g, " ").trim();
    if (enName) itemExtra.__doc_en_name = enName.toUpperCase();
    //   จำนวนหีบห่อตามที่ AI อ่าน (ก่อนของแถมถูกตั้งเป็น 0 ด้านล่าง) — ใบรวมหลายใบกำกับใช้หายอดของแต่ละใบ
    if (invOfItem) itemExtra.__doc_packages = digitsOnly(toStr(it.container_or_volume_qty));
    if (Object.keys(itemExtra).length) item.extra_fields = { ...((item.extra_fields ?? {}) as Record<string, unknown>), ...itemExtra };
    if (item.is_foc) item.container_or_volume_qty = "0";
    if (item.net_weight_ton <= 0 && item.net_weight_kg > 0) {
      item.net_weight_ton = round(item.net_weight_kg / 1000, 3);
    }
    r._items.push(item);
  }

  applyInvoices(r, parsed.invoices);

  // ใบที่มีสินค้า "รายการเดียว" — AI มักใส่น้ำหนัก/จำนวนไว้ที่หัวใบ ไม่ใส่ใน item
  //   → ใช้ค่าหัวใบเติมช่องที่ item ยังว่าง/0 (DCTK บังคับ gross_weight/qty > 0)
  //   ⚠ ทำเฉพาะใบ item เดียวเท่านั้น — ใบหลายรายการน้ำหนักต้องแยกจริง ห้าม copy
  if (r._items.length === 1) {
    const it = r._items[0];
    const headNetKg = r.net_weight_kg as number;
    const headGrossKg = r.gross_weight_kg as number;
    const headNetTon = r.net_weight_ton as number;
    const headQty = toStr(r.container_or_volume_qty);
    if (it.net_weight_kg <= 0 && headNetKg > 0) it.net_weight_kg = headNetKg;
    if (it.gross_weight_kg <= 0 && headGrossKg > 0) it.gross_weight_kg = headGrossKg;
    if (it.net_weight_ton <= 0 && headNetTon > 0) it.net_weight_ton = headNetTon;
    // จำนวน/ปริมาณตู้ — เติมจากหัวใบถ้า item เป็น 0/ว่าง (ยกเว้น FOC ที่ตั้งใจให้ 0)
    const qtyNum = Number(it.container_or_volume_qty);
    if (!it.is_foc && (!it.container_or_volume_qty || qtyNum <= 0) && headQty && Number(headQty) > 0) {
      it.container_or_volume_qty = headQty;
    }
  }
  return r;
}

/**
 * ใบขนเดียวที่รวม "หลายใบกำกับ" (ZECK: สูงสุด 3 ใบ เช่น 2611139 + 2611140 + PI2611003 → DCTK000036752)
 *   DCTK แยกเก็บเป็นใบกำกับละแถว (เลขที่/วันที่ของใครของมัน) และรายการสินค้าสังกัดใบกำกับของตัวเอง
 *   → เก็บรายชื่อใบกำกับไว้ที่ extra_fields.__invoices ให้ RPA กรอกหน้า 2–3 วนทีละใบ
 *   หัวใบ invoice_number = ทุกเลขต่อกัน (ไว้แสดง/ค้นหา) · ใบกำกับเดียว = ไม่แตะอะไร
 */
function applyInvoices(r: DeclarationRecord, raw: unknown): void {
  // ใบกำกับใบเดียว → ไม่ต้องมีเลขใบ/เครื่องหมายหีบห่อรายรายการ (ให้พฤติกรรมเหมือนเดิมทุกอย่าง)
  //   ลูกค้าที่สั่งให้ AI ตอบช่องพวกนี้ทุกครั้ง (preset __extra_keys) จะได้ไม่กระทบใบเดี่ยว
  const single = () => {
    for (const it of r._items ?? []) {
      const ex = { ...((it.extra_fields ?? {}) as Record<string, unknown>) };
      delete ex.__invoice_no;
      delete ex.shipping_mark;
      it.extra_fields = ex;
    }
  };
  // AI ไม่ได้ตอบรายชื่อใบกำกับมา แต่รายการสินค้าบอกใบกำกับต่างกัน ≥ 2 ใบ → สร้างรายชื่อจากรายการเอง
  //   (live 13 ธ.ค.: AI บางรอบลืมช่อง invoices ทั้งที่ทุกรายการมี invoice_number ครบ)
  //   วันที่ใช้วันที่หัวใบ · จำนวนหีบห่อปล่อยว่าง (ขั้นกระทบยอดใช้ผลรวมรายการของใบนั้นแทน)
  if (!Array.isArray(raw) || raw.length < 2) {
    const fromItems: unknown[] = [];
    for (const it of r._items ?? []) {
      const no = String(((it.extra_fields ?? {}) as Record<string, unknown>).__invoice_no ?? "").trim();
      if (no && !fromItems.some((x) => (x as { invoice_number: string }).invoice_number.toUpperCase() === no.toUpperCase())) {
        fromItems.push({ invoice_number: no, invoice_date: r.invoice_date, container_or_volume_qty: "" });
      }
    }
    // จำนวนหีบห่อของแต่ละใบ = ผลรวมที่ AI อ่านได้ของรายการในใบนั้น (รวมของแถม — ใบที่มีแต่ของแถมก็มีหีบห่อ)
    for (const x of fromItems as { invoice_number: string; container_or_volume_qty: string }[]) {
      const sum = (r._items ?? []).reduce((a, it) => {
        const ex = (it.extra_fields ?? {}) as Record<string, unknown>;
        return String(ex.__invoice_no ?? "").toUpperCase() === x.invoice_number.toUpperCase() ? a + (Number(ex.__doc_packages) || 0) : a;
      }, 0);
      if (sum > 0) x.container_or_volume_qty = String(sum);
    }
    if (fromItems.length < 2) return single();
    raw = fromItems;
  }
  const seen = new Set<string>();
  const list: { no: string; date: string; packages: string }[] = [];
  for (const x of raw as unknown[]) {
    const o = (x ?? {}) as Record<string, unknown>;
    const no = toStr(o.invoice_number).trim();
    if (!no || seen.has(no.toUpperCase())) continue;
    seen.add(no.toUpperCase());
    list.push({ no, date: toStr(o.invoice_date).trim(), packages: digitsOnly(toStr(o.container_or_volume_qty)) });
  }
  if (list.length < 2) return single();
  r.extra_fields = { ...((r.extra_fields ?? {}) as Record<string, unknown>), __invoices: list };
  r.invoice_number = list.map((i) => i.no).join(", ");
  // เครื่องหมายหีบห่อหัวใบ = ของใบกำกับใบสุดท้าย (ตามใบจริงของ ZECK ที่ยื่นแบบหลายใบกำกับ)
  const lastNo = list[list.length - 1].no.toUpperCase();
  const lastMark = (r._items ?? [])
    .map((it) => (it.extra_fields ?? {}) as Record<string, unknown>)
    .filter((ex) => String(ex.__invoice_no ?? "").toUpperCase() === lastNo)
    .map((ex) => String(ex.shipping_mark ?? "").trim())
    .find(Boolean);
  if (lastMark) r.shipping_mark = lastMark;
  if (!r.invoice_date && list[0].date) r.invoice_date = list[0].date;
  // รายการที่ AI ไม่ได้บอกว่าอยู่ใบไหน → ถือว่าอยู่ใบแรก (RPA ก็จัดแบบเดียวกัน) แต่ต้องให้เห็นในหน้าตรวจ
  for (const it of r._items ?? []) {
    const ex = (it.extra_fields ?? {}) as Record<string, unknown>;
    if (!String(ex.__invoice_no ?? "").trim()) it.extra_fields = { ...ex, __invoice_no: list[0].no };
  }
}

function applyFallbacks(r: DeclarationRecord): void {
  const nk = r.net_weight_kg as number;
  const nt = r.net_weight_ton as number;
  if (nk <= 0 && nt > 0) r.net_weight_kg = round(nt * 1000, 2);
  if ((r.net_weight_ton as number) <= 0 && (r.net_weight_kg as number) > 0) {
    r.net_weight_ton = round((r.net_weight_kg as number) / 1000, 3);
  }
  if (String(r.release_port_code).indexOf("28") === 0 && !r.loading_port_code) {
    r.loading_port_code = "2801";
  }
  // หมายเหตุ: ประเทศผู้ซื้อ (buyer) อาจต่างจากประเทศปลายทาง (destination) ได้
  // เช่น ขายให้บริษัทญี่ปุ่น (JP) แต่ส่งของไปเกาหลี (KR) → ไม่บังคับให้เท่ากัน ปล่อยให้ AI สกัดแยก
  // เผื่อกรณี AI หา buyer ไม่เจอ ค่อย fallback เป็น destination
  if (!r.buyer_country_code && r.destination_country_code) {
    r.buyer_country_code = r.destination_country_code;
  }
}

function flagIfIncomplete(r: DeclarationRecord): void {
  if (!r.consignee_name || !r.invoice_number || !r.description_eng) {
    r._needs_review = true;
  }
}

export function emptyRecord(): DeclarationRecord {
  const o: DeclarationRecord = {};
  for (const col of OUTPUT_COLUMNS) o[col] = "";
  o.tax_payment_method_code = "A";
  o.net_weight_unit_code = "TO";
  o.total_goods_amount = 0;
  o.freight_charge = 0;
  o.insurance_charge = 0;
  o.net_weight_kg = 0;
  o.gross_weight_kg = 0;
  o.net_weight_ton = 0;
  return o;
}
