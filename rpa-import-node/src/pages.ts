// ============================================================
//  Page handlers — login, portfolio, Page 1–3
//  (ported 1:1 from rpa_import.py)
// ============================================================
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import * as S from "./selectors.js";
import {
  log,
  sleep,
  stripZeroDecimals,
  comboPick,
  comboPickSimple,
  comboPickGridRow,
  setCurrencyViaKendo,
  selectCurrencyRealClick,
  comboPickStrict,
  kendoDropdownPick,
  kendoDropdownListPick,
  dumpDropdownListOptions,
  clickThenType,
  clearField,
  kendoPickDate,
  waitForPageReady,
  detailProgress,
  checkStop,
} from "./helpers.js";
import { loadFieldRegistry, resolveSelector } from "./field-registry.js";
import type { Record } from "./types.js";

/**
 * เปิด combo แล้ว dump ตัวเลือกที่มีออกมาเป็น log (เพื่อรู้ค่าที่ถูกต้อง)
 */
export async function dumpComboOptions(page: Page, inputSelector: string, label: string): Promise<void> {
  try {
    await page.click(inputSelector, { timeout: 4000 });
    await page.waitForTimeout(800);
    const opts = await page.evaluate(() => {
      const items: string[] = [];
      // หา list ที่มองเห็น (ไม่ใช้ :visible — ใช้ตรวจ offsetParent แทน)
      document.querySelectorAll("ul.k-list > li.k-item, ul.k-list li").forEach((li) => {
        const el = li as HTMLElement;
        if (el.offsetParent === null) return; // ซ่อนอยู่
        const t = (el.textContent || "").trim();
        if (t) items.push(t);
      });
      return items.slice(0, 40);
    });
    if (opts.length) {
      log(`  📋 ตัวเลือก combo "${label}" (${opts.length} ตัว):`);
      opts.forEach((o) => log(`       - ${o}`));
    } else {
      log(`  📋 combo "${label}" — ไม่พบตัวเลือก (อาจต้องพิมพ์ค้นก่อน)`);
    }
    await page.keyboard.press("Escape").catch(() => {});
  } catch (e) {
    log(`  ⚠ dump combo "${label}" ไม่สำเร็จ: ${e}`);
  }
}

/**
 * จับข้อความ error/validation ที่ DCTK แสดง (สำหรับ debug ว่าทำไม Save ไม่ผ่าน)
 * - validation message สีแดง (.field-validation-error, .text-danger, span.error ฯลฯ)
 * - modal alert ที่เด้งขึ้น (.modal:visible)
 * คืน array ของข้อความ (ไม่ throw)
 */
export async function captureFormErrors(page: Page): Promise<string[]> {
  try {
    return await page.evaluate(() => {
      const out: string[] = [];
      const seen = new Set<string>();
      const add = (t: string) => {
        const s = (t || "").trim().replace(/\s+/g, " ");
        if (s && s.length > 1 && !seen.has(s)) { seen.add(s); out.push(s); }
      };
      // 1) validation messages สีแดง (รูปแบบที่ DCTK / ASP.NET / Kendo ใช้)
      const errSel = [
        ".field-validation-error", ".text-danger", ".validation-summary-errors",
        "span.k-invalid-msg", ".error", ".invalid", "[style*='color:red']",
        "[style*='color: red']", ".redText", ".text-red",
      ];
      document.querySelectorAll(errSel.join(",")).forEach((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width > 0 && r.height > 0) add(el.textContent || "");
      });
      // 2) modal/alert ที่เด้ง (มองเห็น)
      document.querySelectorAll(".modal, [role='dialog'], .k-window").forEach((m) => {
        const r = (m as HTMLElement).getBoundingClientRect();
        const st = getComputedStyle(m as HTMLElement);
        if (r.width > 0 && r.height > 0 && st.display !== "none") {
          add("[MODAL] " + ((m as HTMLElement).innerText || "").slice(0, 300));
        }
      });
      return out;
    });
  } catch {
    return [];
  }
}

function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/**
 * field นี้ถูกอนุญาตให้กรอกสำหรับลูกค้านี้หรือไม่ (นิยาม config "ปิดใช้งาน")
 *   - ไม่มี __field_rules__ (null) = ลูกค้าไม่ได้ตั้ง config → กรอกทุกช่อง (เดิม)
 *   - มี rules = กรอกเฉพาะช่องที่อยู่ใน set (= "จาก AI" หรือ "กำหนดเอง")
 *   - ช่องที่ไม่อยู่ใน set = "ปิดใช้งาน" → ไม่แตะเลย
 */
function allowed(r: Record, sheetField: string): boolean {
  // Master ตั้งช่องนี้ไว้ว่า "ไม่กรอก" (field_modes = 'off') → ชนะทุกกฎ ไม่แตะช่องนี้เลย
  if (offField(r, sheetField)) return false;
  const rules = r.__field_rules__;
  if (rules === null || rules === undefined) return true;
  return rules.has(sheetField);
}

/**
 * นิยาม config: ช่องที่ allowed แต่ค่าว่าง = "ตั้งใจให้ว่าง" → ต้องล้างช่อง
 *   (ใช้กับ put/putCombo/putKendoDd/putDate — ยกเว้นช่องที่ "ไม่อยู่ใน config เลย"
 *    คือ __field_rules__ = null ซึ่งหมายถึงไม่ได้ตั้ง config → ไม่ล้าง ปล่อย DCTK เติม)
 */
function shouldClearWhenEmpty(r: Record, sheetField: string): boolean {
  const rules = r.__field_rules__;
  if (rules === null || rules === undefined) return false; // ไม่ได้ตั้ง config → ไม่ล้าง
  return rules.has(sheetField); // allowed (AI/กำหนดเอง) + ว่าง → ล้าง
}

const isEmptyVal = (v: unknown) =>
  v === null || v === undefined || String(v).trim() === "";

/** ช่องที่ Master สั่ง "ไม่กรอก" (field_modes = 'off') — มาจากคอลัมน์ declarations.field_modes */
function offField(r: Record, key: string): boolean {
  const off = r.__off_fields__ as Set<string> | undefined;
  return !!off?.has(key);
}

/**
 * ที่อยู่ผู้ซื้อ "สำรอง" จากเอกสาร — ใช้เฉพาะตอน DCTK ไม่มีที่อยู่ให้ (ผู้ซื้อรายใหม่ที่ยังไม่อยู่ในทะเบียนผู้ซื้อ)
 *   ผู้ซื้อที่มีในทะเบียน DCTK ดึงที่อยู่มาเองตอนเลือกชื่อ · Master ที่ตั้งที่อยู่ไว้ก็กรอกไปแล้วใน fillFromRegistry
 *   → ช่องยังว่าง = ไม่มีใครให้ค่า ถ้าปล่อยว่าง DCTK ไม่ให้บันทึกหน้า 2 แล้วทั้งใบพัง
 *   (เจอจริง ZECK 2611135 SHERMAN AND REILLY / 2611137 ELECNOR: "เลขที่อยู่/อาคาร, ถนนของผู้ซื้อ : ไม่สามารถว่างได้")
 */
async function fillBuyerAddressFallback(page: Page, r: Record): Promise<void> {
  const ef = (r.__extra_fields__ ?? {}) as { [k: string]: unknown };
  const addr = String(ef.__doc_consignee_address ?? "").trim();
  const post = String(ef.__doc_consignee_post_code ?? "").trim();
  const cur = await page.evaluate(() => {
    const v = (id: string) => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      return el ? { value: el.value.trim(), max: el.maxLength > 0 ? el.maxLength : 0 } : null;
    };
    return { street: v("ConsigneeStreetAndNo"), post: v("ConsigneePostCode") };
  }).catch(() => null);
  if (!cur) return;
  if (cur.street && !cur.street.value) {
    if (!addr) {
      log("  ⚠ ที่อยู่ผู้ซื้อว่าง (DCTK ไม่มีที่อยู่ของผู้ซื้อรายนี้ และเอกสาร/Master ไม่มีให้) — DCTK จะไม่ให้บันทึกหน้า 2");
    } else {
      const text = cur.street.max ? addr.slice(0, cur.street.max) : addr;
      try {
        await clickThenType(page, "#ConsigneeStreetAndNo", text, { commit: true });
        log(`  🏠 ที่อยู่ผู้ซื้อว่างใน DCTK → ใช้ที่อยู่จากเอกสาร: ${text.slice(0, 60)}${text.length < addr.length ? " (ตัดให้พอดีช่อง)" : ""}`);
      } catch (e) {
        log(`  ⚠ พิมพ์ที่อยู่ผู้ซื้อจากเอกสารไม่ได้: ${e instanceof Error ? e.message.slice(0, 80) : e}`);
      }
    }
  }
  if (cur.post && !cur.post.value) {
    // ช่องบังคับ — ประเทศที่ไม่มีรหัสไปรษณีย์ (เช่น แองโกลา) ใบขนจริงใส่ N/A
    const text = (post || "N/A").slice(0, cur.post.max || 20);
    try {
      await clickThenType(page, "#ConsigneePostCode", text, { commit: true });
      log(`  🏠 รหัสไปรษณีย์ผู้ซื้อว่างใน DCTK → ${post ? "ใช้จากเอกสาร" : "ใส่ N/A"}: ${text}`);
    } catch { /* ไม่ใช่ทุกฟอร์มที่บังคับ */ }
  }
}

/**
 * ตัวกรอกอัตโนมัติจากทะเบียนช่อง (field-registry) — สำหรับ "ช่องที่ยังไม่มีคอลัมน์ใน DB"
 * เช่น เลขที่ใบสั่งซื้อ, ที่อยู่ผู้ซื้อ, รหัสสิทธิพิเศษ, ประเทศต้นกำเนิด ฯลฯ
 *
 * หลักการที่ทำให้ปลอดภัยกับของเดิม:
 *   1) แตะเฉพาะช่องที่ column = null → ช่องที่มีคอลัมน์ยังใช้ logic hard-code เดิม (พิสูจน์แล้วว่านิ่ง)
 *   2) ข้ามช่อง computed ทั้งหมด → ไม่กรอกทับค่าที่ DCTK เติมเองจากรหัสสินค้า/พิกัด
 *      (เคยพลาดตรงนี้: กรอก 0 ทับค่าประกัน → Message Validate → พิมพ์ใบขนไม่ออก)
 *   3) กรอกเฉพาะช่องที่ "มีค่าจริง" ที่ผู้ใช้กรอก/Master กำหนด → ไม่มีค่า = ไม่แตะ
 *   4) ช่องที่ Master ตั้ง 'off' → ข้าม
 *   5) กรอกไม่สำเร็จ 1 ช่อง = log แล้วไปต่อ ไม่ให้ทั้งใบล้มเพราะช่องเสริม
 *
 * ⚠ ไม่ผูกกับ __field_rules__ (config ลูกค้าเดิม) เพราะ rules ครอบเฉพาะ 32 ช่องหลัก
 *   ช่องใหม่จะถูกบล็อกหมดถ้าเอาไปผูก — ใช้ "มีค่า = ตั้งใจกรอก" เป็นเกณฑ์แทน
 */
export async function fillFromRegistry(
  page: Page,
  r: Record,
  pageNo: 1 | 2 | 3,
  scope: "header" | "item" = "header",
  values?: { [k: string]: unknown },
): Promise<void> {
  const vals = values ?? (r.__extra_fields__ as { [k: string]: unknown } | undefined);
  if (!vals || !Object.keys(vals).length) return;

  const reg = await loadFieldRegistry();
  // timeout สั้นสำหรับช่องเสริม (ปรับได้ผ่าน env ถ้าเน็ตช้า)
  const SKIP_TIMEOUT_MS = Number(process.env.RPA_EXTRA_FIELD_TIMEOUT_MS ?? 4000);
  const defaultTimeout = Number(process.env.RPA_DEFAULT_TIMEOUT_MS ?? 15000);
  let filled = 0;
  // พิกัดศุลกากรถูกเปลี่ยนจากที่ DCTK เติมจากคลังสินค้าไหม (ใช้ตัดสินรหัสสถิติด้านล่าง)
  let tariffChanged = false;
  for (const f of reg) {
    if (f.page !== pageNo || f.scope !== scope) continue;
    if (f.computed || f.column) continue;              // (1)(2)
    const val = vals[f.key];
    if (isEmptyVal(val)) continue;                     // (3)
    if (offField(r, f.key)) { log(`  ⏭ [ทะเบียนช่อง] ${f.label} — Master ตั้งไว้ว่าไม่กรอก`); continue; } // (4)
    if (scope === "item" && f.key === "tariff_code") {
      // DCTK เติมพิกัดจากคลังสินค้าไว้แล้ว — ตรงกัน (เทียบ 8 หลัก) = ไม่ต้องพิมพ์ทับ (พิมพ์ทับเคยทำรหัสสถิติหลุด)
      const now = await readKendoValue(page, "TariffCode");
      const d8 = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-8);
      if (d8(now) && d8(now) === d8(val)) {
        log(`  ⚡ [ทะเบียนช่อง] พิกัดศุลกากร = ${d8(now)} ตรงกับที่ DCTK เติมจากคลังแล้ว — ไม่พิมพ์ทับ`);
        continue;
      }
      tariffChanged = true;
      if (d8(now)) log(`  ↪ [ทะเบียนช่อง] พิกัดศุลกากร: คลังสินค้าเติม ${d8(now)} → ใช้ ${d8(val)} ตามเอกสาร`);
    }
    const sel = resolveSelector(f);
    if (!sel) { log(`  ⚠ [ทะเบียนช่อง] ${f.label} — ไม่มี selector ข้าม`); continue; }

    // 🔒 กันพิมพ์ผิดช่อง: selector หลายอันเป็นเส้นทาง nth-child ยาว ๆ ที่ถอดจากหน้าจอ ณ วันหนึ่ง
    //    ถ้า DCTK ขยับ layout เส้นทางเดิมจะไปโดน input ตัวอื่นแทน แล้วพิมพ์ทับเงียบ ๆ
    //    (เจอจริง: ช่องอัตราอากรไปทับ TariffCode/RtcProductCode เป็น "0.00" → DCTK ตอบ
    //     "ค้นหาข้อมูลไม่พบ (พิกัดศุลกากร)" ทั้งที่ log บอกว่ากรอกพิกัดสำเร็จ)
    //    ทะเบียนช่องมี dctkName (ชื่อ id/name จริงบนหน้า DCTK) ครบทุกช่อง → ใช้ยืนยันก่อนพิมพ์
    if (f.dctkName) {
      const hit = await page.evaluate(
        ({ s, want }: { s: string; want: string }) => {
          let el: Element | null = null;
          try { el = document.querySelector(s); } catch { return "selector ใช้ไม่ได้"; }
          if (!el) return "ไม่เจอช่อง";
          const norm = (x: string) => x.replace(/_input$/, "").toLowerCase();
          const idOf = (e: Element) => (e as HTMLInputElement).id || (e as HTMLInputElement).name || "";
          if (norm(idOf(el)) === norm(want)) return "ok";
          // Kendo NumericTextBox/ComboBox: input ที่ "เห็นบนจอ" ไม่มี id — ตัวที่มีชื่อจริงเป็น input ซ่อนข้าง ๆ
          //   ในกล่อง widget เดียวกัน → ถือว่าถูกช่อง ถ้าเจอ input ชื่อตรงกันในกล่องเดียวกัน
          // ⚠ เกณฑ์ต้อง "เข้ม" คือ input ตัวนั้นต้องชื่อตรงกับ dctkName เท่านั้น
          //   เคยลองผ่อนให้ยอมรับ "input ชื่อตรงกันที่อยู่ในกล่อง widget เดียวกัน"
          //   แต่ DCTK ครอบหลายช่องไว้ในกล่องเดียว → ช่องอัตราอากรผ่านการตรวจ
          //   แล้วพิมพ์ 0.00 ทับพิกัดศุลกากร/รหัสสินค้ากรมฯ อีกรอบ (ยืนยันจาก log จริง 2 รอบ)
          //   ช่องที่ input ที่เห็นไม่มี id (Kendo numeric) จะถูกข้าม — ยอมข้ามดีกว่าพิมพ์ผิดช่อง
          //   ช่องพวกนั้นเป็นค่าที่ DCTK เติมเอง/เป็น 0 อยู่แล้ว ข้ามได้ไม่กระทบ (ทดสอบจริงผ่านครบ)
          return `ไปโดน "${idOf(el) || el.tagName}"`;
        },
        { s: sel, want: f.dctkName },
      ).catch(() => "อ่านไม่ได้");
      if (hit !== "ok") {
        log(`  ⛔ [ทะเบียนช่อง] ข้าม "${f.label}" — selector ${hit} (ควรเป็น ${f.dctkName}) จึงไม่พิมพ์ กันทับช่องอื่น`);
        continue;
      }
    }

    try {
      const text = String(val).trim();
      // ⚠ ช่องเสริมเป็น "ของแถม" — ถ้ากรอกไม่ได้ต้องข้ามเร็ว
      //   ไม่งั้นแต่ละช่องกิน 15s (default timeout) รวมกันเป็นนาที ๆ ต่อใบ
      //   ช่องที่ DCTK ปิดอยู่/ยังไม่มีตัวเลือก จะ timeout เป็นปกติ ไม่ใช่ error
      const prevTimeout = SKIP_TIMEOUT_MS;
      page.setDefaultTimeout(prevTimeout);
      switch (f.type) {
        case "combo":
          await comboPick(page, sel, text);
          break;
        case "dropdown":
          await kendoDropdownPick(page, sel, text);
          break;
        case "date":
          await kendoPickDate(page, sel, text);
          break;
        case "checkbox": {
          const on = /^(1|true|yes|y|on|ใช่)$/i.test(text);
          await page.evaluate(
            ({ s, v }: { s: string; v: boolean }) => {
              const el = document.querySelector(s) as HTMLInputElement | null;
              if (el && el.checked !== v) el.click();
            },
            { s: sel, v: on },
          );
          break;
        }
        default:
          await clickThenType(page, sel, text, { commit: true });
      }
      filled++;
      log(`  ✓ [ทะเบียนช่อง] ${f.label} = ${text.slice(0, 40)}`);
    } catch (e) {                                      // (5)
      const msg = e instanceof Error ? e.message : String(e);
      const brief = /timeout/i.test(msg) ? "ช่องนี้ยังกรอกไม่ได้ (DCTK ปิดอยู่/ไม่มีตัวเลือก)" : msg.slice(0, 70);
      log(`  ⏭ [ทะเบียนช่อง] ข้าม "${f.label}" — ${brief}`);
    } finally {
      page.setDefaultTimeout(defaultTimeout);          // คืน timeout เดิมให้ flow หลัก
    }
  }
  // เปลี่ยนพิกัดแล้ว แต่ไม่มีรหัสสถิติระบุมา → รหัสเดิมที่ DCTK เติมไว้เป็นของพิกัดในคลัง ใช้กับพิกัดใหม่ไม่ได้
  //   (ใบ ZECK 2611133: FIXED JOINT คลัง 73121099-000 → เปลี่ยนเป็น 73269099 แล้วรหัสสถิติค้าง 000
  //    DCTK ตีกลับ "ค้นหาข้อมูลไม่พบ (รหัสสถิติสินค้า)" — ใบจริงใช้ 090)
  //   ค่าที่จะใช้ฝากมาจากขั้นเตรียมข้อมูล (__stat_default ตามตารางพิกัด→รหัสสถิติ ไม่มีในตาราง = 000)
  if (scope === "item" && tariffChanged && isEmptyVal(vals.statistical_code) && !isEmptyVal(vals.__stat_default)) {
    const statDef = reg.find((f) => f.key === "statistical_code" && f.page === pageNo && f.scope === "item");
    const sel = statDef ? resolveSelector(statDef) : null;
    const want = String(vals.__stat_default).trim();
    if (sel) {
      page.setDefaultTimeout(SKIP_TIMEOUT_MS);
      try {
        await comboPick(page, sel, want);
        log(`  ✓ [ทะเบียนช่อง] รหัสสถิติสินค้า = ${want} (เปลี่ยนพิกัดจากที่คลังเติม → ใช้รหัสสถิติของพิกัดใหม่)`);
      } catch (e) {
        log(`  ⚠ ใส่รหัสสถิติ ${want} ไม่ได้ — ${e instanceof Error ? e.message.slice(0, 70) : String(e)}`);
      } finally {
        page.setDefaultTimeout(defaultTimeout);
      }
    }
  }
  if (filled) log(`  📋 กรอกช่องเสริมหน้า ${pageNo} (${scope}) สำเร็จ ${filled} ช่อง`);
}

