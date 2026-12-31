use rusty_leveldb::{LdbIterator, Options, DB};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// Mapeo entre claves de localStorage en Electron 1.3.0 y nombres de colección en Tauri 1.4.0.
const ELECTRON_KEY_MAP: &[(&str, &str)] = &[
    ("sigb_recursos", "recursos"),
    ("sigb_usuarios", "usuarios"),
    ("sigb_prestamos", "prestamos"),
    ("sigb_autoridades", "autoridades"),
    ("sigb_autoridades_tipos", "autoridades_tipos"),
    ("sigb_indices", "indices"),
    ("sigb_config", "config"),
];

/// Decodifica una cadena almacenada por Chromium/Electron en Local Storage LevelDB:
/// - Prefijo 0x00: UTF-16LE
/// - Prefijo 0x01: Latin-1 (ISO-8859-1, 1 byte por punto de código Unicode U+0000..U+00FF)
fn decode_chromium_string(bytes: &[u8]) -> Option<String> {
    let (&tag, payload) = bytes.split_first()?;
    match tag {
        0x00 => {
            if payload.len() % 2 != 0 {
                return None;
            }
            let units: Vec<u16> = payload
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            Some(String::from_utf16_lossy(&units))
        }
        0x01 => Some(payload.iter().map(|&b| b as char).collect()),
        _ => String::from_utf8(bytes.to_vec()).ok(),
    }
}

/// Parsea una clave de Chromium Local Storage: `_<origin>\0<0x00|0x01><key>`
fn parse_chromium_storage_key(raw: &[u8]) -> Option<(String, String)> {
    if raw.first() != Some(&b'_') {
        return None;
    }
    let rest = &raw[1..];
    let sep_pos = rest.iter().position(|&b| b == 0x00)?;
    let origin = std::str::from_utf8(&rest[..sep_pos]).ok()?.to_string();
    let key_bytes = &rest[sep_pos + 1..];
    let key = decode_chromium_string(key_bytes)?;
    Some((origin, key))
}

/// Copia la carpeta `leveldb` a un directorio temporal (sin el archivo `LOCK`)
/// para leerla de forma 100% no destructiva sin tocar los datos originales de Electron.
fn copy_leveldb_to_temp(src_dir: &Path) -> Result<PathBuf, String> {
    let unique = format!(
        "auralib_electron_mig_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let temp_dir = std::env::temp_dir().join(unique);
    fs::create_dir_all(&temp_dir)
        .map_err(|e| format!("No se pudo crear carpeta temporal para migración: {e}"))?;

    let entries = fs::read_dir(src_dir)
        .map_err(|e| format!("No se pudo leer carpeta LevelDB de Electron: {e}"))?;

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.eq_ignore_ascii_case("LOCK") {
            continue;
        }
        let _ = fs::copy(&path, temp_dir.join(name));
    }

    Ok(temp_dir)
}

/// Lee un directorio `Local Storage/leveldb` de Electron y devuelve las colecciones `sigb_*`
/// priorizando el origen `file://` (el usado por Auralib 1.3.0 en producción).
pub fn read_electron_leveldb(leveldb_dir: &Path) -> Result<Option<HashMap<String, String>>, String> {
    if !leveldb_dir.is_dir() {
        return Ok(None);
    }

    let temp_dir = copy_leveldb_to_temp(leveldb_dir)?;
    let read_result = (|| -> Result<Option<HashMap<String, String>>, String> {
        let mut opts = Options::default();
        opts.create_if_missing = false;
        let mut db = DB::open(&temp_dir, opts)
            .map_err(|e| format!("No se pudo abrir LevelDB de Electron: {e}"))?;

        let mut by_origin: HashMap<String, HashMap<String, String>> = HashMap::new();
        let mut iter = db
            .new_iter()
            .map_err(|e| format!("No se pudo iterar LevelDB de Electron: {e}"))?;
        let mut k = Vec::new();
        let mut v = Vec::new();

        while iter.advance() {
            if !iter.current(&mut k, &mut v) {
                continue;
            }
            let Some((origin, storage_key)) = parse_chromium_storage_key(&k) else {
                continue;
            };
            let Some(&(_, collection)) = ELECTRON_KEY_MAP
                .iter()
                .find(|&&(legacy, _)| legacy == storage_key)
            else {
                continue;
            };
            if let Some(decoded_val) = decode_chromium_string(&v) {
                by_origin
                    .entry(origin)
                    .or_default()
                    .insert(collection.to_string(), decoded_val);
            }
        }

        // Priorizar origen `file://` (Auralib 1.3.0 empaquetado en Electron)
        if let Some(file_map) = by_origin.remove("file://") {
            if is_valid_recursos_map(&file_map) {
                return Ok(Some(file_map));
            }
        }

        // Si no estaba bajo `file://`, buscar cualquier otro origen con `recursos` válido
        for (_, map) in by_origin {
            if is_valid_recursos_map(&map) {
                return Ok(Some(map));
            }
        }

        Ok(None)
    })();

    let _ = fs::remove_dir_all(&temp_dir);
    read_result
}

