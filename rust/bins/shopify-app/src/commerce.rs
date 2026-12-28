//! Slice C port: COD popup + dual-number tracking + embedded home.
//!
//! Faithful Rust port of the pure logic in
//! `apps/shopify-app/app/lib/{cod,tracking,home}.mjs`, plus the small pure
//! helpers those files import from `phone.mjs`, `districts.mjs`,
//! `attribution.mjs` and `guards.mjs` (inlined so this module is
//! self-contained; if another slice lands those as modules, the duplicates
//! here can be deleted in favour of imports).
//!
//! Data model is `serde_json::Value` throughout, mirroring the JS objects
//! field-for-field (camelCase keys preserved). Everything that performed
//! I/O in Node (Admin GraphQL via `adminGraphql`, EcoMate bridge calls,
//! HTTP status/body plumbing in `placeCodOrder`/`captureCodLead`/
//! `lookupOrderTracking`) is split into pure spec/decision functions:
//! the server executes the returned GraphQL `(query, variables)` / bridge
//! payload and feeds responses back into the `parse_*` / `*_decision`
//! functions here. See the `place_cod_order_*`, `capture_cod_lead_spec`
//! and `tracking_lookup_*` helpers.
//!
//! Dependencies: `serde_json`, `sha2`, `hmac` (declared deps `serde` and
//! `base64` are not needed by this slice). No `unwrap`/`expect` outside
//! tests.
//!
//! Known JS-semantics gaps (documented, behaviourally negligible):
//! - JS `String.slice` counts UTF-16 code units; Rust slicing here counts
//!   `char`s. Only observable for astral-plane characters at a truncation
//!   boundary.
//! - JS object key order is insertion order; `serde_json::Map` without the
//!   `preserve_order` feature sorts keys. Order-sensitive outputs
//!   (fingerprint JSON, attribution blob, `customAttributes` array) are
//!   built explicitly in JS order; plain object outputs may serialise
//!   with sorted keys.
//! - `sanitize_attribution` synthesises `fbc` from `fbclid` with the
//!   current time (JS `Date.now()`); `sanitize_attribution_at` takes an
//!   explicit `now_ms` for deterministic tests/server use.

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, KeyInit as _, Mac};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

// ---------------------------------------------------------------------------
// Small JS-semantics helpers
// ---------------------------------------------------------------------------

fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(_) => 0,
    }
}

/// JS `String(v ?? '')` approximation for JSON values.
fn js_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => js_number_string(n.as_f64().unwrap_or(0.0)),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

/// JS number-to-string for the magnitudes this module produces
/// (integers print without a decimal point).
fn js_number_string(n: f64) -> String {
    if !n.is_finite() {
        return if n.is_nan() {
            "NaN".to_string()
        } else if n > 0.0 {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    if n == n.trunc() && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        // Rust's Display for f64 is shortest-round-trip, like JS.
        format!("{n}")
    }
}

/// JSON number that serialises like JS: integral floats become integers.
fn js_num(n: f64) -> Value {
    if n.is_finite() && n == n.trunc() && n.abs() < 9.007_199_254_740_992e15 {
        json!(n as i64)
    } else {
        match serde_json::Number::from_f64(n) {
            Some(num) => Value::Number(num),
            None => Value::Null,
        }
    }
}

/// JS `Number(v)` approximation: strings parse (empty -> 0), booleans
/// 1/0, null 0, undefined NaN, arrays via their string form.
fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(other) => js_number(Some(&Value::String(js_string(Some(other))))),
    }
}

fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).filter(|x| !x.is_null())
}

fn get_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    get(v, key).and_then(Value::as_str)
}

/// JS truthiness for JSON values.
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn sha256_hex(data: &str) -> String {
    let digest = Sha256::digest(data.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------
// phone.mjs (inlined helpers)
// ---------------------------------------------------------------------------

/// Bangla (০-৯) and Arabic-Indic digits -> ASCII.
pub fn ascii_digits(raw: &Value) -> String {
    js_string(Some(raw))
        .chars()
        .map(|c| match c {
            '\u{09e6}'..='\u{09ef}' => char::from_digit(c as u32 - 0x09e6, 10).unwrap_or(c),
            '\u{0660}'..='\u{0669}' => char::from_digit(c as u32 - 0x0660, 10).unwrap_or(c),
            _ => c,
        })
        .collect()
}

/// Strip spaces/dashes/parens; keep a leading `+`.
pub fn clean_phone(raw: &Value) -> String {
    if !matches!(raw, Value::String(_) | Value::Number(_)) {
        return String::new();
    }
    let s: String = ascii_digits(raw)
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '(' && *c != ')')
        .collect();
    if let Some(rest) = s.strip_prefix('+') {
        format!(
            "+{}",
            rest.chars()
                .filter(|c| c.is_ascii_digit())
                .collect::<String>()
        )
    } else {
        s.chars().filter(|c| c.is_ascii_digit()).collect()
    }
}

/// Normalise to `+8801XXXXXXXXX`, or `None` when not a valid BD mobile.
/// Accepts `01…`, `8801…`, `+8801…`, `008801…` forms.
pub fn normalize_bd_phone(raw: &Value) -> Option<String> {
    let mut s = clean_phone(raw);
    if let Some(rest) = s.strip_prefix('+') {
        s = rest.to_string();
    }
    if let Some(rest) = s.strip_prefix("00880") {
        s = format!("0{rest}");
    } else if let Some(rest) = s.strip_prefix("880") {
        s = format!("0{rest}");
    }
    let b = s.as_bytes();
    let valid = b.len() == 11
        && b[0] == b'0'
        && b[1] == b'1'
        && (b'3'..=b'9').contains(&b[2])
        && b.iter().all(|c| c.is_ascii_digit());
    if valid { Some(format!("+88{s}")) } else { None }
}

pub fn is_valid_bd_phone(raw: &Value) -> bool {
    normalize_bd_phone(raw).is_some()
}

/// Variants EcoMate may hold for the same number (site_only matching).
pub fn phone_variants(raw: &Value) -> Vec<String> {
    let Some(n) = normalize_bd_phone(raw) else {
        return Vec::new();
    };
    let local = format!("0{}", &n[4..]); // 01XXXXXXXXX
    let mut out: Vec<String> = Vec::new();
    for v in [
        n.clone(),
        n[1..].to_string(),
        local.clone(),
        local[1..].to_string(),
    ] {
        if !out.contains(&v) {
            out.push(v);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// districts.mjs (inlined data + canonicalisation)
// ---------------------------------------------------------------------------

pub const DISTRICT_THANAS: &[(&str, &str)] = &[
    (
        "Dhaka",
        "Mirpur|Uttara|Mohammadpur|Dhanmondi|Gulshan|Banani|Badda|Motijheel|Jatrabari|Tejgaon|Rampura|Khilgaon|Pallabi|Kafrul|Shyampur|Demra|Hazaribagh|Lalbagh|Wari|Kotwali|Ramna|Shahbagh|Airport|Cantonment|Khilkhet|Vatara|Adabor|Sher-e-Bangla Nagar|Sutrapur|Sabujbagh|Dhamrai|Dohar|Keraniganj|Nawabganj|Savar",
    ),
    (
        "Bagerhat",
        "Bagerhat Sadar|Chitalmari|Fakirhat|Kachua|Mollahat|Mongla|Morrelganj|Rampal|Sarankhola",
    ),
    (
        "Bandarban",
        "Bandarban Sadar|Alikadam|Lama|Naikhongchhari|Rowangchhari|Ruma|Thanchi",
    ),
    (
        "Barguna",
        "Barguna Sadar|Amtali|Bamna|Betagi|Patharghata|Taltali",
    ),
    (
        "Barishal",
        "Barishal Sadar|Agailjhara|Babuganj|Bakerganj|Banaripara|Gaurnadi|Hizla|Mehendiganj|Muladi|Wazirpur",
    ),
    (
        "Bhola",
        "Bhola Sadar|Burhanuddin|Char Fasson|Daulatkhan|Lalmohan|Manpura|Tazumuddin",
    ),
    (
        "Bogura",
        "Bogura Sadar|Adamdighi|Dhunat|Dhupchanchia|Gabtali|Kahaloo|Mokamtola|Nandigram|Sariakandi|Shajahanpur|Sherpur|Shibganj|Sonatala",
    ),
    (
        "Brahmanbaria",
        "Brahmanbaria Sadar|Akhaura|Ashuganj|Bancharampur|Bijoynagar|Kasba|Nabinagar|Nasirnagar|Sarail",
    ),
    (
        "Chandpur",
        "Chandpur Sadar|Faridganj|Haimchar|Haziganj|Kachua|Matlab Dakkhin|Matlab Uttar|Shahrasti",
    ),
    (
        "Chapainawabganj",
        "Chapainawabganj Sadar|Bholahat|Gomastapur|Nachole|Shibganj",
    ),
    (
        "Chattogram",
        "Kotwali|Pahartali|Double Mooring|Panchlaish|Chandgaon|Bayazid|Halishahar|Patenga|Bakalia|Chawkbazar|Khulshi|Akbar Shah|Sadarghat|Bandar|EPZ|Anwara|Banshkhali|Boalkhali|Chandanaish|Fatikchhari|Hathazari|Lohagara|Mirsharai|Patiya|Rangunia|Raozan|Sandwip|Satkania|Sitakunda|Karnaphuli",
    ),
    (
        "Chuadanga",
        "Chuadanga Sadar|Alamdanga|Damurhuda|Jibannagar",
    ),
    (
        "Cox's Bazar",
        "Cox's Bazar Sadar|Chakaria|Eidgaon|Kutubdia|Maheshkhali|Pekua|Ramu|Teknaf|Ukhia",
    ),
    (
        "Cumilla",
        "Cumilla Sadar|Barura|Brahmanpara|Burichang|Chandina|Chauddagram|Cumilla Sadar Dakshin|Daudkandi|Debidwar|Homna|Laksam|Lalmai|Meghna|Monohorgonj|Muradnagar|Nangalkot|Titas",
    ),
    (
        "Dinajpur",
        "Dinajpur Sadar|Biral|Birampur|Birganj|Bochaganj|Chirirbandar|Ghoraghat|Hakimpur|Kaharole|Khansama|Nawabganj|Parbatipur|Phulbari",
    ),
    (
        "Faridpur",
        "Faridpur Sadar|Alfadanga|Bhanga|Boalmari|Charbhadrasan|Madhukhali|Nagarkanda|Sadarpur|Shaltha",
    ),
    (
        "Feni",
        "Feni Sadar|Chagalnaiya|Daganbhuiyan|Fulgazi|Parshuram|Sonagazi",
    ),
    (
        "Gaibandha",
        "Gaibandha Sadar|Fulchhari|Gobindaganj|Palashbari|Sadullapur|Saghata|Sundarganj",
    ),
    (
        "Gazipur",
        "Gazipur Sadar|Kaliakair|Kaliganj|Kapasia|Sreepur|Tongi East|Tongi West",
    ),
    (
        "Gopalganj",
        "Gopalganj Sadar|Kashiani|Kotalipara|Muksudpur|Tungipara",
    ),
    (
        "Habiganj",
        "Habiganj Sadar|Ajmiriganj|Bahubal|Baniachang|Chunarughat|Lakhai|Madhabpur|Nabiganj|Shayestaganj",
    ),
    (
        "Jamalpur",
        "Jamalpur Sadar|Baksiganj|Dewanganj|Islampur|Madarganj|Melandaha|Sarishabari",
    ),
    (
        "Jashore",
        "Jashore Sadar|Abhaynagar|Bagherpara|Chaugachha|Jhikargachha|Keshabpur|Manirampur|Sharsha",
    ),
    ("Jhalokati", "Jhalokati Sadar|Kathalia|Nalchity|Rajapur"),
    (
        "Jhenaidah",
        "Jhenaidah Sadar|Harinakunda|Kaliganj|Kotchandpur|Maheshpur|Shailkupa",
    ),
    (
        "Joypurhat",
        "Joypurhat Sadar|Akkelpur|Kalai|Khetlal|Panchbibi",
    ),
    (
        "Khagrachhari",
        "Khagrachhari Sadar|Dighinala|Guimara|Lakshmichhari|Mahalchhari|Manikchhari|Matiranga|Panchhari|Ramgarh",
    ),
    (
        "Khulna",
        "Khulna Sadar|Aranghata|Batiaghata|Dacope|Daulatpur|Dighalia|Dumuria|Harintana|Khalishpur|Khan Jahan Ali|Koyra|Labanchora|Paikgachha|Phultala|Rupsa|Sonadanga|Terokhada",
    ),
    (
        "Kishoreganj",
        "Kishoreganj Sadar|Astagram|Bajitpur|Bhairab|Hossainpur|Itna|Karimganj|Katiadi|Kuliarchar|Mithamain|Nikli|Pakundia|Tarail",
    ),
    (
        "Kurigram",
        "Kurigram Sadar|Bhurungamari|Char Rajibpur|Chilmari|Nageshwari|Phulbari|Rajarhat|Rowmari|Ulipur",
    ),
    (
        "Kushtia",
        "Kushtia Sadar|Bheramara|Daulatpur|Khoksa|Kumarkhali|Mirpur",
    ),
    (
        "Lakshmipur",
        "Lakshmipur Sadar|Kamalnagar|Raipur|Ramganj|Ramgati",
    ),
    (
        "Lalmonirhat",
        "Lalmonirhat Sadar|Aditmari|Hatibandha|Kaliganj|Patgram",
    ),
    ("Madaripur", "Madaripur Sadar|Dasar|Kalkini|Rajoir|Shibchar"),
    ("Magura", "Magura Sadar|Mohammadpur|Shalikha|Sreepur"),
    (
        "Manikganj",
        "Manikganj Sadar|Daulatpur|Ghior|Harirampur|Saturia|Shibalaya|Singair",
    ),
    ("Meherpur", "Meherpur Sadar|Gangni|Mujibnagar"),
    (
        "Moulvibazar",
        "Moulvibazar Sadar|Barlekha|Juri|Kamalganj|Kulaura|Rajnagar|Sreemangal",
    ),
    (
        "Munshiganj",
        "Munshiganj Sadar|Gazaria|Lohajang|Sirajdikhan|Sreenagar|Tongibari",
    ),
    (
        "Mymensingh",
        "Mymensingh Sadar|Bhaluka|Dhobaura|Fulbaria|Gaffargaon|Gauripur|Haluaghat|Ishwarganj|Muktagachha|Nandail|Phulpur|Tarakanda|Trishal",
    ),
    (
        "Naogaon",
        "Naogaon Sadar|Atrai|Badalgachhi|Dhamoirhat|Manda|Mohadevpur|Niamatpur|Patnitala|Porsha|Raninagar|Sapahar",
    ),
    ("Narail", "Narail Sadar|Kalia|Lohagara"),
    (
        "Narayanganj",
        "Narayanganj Sadar|Araihazar|Bandar|Fatullah|Rupganj|Siddhirganj|Sonargaon",
    ),
    (
        "Narsingdi",
        "Narsingdi Sadar|Belabo|Monohardi|Palash|Raipura|Shibpur",
    ),
    (
        "Natore",
        "Natore Sadar|Bagatipara|Baraigram|Gurudaspur|Lalpur|Naldanga|Singra",
    ),
    (
        "Netrokona",
        "Netrokona Sadar|Atpara|Barhatta|Durgapur|Kalmakanda|Kendua|Khaliajuri|Madan|Mohanganj|Purbadhala",
    ),
    (
        "Nilphamari",
        "Nilphamari Sadar|Dimla|Domar|Jaldhaka|Kishoreganj|Saidpur",
    ),
    (
        "Noakhali",
        "Noakhali Sadar|Begumganj|Chatkhil|Companyganj|Hatia|Kabirhat|Senbagh|Sonaimuri|Subarnachar",
    ),
    (
        "Pabna",
        "Pabna Sadar|Atgharia|Bera|Bhangura|Chatmohar|Faridpur|Ishwardi|Santhia|Sujanagar",
    ),
    (
        "Panchagarh",
        "Panchagarh Sadar|Atwari|Boda|Debiganj|Tetulia",
    ),
    (
        "Patuakhali",
        "Patuakhali Sadar|Bauphal|Dashmina|Dumki|Galachipa|Kalapara|Mirzaganj|Rangabali",
    ),
    (
        "Pirojpur",
        "Pirojpur Sadar|Bhandaria|Kaukhali|Mathbaria|Nazirpur|Nesarabad|Zianagar",
    ),
    (
        "Rajbari",
        "Rajbari Sadar|Baliakandi|Goalandaghat|Kalukhali|Pangsha",
    ),
    (
        "Rajshahi",
        "Bagha|Bagmara|Boalia|Charghat|Durgapur|Godagari|Mohanpur|Motihar|Paba|Puthia|Rajpara|Shah Makhdum|Tanore",
    ),
    (
        "Rangamati",
        "Rangamati Sadar|Bagaichhari|Barkal|Belaichhari|Juraichhari|Kaptai|Kaukhali|Langadu|Nannerchar|Rajasthali",
    ),
    (
        "Rangpur",
        "Rangpur Sadar|Badarganj|Gangachara|Kaunia|Mithapukur|Pirgachha|Pirganj|Taraganj",
    ),
    (
        "Satkhira",
        "Satkhira Sadar|Assasuni|Debhata|Kalaroa|Kaliganj|Shyamnagar|Tala",
    ),
    (
        "Shariatpur",
        "Shariatpur Sadar|Bhedarganj|Damudya|Gosairhat|Jajira|Naria",
    ),
    (
        "Sherpur",
        "Sherpur Sadar|Jhenaigati|Nakla|Nalitabari|Sreebardi",
    ),
    (
        "Sirajganj",
        "Sirajganj Sadar|Belkuchi|Chauhali|Kamarkhanda|Kazipur|Raiganj|Shahjadpur|Tarash|Ullahpara",
    ),
    (
        "Sunamganj",
        "Sunamganj Sadar|Bishwambharpur|Chhatak|Derai|Dharmapasha|Dowarabazar|Jagannathpur|Jamalganj|Madhyanagar|Shantiganj|Sulla|Tahirpur",
    ),
    (
        "Sylhet",
        "Sylhet Sadar|Balaganj|Beanibazar|Bishwanath|Companiganj|Dakshin Surma|Fenchuganj|Golapganj|Gowainghat|Jaintiapur|Kanaighat|Osmaninagar|Zakiganj",
    ),
    (
        "Tangail",
        "Tangail Sadar|Basail|Bhuapur|Delduar|Dhanbari|Ghatail|Gopalpur|Kalihati|Madhupur|Mirzapur|Nagarpur|Sakhipur",
    ),
    (
        "Thakurgaon",
        "Thakurgaon Sadar|Baliadangi|Haripur|Pirganj|Ranisankail",
    ),
];

fn district_norm(v: &Value) -> String {
    js_string(Some(v))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Canonical district spelling, or `None`. Case/space-insensitive.
pub fn canonical_district(raw: &Value) -> Option<&'static str> {
    let wanted = district_norm(raw);
    if wanted.is_empty() {
        return None;
    }
    DISTRICT_THANAS
        .iter()
        .find(|(d, _)| district_norm(&json!(d)) == wanted)
        .map(|(d, _)| *d)
}

pub fn thanas_for_district(district: &Value) -> Vec<&'static str> {
    match canonical_district(district) {
        Some(d) => DISTRICT_THANAS
            .iter()
            .find(|(name, _)| *name == d)
            .map(|(_, list)| list.split('|').collect())
            .unwrap_or_default(),
        None => Vec::new(),
    }
}

/// Canonical thana spelling for a district, or `None` when not in its list.
pub fn canonical_thana(district: &Value, thana: &Value) -> Option<&'static str> {
    let wanted = district_norm(thana);
    if wanted.is_empty() {
        return None;
    }
    thanas_for_district(district)
        .into_iter()
        .find(|t| district_norm(&json!(t)) == wanted)
}

/// Wire shape for the popup selects: `{district: [thana, ...]}`.
pub fn districts_payload() -> Value {
    let mut map = Map::new();
    for (d, _) in DISTRICT_THANAS {
        map.insert(
            d.to_string(),
            Value::Array(
                thanas_for_district(&json!(d))
                    .into_iter()
                    .map(|t| json!(t))
                    .collect(),
            ),
        );
    }
    Value::Object(map)
}

// ---------------------------------------------------------------------------
// attribution.mjs (inlined helpers used by cod.mjs)
// ---------------------------------------------------------------------------

pub const ATTRIBUTION_KEYS: &[&str] = &[
    "fbp",
    "fbc",
    "fbclid",
    "ttclid",
    "gclid",
    "gbraid",
    "wbraid",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "ctx_id",
    "landing_url",
    "referrer",
];

const ATTRIBUTION_MAX_LEN: usize = 512;

/// Ordered (JS insertion order) sanitised attribution pairs.
fn sanitize_attribution_pairs(raw: &Value, now_ms_value: i64) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for k in ATTRIBUTION_KEYS {
        if let Some(v) = raw.get(k).and_then(Value::as_str) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                out.push((k.to_string(), truncate_chars(trimmed, ATTRIBUTION_MAX_LEN)));
            }
        }
    }
    // Synthesise fbc from fbclid when the _fbc cookie is absent (Meta format).
    if !out.iter().any(|(k, _)| k == "fbc") {
        if let Some((_, fbclid)) = out.iter().find(|(k, _)| k == "fbclid").cloned() {
            out.push(("fbc".to_string(), format!("fb.1.{now_ms_value}.{fbclid}")));
        }
    }
    out
}