/** ค่าที่ DCTK ถืออยู่จริงของช่อง Kendo (value ของ widget · ไม่ใช่ Kendo = value ของ input) */
async function readKendoValue(page: Page, id: string): Promise<string> {
  return page.evaluate((i: string) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const el = (document.getElementById(i) ?? document.querySelector(`[name="${i}"]`)) as HTMLInputElement | null;
    if (!el) return "";
    const jq = (window as any).$;
    const w = jq ? (jq(el).data("kendoComboBox") || jq(el).data("kendoDropDownList")) : null;
    try { if (w) return String(w.value() ?? ""); } catch { /* */ }
    return String(el.value ?? "");
  }, id).catch(() => "");
}

/**
 * กรอก value ลง selector ตามนิยาม config:
 *   - ปิด (ไม่ allowed) → ไม่แตะ
 *   - allowed + มีค่า → กรอก
 *   - allowed + ว่าง → ล้างช่อง (ตั้งใจให้ว่าง)
 */
async function put(
  page: Page,
  r: Record,
  sheetField: string,
  selector: string,
  value: unknown,
): Promise<void> {
  if (!allowed(r, sheetField)) return;
  if (isEmptyVal(value)) {
    if (shouldClearWhenEmpty(r, sheetField)) await clearField(page, selector);
    return;
  }
  // commit:true → blur (Tab) หลังกรอก ให้ Kendo numeric (ราคา/น้ำหนัก) commit ค่าจริง
  await clickThenType(page, selector, value, { commit: true });
}

async function putCombo(
  page: Page,
  r: Record,
  sheetField: string,
  selector: string,
  value: string,
): Promise<void> {
  if (!allowed(r, sheetField)) return;
  if (isEmptyVal(value)) {
    if (shouldClearWhenEmpty(r, sheetField)) await clearField(page, selector);
    return;
  }
  await comboPick(page, selector, value);
}

async function putKendoDd(
  page: Page,
  r: Record,
  sheetField: string,
  selector: string,
  value: string,
): Promise<void> {
  if (!allowed(r, sheetField)) return;
  if (isEmptyVal(value)) {
    if (shouldClearWhenEmpty(r, sheetField)) await clearField(page, selector);
    return;
  }
  await kendoDropdownPick(page, selector, value);
}

async function putDate(
  page: Page,
  r: Record,
  sheetField: string,
  selector: string,
  value: string,
): Promise<void> {
  if (!allowed(r, sheetField)) return;
  if (isEmptyVal(value)) {
    if (shouldClearWhenEmpty(r, sheetField)) await clearField(page, selector);
    return;
  }
  await kendoPickDate(page, selector, value);
}

/**
 * ตรวจว่า "วันที่ส่งออก" ลงช่องจริง แล้วซ่อมถ้าไม่ลง
 *
 * ทำไมต้องมี: ช่องนี้เป็น MaskedTextBox ครอบ DatePicker อีกที
 * การคลิกวันในปฏิทินตั้งค่าให้ DatePicker แต่บางครั้ง input จริงยังเป็น "0_/__/____"
 * → DCTK ปฏิเสธตอนบันทึก ("Cannot insert the value NULL into column 'DEPARTURE_DATE'")
 * ซึ่งอ่านจากล็อกไม่เห็น เพราะปฏิทินเลือกสำเร็จแล้ว
 *
 * ซ่อมโดยพิมพ์ dd/mm/yyyy ลง input ตรง ๆ (รูปแบบที่ DCTK ใช้แสดงผล)
 */
async function assertDepartureDate(page: Page, r: Record): Promise<void> {
  const iso = String(r.etd_date ?? "").trim();
  if (!iso || !allowed(r, "etd")) return;
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) { log(`  ⚠ วันที่ส่งออก "${iso}" ไม่ใช่รูปแบบ YYYY-MM-DD — ข้ามการตรวจ`); return; }
  const want = `${m[3]}/${m[2]}/${m[1]}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const got = await page.evaluate(() => {
      const el = document.querySelector("#DepartureDate") as HTMLInputElement | null;
      return el ? el.value : null;
    }).catch(() => null);
    if (got === null) { log(`  ⚠ ไม่พบช่องวันที่ส่งออก (#DepartureDate) — ข้ามการตรวจ`); return; }
    if (got === want) {
      if (attempt > 1) log(`  ✓ ซ่อมวันที่ส่งออกสำเร็จ = ${want}`);
      return;
    }
    log(`  ⚠ วันที่ส่งออกในช่อง = "${got}" ไม่ตรงกับ "${want}" — พิมพ์ใหม่ (รอบ ${attempt}/3)`);
    try {
      // ปฏิทินอาจค้างเปิดอยู่จากรอบที่แล้ว → บังช่องไม่ให้พิมพ์
      await page.keyboard.press("Escape").catch(() => { /* */ });
      await page.click("#DepartureDate");
      await page.fill("#DepartureDate", "");
      await page.type("#DepartureDate", want.replace(/\//g, ""), { delay: 60 });
      await page.keyboard.press("Escape");   // ปิดปฏิทินที่เด้งขึ้นมา ไม่ให้ทับค่าที่พิมพ์
      await page.evaluate(() => {
        const el = document.querySelector("#DepartureDate") as HTMLInputElement | null;
        el?.dispatchEvent(new Event("change", { bubbles: true }));
        el?.blur();
      });
      await sleep(1200);
    } catch (e) {
      log(`  ⚠ พิมพ์วันที่ส่งออกไม่สำเร็จ: ${e instanceof Error ? e.message.slice(0, 70) : ""}`);
      return;
    }
  }
  log(`  ✗ ตั้งวันที่ส่งออกไม่สำเร็จหลังลอง 3 รอบ — DCTK จะบันทึกไม่ผ่าน`);
}

/** ถ้าลูกค้าขอ screenshot → save PNG เก็บ path ไว้ใน record (Python _capture_if_requested) */
async function captureIfRequested(
  page: Page,
  r: Record,
  label: string,
): Promise<void> {
  if (!r.__capture_screenshots__) return;
  const shots = (r.__screenshot_paths__ ??= []);
  const downloadDir = r.__download_dir__ as string;
  await mkdir(downloadDir, { recursive: true });
  const customer = String(r.company_search ?? "unknown");
  const safe = customer.replace(/[^A-Za-z0-9_\-]+/g, "_").slice(0, 50);
  const file = path.join(downloadDir, `shot_${safe}_${label}_${nowStamp()}.png`);
  await page.screenshot({ path: file, fullPage: true });
  shots.push(file);
  log(`  📸 capture: ${path.basename(file)}`);
}

/** ใน popup 'บริษัทผู้ส่งออก/นำเข้า' (Python _search_company_in_popup) */
async function searchCompanyInPopup(page: Page, name: string): Promise<void> {
  await page.waitForSelector(S.SEL_SEARCHED_WORDS, { timeout: 10000 });
  await page.fill(S.SEL_SEARCHED_WORDS, "");
  await page.fill(S.SEL_SEARCHED_WORDS, name);

  // selector แถวผลลัพธ์ที่ยืดหยุ่น (structure DCTK อาจไม่ตรง hardcode เดิม)
  const rowFlexible = `${S.SEL_GRID_COMPANY_ROW}, #gridCompany .k-grid-content tbody tr:first-child, #gridCompany tbody tr:first-child`;
  const firstRow = () => page.locator(rowFlexible).first().innerText({ timeout: 300 }).catch(() => "");
  const before = await firstRow();
  await page.press(S.SEL_SEARCHED_WORDS, "Enter");

  // รอจนตารางแสดงผลของคำค้นนี้ (เดิมรอ 2.5 วินาทีตายตัว — กันกดแถวของรายการก่อนค้น)
  //   ถือว่าเสร็จเมื่อแถวแรกมีชื่อที่ค้น หรือเปลี่ยนไปจากก่อนกดค้น · ไม่เปลี่ยนเลยภายใน 2.5 วินาทีก็เดินต่อ (= เท่าเดิม)
  const wantName = name.trim().toUpperCase();
  for (let w = 0; w < 10; w++) {
    const now = await firstRow();
    if (now && ((wantName && now.toUpperCase().includes(wantName)) || now !== before)) break;
    await sleep(250);
  }
  try {
    await page.waitForSelector(rowFlexible, { timeout: 6000 });
  } catch {
    // fallback: ปุ่ม / ไอคอนแว่นขยาย
    for (const sel of [S.SEL_BTN_COMPANY, "button:has(span.k-i-search)", "a:has(span.k-i-search)", "span.k-i-search"]) {
      try { await page.click(sel, { timeout: 2000 }); break; } catch { continue; }
    }
    await page.waitForSelector(rowFlexible, { timeout: 15000 });
  }

  // dblclick แถวแรก (ลอง selector เดิมก่อน → fallback แถวแรกแบบกว้าง)
  try {
    await page.dblclick(S.SEL_GRID_COMPANY_ROW, { timeout: 4000 });
  } catch {
    await page.dblclick("#gridCompany tbody tr:first-child", { timeout: 8000 });
  }
  await waitPopupClosed(page);
}

/** รอหน้าต่างค้นบริษัทปิด (= DCTK เติมค่าให้แล้ว) แทนการรอ 1.5 วินาทีตายตัว */
async function waitPopupClosed(page: Page): Promise<void> {
  await page.locator("#gridCompany").first().waitFor({ state: "hidden", timeout: 4000 }).catch(() => { /* */ });
  await sleep(300);
}

export async function login(
  page: Page,
  username: string,
  password: string,
): Promise<void> {
  log("login");
  await clickThenType(page, S.SEL_USER_ID, username);
  await clickThenType(page, S.SEL_PASSWORD, password);
  await page.click(S.SEL_BTN_SUBMIT);
  // รอ "จนกว่า login สำเร็จจริง" = เมนู portfolio (หน้าหลัง login) ปรากฏ
  //   DCTK ช้าไม่แน่นอน (บางรอบ >30s, บน VM บางรอบ >90s) → รอจนเห็นเมนูจริง ไม่ใช่รอเวลาคงที่แล้วเดาว่าเสร็จ
  //   ทนได้นานสุด ~150s + retry กดปุ่ม login 1 ครั้งถ้ายังไม่เข้า (เผื่อคลิกแรกหลุด)
  const LOGIN_TOTAL_MS = 150000;
  const start = Date.now();
  let loggedIn = false;
  let retried = 0;
  while (Date.now() - start < LOGIN_TOTAL_MS) {
    // เมนู portfolio โผล่ = เข้าระบบสำเร็จ
    if (await page.locator(S.SEL_PORTFOLIO_MENU).count().catch(() => 0)) {
      loggedIn = true;
      break;
    }
    // ยังอยู่หน้า login (ช่อง user ยังอยู่) + ผ่านไป >25s → ลองกดปุ่มอีกครั้ง (สูงสุด 2 ครั้ง เผื่อ DCTK ช้ามาก)
    if (retried < 2 && Date.now() - start > 25000 + retried * 45000) {
      const stillLogin = await page.locator(S.SEL_USER_ID).count().catch(() => 0);
      if (stillLogin) {
        log(`  ↻ ยังไม่เข้าระบบหลัง ${Math.round((Date.now() - start) / 1000)}s — ลองกดปุ่ม login ซ้ำ (ครั้งที่ ${retried + 1})`);
        await page.click(S.SEL_BTN_SUBMIT).catch(() => { /* */ });
        retried++;
      }
    }
    await sleep(1500);
  }
  if (loggedIn) {
    log(`  ✓ login สำเร็จ (${Math.round((Date.now() - start) / 1000)}s) — เมนู portfolio ปรากฏ`);
  } else {
    log("  ⚠ รอ login เกิน 150s — เมนู portfolio ยังไม่ปรากฏ (DCTK ช้ามาก/ล่ม) — ลองทำต่อ");
  }
}

/**
 * พากลับ "หน้าแรก" ของ DCTK (หน้าที่มีไอคอน portfolio)
 *
 * ต้องมีเพราะทุกใบเริ่มด้วยการคลิกไอคอนในหน้าแรก แต่ใบก่อนหน้าอาจทิ้งเบราว์เซอร์
 * ไว้กลางฟอร์ม (โหมดทดสอบที่ไม่ finalize จะค้างที่หน้า 2 เสมอ)
 * ถ้ามี username/password ส่งมาด้วย จะ login ใหม่ให้เมื่อเซสชันหลุด
 */
export async function goHome(
  page: Page,
  cred?: { url: string; username: string; password: string },
): Promise<boolean> {
  const origin = new URL(page.url() || cred?.url || "http://localhost").origin;
  const seen = await page.locator(S.SEL_PORTFOLIO_MENU).first().isVisible().catch(() => false);
  if (seen) return true;
  // ⚠ หน้าแรกจริงของ DCTK คือ /DCTK/Home/MenuBlogList (ดูจาก url หลัง login)
  //   ถ้าไล่แต่ /DCTK/ กับ /DCTK/Home/Index จะไม่เจอไอคอน portfolio แล้วกู้สถานะไม่สำเร็จ
  const candidates = [
    `${origin}/DCTK/Home/MenuBlogList`,
    `${origin}/DCTK/`,
    `${origin}/DCTK/Home/Index`,
    `${origin}/DCTK/Account/Login`,
  ];
  if (cred?.url) candidates.push(cred.url);
  for (const url of candidates) {
    try {
      await page.goto(url, { waitUntil: "commit", timeout: 60000 });
      await waitForPageReady(page, "หน้าแรก DCTK", 120000);
      await page.waitForSelector(S.SEL_PORTFOLIO_MENU, { state: "visible", timeout: 12000 });
      return true;
    } catch { /* ลองที่อยู่ถัดไป */ }
  }
  if (cred) {
    // เซสชันหลุด — login ใหม่ (เป็นทางที่ได้ผลจริงเมื่อ goto เฉย ๆ ไม่พอ)
    try {
      await page.goto(cred.url, { waitUntil: "commit", timeout: 60000 });
      await login(page, cred.username, cred.password);
      return await page.locator(S.SEL_PORTFOLIO_MENU).first().isVisible().catch(() => false);
    } catch { return false; }
  }
  return false;
}

export async function openPortfolioAndAdd(page: Page): Promise<void> {
  log("portfolio → Add");
  // ⚠ ใบก่อนหน้าอาจทิ้งเบราว์เซอร์ไว้กลางฟอร์ม (เช่นโหมดทดสอบที่ไม่ finalize จะค้างที่หน้า 2)
  //   ถ้าไม่พากลับหน้าแรกก่อน จะหาไอคอน portfolio ไม่เจอแล้วใบนี้พังทั้งที่ข้อมูลไม่มีปัญหา
  //   เช็คก่อน ถ้าอยู่หน้าแรกอยู่แล้วก็ไม่ต้องโหลดใหม่ (ประหยัดเวลา)
  // รอไอคอนสักครู่ก่อนตัดสินว่า "ไม่ได้อยู่หน้าแรก"
  //   DCTK ช้าเป็นพัก ๆ ถ้าเช็คทันทีแล้วเด้งไปโหลดหน้าใหม่ จะช้ากว่าเดิมและเสี่ยงหลุดเซสชัน
  const atHome = await page.locator(S.SEL_PORTFOLIO_MENU).first()
    .waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false);
  if (!atHome) {
    log("  ↩ ไม่ได้อยู่หน้าแรก — กลับหน้าแรกก่อน");
    if (!(await goHome(page))) {
      throw new Error("กลับหน้าแรกของ DCTK ไม่ได้ (เซสชันอาจหลุด) — ใบนี้ยังไม่ได้เริ่ม");
    }
  }
  // DCTK ช้า → ให้ click รอเมนูได้นาน (เดิม default 30s บางรอบไม่พอเมื่อ login เพิ่งผ่าน)
  await page.click(S.SEL_PORTFOLIO_MENU, { timeout: 30000 });
  // ⏱ ไม่ต้องหน่วงเวลาคงที่รอหน้ารายการ — Playwright รอให้ปุ่ม "เพิ่ม" กดได้เองอยู่แล้ว
  await page.click(S.SEL_BTN_ADD, { timeout: 30000 });
  // รอ "ฟอร์มใบขนพร้อมกรอกจริง" แทนการเดาเวลา — เร็วกว่าเมื่อ DCTK ว่าง และทนกว่าเมื่อ DCTK ช้า
  //   (ช่องประเทศผู้ซื้อเป็นช่องแรกที่ fillPage1 แตะ)
  await page.waitForSelector(S.SEL_PUR_COUNTRY, { state: "visible", timeout: 60000 })
    .catch(() => log("  ⚠ ยังไม่เห็นช่องแรกของฟอร์มใบขนใน 60s — ลองกรอกต่อ"));
  await sleep(500);
}

