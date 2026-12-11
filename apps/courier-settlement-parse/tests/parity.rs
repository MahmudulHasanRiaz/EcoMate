//! Parity tests against the TS parser's proven fixture shapes.
//! All data is synthetic (invented ids/names/amounts in the real
//! providers' column shapes) — no customer data. The amounts mirror
//! the arithmetic the TS spec proves (Payout = Collected − Final_Fee,
//! net = COD − Shipping − COD Charge, net = −Billing_amount, RedX
//! footer totals that do not reconcile) so a drift in either
//! implementation breaks a test on one side or the other.

use courier_settlement_parse::boundary::parse_invoice_json;
use courier_settlement_parse::{parse_invoice_file, ParseAlias, ParseInput};

fn parse(bytes: &[u8], filename: &str) -> courier_settlement_parse::ParsedInvoice {
    parse_invoice_file(&ParseInput {
        buffer: bytes,
        filename,
        mime_type: None,
        aliases: &[],
        tz_offset_minutes: 360, // Asia/Dhaka, the production zone
    })
    .unwrap_or_else(|e| panic!("parse {filename}: {e}"))
}

const PATHAO: &str = "Consignment_ID,Created_Date,Invoice type,Collected_Amount,Recipient_Name,Recipient_Phone,Collectable_Amount,COD_fee,Delivery_Fee,Final_Fee,Discount,Additional_Charge,Compensation_Cost,Promo_Discount,Payout,Merchant_Order_ID,Store_name\n\
SYNTH-C1,2026-09-26 15:00:02,insta_fee,0.00,Customer,0000,0.00,0.00,41.30,26.84,14.46,0.00,0.00,0.00,-26.84,ORD-SYN-1,Customer\n\
SYNTH-C2,2026-09-26 12:10:09,delivery,770.00,Customer,0000,770.00,0.00,60.00,55.00,5.00,0.00,0.00,0.00,715.00,ORD-SYN-2,Customer\n\
SYNTH-C1,2026-09-26 11:34:54,delivery,770.00,Customer,0000,770.00,0.00,60.00,55.00,5.00,0.00,0.00,0.00,715.00,ORD-SYN-1,Customer\n";

#[test]
fn pathao_declared_payout_proven() {
    let inv = parse(PATHAO.as_bytes(), "pathao paid_invoice_2026-09-27.csv");
    assert_eq!(inv.meta.provider, "pathao");
    assert!(inv.meta.proven);
    assert!(!inv.meta.is_structure_only);
    assert_eq!(inv.meta.row_count, 3);
    assert_eq!(
        inv.meta.invoice_date.as_deref(),
        Some("2026-09-27T00:00:00.000Z")
    );
    let delivery = inv
        .rows
        .iter()
        .find(|r| r.display_id.as_deref() == Some("ORD-SYN-2"))
        .unwrap();
    assert_eq!(delivery.row_class, "DATA");
    assert_eq!(delivery.row_kind, "DELIVERY");
    assert_eq!(delivery.collected.0, 770.0);
    assert_eq!(delivery.charges.0, 55.0);
    assert_eq!(delivery.net.0, 715.0);
    assert!(delivery.anomaly.arithmetic_ok);
    assert!(delivery.anomaly.proven);
    let fee = inv.rows.iter().find(|r| r.row_kind == "FEE_ONLY").unwrap();
    assert_eq!(fee.net.0, -26.84);
    // Duplicate consignment across non-adjacent rows surfaces.
    let dupes: Vec<usize> = inv
        .rows
        .iter()
        .filter(|r| r.consignment_id.as_deref() == Some("SYNTH-C1"))
        .map(|r| r.row_number)
        .collect();
    assert_eq!(dupes, vec![1, 3]);
}

const CARRYBEE_HEADER: &str = "Consignment_id,merchant_order_id,Recipient Name,Recipient Phone,Collectable Amount,Collected Amount,COD_fee,Delivery_fee,Additional_charge,Discount,Total Fee,Compensation,Adjustment,Billing_amount,Weight,Delivery_status,Delivered_by_hub_name,Created_date,Delivered_date,Invoiced_date,Invoice_number,Payout_method,Payment_status";