fn is_valid_recursos_map(map: &HashMap<String, String>) -> bool {
    let Some(raw) = map.get("recursos") else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(raw)
        .map(|v| v.is_array())
        .unwrap_or(false)
}

/// Devuelve las rutas candidatas donde Electron 1.3.0 guardaba `Local Storage/leveldb`.
pub fn candidate_electron_leveldb_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();

    // En Windows (tanto Store MSIX como instalador estándar), app_data_dir() apunta a
    // Roaming/com.auralib.app (o LocalCache/Roaming/com.auralib.app en MSIX).
    // Su carpeta padre es el mismo Roaming donde Electron 1.3.0 creaba `Auralib/` o `auralib/`.
    if let Ok(app_data) = app.path().app_data_dir() {
        if let Some(parent) = app_data.parent() {
            roots.push(parent.to_path_buf());
        }
    }

    // En Linux, Electron guarda userData bajo ~/.config/Auralib o ~/.config/auralib.
    if let Ok(cfg_dir) = app.path().config_dir() {
        if !roots.contains(&cfg_dir) {
            roots.push(cfg_dir);
        }
    }

    let mut candidates = Vec::new();
    for root in roots {
        for app_folder in ["Auralib", "auralib"] {
            let candidate = root
                .join(app_folder)
                .join("Local Storage")
                .join("leveldb");
            if !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
    }
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_chromium_key(origin: &str, key: &str) -> Vec<u8> {
        let mut out = Vec::new();
        out.push(b'_');
        out.extend_from_slice(origin.as_bytes());
        out.push(0x00);
        out.push(0x01);
        out.extend_from_slice(key.as_bytes());
        out
    }

    fn encode_latin1_value(s: &str) -> Vec<u8> {
        let mut out = vec![0x01];
        for ch in s.chars() {
            out.push(ch as u8);
        }
        out
    }

    fn encode_utf16le_value(s: &str) -> Vec<u8> {
        let mut out = vec![0x00];
        for unit in s.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    #[test]
    fn migrates_electron_leveldb_latin1_and_utf16le() {
        let unique = format!(
            "auralib_test_ldb_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).unwrap();

        {
            let mut opts = Options::default();
            opts.create_if_missing = true;
            let mut db = DB::open(&dir, opts).unwrap();

            // Datos reales de producción en origen file:// (Latin-1 con acentos y ñ)
            let recursos_json = r#"[{"id":1,"titulo":"Cien años de soledad","autor":"García Márquez"}]"#;
            db.put(
                &encode_chromium_key("file://", "sigb_recursos"),
                &encode_latin1_value(recursos_json),
            )
            .unwrap();

            // Config en UTF-16LE (por ejemplo con emoji o guion largo)
            let config_json = r#"{"nombre_biblioteca":"📖 Biblioteca Escolar — Turno Mañana","dias_prestamo":14}"#;
            db.put(
                &encode_chromium_key("file://", "sigb_config"),
                &encode_utf16le_value(config_json),
            )
            .unwrap();

            // Otro origen (dev) que NO debe pisar file://
            db.put(
                &encode_chromium_key("http://localhost:5173", "sigb_recursos"),
                &encode_latin1_value(r#"[{"id":999,"titulo":"DEV"}]"#),
            )
            .unwrap();

            db.flush().unwrap();
        }

        let migrated = read_electron_leveldb(&dir).unwrap().expect("Debe migrar datos");
        assert_eq!(
            migrated.get("recursos").map(String::as_str),
            Some(r#"[{"id":1,"titulo":"Cien años de soledad","autor":"García Márquez"}]"#)
        );
        assert_eq!(
            migrated.get("config").map(String::as_str),
            Some(r#"{"nombre_biblioteca":"📖 Biblioteca Escolar — Turno Mañana","dias_prestamo":14}"#)
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