/**
 * ค้นใบขนเดิมใน DCTK ด้วยเลขใบขน → เปิดหน้าแก้ → คืน Page ของหน้าแก้
 * TODO[inspect-edit]: เติม selectors จริงจาก inspect/portfolio.json + search.json + edit-page1.json
 *   (รัน `RPA_INSPECT_EDIT=1 RPA_INSPECT_DECL_NO="<เลขใบ>" npm start` ก่อน)
 *   pattern ค้นใช้แนวเดียวกับ searchCompanyInPopup (พิมพ์→Enter→รอ grid→double-click แถว)
 */
/**
 * เดาว่าเลขที่ให้มาเป็นเลขชนิดไหน → จะได้กรองถูกคอลัมน์
 *   DCTK0000xxxxx = เลขที่อ้างอิง (ระบบรันเอง)
 *   A005-16905-.. หรือขึ้นต้นด้วยตัวเลขล้วนยาว = เลขที่ใบขนฯ
 *   ที่เหลือ (DKN 22/2026, KPV08C, MEK1314) = เลขที่ใบกำกับสินค้าที่ลูกค้าใช้
 */
export function detectSearchColumn(value: string): { selector: string; label: string; field: string } {
  const v = String(value ?? "").trim().toUpperCase();
  if (/^DCTK\d+$/.test(v)) {
    return { selector: S.SEL_DECL_SEARCH_REFERENCE, label: "เลขที่อ้างอิง", field: "ReferenceNo" };
  }
  if (/^[A-Z]?\d{3,}-\d+/.test(v) || /^\d{10,}$/.test(v)) {
    return { selector: S.SEL_DECL_SEARCH_INPUT, label: "เลขที่ใบขนฯ", field: "DeclarationNo" };
  }
  return { selector: S.SEL_DECL_SEARCH_INVOICE, label: "เลขที่ใบกำกับสินค้า", field: "InvoiceNoText" };
}

/**
 * ใบที่ผ่านกรมฯ แล้ว พอดับเบิลคลิก DCTK จะถามก่อนว่า
 *   "เอกสารนี้ (DCTK…) ได้ถูกทำรายการเสร็จเรียบร้อยไปแล้ว
 *    ต้องการปรับสถานะเอกสารให้กลายเป็นสถานะที่พร้อมแก้ไขหรือไม่ ?"  [YES] [NO] [CANCEL]
 *
 * ⚠ ห้ามกด YES เด็ดขาด — นั่นคือการ "เปลี่ยนสถานะใบขนจริงที่ยื่นกรมฯ ไปแล้ว"
 *   เราแค่จะอ่านข้อมูลมาทำต้นแบบ ไม่มีเหตุผลให้ไปแตะสถานะเอกสารของลูกค้า
 *   → ตอบ NO เสมอ (ไม่ปรับสถานะ) แล้วดูว่าเปิดอ่านได้ไหม
 */
async function answerReopenPrompt(page: Page): Promise<void> {
  // ปุ่มเป็น <button class="btn btn-default">NO</button> ธรรมดา ไม่มี id
  //   หาเองใน DOM แล้วเทียบข้อความ "เป๊ะ ๆ" — ถ้าเทียบแบบหลวมแล้วพลาดไปโดน YES
  //   จะกลายเป็นการเปลี่ยนสถานะใบขนจริงที่ยื่นกรมฯ ไปแล้ว
  for (let i = 0; i < 8; i++) {
    const clicked = await page.evaluate(() => {
      // กด NO เฉพาะในกล่องคำถาม "ปรับสถานะ/พร้อมแก้ไข" ที่มองเห็นอยู่จริง
      //   เดิมกดปุ่ม NO ปุ่มแรกของทั้งหน้า (รวมปุ่มที่ซ่อนอยู่ในกล่องอื่น) → กล่องจริงยังค้าง เปิดใบไม่ได้
      //   กล่องลอยทับหน้า (position: fixed) → offsetParent เป็น null แม้มองเห็น ต้องวัดขนาดบนจอแทน
      const vis = (el: Element) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        const cs = getComputedStyle(el as HTMLElement);
        return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
      };
      const box = Array.from(document.querySelectorAll(".modal, [role='dialog'], .k-window")).find(
        (m) => vis(m) && /ปรับสถานะ|พร้อมแก้ไข/.test((m as HTMLElement).innerText || ""));
      if (!box) return false;
      const no = Array.from(box.querySelectorAll("button, input[type=button]")).find((b) => vis(b)
        && (((b as HTMLElement).innerText || (b as HTMLInputElement).value || "").trim().toUpperCase() === "NO")) as HTMLElement | undefined;
      if (!no) return false;
      no.click();
      return true;
    }).catch(() => false);
    if (clicked) {
      log(`  ℹ ใบนี้ทำรายการเสร็จแล้ว — DCTK ถามว่าจะปรับสถานะให้แก้ไขได้ไหม → ตอบ NO (ไม่แตะสถานะใบจริง)`);
      await sleep(5000);
      return;
    }
    await sleep(1500);
  }
}

export async function openDeclarationForEdit(page: Page, declNo: string): Promise<Page> {
  const col = detectSearchColumn(declNo);
  log(`portfolio → ค้นใบ ${declNo} (คอลัมน์ ${col.label}) เพื่อแก้`);
  // 1) เปิดหน้ารายการใบขน — ถ้าอยู่หน้านี้อยู่แล้ว (เช่นเพิ่งกดสำเนา) ไม่ต้องกดเมนูซ้ำ
  const onPortfolio = await page.locator("#grid").first()
    .isVisible({ timeout: 3000 }).catch(() => false);
  if (!onPortfolio) {
    await page.click(S.SEL_PORTFOLIO_MENU);
    await sleep(5000);
  }
  // 2) filter คอลัมน์ที่ตรงกับชนิดเลข (Kendo grid filter — auto apply)
  //    ถ้าคอลัมน์ที่เดาไว้ไม่มี ให้ถอยไปใช้คอลัมน์เลขที่ใบขนฯ (พฤติกรรมเดิม)
  let searchSel = col.selector;
  if (!(await page.locator(searchSel).count().catch(() => 0))) {
    log(`  ⚠ ไม่พบช่องกรอง "${col.label}" — ใช้คอลัมน์เลขที่ใบขนฯ แทน`);
    searchSel = S.SEL_DECL_SEARCH_INPUT;
  }
  // สั่งกรองผ่าน dataSource ของ Kendo ตรง ๆ
  //   พิมพ์ในช่องกรองแล้วกด Enter "ไม่ทำงาน" กับตารางนี้ (ยืนยันแล้ว: กรองไปก็ยังได้ทั้งรายการ)
  //   ซึ่งอันตรายมาก เพราะโค้ดเดิมกดแถวแรกต่อทันที = เปิดใบของคนอื่น
  const filtered = await page.evaluate(({ f, v }: { f: string; v: string }) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const jq = (window as any).$;
    const ds = jq?.("#grid").data("kendoGrid")?.dataSource;
    if (!ds || typeof ds.filter !== "function") return false;
    // หน้ารายการโหลดแค่ใบที่สร้างใน 30 วันล่าสุด (server กรองวันที่สร้าง) → ใบเก่ากว่านั้นค้นไม่เจอ
    //   ขยายวันเริ่มต้นย้อนไปถึงปี 2020 ก่อนกรอง (ใช้กับแก้ใบ · พิมพ์ซ้ำ · แคปหน้าจอ)
    const read = ds.transport?.options?.read;
    if (read && typeof read === "object" && typeof read.url === "string") {
      read.url = read.url.replace(/(CREATE_DATE%2B%253e%253d%2B%2527)\d{4}-\d{2}-\d{2}/, "$12020-01-01");
    }
    ds.filter({ field: f, operator: "contains", value: v });
    return true;
  }, { f: col.field, v: declNo }).catch(() => false);

  if (filtered) {
    await sleep(4500);
  } else {
    // ถอยไปใช้ช่องกรองบนหน้าจอ (เผื่อ DCTK เปลี่ยนโครง) — ตัวตรวจด้านล่างยังกันเปิดใบผิดอยู่
    log(`  ⚠ สั่งกรองผ่านตารางไม่ได้ — ลองพิมพ์ในช่องกรองแทน`);
    const filterBox = page.locator(searchSel).first();
    await filterBox.waitFor({ state: "visible", timeout: 15000 });
    await filterBox.click();
    await filterBox.fill(declNo);
    await page.keyboard.press("Enter");
    await sleep(4000);
  }

  // 3) หาแถวที่ "ตรงจริง" ก่อนเปิด
  //    ⚠ ห้ามกดแถวแรกลอย ๆ: ถ้าตัวกรองไม่ทำงาน (เลขมีอักขระพิเศษอย่าง ( ) /)
  //      แถวแรกจะเป็นใบล่าสุดของใครก็ได้ แล้วเราจะเปิดใบผิดแบบเงียบ ๆ
  //      (เจอจริง: สั่งดึง "MEK 19(H)/2025" แต่ได้ข้อมูลใบ "Test902" มาแทน)
  const want = declNo.trim().toUpperCase();
  const hit = await page.evaluate((w: string) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const jq = (window as any).$;
    const view: any[] = jq?.("#grid").data("kendoGrid")?.dataSource?.view?.() ?? [];
    const norm = (v: unknown) => String(v ?? "").trim().toUpperCase();
    for (const m of view) {
      if ([m.InvoiceNoText, m.DeclarationNo, m.ReferenceNo].some((v) => norm(v) === w)) {
        return { uid: m.uid as string, invoice: norm(m.InvoiceNoText), customer: String(m.CmpNameThai ?? "") };
      }
    }
    return null;
  }, want).catch(() => null);

  if (!hit) {
    const seen = await page.evaluate(() => {
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const jq = (window as any).$;
      const view: any[] = jq?.("#grid").data("kendoGrid")?.dataSource?.view?.() ?? [];
      return view.slice(0, 5).map((m) => String(m.InvoiceNoText ?? ""));
    }).catch(() => [] as string[]);
    throw new Error(
      `ค้นใบ "${declNo}" ไม่เจอในรายการ (กรองแล้วได้: ${seen.join(", ") || "ไม่มีแถว"}) — ` +
      `ตรวจว่าเลขถูกต้องไหม หรือใบอยู่หน้าอื่นของตาราง`,
    );
  }
  log(`  ✓ เจอใบตรงกัน: ${hit.invoice} (${hit.customer.slice(0, 30)})`);

  // ตารางนี้มีคอลัมน์ตรึง → DOM มี 2 ตารางซ้อน แถวเดียวกันจึงมี 2 element
  //   ตัวที่อยู่ในตารางตรึงบางทีดับเบิลคลิกแล้วไม่เปิดฟอร์ม → ต้องลองทีละตัว
  const rows = page.locator(`#grid tbody tr[data-uid="${hit.uid}"]`);
  const n = await rows.count();
  let opened = false;
  for (let i = 0; i < Math.max(n, 1) && !opened; i++) {
    const row = rows.nth(i);
    try {
      await row.scrollIntoViewIfNeeded({ timeout: 5000 });
      await row.dblclick({ timeout: 8000 });
    } catch { continue; }
    await answerReopenPrompt(page);
    // ฟอร์มใบขนเปิดแล้วหรือยัง — แท็บ 3 หน้าโผล่เฉพาะตอนเปิดใบ
    opened = await page.locator("#TabStrip").first()
      .waitFor({ state: "visible", timeout: 15000 }).then(() => true).catch(() => false);
    if (!opened) log(`  ⚠ ดับเบิลคลิกแถว (element ${i + 1}/${n}) แล้วฟอร์มยังไม่เปิด — ลองตัวถัดไป`);
  }
  if (!opened) throw new Error(`เปิดใบ "${declNo}" ไม่ได้ — เจอแถวแล้วแต่ดับเบิลคลิกไม่ติด (DCTK ช้าหรือเปลี่ยนโครงตาราง)`);
  await sleep(3000);
  return page; // หน้าแก้เปิดในหน้าเดิม (DCTK ไม่เปิด tab ใหม่ที่ขั้นนี้)
}

/** บันทึกการแก้ไขใบขน (mode=edit) — TODO[inspect-edit]: ยืนยันปุ่ม save ของหน้าแก้ */
export async function saveDeclarationEdit(page: Page): Promise<void> {
  log("บันทึกการแก้ไขใบขน");
  await page.click(S.SEL_BTN_EDIT_SAVE);
  await sleep(3000);
}

/**
 * กรอกรหัสประเทศ 2 ตัว (เช่น KR/SA/HK/RU) — ช่อง DCTK มี autocomplete มาดักตัวอักษรที่ 2
 *   ทำให้พิมพ์ "KR" เหลือ "K" → DCTK ฟ้อง "ความยาวต้องเท่ากับ 2 หลัก / ค้นหาไม่พบ"
 * วิธีแก้: พิมพ์ปกติก่อน → กด Escape ปิด dropdown → verify ค่าครบ 2 ตัว
 *   ถ้าไม่ครบ → force-set ค่าตรงผ่าน DOM + dispatch input/change ให้ระบบรับรู้ แล้ว Tab commit
 */
async function putCountryCode(
  page: Page,
  r: Record,
  sheetField: string,
  selector: string,
  value: unknown,
): Promise<void> {
  if (!allowed(r, sheetField)) return;
  if (isEmptyVal(value)) {
    if (shouldClearWhenEmpty(r, sheetField)) await clearField(page, selector);
    return;
  }
  const want = String(value).trim().toUpperCase();
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: "visible", timeout: 15000 }).catch(() => { /* */ });

  const readVal = async (): Promise<string> => {
    try { return (await loc.inputValue()).trim().toUpperCase(); } catch { return ""; }
  };

  // ลองหลายวิธีจนกว่าค่าจะ = want (DCTK ช้า/autocomplete ดักตัวอักษร — timing ต่างกันแต่ละเครื่อง/VM)
  //   6 รอบ × 4 วิธีหมุนเวียน: พิมพ์ทีละตัว+Esc / fill+Esc / พิมพ์+ArrowDown+Enter / force-set DOM+Kendo
  for (let attempt = 1; attempt <= 6; attempt++) {
    // เคลียร์ช่องก่อนทุกครั้ง
    await loc.evaluate((el: any) => { el.focus(); el.click(); }).catch(() => { /* */ });
    await page.keyboard.press("Control+A").catch(() => { /* */ });
    await page.keyboard.press("Delete").catch(() => { /* */ });
    await page.keyboard.press("Backspace").catch(() => { /* */ });
    await page.waitForTimeout(200);

    // ลำดับวิธี 3 → 1 → 2 → 4 — จาก log ย้อนหลัง 30 ใบ วิธี 3 สำเร็จ 76/76 ครั้ง วิธี 1–2 ไม่เคยได้
    //   (เดิมเริ่มวิธี 1 ทุกครั้ง = เสียเวลาราว 2.5 วินาทีต่อช่องโดยเปล่าประโยชน์)
    //   ช่องแรกของหน้า รายการรหัสประเทศอาจยังโหลดไม่เสร็จ → วิธี 3 ซ้ำ 3 รอบก่อน แล้วค่อยลองวิธีอื่น
    const method = [3, 3, 3, 1, 2, 4][attempt - 1];
    if (method === 1) {
      // วิธี 1: พิมพ์ทีละตัว + Escape หลังแต่ละตัว (กัน autocomplete ดักตัวที่ 2)
      for (const ch of want) {
        await page.keyboard.type(ch, { delay: 180 });
        await page.keyboard.press("Escape");
        await page.waitForTimeout(180);
      }
    } else if (method === 2) {
      // วิธี 2: fill ทั้งคำทีเดียว (เร็ว ไม่ทันให้ autocomplete แทรก) + Escape
      await loc.fill(want).catch(() => { /* */ });
      await page.waitForTimeout(150);
      await page.keyboard.press("Escape").catch(() => { /* */ });
    } else if (method === 3) {
      // วิธี 3: พิมพ์ทั้งคำ → รอ dropdown → ArrowDown+Enter เลือกตัวเลือกแรก (เผื่อ DCTK บังคับเลือกจาก list)
      await loc.type(want, { delay: 150 }).catch(() => { /* */ });
      await page.waitForTimeout(900);
      await page.keyboard.press("ArrowDown").catch(() => { /* */ });
      await page.keyboard.press("Enter").catch(() => { /* */ });
    } else {
      // วิธี 4: force-set ตรงทั้ง input value + dispatch event ครบ (input/keyup/change/blur)
      await loc.evaluate((el: any, v: string) => {
        el.focus(); el.value = v;
        ["input", "keyup", "change"].forEach((ev) => el.dispatchEvent(new Event(ev, { bubbles: true })));
      }, want);
      await page.keyboard.press("Escape").catch(() => { /* */ });
    }
    await page.waitForTimeout(350);
    const got = await readVal();
    if (got === want) {
      log(`  ✓ รหัสประเทศ [${sheetField}] = "${got}" (วิธี ${method}, รอบ ${attempt})`);
      await loc.evaluate((el: any) => el.blur());
      await page.waitForTimeout(100);
      return;
    }
    log(`  ⚠ รหัสประเทศ [${sheetField}] รอบ ${attempt} (วิธี ${method}) ได้ "${got}" ≠ "${want}" — ลองใหม่`);
  }
  log(`  🛑 รหัสประเทศ [${sheetField}] ใส่ "${want}" ไม่สำเร็จหลัง 6 รอบ — ทำต่อ (อาจ save ไม่ผ่าน)`);
  await loc.evaluate((el: any) => el.blur()).catch(() => { /* */ });
  await page.waitForTimeout(100);
}