pub fn sanitize_attribution_at(raw: &Value, now_ms_value: i64) -> Value {
    let mut map = Map::new();
    for (k, v) in sanitize_attribution_pairs(raw, now_ms_value) {
        map.insert(k, json!(v));
    }
    Value::Object(map)
}

pub fn sanitize_attribution(raw: &Value) -> Value {
    sanitize_attribution_at(raw, now_ms())
}

/// Cart attribute payload as ordered pairs: the JSON blob first, then one
/// `_ecomate_<key>` per identifier (the shape EcoMate ingest reads).
fn cart_attribute_pairs(attr: &Value, now_ms_value: i64) -> Vec<(String, String)> {
    let clean = sanitize_attribution_pairs(attr, now_ms_value);
    if clean.is_empty() {
        return Vec::new();
    }
    let blob = {
        let inner: Vec<String> = clean
            .iter()
            .map(|(k, v)| {
                format!(
                    "{}:{}",
                    serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string()),
                    serde_json::to_string(v).unwrap_or_else(|_| "\"\"".to_string())
                )
            })
            .collect();
        format!("{{{}}}", inner.join(","))
    };
    let mut out = vec![("_ecomate_attribution".to_string(), blob)];
    for (k, v) in clean {
        out.push((format!("_ecomate_{k}"), v));
    }
    out
}

pub fn cart_attributes(attr: &Value) -> Value {
    let mut map = Map::new();
    for (k, v) in cart_attribute_pairs(attr, now_ms()) {
        map.insert(k, json!(v));
    }
    Value::Object(map)
}

// ---------------------------------------------------------------------------
// cod.mjs — limits, validation, fingerprint, idempotency, rate limiting
// ---------------------------------------------------------------------------

pub const COD_MAX_LINES: usize = 20;
pub const COD_MAX_QTY_PER_LINE: i64 = 99;
pub const COD_MAX_TOTAL_QTY: i64 = 200;
pub const COD_NAME_MAX: usize = 100;
pub const COD_ADDRESS_MAX: usize = 500;
pub const COD_NOTE_MAX: usize = 500;

/// `COD_LIMITS` as a JSON object (wire/config parity).
pub fn cod_limits() -> Value {
    json!({
        "maxLines": COD_MAX_LINES,
        "maxQtyPerLine": COD_MAX_QTY_PER_LINE,
        "maxTotalQty": COD_MAX_TOTAL_QTY,
        "nameMax": COD_NAME_MAX,
        "addressMax": COD_ADDRESS_MAX,
        "noteMax": COD_NOTE_MAX,
    })
}

/// Numeric id or GID -> ProductVariant GID, else `None`.
pub fn variant_gid(raw: Option<&Value>) -> Option<String> {
    let s = js_string(raw).trim().to_string();
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
        return Some(format!("gid://shopify/ProductVariant/{s}"));
    }
    let prefix = "gid://shopify/ProductVariant/";
    if let Some(rest) = s.strip_prefix(prefix) {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            return Some(s);
        }
    }
    None
}

fn clean_text(v: Option<&Value>, max: usize) -> String {
    let collapsed = js_string(v)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    truncate_chars(&collapsed, max)
}

/// Validate + normalise a popup submission against merchant field modes.
/// `cod_config` is the normalised COD config (`districtField`/`thanaField`,
/// defaulting to `optional`). Returns `{ok, errors:{field:code}, value}`.
/// Client prices/totals are never read.
pub fn validate_cod_submission(body: &Value, cod_config: &Value) -> Value {
    validate_cod_submission_at(body, cod_config, now_ms())
}

pub fn validate_cod_submission_at(body: &Value, cod_config: &Value, now_ms_value: i64) -> Value {
    let mut errors = Map::new();
    let district_mode = get_str(cod_config, "districtField").unwrap_or("optional");
    let thana_mode = get_str(cod_config, "thanaField").unwrap_or("optional");

    let name = clean_text(body.get("name"), COD_NAME_MAX);
    if name.chars().count() < 2 {
        errors.insert("name".to_string(), json!("name_required"));
    }

    let phone = normalize_bd_phone(body.get("phone").unwrap_or(&Value::Null));
    if phone.is_none() {
        errors.insert("phone".to_string(), json!("invalid_phone"));
    }

    let address = clean_text(body.get("address"), COD_ADDRESS_MAX);
    if address.chars().count() < 5 {
        errors.insert("address".to_string(), json!("address_required"));
    }

    let mut district: Option<String> = None;
    let mut thana: Option<String> = None;
    let raw_district = clean_text(body.get("district"), 60);
    let raw_thana = clean_text(body.get("thana"), 60);
    if district_mode != "disabled" {
        if raw_district.is_empty() && district_mode == "required" {
            errors.insert("district".to_string(), json!("district_required"));
        } else if !raw_district.is_empty() {
            match canonical_district(&json!(raw_district)) {
                Some(d) => district = Some(d.to_string()),
                None => {
                    errors.insert("district".to_string(), json!("district_unknown"));
                }
            }
        }
    }
    if thana_mode != "disabled" {
        if raw_thana.is_empty() && thana_mode == "required" {
            errors.insert("thana".to_string(), json!("thana_required"));
        } else if !raw_thana.is_empty() {
            if let Some(d) = &district {
                match canonical_thana(&json!(d), &json!(raw_thana)) {
                    Some(t) => thana = Some(t.to_string()),
                    None => {
                        errors.insert("thana".to_string(), json!("thana_not_in_district"));
                    }
                }
            } else if !errors.contains_key("district")
                && district_mode != "disabled"
                && !raw_district.is_empty()
            {
                // District given but invalid.
                errors.insert("thana".to_string(), json!("thana_not_in_district"));
            } else {
                thana = Some(raw_thana.clone()); // district disabled/absent: free text
            }
        }
    }

    // Items: variantId + quantity ONLY.
    let raw_items: Vec<Value> = body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut order: Vec<String> = Vec::new();
    let mut by_variant: HashMap<String, i64> = HashMap::new();
    for item in raw_items.iter().take(COD_MAX_LINES * 2) {
        let gid = variant_gid(
            item.get("variantId")
                .filter(|v| !v.is_null())
                .or_else(|| item.get("id")),
        );
        let qty = js_number(
            item.get("quantity")
                .filter(|v| !v.is_null())
                .or(Some(&json!(1))),
        )
        .floor();
        match gid {
            Some(gid) if qty.is_finite() && qty >= 1.0 => {
                let add = (qty as i64).min(COD_MAX_QTY_PER_LINE);
                if !by_variant.contains_key(&gid) {
                    order.push(gid.clone());
                }
                *by_variant.entry(gid).or_insert(0) += add;
            }
            _ => {
                errors.insert("items".to_string(), json!("item_invalid"));
            }
        }
    }
    let items: Vec<Value> = order
        .iter()
        .map(|gid| {
            let quantity = by_variant
                .get(gid)
                .copied()
                .unwrap_or(0)
                .min(COD_MAX_QTY_PER_LINE);
            json!({ "variantId": gid, "quantity": quantity })
        })
        .collect();
    if items.is_empty() && !errors.contains_key("items") {
        errors.insert("items".to_string(), json!("items_required"));
    }
    let total_qty: i64 = items
        .iter()
        .map(|i| i.get("quantity").and_then(Value::as_i64).unwrap_or(0))
        .sum();
    if items.len() > COD_MAX_LINES || total_qty > COD_MAX_TOTAL_QTY {
        errors.insert("items".to_string(), json!("too_many_items"));
    }

    let idempotency_key = clean_text(body.get("idempotencyKey"), 128);
    if !valid_idempotency_key(&idempotency_key) {
        errors.insert(
            "idempotencyKey".to_string(),
            json!("idempotency_key_required"),
        );
    }

    let mut value = Map::new();
    value.insert("name".to_string(), json!(name));
    value.insert(
        "phone".to_string(),
        phone.map(|p| json!(p)).unwrap_or(Value::Null),
    );
    value.insert("address".to_string(), json!(address));
    value.insert(
        "district".to_string(),
        district.map(|d| json!(d)).unwrap_or(Value::Null),
    );
    value.insert(
        "thana".to_string(),
        thana.map(|t| json!(t)).unwrap_or(Value::Null),
    );
    value.insert("items".to_string(), Value::Array(items));
    value.insert("idempotencyKey".to_string(), json!(idempotency_key));
    value.insert(
        "note".to_string(),
        json!(clean_text(body.get("note"), COD_NOTE_MAX)),
    );
    value.insert(
        "attribution".to_string(),
        sanitize_attribution_at(body.get("attribution").unwrap_or(&json!({})), now_ms_value),
    );
    if let Some(url) = body.get("url").and_then(Value::as_str) {
        value.insert("url".to_string(), json!(truncate_chars(url, 512)));
    }

    json!({
        "ok": errors.is_empty(),
        "errors": Value::Object(errors),
        "value": Value::Object(value),
    })
}

fn valid_idempotency_key(key: &str) -> bool {
    // /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/
    let b = key.as_bytes();
    (8..=128).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'.' || *c == b'_' || *c == b'-')
}

