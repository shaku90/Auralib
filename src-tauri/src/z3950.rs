use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Z3950ServerInput {
    pub id: String,
    pub nombre: String,
    pub host: String,
    pub puerto: u16,
    pub base_datos: String,
    #[serde(default)]
    pub usuario: Option<String>,
    #[serde(default)]
    pub clave: Option<String>,
    #[serde(default = "default_encoding")]
    pub codificacion: String,
    #[serde(default = "default_syntax")]
    pub sintaxis: String,
    #[serde(default)]
    pub activo: Option<bool>,
    #[serde(default)]
    pub es_predefinido: Option<bool>,
}

fn default_encoding() -> String {
    "UTF-8".to_string()
}

fn default_syntax() -> String {
    "MARC21".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Z3950MarcSubfield {
    pub code: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Z3950MarcField {
    pub tag: String,
    pub ind1: String,
    pub ind2: String,
    pub raw: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subfields: Option<Vec<Z3950MarcSubfield>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Z3950ParsedRecord {
    pub index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    pub leader: String,
    pub fields: Vec<Z3950MarcField>,
    pub raw_marc_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Z3950TestResult {
    pub success: bool,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_info: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Z3950SearchParams {
    pub server: Z3950ServerInput,
    pub query: String,
    pub field: String,
    pub start: Option<usize>,
    pub count: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Z3950SearchResult {
    pub success: bool,
    pub total_count: usize,
    pub returned_count: usize,
    pub start: usize,
    pub records: Vec<Z3950ParsedRecord>,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

const TAG_UNIVERSAL: u8 = 0x00;
const TAG_CONTEXT: u8 = 0x80;

const OID_BIB1: &str = "1.2.840.10003.3.1";
const OID_USMARC: &str = "1.2.840.10003.5.10";
const OID_UNIMARC: &str = "1.2.840.10003.5.1";

// ============================================================================
// Codificación y Decodificación ASN.1 BER
// ============================================================================

fn encode_ber_tag(tag_class: u8, constructed: bool, tag_number: u32) -> Vec<u8> {
    let c_bit = if constructed { 0x20 } else { 0x00 };
    if tag_number < 31 {
        return vec![tag_class | c_bit | (tag_number as u8)];
    }
    let mut bytes = Vec::new();
    let mut n = tag_number;
    bytes.push((n & 0x7f) as u8);
    n >>= 7;
    while n > 0 {
        bytes.push(((n & 0x7f) as u8) | 0x80);
        n >>= 7;
    }
    bytes.reverse();
    let mut out = vec![tag_class | c_bit | 0x1f];
    out.extend_from_slice(&bytes);
    out
}

fn encode_ber_length(length: usize) -> Vec<u8> {
    if length < 0x80 {
        return vec![length as u8];
    }
    let mut len_bytes = Vec::new();
    let mut n = length;
    while n > 0 {
        len_bytes.push((n & 0xff) as u8);
        n >>= 8;
    }
    len_bytes.reverse();
    let mut out = vec![0x80 | (len_bytes.len() as u8)];
    out.extend_from_slice(&len_bytes);
    out
}

fn encode_tlv(tag: &[u8], value: &[u8]) -> Vec<u8> {
    let len = encode_ber_length(value.len());
    let mut out = Vec::with_capacity(tag.len() + len.len() + value.len());
    out.extend_from_slice(tag);
    out.extend_from_slice(&len);
    out.extend_from_slice(value);
    out
}

fn ctx_prim(tag_num: u32, value: &[u8]) -> Vec<u8> {
    encode_tlv(&encode_ber_tag(TAG_CONTEXT, false, tag_num), value)
}

fn ctx_cons(tag_num: u32, children: &[Vec<u8>]) -> Vec<u8> {
    let mut joined = Vec::new();
    for c in children {
        joined.extend_from_slice(c);
    }
    encode_tlv(&encode_ber_tag(TAG_CONTEXT, true, tag_num), &joined)
}

fn univ_seq(children: &[Vec<u8>]) -> Vec<u8> {
    let mut joined = Vec::new();
    for c in children {
        joined.extend_from_slice(c);
    }
    encode_tlv(&[0x30], &joined)
}

fn encode_integer_value(num: i64) -> Vec<u8> {
    if num == 0 {
        return vec![0x00];
    }
    let mut bytes = Vec::new();
    if num > 0 {
        let mut n = num as u64;
        while n > 0 {
            bytes.push((n & 0xff) as u8);
            n >>= 8;
        }
        bytes.reverse();
        if bytes[0] & 0x80 != 0 {
            bytes.insert(0, 0x00);
        }
    } else {
        let mut val = num;
        loop {
            bytes.push((val & 0xff) as u8);
            val >>= 8;
            let top = *bytes.last().unwrap();
            if (val == -1 && (top & 0x80) != 0) || (val == 0 && (top & 0x80) == 0) || bytes.len() >= 8 {
                break;
            }
        }
        bytes.reverse();
    }
    bytes
}

fn encode_oid_value(oid: &str) -> Vec<u8> {
    let parts: Vec<u32> = oid.split('.').filter_map(|p| p.parse::<u32>().ok()).collect();
    if parts.len() < 2 {
        return Vec::new();
    }
    let mut out = vec![(parts[0] * 40 + parts[1]) as u8];
    for &part in &parts[2..] {
        if part == 0 {
            out.push(0);
            continue;
        }
        let mut sub = Vec::new();
        let mut v = part;
        sub.push((v & 0x7f) as u8);
        v >>= 7;
        while v > 0 {
            sub.push(((v & 0x7f) as u8) | 0x80);
            v >>= 7;
        }
        sub.reverse();
        out.extend_from_slice(&sub);
    }
    out
}

fn encode_oid(oid: &str) -> Vec<u8> {
    encode_tlv(&[0x06], &encode_oid_value(oid))
}

fn encode_bit_string(bits: &[usize], total_bits: usize) -> Vec<u8> {
    let max_bit = bits.iter().copied().max().unwrap_or(0);
    let bit_count = total_bits.max(max_bit + 1);
    let byte_count = ((bit_count + 7) / 8).max(1);
    let unused_bits = (byte_count * 8 - bit_count) as u8;
    let mut bytes = vec![0u8; byte_count + 1];
    bytes[0] = unused_bits;
    for &bit in bits {
        let byte_idx = 1 + (bit / 8);
        let bit_in_byte = 7 - (bit % 8);
        bytes[byte_idx] |= 1 << bit_in_byte;
    }
    bytes
}

#[derive(Debug, Clone)]
struct BerNode {
    tag_class: u8,
    tag_number: u32,
    value: Vec<u8>,
    children: Vec<BerNode>,
    total_length: usize,
}

fn decode_ber_header(buf: &[u8], offset: usize) -> Option<(u8, bool, u32, Option<usize>, usize)> {
    if offset >= buf.len() {
        return None;
    }
    let first = buf[offset];
    let tag_class = first & 0xc0;
    let constructed = (first & 0x20) != 0;
    let mut tag_number = (first & 0x1f) as u32;
    let mut pos = offset + 1;

    if tag_number == 0x1f {
        tag_number = 0;
        loop {
            if pos >= buf.len() {
                return None;
            }
            let b = buf[pos];
            pos += 1;
            tag_number = (tag_number << 7) | ((b & 0x7f) as u32);
            if (b & 0x80) == 0 {
                break;
            }
        }
    }

    if pos >= buf.len() {
        return None;
    }
    let len_byte = buf[pos];
    pos += 1;
    let length = if len_byte == 0x80 {
        None
    } else if (len_byte & 0x80) == 0 {
        Some(len_byte as usize)
    } else {
        let num_octets = (len_byte & 0x7f) as usize;
        if pos + num_octets > buf.len() {
            return None;
        }
        let mut len = 0usize;
        for _ in 0..num_octets {
            len = len.checked_mul(256)?.checked_add(buf[pos] as usize)?;
            pos += 1;
        }
        Some(len)
    };

    Some((tag_class, constructed, tag_number, length, pos - offset))
}

fn parse_ber_node(buf: &[u8], offset: usize) -> Option<BerNode> {
    let (tag_class, constructed, tag_number, length, header_len) = decode_ber_header(buf, offset)?;
    let content_start = offset + header_len;

    if let Some(len) = length {
        if content_start + len > buf.len() {
            return None;
        }
        let value = buf[content_start..content_start + len].to_vec();
        let mut children = Vec::new();
        if constructed {
            let mut cpos = 0;
            while cpos < value.len() {
                let child = parse_ber_node(&value, cpos)?;
                cpos += child.total_length;
                children.push(child);
            }
        }
        return Some(BerNode {
            tag_class,
            tag_number,
            value,
            children,
            total_length: header_len + len,
        });
    }

    let mut children = Vec::new();
    let mut pos = content_start;
    loop {
        if pos + 1 >= buf.len() {
            return None;
        }
        if buf[pos] == 0x00 && buf[pos + 1] == 0x00 {
            let value = buf[content_start..pos].to_vec();
            return Some(BerNode {
                tag_class,
                tag_number,
                value,
                children,
                total_length: (pos + 2) - offset,
            });
        }
        let child = parse_ber_node(buf, pos)?;
        pos += child.total_length;
        children.push(child);
    }
}

fn decode_integer(buf: &[u8]) -> i64 {
    if buf.is_empty() {
        return 0;
    }
    let mut val: i64 = if (buf[0] & 0x80) != 0 { -1 } else { 0 };
    for &b in buf {
        val = (val << 8) | (b as i64);
    }
    val
}

fn find_child(node: &BerNode, tag_class: u8, tag_number: u32) -> Option<&BerNode> {
    node.children
        .iter()
        .find(|c| c.tag_class == tag_class && c.tag_number == tag_number)
}

fn find_ctx(node: &BerNode, tag_number: u32) -> Option<&BerNode> {
    find_child(node, TAG_CONTEXT, tag_number)
}

// ============================================================================
// Construcción de APDUs Z39.50
// ============================================================================

fn get_record_syntax_oid(syntax: &str) -> &'static str {
    if syntax.eq_ignore_ascii_case("UNIMARC") {
        OID_UNIMARC
    } else {
        OID_USMARC
    }
}

fn build_initialize_request(server: &Z3950ServerInput) -> Vec<u8> {
    let mut children = vec![
        ctx_prim(3, &encode_bit_string(&[0, 1, 2], 3)),
        ctx_prim(4, &encode_bit_string(&[0, 1, 14], 15)),
        ctx_prim(5, &encode_integer_value(1_048_576)),
        ctx_prim(6, &encode_integer_value(1_048_576)),
    ];

    let user = server.usuario.as_deref().unwrap_or("").trim();
    let pass = server.clave.as_deref().unwrap_or("").trim();
    if !user.is_empty() || !pass.is_empty() {
        let mut id_pass = Vec::new();
        if !user.is_empty() {
            id_pass.push(ctx_prim(1, user.as_bytes()));
        }
        if !pass.is_empty() {
            id_pass.push(ctx_prim(2, pass.as_bytes()));
        }
        children.push(ctx_cons(7, &[univ_seq(&id_pass)]));
    }

    children.push(ctx_prim(110, b"Auralib"));
    children.push(ctx_prim(111, b"Auralib Z39.50 Client"));
    children.push(ctx_prim(112, env!("CARGO_PKG_VERSION").as_bytes()));
    ctx_cons(20, &children)
}

fn build_bib1_apt(use_attr: i64, term: &str) -> Vec<u8> {
    let attr_elem = univ_seq(&[
        ctx_prim(120, &encode_integer_value(1)),
        ctx_prim(121, &encode_integer_value(use_attr)),
    ]);
    let attr_list = ctx_cons(44, &[attr_elem]);
    let term_node = ctx_prim(45, term.as_bytes());
    ctx_cons(102, &[attr_list, term_node])
}

fn build_rpn_structure(field: &str, query: &str) -> Vec<u8> {
    let use_attr = match field {
        "title" => 4,
        "author" => 1003,
        "isbn" => 7,
        "issn" => 8,
        _ => 1016,
    };
    let cleaned = query.trim();
    if field == "isbn" || field == "issn" {
        return ctx_cons(0, &[build_bib1_apt(use_attr, cleaned)]);
    }

    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    if tokens.len() <= 1 {
        return ctx_cons(0, &[build_bib1_apt(use_attr, cleaned)]);
    }

    let mut tree = ctx_cons(0, &[build_bib1_apt(use_attr, tokens[0])]);
    for tok in &tokens[1..] {
        let right = ctx_cons(0, &[build_bib1_apt(use_attr, tok)]);
        let and_op = ctx_cons(46, &[ctx_prim(0, &[])]);
        tree = ctx_cons(1, &[tree, right, and_op]);
    }
    tree
}

fn build_search_request(server: &Z3950ServerInput, query: &str, field: &str) -> Vec<u8> {
    let syntax_oid = get_record_syntax_oid(&server.sintaxis);
    let rpn_query = vec![encode_oid(OID_BIB1), build_rpn_structure(field, query)];
    let type1 = ctx_cons(1, &rpn_query);

    ctx_cons(
        22,
        &[
            ctx_prim(13, &encode_integer_value(0)),
            ctx_prim(14, &encode_integer_value(1)),
            ctx_prim(15, &encode_integer_value(0)),
            ctx_prim(16, &[0xff]),
            ctx_prim(17, b"default"),
            ctx_cons(18, &[ctx_prim(105, server.base_datos.trim().as_bytes())]),
            ctx_prim(104, &encode_oid_value(syntax_oid)),
            ctx_cons(21, &[type1]),
        ],
    )
}

fn build_present_request(server: &Z3950ServerInput, start: usize, count: usize) -> Vec<u8> {
    let syntax_oid = get_record_syntax_oid(&server.sintaxis);
    ctx_cons(
        24,
        &[
            ctx_prim(31, b"default"),
            ctx_prim(30, &encode_integer_value(start as i64)),
            ctx_prim(29, &encode_integer_value(count as i64)),
            ctx_cons(19, &[ctx_prim(0, b"F")]),
            ctx_prim(104, &encode_oid_value(syntax_oid)),
        ],
    )
}

fn build_close_request() -> Vec<u8> {
    ctx_cons(48, &[ctx_prim(211, &encode_integer_value(0))])
}

// ============================================================================
// Decodificación MARC-8 / ISO-2709
// ============================================================================

fn decode_marc8(bytes: &[u8]) -> String {
    let mut out = String::new();
    let mut pending = String::new();
    for &b in bytes {
        let diac = match b {
            0xe1 => Some('\u{0300}'),
            0xe2 => Some('\u{0301}'),
            0xe3 => Some('\u{0302}'),
            0xe4 => Some('\u{0303}'),
            0xe5 => Some('\u{0304}'),
            0xe6 => Some('\u{0306}'),
            0xe7 => Some('\u{0307}'),
            0xe8 => Some('\u{0308}'),
            0xe9 => Some('\u{030c}'),
            0xea => Some('\u{030a}'),
            0xf0 => Some('\u{0327}'),
            _ => None,
        };
        if let Some(d) = diac {
            pending.push(d);
            continue;
        }
        out.push(b as char);
        if !pending.is_empty() {
            out.push_str(&pending);
            pending.clear();
        }
    }
    if !pending.is_empty() {
        out.push_str(&pending);
    }
    out.nfc().collect()
}

fn decode_field_bytes(bytes: &[u8], encoding: &str, leader_char9: char) -> String {
    if leader_char9 == 'a' || encoding.eq_ignore_ascii_case("UTF-8") {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    if encoding.eq_ignore_ascii_case("MARC-8") {
        return decode_marc8(bytes);
    }
    bytes.iter().map(|&b| b as char).collect()
}

fn parse_iso2709_record(
    record_bytes: &[u8],
    index: usize,
    encoding: &str,
    database: Option<String>,
) -> Z3950ParsedRecord {
    if record_bytes.len() < 24 {
        return Z3950ParsedRecord {
            index,
            database,
            leader: String::from_utf8_lossy(record_bytes).into_owned(),
            fields: Vec::new(),
            raw_marc_text: String::from_utf8_lossy(record_bytes).into_owned(),
            diagnostic: Some("Registro ISO 2709 demasiado corto o inválido.".to_string()),
        };
    }

    let leader = String::from_utf8_lossy(&record_bytes[0..24]).into_owned();
    let leader_char9 = leader.chars().nth(9).unwrap_or(' ');
    let base_addr = leader[12..17].parse::<usize>().unwrap_or(0);
    if base_addr < 25 || base_addr > record_bytes.len() {
        return Z3950ParsedRecord {
            index,
            database,
            leader: leader.clone(),
            fields: Vec::new(),
            raw_marc_text: String::from_utf8_lossy(record_bytes).into_owned(),
            diagnostic: Some(format!("Dirección base MARC21 inválida ({}).", &leader[12..17])),
        };
    }

    let dir = &record_bytes[24..base_addr];
    let mut fields = Vec::new();
    let mut d = 0usize;
    while d + 12 <= dir.len() {
        let entry = &dir[d..d + 12];
        if entry[0] == 0x1e || entry[0] == b'#' {
            break;
        }
        let tag = String::from_utf8_lossy(&entry[0..3]).into_owned();
        let len = std::str::from_utf8(&entry[3..7])
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        let off = std::str::from_utf8(&entry[7..12])
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        d += 12;
        if len == 0 {
            continue;
        }
        let start = base_addr + off;
        let end = (start + len).min(record_bytes.len());
        if start >= record_bytes.len() || end <= start {
            continue;
        }

        let mut slice = &record_bytes[start..end];
        while let Some(&last) = slice.last() {
            if last == 0x1e || last == 0x1d {
                slice = &slice[..slice.len() - 1];
            } else {
                break;
            }
        }

        let raw_text = decode_field_bytes(slice, encoding, leader_char9);
        let tag_num = tag.parse::<u32>().unwrap_or(999);
        if tag_num < 10 {
            fields.push(Z3950MarcField {
                tag,
                ind1: " ".to_string(),
                ind2: " ".to_string(),
                raw: raw_text,
                subfields: None,
            });
        } else {
            let mut chars = raw_text.chars();
            let ind1 = chars.next().unwrap_or(' ').to_string();
            let ind2 = chars.next().unwrap_or(' ').to_string();
            let body = chars.as_str();
            let mut subfields = Vec::new();
            if body.contains('\x1f') {
                for part in body.split('\x1f').skip(1) {
                    let mut pc = part.chars();
                    if let Some(code) = pc.next() {
                        subfields.push(Z3950MarcSubfield {
                            code: code.to_string(),
                            value: pc.as_str().to_string(),
                        });
                    }
                }
            } else if !body.trim().is_empty() {
                subfields.push(Z3950MarcSubfield {
                    code: "a".to_string(),
                    value: body.trim().to_string(),
                });
            }
            fields.push(Z3950MarcField {
                tag,
                ind1,
                ind2,
                raw: raw_text,
                subfields: Some(subfields),
            });
        }
    }

    let mut lines = vec![format!("LDR  {leader}")];
    for f in &fields {
        if let Some(subs) = &f.subfields {
            let i1 = if f.ind1 == " " { "_" } else { &f.ind1 };
            let i2 = if f.ind2 == " " { "_" } else { &f.ind2 };
            let s_txt: Vec<String> = subs.iter().map(|s| format!("${} {}", s.code, s.value)).collect();
            lines.push(format!("{} {i1}{i2} {}", f.tag, s_txt.join(" ")));
        } else {
            lines.push(format!("{}  {}", f.tag, f.raw));
        }
    }

    Z3950ParsedRecord {
        index,
        database,
        leader,
        fields,
        raw_marc_text: lines.join("\n"),
        diagnostic: None,
    }
}

fn parse_default_diag(diag: &BerNode) -> String {
    let int_node = find_child(diag, TAG_UNIVERSAL, 2);
    let str_node = find_child(diag, TAG_UNIVERSAL, 26)
        .or_else(|| find_child(diag, TAG_UNIVERSAL, 27))
        .or_else(|| find_ctx(diag, 210))
        .or_else(|| find_ctx(diag, 2));

    let code = int_node.map(|n| decode_integer(&n.value)).unwrap_or(0);
    let add_info = str_node
        .map(|n| String::from_utf8_lossy(&n.value).trim().to_string())
        .unwrap_or_default();

    let desc = match code {
        1 => "Error permanente del sistema en el servidor Z39.50".to_string(),
        2 => "Error temporal del sistema en el servidor Z39.50".to_string(),
        3 => "Búsqueda no soportada".to_string(),
        100 => "Error no especificado en el servidor".to_string(),
        109 => "Base de datos no disponible o inexistente".to_string(),
        114 => "Atributo de búsqueda (Use) no soportado por este servidor".to_string(),
        121 => "Conjunto de atributos no soportado".to_string(),
        235 => "La base de datos no existe en este servidor".to_string(),
        1011 => "Autenticación requerida o credenciales inválidas".to_string(),
        other => format!("Diagnóstico Z39.50 código {other}"),
    };

    if add_info.is_empty() {
        desc
    } else {
        format!("{desc} ({add_info})")
    }
}

fn extract_octet_payload(ext: &BerNode) -> Option<Vec<u8>> {
    if let Some(oct) = find_ctx(ext, 1) {
        return Some(oct.value.clone());
    }
    if let Some(single) = find_ctx(ext, 0) {
        if let Some(first) = single.children.first() {
            return Some(first.value.clone());
        }
        return Some(single.value.clone());
    }
    find_child(ext, TAG_UNIVERSAL, 4).map(|n| n.value.clone())
}

fn extract_records(
    resp: &BerNode,
    start_index: usize,
    encoding: &str,
) -> (Vec<Z3950ParsedRecord>, Option<String>) {
    if let Some(non_sur) = find_ctx(resp, 130) {
        return (Vec::new(), Some(parse_default_diag(non_sur)));
    }
    if let Some(multi) = find_ctx(resp, 205) {
        if let Some(first) = multi.children.first() {
            return (Vec::new(), Some(parse_default_diag(first)));
        }
    }

    let Some(resp_recs) = find_ctx(resp, 28) else {
        return (Vec::new(), None);
    };

    let mut records = Vec::new();
    for (idx, npr) in resp_recs.children.iter().enumerate() {
        let db_name = find_ctx(npr, 0).map(|n| String::from_utf8_lossy(&n.value).into_owned());
        let wrapper = find_ctx(npr, 1);
        let retrieval = wrapper
            .and_then(|w| find_ctx(w, 1))
            .or_else(|| find_ctx(npr, 1));
        let sur_diag = wrapper
            .and_then(|w| find_ctx(w, 2))
            .or_else(|| find_ctx(npr, 2));

        if let Some(sd) = sur_diag {
            let target = sd.children.first().unwrap_or(sd);
            records.push(Z3950ParsedRecord {
                index: start_index + idx,
                database: db_name,
                leader: String::new(),
                fields: Vec::new(),
                raw_marc_text: String::new(),
                diagnostic: Some(parse_default_diag(target)),
            });
            continue;
        }

        if let Some(ret) = retrieval {
            let ext = if ret.tag_class == TAG_UNIVERSAL && ret.tag_number == 8 {
                ret
            } else {
                ret.children
                    .iter()
                    .find(|c| c.tag_class == TAG_UNIVERSAL && c.tag_number == 8)
                    .unwrap_or(ret)
            };
            if let Some(bytes) = extract_octet_payload(ext) {
                if !bytes.is_empty() {
                    records.push(parse_iso2709_record(
                        &bytes,
                        start_index + idx,
                        encoding,
                        db_name,
                    ));
                    continue;
                }
            }
            records.push(Z3950ParsedRecord {
                index: start_index + idx,
                database: db_name,
                leader: String::new(),
                fields: Vec::new(),
                raw_marc_text: String::new(),
                diagnostic: Some("El registro devuelto no contiene datos MARC21 legibles.".to_string()),
            });
        }
    }

    (records, None)
}

// ============================================================================
// Sesión TCP Z39.50
// ============================================================================

struct Z3950Session {
    stream: TcpStream,
    rx_buf: Vec<u8>,
}

impl Z3950Session {
    fn connect(host: &str, port: u16, timeout: Duration) -> Result<Self, String> {
        let addr_str = format!("{host}:{port}");
        let mut addrs = addr_str
            .to_socket_addrs()
            .map_err(|e| format!("No se pudo resolver {addr_str}: {e}"))?;
        let sock_addr = addrs
            .next()
            .ok_or_else(|| format!("Dirección inválida: {addr_str}"))?;

        let stream = TcpStream::connect_timeout(&sock_addr, timeout)
            .map_err(|e| format!("Error de conexión TCP con {addr_str} — {e}"))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));

        Ok(Self {
            stream,
            rx_buf: Vec::new(),
        })
    }

    fn send_and_receive(&mut self, apdu: &[u8]) -> Result<BerNode, String> {
        self.stream
            .write_all(apdu)
            .map_err(|e| format!("No se pudo enviar la solicitud Z39.50: {e}"))?;
        self.stream
            .flush()
            .map_err(|e| format!("Error al enviar datos Z39.50: {e}"))?;

        let mut chunk = [0u8; 8192];
        loop {
            if let Some(node) = parse_ber_node(&self.rx_buf, 0) {
                self.rx_buf.drain(0..node.total_length);
                return Ok(node);
            }
            let n = self
                .stream
                .read(&mut chunk)
                .map_err(|e| format!("Tiempo de espera agotado o error de red Z39.50: {e}"))?;
            if n == 0 {
                return Err("El servidor Z39.50 cerró la conexión inesperadamente.".to_string());
            }
            self.rx_buf.extend_from_slice(&chunk[..n]);
        }
    }

    fn close(mut self) {
        let _ = self.stream.write_all(&build_close_request());
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
    }
}

fn open_initialized_session(
    server: &Z3950ServerInput,
    timeout_secs: u64,
) -> Result<(Z3950Session, String), String> {
    let mut session = Z3950Session::connect(
        server.host.trim(),
        server.puerto,
        Duration::from_secs(timeout_secs),
    )?;
    let init_resp = session.send_and_receive(&build_initialize_request(server))?;
    if init_resp.tag_number != 21 {
        session.close();
        return Err(format!(
            "Respuesta inesperada del servidor durante la inicialización (APDU {}).",
            init_resp.tag_number
        ));
    }

    let accepted = find_ctx(&init_resp, 12)
        .map(|n| !n.value.is_empty() && n.value[0] != 0)
        .unwrap_or(false);
    if !accepted {
        session.close();
        return Err(
            "El servidor rechazó la inicialización de la sesión Z39.50 (verifique usuario, clave o parámetros)."
                .to_string(),
        );
    }

    let mut info_parts = Vec::new();
    for tag in [111, 112, 110] {
        if let Some(n) = find_ctx(&init_resp, tag) {
            let txt = String::from_utf8_lossy(&n.value).trim().to_string();
            if !txt.is_empty() {
                info_parts.push(txt);
            }
        }
    }
    let server_info = if info_parts.is_empty() {
        "Servidor Z39.50 activo".to_string()
    } else {
        info_parts.join(" ")
    };

    Ok((session, server_info))
}

pub fn test_z3950_connection(server: &Z3950ServerInput) -> Z3950TestResult {
    let start = Instant::now();
    match open_initialized_session(server, 12) {
        Ok((mut session, info)) => {
            if !server.base_datos.trim().is_empty() {
                if let Ok(probe) =
                    session.send_and_receive(&build_search_request(server, "auralibprobe", "title"))
                {
                    if probe.tag_number == 23 {
                        let ok = find_ctx(&probe, 22)
                            .map(|n| !n.value.is_empty() && n.value[0] != 0)
                            .unwrap_or(true);
                        let (_, diag) = extract_records(&probe, 1, &server.codificacion);
                        if !ok {
                            if let Some(d) = diag {
                                session.close();
                                return Z3950TestResult {
                                    success: false,
                                    latency_ms: start.elapsed().as_millis() as u64,
                                    server_info: None,
                                    error: Some(d),
                                };
                            }
                        }
                    }
                }
            }
            session.close();
            Z3950TestResult {
                success: true,
                latency_ms: start.elapsed().as_millis() as u64,
                server_info: Some(info),
                error: None,
            }
        }
        Err(err) => Z3950TestResult {
            success: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_info: None,
            error: Some(err),
        },
    }
}

pub fn search_z3950(params: Z3950SearchParams) -> Z3950SearchResult {
    let start_pos = params.start.unwrap_or(1).max(1);
    let count = params.count.unwrap_or(10).clamp(1, 25);
    let started = Instant::now();

    if params.query.trim().is_empty() {
        return Z3950SearchResult {
            success: false,
            total_count: 0,
            returned_count: 0,
            start: start_pos,
            records: Vec::new(),
            latency_ms: 0,
            error: Some("Ingrese un término de búsqueda.".to_string()),
        };
    }

    let (mut session, _) = match open_initialized_session(&params.server, 18) {
        Ok(v) => v,
        Err(err) => {
            return Z3950SearchResult {
                success: false,
                total_count: 0,
                returned_count: 0,
                start: start_pos,
                records: Vec::new(),
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(err),
            };
        }
    };

    let search_resp = match session.send_and_receive(&build_search_request(
        &params.server,
        &params.query,
        &params.field,
    )) {
        Ok(r) => r,
        Err(err) => {
            session.close();
            return Z3950SearchResult {
                success: false,
                total_count: 0,
                returned_count: 0,
                start: start_pos,
                records: Vec::new(),
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(err),
            };
        }
    };

    if search_resp.tag_number != 23 {
        session.close();
        return Z3950SearchResult {
            success: false,
            total_count: 0,
            returned_count: 0,
            start: start_pos,
            records: Vec::new(),
            latency_ms: started.elapsed().as_millis() as u64,
            error: Some(format!(
                "Respuesta inesperada en búsqueda Z39.50 (APDU {}).",
                search_resp.tag_number
            )),
        };
    }

    let total_count = find_ctx(&search_resp, 23)
        .map(|n| decode_integer(&n.value).max(0) as usize)
        .unwrap_or(0);
    let search_ok = find_ctx(&search_resp, 22)
        .map(|n| !n.value.is_empty() && n.value[0] != 0)
        .unwrap_or(true);

    let (_, search_diag) = extract_records(&search_resp, 1, &params.server.codificacion);
    if !search_ok {
        if let Some(d) = search_diag {
            session.close();
            return Z3950SearchResult {
                success: false,
                total_count: 0,
                returned_count: 0,
                start: start_pos,
                records: Vec::new(),
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(d),
            };
        }
    }

    if total_count == 0 || start_pos > total_count {
        session.close();
        return Z3950SearchResult {
            success: true,
            total_count,
            returned_count: 0,
            start: start_pos,
            records: Vec::new(),
            latency_ms: started.elapsed().as_millis() as u64,
            error: None,
        };
    }

    let to_fetch = count.min(total_count - start_pos + 1);
    let present_resp = match session.send_and_receive(&build_present_request(
        &params.server,
        start_pos,
        to_fetch,
    )) {
        Ok(r) => r,
        Err(err) => {
            session.close();
            return Z3950SearchResult {
                success: false,
                total_count: 0,
                returned_count: 0,
                start: start_pos,
                records: Vec::new(),
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(err),
            };
        }
    };

    session.close();

    if present_resp.tag_number != 25 {
        return Z3950SearchResult {
            success: false,
            total_count: 0,
            returned_count: 0,
            start: start_pos,
            records: Vec::new(),
            latency_ms: started.elapsed().as_millis() as u64,
            error: Some(format!(
                "Respuesta inesperada al recuperar registros (APDU {}).",
                present_resp.tag_number
            )),
        };
    }

    let (records, non_sur_diag) =
        extract_records(&present_resp, start_pos, &params.server.codificacion);
    if records.is_empty() {
        if let Some(d) = non_sur_diag {
            return Z3950SearchResult {
                success: false,
                total_count: 0,
                returned_count: 0,
                start: start_pos,
                records: Vec::new(),
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(d),
            };
        }
    }

    Z3950SearchResult {
        success: true,
        total_count,
        returned_count: records.len(),
        start: start_pos,
        records,
        latency_ms: started.elapsed().as_millis() as u64,
        error: None,
    }
}