export async function fillPage1(page: Page, r: Record): Promise<void> {
  log("Page 1: vessel / buyer / consignee");
  await putCountryCode(page, r, "buyer_country_code", S.SEL_PUR_COUNTRY, r.pur_country ?? "");
  await putCountryCode(page, r, "destination_country_code", S.SEL_DEST_COUNTRY, r.dest_country ?? "");

  // ---- buyer search (customer_name) — ต้องค้นเสมอ ถึงจะลิงก์ profile ได้
  if (allowed(r, "customer_name")) {
    await page.click(S.SEL_BTN_BUYER_SEARCH);
    await searchCompanyInPopup(page, String(r.company_search ?? ""));
  }

  // ---- consignee popup (ใช้ search popup เดียวกับ buyer — robust ด้วย fallback)
  if (allowed(r, "consignee_name")) {
    await page.click(S.SEL_BTN_CONSIGNEE_SEARCH);
    try {
      await page.waitForSelector(S.SEL_GRID_COMPANY_ROW, { timeout: 6000 });
      await page.dblclick(S.SEL_GRID_COMPANY_ROW, { timeout: 4000 });
    } catch {
      await page.waitForSelector("#gridCompany tbody tr:first-child", { timeout: 10000 });
      await page.dblclick("#gridCompany tbody tr:first-child", { timeout: 8000 });
    }
    await waitPopupClosed(page);
  }

  // ---- vessel / voyage / locations
  await putCombo(page, r, "vessel_name", S.SEL_VESSEL_INPUT, String(r.vessel_name ?? ""));
  await put(page, r, "voyage_number", S.SEL_VOYAGE, r.voyage ?? "");
  await putCombo(page, r, "release_port_code", S.SEL_PAPERLESS_INPUT, String(r.paperless_code ?? ""));
  await putCombo(page, r, "loading_port_code", S.SEL_LOADING_INPUT, String(r.loading_code ?? ""));
  // shipping_mark: DCTK จำกัด 512 ตัวอักษร — ถ้าเกิน ตัดที่ขอบบรรทัด (ให้ยังอ่านได้) ไม่ให้ save พัง
  let shipMark = String(r.shipping_mark ?? "");
  if (shipMark.length > 512) {
    const cut = shipMark.slice(0, 512);
    const lastNL = cut.lastIndexOf("\n");
    shipMark = lastNL > 400 ? cut.slice(0, lastNL) : cut; // ตัดท้ายบรรทัดถ้าใกล้ขอบพอ
    log(`  ✂ shipping_mark ยาว ${String(r.shipping_mark).length} ตัว > 512 → ตัดเหลือ ${shipMark.length} ตัว`);
  }
  await put(page, r, "shipping_mark", S.SEL_SHIPPING_MARK, shipMark);

  // ---- ช่องเพิ่มเติม Page 1 (text) — กรอกเมื่อ allow + มีค่า
  await put(page, r, "mawb", S.SEL_MAWB, r.mawb ?? "");
  await put(page, r, "hawb", S.SEL_HAWB, r.hawb ?? "");
  await put(page, r, "reference_no", S.SEL_REFERENCE_NO, r.reference_no ?? "");
  // ---- ช่องเพิ่มเติม Page 1 (dropdown kendo)
  await putKendoDd(page, r, "transport_mode", S.SEL_TRANSPORT_MODE, String(r.transport_mode ?? ""));
  await putKendoDd(page, r, "exdec_doc_type", S.SEL_EXDEC_DOC_TYPE, String(r.exdec_doc_type ?? ""));

  // ---- tax + ETD
  if (allowed(r, "tax_payment_method_code") && r.tax_payment_code) {
    try {
      await page.click(S.SEL_DIVWATCH_LABEL);
    } catch {
      log("  ⚠ divWatching label ไม่พบ");
    }
    await kendoDropdownPick(page, S.SEL_TAX_DROPDOWN, String(r.tax_payment_code ?? ""));
  }
  // ---- ช่องเสริมจากทะเบียนช่อง (ช่องที่ยังไม่มีคอลัมน์ใน DB)
  //   ต้องทำ "ก่อน" ช่องบังคับด้านล่าง: การกรอกช่องเสริมทำให้ DCTK คำนวณใหม่
  //   แล้วล้างค่าวันที่ส่งออกทิ้ง (เจอจริง: บันทึกไม่ผ่าน DEPARTURE_DATE = NULL)
  await fillFromRegistry(page, r, 1, "header");

  // ---- วันที่ส่งออก: ช่องบังคับของ DCTK — ตั้งท้ายสุดเสมอ กันโดนทับ
  //   เลือกจากปฏิทินก่อน แต่ "ห้ามให้ล้มทั้งใบ" ถ้าปฏิทินมีปัญหา
  //   (เจอจริง: ETD 31/08/2026 → หา td ของวันที่ 31 ไม่เจอ แล้ว timeout ทำใบตก)
  //   เพราะเรามีทางสำรองที่พิมพ์ลงช่องตรง ๆ อยู่แล้ว ให้ assertDepartureDate จัดการต่อ
  try {
    await putDate(page, r, "etd", S.SEL_ETD_DATEPICKER, String(r.etd_date ?? ""));
  } catch (e) {
    log(`  ⚠ เลือกวันที่ส่งออกจากปฏิทินไม่สำเร็จ (${e instanceof Error ? e.message.slice(0, 70) : ""}) — จะพิมพ์ลงช่องแทน`);
  }
  await assertDepartureDate(page, r);

  await captureIfRequested(page, r, "page1");
  if (r.__dry_run__) {
    log("  🧪 dry run: ข้ามการกด Save (Page 1)");
    return;
  }
  // ⚠ ต้องแน่ใจว่า Kendo ผูก event ให้ปุ่มแล้ว ไม่งั้นกดบันทึกแล้วเงียบ ไม่มีอะไรเกิดขึ้น
  await waitForPageReady(page, "หน้า 1 (ก่อนกดบันทึก)");
  // ตรวจว่าปุ่มบันทึกที่กำลังจะกดคือปุ่มไหนจริง ๆ (เคยเจอปุ่มถูกซ่อน/ถูกทับแล้วคลิกไม่ติด)
  const btn = await page.evaluate((sel: string) => {
    const b = document.querySelector(sel) as HTMLElement | null;
    if (!b) return "(ไม่พบปุ่ม)";
    const r = b.getBoundingClientRect();
    return `text="${(b.innerText || "").replace(/\s+/g, " ").trim().slice(0, 20)}" เห็นบนจอ=${b.offsetParent !== null} ` +
      `ขนาด=${Math.round(r.width)}x${Math.round(r.height)} class="${(b.className || "").slice(0, 40)}"`;
  }, S.SEL_BTN_SAVE).catch(() => "(อ่านไม่ได้)");
  log(`  🔘 ปุ่มบันทึกหน้า 1: ${btn}`);
  await page.click(S.SEL_BTN_SAVE);
  await sleep(3000);
  // รอให้กล่อง "กำลังประมวลผล" หายไปก่อน ค่อยตัดสินว่าบันทึกผ่านหรือไม่
  //   DCTK ช่วงนี้เสิร์ฟช้ามาก การรอเวลาคงที่แล้วเดาเอาทำให้อ่านผลผิด
  for (let i = 0; i < 40; i++) {                       // สูงสุด ~80s
    const busy = await page.evaluate(() => {
      const boxes = Array.from(document.querySelectorAll<HTMLElement>("#dialogbox, .k-window, [class*='odal'], [id*='ialog']"))
        .filter((d) => d.offsetParent !== null);
      return boxes.some((d) => /กำลังประมวลผล|กรุณารอ|please wait/i.test(d.innerText || ""));
    }).catch(() => false);
    if (!busy) break;
    await sleep(2000);
  }
  await sleep(2000);
  // ⚠ ของเดิมแค่ log แล้วเดินต่อ — พอหน้า 1 ไม่ผ่าน หน้า 2 จะเปิดไม่ได้
  //   แล้วไปพังด้วยข้อความ "waiting for #InvoiceNo" ซึ่งไม่บอกสาเหตุอะไรเลย
  //   (เจอจริง THANAKORN MEK 18(C)/2026 ที่ user กดรันแล้วล้ม 3 รอบติด)
  const errs = await reportSaveErrors(page, "Page 1");
  if (errs.length) throw new Error(`บันทึกหน้า 1 ไม่ผ่าน — ${errs.slice(0, 3).join(" | ").slice(0, 300)}`);
  // DCTK บางกรณี "ไม่ขึ้นข้อความอะไรเลย" แต่ก็ไม่บันทึก → บอกไม่ได้ว่าติดอะไร
  //   สแกนช่องบังคับที่ยังว่างไว้ใน log เผื่อไว้ (ไม่ throw เพราะอาจเป็นช่องที่ DCTK เติมเองทีหลัง)
  const empty = await findEmptyRequired(page);
  if (empty.length) {
    log(`  ⚠ หน้า 1: ช่องบังคับที่ยังว่างอยู่ ${empty.length} ช่อง —`);
    for (const e of empty) log(`      ${e.slice(0, 150)}`);
  }
  // บอกให้ชัดว่า "บันทึกติดหรือยัง" — ดูจากหัวเรื่องหน้าและเลขที่ใบขนฯ
  //   [สร้างข้อมูล] = ยังไม่บันทึก · [แก้ไขข้อมูล]/มีเลขที่ = บันทึกแล้ว
  const st = await page.evaluate(() => {
    const head = (document.querySelector("h1,h2,h3,.page-title,[class*='title']") as HTMLElement | null)?.innerText ?? "";
    const withNo = Array.from(document.querySelectorAll<HTMLElement>("input,span,div"))
      .map((e) => ((e as HTMLInputElement).value || e.innerText || "").trim())
      .filter((t) => /^DCTK\d{6,}$/.test(t));
    return { head: head.replace(/\s+/g, " ").trim().slice(0, 80), ref: withNo[0] ?? "" };
  }).catch(() => ({ head: "", ref: "" }));
  log(`  ℹ หลังบันทึกหน้า 1: หัวเรื่อง="${st.head}" · เลขที่ใบขน="${st.ref || "(ยังไม่มี)"}"`);
  // จำเลขใบร่างไว้ตั้งแต่หน้า 1 — ถ้าผู้ใช้กดยกเลิกก่อนถึงหน้า 2 จะได้บอกได้ว่าใบร่างเลขไหนค้างอยู่
  if (st.ref && !r.__declaration_no__) r.__declaration_no__ = st.ref.toUpperCase();
  // ดึงข้อความจากกล่องข้อความทุกกล่อง "ไม่ว่าจะมองเห็นหรือไม่" — DCTK ซ่อน/โชว์ด้วย css หลายแบบ
  const boxes = await page.evaluate(() => {
    const out: string[] = [];
    document.querySelectorAll<HTMLElement>("#dialogbox, .k-window, [class*='odal'], [id*='ialog'], [class*='essage']")
      .forEach((d) => {
        const t = (d.innerText || "").replace(/\s+/g, " ").trim();
        if (t && t.length > 8) out.push(`${d.id || d.className.slice(0, 30)} :: ${t.slice(0, 220)}`);
      });
    return [...new Set(out)].slice(0, 6);
  }).catch(() => [] as string[]);
  if (boxes.length) { log(`  🔎 กล่องข้อความบนหน้า 1 หลังกดบันทึก:`); boxes.forEach((b) => log(`      ${b}`)); }
  await captureIfRequested(page, r, "page1_after_save");
}

/**
 * อ่านกล่องแดง "ไม่สามารถบันทึกข้อมูลได้" ของ DCTK แล้วเขียนลงล็อก
 *
 * ก่อนหน้านี้ Save ที่ไม่ผ่านจะเงียบ แล้วไปพังที่หน้าถัดไปด้วยข้อความ
 * "waitForSelector timeout" ซึ่งไม่บอกสาเหตุ ทำให้ไล่ปัญหายาก
 */
/**
 * หน้า 1 บันทึกไม่ผ่านแต่ DCTK ไม่ขึ้นข้อความ — สแกนหาว่า "ช่องบังคับไหนยังว่าง"
 *   DCTK ทำเครื่องหมายช่องบังคับด้วย class ที่มีคำว่า required และใส่ * ไว้ใน label
 *   คืนรายการ "ป้ายช่อง" ที่บังคับแต่ยังไม่มีค่า เพื่อบอกสาเหตุได้ตรงจุด
 */
async function findEmptyRequired(page: Page): Promise<string[]> {
  return await page.evaluate(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const labelOf = (el: Element): string => {
      // หา label ที่ใกล้ที่สุด — DCTK วาง label ไว้ใน div พี่น้องฝั่งซ้าย
      let n: Element | null = el;
      for (let i = 0; i < 6 && n; i++) {
        const row = n.closest("div.form-group, div.row, td, tr");
        if (row) {
          const t = (row as HTMLElement).innerText?.replace(/\s+/g, " ").trim();
          if (t && t.length < 120) return t;
        }
        n = n.parentElement;
      }
      return (el as HTMLInputElement).id || (el as HTMLInputElement).name || "(ไม่ทราบชื่อช่อง)";
    };
    const nodes = document.querySelectorAll<HTMLElement>(
      "input[class*='required'], select[class*='required'], textarea[class*='required']," +
      " [class*='required'] input, [class*='required'] select, [class*='required'] textarea," +
      " input[aria-required=true], select[aria-required=true]",
    );
    for (const el of Array.from(nodes)) {
      if (el.offsetParent === null) continue;                       // ไม่เห็นบนจอ = ไม่นับ
      if ((el as HTMLInputElement).disabled) continue;
      const v = String((el as HTMLInputElement).value ?? "").trim();
      if (v && v !== "-" && v !== "--เลือก--") continue;
      const lb = labelOf(el);
      if (!seen.has(lb)) { seen.add(lb); out.push(`${lb} [${el.id || el.getAttribute("name") || "?"}] = ${JSON.stringify(v)}`); }
    }
    return out.slice(0, 12);
  }).catch(() => [] as string[]);
}

async function reportSaveErrors(page: Page, where: string): Promise<string[]> {
  const msgs = await page.evaluate(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (t?: string) => {
      const v = (t ?? "").replace(/\s+/g, " ").trim();
      if (v && v.length > 3 && !seen.has(v)) { seen.add(v); out.push(v); }
    };
    document.querySelectorAll(
      ".validation-summary-errors, .field-validation-error, .text-danger, [class*=alert-danger]",
    ).forEach((n) => push((n as HTMLElement).innerText));
    // ⚠ DCTK บางหน้าขึ้น error เป็น "กล่องข้อความ" ไม่ใช่ข้อความในฟอร์ม
    //   ถ้าดูแต่ element ในฟอร์มจะไม่เห็นอะไรเลย แล้วเข้าใจผิดว่าบันทึกผ่าน
    document.querySelectorAll("#dialogbox, .k-window, [class*='odal'], [id*='ialog']").forEach((d) => {
      if ((d as HTMLElement).offsetParent !== null) push((d as HTMLElement).innerText);
    });
    // กรองข้อความที่ "ไม่ใช่ error" ออก — DCTK ใช้กล่องเดียวกันแสดงสถานะกำลังทำงานด้วย
    //   ถ้าไม่กรอง จะเข้าใจผิดว่า "กำลังประมวลผล กรุณารอสักครู่" คือข้อผิดพลาด
    const NOISE = /กำลังประมวลผล|กรุณารอ|please wait|loading/i;
    return out.filter((t) => !NOISE.test(t) && t.replace(/Message Info\.?|×/gi, "").trim().length > 5);
  }).catch(() => [] as string[]);
  if (!msgs.length) return [];
  log(`  ✗ ${where}: DCTK ไม่ยอมบันทึก —`);
  for (const m of msgs.slice(0, 6)) log(`      ${m.slice(0, 200)}`);
  return msgs;
}