#[test]
fn carrybee_prepaid_billing_only_and_fail_closed_branch() {
    let csv = format!(
        "{CARRYBEE_HEADER}\n\
         SYNTH-B1,ORD-SYN-3,Customer,0000,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,100.00,1.70,delivered,hub,2026-05-10,2026-03-02,2026-05-11,INV-SYN-1,bank,paid\n\
         SYNTH-B2,,Customer,0000,500.00,500.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,49.00,1.00,delivered,hub,2026-05-10,2026-03-02,2026-05-11,INV-SYN-1,bank,paid\n"
    );
    let inv = parse(csv.as_bytes(), "carrybee invoice-INV-SYN-1.csv");
    assert_eq!(inv.meta.provider, "carrybee");
    assert_eq!(inv.meta.invoice_no.as_deref(), Some("INV-SYN-1"));
    let prepaid = &inv.rows[0];
    assert_eq!(prepaid.row_kind, "BILLING_ONLY");
    assert_eq!(prepaid.net.0, -100.0);
    assert_eq!(prepaid.charges.0, 100.0);
    assert!(prepaid.anomaly.proven);
    // Collected > 0 is the unproven branch: NaN net → 0 surfaced,
    // proven=false, invoice not proven (fail-closed, as TS).
    let unproven = &inv.rows[1];
    assert_eq!(unproven.display_id, None);
    assert!(!unproven.anomaly.proven);
    assert!(!inv.meta.proven);
}

#[test]
fn carrybee_mojibake_name_repaired() {
    let original = "মানুষ";
    let mojibake: String = original.bytes().map(|b| b as char).collect();
    let csv = format!(
        "{CARRYBEE_HEADER}\nSYNTH-B9,ORD-SYN-9,{mojibake},0000,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,100.00,1.70,delivered,hub,2026-05-10,2026-03-02,2026-05-11,INV-SYN-1,bank,paid\n"
    );
    let inv = parse(csv.as_bytes(), "carrybee-encoding-test.csv");
    assert_eq!(inv.rows[0].recipient_name.as_deref(), Some(original));
    assert_eq!(inv.rows[0].net.0, -100.0);
}

#[test]
fn redx_structure_only_footer_totals() {
    let csv = "\n\"Parcel Id\",\"Merchant Invoice Id\",\"Cash Collected\",\"Delivery Charge\",\"COD Charge\",\"Total Delivery Charge\",\"Vat\",\"Cash Paid\",\"Comments\"\n\
               \"Total\",\"\",\"1308\",\"130\",\"16\",\"0\",\"15%\",\"0\",\"\"\n\
               \"Total Cash Paid\",\"\",\"\",\"\",\"\",\"\",\"\",\"1454.00\",\"\"\n";
    let inv = parse(csv.as_bytes(), "RedX_SYNTH.csv");
    assert_eq!(inv.meta.provider, "redx");
    assert!(inv.meta.is_structure_only);
    assert!(!inv.meta.proven);
    assert_eq!(inv.meta.blank_line_count, Some(2)); // leading blank + trailing record
    assert!(inv.rows.iter().all(|r| r.row_class == "FOOTER"));
    let totals = inv.meta.raw_totals.as_ref().unwrap();
    assert_eq!(totals["cash collected"].0, 1308.0);
    assert_eq!(totals["delivery charge"].0, 130.0);
    assert_eq!(totals["cod charge"].0, 16.0);
    assert_eq!(totals["cash paid"].0, 1454.0);
    let total_row = inv
        .rows
        .iter()
        .find(|r| r.raw["Parcel Id"] == "Total")
        .unwrap();
    assert_eq!(total_row.declared["Vat"], "15%");
}

#[test]
fn unknown_provider_is_unsupported() {
    let err = parse_invoice_file(&ParseInput {
        buffer: b"foo,bar,baz\n1,2,3\n",
        filename: "unknown.csv",
        mime_type: None,
        aliases: &[],
        tz_offset_minutes: 360,
    })
    .unwrap_err();
    assert!(err.to_string().contains("Unable to detect"));
}