/// Stable fingerprint of the order-relevant payload (idempotency conflict).
/// JSON is built in JS key order so hashes match the Node implementation.
pub fn submission_fingerprint(shop: &str, value: &Value) -> String {
    let enc = |v: Option<&Value>| {
        serde_json::to_string(v.unwrap_or(&Value::Null)).unwrap_or_else(|_| "null".to_string())
    };
    let items: Vec<String> = value
        .get("items")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|i| {
                    format!(
                        "{{\"variantId\":{},\"quantity\":{}}}",
                        enc(i.get("variantId")),
                        enc(i.get("quantity"))
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let payload = format!(
        "{{\"shop\":{},\"name\":{},\"phone\":{},\"address\":{},\"district\":{},\"thana\":{},\"items\":[{}]}}",
        enc(Some(&json!(shop))),
        enc(value.get("name")),
        enc(value.get("phone")),
        enc(value.get("address")),
        enc(value.get("district")),
        enc(value.get("thana")),
        items.join(",")
    );
    sha256_hex(&payload)
}

pub fn idempotency_tag(shop: &str, key: &str) -> String {
    let h = sha256_hex(&format!("{shop}:{key}"));
    format!("ecomate-cod-{}", &h[..32])
}

/// Fixed-window rate limiter, injectable clock. Per-instance only.
pub struct RateLimiter {
    limit: usize,
    window_ms: i64,
    hits: HashMap<String, Vec<i64>>,
}

impl RateLimiter {
    pub fn new(limit: usize, window_ms: i64) -> Self {
        RateLimiter {
            limit,
            window_ms,
            hits: HashMap::new(),
        }
    }

    /// Returns `{allowed, retryAfterMs}`. Counts this attempt when allowed.
    pub fn check_at(&mut self, key: &str, now: i64) -> Value {
        let window = self.window_ms;
        let arr: Vec<i64> = self
            .hits
            .get(key)
            .map(|v| v.iter().copied().filter(|x| now - x < window).collect())
            .unwrap_or_default();
        if arr.len() >= self.limit {
            let retry = arr
                .first()
                .map(|first| window - (now - first))
                .unwrap_or(window);
            self.hits.insert(key.to_string(), arr);
            return json!({ "allowed": false, "retryAfterMs": retry });
        }
        let mut arr = arr;
        arr.push(now);
        self.hits.insert(key.to_string(), arr);
        if self.hits.len() > 10_000 {
            // Bound memory under key-spray.
            self.hits
                .retain(|_, v| v.last().map(|last| now - last < window).unwrap_or(false));
        }
        json!({ "allowed": true, "retryAfterMs": 0 })
    }

    pub fn check(&mut self, key: &str) -> Value {
        self.check_at(key, now_ms())
    }
}

/// Idempotency store: same key+fingerprint replays the same result; same
/// key+different fingerprint conflicts; a failed attempt does not poison
/// the key. In-memory with TTL — the draft tag is the cross-restart
/// backstop.
///
/// Node awaited an in-flight promise for concurrent duplicates. The sync
/// Rust equivalent is a begin/complete/fail state machine: `begin`
/// returns `InFlight` for a concurrent duplicate so the server can wait /
/// retry, and `run` covers the sequential case exactly like the JS tests.
pub struct IdempotencyStore {
    ttl_ms: i64,
    entries: HashMap<String, IdempotencyEntry>,
}

enum IdempotencyEntry {
    InFlight {
        fingerprint: String,
        at: i64,
    },
    Done {
        fingerprint: String,
        at: i64,
        result: Value,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum IdempotencyBegin {
    /// Caller should execute the work, then `complete` or `fail`.
    Fresh,
    /// Completed earlier with the same fingerprint: replay this result.
    Replay(Value),
    /// Same key+fingerprint currently executing elsewhere.
    InFlight,
    /// Same key, different fingerprint (`idempotency_conflict`).
    Conflict,
}

impl Default for IdempotencyStore {
    fn default() -> Self {
        Self::new(24 * 3600_000)
    }
}

impl IdempotencyStore {
    pub fn new(ttl_ms: i64) -> Self {
        IdempotencyStore {
            ttl_ms,
            entries: HashMap::new(),
        }
    }

    pub fn begin_at(&mut self, key: &str, fingerprint: &str, now: i64) -> IdempotencyBegin {
        if let Some(entry) = self.entries.get(key) {
            let (fp, at) = match entry {
                IdempotencyEntry::InFlight { fingerprint, at } => (fingerprint, at),
                IdempotencyEntry::Done {
                    fingerprint, at, ..
                } => (fingerprint, at),
            };
            if now - at < self.ttl_ms {
                if fp != fingerprint {
                    return IdempotencyBegin::Conflict;
                }
                return match entry {
                    IdempotencyEntry::Done { result, .. } => {
                        IdempotencyBegin::Replay(result.clone())
                    }
                    IdempotencyEntry::InFlight { .. } => IdempotencyBegin::InFlight,
                };
            }
        }
        self.entries.insert(
            key.to_string(),
            IdempotencyEntry::InFlight {
                fingerprint: fingerprint.to_string(),
                at: now,
            },
        );
        IdempotencyBegin::Fresh
    }

    pub fn begin(&mut self, key: &str, fingerprint: &str) -> IdempotencyBegin {
        self.begin_at(key, fingerprint, now_ms())
    }

    pub fn complete(&mut self, key: &str, result: Value) {
        if let Some(IdempotencyEntry::InFlight { fingerprint, at }) = self.entries.get(key) {
            let (fingerprint, at) = (fingerprint.clone(), *at);
            self.entries.insert(
                key.to_string(),
                IdempotencyEntry::Done {
                    fingerprint,
                    at,
                    result,
                },
            );
        }
    }

    /// A failed attempt must not poison the key forever.
    pub fn fail(&mut self, key: &str) {
        self.entries.remove(key);
    }

    /// Sequential equivalent of JS `run`: returns
    /// `Ok({result, replayed})` or `Err({code, message})`.
    pub fn run<F>(&mut self, key: &str, fingerprint: &str, f: F) -> Result<Value, Value>
    where
        F: FnOnce() -> Result<Value, Value>,
    {
        match self.begin(key, fingerprint) {
            IdempotencyBegin::Replay(result) => Ok(json!({ "result": result, "replayed": true })),
            IdempotencyBegin::Conflict => Err(json!({
                "code": "idempotency_conflict",
                "message": "idempotency_key_reused_with_different_payload",
            })),
            IdempotencyBegin::InFlight => Err(json!({
                "code": "idempotency_in_flight",
                "message": "idempotency_key_in_flight",
            })),
            IdempotencyBegin::Fresh => match f() {
                Ok(result) => {
                    self.complete(key, result.clone());
                    Ok(json!({ "result": result, "replayed": false }))
                }
                Err(e) => {
                    self.fail(key);
                    Err(e)
                }
            },
        }
    }
}

// ---------------------------------------------------------------------------
// cod.mjs — Admin GraphQL: query strings + variable builders + parsers.
// The server executes `(query, variables)` (e.g. via reqwest) and feeds
// the `data` object back into the parse/decision functions.
// ---------------------------------------------------------------------------

pub const VARIANT_QUERY: &str = "query($ids: [ID!]!) {\n  nodes(ids: $ids) {\n    ... on ProductVariant {\n      id title sku price availableForSale\n      product { id title status }\n    }\n  }\n}";

pub const DRAFT_CREATE_MUTATION: &str = "mutation($input: DraftOrderInput!) {\n  draftOrderCreate(input: $input) {\n    draftOrder { id name totalPriceSet { shopMoney { amount currencyCode } } }\n    userErrors { field message }\n  }\n}";

pub const DRAFT_COMPLETE_MUTATION: &str = "mutation($id: ID!) {\n  draftOrderComplete(id: $id, paymentPending: true) {\n    draftOrder {\n      id name\n      order { id name totalPriceSet { shopMoney { amount currencyCode } } }\n    }\n    userErrors { field message }\n  }\n}";

pub const DRAFT_BY_TAG_QUERY: &str = "query($q: String!) {\n  draftOrders(first: 1, query: $q) {\n    nodes { id name order { id name totalPriceSet { shopMoney { amount currencyCode } } } }\n  }\n}";

/// `priceItems` request: variant existence/availability/price from Admin.
pub fn price_items_query(items: &Value) -> (&'static str, Value) {
    let ids: Vec<Value> = items
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|i| i.get("variantId").cloned().unwrap_or(Value::Null))
                .collect()
        })
        .unwrap_or_default();
    (VARIANT_QUERY, json!({ "ids": ids }))
}

fn cod_error(code: &str, message: String) -> Value {
    json!({ "code": code, "message": message })
}

/// `priceItems` response: priced lines + subtotal in minor units.
/// Inventory quantity is NOT hard-checked (draft orders can oversell by
/// design); `availableForSale` is the merchant-visible gate.
/// Err is `{code, message}` mirroring the JS thrown error.
pub fn parse_price_items(data: &Value, items: &Value) -> Result<Value, Value> {
    let mut nodes: HashMap<String, Value> = HashMap::new();
    if let Some(arr) = data.get("nodes").and_then(Value::as_array) {
        for n in arr.iter().filter(|n| !n.is_null()) {
            if let Some(id) = n.get("id").and_then(Value::as_str) {
                nodes.insert(id.to_string(), n.clone());
            }
        }
    }
    let mut lines: Vec<Value> = Vec::new();
    let mut subtotal_minor: i64 = 0;
    let empty: Vec<Value> = Vec::new();
    for item in items.as_array().unwrap_or(&empty) {
        let variant_id = js_string(item.get("variantId"));
        let quantity = item.get("quantity").and_then(Value::as_i64).unwrap_or(0);
        let Some(v) = nodes.get(&variant_id) else {
            return Err(cod_error(
                "variant_not_found",
                format!("variant_not_found:{variant_id}"),
            ));
        };
        let product_status = v
            .get("product")
            .and_then(|p| get_str(p, "status"))
            .unwrap_or("");
        if v.get("availableForSale") == Some(&json!(false))
            || (!product_status.is_empty() && product_status != "ACTIVE")
        {
            return Err(cod_error(
                "variant_unavailable",
                format!("variant_unavailable:{variant_id}"),
            ));
        }
        // JS Math.round(x) == floor(x + 0.5).
        let unit_minor_f = (js_number(v.get("price")) * 100.0 + 0.5).floor();
        if !unit_minor_f.is_finite() || unit_minor_f < 0.0 {
            return Err(cod_error(
                "variant_price_invalid",
                format!("variant_price_invalid:{variant_id}"),
            ));
        }
        let unit_minor = unit_minor_f as i64;
        subtotal_minor = subtotal_minor.saturating_add(unit_minor.saturating_mul(quantity));
        let title = v
            .get("product")
            .and_then(|p| get(p, "title").cloned())
            .or_else(|| get(v, "title").cloned())
            .unwrap_or_else(|| json!(""));
        lines.push(json!({
            "variantId": variant_id,
            "quantity": quantity,
            "title": title,
            "variantTitle": get(v, "title").cloned().unwrap_or_else(|| json!("")),
            "sku": get(v, "sku").cloned().unwrap_or(Value::Null),
            "unitPrice": js_num(unit_minor as f64 / 100.0),
        }));
    }
    Ok(json!({
        "lines": lines,
        "subtotal": js_num(subtotal_minor as f64 / 100.0),
        "subtotalMinor": subtotal_minor,
    }))
}

/// DraftOrderInput. Attribution rides customAttributes as per-key
/// `_ecomate_<key>` entries + the JSON blob, exactly like cart attributes.
pub fn build_draft_order_input(shop: &str, value: &Value, currency: Option<&str>) -> Value {
    build_draft_order_input_at(shop, value, currency, now_ms())
}

pub fn build_draft_order_input_at(
    shop: &str,
    value: &Value,
    currency: Option<&str>,
    now_ms_value: i64,
) -> Value {
    let name = js_string(value.get("name"));
    let mut name_parts = name.split(' ');
    let first_name = name_parts.next().unwrap_or("").to_string();
    let rest: Vec<&str> = name_parts.collect();
    let last_name = if rest.is_empty() || rest.join(" ").is_empty() {
        first_name.clone()
    } else {
        rest.join(" ")
    };
    let district = get_str(value, "district").unwrap_or("");
    let thana = get_str(value, "thana").unwrap_or("");
    let mut shipping = Map::new();
    shipping.insert("firstName".to_string(), json!(first_name));
    shipping.insert("lastName".to_string(), json!(last_name));
    shipping.insert(
        "address1".to_string(),
        json!(js_string(value.get("address"))),
    );
    shipping.insert(
        "city".to_string(),
        json!(if !thana.is_empty() { thana } else { district }),
    );
    if !district.is_empty() {
        shipping.insert("province".to_string(), json!(district));
    }
    shipping.insert("country".to_string(), json!("BD"));
    shipping.insert(
        "phone".to_string(),
        value.get("phone").cloned().unwrap_or(Value::Null),
    );
    let shipping_address = Value::Object(shipping);

    // Ordered attrs: cart attributes, then source/payment/district/thana
    // (replace-in-place on collision, like JS spread).
    let mut attrs: Vec<(String, String)> =
        cart_attribute_pairs(value.get("attribution").unwrap_or(&json!({})), now_ms_value);
    let set_attr = |attrs: &mut Vec<(String, String)>, k: &str, v: &str| {
        if let Some(slot) = attrs.iter_mut().find(|(key, _)| key == k) {
            slot.1 = v.to_string();
        } else {
            attrs.push((k.to_string(), v.to_string()));
        }
    };
    set_attr(&mut attrs, "_ecomate_source", "cod_popup");
    set_attr(&mut attrs, "_ecomate_payment", "cod");
    if !district.is_empty() {
        set_attr(&mut attrs, "_ecomate_district", district);
    }
    if !thana.is_empty() {
        set_attr(&mut attrs, "_ecomate_thana", thana);
    }

    let note_parts: Vec<String> = [
        js_string(value.get("note")),
        if district.is_empty() {
            String::new()
        } else {
            format!("District: {district}")
        },
        if thana.is_empty() {
            String::new()
        } else {
            format!("Thana: {thana}")
        },
        "COD popup order (EcoMate)".to_string(),
    ]
    .into_iter()
    .filter(|p| !p.is_empty())
    .collect();

    let line_items: Vec<Value> = value
        .get("items")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|i| {
                    json!({
                        "variantId": i.get("variantId").cloned().unwrap_or(Value::Null),
                        "quantity": i.get("quantity").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mut input = Map::new();
    input.insert("lineItems".to_string(), Value::Array(line_items));
    input.insert("shippingAddress".to_string(), shipping_address.clone());
    input.insert("billingAddress".to_string(), shipping_address);
    input.insert(
        "phone".to_string(),
        value.get("phone").cloned().unwrap_or(Value::Null),
    );
    input.insert(
        "note".to_string(),
        json!(truncate_chars(&note_parts.join(" | "), 1000)),
    );
    input.insert(
        "customAttributes".to_string(),
        Value::Array(
            attrs
                .into_iter()
                .map(|(k, v)| json!({ "key": k, "value": truncate_chars(&v, 512) }))
                .collect(),
        ),
    );
    input.insert(
        "tags".to_string(),
        json!([
            "ecomate",
            "cod-popup",
            idempotency_tag(shop, &js_string(value.get("idempotencyKey")))
        ]),
    );
    input.insert("sourceName".to_string(), json!("ecomate-cod-popup"));
    if let Some(c) = currency.filter(|c| !c.is_empty()) {
        input.insert("presentmentCurrencyCode".to_string(), json!(c));
    }
    Value::Object(input)
}

/// `createCodOrder` step 1 (cross-restart idempotency tag lookup).
pub fn draft_by_tag_query(shop: &str, idempotency_key: &str) -> (&'static str, Value) {
    (
        DRAFT_BY_TAG_QUERY,
        json!({ "q": format!("tag:'{}'", idempotency_tag(shop, idempotency_key)) }),
    )
}

/// `createCodOrder` step 2.
pub fn draft_create_query(
    shop: &str,
    value: &Value,
    currency: Option<&str>,
) -> (&'static str, Value) {
    (
        DRAFT_CREATE_MUTATION,
        json!({ "input": build_draft_order_input(shop, value, currency) }),
    )
}

/// `createCodOrder` step 3: complete with `paymentPending: true`.
pub fn draft_complete_query(draft_id: &str) -> (&'static str, Value) {
    (DRAFT_COMPLETE_MUTATION, json!({ "id": draft_id }))
}

fn money_field<'a>(holder: Option<&'a Value>, field: &str) -> Option<&'a Value> {
    holder?
        .get("totalPriceSet")?
        .get("shopMoney")?
        .get(field)
        .filter(|v| !v.is_null())
}

/// `orderResult(draft, extra)`.
pub fn order_result(draft: &Value, extra: &Value) -> Value {
    let order = get(draft, "order");
    let mut out = Map::new();
    out.insert(
        "draftOrderId".to_string(),
        get(draft, "id").cloned().unwrap_or(Value::Null),
    );
    out.insert(
        "draftOrderName".to_string(),
        get(draft, "name").cloned().unwrap_or(Value::Null),
    );
    out.insert(
        "orderId".to_string(),
        order
            .and_then(|o| get(o, "id").cloned())
            .unwrap_or(Value::Null),
    );
    out.insert(
        "orderName".to_string(),
        order
            .and_then(|o| get(o, "name").cloned())
            .unwrap_or(Value::Null),
    );
    out.insert(
        "total".to_string(),
        money_field(order, "amount")
            .or_else(|| money_field(Some(draft), "amount"))
            .cloned()
            .unwrap_or(Value::Null),
    );
    out.insert(
        "currency".to_string(),
        money_field(order, "currencyCode")
            .or_else(|| money_field(Some(draft), "currencyCode"))
            .cloned()
            .unwrap_or(Value::Null),
    );
    out.insert("paymentStatus".to_string(), json!("pending"));
    if let Some(extra_map) = extra.as_object() {
        for (k, v) in extra_map {
            out.insert(k.clone(), v.clone());
        }
    }
    Value::Object(out)
}

fn user_errors_message(result: Option<&Value>) -> Option<String> {
    let errs = result?.get("userErrors")?.as_array()?;
    if errs.is_empty() {
        return None;
    }
    Some(
        errs.iter()
            .map(|u| js_string(u.get("message")))
            .collect::<Vec<_>>()
            .join("; "),
    )
}

/// Decision after the tag lookup: replay a completed draft, complete an
/// existing draft, or create a new one. A lookup *failure* (transport /
/// search lag) must not block a first order — the server treats an Err
/// from executing `draft_by_tag_query` as `{"action":"create"}` unless it
/// came from completing (see `parse_draft_complete`).
pub fn draft_by_tag_decision(data: &Value) -> Value {
    let draft = data
        .get("draftOrders")
        .and_then(|d| d.get("nodes"))
        .and_then(Value::as_array)
        .and_then(|nodes| nodes.first())
        .filter(|d| !d.is_null());
    match draft {
        Some(d) if get(d, "order").is_some() => json!({
            "action": "replay",
            "result": order_result(d, &json!({ "replayed": true })),
        }),
        Some(d) if get(d, "id").is_some() => json!({
            "action": "complete",
            "draftId": get(d, "id").cloned().unwrap_or(Value::Null),
            "replayed": true,
        }),
        _ => json!({ "action": "create" }),
    }
}

/// Parse `draftOrderCreate` data -> new draft id.
pub fn parse_draft_create(data: &Value) -> Result<String, Value> {
    let result = data.get("draftOrderCreate");
    let draft_id = result
        .and_then(|r| r.get("draftOrder"))
        .and_then(|d| get_str(d, "id"));
    if let Some(message) = user_errors_message(result) {
        return Err(cod_error("draft_create_failed", message));
    }
    match draft_id {
        Some(id) if !id.is_empty() => Ok(id.to_string()),
        _ => Err(cod_error(
            "draft_create_failed",
            "draft_create_failed".to_string(),
        )),
    }
}

/// Parse `draftOrderComplete` data -> order result.
pub fn parse_draft_complete(data: &Value, draft_id: &str) -> Result<Value, Value> {
    let result = data.get("draftOrderComplete");
    if let Some(message) = user_errors_message(result) {
        let mut e = cod_error("draft_complete_failed", message);
        e["draftOrderId"] = json!(draft_id);
        return Err(e);
    }
    let draft = result
        .and_then(|r| r.get("draftOrder"))
        .filter(|d| !d.is_null());
    match draft {
        Some(d) if get(d, "order").is_some() => Ok(order_result(d, &json!({}))),
        _ => {
            let mut e = cod_error(
                "draft_complete_failed",
                "draft_complete_no_order".to_string(),
            );
            e["draftOrderId"] = json!(draft_id);
            Err(e)
        }
    }
}

// ---------------------------------------------------------------------------
// guards.mjs (inlined: cod ceiling, site_only restriction, checkout
// decision) + cod.mjs guard evaluation
// ---------------------------------------------------------------------------

/// COD ceiling: hide/block cash-on-delivery above the tenant ceiling.
pub fn cod_allowed(total: f64, cod_ceiling: &Value) -> bool {
    if !truthy(cod_ceiling.get("enabled")) {
        return true;
    }
    let max = js_number(cod_ceiling.get("maxAmount"));
    let max = if max.is_nan() || max == 0.0 { 0.0 } else { max };
    if max <= 0.0 {
        return true;
    }
    total <= max
}

/// Minimal ISO-8601 parser (JS `Date.parse` subset Shopify emits):
/// `YYYY-MM-DD[THH:MM[:SS[.fff]]][Z|±HH:MM|±HHMM]`. Returns epoch ms.
pub fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let num =
        |from: usize, len: usize| -> Option<i64> { s.get(from..from + len)?.parse::<i64>().ok() };
    let year = num(0, 4)?;
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let month = num(5, 2)?;
    let day = num(8, 2)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Days since epoch (Howard Hinnant's civil algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    let mut idx = 10;
    let (mut hh, mut mm, mut ss, mut ms) = (0i64, 0i64, 0i64, 0i64);
    if bytes.get(idx) == Some(&b'T') || bytes.get(idx) == Some(&b' ') {
        idx += 1;
        hh = num(idx, 2)?;
        if bytes.get(idx + 2) != Some(&b':') {
            return None;
        }
        mm = num(idx + 3, 2)?;
        idx += 5;
        if bytes.get(idx) == Some(&b':') {
            ss = num(idx + 1, 2)?;
            idx += 3;
            if bytes.get(idx) == Some(&b'.') {
                let start = idx + 1;
                let mut end = start;
                while bytes.get(end).map(|b| b.is_ascii_digit()).unwrap_or(false) {
                    end += 1;
                }
                let frac = s.get(start..end)?;
                let mut padded = frac.to_string();
                while padded.len() < 3 {
                    padded.push('0');
                }
                ms = padded.get(..3)?.parse::<i64>().ok()?;
                idx = end;
            }
        }
    }
    let mut offset_ms: i64 = 0;
    match bytes.get(idx) {
        None | Some(b'Z') | Some(b'z') => {}
        Some(sign @ (b'+' | b'-')) => {
            let rest = s.get(idx + 1..)?;
            let digits: String = rest.chars().filter(|c| *c != ':').collect();
            if digits.len() < 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let oh: i64 = digits.get(..2)?.parse().ok()?;
            let om: i64 = digits.get(2..4)?.parse().ok()?;
            offset_ms = (oh * 60 + om) * 60_000;
            if *sign == b'-' {
                offset_ms = -offset_ms;
            }
        }
        _ => return None,
    }
    Some(days * 86_400_000 + ((hh * 60 + mm) * 60 + ss) * 1000 + ms - offset_ms)
}

/// site_only order restriction: count this shop's recent orders for the
/// phone inside the window. Global mode is judged by EcoMate instead.
pub fn site_only_restriction(
    orders: &Value,
    phone: &str,
    max_orders: &Value,
    time_window_minutes: &Value,
    now: i64,
) -> Value {
    let variants: HashSet<String> = phone_variants(&json!(phone)).into_iter().collect();
    if variants.is_empty() {
        return json!({ "allowed": true, "count": 0 });
    }
    let window = js_number(Some(time_window_minutes));
    let window = if window.is_nan() || window == 0.0 {
        1440.0
    } else {
        window
    };
    let since = now as f64 - window * 60_000.0;
    let mut count: i64 = 0;
    if let Some(arr) = orders.as_array() {
        for o in arr {
            let created_raw = get_str(o, "createdAt")
                .or_else(|| get_str(o, "created_at"))
                .unwrap_or("");
            let Some(created) = parse_iso8601_ms(created_raw) else {
                continue;
            };
            if (created as f64) < since {
                continue;
            }
            let phones = [
                o.get("phone").cloned(),
                o.get("customer").and_then(|c| c.get("phone").cloned()),
                o.get("shippingAddress")
                    .and_then(|a| a.get("phone").cloned()),
                o.get("billingAddress")
                    .and_then(|a| a.get("phone").cloned()),
            ];
            let matched = phones
                .into_iter()
                .flatten()
                .filter(|p| truthy(Some(p)))
                .any(|p| phone_variants(&p).iter().any(|v| variants.contains(v)));
            if matched {
                count += 1;
            }
        }
    }
    let max = js_number(Some(max_orders));
    let max = if max.is_nan() || max == 0.0 { 1.0 } else { max };
    json!({ "allowed": (count as f64) < max, "count": count })
}

/// Combine bridge verdicts into one checkout decision. Fail-open by
/// default; failClosed is an explicit tenant/app setting.
/// `contact`/`restriction` are `None` when the bridge errored / returned
/// nothing (JS `undefined`).
pub fn checkout_decision(
    contact: Option<&Value>,
    restriction: Option<&Value>,
    phone_valid: bool,
    bridge_error: bool,
    fail_closed: bool,
    messages: &Value,
) -> Value {
    let msg = |key: &str| -> Option<String> {
        messages
            .get(key)
            .filter(|v| truthy(Some(v)))
            .map(|v| js_string(Some(v)))
    };
    if !phone_valid {
        return json!({
            "allowed": false,
            "reason": "invalid_phone",
            "message": msg("invalidPhone")
                .unwrap_or_else(|| "Please enter a valid Bangladeshi mobile number (01XXXXXXXXX).".to_string()),
        });
    }
    if bridge_error {
        return if fail_closed {
            json!({
                "allowed": false,
                "reason": "bridge_unavailable",
                "message": msg("unavailable")
                    .unwrap_or_else(|| "Checkout is temporarily unavailable. Please try again shortly.".to_string()),
            })
        } else {
            json!({ "allowed": true, "reason": "bridge_unavailable_fail_open" })
        };
    }
    if let Some(contact) = contact {
        if truthy(contact.get("blocked")) {
            let reason = contact
                .get("reasons")
                .and_then(Value::as_array)
                .and_then(|r| r.first())
                .filter(|r| !r.is_null())
                .map(|r| js_string(Some(r)))
                .unwrap_or_else(|| "phone_blocked".to_string());
            return json!({
                "allowed": false,
                "reason": reason,
                "message": msg(&reason)
                    .or_else(|| msg("orderBlockPhone"))
                    .unwrap_or_else(|| "This order cannot be placed. Please contact the store.".to_string()),
            });
        }
    }
    if let Some(restriction) = restriction {
        if restriction.get("allowed") == Some(&json!(false)) {
            let mut out = Map::new();
            out.insert("allowed".to_string(), json!(false));
            out.insert(
                "reason".to_string(),
                get(restriction, "reason")
                    .cloned()
                    .unwrap_or_else(|| json!("order_restriction")),
            );
            out.insert(
                "message".to_string(),
                json!(
                    get(restriction, "message")
                        .filter(|v| truthy(Some(v)))
                        .map(|v| js_string(Some(v)))
                        .or_else(|| msg("orderRestriction"))
                        .unwrap_or_else(|| {
                            "You have placed an order recently. Please wait before ordering again."
                                .to_string()
                        })
                ),
            );
            // JS always sets supportPhone (possibly undefined -> dropped in JSON).
            if let Some(sp) = get(restriction, "supportPhone") {
                out.insert("supportPhone".to_string(), sp.clone());
            }
            return Value::Object(out);
        }
    }
    let mut out = Map::new();
    out.insert("allowed".to_string(), json!(true));
    out.insert(
        "deferToSite".to_string(),
        json!(
            restriction
                .map(|r| r.get("deferToSite") == Some(&json!(true)))
                .unwrap_or(false)
        ),
    );
    if let Some(r) = restriction {
        out.insert("restriction".to_string(), r.clone());
    }
    Value::Object(out)
}

/// Live guard for a COD submission, pure part: COD ceiling on the
/// SERVER-priced subtotal first (no bridge call needed — check
/// `cod_ceiling_decision` before calling the bridge), then the combined
/// bridge verdict. When `restriction.deferToSite && restriction.enabled`,
/// the server fetches recent orders and passes them as `recent_orders`
/// with `now`; the local site_only count is applied here exactly as in
/// `evaluateCodGuard`.
pub fn cod_ceiling_decision(config: &Value, subtotal: f64) -> Option<Value> {
    let ceiling = config
        .get("guards")
        .and_then(|g| g.get("codCeiling"))
        .cloned()
        .unwrap_or(Value::Null);
    if cod_allowed(subtotal, &ceiling) {
        return None;
    }
    let max_amount = ceiling
        .get("maxAmount")
        .map(|v| js_string(Some(v)))
        .unwrap_or_default();
    let currency = get_str(config, "currency").unwrap_or("");
    Some(json!({
        "allowed": false,
        "reason": "cod_ceiling",
        "message": format!("Cash on delivery is available for orders up to {max_amount} {currency}.").trim(),
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_cod_guard(
    config: &Value,
    phone: &str,
    subtotal: f64,
    contact: Option<&Value>,
    restriction: Option<&Value>,
    bridge_error: bool,
    fail_closed: bool,
    recent_orders: Option<&Value>,
    now: i64,
) -> Value {
    if let Some(ceiling) = cod_ceiling_decision(config, subtotal) {
        return ceiling;
    }
    let mut restriction_owned: Option<Value> = restriction.cloned();
    if !bridge_error {
        if let (Some(r), Some(orders)) = (restriction, recent_orders) {
            if truthy(r.get("deferToSite")) && truthy(r.get("enabled")) {
                let local = site_only_restriction(
                    orders,
                    phone,
                    r.get("maxOrders").unwrap_or(&Value::Null),
                    r.get("timeWindowMinutes").unwrap_or(&Value::Null),
                    now,
                );
                if local.get("allowed") == Some(&json!(false)) {
                    let mut updated = r.clone();
                    updated["allowed"] = json!(false);
                    updated["reason"] = json!("order_restriction");
                    restriction_owned = Some(updated);
                }
            }
        }
    }
    let messages = json!({
        "orderBlockPhone": config.get("blockingMessages").and_then(|m| m.get("orderBlockPhone")).cloned().unwrap_or(Value::Null),
        "ip_blocked": config.get("blockingMessages").and_then(|m| m.get("orderBlockIp")).cloned().unwrap_or(Value::Null),
    });
    checkout_decision(
        contact,
        restriction_owned.as_ref(),
        true,
        bridge_error,
        fail_closed,
        &messages,
    )
}

// ---------------------------------------------------------------------------
// cod.mjs — incomplete lead capture spec + placeCodOrder orchestration spec
// ---------------------------------------------------------------------------

fn lead_items(items: &Value) -> Vec<Value> {
    // No client prices into the lead either.
    let empty: Vec<Value> = Vec::new();
    items
        .as_array()
        .unwrap_or(&empty)
        .iter()
        .take(COD_MAX_LINES)
        .filter_map(|i| {
            let gid = variant_gid(
                i.get("variantId")
                    .filter(|v| !v.is_null())
                    .or_else(|| i.get("id")),
            )?;
            let raw_qty = js_number(i.get("quantity"));
            let qty = if raw_qty.is_nan() || raw_qty == 0.0 {
                1.0
            } else {
                raw_qty
            }
            .floor();
            let quantity = (qty as i64).clamp(1, COD_MAX_QTY_PER_LINE);
            Some(json!({
                "id": gid.rsplit('/').next().unwrap_or(""),
                "quantity": quantity,
            }))
        })
        .collect()
}

fn lead_fingerprint(value: &Value) -> String {
    match value
        .get("attribution")
        .and_then(|a| get_str(a, "ctx_id"))
        .filter(|s| !s.is_empty())
    {
        Some(ctx) => ctx.to_string(),
        None => format!("cod-popup:{}", js_string(value.get("phone"))),
    }
}

/// Incomplete lead capture on valid phone (popup blur / pre-submit).
/// Pure spec: returns either
/// `{"kind":"respond","status":N,"body":{...}}` (terminal, no bridge
/// call) or `{"kind":"capture","status":200,"bridgePayload":{...}}`
/// where the server POSTs `bridgePayload` to the EcoMate bridge
/// `incompleteOrder` endpoint and responds `{accepted:true, ...out}`.
/// Invalid phone captures nothing — same rule as EcoMate backend.
pub fn capture_cod_lead_spec(config: &Value, body: &Value) -> Value {
    capture_cod_lead_spec_at(config, body, now_ms())
}

pub fn capture_cod_lead_spec_at(config: &Value, body: &Value, now_ms_value: i64) -> Value {
    if config.get("cod").and_then(|c| get_str(c, "mode")) == Some("native") {
        return json!({
            "kind": "respond", "status": 403,
            "body": { "accepted": false, "error": "cod_popup_disabled" },
        });
    }
    let capture_enabled = config
        .get("guards")
        .and_then(|g| g.get("incompleteCapture"))
        .and_then(|c| c.get("enabled"))
        .cloned();
    if capture_enabled == Some(json!(false)) {
        return json!({
            "kind": "respond", "status": 200,
            "body": { "accepted": false, "status": "disabled" },
        });
    }
    let Some(phone) = normalize_bd_phone(body.get("phone").unwrap_or(&Value::Null)) else {
        return json!({
            "kind": "respond", "status": 422,
            "body": { "accepted": false, "error": "invalid_phone" },
        });
    };
    let district = canonical_district(body.get("district").unwrap_or(&json!("")));
    let thana =
        district.and_then(|d| canonical_thana(&json!(d), body.get("thana").unwrap_or(&json!(""))));
    let attribution =
        sanitize_attribution_at(body.get("attribution").unwrap_or(&json!({})), now_ms_value);
    let ctx_id = get_str(&attribution, "ctx_id").map(|s| s.to_string());
    let mut payload = Map::new();
    payload.insert("action".to_string(), json!("capture"));
    payload.insert("phone".to_string(), json!(phone));
    let name = clean_text(body.get("name"), COD_NAME_MAX);
    if !name.is_empty() {
        payload.insert("name".to_string(), json!(name));
    }
    payload.insert(
        "address".to_string(),
        json!({
            "line1": clean_text(body.get("address"), COD_ADDRESS_MAX),
            "city": thana.map(|t| t.to_string()).unwrap_or_else(|| clean_text(body.get("thana"), 60)),
            "district": district.unwrap_or(""),
            "country": "BD",
        }),
    );
    payload.insert(
        "items".to_string(),
        Value::Array(lead_items(body.get("items").unwrap_or(&json!([])))),
    );
    payload.insert(
        "fingerprint".to_string(),
        json!(
            ctx_id
                .clone()
                .unwrap_or_else(|| format!("cod-popup:{phone}"))
        ),
    );
    if let Some(ctx) = ctx_id {
        payload.insert("ctxId".to_string(), json!(ctx));
    }
    if let Some(url) = body.get("url").and_then(Value::as_str) {
        payload.insert("url".to_string(), json!(truncate_chars(url, 512)));
    }
    payload.insert("paymentMethod".to_string(), json!("cod"));
    json!({
        "kind": "capture", "status": 200,
        "bridgePayload": Value::Object(payload),
    })
}

/// Lead-capture bridge payload inside `placeCodOrder` (priced lines).
/// Best-effort: the server must not block the order on its failure.
/// Returns `None` when incomplete capture is disabled.
pub fn place_cod_lead_capture_payload(
    config: &Value,
    value: &Value,
    priced_lines: &Value,
) -> Option<Value> {
    let capture_enabled = config
        .get("guards")
        .and_then(|g| g.get("incompleteCapture"))
        .and_then(|c| c.get("enabled"))
        .cloned();
    if capture_enabled == Some(json!(false)) {
        return None;
    }
    let items: Vec<Value> = priced_lines
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|l| {
                    let variant_id = js_string(l.get("variantId"));
                    let mut item = Map::new();
                    item.insert(
                        "id".to_string(),
                        json!(variant_id.rsplit('/').next().unwrap_or("")),
                    );
                    if let Some(sku) = get(l, "sku") {
                        item.insert("sku".to_string(), sku.clone());
                    }
                    item.insert(
                        "name".to_string(),
                        l.get("title").cloned().unwrap_or(Value::Null),
                    );
                    item.insert(
                        "price".to_string(),
                        l.get("unitPrice").cloned().unwrap_or(Value::Null),
                    );
                    item.insert(
                        "quantity".to_string(),
                        l.get("quantity").cloned().unwrap_or(Value::Null),
                    );
                    Value::Object(item)
                })
                .collect()
        })
        .unwrap_or_default();
    let mut payload = Map::new();
    payload.insert("action".to_string(), json!("capture"));
    payload.insert(
        "phone".to_string(),
        value.get("phone").cloned().unwrap_or(Value::Null),
    );
    payload.insert(
        "name".to_string(),
        value.get("name").cloned().unwrap_or(Value::Null),
    );
    payload.insert(
        "address".to_string(),
        json!({
            "line1": value.get("address").cloned().unwrap_or(Value::Null),
            "city": get_str(value, "thana").unwrap_or(""),
            "district": get_str(value, "district").unwrap_or(""),
            "country": "BD",
        }),
    );
    payload.insert("items".to_string(), Value::Array(items));
    payload.insert("fingerprint".to_string(), json!(lead_fingerprint(value)));
    if let Some(ctx) = value
        .get("attribution")
        .and_then(|a| get(a, "ctx_id").cloned())
    {
        payload.insert("ctxId".to_string(), ctx);
    }
    if let Some(url) = get(value, "url") {
        payload.insert("url".to_string(), url.clone());
    }
    payload.insert("paymentMethod".to_string(), json!("cod"));
    Some(Value::Object(payload))
}

/// Lead-close bridge payload after a successful order (best-effort;
/// orders/create webhook also closes).
pub fn place_cod_lead_complete_payload(value: &Value, order: &Value) -> Value {
    let mut payload = Map::new();
    payload.insert("action".to_string(), json!("complete"));
    payload.insert(
        "phone".to_string(),
        value.get("phone").cloned().unwrap_or(Value::Null),
    );
    payload.insert("fingerprint".to_string(), json!(lead_fingerprint(value)));
    if let Some(order_id) = get_str(order, "orderId").filter(|s| !s.is_empty()) {
        payload.insert(
            "externalOrderId".to_string(),
            json!(order_id.rsplit('/').next().unwrap_or("")),
        );
    }
    Value::Object(payload)
}

/// `ERROR_STATUS` from cod.mjs; unknown codes map to 502.
pub fn cod_error_status(code: Option<&str>) -> u16 {
    match code {
        Some("variant_not_found" | "variant_unavailable" | "variant_price_invalid") => 422,
        Some("guard_blocked") => 403,
        Some("idempotency_conflict") => 409,
        _ => 502,
    }
}

/// `placeCodOrder` pre-check: native-mode gate + validation. Returns
/// either `{"kind":"respond","status":N,"body":{...}}` or
/// `{"kind":"proceed","value":{...},"idempotencyKey":"shop:key",
///   "fingerprint":"...","effectiveFailClosed":bool}`.
/// Server order of operations (deliberate, as in JS): idempotency ->
/// Admin price check (`price_items_query`/`parse_price_items`) -> lead
/// capture (`place_cod_lead_capture_payload`, best-effort) -> live guard
/// (`evaluate_cod_guard`) -> draft create/complete (tag lookup first) ->
/// lead close (`place_cod_lead_complete_payload`, best-effort) ->
/// `place_cod_success_body`. Failures map via `place_cod_error_body`.
pub fn place_cod_order_precheck(
    shop: &str,
    config: &Value,
    body: &Value,
    fail_closed: bool,
) -> Value {
    if config.get("cod").and_then(|c| get_str(c, "mode")) == Some("native") {
        return json!({
            "kind": "respond", "status": 403,
            "body": { "ok": false, "error": "cod_popup_disabled", "mode": "native" },
        });
    }
    let cod_config = config.get("cod").cloned().unwrap_or_else(|| json!({}));
    let validated = validate_cod_submission(body, &cod_config);
    if validated.get("ok") != Some(&json!(true)) {
        return json!({
            "kind": "respond", "status": 422,
            "body": {
                "ok": false, "error": "validation_failed",
                "errors": validated.get("errors").cloned().unwrap_or_else(|| json!({})),
            },
        });
    }
    let value = validated.get("value").cloned().unwrap_or_else(|| json!({}));
    let effective_fail_closed = fail_closed
        || config
            .get("cod")
            .and_then(|c| c.get("failClosed"))
            .map(|v| v == &json!(true))
            .unwrap_or(false);
    json!({
        "kind": "proceed",
        "value": value,
        "idempotencyKey": format!("{shop}:{}", js_string(value.get("idempotencyKey"))),
        "fingerprint": submission_fingerprint(shop, &value),
        "effectiveFailClosed": effective_fail_closed,
    })
}

/// Success `{status, body}` for placeCodOrder. `replayed` is the
/// idempotency-store replay flag; the order's own `replayed` (tag
/// lookup) also forces 200.
pub fn place_cod_success_body(
    order: &Value,
    priced: &Value,
    config: &Value,
    guard_reason: Option<&str>,
    replayed: bool,
) -> Value {
    let mut body = Map::new();
    body.insert("ok".to_string(), json!(true));
    if let Some(order_map) = order.as_object() {
        for (k, v) in order_map {
            body.insert(k.clone(), v.clone());
        }
    }
    body.insert(
        "subtotal".to_string(),
        priced.get("subtotal").cloned().unwrap_or(Value::Null),
    );
    body.insert(
        "currency".to_string(),
        get(order, "currency")
            .cloned()
            .or_else(|| get(config, "currency").cloned())
            .unwrap_or_else(|| json!("BDT")),
    );
    body.insert(
        "lines".to_string(),
        priced.get("lines").cloned().unwrap_or_else(|| json!([])),
    );
    body.insert(
        "guard".to_string(),
        json!(guard_reason.filter(|r| !r.is_empty()).unwrap_or("allowed")),
    );
    let is_replayed = replayed || order.get("replayed") == Some(&json!(true));
    body.insert("replayed".to_string(), json!(is_replayed));
    json!({
        "status": if is_replayed { 200 } else { 201 },
        "body": Value::Object(body),
    })
}

/// Error `{status, body}` for placeCodOrder. `err` is `{code, message,
/// decision?, draftOrderId?}` as produced by the parse/guard helpers
/// (guard block: `code:"guard_blocked"`, `decision` = guard verdict).
pub fn place_cod_error_body(err: &Value) -> Value {
    let code = get_str(err, "code");
    let decision = err.get("decision");
    let message = decision
        .and_then(|d| get(d, "message"))
        .map(|v| js_string(Some(v)))
        .unwrap_or_else(|| {
            get(err, "message")
                .map(|v| js_string(Some(v)))
                .unwrap_or_else(|| js_string(Some(err)))
        });
    let mut body = Map::new();
    body.insert("ok".to_string(), json!(false));
    body.insert(
        "error".to_string(),
        json!(code.unwrap_or("cod_order_failed")),
    );
    body.insert("message".to_string(), json!(message));
    if let Some(reason) = decision.and_then(|d| get(d, "reason")) {
        body.insert("reason".to_string(), reason.clone());
    }
    if let Some(sp) = decision.and_then(|d| get(d, "supportPhone")) {
        body.insert("supportPhone".to_string(), sp.clone());
    }
    if let Some(draft_id) = get(err, "draftOrderId") {
        body.insert("draftOrderId".to_string(), draft_id.clone());
    }
    json!({ "status": cod_error_status(code), "body": Value::Object(body) })
}

// ---------------------------------------------------------------------------
// tracking.mjs — app-proxy signature, candidate queries, status mapping,
// public payload, lookup decision
// ---------------------------------------------------------------------------

/// Verify a Shopify app-proxy signature. Different from OAuth HMAC:
/// params (minus signature) become `key=value` strings, repeated keys
/// collapse to comma-joined values, the strings are sorted and
/// concatenated with NO separator, then hex HMAC-SHA256 with the app
/// secret. Timestamp freshness (default 90s) stops replay of a captured
/// signed URL; the POST body is not signed, so callers must still
/// rate-limit and phone-match server-side.
///
/// `params` is the decoded query as ordered `(key, value)` pairs
/// (repeated keys preserved, as `URLSearchParams.entries()` yields).
pub fn verify_app_proxy_signature(
    params: &[(String, String)],
    secret: &str,
    now_ms_value: i64,
    max_age_seconds: f64,
) -> bool {
    if secret.is_empty() {
        return false;
    }
    let mut by_key: Vec<(String, Vec<String>)> = Vec::new();
    for (k, v) in params {
        if let Some(slot) = by_key.iter_mut().find(|(key, _)| key == k) {
            slot.1.push(v.clone());
        } else {
            by_key.push((k.clone(), vec![v.clone()]));
        }
    }
    let lookup = |key: &str| {
        by_key
            .iter()
            .find(|(k, _)| k == key)
            .and_then(|(_, vs)| vs.first().cloned())
    };
    let Some(signature) = lookup("signature").filter(|s| !s.is_empty()) else {
        return false;
    };
    let timestamp: f64 = match lookup("timestamp").and_then(|t| t.trim().parse::<f64>().ok()) {
        Some(t) if t.is_finite() => t,
        _ => return false,
    };
    if (now_ms_value as f64 / 1000.0 - timestamp).abs() > max_age_seconds {
        return false;
    }
    let mut parts: Vec<String> = by_key
        .iter()
        .filter(|(k, _)| k != "signature")
        .map(|(k, vs)| format!("{k}={}", vs.join(",")))
        .collect();
    parts.sort();
    let message = parts.join("");
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(message.as_bytes());
    let digest: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    // Constant-time comparison (JS timingSafeEqual on equal lengths).
    let (a, b) = (digest.as_bytes(), signature.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// Convenience wrapper taking a JSON object of params (array values =
/// repeated keys), JS `Object.entries` shape.
pub fn verify_app_proxy_signature_value(
    params: &Value,
    secret: &str,
    now_ms_value: i64,
    max_age_seconds: f64,
) -> bool {
    let mut pairs: Vec<(String, String)> = Vec::new();
    if let Some(map) = params.as_object() {
        for (k, v) in map {
            match v {
                Value::Array(arr) => {
                    for x in arr {
                        pairs.push((k.clone(), js_string(Some(x))));
                    }
                }
                other => pairs.push((k.clone(), js_string(Some(other)))),
            }
        }
    }
    verify_app_proxy_signature(&pairs, secret, now_ms_value, max_age_seconds)
}

/// Trim, ASCII-fold Bangla digits, drop internal whitespace (a leading
/// `#` is kept here; candidate generation handles both forms).
pub fn normalize_order_number_input(raw: &Value) -> String {
    let folded = ascii_digits(raw);
    let compact: String = folded.chars().filter(|c| !c.is_whitespace()).collect();
    truncate_chars(compact.trim(), 64)
}

fn escape_search_value(v: &str) -> String {
    format!("'{}'", v.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// Admin order-search queries that could hold this number, most specific
/// first. Every candidate order is phone-checked before anything is
/// returned, so extra candidates cost queries, never privacy.
pub fn candidate_search_queries(raw_input: &Value) -> Vec<String> {
    let input = normalize_order_number_input(raw_input);
    if input.is_empty() {
        return Vec::new();
    }
    let bare = input.strip_prefix('#').unwrap_or(&input).to_string();
    let mut queries: Vec<String> = Vec::new();
    if !bare.is_empty() && bare.bytes().all(|b| b.is_ascii_digit()) {
        queries.push(format!("name:{}", escape_search_value(&format!("#{bare}"))));
    } else {
        queries.push(format!("name:{}", escape_search_value(&input)));
    }
    // EcoMate number: searchable tag written by the backend status push.
    queries.push(format!(
        "tag:{}",
        escape_search_value(&format!("ecomate-order:{input}"))
    ));
    if bare != input {
        queries.push(format!(
            "tag:{}",
            escape_search_value(&format!("ecomate-order:{bare}"))
        ));
    }
    let mut seen: HashSet<String> = HashSet::new();
    queries.retain(|q| seen.insert(q.clone()));
    queries
}

/// EcoMate number/status carried in order tags (searchable fallback).
/// `tags` may be an array or a comma-joined string.
pub fn parse_ecomate_tags(tags: &Value) -> Value {
    let list: Vec<String> = match tags {
        Value::Array(arr) => arr.iter().map(|t| js_string(Some(t))).collect(),
        other => js_string(Some(other))
            .split(',')
            .map(|s| s.to_string())
            .collect(),
    };
    let mut order_number: Option<String> = None;
    let mut status: Option<String> = None;
    for raw in &list {
        let tag = raw.trim();
        let lower = tag.to_lowercase();
        if let Some(rest) = lower.strip_prefix("ecomate-order:") {
            if !rest.is_empty() {
                order_number = Some(tag[tag.len() - rest.len()..].trim().to_string());
            }
        }
        if let Some(rest) = lower.strip_prefix("ecomate-status:") {
            if !rest.is_empty() {
                status = Some(tag[tag.len() - rest.len()..].trim().to_string());
            }
        }
    }
    json!({
        "orderNumber": order_number.map(|v| json!(v)).unwrap_or(Value::Null),
        "status": status.map(|v| json!(v)).unwrap_or(Value::Null),
    })
}

// EcoMate statuses collapsed onto the 4-step customer timeline:
// Order placed -> Preparing -> On its way -> Delivered. Terminal-bad
// statuses get no fake journey (stage null).
fn status_stage(slug: &str) -> Option<Option<i64>> {
    // Outer None = unknown slug; inner None = terminal-bad.
    let stage = match slug {
        "pending" | "payment_pending" | "payment_verifying" | "hold" | "recall" | "no_response"
        | "confirmed" => Some(0),
        "packed" | "packing" | "packing_hold" | "preparing" | "processing" => Some(1),
        "shipping" | "shipped" | "partial" | "out_for_delivery" => Some(2),
        "delivered" | "completed" => Some(3),
        "cancelled" | "canceled" | "return_pending" | "returned" | "damaged" | "refunded"
        | "voided" => None,
        _ => return None,
    };
    Some(stage)
}

fn status_label(slug: &str) -> Option<&'static str> {
    Some(match slug {
        "pending" => "Order placed",
        "payment_pending" => "Payment pending",
        "payment_verifying" => "Payment verifying",
        "hold" | "recall" => "On hold",
        "no_response" => "Order placed",
        "confirmed" => "Confirmed",
        "packed" | "packing" | "packing_hold" | "preparing" | "processing" => "Preparing",
        "shipping" | "shipped" | "partial" => "On its way",
        "out_for_delivery" => "Out for delivery",
        "delivered" | "completed" => "Delivered",
        "cancelled" | "canceled" => "Cancelled",
        "return_pending" => "Return pending",
        "returned" => "Returned",
        "damaged" => "Damaged",
        "refunded" => "Refunded",
        "voided" => "Voided",
        _ => return None,
    })
}

pub fn normalize_status_slug(raw: Option<&Value>) -> String {
    let lowered = js_string(raw).trim().to_lowercase();
    let mut out = String::with_capacity(lowered.len());
    let mut in_sep = false;
    for c in lowered.chars() {
        if c.is_whitespace() || c == '-' {
            if !in_sep {
                out.push('_');
            }
            in_sep = true;
        } else {
            out.push(c);
            in_sep = false;
        }
    }
    out
}

/// Resolve the public status for one order. EcoMate status (metafield,
/// then tag) wins when present and recognised; otherwise Shopify
/// fulfillment/financial state maps onto the same timeline. Shopify
/// "fulfilled" = handed to courier, NOT delivered.
pub fn map_order_status(order: &Value) -> Value {
    let tags = parse_ecomate_tags(order.get("tags").unwrap_or(&Value::Null));
    let ecomate_raw = order
        .get("ecomateStatusMetafield")
        .and_then(|m| m.get("value"))
        .filter(|v| !v.is_null())
        .or_else(|| {
            order
                .get("metafields")
                .and_then(|m| m.get("status"))
                .filter(|v| !v.is_null())
        })
        .or_else(|| tags.get("status").filter(|v| !v.is_null()));
    let ecomate = normalize_status_slug(ecomate_raw);
    if !ecomate.is_empty() {
        if let Some(stage) = status_stage(&ecomate) {
            return json!({
                "status": if ecomate == "completed" { "delivered" } else { &ecomate },
                "statusLabel": status_label(&ecomate).unwrap_or(&ecomate),
                "timelineStage": stage.map(|s| json!(s)).unwrap_or(Value::Null),
                "terminal": stage.is_none(),
                "source": "ecomate",
            });
        }
    }
    if truthy(order.get("cancelledAt")) {
        return json!({
            "status": "cancelled", "statusLabel": "Cancelled",
            "timelineStage": Value::Null, "terminal": true, "source": "shopify",
        });
    }
    let fulfillment = normalize_status_slug(order.get("displayFulfillmentStatus"));
    let financial = normalize_status_slug(order.get("displayFinancialStatus"));
    match fulfillment.as_str() {
        "fulfilled" => json!({
            "status": "shipping", "statusLabel": "On its way",
            "timelineStage": 2, "terminal": false, "source": "shopify",
        }),
        "partially_fulfilled" | "in_progress" | "on_hold" | "scheduled" => json!({
            "status": "preparing", "statusLabel": "Preparing",
            "timelineStage": 1, "terminal": false, "source": "shopify",
        }),
        "restocked" => json!({
            "status": "returned", "statusLabel": "Returned",
            "timelineStage": Value::Null, "terminal": true, "source": "shopify",
        }),
        _ if financial == "refunded" || financial == "voided" => json!({
            "status": financial,
            "statusLabel": status_label(&financial).unwrap_or(&financial),
            "timelineStage": Value::Null, "terminal": true, "source": "shopify",
        }),
        _ => json!({
            "status": "pending", "statusLabel": "Order placed",
            "timelineStage": 0, "terminal": false, "source": "shopify",
        }),
    }
}

/// Every phone Shopify may hold for the buyer, BD-normalised, deduped.
pub fn order_phones(order: &Value) -> Vec<String> {
    let raw = [
        order.get("phone").cloned(),
        order.get("customer").and_then(|c| c.get("phone").cloned()),
        order
            .get("shippingAddress")
            .and_then(|a| a.get("phone").cloned()),
        order
            .get("billingAddress")
            .and_then(|a| a.get("phone").cloned()),
    ];
    let mut out: Vec<String> = Vec::new();
    for p in raw.into_iter().flatten() {
        if let Some(n) = normalize_bd_phone(&p) {
            if !out.contains(&n) {
                out.push(n);
            }
        }
    }
    out
}

pub fn order_phone_matches(order: &Value, normalized_phone: Option<&str>) -> bool {
    match normalized_phone {
        Some(phone) if !phone.is_empty() => order_phones(order).iter().any(|p| p == phone),
        _ => false,
    }
}

pub const ORDER_FIELDS: &str = "\n  id name createdAt updatedAt cancelledAt tags\n  displayFulfillmentStatus displayFinancialStatus\n  phone customer { phone }\n  shippingAddress { phone } billingAddress { phone }\n  currentTotalPriceSet { shopMoney { amount currencyCode } }\n  lineItems(first: 100) { nodes { quantity } }\n  fulfillments(first: 5) { trackingInfo { company number url } }\n  ecomateOrderNumber: metafield(namespace: \"ecomate\", key: \"order_number\") { value }\n  ecomateStatusMetafield: metafield(namespace: \"ecomate\", key: \"status\") { value }\n";

/// `searchOrders` request for one candidate query string.
pub fn search_orders_query(query: &str) -> (String, Value) {
    (
        format!(
            "query($q: String!) {{ orders(first: 5, query: $q, sortKey: CREATED_AT, reverse: true) {{ nodes {{ {ORDER_FIELDS} }} }} }}"
        ),
        json!({ "q": query }),
    )
}

/// `searchOrders` response -> order nodes.
pub fn parse_search_orders(data: &Value) -> Vec<Value> {
    data.get("orders")
        .and_then(|o| o.get("nodes"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// Public payload allowlist — no name, address, email or phone, ever.
pub fn public_tracking_payload(order: &Value) -> Value {
    let tags = parse_ecomate_tags(order.get("tags").unwrap_or(&Value::Null));
    let ecomate_order_number = order
        .get("ecomateOrderNumber")
        .and_then(|m| m.get("value"))
        .filter(|v| !v.is_null())
        .or_else(|| {
            order
                .get("metafields")
                .and_then(|m| m.get("orderNumber"))
                .filter(|v| !v.is_null())
        })
        .or_else(|| tags.get("orderNumber").filter(|v| !v.is_null()))
        .filter(|v| truthy(Some(v)))
        .cloned()
        .unwrap_or(Value::Null);
    let mapped = map_order_status(order);
    let money = order
        .get("currentTotalPriceSet")
        .and_then(|t| t.get("shopMoney"))
        .filter(|m| !m.is_null());
    let tracking = order
        .get("fulfillments")
        .and_then(Value::as_array)
        .map(|fulfillments| {
            fulfillments
                .iter()
                .flat_map(|f| {
                    f.get("trackingInfo")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                })
                .find(|t| !t.is_null() && (truthy(t.get("url")) || truthy(t.get("number"))))
        })
        .unwrap_or(None);
    let item_count: f64 = order
        .get("lineItems")
        .and_then(|l| l.get("nodes"))
        .and_then(Value::as_array)
        .map(|nodes| {
            nodes
                .iter()
                .map(|li| {
                    let q = js_number(li.get("quantity"));
                    if q.is_nan() || q == 0.0 { 0.0 } else { q }
                })
                .sum()
        })
        .unwrap_or(0.0);
    json!({
        "found": true,
        "shopifyOrderNumber": get(order, "name").cloned().unwrap_or(Value::Null),
        "ecomateOrderNumber": ecomate_order_number,
        "status": mapped.get("status").cloned().unwrap_or(Value::Null),
        "statusLabel": mapped.get("statusLabel").cloned().unwrap_or(Value::Null),
        "statusSource": mapped.get("source").cloned().unwrap_or(Value::Null),
        "timelineStage": mapped.get("timelineStage").cloned().unwrap_or(Value::Null),
        "terminal": mapped.get("terminal").cloned().unwrap_or(Value::Null),
        "placedAt": get(order, "createdAt").cloned().unwrap_or(Value::Null),
        "updatedAt": get(order, "updatedAt").cloned().unwrap_or(Value::Null),
        "itemCount": js_num(item_count),
        "total": match money {
            Some(m) => json!({
                "amount": js_num(js_number(m.get("amount"))),
                "currency": get(m, "currencyCode").cloned().unwrap_or_else(|| json!("BDT")),
            }),
            None => Value::Null,
        },
        "tracking": match tracking {
            Some(t) => json!({
                "company": get(&t, "company").cloned().unwrap_or(Value::Null),
                "number": get(&t, "number").cloned().unwrap_or(Value::Null),
                "url": get(&t, "url").cloned().unwrap_or(Value::Null),
            }),
            None => Value::Null,
        },
    })
}

/// Generic not-found: missing order, phone mismatch and invalid input
/// are indistinguishable — existence is never revealed.
pub fn tracking_not_found() -> Value {
    json!({ "status": 404, "body": { "found": false, "error": "not_found" } })
}

/// `lookupOrderTracking` decision, pure part. Returns either
/// `{"kind":"respond", ...tracking_not_found()}` for invalid input
/// (no Admin query must run), or
/// `{"kind":"search","normalizedPhone":"...","queries":[...]}`.
/// The server runs `search_orders_query` per candidate in order and
/// feeds each batch to `tracking_lookup_batch`; first match wins,
/// otherwise `tracking_not_found()`.
pub fn tracking_lookup_plan(order_number: &Value, phone: &Value) -> Value {
    let normalized_phone = normalize_bd_phone(phone);
    let queries = candidate_search_queries(order_number);
    match normalized_phone {
        Some(phone) if !queries.is_empty() => json!({
            "kind": "search",
            "normalizedPhone": phone,
            "queries": queries,
        }),
        _ => {
            let mut out = tracking_not_found();
            out["kind"] = json!("respond");
            out
        }
    }
}

/// Check one batch of candidate orders (deduped by id against
/// `seen_ids`, updated in place) for a phone match. Returns the
/// `{status:200, body}` payload on match, else `None`.
pub fn tracking_lookup_batch(
    orders: &[Value],
    normalized_phone: &str,
    seen_ids: &mut HashSet<String>,
) -> Option<Value> {
    for order in orders {
        if order.is_null() {
            continue;
        }
        let id = js_string(order.get("id"));
        if seen_ids.contains(&id) {
            continue;
        }
        seen_ids.insert(id);
        if order_phone_matches(order, Some(normalized_phone)) {
            return Some(json!({
                "status": 200,
                "body": public_tracking_payload(order),
            }));
        }
    }
    None
}

// ---------------------------------------------------------------------------
// home.mjs — embedded app home HTML. App Bridge script is in the markup;
// the server sets CSP / frame-ancestors headers. The shell contains no
// merchant data or secrets — data loads via authenticated /api/admin/*.
// ---------------------------------------------------------------------------

fn html_escape(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    for c in v.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

const EMBEDDED_HOME_TEMPLATE: &str = r##"<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="shopify-api-key" content="@@API_KEY@@">
<title>EcoMate</title>
<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>
<style>
  :root{color-scheme:light dark}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;padding:20px;max-width:760px}
  h1{font-size:20px;margin:0 0 4px} h2{font-size:15px;margin:0 0 8px}
  .sub{opacity:.75;font-size:13px;margin:0 0 16px}
  section{border:1px solid rgba(128,128,128,.35);border-radius:4px;padding:14px;margin:0 0 12px}
  label{display:block;font-size:13px;margin:8px 0 4px}
  input[type=text],input[type=password],input[type=url]{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid rgba(128,128,128,.5);border-radius:4px;background:transparent;color:inherit}
  .row{display:flex;gap:14px;flex-wrap:wrap;align-items:center}
  .check{display:flex;gap:8px;align-items:flex-start;font-size:13px;margin:8px 0}
  .check input{margin-top:2px}
  button{padding:7px 14px;border:0;border-radius:4px;background:#1446cb;color:#fff;cursor:pointer;font-size:13px}
  button.secondary{background:transparent;color:inherit;border:1px solid rgba(128,128,128,.5)}
  .warn{border-left:3px solid #d97706;padding:8px 10px;font-size:13px;margin:10px 0}
  .ok{color:#15803d}.bad{color:#dc2626}.muted{opacity:.75;font-size:13px}
  #msg{font-size:13px;margin:10px 0;min-height:18px}
  ul{margin:6px 0;padding-left:18px;font-size:13px}
</style></head><body>
<h1>EcoMate</h1>
<p class="sub">@@SHOP_PREFIX@@Connection, sync and main toggles. Detailed settings (thank-you block, upsells, guard rules, tracking) are managed in EcoMate tenant admin.</p>
<div id="msg" role="status"></div>

<section><h2>Connection &amp; sync</h2>
  <div id="status" class="muted">Loading…</div>
  <ul id="warnings"></ul>
  <div class="row"><button id="sync" class="secondary" type="button">Sync config from EcoMate</button></div>
</section>

<section><h2>Link EcoMate store</h2>
  <p class="muted">Connect the store in EcoMate first (Sales Channels → Shopify), then enter its store ID and bridge secret here. The secret is stored encrypted on the app server and never shown again.</p>
  <label>EcoMate API base URL<input id="link-base" type="url" placeholder="https://your-tenant.example/api"></label>
  <label>Store ID<input id="link-store" type="text" autocomplete="off"></label>
  <label>Bridge secret<input id="link-secret" type="password" autocomplete="new-password"></label>
  <div class="row" style="margin-top:10px"><button id="link" type="button">Link store</button></div>
</section>

<section><h2>Checkout</h2>
  <label>Cash on delivery mode</label>
  <div class="row" id="cod-mode">
    <label class="check"><input type="radio" name="codMode" value="popup"> COD popup form</label>
    <label class="check"><input type="radio" name="codMode" value="native"> Shopify native checkout</label>
    <label class="check"><input type="radio" name="codMode" value="both"> Both</label>
  </div>
  <label>If EcoMate is unreachable during checkout</label>
  <div class="row" id="fail-mode">
    <label class="check"><input type="radio" name="failMode" value="open"> Fail open — allow the order (recommended)</label>
    <label class="check"><input type="radio" name="failMode" value="closed"> Fail closed — block checkout</label>
  </div>
  <div class="warn">Native checkout setup (Shopify admin → Settings → Checkout): set customer
  contact method to <strong>Phone number or email</strong> so email is optional, and set
  <strong>shipping address phone number = Required</strong>. Shopify's native phone field
  accepts many formats (017…, 88017…, +88017…, 0088017…, 17…) and auto-formats them;
  strict Bangladeshi operator/digit validation is enforced by EcoMate's validation
  Function and COD form, and EcoMate stores the number as +8801….</div>
  <h2 style="margin-top:14px">Guards</h2>
  <div id="guards"></div>
  <div class="row" style="margin-top:10px"><button id="save-checkout" type="button">Save checkout settings</button></div>
</section>

<section><h2>Tracking</h2>
  <div class="warn">Before enabling tracking, turn Shopify built-in data sharing <strong>OFF</strong>:
  Facebook &amp; Instagram channel, Google &amp; YouTube channel, TikTok channel, and
  Settings → Customer events (remove/disable their pixels). Leaving it on duplicates events
  and fires an instant Purchase outside EcoMate control. Shopify does not expose this toggle
  via API, so EcoMate cannot check it for you.</div>
  <label class="check"><input type="checkbox" id="tracking-confirm">
    <span>I confirm Shopify built-in data sharing is OFF for this store.</span></label>
  <label class="check"><input type="checkbox" id="tracking-enabled">
    <span>Enable EcoMate tracking (pre-purchase events; Purchase is sent by EcoMate only).</span></label>
  <p class="muted">This confirmation gates tracking only — install, COD, guards and orders work without it.</p>
  <div class="row"><button id="save-tracking" type="button">Save tracking settings</button></div>
</section>

<script>
var SHOP = @@SHOP_JSON@@;
var GUARDS = [
  ['phoneValidation','Bangladeshi phone validation'],
  ['blocklist','Phone/IP block check'],
  ['orderRestriction','Repeat-order restriction'],
  ['codCeiling','COD ceiling (hide COD above limit)'],
  ['incompleteCapture','Incomplete checkout capture']
];
function msg(t, ok){ var el=document.getElementById('msg'); el.textContent=t||''; el.className=ok?'ok':'bad'; }
async function api(path, opts){
  opts = opts || {}; opts.headers = Object.assign({'content-type':'application/json'}, opts.headers||{});
  try { if (window.shopify && shopify.idToken) opts.headers.authorization = 'Bearer ' + await shopify.idToken(); } catch(e){}
  var res = await fetch(path, opts);
  var data = await res.json().catch(function(){ return {}; });
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function radio(name, value){ document.querySelectorAll('input[name="'+name+'"]').forEach(function(r){ r.checked = r.value===value; }); }
function radioVal(name){ var r=document.querySelector('input[name="'+name+'"]:checked'); return r?r.value:null; }
async function load(){
  try {
    var s = await api('/api/admin/status' + (SHOP ? '?shop='+encodeURIComponent(SHOP) : ''));
    var el = document.getElementById('status');
    el.textContent = s.linked
      ? 'Linked to EcoMate store ' + (s.storeId||'') + ' · tracking ' + (s.settings.trackingEnabled?'on':'off')
        + ' · server events: ' + (s.serverMode||'n/a') + (s.lastSyncAt ? ' · last sync ' + s.lastSyncAt : ' · not synced yet')
      : 'Installed, not linked yet — link your EcoMate store below. The app stays inert until linked.';
    document.getElementById('warnings').innerHTML = (s.warnings||[]).map(function(w){
      return '<li>' + String(w.message||w.code||'').replace(/</g,'&lt;') + '</li>';
    }).join('');
    if (s.settings) {
      radio('codMode', s.settings.codMode); radio('failMode', s.settings.failMode);
      document.getElementById('guards').innerHTML = GUARDS.map(function(g){
        return '<label class="check"><input type="checkbox" data-guard="'+g[0]+'"'+(s.settings.guards[g[0]]?' checked':'')+'><span>'+g[1]+'</span></label>';
      }).join('');
      document.getElementById('tracking-confirm').checked = !!s.settings.tracking.builtInDataSharingOffConfirmed;
      document.getElementById('tracking-enabled').checked = !!s.settings.tracking.enabled;
    }
    msg('');
  } catch(e) {
    document.getElementById('status').textContent = 'Could not load status. Open this app from inside Shopify admin so it can authenticate.';
    msg(e.message);
  }
}
document.getElementById('sync').onclick = async function(){
  try { var r = await api('/api/admin/sync', {method:'POST', body: JSON.stringify({shop:SHOP||undefined})});
    msg('Synced. Web pixel: ' + (r.webPixelId||'ok'), true); load();
  } catch(e){ msg(e.message); }
};
document.getElementById('link').onclick = async function(){
  try { await api('/api/admin/link', {method:'POST', body: JSON.stringify({
      shop: SHOP||undefined,
      baseUrl: document.getElementById('link-base').value.trim(),
      storeId: document.getElementById('link-store').value.trim(),
      secret: document.getElementById('link-secret').value
    })});
    document.getElementById('link-secret').value='';
    msg('EcoMate store linked. Sync config to activate pixel + guards + thank-you block.', true); load();
  } catch(e){ msg(e.message); }
};
document.getElementById('save-checkout').onclick = async function(){
  var guards = {};
  document.querySelectorAll('[data-guard]').forEach(function(c){ guards[c.dataset.guard]=c.checked; });
  try { await api('/api/admin/settings', {method:'POST', body: JSON.stringify({
      shop: SHOP||undefined, codMode: radioVal('codMode'), failMode: radioVal('failMode'), guards: guards })});
    msg('Checkout settings saved.', true);
  } catch(e){ msg(e.message); }
};
document.getElementById('save-tracking').onclick = async function(){
  try { await api('/api/admin/settings', {method:'POST', body: JSON.stringify({
      shop: SHOP||undefined,
      tracking: {
        builtInDataSharingOffConfirmed: document.getElementById('tracking-confirm').checked,
        enabled: document.getElementById('tracking-enabled').checked
      } })});
    msg('Tracking settings saved. Sync config to push them to the pixel.', true); load();
  } catch(e){ msg(e.message); }
};
load();
</script></body></html>"##;

/// `renderEmbeddedHome({apiKey, shop})` — exact markup/JS behaviour.
pub fn render_embedded_home(api_key: &str, shop: &str) -> String {
    let shop_prefix = if shop.is_empty() {
        String::new()
    } else {
        format!("Shop: {} \u{b7} ", html_escape(shop))
    };
    let shop_json = serde_json::to_string(shop).unwrap_or_else(|_| "\"\"".to_string());
    let replacements: [(&str, String); 3] = [
        ("@@API_KEY@@", html_escape(api_key)),
        ("@@SHOP_PREFIX@@", shop_prefix),
        ("@@SHOP_JSON@@", shop_json),
    ];
    // Single pass over the template so placeholder-looking text inside
    // api_key/shop is never substituted (JS interpolation semantics).
    let mut out = String::with_capacity(EMBEDDED_HOME_TEMPLATE.len());
    let mut rest = EMBEDDED_HOME_TEMPLATE;
    loop {
        let next = replacements
            .iter()
            .filter_map(|(placeholder, value)| {
                rest.find(placeholder).map(|idx| (idx, *placeholder, value))
            })
            .min_by_key(|(idx, _, _)| *idx);
        match next {
            Some((idx, placeholder, value)) => {
                out.push_str(&rest[..idx]);
                out.push_str(value);
                rest = &rest[idx + placeholder.len()..];
            }
            None => {
                out.push_str(rest);
                break;
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Tests — mirror tests/cod.test.mjs + tests/tracking.test.mjs.
// Node count: cod 16 + tracking 8 = 24. Two of those cover other slices
// (config normalisation; the /proxy/track server route) and are replaced
// here by embedded-home and fingerprint/tag tests, keeping 24.
// ---------------------------------------------------------------------------
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    const SHOP: &str = "test.myshopify.com";

    fn base_body() -> Value {
        json!({
            "name": "Abdul Karim", "phone": "01712345678",
            "address": "House 1, Road 2, Mirpur",
            "district": "Dhaka", "thana": "Mirpur",
            "items": [{ "variantId": "111", "quantity": 2 }],
            "idempotencyKey": "test-key-12345678",
            "attribution": { "fbp": "fb.1.1.1", "ctx_id": "ctx_9" },
        })
    }

    fn with(base: Value, over: Value) -> Value {
        let mut out = base;
        if let (Some(dst), Some(src)) = (out.as_object_mut(), over.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        out
    }

    fn cod_cfg(over: Value) -> Value {
        // normalizeCodConfig({mode:'both', ...over}) equivalent for the
        // fields this slice reads.
        let mut cfg = json!({
            "mode": "both", "districtField": "optional",
            "thanaField": "optional", "failClosed": false,
        });
        if let (Some(dst), Some(src)) = (cfg.as_object_mut(), over.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        cfg
    }

    fn app_cfg(cod_over: Value, guard_over: Value) -> Value {
        let mut guards = json!({
            "codCeiling": { "enabled": false, "maxAmount": 0 },
            "incompleteCapture": { "enabled": true },
        });
        if let (Some(dst), Some(src)) = (guards.as_object_mut(), guard_over.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        json!({
            "currency": "BDT", "cod": cod_cfg(cod_over),
            "guards": guards, "blockingMessages": {},
        })
    }

    fn variants() -> Value {
        json!({
            "gid://shopify/ProductVariant/111": {
                "id": "gid://shopify/ProductVariant/111", "title": "Default",
                "sku": "SKU-1", "price": "500.00", "availableForSale": true,
                "product": { "id": "gid://shopify/Product/1", "title": "Panjabi", "status": "ACTIVE" },
            }
        })
    }

    /// adminStub equivalent: dispatch on query shape, record call kinds.
    fn admin_stub(
        query: &str,
        variables: &Value,
        drafts_by_tag: &Value,
        calls: &mut Vec<&'static str>,
    ) -> Value {
        if query.contains("nodes(ids") {
            calls.push("price");
            let nodes: Vec<Value> = variables["ids"]
                .as_array()
                .unwrap()
                .iter()
                .map(|id| {
                    variants()
                        .get(id.as_str().unwrap())
                        .cloned()
                        .unwrap_or(Value::Null)
                })
                .collect();
            return json!({ "nodes": nodes });
        }
        if query.contains("draftOrders(") {
            calls.push("lookup");
            return json!({ "draftOrders": { "nodes": drafts_by_tag } });
        }
        if query.contains("draftOrderCreate") {
            calls.push("create");
            return json!({ "draftOrderCreate": {
                "draftOrder": { "id": "gid://shopify/DraftOrder/7", "name": "#D7",
                    "totalPriceSet": { "shopMoney": { "amount": "1000.00", "currencyCode": "BDT" } } },
                "userErrors": [],
            }});
        }
        if query.contains("draftOrderComplete") {
            calls.push("complete");
            assert!(query.contains("paymentPending: true"));
            return json!({ "draftOrderComplete": {
                "draftOrder": {
                    "id": variables["id"], "name": "#D7",
                    "order": { "id": "gid://shopify/Order/99", "name": "#1001",
                        "totalPriceSet": { "shopMoney": { "amount": "1000.00", "currencyCode": "BDT" } } },
                },
                "userErrors": [],
            }});
        }
        panic!("unexpected query {query}");
    }

    /// createCodOrder orchestration as the server will run it.
    fn run_create_cod_order(
        value: &Value,
        drafts_by_tag: &Value,
        calls: &mut Vec<&'static str>,
    ) -> Result<Value, Value> {
        let (q, vars) = draft_by_tag_query(SHOP, value["idempotencyKey"].as_str().unwrap());
        let found = admin_stub(q, &vars, drafts_by_tag, calls);
        let decision = draft_by_tag_decision(&found);
        match decision["action"].as_str().unwrap() {
            "replay" => Ok(decision["result"].clone()),
            "complete" => {
                let draft_id = decision["draftId"].as_str().unwrap().to_string();
                let (q, vars) = draft_complete_query(&draft_id);
                let out = admin_stub(q, &vars, drafts_by_tag, calls);
                let mut result = parse_draft_complete(&out, &draft_id)?;
                result["replayed"] = json!(true);
                Ok(result)
            }
            _ => {
                let (q, vars) = draft_create_query(SHOP, value, Some("BDT"));
                let created = admin_stub(q, &vars, drafts_by_tag, calls);
                let draft_id = parse_draft_create(&created)?;
                let (q, vars) = draft_complete_query(&draft_id);
                let out = admin_stub(q, &vars, drafts_by_tag, calls);
                parse_draft_complete(&out, &draft_id)
            }
        }
    }

    #[test]
    fn phone_bangla_digits_normalise_like_ascii() {
        assert_eq!(
            normalize_bd_phone(&json!("০১৭১২৩৪৫৬৭৮")).as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_bd_phone(&json!("+৮৮০ ১৭১২-৩৪৫৬৭৮")).as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(normalize_bd_phone(&json!("০১২১২৩৪৫৬৭৮")), None);
    }

    #[test]
    fn districts_64_districts_557_thanas() {
        assert_eq!(DISTRICT_THANAS.len(), 64);
        let total: usize = districts_payload()
            .as_object()
            .unwrap()
            .values()
            .map(|v| v.as_array().unwrap().len())
            .sum();
        assert_eq!(total, 557);
        assert_eq!(
            canonical_thana(&json!("dhaka"), &json!(" mirpur ")),
            Some("Mirpur")
        );
        assert_eq!(canonical_thana(&json!("Gazipur"), &json!("Mirpur")), None);
    }

    #[test]
    fn fingerprint_and_tag_are_stable_and_scoped() {
        let value = validate_cod_submission(&base_body(), &cod_cfg(json!({})))["value"].clone();
        let fp = submission_fingerprint(SHOP, &value);
        assert_eq!(fp.len(), 64);
        // Exact value produced by Node submissionFingerprint for this body.
        assert_eq!(
            fp,
            "5754c9b2730e630156cc325037f25006043a30612b66bccd86dc41120d5d3fa2"
        );
        assert_eq!(fp, submission_fingerprint(SHOP, &value));
        assert_ne!(fp, submission_fingerprint("other.myshopify.com", &value));
        let tag = idempotency_tag(SHOP, "test-key-12345678");
        assert!(tag.starts_with("ecomate-cod-"));
        // Exact value produced by Node idempotencyTag.
        assert_eq!(tag, "ecomate-cod-b34071e63b9f1d0639402743a3713192");
        assert_eq!(tag.len(), "ecomate-cod-".len() + 32);
        assert_ne!(tag, idempotency_tag(SHOP, "test-key-87654321"));
    }

    #[test]
    fn validate_happy_path_canonicalises_and_merges_items() {
        let body = with(
            base_body(),
            json!({
                "phone": "০১৭১২৩৪৫৬৭৮", "district": " dhaka ", "thana": "mirpur",
                "items": [
                    { "variantId": 111, "quantity": 1 },
                    { "variantId": "gid://shopify/ProductVariant/111", "quantity": 2, "price": 1 },
                ],
                "total": 1,
            }),
        );
        let out = validate_cod_submission(
            &body,
            &cod_cfg(json!({ "districtField": "required", "thanaField": "required" })),
        );
        assert_eq!(out["ok"], json!(true));
        assert_eq!(out["value"]["phone"], json!("+8801712345678"));
        assert_eq!(out["value"]["district"], json!("Dhaka"));
        assert_eq!(out["value"]["thana"], json!("Mirpur"));
        assert_eq!(
            out["value"]["items"],
            json!([{ "variantId": "gid://shopify/ProductVariant/111", "quantity": 3 }])
        );
        assert!(out["value"].get("total").is_none());
    }

    #[test]
    fn validate_thana_must_belong_to_district() {
        let bad = validate_cod_submission(
            &with(
                base_body(),
                json!({ "district": "Gazipur", "thana": "Mirpur" }),
            ),
            &cod_cfg(json!({})),
        );
        assert_eq!(bad["ok"], json!(false));
        assert_eq!(bad["errors"]["thana"], json!("thana_not_in_district"));
        let unknown = validate_cod_submission(
            &with(base_body(), json!({ "district": "Nowhere" })),
            &cod_cfg(json!({})),
        );
        assert_eq!(unknown["errors"]["district"], json!("district_unknown"));
    }

    #[test]
    fn validate_optional_disabled_required_district_thana() {
        let none = validate_cod_submission(
            &with(base_body(), json!({ "district": "", "thana": "" })),
            &cod_cfg(json!({})),
        );
        assert_eq!(none["ok"], json!(true));
        let disabled = validate_cod_submission(
            &with(
                base_body(),
                json!({ "district": "Gazipur", "thana": "Mirpur" }),
            ),
            &cod_cfg(json!({ "districtField": "disabled", "thanaField": "disabled" })),
        );
        assert_eq!(disabled["ok"], json!(true));
        assert_eq!(disabled["value"]["district"], Value::Null);
        assert_eq!(disabled["value"]["thana"], Value::Null);
        let required = validate_cod_submission(
            &with(base_body(), json!({ "district": "", "thana": "" })),
            &cod_cfg(json!({ "districtField": "required", "thanaField": "required" })),
        );
        assert_eq!(required["errors"]["district"], json!("district_required"));
        assert_eq!(required["errors"]["thana"], json!("thana_required"));
        let lone = validate_cod_submission(
            &with(base_body(), json!({ "district": "", "thana": "Mirpur" })),
            &cod_cfg(json!({ "districtField": "disabled", "thanaField": "required" })),
        );
        assert_eq!(lone["ok"], json!(true));
        assert_eq!(lone["value"]["thana"], json!("Mirpur"));
    }

    #[test]
    fn validate_bad_phone_name_address_items_key() {
        let out = validate_cod_submission(
            &with(
                base_body(),
                json!({
                    "name": "A", "phone": "0123", "address": "x",
                    "items": [], "idempotencyKey": "",
                }),
            ),
            &cod_cfg(json!({})),
        );
        assert_eq!(out["ok"], json!(false));
        let mut keys: Vec<&str> = out["errors"]
            .as_object()
            .unwrap()
            .keys()
            .map(|k| k.as_str())
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            ["address", "idempotencyKey", "items", "name", "phone"]
        );
        assert_eq!(variant_gid(Some(&json!("abc"))), None);
        assert_eq!(
            variant_gid(Some(&json!("42"))).as_deref(),
            Some("gid://shopify/ProductVariant/42")
        );
    }

    #[test]
    fn price_items_server_price_wins_unknown_unavailable_rejected() {
        let items = json!([{ "variantId": "gid://shopify/ProductVariant/111", "quantity": 2 }]);
        let (q, vars) = price_items_query(&items);
        let mut calls = Vec::new();
        let data = admin_stub(q, &vars, &json!([]), &mut calls);
        let priced = parse_price_items(&data, &items).unwrap();
        assert_eq!(priced["subtotal"], json!(1000));
        assert_eq!(priced["lines"][0]["sku"], json!("SKU-1"));

        let missing = json!([{ "variantId": "gid://shopify/ProductVariant/404", "quantity": 1 }]);
        let (q, vars) = price_items_query(&missing);
        let data = admin_stub(q, &vars, &json!([]), &mut calls);
        let err = parse_price_items(&data, &missing).unwrap_err();
        assert_eq!(err["code"], json!("variant_not_found"));

        let sold_out = json!({ "nodes": [{
            "id": "gid://shopify/ProductVariant/111", "title": "Default",
            "sku": "SKU-1", "price": "500.00", "availableForSale": false,
            "product": { "id": "gid://shopify/Product/1", "title": "Panjabi", "status": "ACTIVE" },
        }]});
        let err = parse_price_items(&sold_out, &items).unwrap_err();
        assert_eq!(err["code"], json!("variant_unavailable"));
    }

    #[test]
    fn draft_input_attribution_address_idempotency_tag() {
        let value = validate_cod_submission(&base_body(), &cod_cfg(json!({})))["value"].clone();
        let input = build_draft_order_input(SHOP, &value, Some("BDT"));
        let attrs: std::collections::HashMap<String, String> = input["customAttributes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| {
                (
                    a["key"].as_str().unwrap().to_string(),
                    a["value"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        assert_eq!(attrs["_ecomate_fbp"], "fb.1.1.1");
        assert_eq!(attrs["_ecomate_ctx_id"], "ctx_9");
        assert_eq!(attrs["_ecomate_source"], "cod_popup");
        assert_eq!(attrs["_ecomate_district"], "Dhaka");
        assert_eq!(attrs["_ecomate_thana"], "Mirpur");
        assert_eq!(input["shippingAddress"]["city"], json!("Mirpur"));
        assert_eq!(input["shippingAddress"]["province"], json!("Dhaka"));
        assert_eq!(input["shippingAddress"]["country"], json!("BD"));
        assert!(
            input["tags"]
                .as_array()
                .unwrap()
                .contains(&json!(idempotency_tag(SHOP, "test-key-12345678")))
        );
        assert_eq!(
            input["lineItems"],
            json!([{ "variantId": "gid://shopify/ProductVariant/111", "quantity": 2 }])
        );
    }

    #[test]
    fn create_cod_order_create_complete_and_tag_replay() {
        let value = validate_cod_submission(&base_body(), &cod_cfg(json!({})))["value"].clone();
        let mut calls = Vec::new();
        let out = run_create_cod_order(&value, &json!([]), &mut calls).unwrap();
        assert_eq!(out["orderName"], json!("#1001"));
        assert_eq!(out["paymentStatus"], json!("pending"));
        assert_eq!(calls, ["lookup", "create", "complete"]);

        let drafts = json!([{
            "id": "gid://shopify/DraftOrder/7", "name": "#D7",
            "order": { "id": "gid://shopify/Order/99", "name": "#1001",
                "totalPriceSet": { "shopMoney": { "amount": "1000.00", "currencyCode": "BDT" } } },
        }]);
        let mut calls = Vec::new();
        let again = run_create_cod_order(&value, &drafts, &mut calls).unwrap();
        assert_eq!(again["replayed"], json!(true));
        assert_eq!(again["orderId"], json!("gid://shopify/Order/99"));
        assert_eq!(calls.len(), 1); // no second draft created
    }

    #[test]
    fn guard_blocked_restriction_ceiling_fail_open_vs_closed() {
        let cfg = app_cfg(json!({}), json!({}));
        let blocked = evaluate_cod_guard(
            &cfg,
            "+8801712345678",
            100.0,
            Some(&json!({ "blocked": true, "reasons": ["phone_blocked"] })),
            Some(&json!({ "allowed": true, "enabled": false })),
            false,
            false,
            None,
            0,
        );
        assert_eq!(blocked["allowed"], json!(false));

        let open = evaluate_cod_guard(
            &cfg,
            "+8801712345678",
            100.0,
            None,
            None,
            true,
            false,
            None,
            0,
        );
        assert_eq!(open["allowed"], json!(true));
        let closed = evaluate_cod_guard(
            &cfg,
            "+8801712345678",
            100.0,
            None,
            None,
            true,
            true,
            None,
            0,
        );
        assert_eq!(closed["allowed"], json!(false));

        let ceiling_cfg = app_cfg(
            json!({}),
            json!({ "codCeiling": { "enabled": true, "maxAmount": 500 } }),
        );
        let ceiling = evaluate_cod_guard(
            &ceiling_cfg,
            "+8801712345678",
            1000.0,
            Some(&json!({ "blocked": false, "reasons": [] })),
            Some(&json!({ "allowed": true, "enabled": false })),
            false,
            false,
            None,
            0,
        );
        assert_eq!(ceiling["reason"], json!("cod_ceiling"));
    }

    #[test]
    fn lead_valid_phone_captures_invalid_nothing_native_off() {
        let cfg = app_cfg(json!({}), json!({}));
        let ok = capture_cod_lead_spec(&cfg, &base_body());
        assert_eq!(ok["kind"], json!("capture"));
        assert_eq!(ok["status"], json!(200));
        assert_eq!(ok["bridgePayload"]["action"], json!("capture"));
        assert_eq!(ok["bridgePayload"]["phone"], json!("+8801712345678"));
        assert_eq!(ok["bridgePayload"]["fingerprint"], json!("ctx_9"));

        let bad = capture_cod_lead_spec(&cfg, &with(base_body(), json!({ "phone": "123" })));
        assert_eq!(bad["kind"], json!("respond"));
        assert_eq!(bad["status"], json!(422));

        let native = capture_cod_lead_spec(
            &app_cfg(json!({ "mode": "native" }), json!({})),
            &base_body(),
        );
        assert_eq!(native["status"], json!(403));
    }

    #[test]
    fn place_cod_order_end_to_end_lead_then_close_client_total_ignored() {
        let cfg = app_cfg(json!({}), json!({}));
        let body = with(
            base_body(),
            json!({
                "total": 1,
                "items": [{ "variantId": "111", "quantity": 2, "price": 0.5 }],
            }),
        );
        let pre = place_cod_order_precheck(SHOP, &cfg, &body, false);
        assert_eq!(pre["kind"], json!("proceed"));
        let value = pre["value"].clone();

        let mut calls = Vec::new();
        let (q, vars) = price_items_query(&value["items"]);
        let data = admin_stub(q, &vars, &json!([]), &mut calls);
        let priced = parse_price_items(&data, &value["items"]).unwrap();
        assert_eq!(priced["subtotal"], json!(1000)); // Admin price, not client 0.5

        let mut lead_actions: Vec<String> = Vec::new();
        let capture = place_cod_lead_capture_payload(&cfg, &value, &priced["lines"]).unwrap();
        lead_actions.push(capture["action"].as_str().unwrap().to_string());

        let decision = evaluate_cod_guard(
            &cfg,
            value["phone"].as_str().unwrap(),
            priced["subtotal"].as_f64().unwrap(),
            Some(&json!({ "blocked": false, "reasons": [] })),
            Some(&json!({ "allowed": true, "enabled": false })),
            false,
            false,
            None,
            0,
        );
        assert_eq!(decision["allowed"], json!(true));

        let order = run_create_cod_order(&value, &json!([]), &mut calls).unwrap();
        let complete = place_cod_lead_complete_payload(&value, &order);
        lead_actions.push(complete["action"].as_str().unwrap().to_string());
        assert_eq!(lead_actions, ["capture", "complete"]);
        assert_eq!(complete["externalOrderId"], json!("99"));

        let out = place_cod_success_body(&order, &priced, &cfg, decision["reason"].as_str(), false);
        assert_eq!(out["status"], json!(201));
        assert_eq!(out["body"]["orderName"], json!("#1001"));
        assert_eq!(out["body"]["subtotal"], json!(1000));
    }

    #[test]
    fn place_cod_order_native_validation_guard_block_idempotent_replay() {
        let native = place_cod_order_precheck(
            SHOP,
            &app_cfg(json!({ "mode": "native" }), json!({})),
            &base_body(),
            false,
        );
        assert_eq!(native["status"], json!(403));
        assert_eq!(native["body"]["error"], json!("cod_popup_disabled"));

        let invalid = place_cod_order_precheck(
            SHOP,
            &app_cfg(json!({}), json!({})),
            &with(
                base_body(),
                json!({ "district": "Gazipur", "thana": "Mirpur" }),
            ),
            false,
        );
        assert_eq!(invalid["status"], json!(422));
        assert_eq!(
            invalid["body"]["errors"]["thana"],
            json!("thana_not_in_district")
        );

        // Guard block: lead captured before the guard, NOT closed.
        let cfg = app_cfg(json!({}), json!({}));
        let pre = place_cod_order_precheck(SHOP, &cfg, &base_body(), false);
        let value = pre["value"].clone();
        let priced = json!({ "lines": [], "subtotal": 1000 });
        let mut lead_actions = vec![
            place_cod_lead_capture_payload(&cfg, &value, &priced["lines"]).unwrap()["action"]
                .as_str()
                .unwrap()
                .to_string(),
        ];
        let decision = evaluate_cod_guard(
            &cfg,
            "+8801712345678",
            1000.0,
            Some(&json!({ "blocked": true, "reasons": ["phone_blocked"] })),
            Some(&json!({ "allowed": true, "enabled": false })),
            false,
            false,
            None,
            0,
        );
        assert_eq!(decision["allowed"], json!(false));
        let err = place_cod_error_body(&json!({
            "code": "guard_blocked",
            "message": decision["message"],
            "decision": decision,
        }));
        assert_eq!(err["status"], json!(403));
        assert_eq!(err["body"]["error"], json!("guard_blocked"));
        assert_eq!(lead_actions, ["capture"]);
        lead_actions.clear();

        // Idempotent replay + conflict through the store.
        let mut store = IdempotencyStore::default();
        let key = pre["idempotencyKey"].as_str().unwrap().to_string();
        let fp = pre["fingerprint"].as_str().unwrap().to_string();
        let mut runs = 0;
        let first = store
            .run(&key, &fp, || {
                runs += 1;
                Ok(json!({ "orderId": "gid://shopify/Order/99" }))
            })
            .unwrap();
        assert_eq!(first["replayed"], json!(false));
        let second = store
            .run(&key, &fp, || {
                runs += 1;
                Ok(json!({ "orderId": "other" }))
            })
            .unwrap();
        assert_eq!(second["replayed"], json!(true));
        assert_eq!(second["result"]["orderId"], first["result"]["orderId"]);
        assert_eq!(runs, 1);
        let conflict = store.run(&key, "different-fingerprint", || Ok(json!({})));
        let err = place_cod_error_body(&conflict.unwrap_err());
        assert_eq!(err["status"], json!(409));
    }

    #[test]
    fn place_cod_order_guard_outage_fail_open_default_merchant_fail_closed() {
        let cfg = app_cfg(json!({}), json!({}));
        let open = evaluate_cod_guard(
            &cfg,
            "+8801712345678",
            100.0,
            None,
            None,
            true,
            false,
            None,
            0,
        );
        assert_eq!(open["allowed"], json!(true));

        let closed_cfg = app_cfg(json!({ "failClosed": true }), json!({}));
        let pre = place_cod_order_precheck(
            SHOP,
            &closed_cfg,
            &with(
                base_body(),
                json!({ "idempotencyKey": "test-key-87654321" }),
            ),
            false,
        );
        assert_eq!(pre["effectiveFailClosed"], json!(true));
        let closed = evaluate_cod_guard(
            &closed_cfg,
            "+8801712345678",
            100.0,
            None,
            None,
            true,
            pre["effectiveFailClosed"].as_bool().unwrap(),
            None,
            0,
        );
        assert_eq!(closed["allowed"], json!(false));
        let err = place_cod_error_body(&json!({
            "code": "guard_blocked",
            "message": closed["message"],
            "decision": closed,
        }));
        assert_eq!(err["status"], json!(403));
        assert_eq!(err["body"]["reason"], json!("bridge_unavailable"));
    }

    #[test]
    fn rate_limiter_and_idempotency_store_units() {
        let mut limiter = RateLimiter::new(2, 1000);
        assert_eq!(limiter.check_at("k", 0)["allowed"], json!(true));
        assert_eq!(limiter.check_at("k", 0)["allowed"], json!(true));
        assert_eq!(limiter.check_at("k", 0)["allowed"], json!(false));
        assert_eq!(limiter.check_at("k", 1001)["allowed"], json!(true));

        let mut store = IdempotencyStore::default();
        let mut runs = 0;
        let first = store
            .run("k", "f", || {
                runs += 1;
                Ok(json!(runs))
            })
            .unwrap();
        assert_eq!(first["result"], json!(1));
        let replay = store
            .run("k", "f", || {
                runs += 1;
                Ok(json!(runs))
            })
            .unwrap();
        assert_eq!(replay["replayed"], json!(true));
        assert_eq!(runs, 1);
        let conflict = store.run("k", "other", || Ok(json!(0))).unwrap_err();
        assert_eq!(conflict["code"], json!("idempotency_conflict"));
    }

    // ---- tracking -------------------------------------------------------

    fn sign_proxy(params: &[(String, String)], secret: &str) -> String {
        let mut parts: Vec<String> = params.iter().map(|(k, v)| format!("{k}={v}")).collect();
        parts.sort();
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(parts.join("").as_bytes());
        mac.finalize()
            .into_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn proxy_params(now_ms_value: i64) -> Vec<(String, String)> {
        let mut params: Vec<(String, String)> = vec![
            ("shop".to_string(), "demo.myshopify.com".to_string()),
            ("path_prefix".to_string(), "/apps/ecomate".to_string()),
            ("logged_in_customer_id".to_string(), "".to_string()),
            ("timestamp".to_string(), (now_ms_value / 1000).to_string()),
        ];
        let signature = sign_proxy(&params, "proxy-secret");
        params.push(("signature".to_string(), signature));
        params
    }

    #[test]
    fn app_proxy_signature_shopify_documented_example_and_freshness() {
        // Shopify docs worked example (secret "hush").
        let docs: Vec<(String, String)> = [
            ("extra", "1"),
            ("extra", "2"),
            ("shop", "shop-name.myshopify.com"),
            ("logged_in_customer_id", "1"),
            ("path_prefix", "/apps/awesome_reviews"),
            ("timestamp", "1317327555"),
            (
                "signature",
                "4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb",
            ),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        assert!(verify_app_proxy_signature(
            &docs,
            "hush",
            1_317_327_555_000,
            90.0
        ));
        assert!(!verify_app_proxy_signature(
            &docs,
            "wrong",
            1_317_327_555_000,
            90.0
        ));

        let now = now_ms();
        let params = proxy_params(now);
        assert!(!verify_app_proxy_signature(
            &params,
            "proxy-secret",
            now + 10 * 60_000,
            90.0
        ));
        assert!(verify_app_proxy_signature(
            &params,
            "proxy-secret",
            now,
            90.0
        ));
        let tampered: Vec<(String, String)> = params
            .into_iter()
            .map(|(k, v)| {
                if k == "shop" {
                    (k, "evil.myshopify.com".to_string())
                } else {
                    (k, v)
                }
            })
            .collect();
        assert!(!verify_app_proxy_signature(
            &tampered,
            "proxy-secret",
            now,
            90.0
        ));
    }

    #[test]
    fn candidate_queries_cover_shopify_number_and_ecomate_tag() {
        assert_eq!(
            candidate_search_queries(&json!("#1001")),
            [
                "name:'#1001'",
                "tag:'ecomate-order:#1001'",
                "tag:'ecomate-order:1001'"
            ]
        );
        assert_eq!(
            candidate_search_queries(&json!("ORD-260101-0001")),
            [
                "name:'ORD-260101-0001'",
                "tag:'ecomate-order:ORD-260101-0001'"
            ]
        );
        assert!(candidate_search_queries(&json!("  ")).is_empty());
        assert!(candidate_search_queries(&json!("x' OR name:'#1"))[1].contains("\\'"));
    }

    #[test]
    fn ecomate_tags_parse_number_and_status() {
        assert_eq!(
            parse_ecomate_tags(&json!(
                "EcoMate, ecomate-order:ORD-1, ecomate-status:shipping"
            )),
            json!({ "orderNumber": "ORD-1", "status": "shipping" })
        );
        assert_eq!(
            parse_ecomate_tags(&json!(["vip"])),
            json!({ "orderNumber": Value::Null, "status": Value::Null })
        );
    }

    #[test]
    fn status_mapping_ecomate_wins_shopify_fulfilled_is_not_delivered() {
        assert_eq!(
            map_order_status(&json!({ "ecomateStatusMetafield": { "value": "packed" } }))["timelineStage"],
            json!(1)
        );
        assert_eq!(
            map_order_status(&json!({ "tags": "ecomate-status:delivered" }))["status"],
            json!("delivered")
        );
        assert_eq!(
            map_order_status(&json!({ "ecomateStatusMetafield": { "value": "Shipped" } }))["statusLabel"],
            json!("On its way")
        );
        let cancelled =
            map_order_status(&json!({ "ecomateStatusMetafield": { "value": "cancelled" } }));
        assert_eq!(cancelled["timelineStage"], Value::Null);
        assert_eq!(cancelled["terminal"], json!(true));
        let fulfilled = map_order_status(&json!({
            "displayFulfillmentStatus": "FULFILLED", "displayFinancialStatus": "PAID",
        }));
        assert_eq!(fulfilled["status"], json!("shipping"));
        assert_eq!(fulfilled["timelineStage"], json!(2));
        assert_eq!(fulfilled["source"], json!("shopify"));
        assert_eq!(
            map_order_status(&json!({ "displayFulfillmentStatus": "UNFULFILLED" }))["timelineStage"],
            json!(0)
        );
        assert_eq!(
            map_order_status(&json!({ "cancelledAt": "2026-01-01T00:00:00Z" }))["status"],
            json!("cancelled")
        );
        assert_eq!(
            map_order_status(&json!({
                "ecomateStatusMetafield": { "value": "whatever" },
                "displayFulfillmentStatus": "FULFILLED",
            }))["source"],
            json!("shopify")
        );
    }

    fn tracking_order() -> Value {
        json!({
            "id": "gid://shopify/Order/1", "name": "#1001",
            "createdAt": "2026-12-10T04:00:00Z", "updatedAt": "2026-12-11T04:00:00Z",
            "cancelledAt": Value::Null,
            "tags": "EcoMate, ecomate-order:ORD-260101-0001, ecomate-status:shipping",
            "displayFulfillmentStatus": "FULFILLED", "displayFinancialStatus": "PENDING",
            "phone": Value::Null, "customer": { "phone": "+8801712345678" },
            "shippingAddress": { "phone": "01712345678" }, "billingAddress": Value::Null,
            "currentTotalPriceSet": { "shopMoney": { "amount": "1250.00", "currencyCode": "BDT" } },
            "lineItems": { "nodes": [{ "quantity": 2 }, { "quantity": 1 }] },
            "fulfillments": [{ "trackingInfo": [{ "company": "Pathao", "number": "P1", "url": "https://example.com/t/P1" }] }],
            "ecomateOrderNumber": { "value": "ORD-260101-0001" },
            "ecomateStatusMetafield": { "value": "shipping" },
        })
    }

    fn run_lookup(order_number: &str, phone: &str, orders: Vec<Value>) -> Value {
        let plan = tracking_lookup_plan(&json!(order_number), &json!(phone));
        if plan["kind"] == json!("respond") {
            return json!({ "status": plan["status"], "body": plan["body"] });
        }
        let mut seen: HashSet<String> = HashSet::new();
        for _query in plan["queries"].as_array().unwrap() {
            if let Some(found) = tracking_lookup_batch(
                &orders,
                plan["normalizedPhone"].as_str().unwrap(),
                &mut seen,
            ) {
                return found;
            }
        }
        tracking_not_found()
    }

    #[test]
    fn lookup_either_number_matching_phone_returns_both_numbers() {
        for order_number in ["#1001", "1001", "ORD-260101-0001"] {
            let out = run_lookup(order_number, "01712-345678", vec![tracking_order()]);
            assert_eq!(out["status"], json!(200), "{order_number}");
            assert_eq!(out["body"]["shopifyOrderNumber"], json!("#1001"));
            assert_eq!(out["body"]["ecomateOrderNumber"], json!("ORD-260101-0001"));
            assert_eq!(out["body"]["status"], json!("shipping"));
            assert_eq!(out["body"]["timelineStage"], json!(2));
            assert_eq!(out["body"]["itemCount"], json!(3));
            assert_eq!(
                out["body"]["total"],
                json!({ "amount": 1250, "currency": "BDT" })
            );
            assert!(
                !out["body"].to_string().contains("01712345678"),
                "phone never returned"
            );
        }
    }

    #[test]
    fn lookup_phone_mismatch_and_missing_are_identical_generic_404() {
        let mismatch = run_lookup("#1001", "01812345678", vec![tracking_order()]);
        let missing = run_lookup("#9999", "01712345678", vec![]);
        assert_eq!(
            mismatch,
            json!({ "status": 404, "body": { "found": false, "error": "not_found" } })
        );
        assert_eq!(mismatch, missing);
        // Bad phone: plan is a terminal respond — no Admin query runs.
        let plan = tracking_lookup_plan(&json!("#1001"), &json!("123"));
        assert_eq!(plan["kind"], json!("respond"));
        let bad_phone = run_lookup("#1001", "123", vec![tracking_order()]);
        assert_eq!(bad_phone, missing);
    }

    #[test]
    fn public_payload_standalone_order_no_ecomate_number_shopify_status() {
        let mut order = tracking_order();
        order["tags"] = json!("");
        order["ecomateOrderNumber"] = Value::Null;
        order["ecomateStatusMetafield"] = Value::Null;
        order["displayFulfillmentStatus"] = json!("UNFULFILLED");
        let body = public_tracking_payload(&order);
        assert_eq!(body["ecomateOrderNumber"], Value::Null);
        assert_eq!(body["status"], json!("pending"));
        assert_eq!(body["statusSource"], json!("shopify"));
        assert_eq!(body["timelineStage"], json!(0));
    }

    #[test]
    fn embedded_home_renders_app_bridge_shop_and_escapes() {
        let html = render_embedded_home("key<1>", "demo.myshopify.com");
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.contains("<meta name=\"shopify-api-key\" content=\"key&lt;1&gt;\">"));
        assert!(html.contains(
            "<script src=\"https://cdn.shopify.com/shopifycloud/app-bridge.js\"></script>"
        ));
        assert!(html.contains("Shop: demo.myshopify.com · "));
        assert!(html.contains("var SHOP = \"demo.myshopify.com\";"));
        assert!(html.contains("/api/admin/status"));
        assert!(html.contains("/api/admin/link"));
        assert!(html.contains("/api/admin/settings"));
        assert!(html.contains("/api/admin/sync"));
        assert!(!html.contains("@@"));

        let bare = render_embedded_home("", "");
        assert!(bare.contains("var SHOP = \"\";"));
        assert!(!bare.contains("Shop: "));
    }
}