/** Page 2 ขั้น 1 — เปิด tab ใหม่ + รอฟอร์มพร้อม (แยกออกเพื่อ inspect) */
export async function fillPage2Open(page: Page): Promise<Page> {
  log("Page 2: invoice (เปิดฟอร์ม)");
  // รอ Page 1 save เสร็จ (network นิ่ง) ก่อนสลับ tab
  try { await page.waitForLoadState("networkidle", { timeout: 10000 }); } catch { /* */ }
  await page.click(S.SEL_TAB2);
  await sleep(1000); // รอ tab transition — ปุ่ม "เพิ่มข้อมูล" รอต่อด้านล่างอีกจนกว่าจะโผล่

  const context = page.context();
  const addBtn = page.locator(S.SEL_BTN_INVOICE_ADD);
  try {
    await addBtn.waitFor({ state: "visible", timeout: 20000 });
  } catch (e) {
    // ปุ่มเพิ่มใบกำกับไม่โผล่ = ส่วนใหญ่เพราะหน้า 1 ยังไม่ถูกบันทึก → บอกเหตุผลจริงก่อนตาย
    const errs = await reportSaveErrors(page, "Page 2 (เปิดฟอร์ม)");
    if (errs.length) throw new Error(`เปิดฟอร์มใบกำกับไม่ได้ — ${errs.slice(0, 3).join(" | ").slice(0, 300)}`);
    throw e;
  }
  // ปุ่มโผล่แล้วแต่กดไม่ติด = หน้า 1 ยังไม่ถูกบันทึก (DCTK ปิดปุ่มไว้จนกว่าจะมีเลขที่ใบขน)
  const addDisabled = await page.evaluate((sel: string) => {
    const b = document.querySelector(sel) as HTMLElement | null;
    if (!b) return true;
    const cls = b.className || "";
    return /disabled|k-state-disabled/i.test(cls) || (b as HTMLButtonElement).disabled === true;
  }, S.SEL_BTN_INVOICE_ADD).catch(() => false);
  if (addDisabled) {
    const empty = await findEmptyRequired(page);
    const why = empty.length ? ` · ช่องบังคับที่ว่าง: ${empty.slice(0, 3).join(" | ")}` : "";
    throw new Error(`หน้า 1 ยังไม่ถูกบันทึก — ปุ่ม "เพิ่มข้อมูล" ของใบกำกับยังกดไม่ได้${why}`.slice(0, 350));
  }
  await sleep(500);

  // retry คลิก "เพิ่มข้อมูล" จนกว่า tab ใหม่จะเปิด (สูงสุด 3 ครั้ง)
  let newPage: Page | null = null;
  for (let attempt = 0; attempt < 3 && !newPage; attempt++) {
    const pagesBefore = [...context.pages()];
    try { await addBtn.click({ timeout: 8000 }); } catch { await addBtn.click({ force: true }); }
    // รอ tab ใหม่ ~20 วิ
    for (let i = 0; i < 40; i++) {
      const np = context.pages().find((p) => !pagesBefore.includes(p));
      if (np) { newPage = np; break; }
      await page.waitForTimeout(500);
    }
    if (!newPage) log(`  ⚠ tab ใหม่ยังไม่เปิด (ครั้งที่ ${attempt + 1}) — ลองคลิกซ้ำ`);
  }

  if (newPage) {
    page = newPage;
    try { await page.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch { /* */ }
    await page.bringToFront();
    log(`  → switched ไปยัง tab ใหม่: ${page.url()}`);
  } else {
    log("  → ไม่พบ tab ใหม่ — ใช้ page เดิม (Page 1 อาจ save ไม่ผ่าน)");
  }

  // รอ #InvoiceNo (ฟอร์มใบกำกับพร้อม) — รอนานขึ้น + retry bringToFront
  for (let i = 0; i < 3; i++) {
    try { await page.waitForSelector(S.SEL_INVOICE_NO, { state: "visible", timeout: 20000 }); break; }
    catch { await page.bringToFront().catch(() => {}); await sleep(2000); }
  }
  try { await page.waitForLoadState("networkidle", { timeout: 10000 }); } catch { /* */ }
  await page.waitForTimeout(1500);
  return page;
}

/** Page 2 ขั้น 2 — กรอกฟิลด์ + Save&Close (แยกออกเพื่อ inspect) */
// หมายเหตุ: putComboCurrency (force-set สกุลเงิน) ถูกลบแล้ว — เคยทำให้ได้ค่ายาวเกิน 3 ตัว
//   ตอนนี้สกุลเงินกรอกผ่าน comboPickSimple (ราคา) / comboPickGridRow (ค่าระวาง+ประกัน) ใน fillPage2Fill

export async function fillPage2Fill(page: Page, r: Record): Promise<Page> {
  // รอฟอร์มใบกำกับโหลดเสร็จ (tab ใหม่อาจยังโหลดอยู่) ก่อนกรอก
  await page.waitForSelector(S.SEL_INVOICE_NO, { state: "visible", timeout: 15000 });
  await sleep(500);
  await put(page, r, "invoice_number", S.SEL_INVOICE_NO, r.invoice_no ?? "");
  await putDate(page, r, "invoice_date", S.SEL_INVOICE_DATE, String(r.invoice_date ?? ""));
  await putCombo(page, r, "consignee_name", S.SEL_CONSIGNEE_INPUT, String(r.consignee ?? ""));

  const term = String(r.term ?? "").trim().toUpperCase();
  const currency = String(r.currency ?? "").trim().toUpperCase() || "USD";
  await putKendoDd(page, r, "incoterms", S.SEL_TERM_DROPDOWN, term);

  // ==========================================================================
  // ตารางราคา Page 2 — กรอกทีละ STEP "แยกขาดจากกัน" ตาม selector ที่ user ให้
  //   แต่ละ step = 1 ช่อง 1 selector 1 วิธี → แก้ step ใดไม่กระทบ step อื่น
  //   ลำดับ (user ยืนยัน): สกุลเงิน → จำนวนเงิน ของแต่ละแถว
  //   วิธีเลือกสกุลเงิน (ห้ามสลับ — พิสูจน์จากผลรันจริง):
  //     • ราคา        = comboPickSimple (พิมพ์→Enter)     ← ได้ "USD" ถูก
  //     • ค่าระวาง    = comboPickGridRow (คลิกแถว grid)   ← พิมพ์→Enter ได้ "0"
  //     • ค่าประกัน   = comboPickGridRow (คลิกแถว grid)
  //   diagCurrency() = อ่านค่าอย่างเดียว (read-only) ไว้ยืนยัน ไม่แตะช่อง
  // ==========================================================================
  const diagCurrency = async (sel: string, label: string): Promise<void> => {
    try {
      const got = (await page.locator(sel).first().inputValue().catch(() => "")).trim();
      log(`  🔬 สกุลเงิน[${label}] = "${got}" (ต้องการ "${currency}")`);
    } catch { /* */ }
  };
  const wantCurrency = allowed(r, "currency") && !!currency;

  // ---- STEP 1: สกุลเงิน "ราคา" (div:6) — พิมพ์ → Enter ----
  if (wantCurrency) { await comboPickSimple(page, S.SEL_CURRENCY_INPUT, currency); await diagCurrency(S.SEL_CURRENCY_INPUT, "ราคา"); }
  // ---- STEP 2: จำนวนเงิน "ราคา" (div:6 termForeign / #_AmountForeign) ----
  await put(page, r, "total_goods_amount", S.SEL_AMOUNT, stripZeroDecimals(r.amount ?? ""));

  // ---- ค่าขนส่งโรงงาน (Forward) — ส่วนบวกจาก EXW ไป FOB (ZECK TSE: +3% หรือค่าขนส่งเหมาต่อใบ)
  //   DCTK คิด FOB = ราคา + ค่าขนส่งโรงงาน เอง · กรอกจำนวนเงินก่อน แล้วเลือกสกุลเงินจริงทีหลัง (แบบเดียวกับค่าระวาง)
  const fwdHead = Number(String((r.__extra_fields__ as { [k: string]: unknown } | undefined)?.forward_foreign ?? "").replace(/,/g, ""));
  if (Number.isFinite(fwdHead) && fwdHead > 0) {
    const got = await setKendoNumeric(page, "_ForwardForeign", fwdHead);
    if (wantCurrency) await selectCurrencyRealClick(page, "_Forward_input", currency);
    await forceCurrencyFields(page, "Forward", currency);
    log(`  🚚 ค่าขนส่งโรงงาน (หัวใบ) = ${fwdHead.toLocaleString()} ${currency} (ช่องตอบกลับ "${got ?? "ไม่เจอช่อง"}")`);
  }

  // ค่าระวาง: กรอกเมื่อ term รวมค่าระวาง (CIF/CFR/CNF/C&F) — DCTK บังคับค่าระวาง > 0
  //   🔑 จาก dump field จริง: ใส่ USD แล้ว _Freight="USD" ทันที แต่ "การกรอกจำนวนเงินทีหลัง"
  //      → DCTK คำนวณใหม่ → รีเซ็ต _Freight กลับเป็น "0" (เพราะแถวยัง aria-selected=false)
  //   ทางแก้: **กรอกจำนวนเงินก่อน → ใส่สกุลเงินเป็นอันสุดท้าย** (ไม่มีอะไรมารีเซ็ตหลัง USD)
  // 🔑 ensureCurrency: ถ้าช่องสกุลเงิน "เป็นค่าที่ต้องการอยู่แล้ว" (DCTK เติมให้จากสกุลเงินราคา) → **ข้าม ไม่แตะ**
  //   (เดิม comboPickSimple ไป fill("") ลบ USD ที่ถูกอยู่แล้ว → commit ไม่ติด → เด้งเป็น "0" = บั๊กตัวจริง)
  //   แตะเฉพาะกรณีค่าผิด/ว่างเท่านั้น
  const ensureCurrency = async (sel: string, label: string): Promise<void> => {
    if (!wantCurrency) return;
    const cur = (await page.locator(sel).first().inputValue().catch(() => "")).trim().toUpperCase();
    if (cur === currency) { log(`  ✓ สกุลเงิน[${label}] = "${cur}" ถูกอยู่แล้ว (ไม่แตะ)`); return; }
    log(`  ↪ สกุลเงิน[${label}] เดิม="${cur}" ≠ "${currency}" → ใส่ใหม่`);
    await comboPickSimple(page, sel, currency);
    await diagCurrency(sel, label);
  };

  if (term === "CIF" || term === "CFR" || term === "CNF" || term === "C&F") {
    const freightVal = stripZeroDecimals(r.freight ?? "");
    // ---- STEP 3: จำนวนเงิน "ค่าระวาง" ก่อน (div:8 termForeign) ----
    if (freightVal) await put(page, r, "freight_charge", S.SEL_FREIGHT, freightVal);
    // ---- STEP 4: สกุลเงิน "ค่าระวาง" — **เลือกแบบจริง (คลิกแถว)** ----
    //   ⚠ ห้ามเชื่อ text="USD" (DCTK เติมเป็นข้อความ แต่ค่า submit จริงยัง 0) → ต้อง "เลือกแถวจริง" เสมอ
    if (wantCurrency) await selectCurrencyRealClick(page, "_Freight_input", currency);

    // ค่าประกัน — เฉพาะ CIF (CFR ไม่มีประกัน)
    if (term === "CIF") {
      const insuranceVal = stripZeroDecimals(r.insurance ?? "");
      // ---- STEP 5: จำนวนเงิน "ค่าประกัน" ก่อน (div:9 termForeign) ----
      if (insuranceVal) await put(page, r, "insurance_charge", S.SEL_INSURANCE, insuranceVal);
      // ---- STEP 6: สกุลเงิน "ค่าประกัน" — เลือกแบบจริง ----
      if (wantCurrency) await selectCurrencyRealClick(page, "_Insurance_input", currency);
    }
  }

  // น้ำหนัก (ช่องแยกฝั่งขวา — คนละ fieldset กับตารางราคา)
  await put(page, r, "net_weight_kg", S.SEL_TOTAL_NET, String(r.net_weight_kg ?? ""));   // น้ำหนักสุทธิรวม
  await put(page, r, "gross_weight_kg", S.SEL_TOTAL_GROSS, String(r.gross_weight_kg ?? "")); // น้ำหนักรวมหีบห่อ

  // ---- ช่องเสริมจากทะเบียนช่อง (PO, เงื่อนไขชำระเงิน, ที่อยู่ผู้ซื้อ, หมายเหตุ ฯลฯ)
  //   ทำหลังตารางราคา/น้ำหนักเสร็จ เพื่อไม่ให้ recalc ของ Kendo มารีเซ็ตค่าที่เพิ่งกรอก
  await fillFromRegistry(page, r, 2, "header");
  await fillBuyerAddressFallback(page, r);

  // ✅ ตรวจค่าจริงก่อนเซฟ (รอบเดียวรู้ผล): _Freight ต้อง="USD", _FreightForeign ต้อง=จำนวนเงิน
  try {
    const fv = await page.evaluate(() => {
      const g = (n: string) => (document.querySelector(`[name="${n}"]`) as HTMLInputElement | null)?.value ?? "(none)";
      return { _Freight: g("_Freight"), _FreightForeign: g("_FreightForeign"), _FreightBaht: g("_FreightBaht"), _Amount: g("_Amount"), _AmountForeign: g("_AmountForeign") };
    });
    log(`  ✅ ก่อนเซฟ Page 2: ${JSON.stringify(fv)}`);
  } catch { /* */ }

  await captureIfRequested(page, r, "page2");
  if (r.__dry_run__) {
    log("  🧪 dry run: ข้ามการกด Save & Close (Page 2)");
    return page;
  }
  await page.click(S.SEL_BTN_SAVE_CLOSE);
  await sleep(2000);
  // modal "Invoice No ซ้ำ..." (หรือแจ้งเตือนอื่น) เด้ง → กด YES เพื่อบันทึกต่อ
  await dismissAlertIfPresent(page);
  await sleep(1000);
  const p2errs = await captureFormErrors(page);
  if (p2errs.length) {
    log("  ⚠ Page 2 Save&Close — DCTK แสดง error:");
    p2errs.forEach((e) => log("     • " + e.slice(0, 200)));
  }
  // 🔬🔬 DIAGNOSTIC: สภาพหน้าหลัง Save&Close — หาเหตุที่ใบกำกับบางใบ (ZECK) ไม่บันทึก
  try {
    const st = await page.evaluate(() => {
      const out: { [k: string]: unknown } = {};
      out.url = location.href.slice(0, 90);
      // ยังอยู่ฟอร์มใบกำกับ (ExInvoice/Create) ไหม = ยังไม่ปิด/ไม่บันทึก
      out.stillOnInvoiceForm = location.href.includes("ExInvoice");
      // modal/dialog ที่เปิดอยู่ + ข้อความ
      out.modals = Array.from(document.querySelectorAll(".modal.in, .modal.show, .k-window, [role='dialog']"))
        .filter((m) => (m as HTMLElement).offsetParent !== null)
        .map((m) => (m as HTMLElement).innerText.trim().slice(0, 150)).slice(0, 5);
      // ข้อความ error/เตือน "ทุกแบบ" (กว้างกว่า captureFormErrors)
      out.anyMsgs = Array.from(document.querySelectorAll(".text-danger, .field-validation-error, .validation-summary-errors, .alert, [class*='error'], [class*='invalid'], [class*='warning']"))
        .map((e) => (e as HTMLElement).innerText?.trim()).filter((t) => t && t.length > 1 && t.length < 150).slice(0, 8);
      // จำนวนแถวในตารางใบกำกับ (ถ้า 0 = ใบกำกับไม่ถูกเพิ่ม)
      const grids = Array.from(document.querySelectorAll(".k-grid-content"));
      out.gridRowsPerGrid = grids.map((g) => g.querySelectorAll("tr").length).slice(0, 6);
      return out;
    });
    log(`  🔬🔬 หลัง Save&Close Page 2: ${JSON.stringify(st)}`);
  } catch (e) { log(`  🔬🔬 diag หลัง save ล้ม: ${e instanceof Error ? e.message : String(e)}`); }
  await sleep(1000);
  return page;
}

/** กรอกหน้า 2 — เปิด tab + กรอก + Save (wrapper สำหรับ run ปกติ) */
export async function fillPage2(page: Page, r: Record): Promise<Page> {
  const page2 = await fillPage2Open(page);
  // จับเลขใบขน DCTK จาก URL ตั้งแต่ตอนนี้ (referenceNo=DCTK... ใน URL หลัง switched tab)
  //   เก็บไว้ใน record ให้ finalize ใช้เป็น fallback — เผื่อ Save&Close ค้าง (URL ตอน finalize อ่านเลขไม่ได้)
  //   ⇒ ทำให้ auto-reprint ยังทำงานได้แม้ DCTK ค้างตอนพิมพ์
  try {
    const m = (page2.url() || "").match(/DCTK\d+/i);
    if (m) {
      r.__declaration_no__ = m[0].toUpperCase();
      log(`  🧾 จับเลขใบขนตั้งแต่ Page 2: ${r.__declaration_no__}`);
    }
  } catch { /* */ }
  return fillPage2Fill(page2, r);
}

/**
 * แยกใบขนที่รวม "หลายใบกำกับ" เป็นชุดย่อยใบกำกับละชุด (extra_fields.__invoices จากขั้นอ่านเอกสาร)
 *   DCTK เก็บใบกำกับละแถว และรายการสินค้าต้องเพิ่มจากในใบกำกับของตัวเอง:
 *   หน้า 2 (เพิ่มใบกำกับ) → หน้า 3 (รายการของใบนั้น · รายการสุดท้าย = Save&Close ปิดแท็บ) → กลับหน้าหลัก เพิ่มใบถัดไป
 *   ใบจริง ZECK DCTK000036752 = 2611139 (PULLER) · 2611140 (HYDRAULIC DRUM UNIT) · PI2611003 (ของแถม)
 *   ยอดเงิน/ค่าขนส่งโรงงาน/น้ำหนักในหน้า 2 = ผลรวมของรายการในใบนั้น (รวมของแถมด้วย เหมือนใบกำกับเดียวที่ยื่นผ่านแล้ว)
 *   ใบกำกับเดียว = คืน [r] เดิม ไม่แตะอะไร
 */
export function invoiceGroups(r: Record): Record[] {
  const list = (r.__extra_fields__ as { [k: string]: unknown } | undefined)?.__invoices;
  if (!Array.isArray(list) || list.length < 2) return [r];
  const invs = list
    .map((x) => x as { no?: unknown; date?: unknown })
    .map((x) => ({ no: String(x.no ?? "").trim(), date: String(x.date ?? "").trim() }))
    .filter((x) => x.no);
  if (invs.length < 2) return [r];
  const items: Record[] = Array.isArray(r.__items__) ? r.__items__ : [];
  const up = (v: unknown) => String(v ?? "").trim().toUpperCase();
  const groupOf = (it: Record) => {
    const v = up((it.__extra_fields__ as { [k: string]: unknown } | undefined)?.__invoice_no);
    return invs.find((i) => up(i.no) === v)?.no ?? invs[0].no;
  };
  const num = (v: unknown) => { const x = Number(String(v ?? "").replace(/,/g, "")); return Number.isFinite(x) ? x : 0; };
  const round = (x: number, d: number) => Number(x.toFixed(d));
  const out: Record[] = [];
  for (const inv of invs) {
    const its = items.filter((it) => groupOf(it) === inv.no);
    if (!its.length) { log(`  ⚠ ใบกำกับ ${inv.no} ไม่มีรายการสินค้า — ข้าม (DCTK ไม่รับใบกำกับเปล่า)`); continue; }
    const sum = (f: (it: Record) => unknown) => its.reduce((a, it) => a + num(f(it)), 0);
    const fwd = round(sum((it) => (it.__extra_fields__ as { [k: string]: unknown } | undefined)?.forward_foreign), 2);
    out.push({
      ...r,
      invoice_no: inv.no,
      invoice_date: inv.date || r.invoice_date,
      amount: String(round(sum((it) => it.amount), 2)),
      net_weight_kg: String(round(sum((it) => it.net_weight_kg), 3)),
      gross_weight_kg: String(round(sum((it) => it.gross_weight_kg), 3)),
      __items__: its,
      __extra_fields__: { ...(r.__extra_fields__ ?? {}), forward_foreign: fwd > 0 ? String(fwd) : "" },
    });
  }
  return out.length ? out : [r];
}

/**
 * กรอกหน้า 2 + หน้า 3 ของทุกใบกำกับ — ใบกำกับเดียว = fillPage2 → fillPage3 ตามเดิม
 *   คืนแท็บของใบกำกับสุดท้าย (finalize ใช้ต่อ — แท็บปิดแล้วก็สลับกลับแท็บหลักเอง)
 */
export async function fillInvoicesAndItems(page: Page, r: Record): Promise<Page> {
  const groups = invoiceGroups(r);
  if (groups.length > 1) log(`Page 2–3: ใบขนรวม ${groups.length} ใบกำกับ — ${groups.map((g) => `${g.invoice_no} (${(g.__items__ as Record[]).length} รายการ)`).join(" · ")}`);
  let last: Page = page;
  for (let g = 0; g < groups.length; g++) {
    const sub = groups[g];
    if (groups.length > 1) {
      log(`── ใบกำกับ ${g + 1}/${groups.length}: ${sub.invoice_no} ──`);
      detailProgress(`ใบกำกับ ${g + 1}/${groups.length}`);
    }
    checkStop();
    last = await fillPage2(page, sub);
    if (sub.__declaration_no__ && !r.__declaration_no__) r.__declaration_no__ = sub.__declaration_no__;
    checkStop();
    await fillPage3(last, sub);
    // โหมดทดสอบไม่บันทึก: แท็บใบกำกับยังเปิดค้าง เพิ่มใบถัดไปต่อไม่ได้ → หยุดที่ใบแรก
    if (r.__dry_run__ && g < groups.length - 1) {
      log(`  🧪 dry run: กรอกเฉพาะใบกำกับแรก (ใบถัดไปต้องบันทึกใบแรกก่อน)`);
      break;
    }
    if (g < groups.length - 1) {
      // รายการสุดท้ายของใบนี้ Save&Close แล้วแท็บปิด → กลับแท็บหลัก รอให้ตารางใบกำกับรีเฟรชก่อนเพิ่มใบถัดไป
      await page.bringToFront().catch(() => { /* */ });
      await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => { /* */ });
      await sleep(1500);
    }
  }
  return last;
}

/**
 * อ่านค่า "ที่ DCTK ถืออยู่จริง" ในกลุ่มช่องพิกัด/สินค้า ของฟอร์มรายการ (หน้า 3)
 *
 * ⚠ Kendo combo มี 2 ชั้น: input ที่เห็น (text) กับ hidden ที่ส่งไป server (value)
 *   ถ้า text ถูกแต่ value ว่าง/ไม่ได้เลือกจากรายการ → server ตอบ "ค้นหาข้อมูลไม่พบ"
 *   ไม่มี dump นี้จะไล่บั๊กไม่ได้เลย เพราะ log เห็นแค่ข้อความ error ลอย ๆ
 */