#[test]
fn alias_replay_provider_scoped_and_unambiguous() {
    // Pathao shape but Payout renamed by the provider; a confirmed
    // alias maps it back. A second competing alias must disable it.
    let csv = PATHAO.replacen("Payout", "Pay_Out", 1);
    let alias = |source: &str| ParseAlias {
        courier: "pathao".to_string(),
        source_header: source.to_string(),
        field: "net".to_string(),
        active: Some(true),
    };
    let inv = parse_invoice_file(&ParseInput {
        buffer: csv.as_bytes(),
        filename: "pathao-alias.csv",
        mime_type: None,
        aliases: &[alias("Pay_Out")],
        tz_offset_minutes: 360,
    })
    .unwrap();
    assert!(inv.meta.proven);
    assert_eq!(inv.rows[1].net.0, 715.0);

    let inv = parse_invoice_file(&ParseInput {
        buffer: csv.as_bytes(),
        filename: "pathao-alias.csv",
        mime_type: None,
        aliases: &[alias("Pay_Out"), alias("Final_Fee")],
        tz_offset_minutes: 360,
    })
    .unwrap();
    assert!(!inv.meta.proven); // ambiguous → not applied → net NaN
}

#[test]
fn garbage_money_stays_nan_across_boundary() {
    let csv = PATHAO.replacen("770.00", "not-money", 1);
    let json = parse_invoice_json(
        csv.as_bytes(),
        r#"{"filename":"pathao.csv","tzOffsetMinutes":360}"#,
    )
    .unwrap();
    assert!(
        json.contains(r#"{"$num":"NaN"}"#),
        "sentinel missing: {json:.200}"
    );
}

#[test]
fn large_csv_streams_and_sums() {
    let mut csv = String::from(
        "Consignment_ID,Created_Date,Invoice type,Collected_Amount,Recipient_Name,Recipient_Phone,Collectable_Amount,COD_fee,Delivery_Fee,Final_Fee,Discount,Additional_Charge,Compensation_Cost,Promo_Discount,Payout,Merchant_Order_ID,Store_name\n",
    );
    for i in 0..20_000 {
        csv.push_str(&format!(
            "SYNTH-{i},2026-09-26 12:00:00,delivery,1000.00,Customer,0000,1000.00,0.00,60.00,55.00,5.00,0.00,0.00,0.00,945.00,ORD-{i},Customer\n"
        ));
    }
    let inv = parse(csv.as_bytes(), "pathao-large.csv");
    assert_eq!(inv.meta.row_count, 20_000);
    assert!(inv.meta.proven);
    let total_net: f64 = inv.rows.iter().map(|r| r.net.0).sum();
    assert_eq!(total_net, 20_000.0 * 945.0);
}

// ------------------------------------------------------------- xlsx ---

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

/// Minimal stored-method ZIP writer for synthetic xlsx fixtures.
/// `declared_uncompressed` lets a test lie in the central directory
/// (zip-bomb prescan) without allocating the bomb.
fn zip_store(entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut cd: Vec<u8> = Vec::new();
    for (name, data, declared) in entries {
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // method = store
        out.extend_from_slice(&0u16.to_le_bytes()); // time
        out.extend_from_slice(&0u16.to_le_bytes()); // date
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&declared.unwrap_or(size).to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);

        cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&crc.to_le_bytes());
        cd.extend_from_slice(&size.to_le_bytes());
        cd.extend_from_slice(&declared.unwrap_or(size).to_le_bytes());
        cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes()); // extra
        cd.extend_from_slice(&0u16.to_le_bytes()); // comment
        cd.extend_from_slice(&0u16.to_le_bytes()); // disk
        cd.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        cd.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        cd.extend_from_slice(&offset.to_le_bytes());
        cd.extend_from_slice(name.as_bytes());
    }
    let cd_offset = out.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(cd.len() as u32).to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn steadfast_xlsx(extra_entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
    let content_types = br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>"#;
    let rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#;
    let workbook = br#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>"#;
    let workbook_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>"#;
    // Style 1 = date format (numFmtId 14 is a builtin date format).
    let styles = br#"<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" xfId="0"/><xf numFmtId="14" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>"#;
    // Header + one proven row: COD 5000 - Shipping 170 - COD Charge 50 = 4780.
    // Created At is an Excel serial (45875.398... = 2025-08-06 09:32:43 UTC wall).
    let sheet = br#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>Tracking Code</t></is></c><c r="B1" t="inlineStr"><is><t>Order ID</t></is></c><c r="C1" t="inlineStr"><is><t>COD Amount</t></is></c><c r="D1" t="inlineStr"><is><t>Shipping Charge</t></is></c><c r="E1" t="inlineStr"><is><t>COD Charge</t></is></c><c r="F1" t="inlineStr"><is><t>Recipient Name</t></is></c><c r="G1" t="inlineStr"><is><t>Delivery Status</t></is></c><c r="H1" t="inlineStr"><is><t>Payment Status</t></is></c><c r="I1" t="inlineStr"><is><t>Created At</t></is></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>SYNTH-TRACK-1</t></is></c><c r="B2"><v>163398958</v></c><c r="C2"><v>5000</v></c><c r="D2"><v>170</v></c><c r="E2"><v>50</v></c><c r="F2" t="inlineStr"><is><t>Customer</t></is></c><c r="G2" t="inlineStr"><is><t>Delivered</t></is></c><c r="H2" t="inlineStr"><is><t>Paid</t></is></c><c r="I2" s="1"><v>45875.39771990741</v></c></row>
</sheetData></worksheet>"#;
    let mut entries: Vec<(&str, &[u8], Option<u32>)> = vec![
        ("[Content_Types].xml", content_types, None),
        ("_rels/.rels", rels, None),
        ("xl/workbook.xml", workbook, None),
        ("xl/_rels/workbook.xml.rels", workbook_rels, None),
        ("xl/styles.xml", styles, None),
        ("xl/worksheets/sheet1.xml", sheet, None),
    ];
    entries.extend_from_slice(extra_entries);
    zip_store(&entries)
}

