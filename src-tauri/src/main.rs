#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod electron_migration;
mod z3950;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Manager;
use z3950::{
    search_z3950, test_z3950_connection, Z3950SearchParams, Z3950SearchResult, Z3950ServerInput,
    Z3950TestResult,
};

struct DbLock(Arc<Mutex<()>>);

const DB_COLLECTIONS: &[&str] = &[
    "recursos",
    "usuarios",
    "prestamos",
    "autoridades",
    "autoridades_tipos",
    "indices",
    "config",
];

fn resolve_collection_path(app: &tauri::AppHandle, collection: &str) -> Result<PathBuf, String> {
    if !DB_COLLECTIONS.contains(&collection) {
        return Err(format!("Colección no válida: {collection}"));
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No se pudo obtener la carpeta de datos de Auralib: {e}"))?;
    fs::create_dir_all(&dir)
        .map_err(|e| format!("No se pudo crear la carpeta de datos de Auralib: {e}"))?;
    Ok(dir.join(format!("{collection}.json")))
}

const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "svg"];

fn find_image_as_data_url(folder_path: &str, candidates: &[String]) -> Option<String> {
    let trimmed_folder = folder_path.trim();
    if trimmed_folder.is_empty() || candidates.is_empty() {
        return None;
    }
    let dir = Path::new(trimmed_folder);
    if !dir.is_dir() {
        return None;
    }

    let mut seen = HashSet::new();
    let unique_candidates: Vec<String> = candidates
        .iter()
        .map(|c| c.trim().to_lowercase())
        .filter(|c| !c.is_empty() && seen.insert(c.clone()))
        .collect();
    if unique_candidates.is_empty() {
        return None;
    }

    let entries: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok().map(|de| de.path()))
        .filter(|p| p.is_file())
        .collect();

    for cand in &unique_candidates {
        for path in &entries {
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let ext_lower = ext.to_lowercase();
            if !IMAGE_EXTENSIONS.contains(&ext_lower.as_str()) {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if stem.trim().to_lowercase() == *cand {
                let data = fs::read(path).ok()?;
                let mime = match ext_lower.as_str() {
                    "jpg" => "jpeg",
                    "svg" => "svg+xml",
                    other => other,
                };
                return Some(format!("data:image/{mime};base64,{}", BASE64.encode(&data)));
            }
        }
    }
    None
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SimpleActionResult {
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    full_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveBackupParams {
    folder_path: String,
    filename: String,
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveExportedFileParams {
    default_filename: String,
    filter_name: String,
    extensions: Vec<String>,
    #[serde(default)]
    text_content: Option<String>,
    #[serde(default)]
    base64_content: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveExportedResult {
    saved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    full_path: Option<String>,
}

#[tauri::command]
async fn select_directory() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .pick_folder()
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
fn open_external_url(url: String) -> SimpleActionResult {
    let trimmed = url.trim();
    if trimmed.starts_with("http:")
        || trimmed.starts_with("https:")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with("tel:")
    {
        match open::that(trimmed) {
            Ok(_) => SimpleActionResult {
                success: true,
                full_path: None,
                error: None,
            },
            Err(e) => SimpleActionResult {
                success: false,
                full_path: None,
                error: Some(e.to_string()),
            },
        }
    } else {
        SimpleActionResult {
            success: false,
            full_path: None,
            error: Some("URL no válida".to_string()),
        }
    }
}

#[tauri::command]
async fn get_user_photo(folder_path: String, dni: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = dni.trim();
        if folder_path.trim().is_empty() || raw.is_empty() {
            return None;
        }
        let clean: String = raw.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
        let no_spaces: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
        find_image_as_data_url(&folder_path, &[raw.to_string(), clean, no_spaces])
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
async fn get_registro_imagen(folder_path: String, inventarios: Vec<String>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        if folder_path.trim().is_empty() || inventarios.is_empty() {
            return None;
        }
        let mut candidates = Vec::new();
        for inv in &inventarios {
            let raw = inv.trim();
            if raw.is_empty() {
                continue;
            }
            candidates.push(raw.to_string());
            let clean: String = raw.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            if !clean.is_empty() && clean != raw {
                candidates.push(clean);
            }
            let no_zeros = raw.trim_start_matches('0');
            if !no_zeros.is_empty() && no_zeros != raw {
                candidates.push(no_zeros.to_string());
            }
        }
        find_image_as_data_url(&folder_path, &candidates)
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
async fn save_backup_file(params: SaveBackupParams) -> SimpleActionResult {
    tauri::async_runtime::spawn_blocking(move || {
        let folder = params.folder_path.trim();
        let filename = params.filename.trim();
        if folder.is_empty() || filename.is_empty() {
            return SimpleActionResult {
                success: false,
                full_path: None,
                error: Some("Parámetros inválidos".to_string()),
            };
        }
        let dir = PathBuf::from(folder);
        if let Err(e) = fs::create_dir_all(&dir) {
            return SimpleActionResult {
                success: false,
                full_path: None,
                error: Some(e.to_string()),
            };
        }
        let full = dir.join(filename);
        match fs::write(&full, params.content.as_bytes()) {
            Ok(_) => SimpleActionResult {
                success: true,
                full_path: Some(full.to_string_lossy().into_owned()),
                error: None,
            },
            Err(e) => SimpleActionResult {
                success: false,
                full_path: None,
                error: Some(e.to_string()),
            },
        }
    })
    .await
    .unwrap_or(SimpleActionResult {
        success: false,
        full_path: None,
        error: Some("Error interno al guardar respaldo".to_string()),
    })
}

#[tauri::command]
async fn save_exported_file(params: SaveExportedFileParams) -> Result<SaveExportedResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ext_refs: Vec<&str> = params.extensions.iter().map(|s| s.as_str()).collect();
        let mut dialog = rfd::FileDialog::new().set_file_name(&params.default_filename);
        if !ext_refs.is_empty() {
            dialog = dialog.add_filter(&params.filter_name, &ext_refs);
        }
        let Some(target_path) = dialog.save_file() else {
            return Ok(SaveExportedResult {
                saved: false,
                full_path: None,
            });
        };

        if let Some(b64) = params.base64_content {
            let bytes = BASE64
                .decode(b64.as_bytes())
                .map_err(|e| format!("Error decodificando contenido binario: {e}"))?;
            fs::write(&target_path, bytes)
                .map_err(|e| format!("No se pudo escribir el archivo: {e}"))?;
        } else if let Some(txt) = params.text_content {
            fs::write(&target_path, txt.as_bytes())
                .map_err(|e| format!("No se pudo escribir el archivo: {e}"))?;
        }

        Ok(SaveExportedResult {
            saved: true,
            full_path: Some(target_path.to_string_lossy().into_owned()),
        })
    })
    .await
    .map_err(|e| format!("Error en tarea de guardado: {e}"))?
}

#[tauri::command]
async fn z3950_test_connection(server: Z3950ServerInput) -> Z3950TestResult {
    tauri::async_runtime::spawn_blocking(move || test_z3950_connection(&server))
        .await
        .unwrap_or(Z3950TestResult {
            success: false,
            latency_ms: 0,
            server_info: None,
            error: Some("Error interno al ejecutar prueba Z39.50.".to_string()),
        })
}

#[tauri::command]
async fn z3950_search(params: Z3950SearchParams) -> Z3950SearchResult {
    let start = params.start.unwrap_or(1);
    tauri::async_runtime::spawn_blocking(move || search_z3950(params))
        .await
        .unwrap_or(Z3950SearchResult {
            success: false,
            total_count: 0,
            returned_count: 0,
            start,
            records: Vec::new(),
            latency_ms: 0,
            error: Some("Error interno al ejecutar búsqueda Z39.50.".to_string()),
        })
}

#[tauri::command]
async fn db_read_all(
    app: tauri::AppHandle,
    lock: tauri::State<'_, DbLock>,
) -> Result<HashMap<String, Option<String>>, String> {
    let mutex = Arc::clone(&lock.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = mutex
            .lock()
            .map_err(|_| "Error de bloqueo al leer la base de datos".to_string())?;
        let mut map = HashMap::with_capacity(DB_COLLECTIONS.len());
        for &col in DB_COLLECTIONS {
            let path = resolve_collection_path(&app, col)?;
            if path.is_file() {
                let content = fs::read_to_string(&path)
                    .map_err(|e| format!("No se pudo leer {col}.json: {e}"))?;
                map.insert(col.to_string(), Some(content));
            } else {
                map.insert(col.to_string(), None);
            }
        }
        Ok(map)
    })
    .await
    .map_err(|e| format!("Error interno al leer datos: {e}"))?
}

fn write_collection_atomic(
    app: &tauri::AppHandle,
    collection: &str,
    content: &str,
) -> Result<(), String> {
    let target_path = resolve_collection_path(app, collection)?;
    let tmp_path = target_path.with_extension("json.tmp");
    {
        let mut file = fs::File::create(&tmp_path)
            .map_err(|e| format!("No se pudo crear archivo temporal para {collection}: {e}"))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("No se pudo escribir en {collection}: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("No se pudo sincronizar disco para {collection}: {e}"))?;
    }

    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(&tmp_path, &target_path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(15));
                }
            }
        }
    }
    let _ = fs::remove_file(&tmp_path);
    Err(format!(
        "No se pudo guardar {collection}.json: {}",
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

#[tauri::command]
async fn db_write_collection(
    app: tauri::AppHandle,
    lock: tauri::State<'_, DbLock>,
    collection: String,
    content: String,
) -> Result<(), String> {
    let mutex = Arc::clone(&lock.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = mutex
            .lock()
            .map_err(|_| "Error de bloqueo al escribir la base de datos".to_string())?;
        write_collection_atomic(&app, &collection, &content)
    })
    .await
    .map_err(|e| format!("Error interno al guardar datos: {e}"))?
}

#[tauri::command]
async fn db_migrate_from_electron(
    app: tauri::AppHandle,
    lock: tauri::State<'_, DbLock>,
) -> Result<Option<HashMap<String, String>>, String> {
    let mutex = Arc::clone(&lock.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = mutex
            .lock()
            .map_err(|_| "Error de bloqueo al migrar datos de Electron".to_string())?;

        // Si ya existe recursos.json en Tauri, nunca sobrescribir
        let recursos_path = resolve_collection_path(&app, "recursos")?;
        if recursos_path.is_file() {
            return Ok(None);
        }

        for candidate in electron_migration::candidate_electron_leveldb_dirs(&app) {
            if !candidate.is_dir() {
                continue;
            }
            match electron_migration::read_electron_leveldb(&candidate) {
                Ok(Some(migrated)) => {
                    for (col, content) in &migrated {
                        if DB_COLLECTIONS.contains(&col.as_str()) {
                            write_collection_atomic(&app, col, content)?;
                        }
                    }
                    return Ok(Some(migrated));
                }
                Ok(None) => continue,
                Err(_) => continue,
            }
        }

        Ok(None)
    })
    .await
    .map_err(|e| format!("Error interno al migrar datos de Electron: {e}"))?
}

#[tauri::command]
async fn db_delete_collection(
    app: tauri::AppHandle,
    lock: tauri::State<'_, DbLock>,
    collection: String,
) -> Result<(), String> {
    let mutex = Arc::clone(&lock.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = mutex
            .lock()
            .map_err(|_| "Error de bloqueo al eliminar colección".to_string())?;
        let target_path = resolve_collection_path(&app, &collection)?;
        if target_path.exists() {
            fs::remove_file(&target_path)
                .map_err(|e| format!("No se pudo eliminar {collection}.json: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Error interno al eliminar datos: {e}"))?
}

fn main() {
    tauri::Builder::default()
        .manage(DbLock(Arc::new(Mutex::new(()))))
        .invoke_handler(tauri::generate_handler![
            db_read_all,
            db_write_collection,
            db_delete_collection,
            db_migrate_from_electron,
            select_directory,
            open_external_url,
            get_user_photo,
            get_registro_imagen,
            save_backup_file,
            save_exported_file,
            z3950_test_connection,
            z3950_search,
        ])
        .run(tauri::generate_context!())
        .expect("Error al ejecutar la aplicación Tauri Auralib");
}