async function dumpTariffWidgets(page: Page): Promise<void> {
  const widgets = await page.evaluate(() => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const jq = (window as any).$;
    const read = (id: string): string => {
      const el = (document.getElementById(id) ?? document.querySelector(`[name="${id}"]`)) as HTMLInputElement | null;
      if (!el) return "(ไม่มีช่อง)";
      const w = jq ? (jq(el).data("kendoComboBox") || jq(el).data("kendoDropDownList") || jq(el).data("kendoAutoComplete")) : null;
      if (!w) return `(ไม่ใช่ Kendo) value=${el.value}`;
      let item = "ไม่"; let text = "";
      try { item = w.dataItem() ? "ใช่" : "ไม่"; } catch { item = "อ่านไม่ได้"; }
      try { text = String(w.text()); } catch { text = "(อ่านไม่ได้)"; }
      return `value=${JSON.stringify(String(w.value()))} text=${JSON.stringify(text)} เลือกจากรายการ=${item}`;
    };
    // ไล่ทุก input ที่ id/name เกี่ยวกับพิกัด/สินค้า — กันกรณี "selector ที่เราคิดว่าใช่" ไปตรงช่องอื่น
    const all: string[] = [];
    document.querySelectorAll<HTMLInputElement>("input, select, textarea").forEach((el) => {
      const key = `${el.id}|${el.name}`;
      if (!/Tariff|Statistic|Product|GoodsUnit/i.test(key)) return;
      const vis = (el as HTMLElement).offsetParent !== null;
      all.push(`${el.id || "(ไม่มี id)"} name=${el.name || "-"} type=${el.type} เห็นบนจอ=${vis ? "ใช่" : "ไม่"} value=${JSON.stringify((el.value ?? "").slice(0, 30))}`);
    });
    return {
      ประเภทพิกัด: read("ExportTariff_input"),
      พิกัดศุลกากร: read("TariffCode"),
      รหัสสถิติ: read("StatisticalCode_input"),
      ลำดับอัตราอากร: read("TariffSeq_input"),
      รหัสสินค้า: read("ProductCode_input"),
      __ทุกช่องที่เกี่ยวข้อง__: all.join("\n        "),
    };
  }).catch((err: unknown) => { log(`     ⚠ อ่านค่าช่องไม่ได้: ${String(err).slice(0, 120)}`); return null; });
  if (widgets) for (const [k, v] of Object.entries(widgets)) log(`     🔬 ${k}: ${v}`);
}

/**
 * เช็คว่ามี modal แจ้งเตือนเด้งไหม (ไม่ใช่ทุกลูกค้า) — ถ้ามีกด Yes
 * รอแบบ optional: ถ้าไม่เด้งภายในเวลาสั้นๆ ก็ผ่านไป ไม่ throw
 */
async function dismissAlertIfPresent(page: Page): Promise<void> {
  // รอ modal ใด ๆ ที่ visible (รองรับทั้ง #myModalAlert และ modal Bootstrap อื่น)
  const modalSel = `${S.SEL_MODAL_ALERT}.in, ${S.SEL_MODAL_ALERT}:visible, .modal.in:visible, .modal.show:visible`;
  try {
    await page.waitForSelector(modalSel, { timeout: 2500 });
  } catch {
    return; // ไม่มี modal — ปกติ
  }
  // กล่อง "แจ้งเตือน" ที่ไม่มีข้อความอะไรเลย (มีแค่ × / YES / NO) = แม่แบบที่ DCTK ฝังไว้ในหน้า ไม่ใช่คำถามจริง
  //   ปุ่มของมันกดไม่ได้ เดิมเสียเวลาลองกด ~6 วินาทีทุกครั้ง (log ย้อนหลัง: 49 ครั้งใน 30 ใบ แล้วใบก็บันทึกผ่านทุกครั้ง)
  //   ดูเฉพาะกล่องที่ "มีปุ่ม YES และมองเห็นอยู่" — หน้าเดียวกันมีกล่อง "กำลังประมวลผล" ซ่อนอยู่ด้วย
  const bodyText = await page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll<HTMLElement>(".modal, #myModalAlert"))
      .filter((m) => m.offsetParent !== null || getComputedStyle(m).display === "block")
      .filter((m) => Array.from(m.querySelectorAll("button")).some((b) => /YES|ตกลง|ใช่|OK/i.test(b.innerText || "")));
    return boxes.map((m) => (m.innerText || "").replace(/×|แจ้งเตือน|YES|NO|OK|ตกลง|ยกเลิก/gi, "").replace(/\s+/g, "")).join("");
  }).catch(() => "x");
  if (!bodyText) { log("  ⏭ กล่องแจ้งเตือนว่าง (ไม่มีข้อความ) — ข้าม"); return; }
  // กดปุ่ม YES/ตกลง — ลอง selector เดิมก่อน, ไม่ได้ค่อยหาปุ่มด้วย text
  try {
    await page.click(S.SEL_MODAL_ALERT_YES, { timeout: 3000 });
    log("  ✓ กดยืนยัน modal (Yes)");
  } catch {
    // fallback: ปุ่มใน modal ที่ข้อความเป็น YES / ตกลง / ใช่
    const yesBtn = page.locator(
      ".modal.in button:visible, .modal.show button:visible, #myModalAlert button:visible",
    ).filter({ hasText: /YES|ตกลง|ใช่|OK/i }).first();
    try {
      await yesBtn.click({ timeout: 3000 });
      log("  ✓ กดยืนยัน modal (Yes ด้วย text)");
    } catch (e) {
      // ⚠ ไม่รู้ว่า modal พูดอะไร = ไล่บั๊กไม่ได้ → dump ข้อความ + ปุ่มที่มีจริง
      const what = await page.evaluate(() => {
        const m = document.querySelector(".modal.in, .modal.show, #myModalAlert") as HTMLElement | null;
        if (!m) return null;
        const btns = Array.from(m.querySelectorAll("button, a.btn, input[type=button]"))
          .map((b) => (b as HTMLElement).innerText?.trim() || (b as HTMLInputElement).value || "")
          .filter(Boolean);
        return { text: (m.innerText || "").replace(/\s+/g, " ").trim().slice(0, 180), btns };
      }).catch(() => null);
      log(`  ⚠ พบ modal แต่กด Yes ไม่สำเร็จ: ${e instanceof Error ? e.message : String(e)}`);
      if (what) log(`     🔬 modal ว่า: "${what.text}" · ปุ่มที่มี: ${what.btns.join(" / ") || "(ไม่มีปุ่ม)"}`);
      return;
    }
  }
  await page.waitForSelector(modalSel, { state: "hidden", timeout: 5000 }).catch(() => {});
  await sleep(800);
}

/**
 * ตั้งค่าตัวเลขของช่อง Kendo NumericTextBox แบบ "ถึงตัว widget จริง"
 *
 * ช่องเงินในหน้า 3 ของ DCTK เป็น Kendo NumericTextBox ซึ่งมี input 2 ตัวซ้อนกัน:
 * ตัวที่มีชื่อจริง (_FreightForeign) ถูกซ่อนไว้ ส่วนตัวที่เห็นบนจอไม่มีชื่อ
 * ตัวกรอกช่องเสริมจึงไม่ยอมพิมพ์ให้ (กันพิมพ์ผิดช่อง) แล้วค่าระวางรายรายการก็ว่าง
 * พอว่าง DCTK จะเฉลี่ยค่าระวางทั้งใบ "ตามน้ำหนัก" ให้เอง
 *   (เจอจริง Q-Cine IN03462: ตั้งใจใส่แถวละ 228,000 แต่ใบที่ได้ขึ้น 362,695.10 / 93,304.90
 *    ซึ่งคือ 456,000 เฉลี่ยตามน้ำหนัก 14,184.21 : 3,648.95 — ใบของลูกค้าจริงเป็น 228,000 เท่ากัน)
 * ทางแก้: เรียกผ่าน Kendo API ของ widget ตรง ๆ ถ้าไม่มีก็ตั้งค่า input ที่มีชื่อแล้วส่ง event
 */