#[test]
fn steadfast_xlsx_collected_minus_charges() {
    let inv = parse(
        &steadfast_xlsx(&[]),
        "Steadfast 2026-09-27-payment-SFC-SYNTH.xlsx",
    );
    assert_eq!(inv.meta.provider, "steadfast");
    assert!(inv.meta.proven);
    // Sparse header slot 0 reproduced (JS undefined).
    assert_eq!(inv.meta.raw_headers[0], None);
    assert_eq!(inv.meta.raw_headers[1].as_deref(), Some("Tracking Code"));
    let row = &inv.rows[0];
    assert_eq!(row.tracking_code.as_deref(), Some("SYNTH-TRACK-1"));
    assert_eq!(row.row_kind, "DELIVERY");
    assert_eq!(row.collected.0, 5000.0);
    assert_eq!(row.charges.0, 220.0);
    assert_eq!(row.net.0, 4780.0);
    assert_eq!(row.declared["Order ID"], "163398958");
    // Serial date renders as ISO UTC (documented representation gap);
    // the instant is the one exceljs Date.toString() would name.
    assert_eq!(row.raw["Created At"], "2025-08-06T09:32:43.000Z");
    assert_eq!(
        row.invoice_date.as_deref(),
        Some("2025-08-06T09:32:43.000Z")
    );
}

#[test]
fn xlsx_prescan_refuses_macro_traversal_and_bomb() {
    let macro_file = steadfast_xlsx(&[("xl/vbaProject.bin", b"macro", None)]);
    let err = parse_invoice_file(&ParseInput {
        buffer: &macro_file,
        filename: "steadfast.xlsx",
        mime_type: None,
        aliases: &[],
        tz_offset_minutes: 360,
    })
    .unwrap_err();
    assert!(err.to_string().contains("macro workbook refused"), "{err}");

    let traversal = steadfast_xlsx(&[("../evil.xml", b"x", None)]);
    let err = parse_invoice_file(&ParseInput {
        buffer: &traversal,
        filename: "steadfast.xlsx",
        mime_type: None,
        aliases: &[],
        tz_offset_minutes: 360,
    })
    .unwrap_err();
    assert!(err.to_string().contains("unsafe ZIP entry name"), "{err}");

    // Declared uncompressed size above the 150 MB cap: refused from
    // the central directory alone, nothing inflated.
    let bomb = steadfast_xlsx(&[("xl/worksheets/big.xml", b"x", Some(200 * 1024 * 1024))]);
    let err = parse_invoice_file(&ParseInput {
        buffer: &bomb,
        filename: "steadfast.xlsx",
        mime_type: None,
        aliases: &[],
        tz_offset_minutes: 360,
    })
    .unwrap_err();
    assert!(err.to_string().contains("above the"), "{err}");
}