async function setKendoNumeric(page: Page, name: string, value: number): Promise<string | null> {
  return await page.evaluate(({ n, v }: { n: string; v: number }) => {
    const el = document.querySelector(`[name="${n}"]`) as HTMLInputElement | null;
    if (!el) return null;
    const $ = (window as unknown as { jQuery?: (x: Element) => { data: (k: string) => unknown } }).jQuery;
    const w = $ ? ($(el).data("kendoNumericTextBox") as { value: (x?: number) => void; trigger: (e: string) => void } | undefined) : undefined;
    if (w && typeof w.value === "function") {
      w.value(v);
      try { w.trigger("change"); } catch { /* widget เก่าบางตัวไม่มี trigger */ }
    }
    el.value = String(v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value;
  }, { n: name, v: value }).catch(() => null);
}

/**
 * ตั้งสกุลเงินของแถวค่าใช้จ่าย (Freight/Insurance/Forward ฯลฯ) ให้ครบทั้ง 2 ชั้น
 *   model field (<Prefix>CurrencyCode) + Kendo widget (_<Prefix> / _<Prefix>_input)
 *   Kendo recalc ชอบรีเซ็ต widget เป็น "0" → ตั้งซ้ำตอนท้ายก่อนเซฟ ([[dctk-currency-combo-attempts]])
 */
async function forceCurrencyFields(page: Page, prefix: string, cur: string): Promise<void> {
  if (!cur) return;
  await page.evaluate(({ p, c }: { p: string; c: string }) => {
    for (const sel of [`[name="${p}CurrencyCode"]`, `[name="_${p}"]`, `input[name="_${p}_input"]`]) {
      const el = document.querySelector(sel) as HTMLInputElement | null;
      if (!el) continue;
      el.value = c;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, { p: prefix, c: cur }).catch(() => {});
}

/** ค่าตัวเลข "ของรายการนี้" ที่ต้องกรอกเอง (0 = ไม่ต้องกรอก ปล่อยค่าที่ DCTK เติม/คำนวณ) */
function itemNumber(item: Record, key: string): number {
  const ex = (item.__extra_fields__ ?? {}) as { [k: string]: unknown };
  const raw = ex[key]
    ?? (key === "insurance_foreign" ? item.insurance : undefined)
    ?? (item as unknown as { [k: string]: unknown })[key];
  const n = Number(String(raw ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/**
 * ย้ำค่าเงินรายรายการก่อนกดบันทึก — Kendo คำนวณใหม่ทุกครั้งที่แตะช่องอื่น
 * จึงต้องตั้งค่าซ้ำ "ตอนสุดท้ายก่อนเซฟ" ทั้งแถวสุดท้ายและแถวระหว่างทาง
 */
async function forceItemMoneyBeforeSave(page: Page, item: Record, cur = ""): Promise<void> {
  // ค่าขนส่งโรงงาน (ส่วนบวก EXW→FOB) ต่อรายการ — ถ้าปล่อยว่าง DCTK จะเฉลี่ยจากหัวใบเอง (อาจไม่ตรงที่เอกสารคิดไว้)
  const fwd = itemNumber(item, "forward_foreign");
  if (fwd > 0) {
    await forceCurrencyFields(page, "Forward", cur);
    const got = await setKendoNumeric(page, "_ForwardForeign", fwd);
    log(`  🚚 ย้ำค่าขนส่งโรงงานรายรายการก่อนเซฟ = ${fwd.toLocaleString()} ${cur} (ช่องตอบกลับ "${got ?? "ไม่เจอช่อง"}")`);
  }
  // ช่องเงิน — DCTK เฉลี่ยให้เองถ้าปล่อยว่าง (ตามน้ำหนัก ซึ่งไม่ใช่สิ่งที่ใบกำกับเขียนไว้)
  const freight = itemNumber(item, "freight_foreign");
  if (freight > 0) {
    const got = await setKendoNumeric(page, "_FreightForeign", freight);
    log(`  🔑 ย้ำค่าระวางรายรายการก่อนเซฟ = ${freight.toLocaleString()} (ช่องตอบกลับ "${got ?? "ไม่เจอช่อง"}")`);
  }
  const ins = itemNumber(item, "insurance_foreign");
  if (ins > 0) {
    const got = await setKendoNumeric(page, "_InsuranceForeign", ins);
    log(`  🔑 ย้ำค่าประกันรายรายการก่อนเซฟ = ${ins.toLocaleString()} (ช่องตอบกลับ "${got ?? "ไม่เจอช่อง"}")`);
  }
  // ช่องปริมาณ — ถ้าผู้ใช้แก้ค่าในหน้าเว็บ ค่านั้นต้องชนะค่าที่เราคำนวณจากน้ำหนัก/จำนวนหีบห่อ
  //   (เป็น Kendo NumericTextBox เหมือนกัน ตัวกรอกช่องเสริมจึงพิมพ์ให้ไม่ได้)
  for (const [key, name, label] of [
    ["inv_quantity", "InvQuantity", "ปริมาณในใบกำกับ"],
    ["quantity", "Quantity", "ปริมาณในใบขน"],
    // ⚠ "ปีสินค้า" ก็เป็นช่องแบบเดียวกันและตั้งไม่ติดเหมือนกัน (DCTK ค้างที่ 2024 ทั้งที่ Master สั่ง 2026)
    //   แต่ยังไม่ใส่ไว้ตรงนี้ — ใบขนจริงที่พิมพ์ออกมาไม่โชว์ช่องนี้ จึงยังไม่มีเฉลยว่าค่าไหนถูก
    //   และ Master ของลูกค้ารายอื่นมีปีเก่าค้างอยู่ (COCOS 2016 · THANAKORN 2021) ถ้าเปิดพรวดเดียว
    //   จะไปเปลี่ยนใบของรายที่เขายังไม่ได้แจ้งอะไรมา → รอให้ผู้ใช้ยืนยันก่อน
  ] as const) {
    const q = itemNumber(item, key);
    if (q > 0) {
      const got = await setKendoNumeric(page, name, q);
      log(`  🔑 ย้ำ${label}ก่อนเซฟ = ${q.toLocaleString()} (ช่องตอบกลับ "${got ?? "ไม่เจอช่อง"}")`);
    }
  }
}

/**
 * เอาติ๊ก "ใช้สิทธิ์ชดเชยอากร" ออกก่อนบันทึกรายการ — เฉพาะลูกค้าที่ตั้ง preset __no_compensation=1
 *   DCTK ติ๊กช่องนี้ให้เองตามคลังสินค้าบางตัว (ZECK: STEEL REEL · FIXED JOINT · HYDRAULIC DRUM DRIVE · DRUM STAND)
 *   แต่ใบที่ทีมยื่นจริงไม่ขอสิทธิ์นี้เลย (36713 · 36752) → ปล่อยไว้ = ยื่นขอสิทธิ์โดยไม่ตั้งใจ
 */
async function clearCompensationIfPreset(page: Page, r: Record): Promise<void> {
  if (String(r.__no_compensation ?? "").trim() !== "1") return;
  const res = await page.evaluate(() => {
    const el = document.querySelector("#chkUseCompensation") as HTMLInputElement | null;
    if (!el) return "ไม่เจอช่อง";
    if (!el.checked) return "ไม่ได้ติ๊กอยู่แล้ว";
    el.click();
    if (el.checked) { el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); }
    return el.checked ? "เอาออกไม่ได้" : "เอาติ๊กออกแล้ว";
  }).catch((e) => `error: ${String(e).slice(0, 80)}`);
  log(`  🚫 ใช้สิทธิ์ชดเชยอากร: ${res}`);
}

/**
 * กรอกฟิลด์รายการสินค้า 1 รายการ (ไม่กดปุ่ม Save/Add)
 * อ่านค่าจาก item (__items__) แต่ใช้ field-rule gating จาก r (ลูกค้าเดียวกัน)
 */
async function fillOneGoodsItem(
  page: Page,
  r: Record,
  item: Record,
  itemIndex = 0,
  itemTotal = 1,
): Promise<void> {
  // === ทำตาม flow Python ที่เคยสำเร็จ (rpa_import.py fill_page3) เป๊ะ ===
  //   Python กรอกเฉพาะ: desc, น้ำหนัก×2+หน่วย×2, net/gross kg, volume+container, ราคา+ประกัน
  //   ⚠ Python "ไม่แตะ" ช่องพิกัด/Brand/descThai/descEng → DCTK เติมพิกัดเอง (ห้ามรบกวน)
  // รหัสสินค้า (description) = combo ที่ "ต้องเลือกจาก master เท่านั้น"
  //   → comboPickStrict: เลือกแถวที่ match; ไม่เจอ → throw (หยุด+แจ้ง ห้ามกรอกมั่ว ตามคู่มือ)
  const descVal = String(item.description ?? "").trim();
  if (allowed(r, "description_eng") && descVal) {
    await comboPickStrict(page, S.SEL_DESC_INPUT, descVal, "รหัสสินค้า");
    // หลังเลือกรหัสสินค้า DCTK auto-fill พิกัด/หน่วย (ใช้เวลา โดยเฉพาะบน VM ที่ช้า)
    //   → ปิด dropdown ที่อาจค้าง + รอ DCTK เติมเสร็จ + รอช่องน้ำหนักพร้อม ก่อนกรอก (กันค้าง/timeout ยาว)
    // ⚠ Escape กับ Kendo ComboBox = "ยกเลิกการเลือก" → ช่องรหัสสินค้ากลับไปว่าง
    //   ย้ายโฟกัสออกด้วย blur ก่อน แล้วค่อย Escape ปิด dropdown ที่ค้าง (ตอนนั้นไม่มีอะไรให้ยกเลิกแล้ว)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()).catch(() => { /* */ });
    await sleep(300);
    await page.keyboard.press("Escape").catch(() => { /* */ });
    await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => { /* */ });
    await sleep(1500);
    // ตรวจซ้ำว่ารหัสสินค้ายังอยู่ — ถ้าหาย DCTK จะไม่เติมพิกัดให้ แล้วไปพังตอนบันทึกแบบไล่เหตุไม่เจอ
    const descNow = await page.evaluate((sel: string) => {
      const el = document.querySelector(sel) as HTMLInputElement | null;
      return (el?.value ?? "").trim();
    }, S.SEL_DESC_INPUT).catch(() => "");
    if (!descNow) {
      log(`  ↻ รหัสสินค้าหายหลังปิด dropdown — เลือกใหม่อีกครั้ง`);
      await comboPickStrict(page, S.SEL_DESC_INPUT, descVal, "รหัสสินค้า");
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()).catch(() => { /* */ });
      await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => { /* */ });
      await sleep(1500);
      const again = await page.evaluate((sel: string) => {
        const el = document.querySelector(sel) as HTMLInputElement | null;
        return (el?.value ?? "").trim();
      }, S.SEL_DESC_INPUT).catch(() => "");
      if (!again) throw new Error(`รหัสสินค้า: เลือก "${descVal}" แล้วค่าไม่ติดในช่อง (DCTK ไม่รับ) — ตรวจ master สินค้าของลูกค้ารายนี้`);
    }
    log(`  ✓ รหัสสินค้าในช่อง = "${descNow || descVal}"`);
    // รอช่องน้ำหนัก (SEL_NET_TON_1) ปรากฏ + พร้อมกรอก ก่อนไปต่อ (poll ~16s แทนรอ default 30s/ช่อง)
    await page.waitForSelector(S.SEL_NET_TON_1, { state: "visible", timeout: 16000 }).catch(() => {
      log("  ⚠ ช่องน้ำหนัก (Page 3) ยังไม่ขึ้นหลังเลือกสินค้า — ลองกรอกต่อ");
    });
  }

  // ไม่ได้เลือกสินค้าจากคลังของ DCTK → DCTK จะไม่เติม "ประเภทพิกัดขาออก" กับ "ยี่ห้อสินค้า" ให้
  //   ซึ่งเป็นช่องบังคับ ถ้าปล่อยว่างจะบันทึกหน้า 3 ไม่ผ่าน:
  //   "ไม่สามารถบันทึกข้อมูลได้ · ประเภทพิกัดขาออก: ไม่สามารถว่างได้ · ยี่ห้อสินค้า: ไม่สามารถว่างได้"
  //   → กรอกเองจากค่าใน Master (ตรงกับที่ตกลงกับคุณแนทว่า "ตรงนี้จะเหมือนเดิมทุกรอบ")
  //   ทำเฉพาะตอนไม่ได้เลือกจากคลัง — ถ้าเลือกแล้วยังปล่อยให้ DCTK เติมเองเหมือนเดิม
  if (!descVal) {
    const brandNo = String(item.brand_name ?? r.brand_name ?? "").trim();
    if (brandNo) {
      await clickThenType(page, S.SEL_BRAND, brandNo, { commit: true }).catch(() => { /* */ });
      log(`  ✓ ยี่ห้อสินค้า = ${brandNo} (กรอกเองเพราะไม่ได้เลือกจากคลังสินค้า DCTK)`);
    }
    const etNo = String(item.export_tariff ?? r.export_tariff ?? "").trim();
    if (etNo) {
      await comboPick(page, S.SEL_EXPORT_TARIFF_INPUT, etNo).catch(() => { /* */ });
      log(`  ✓ ประเภทพิกัดขาออก = ${etNo} (กรอกเองเพราะไม่ได้เลือกจากคลังสินค้า DCTK)`);
    }
  }

  // ⚠ ทำตาม Python ที่สำเร็จเป๊ะ: Python "ไม่แตะ" Brand/descThai/descEng/พิกัด/หน่วยช่อง2/ค่าระวาง
  //   เพราะ DCTK auto-fill ช่องเหล่านี้จากรหัสสินค้า การไปกรอกทับ = trigger validation → Save ไม่ผ่าน/tab ไม่ปิด
  //   ช่องเสริมพวกนี้เปิดได้ผ่าน env (RPA_FILL_EXTRA_GOODS=1) เมื่อจำเป็นจริง — default ปิดเหมือน Python
  if (process.env.RPA_FILL_EXTRA_GOODS) {
    const brand = String(item.brand_name ?? r.brand_name ?? "").trim();
    if (brand) await clickThenType(page, S.SEL_BRAND, brand);
    const descThai = String(item.product_description_thai ?? r.product_description_thai ?? "").trim();
    if (descThai) await clickThenType(page, S.SEL_DESC_THAI, descThai);
    const descEngExtra = String(item.description_eng_field ?? "").trim();
    if (descEngExtra) await clickThenType(page, S.SEL_DESC_ENG, descEngExtra);
    const exportTariff = String(item.export_tariff ?? r.export_tariff ?? "").trim();
    if (exportTariff) await comboPick(page, S.SEL_EXPORT_TARIFF_INPUT, exportTariff);
  }

  // คำอธิบายสินค้า 2 ช่อง: DCTK เติมให้เองจากคลังสินค้า "แต่ได้แค่ชื่อสินค้าเปล่า ๆ"
  //   ใบขนจริงที่เจ้าหน้าที่ทำมีรายละเอียดต่อรายการเพิ่มเข้าไปด้วย เช่น
  //     ภาษาไทย  : "PCB-20260407-016⏎แผงวงจรพิมพ์"  (ลูกค้าแผงวงจรพิมพ์ ต้องมีรหัสสินค้าของเขาทุกครั้ง)
  //     ภาษาอังกฤษ: "FROZEN ORGANIC COCONUT WATER⏎ORGANIC RAW COCONUT WATER … 250ML"
  //   จึงกรอกทับเฉพาะเมื่อ "ค่าที่เรามี ต่างจากที่ DCTK เติมไว้" เท่านั้น
  //   (ไม่แตะพร่ำเพรื่อ เพราะการกรอกทับโดยไม่จำเป็นเคยทำให้ Save ไม่ผ่าน)
  //   ⚠ Master ตั้ง "ไม่กรอก" (off) = ใช้ค่าที่ DCTK เติมจากคลังสินค้า ห้ามพิมพ์ทับ
  //     (เดิมลูปนี้ไม่เช็ค off → ตั้ง off แล้ว AI ก็ยังแปลไทยเองมาพิมพ์ทับอยู่ดี)
  for (const [sel, val, label, keys] of [
    [S.SEL_DESC_THAI, String(item.product_description_thai ?? "").trim(), "คำอธิบายภาษาไทย", ["product_description_thai"]],
    [S.SEL_DESC_ENG, String(item.description_eng_field ?? "").trim(), "คำอธิบายภาษาอังกฤษ", ["product_description_eng", "description_eng_field"]],
  ] as const) {
    if (!val) continue;
    if (keys.some((k) => offField(r, k))) {
      log(`  ⏭ ${label}: Master ตั้ง "ไม่กรอก" — ใช้ค่าที่ DCTK เติมจากคลังสินค้า`);
      continue;
    }
    try {
      const now = await page.evaluate((sl: string) => {
        const el = document.querySelector(sl) as HTMLTextAreaElement | null;
        return (el?.value ?? "").trim();
      }, sel).catch(() => "");
      const same = now.replace(/\s+/g, " ") === val.replace(/\s+/g, " ");
      if (same) continue;
      await clickThenType(page, sel, val, { commit: true });
      log(`  ✓ ${label} = ${val.replace(/\n/g, " ⏎ ").slice(0, 52)}`);
    } catch (e) {
      log(`  ⏭ กรอก${label}ไม่ได้ — ข้าม (${e instanceof Error ? e.message.slice(0, 50) : ""})`);
    }
  }

  const netTon = String(item.net_weight_ton ?? "");
  const unit = String(item.unit_code ?? r.unit_code ?? "");
  // หน่วยช่อง 2 = "หน่วยปริมาณในใบขนฯ" (QuantityUnitCode) — DCTK auto-fill ตามพิกัด (เช่นไข่=C62)
  //   ⚠ ต้องตรง "หน่วยหลังพิกัด (C62)" ไม่งั้น save ไม่ผ่าน [[dctk-customs-unit-c62]]
  //   ใช้ customs_unit_code (item/preset) ถ้ามีระบุชัด; ถ้าไม่มี → "ไม่แตะ" ปล่อยค่าที่ DCTK เติมไว้
  // ⚠ ใช้ || ไม่ใช่ ?? — เพราะ item.customs_unit_code อาจเป็น "" (string ว่าง) ซึ่ง ?? ไม่ fallback
  //   ลำดับ: item ก่อน → preset/header (r.customs_unit_code = preset เช่น KASEMCHAI=TNE)
  const customsUnit = String(
    item.customs_unit || item.customs_unit_code || r.customs_unit_code || "",
  ).trim();

  // ⚠ ตัวเลขในช่องปริมาณ ต้อง "อยู่ในหน่วยของช่องนั้น" ไม่ใช่ใส่ตันเสมอ
  //   ของเดิมกรอก net_weight_ton ลงทั้งสองช่องโดยไม่ดูหน่วย → ผิดทุกใบที่หน่วยไม่ใช่ตัน
  //   ลูกค้าแจ้งจริง: ช่องปริมาณในใบขนของ AUSTRALASIAN (หน่วย KGM) ได้ 110.000
  //   ทั้งที่ต้องเป็น 110,000.000 (คือ 110 ตัน = 110,000 กก.)
  //   เทียบกับใบขนจริงแล้วรูปแบบคือ:  TNE→ตัน · KGM/LTR→กิโลกรัม · หน่วยหีบห่อ(BX/CS)→จำนวนหีบห่อ
  const numOf = (v: unknown) => {
    const n = Number(String(v ?? "").replace(/,/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  const netKg = numOf(item.net_weight_kg);
  const packQty = numOf(item.volume ?? item.container_or_volume_qty);
  const packUnit = String(item.container_unit ?? item.container_unit_code ?? "").trim().toUpperCase();
  /** ค่าปริมาณที่ต้องกรอก เมื่อช่องนั้นใช้หน่วย unitCode */
  const qtyFor = (unitCode: string, label: string): string => {
    const u = unitCode.trim().toUpperCase();
    if (!u) return netTon;                                   // ไม่รู้หน่วย → เหมือนเดิม
    if (["TNE", "TON", "TO", "MT"].includes(u)) return netTon;
    if (["KGM", "KG", "LTR", "L"].includes(u)) {
      // LTR ของน้ำมะพร้าว/น้ำมัน = ใช้ตัวเลขน้ำหนักสุทธิเป็นกิโลกรัม (ตรงกับใบขนจริง)
      if (netKg > 0) {
        if (String(netKg) !== netTon) log(`  📐 ปริมาณ${label}: หน่วย ${u} → ใช้ ${netKg.toLocaleString()} (ไม่ใช่ ${netTon} ซึ่งเป็นตัน)`);
        return String(netKg);
      }
      return netTon;
    }
    // หน่วยที่ไม่ใช่น้ำหนัก/ปริมาตร (MTK ตารางเมตร · C62 ชิ้น · PCS …)
    //   ต้องใช้ "ปริมาณที่ระบุในใบกำกับ" ตรง ๆ จะคำนวณจากน้ำหนักไม่ได้
    //   (ลูกค้าแผงวงจรพิมพ์คิดเป็นตารางเมตร: 90.246 MTK ไม่เกี่ยวกับน้ำหนัก 696 กก.)
    const invQty = numOf(item.quantity ?? item.inv_quantity);
    if (invQty > 0 && !["TNE", "TON", "TO", "MT", "KGM", "KG", "LTR", "L"].includes(u) && u !== packUnit) {
      log(`  📐 ปริมาณ${label}: หน่วย ${u} → ใช้ค่าจากใบกำกับ ${invQty.toLocaleString()}`);
      return String(invQty);
    }
    // หน่วยหีบห่อ (BX/CS/CT/…) — ใช้จำนวนหีบห่อ เฉพาะเมื่อหน่วยตรงกับหน่วยหีบห่อจริง
    //   ไม่เดาเมื่อหน่วยแปลก → คงพฤติกรรมเดิมไว้
    if (packQty > 0 && u === packUnit) {
      log(`  📐 ปริมาณ${label}: หน่วย ${u} → ใช้จำนวนหีบห่อ ${packQty.toLocaleString()}`);
      return String(packQty);
    }
    return netTon;
  };

  // Python กรอกหน่วยช่อง 1 ด้วย unit (net_weight_unit_code) — ทำตามเป๊ะ
  await put(page, r, "net_weight_ton", S.SEL_NET_TON_1, qtyFor(unit, "ในใบกำกับ"));
  await putCombo(page, r, "net_weight_unit_code", S.SEL_UNIT_1, unit);
  await put(page, r, "net_weight_ton", S.SEL_NET_TON_2, qtyFor(customsUnit || unit, "ในใบขน"));
  // ช่อง 2: กรอกเฉพาะเมื่อมี customs_unit ระบุชัด — ไม่งั้นปล่อย C62 ที่ DCTK เติมตามพิกัด
  if (customsUnit) {
    await putCombo(page, r, "customs_unit_code", S.SEL_UNIT_2, customsUnit);
  } else {
    log(`  ⏭ ช่องหน่วยปริมาณในใบขน (ช่อง 2): ไม่มี customs_unit ระบุ → ปล่อยค่าที่ DCTK เติม (กันชน C62)`);
  }

  await put(page, r, "net_weight_kg", S.SEL_NET_KG, String(item.net_weight_kg ?? ""));
  await put(page, r, "gross_weight_kg", S.SEL_GROSS_KG, String(item.gross_weight_kg ?? ""));

  await put(page, r, "container_or_volume_qty", S.SEL_VOLUME, String(item.volume ?? ""));
  // หน่วยหีบห่อ: ถ้าลูกค้าตั้ง preset (กำหนดเอง เช่น THANAKORN=1F) → preset ชนะค่า item เสมอ
  //   (item.container_unit อาจเป็นค่าดิบจาก AI เช่น "BAG" จาก "FLEXI BAG" ซึ่ง DCTK หาไม่เจอ → save ไม่ผ่าน)
  //   ไม่มี preset → ใช้ค่า item ตามเดิม
  const presetKeys = (r.__preset_keys__ as Set<string> | undefined);
  const unitIsPreset = presetKeys?.has("container_unit_code");
  const containerUnit = unitIsPreset
    ? String(r.container_unit ?? "")
    : String(item.container_unit ?? r.container_unit ?? "");
  await putCombo(page, r, "container_unit_code", S.SEL_CONTAINER_UNIT, containerUnit);

  // ตารางราคา Page 3 — แยกทีละ step (1 ช่อง 1 selector 1 วิธี เหมือน Page 2)
  const termP3 = String(r.term ?? "").trim().toUpperCase();
  const currencyP3 = String(r.currency ?? "").trim().toUpperCase() || "USD";
  const wantCurP3 = allowed(r, "currency") && !!currencyP3;

  // ---- STEP: จำนวนเงิน "ราคา" (#_AmountForeign) ----
  const amountVal = stripZeroDecimals(item.amount ?? r.amount ?? "");
  log(`  🔬 ราคา Page 3: amountVal="${amountVal}" (item.amount=${JSON.stringify(item.amount)}, r.amount=${JSON.stringify(r.amount)})`);
  await put(page, r, "total_goods_amount", S.SEL_TERM_AMOUNT, amountVal);
  try {
    const filled = await page.locator(S.SEL_TERM_AMOUNT).first().inputValue();
    log(`  🔬 ราคาในช่องหลังกรอก = "${filled}"`);
  } catch (e) {
    log(`  🔬 อ่านราคาในช่องไม่ได้: ${e instanceof Error ? e.message : String(e)}`);
  }

  // ---- STEP: สกุลเงิน "ค่าระวาง" Page 3 (_Freight_input) — **เลือกแบบจริง (คลิกแถว)** ----
  //   ⚠ text อาจ="USD" (carry มา) แต่ค่า submit จริงยัง 0 → ต้อง "เลือกแถวจริง" ให้ aria-selected=true
  //   ทำหลังกรอกจำนวนเงินสินค้าแล้ว (บรรทัดบน) เพื่อไม่ให้ recalc มารีเซ็ตทีหลัง
  //   DCTK บังคับ "สกุลเงินค่าระวาง 3 หลัก" เสมอ แม้ freight=0 (เช่น CFR ที่รวมค่าระวางในราคา เช่น KASEMCHAI)
  if (wantCurP3 && (termP3 === "CIF" || termP3 === "CFR" || termP3 === "CNF" || termP3 === "C&F")) {
    await selectCurrencyRealClick(page, "_Freight_input", currencyP3);
    // force-set สกุลเงินค่าระวาง (กัน Kendo recalc รีเซ็ต / คลิกแถวไม่ติดตอน multi-item) [[dctk-currency-combo-attempts]]
    try {
      await page.evaluate((cur: string) => {
        for (const name of ["FreightCurrencyCode", "_Freight"]) {
          const el = document.querySelector(`[name="${name}"]`) as HTMLInputElement | null;
          if (el) { el.value = cur; el.dispatchEvent(new Event("change", { bubbles: true })); }
        }
        const inp = document.querySelector("#_Freight_input") as HTMLInputElement | null;
        if (inp) { inp.value = cur; inp.dispatchEvent(new Event("change", { bubbles: true })); }
      }, currencyP3);
      log(`  ✓ force-set สกุลเงินค่าระวาง Page 3 = ${currencyP3}`);
    } catch (e) { log(`  ⚠ force-set สกุลเงินค่าระวาง Page 3 ล้ม: ${e instanceof Error ? e.message.slice(0, 50) : ""}`); }
  }

  // ---- STEP: จำนวนเงิน "ค่าประกัน" ต่อ item ----
  //   🔑 บั๊กเดิม: item.insurance=0 → `item.insurance ?? r.insurance` คืน 0 (?? ไม่ fall through ที่ 0)
  //      → กรอก "0" ทับค่า 81.25 ที่ DCTK เติมอัตโนมัติ → detail ประกัน=0 ≠ control → "Message Validate"
  //      บล็อก save → goods ไม่บันทึก → ใบไม่สมบูรณ์ → report ไม่เปิด → พิมพ์ใบขนไม่ออก!
  //   แก้: ใช้ค่า >0 ของ item ก่อน ไม่งั้นค่าหัวรายการ (single-item) — ถ้าไม่มีค่า >0 = ข้าม (คง DCTK auto)
  //   ใช้ "ค่าเฉพาะของ item" เท่านั้น (>0) — ถ้า item ไม่มีค่าเฉพาะ = ข้าม ไม่กรอกทับ
  //   เพราะ DCTK เติมค่าประกันให้แต่ละ item อัตโนมัติแล้ว (single-item=ทั้งก้อน, multi-item=เฉลี่ยตามสัดส่วน)
  //   ⚠ ห้าม fallback เป็นค่า header ทั้งก้อนมาใส่ทุก item — multi-item จะรวมเกิน → validate fail
  const insItem = stripZeroDecimals(item.insurance ?? "");
  if (insItem && insItem !== "0") {
    await put(page, r, "insurance_charge", S.SEL_TERM_INSURANCE, insItem);
  } else {
    log("  ⏭ ข้ามกรอกค่าประกันต่อ item (item ไม่มีค่าเฉพาะ) — คงค่าที่ DCTK เติมอัตโนมัติ (กัน 0 ทับ + กัน multi-item เกิน)");
  }

  // ---- STEP: จำนวนเงิน "ค่าระวาง" ต่อ item (Kendo NumericTextBox — ตัวกรอกช่องเสริมพิมพ์ไม่ได้)
  await forceItemMoneyBeforeSave(page, item, String(r.currency ?? "").trim().toUpperCase());

  // ---- ช่องเสริมต่อรายการจากทะเบียนช่อง (รหัสสิทธิพิเศษ, ประเทศต้นกำเนิด, หมายเหตุรายการ ฯลฯ)
  //   ⚠ ตัวกรอกนี้ข้ามช่อง computed ทั้งหมด (พิกัด/หน่วยหลังพิกัด/ราคาต่อหน่วย) ที่ DCTK เติมเอง
  await fillFromRegistry(page, r, 3, "item", item.__extra_fields__ as { [k: string]: unknown } | undefined);

  // FOC (รายการของแถม) — Kendo DropDownList #NatureTrans (ปกติ "11-ไม่ใช่ของแถม")
  //   RPA_DUMP_FOC=1 → dump ตัวเลือก dropdown (ครั้งแรก) เพื่อหาค่าที่ถูกของ "ของแถม"
  if (process.env.RPA_DUMP_FOC && itemIndex === 0) {
    await dumpDropdownListOptions(page, S.SEL_NATURE_TRANS, "รายการของแถม (NatureTrans)");
  }
  // ถ้าเป็น FOC → เลือก "21-เป็นของแถม" ใน dropdown #NatureTrans (ค่าจาก inspect จริง)
  //   ตัวเลือก: 11-ไม่ใช่ของแถม (default) / 21-เป็นของแถม / 90-รับจ้างทำของ
  //   override ได้ผ่าน env RPA_FOC_CODE ถ้าต้องการ
  const isFoc = item.is_foc === true;
  if (isFoc) {
    const focCode = (process.env.RPA_FOC_CODE ?? "21").trim();
    try { await kendoDropdownListPick(page, S.SEL_NATURE_TRANS, focCode); log(`  ✓ ตั้งรายการของแถม = ${focCode}-เป็นของแถม`); }
    catch (e) { log(`  ⚠ เลือก FOC (${focCode}) ล้ม: ${e}`); }
  }
}

// หมายเหตุ: ลบ dead code 4 ฟังก์ชันที่ "ผสมสกุลเงิน+จำนวนเงินในตัวเดียว" (anti-pattern) ออกแล้ว —
//   fillPriceRow / fillFreightRowByLabel / allocFreight / putTermFreight (ไม่มีใครเรียก)
//   เหตุผล: กันการเผลอนำกลับมาใช้แล้วทำให้แก้ช่องหนึ่งกระทบอีกช่อง. ค่าระวางกรอกที่ Page 2 (fillPage2Fill) แล้ว.
/** สร้าง 1 รายการจากค่าหัวรายการ (fallback เมื่อไม่มี __items__) */
function fallbackItemFromHeader(r: Record): Record {
  return {
    description: r.description ?? "",
    net_weight_ton: r.net_weight_ton ?? "",
    unit_code: r.unit_code ?? "",
    net_weight_kg: r.net_weight_kg ?? "",
    gross_weight_kg: r.gross_weight_kg ?? "",
    volume: r.volume ?? "",
    container_unit: r.container_unit ?? "",
    amount: r.amount ?? "",
    insurance: r.insurance ?? "",
  };
}

export async function fillPage3(page: Page, r: Record): Promise<void> {
  // ใช้รายการจาก declaration_items ถ้ามี ไม่งั้น fallback ใช้ค่าหัวรายการ 1 รายการ
  const items: Record[] =
    Array.isArray(r.__items__) && r.__items__.length > 0
      ? r.__items__
      : [fallbackItemFromHeader(r)];

  log(`Page 3: goods detail — ${items.length} รายการ`);

  // รอ Page 3 (หน้ารายการสินค้า) โหลดเสร็จก่อนกรอก — กัน combo รหัสสินค้ายังไม่ปรากฏ (DCTK ช้า)
  //   ZECK TSE เคย timeout 15s → เพิ่มเป็น poll ได้ถึง ~45s + รอ networkidle นานขึ้น
  try { await page.waitForLoadState("networkidle", { timeout: 20000 }); } catch { /* */ }
  let descReady = false;
  for (let w = 0; w < 15; w++) { // ~45s (15 × 3s)
    if (await page.locator(S.SEL_DESC_INPUT).first().isVisible().catch(() => false)) { descReady = true; break; }
    await sleep(3000);
  }
  if (!descReady) log("  ⚠ Page 3: ช่องรหัสสินค้ายังไม่ขึ้นหลังรอ ~45s — ลองกรอกต่อ (อาจ error)");
  else log("  ✓ Page 3 พร้อมกรอก (ช่องรหัสสินค้าปรากฏแล้ว)");
  await sleep(800);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const isLast = i === items.length - 1;
    log(`  • รายการ ${i + 1}/${items.length}: ${String(item.description ?? "").slice(0, 40)}`);
    if (items.length > 1) detailProgress(`รายการ ${i + 1}/${items.length}`);
    checkStop();   // หยุดได้ระหว่างรายการ (รายการที่บันทึกแล้วอยู่ในใบร่าง)

    await fillOneGoodsItem(page, r, item, i, items.length);

    if (isLast) {
      // รายการสุดท้าย: ติ๊ก last entry → Save & Close
      if (r.__dry_run__) {
        await captureIfRequested(page, r, `page3_item${i + 1}_last`);
        log("  🧪 dry run: ข้ามการติ๊ก last entry + Save & Close (Page 3)");
        return;
      }
      // ติ๊ก "รายการสุดท้าย" → Save & Close → รอ 5 วิ ให้ DCTK ปิด tab เอง
      //   ⚠ ทำตาม Python ที่สำเร็จเป๊ะ: หลัง Save&Close แค่ sleep(5) เปล่า ๆ
      //   ห้ามเรียก dismissAlert/captureFormErrors/evaluate บน tab นี้ —
      //   เพราะ DCTK กำลัง submit + ปิด tab การไปยุ่ง DOM จะขัดจังหวะ → tab ไม่ปิด
      await page.click(S.SEL_CHK_LAST_ENTRY);
      await captureIfRequested(page, r, `page3_item${i + 1}_last`);
      // 🔑 FORCE สกุลเงิน "ตอนสุดท้ายก่อนเซฟ" (หลังนี้ไม่มี recalc มาทับ) — วิธีที่พิสูจน์แล้วว่าได้ DCTK000034179
      //   พบจาก dump: ค่าจริงมี 2 ชั้น — model field (FreightCurrencyCode) + Kendo widget (_Freight/_Freight_input)
      //   หลัง real-select โดน recalc รีเซ็ต widget เป็น "0" → submit เอา 0 ไปทับ → finalize ฟ้อง
      //   ทางแก้: set ทั้ง model + widget = currency + dispatch change ตอนสุดท้าย
      //   ⚠ force "เฉพาะแถวที่มีจำนวนเงินจริง" — ถ้าใส่สกุลเงินในแถวที่ยอด=0 DCTK อาจฟ้องใหม่
      const curP3 = String(r.currency ?? "").trim().toUpperCase() || "USD";
      // ⚠ ต้องเช็คว่า "มีตัวเลขมากกว่า 0" ไม่ใช่แค่ "มีข้อความ"
      //   stripZeroDecimals("0.00") คืน "0" ซึ่งเป็น string ไม่ว่าง → !! ได้ true
      //   ผลคือใบที่ไม่มีค่าประกันเลย ถูกบังคับสกุลเงินลงช่องที่ว่าง
      //   แล้ว DCTK ตีกลับหน้า 3: "ค่าประกันภัยต่างประเทศ: ต้องมีค่ามากกว่าหรือเท่ากับ (0)"
      //   (เจอจริง Q-Cine IN03409 ซึ่งใบกำกับมีแต่ค่าระวาง ไม่มีค่าประกัน)
      const numOrZero = (v: unknown) => {
        const x = Number(String(v ?? "").replace(/,/g, ""));
        return Number.isFinite(x) ? x : 0;
      };
      const hasFreightP3 = numOrZero(r.freight) > 0;
      const hasInsuranceP3 = numOrZero(r.insurance) > 0 || numOrZero(item.insurance) > 0;
      if (allowed(r, "currency") && curP3) {
        const forced = await page.evaluate(({ want, doFreight, doIns }) => {
          const setVal = (sel: string) => {
            const el = document.querySelector(sel) as HTMLInputElement | null;
            if (!el) return null;
            el.value = want;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return el.value;
          };
          const out: { [k: string]: string | null } = {};
          if (doFreight) {
            out.FreightCurrencyCode = setVal('[name="FreightCurrencyCode"]');
            out._Freight = setVal('[name="_Freight"]');
            out._Freight_input = setVal('input[name="_Freight_input"]');
          }
          if (doIns) {
            out.InsuranceCurrencyCode = setVal('[name="InsuranceCurrencyCode"]');
            out._Insurance = setVal('[name="_Insurance"]');
            out._Insurance_input = setVal('input[name="_Insurance_input"]');
          }
          return out;
        }, { want: curP3, doFreight: hasFreightP3, doIns: hasInsuranceP3 });
        log(`  🔑 force สกุลเงินก่อนเซฟ (freight=${hasFreightP3} insurance=${hasInsuranceP3}): ${JSON.stringify(forced)}`);
      }
      await clearCompensationIfPreset(page, r);
      await forceItemMoneyBeforeSave(page, item, String(r.currency ?? "").trim().toUpperCase());
      await page.click(S.SEL_BTN_SAVE_CLOSE);
      // ⏱ รอจน tab ปิดจริง (= DCTK บันทึก Page 3 + ปิดหน้าสำเร็จ) แทน sleep(5000) ตายตัว
      //   🔑 ROOT CAUSE จริง (ที่ทำให้ใบไม่สมบูรณ์ → พิมพ์ไม่ออก): หลัง Save&Close DCTK เด้ง
      //      dialog "Message Validate !" (มีปุ่ม OK) ค้างไว้ — ถ้าไม่กด OK = goods ไม่ถูกบันทึก →
      //      tab ไม่ปิด → ใบหัว (ExDec/Edit) มี grid สินค้าว่าง → ใบไม่สมบูรณ์ → report ไม่เปิด.
      //      (เดิมไม่กด OK เพราะคิดว่า DCTK ปิด tab เอง — ผิด: มี confirm dialog คั่น)
      //   แก้: ระหว่าง poll ปิด ให้กด OK ของ Message Validate dialog ถ้าโผล่ (สูงสุด ~45s เผื่อ VM ช้า)
      const dismissValidateDialog = async (): Promise<{ clicked: boolean; text?: string }> => {
        try {
          if (page.isClosed()) return { clicked: false };
          // หา dialog "Message Validate" / dialogbox ที่ visible แล้วกดปุ่ม OK ในนั้น
          return await page.evaluate(() => {
            const dialogs = Array.from(document.querySelectorAll(
              "#dialogbox, #dialogboxfoot, .k-window, [id*='ialog'], [class*='odal']",
            )).filter((d) => (d as HTMLElement).offsetParent !== null);
            for (const dlg of dialogs) {
              const btns = Array.from(dlg.querySelectorAll("button, .k-button, input[type=button], a"))
                .filter((b) => (b as HTMLElement).offsetParent !== null);
              const ok = btns.find((b) => /^(OK|ตกลง|ใช่|Yes)$/i.test(((b as HTMLElement).innerText || (b as HTMLInputElement).value || "").trim()));
              if (ok) {
                const text = ((dlg as HTMLElement).innerText || "").trim().slice(0, 300);
                (ok as HTMLElement).click();
                return { clicked: true, text };
              }
            }
            return { clicked: false };
          });
        } catch { return { clicked: false }; }
      };
      let closed = false;
      let dialogDismissed = false;
      let dialogText = "";
      for (let w = 0; w < 22; w++) { // 22 × ~2s ≈ 45s
        if (page.isClosed()) { closed = true; break; }
        // ลองกด OK dialog (ถ้าโผล่) — ทำซ้ำได้ เผื่อมีหลายชั้น
        const dlg = await dismissValidateDialog();
        if (dlg.clicked) {
          // log "ทุกกล่อง" ไม่ใช่เฉพาะกล่องแรก — DCTK เด้งหลายชั้น และชั้นหลังคือตัวที่บล็อกจริง
          //   (เจอจริง Q-Cine: ชั้นแรกถามใบอนุญาต ตอบ YES แล้วชั้นสองเป็น Message Validate)
          if (dlg.text && dlg.text !== dialogText) {
            log(`  ✓ กด OK/YES ปิด dialog (Page 3) · ข้อความ: ${JSON.stringify(dlg.text)}`);
          }
          dialogDismissed = true;
          if (dlg.text) dialogText = dlg.text;
        }
        await sleep(2000);
      }
      log(`  ✓ Page 3 Save&Close — thisPageClosed=${closed}${closed ? "" : " (รอ ~45s แล้วยังไม่ปิด)"}${dialogDismissed ? " [กด OK dialog แล้ว]" : ""}`);
      // ถ้าหน้าไม่ปิด = เซฟไม่ผ่าน → ดักข้อความ error ที่ค้างบนหน้า (จะได้รู้ว่า Page 3 ติดอะไร)
      let pageErrs: string[] = [];
      if (!closed) {
        try {
          const errs = await page.evaluate(() => {
            const txt: string[] = [];
            document.querySelectorAll(".validation-summary-errors, .field-validation-error, .text-danger, [class*='error']:not(:empty)").forEach((e) => {
              const t = (e as HTMLElement).innerText?.trim(); if (t && t.length < 200) txt.push(t);
            });
            return [...new Set(txt)].slice(0, 10);
          });
          if (errs.length) log(`  🛑 Page 3 ยังไม่ปิด — error บนหน้า: ${JSON.stringify(errs)}`);
          else log(`  ℹ Page 3 ยังไม่ปิด แต่ไม่เจอข้อความ error (อาจกำลัง submit ช้า)`);
          await dumpTariffWidgets(page);
          pageErrs = errs;
        } catch { /* */ }
        // ⚠ หน้า 3 ไม่ปิด = DCTK ไม่รับรายการสินค้า → ใบขนได้หัวใบแต่ไม่มีรายการ
        //   ของเดิมแค่ log แล้วเดินต่อ → สรุปว่า "สำเร็จ errors=0" ทั้งที่ใบมี 0 รายการ
        //   (เจอจริง: THAIXING DCTK000035730/035732/035733 — สกุลเงินรายการ ≠ สกุลเงินหัวใบ)
        const why = [dialogText, ...pageErrs].filter(Boolean).join(" | ") || "ไม่พบข้อความ error บนหน้า";
        throw new Error(`หน้า 3 ไม่ปิด = DCTK ไม่บันทึกรายการสินค้า — ${why}`);
      }
    } else {
      // ยังมีรายการถัดไป: กด "บันทึกและเพิ่มใหม่" (ปุ่มเดียว = บันทึก + เปิดฟอร์มรายการถัดไป)
      if (r.__dry_run__) {
        await captureIfRequested(page, r, `page3_item${i + 1}`);
        log(`  🧪 dry run: ข้ามการกด บันทึกและเพิ่มใหม่ (รายการ ${i + 1})`);
        continue;
      }
      await captureIfRequested(page, r, `page3_item${i + 1}`);
      // ตรวจสภาพช่องพิกัดก่อนกดบันทึก (เปิดด้วย RPA_DUMP_TARIFF=1) — เห็นปัญหาตั้งแต่รายการแรก
      if (process.env.RPA_DUMP_TARIFF && i === 0) {
        log(`  🔎 สภาพช่องพิกัดก่อนกดบันทึก (รายการ 1):`);
        await dumpTariffWidgets(page);
      }
      await clearCompensationIfPreset(page, r);
      await forceItemMoneyBeforeSave(page, item, String(r.currency ?? "").trim().toUpperCase());
      await page.click(S.SEL_BTN_SAVE_AND_ADD);
      await sleep(2000);
      await dismissAlertIfPresent(page); // บางลูกค้าเด้ง modal หลังบันทึก
      //   ไม่ต้องหน่วงต่ออีก — ด้านล่างรอ networkidle แล้ววนรอจนฟอร์มเคลียร์จริงอยู่แล้ว
      // 🔑 รอฟอร์มรายการถัดไปพร้อมจริง ก่อนวนไปกรอก (กัน combo รหัสสินค้าค้างของเก่า/โหลดผิด)
      //   อาการเดิม: รายการ 2+ ค้นรหัสสินค้าเจอ master ผิด (เช่น "LIFT") เพราะ dropdown ยังไม่ refresh
      //   → รอช่องรหัสสินค้าว่าง (ฟอร์มใหม่เคลียร์แล้ว) + networkidle ก่อนกรอกรายการถัดไป
      try { await page.waitForLoadState("networkidle", { timeout: 15000 }); } catch { /* */ }
      let cleared = false;
      for (let w = 0; w < 12; w++) { // ~24s
        const ready = await page.evaluate((sel: string) => {
          const el = document.querySelector(sel) as HTMLInputElement | null;
          return !!el && (el.offsetParent !== null) && (el.value ?? "").trim() === "";
        }, S.SEL_DESC_INPUT).catch(() => false);
        if (ready) { cleared = true; break; }
        await sleep(2000);
      }
      // ⚠ ฟอร์มไม่เคลียร์ = "บันทึกและเพิ่มใหม่" ไม่ผ่าน — ต้องหยุด ไม่ใช่กรอกทับรายการเดิมต่อ
      //   ของเดิมเงียบตรงนี้: วนกรอกทับฟอร์มเดิมจนครบ แล้วค่อยพังตอนรายการสุดท้าย
      //   ทำให้อ่าน log แล้วนึกว่า "รายการ 1-4 ผ่าน เหลือรายการ 5 พัง" ทั้งที่ไม่มีรายการไหนถูกบันทึกเลย
      if (!cleared) {
        const errs = await page.evaluate(() => {
          const txt: string[] = [];
          document.querySelectorAll(".validation-summary-errors, .field-validation-error, .text-danger, [class*='error']:not(:empty)")
            .forEach((e) => { const t = (e as HTMLElement).innerText?.trim(); if (t && t.length < 200) txt.push(t); });
          return [...new Set(txt)].slice(0, 6);
        }).catch(() => [] as string[]);
        const why = errs.length ? errs.join(" | ") : "ไม่พบข้อความ error บนหน้า";
        log(`  🛑 รายการ ${i + 1}/${items.length}: กด "บันทึกและเพิ่มใหม่" แล้วฟอร์มไม่เคลียร์ = บันทึกไม่ผ่าน`);
        log(`     เหตุผลจาก DCTK: ${why}`);
        await dumpTariffWidgets(page);
        throw new Error(`บันทึกรายการที่ ${i + 1} ไม่ผ่าน — ${why}`);
      }
      await sleep(500);
    }
  }
}
