import { Recurso, Usuario, Prestamo, Configuracion, EstadoRecurso, EstadoPrestamo, BackupData, TipoResponsabilidad } from '../types';
import { CURRENT_SEED_VERSION, RECURSOS_SEMILLA, USUARIOS_SEMILLA, PRESTAMOS_SEMILLA, INDICES_SEMILLA } from './seedData';
import { normalizarTexto } from '../utils/textUtils';
import { desktopBridge } from './desktopBridge';

/**
 * SERVICIO DE BASE DE DATOS LOCAL
 * - En escritorio (Tauri): archivos JSON atómicos en app_data_dir gestionados desde Rust,
 *   con caché en memoria y migración automática única desde localStorage si existían datos previos.
 * - En navegador (desarrollo): fallback a localStorage.
 */

const esCollator = new Intl.Collator('es');

type CollectionKey =
  | 'recursos'
  | 'usuarios'
  | 'prestamos'
  | 'autoridades'
  | 'autoridades_tipos'
  | 'indices'
  | 'config';

const STORAGE_KEYS = {
  RECURSOS: 'recursos' as CollectionKey,
  USUARIOS: 'usuarios' as CollectionKey,
  PRESTAMOS: 'prestamos' as CollectionKey,
  AUTORIDADES: 'autoridades' as CollectionKey,
  AUTORIDADES_TIPOS: 'autoridades_tipos' as CollectionKey,
  INDICES: 'indices' as CollectionKey,
  CONFIG: 'config' as CollectionKey
};

const ALL_COLLECTIONS: CollectionKey[] = [
  STORAGE_KEYS.RECURSOS,
  STORAGE_KEYS.USUARIOS,
  STORAGE_KEYS.PRESTAMOS,
  STORAGE_KEYS.AUTORIDADES,
  STORAGE_KEYS.AUTORIDADES_TIPOS,
  STORAGE_KEYS.INDICES,
  STORAGE_KEYS.CONFIG
];

const LEGACY_LOCALSTORAGE_KEYS: Record<CollectionKey, string> = {
  recursos: 'sigb_recursos',
  usuarios: 'sigb_usuarios',
  prestamos: 'sigb_prestamos',
  autoridades: 'sigb_autoridades',
  autoridades_tipos: 'sigb_autoridades_tipos',
  indices: 'sigb_indices',
  config: 'sigb_config'
};

const SEED_VERSION_KEY = 'sigb_seed_version';

const memoryCache = new Map<CollectionKey, string | null>();
let initPromise: Promise<void> | null = null;

const readRaw = (key: CollectionKey): string | null => {
  if (desktopBridge.isDesktop()) {
    return memoryCache.get(key) ?? null;
  }
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return null;
  return localStorage.getItem(LEGACY_LOCALSTORAGE_KEYS[key]);
};

const writeRaw = async (key: CollectionKey, jsonContent: string): Promise<void> => {
  if (desktopBridge.isDesktop()) {
    memoryCache.set(key, jsonContent);
    await desktopBridge.dbWriteCollection(key, jsonContent);
    return;
  }
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    localStorage.setItem(LEGACY_LOCALSTORAGE_KEYS[key], jsonContent);
  }
};

const removeRaw = async (key: CollectionKey): Promise<void> => {
  if (desktopBridge.isDesktop()) {
    memoryCache.set(key, null);
    await desktopBridge.dbDeleteCollection(key);
    return;
  }
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    localStorage.removeItem(LEGACY_LOCALSTORAGE_KEYS[key]);
  }
};

// Poblar catálogo de demostración inicial
const populateSeedData = async (): Promise<void> => {
  await writeRaw(STORAGE_KEYS.RECURSOS, JSON.stringify(RECURSOS_SEMILLA, null, 2));
  await writeRaw(STORAGE_KEYS.USUARIOS, JSON.stringify(USUARIOS_SEMILLA, null, 2));
  await writeRaw(STORAGE_KEYS.PRESTAMOS, JSON.stringify(PRESTAMOS_SEMILLA, null, 2));
  await writeRaw(STORAGE_KEYS.INDICES, JSON.stringify(INDICES_SEMILLA, null, 2));

  const autoresSemilla = Array.from(new Set(RECURSOS_SEMILLA.flatMap(r => {
    const list: string[] = [];
    if (r.responsabilidad_principal?.nombre) {
      list.push(r.responsabilidad_principal.nombre.trim());
    }
    if (r.responsabilidad_secundaria) {
      r.responsabilidad_secundaria.forEach(sec => {
        if (sec.nombre) list.push(sec.nombre.trim());
      });
    }
    return list;
  }))).filter(Boolean).sort(esCollator.compare);
  await writeRaw(STORAGE_KEYS.AUTORIDADES, JSON.stringify(autoresSemilla, null, 2));

  const seedTypesMap: Record<string, TipoResponsabilidad> = {};
  RECURSOS_SEMILLA.forEach(r => {
    if (r.responsabilidad_principal?.nombre) {
      seedTypesMap[r.responsabilidad_principal.nombre.toLowerCase().trim()] = r.responsabilidad_principal.tipo || 'AUTOR';
    }
    if (r.responsabilidad_secundaria) {
      r.responsabilidad_secundaria.forEach(sec => {
        if (sec.nombre) {
          seedTypesMap[sec.nombre.toLowerCase().trim()] = sec.tipo || 'AUTOR';
        }
      });
    }
  });
  await writeRaw(STORAGE_KEYS.AUTORIDADES_TIPOS, JSON.stringify(seedTypesMap, null, 2));

  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    localStorage.setItem(SEED_VERSION_KEY, CURRENT_SEED_VERSION);
  }
};

const initializeStorage = async (): Promise<void> => {
  if (typeof window === 'undefined') return;

  if (desktopBridge.isDesktop()) {
    const diskData = await desktopBridge.dbReadAll();
    for (const col of ALL_COLLECTIONS) {
      memoryCache.set(col, diskData[col] ?? null);
    }

    const rawRecursos = memoryCache.get(STORAGE_KEYS.RECURSOS) ?? null;
    if (rawRecursos !== null) {
      try {
        JSON.parse(rawRecursos);
        return;
      } catch {
        console.warn('Datos en disco no válidos, se procederá a restaurar estructura inicial.');
      }
    } else {
      // 1. Migración automática desde Auralib 1.3.0 (Electron LevelDB en Roaming/Auralib/Local Storage/leveldb)
      try {
        const electronData = await desktopBridge.dbMigrateFromElectron();
        if (electronData && electronData.recursos) {
          for (const col of ALL_COLLECTIONS) {
            if (col in electronData) {
              memoryCache.set(col, electronData[col]);
            }
          }
          console.info('[Auralib] Datos migrados automáticamente desde Auralib 1.3.0 (Electron).');
          return;
        }
      } catch (err) {
        console.warn('No se pudieron migrar datos previos de Electron:', err);
      }

      // 2. Migración automática si el usuario tenía datos previos en localStorage de WebView2/Tauri
      if (typeof localStorage !== 'undefined') {
        const legacyRecursos = localStorage.getItem(LEGACY_LOCALSTORAGE_KEYS.recursos);
        if (legacyRecursos !== null) {
          try {
            JSON.parse(legacyRecursos);
            for (const col of ALL_COLLECTIONS) {
              const legacyVal = localStorage.getItem(LEGACY_LOCALSTORAGE_KEYS[col]);
              if (legacyVal !== null) {
                await writeRaw(col, legacyVal);
              }
            }
            return;
          } catch {
            console.warn('Datos previos de localStorage no válidos, se cargará estructura inicial.');
          }
        }
      }
    }

    await populateSeedData();
    return;
  }

  // Fallback navegador
  const rawRecursos = readRaw(STORAGE_KEYS.RECURSOS);
  if (rawRecursos !== null) {
    try {
      JSON.parse(rawRecursos);
      return;
    } catch {
      console.warn('Datos locales no válidos, se procederá a restaurar estructura inicial.');
    }
  }
  await populateSeedData();
};

const ensureInitialized = (): Promise<void> => {
  if (!initPromise) {
    initPromise = initializeStorage().catch(err => {
      console.error('Error inicializando almacenamiento de Auralib:', err);
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
};

void ensureInitialized();

// Helpers de lectura y escritura de colecciones
const getList = <T>(key: CollectionKey): T[] => {
  const rawData = readRaw(key);
  if (!rawData) return [];
  try {
    const list = JSON.parse(rawData);
    if (!Array.isArray(list)) return [];
    if (key === STORAGE_KEYS.USUARIOS) {
      return list.map((u: any) => {
        if (u && u.curso_rol && !u.rol) {
          const { curso_rol, ...rest } = u;
          return { ...rest, rol: curso_rol };
        }
        return u;
      }) as T[];
    }
    return list as T[];
  } catch (error) {
    console.error('Error al parsear colección:', key, error);
    return [];
  }
};

const ORDEN_CAMPOS_RECURSO: (keyof Recurso)[] = [
  'id',
  'tipo_material',
  'titulo',
  'mencion_responsabilidad',
  'variante_titulo',
  'titulo_uniforme',
  'titulo_clave',
  'responsabilidad_principal',
  'responsabilidad_secundaria',
  'lugar_publicacion',
  'editor',
  'fecha',
  'edicion',
  'extension',
  'otros_detalles_fisicos',
  'dimensiones',
  'material_complementario',
  'frecuencia',
  'volumen_numero',
  'existencias',
  'escala',
  'proyeccion',
  'coordenadas',
  'soporte_fisico',
  'color',
  'formato_audio',
  'duracion',
  'detalles_reproduccion',
  'instrumentacion',
  'clave_tono',
  'formato_video',
  'sistema_grabacion',
  'descripcion_objeto',
  'dimensiones_3d',
  'tesis',
  'coleccion',
  'notas',
  'contenido',
  'numero_normalizado',
  'numero_nomalizado',
  'url_recurso',
  'temas',
  'ejemplares'
];

// Reordena las propiedades de un registro bibliográfico según la estructura lógica (MARC21 / RCAA2)
const ordenarCamposRecurso = (recurso: Recurso): Recurso => {
  const ordenado: Record<string, any> = {};
  const origen = recurso as Record<string, any>;

  for (const key of ORDEN_CAMPOS_RECURSO) {
    if (key in origen && origen[key] !== undefined) {
      ordenado[key] = origen[key];
    }
  }

  // Conservar cualquier propiedad adicional no listada por compatibilidad
  for (const key of Object.keys(origen)) {
    if (!(key in ordenado) && origen[key] !== undefined) {
      ordenado[key] = origen[key];
    }
  }

  return ordenado as Recurso;
};

const saveList = async (key: CollectionKey, data: any[]): Promise<void> => {
  await writeRaw(key, JSON.stringify(data, null, 2));
};

// Helpers para tipos de autoridades ('AUTOR', 'CORPORATIVA', 'GEOGRAFICA')
const getAuthorityTypesMap = (): Record<string, TipoResponsabilidad> => {
  try {
    const raw = readRaw(STORAGE_KEYS.AUTORIDADES_TIPOS);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
};

const saveAuthorityTypesMap = async (map: Record<string, TipoResponsabilidad>): Promise<void> => {
  await writeRaw(STORAGE_KEYS.AUTORIDADES_TIPOS, JSON.stringify(map, null, 2));
};

// Actualización en lote de autoridades y términos de indización al guardar uno o varios recursos
const registrarAutoresYTemas = async (recursos: Partial<Recurso>[]) => {
  if (recursos.length === 0) return;

  // 1. Temas de indización (solo reescribir si hay términos nuevos)
  const indicesActuales = getList<string>(STORAGE_KEYS.INDICES);
  const setIndices = new Set(indicesActuales);
  let indicesCambiaron = false;

  for (const recurso of recursos) {
    if (!recurso.temas) continue;
    for (const tema of recurso.temas) {
      const normalized = tema.toUpperCase().trim();
      if (normalized && !setIndices.has(normalized)) {
        setIndices.add(normalized);
        indicesCambiaron = true;
      }
    }
  }

  if (indicesCambiaron) {
    await saveList(STORAGE_KEYS.INDICES, Array.from(setIndices).sort(esCollator.compare));
  }

  // 2. Autoridades de autores y sus tipos (solo reescribir si hay cambios)
  const autores: { nombre: string; tipo: TipoResponsabilidad }[] = [];
  for (const recurso of recursos) {
    if (recurso.responsabilidad_principal?.nombre) {
      autores.push({
        nombre: recurso.responsabilidad_principal.nombre.trim(),
        tipo: recurso.responsabilidad_principal.tipo || 'AUTOR'
      });
    }
    if (recurso.responsabilidad_secundaria) {
      for (const sec of recurso.responsabilidad_secundaria) {
        if (sec.nombre) {
          autores.push({
            nombre: sec.nombre.trim(),
            tipo: sec.tipo || 'AUTOR'
          });
        }
      }
    }
  }

  if (autores.length > 0) {
    const autoresActuales = await dbService.listarAutoridades();
    const lowerActuales = new Set(autoresActuales.map(a => a.toLowerCase().trim()));
    const nuevosAutores = [...autoresActuales];
    const typesMap = getAuthorityTypesMap();
    let autoridadesCambiaron = false;
    let tiposCambiaron = false;

    for (const a of autores) {
      if (!a.nombre) continue;
      const norm = a.nombre.toLowerCase().trim();
      if (!lowerActuales.has(norm)) {
        nuevosAutores.push(a.nombre);
        lowerActuales.add(norm);
        autoridadesCambiaron = true;
      }
      if (typesMap[norm] !== a.tipo) {
        typesMap[norm] = a.tipo;
        tiposCambiaron = true;
      }
    }

    if (autoridadesCambiaron) {
      await saveList(STORAGE_KEYS.AUTORIDADES, nuevosAutores.sort(esCollator.compare));
    }
    if (tiposCambiaron) {
      await saveAuthorityTypesMap(typesMap);
    }
  }
};

export const dbService = {
  // --- SISTEMA Y BACKUP ---
  resetearBaseDeDatos: async (): Promise<void> => {
    await ensureInitialized();
    for (const col of ALL_COLLECTIONS) {
      await removeRaw(col);
    }
    await populateSeedData();
  },

  vaciarBaseDeDatos: async (): Promise<void> => {
    await ensureInitialized();
    await saveList(STORAGE_KEYS.RECURSOS, []);
    await saveList(STORAGE_KEYS.USUARIOS, []);
    await saveList(STORAGE_KEYS.PRESTAMOS, []);
    await saveList(STORAGE_KEYS.INDICES, []);
    await saveList(STORAGE_KEYS.AUTORIDADES, []);
    await saveAuthorityTypesMap({});

    const defaultConfig: Configuracion = {
      nombre_biblioteca: '',
      dias_prestamo: 7
    };
    await writeRaw(STORAGE_KEYS.CONFIG, JSON.stringify(defaultConfig, null, 2));
    if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      localStorage.setItem(SEED_VERSION_KEY, CURRENT_SEED_VERSION);
    }
  },

  getConfig: async (): Promise<Configuracion> => {
    await ensureInitialized();
    try {
      const raw = readRaw(STORAGE_KEYS.CONFIG);
      if (!raw) return { nombre_biblioteca: '', dias_prestamo: 7 };
      return JSON.parse(raw);
    } catch {
      return { nombre_biblioteca: '', dias_prestamo: 7 };
    }
  },

  saveConfig: async (config: Configuracion): Promise<void> => {
    await ensureInitialized();
    await writeRaw(STORAGE_KEYS.CONFIG, JSON.stringify(config, null, 2));
  },

  exportarDatos: async (): Promise<BackupData> => {
    await ensureInitialized();
    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS).map(ordenarCamposRecurso);
    return {
      recursos,
      usuarios: getList<Usuario>(STORAGE_KEYS.USUARIOS),
      prestamos: getList<Prestamo>(STORAGE_KEYS.PRESTAMOS),
      indices: getList<string>(STORAGE_KEYS.INDICES),
      autoridades: await dbService.listarAutoridades(),
      autoridades_tipos: await dbService.obtenerTiposAutoridades(recursos),
      config: await dbService.getConfig(),
      timestamp: new Date().toISOString()
    };
  },

  importarDatos: async (data: BackupData): Promise<void> => {
    await ensureInitialized();
    if (!data.recursos || !data.usuarios) throw new Error('Formato de backup inválido');

    const recursosOrdenados = data.recursos.map(ordenarCamposRecurso);
    await saveList(STORAGE_KEYS.RECURSOS, recursosOrdenados);
    await saveList(STORAGE_KEYS.USUARIOS, data.usuarios);
    await saveList(STORAGE_KEYS.PRESTAMOS, data.prestamos || []);
    await saveList(STORAGE_KEYS.INDICES, data.indices || []);

    if (Array.isArray(data.autoridades)) {
      await saveList(STORAGE_KEYS.AUTORIDADES, data.autoridades);
    } else {
      await removeRaw(STORAGE_KEYS.AUTORIDADES);
      await dbService.listarAutoridades();
    }

    if (data.autoridades_tipos && typeof data.autoridades_tipos === 'object') {
      await saveAuthorityTypesMap(data.autoridades_tipos);
    } else {
      await saveAuthorityTypesMap({});
      await dbService.obtenerTiposAutoridades(recursosOrdenados);
    }

    await writeRaw(
      STORAGE_KEYS.CONFIG,
      JSON.stringify(data.config || { nombre_biblioteca: '', dias_prestamo: 7 }, null, 2)
    );
    if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      localStorage.setItem(SEED_VERSION_KEY, CURRENT_SEED_VERSION);
    }
  },

  verificarYEjecutarBackupAutomatico: async (forzar: boolean = false): Promise<{ ejecutado: boolean; mensaje?: string }> => {
    await ensureInitialized();
    const config = await dbService.getConfig();
    if (!config.backup_auto_habilitado && !forzar) {
      return { ejecutado: false };
    }

    const diasIntervalo = config.backup_intervalo_dias || 7;
    const ultimaFechaStr = config.ultimo_backup_fecha;

    let correspondeBackup = false;
    if (forzar || !ultimaFechaStr) {
      correspondeBackup = true;
    } else {
      const ultimaFecha = new Date(ultimaFechaStr);
      const ahora = new Date();
      const diferenciaMs = ahora.getTime() - ultimaFecha.getTime();
      const diasPasados = diferenciaMs / (1000 * 60 * 60 * 24);
      if (diasPasados >= diasIntervalo) {
        correspondeBackup = true;
      }
    }

    if (!correspondeBackup) {
      return { ejecutado: false };
    }

    const backupData = await dbService.exportarDatos();
    const fechaHoyStr = new Date().toISOString().slice(0, 10);
    const nombreArchivo = `auralib_backup_auto_${fechaHoyStr}.json`;
    const jsonContent = JSON.stringify(backupData, null, 2);

    const isDesktop = desktopBridge.isDesktop();

    if (isDesktop && config.backup_dir) {
      try {
        const res = await desktopBridge.saveBackupFile({
          folderPath: config.backup_dir,
          filename: nombreArchivo,
          content: jsonContent
        });

        if (res && res.success) {
          config.ultimo_backup_fecha = new Date().toISOString();
          await dbService.saveConfig(config);
          return { ejecutado: true, mensaje: `Copia de seguridad guardada en: ${res.fullPath}` };
        } else {
          console.warn('Error al guardar respaldo automático en Tauri:', res?.error);
          return { ejecutado: false, mensaje: res?.error || 'No se pudo guardar el archivo de respaldo.' };
        }
      } catch (err: any) {
        console.error('Excepción guardando respaldo automático en Tauri:', err);
        return { ejecutado: false, mensaje: err.message };
      }
    } else if (!isDesktop && (config.backup_auto_habilitado || forzar)) {
      const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(jsonContent);
      const downloadAnchorNode = document.createElement('a');
      downloadAnchorNode.setAttribute('href', dataStr);
      downloadAnchorNode.setAttribute('download', nombreArchivo);
      document.body.appendChild(downloadAnchorNode);
      downloadAnchorNode.click();
      downloadAnchorNode.remove();

      config.ultimo_backup_fecha = new Date().toISOString();
      await dbService.saveConfig(config);
      return { ejecutado: true, mensaje: `Copia de seguridad descargada: ${nombreArchivo}` };
    }

    return { ejecutado: false };
  },

  // --- USUARIOS ---
  buscarUsuarioPorDNI: async (dni: string): Promise<Usuario | undefined> => {
    await ensureInitialized();
    const usuarios = getList<Usuario>(STORAGE_KEYS.USUARIOS);
    return usuarios.find(u => u.dni === dni);
  },

  buscarUsuarios: async (termino: string): Promise<Usuario[]> => {
    await ensureInitialized();
    const usuarios = getList<Usuario>(STORAGE_KEYS.USUARIOS);
    if (!termino) return [];
    const t = normalizarTexto(termino);

    return usuarios.filter(u =>
      normalizarTexto(u.dni).includes(t) ||
      normalizarTexto(u.nombre).includes(t) ||
      normalizarTexto(u.apellido).includes(t)
    );
  },

  crearUsuario: async (usuario: Omit<Usuario, 'id'>): Promise<Usuario> => {
    await ensureInitialized();
    const usuarios = getList<Usuario>(STORAGE_KEYS.USUARIOS);
    const newId = (Math.max(...usuarios.map(u => u.id), 0) || 0) + 1;
    const nuevo = { id: newId, ...usuario };
    usuarios.push(nuevo);
    await saveList(STORAGE_KEYS.USUARIOS, usuarios);
    return nuevo;
  },

  crearUsuariosMasivo: async (nuevosUsuarios: Omit<Usuario, 'id'>[]): Promise<void> => {
    await ensureInitialized();
    const usuarios = getList<Usuario>(STORAGE_KEYS.USUARIOS);
    let currentId = (Math.max(...usuarios.map(u => u.id), 0) || 0) + 1;

    for (const u of nuevosUsuarios) {
      usuarios.push({ id: currentId++, ...u });
    }

    await saveList(STORAGE_KEYS.USUARIOS, usuarios);
  },

  actualizarUsuario: async (usuario: Usuario): Promise<void> => {
    await ensureInitialized();
    const usuarios = getList<Usuario>(STORAGE_KEYS.USUARIOS);
    const index = usuarios.findIndex(u => u.id === usuario.id);
    if (index !== -1) {
      usuarios[index] = usuario;
      await saveList(STORAGE_KEYS.USUARIOS, usuarios);
    }
  },

  eliminarUsuario: async (id: number): Promise<void> => {
    await ensureInitialized();
    const prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    // Usar igualdad flexible (==) para manejar posibles discrepancias de tipo string/number
    const tienePendientes = prestamos.some(p => p.usuario_id == id && p.estado === EstadoPrestamo.ACTIVO);

    if (tienePendientes) {
      throw new Error('No se puede eliminar el usuario porque tiene libros pendientes de devolución.');
    }

    let usuarios = getList<Usuario>(STORAGE_KEYS.USUARIOS);
    const initialLength = usuarios.length;

    usuarios = usuarios.filter(u => u.id != id);

    if (usuarios.length === initialLength) {
      console.warn('Advertencia: No se encontró el usuario con ID ' + id + ' para eliminar.');
    }

    await saveList(STORAGE_KEYS.USUARIOS, usuarios);
  },

  listarUsuarios: async (): Promise<Usuario[]> => {
    await ensureInitialized();
    return getList<Usuario>(STORAGE_KEYS.USUARIOS);
  },

  // --- RECURSOS ---
  buscarRecursoPorInventario: async (inventario: string): Promise<{ recurso: Recurso; ejemplarIndex: number } | undefined> => {
    await ensureInitialized();
    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    for (let i = 0; i < recursos.length; i++) {
      const recurso = recursos[i];
      const ejemplarIndex = recurso.ejemplares.findIndex(e => e.inventario === inventario);
      if (ejemplarIndex !== -1) {
        return { recurso, ejemplarIndex };
      }
    }
    return undefined;
  },

  crearRecurso: async (recurso: Omit<Recurso, 'id'>): Promise<Recurso> => {
    await ensureInitialized();
    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const newId = (Math.max(...recursos.map(r => r.id), 0) || 0) + 1;
    const nuevo = ordenarCamposRecurso({ id: newId, ...recurso });
    recursos.push(nuevo);
    await saveList(STORAGE_KEYS.RECURSOS, recursos);

    await registrarAutoresYTemas([recurso]);

    return nuevo;
  },

  crearRecursosMasivo: async (nuevosRecursos: Omit<Recurso, 'id'>[]): Promise<Recurso[]> => {
    await ensureInitialized();
    if (nuevosRecursos.length === 0) return [];
    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    let nextId = (Math.max(...recursos.map(r => r.id), 0) || 0) + 1;

    const creados: Recurso[] = [];
    for (const rec of nuevosRecursos) {
      const nuevo = ordenarCamposRecurso({ id: nextId++, ...rec });
      recursos.push(nuevo);
      creados.push(nuevo);
    }

    await saveList(STORAGE_KEYS.RECURSOS, recursos);
    await registrarAutoresYTemas(nuevosRecursos);
    return creados;
  },

  actualizarRecurso: async (recurso: Recurso): Promise<void> => {
    await ensureInitialized();
    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const index = recursos.findIndex(r => r.id === recurso.id);
    if (index !== -1) {
      recursos[index] = ordenarCamposRecurso(recurso);
      await saveList(STORAGE_KEYS.RECURSOS, recursos);

      await registrarAutoresYTemas([recurso]);
      await dbService.depurarAutoridadesHuerfanas();
    }
  },

  listarRecursos: async (): Promise<Recurso[]> => {
    await ensureInitialized();
    return getList<Recurso>(STORAGE_KEYS.RECURSOS);
  },

  eliminarRecurso: async (id: number): Promise<void> => {
    await ensureInitialized();
    const prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    const tienePendientes = prestamos.some(p => p.recurso_id == id && (p.estado === EstadoPrestamo.ACTIVO || p.estado === EstadoPrestamo.VENCIDO));

    if (tienePendientes) {
      throw new Error('No se puede eliminar el recurso porque tiene ejemplares actualmente en préstamo.');
    }

    let recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    recursos = recursos.filter(r => r.id != id);
    await saveList(STORAGE_KEYS.RECURSOS, recursos);

    await dbService.depurarAutoridadesHuerfanas();
  },

  actualizarEstadoEjemplar: async (recursoId: number, inventario: string, estado: EstadoRecurso): Promise<void> => {
    await ensureInitialized();
    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const recursoIdx = recursos.findIndex(r => r.id === recursoId);
    if (recursoIdx >= 0) {
      const ejemplarIdx = recursos[recursoIdx].ejemplares.findIndex(e => e.inventario === inventario);
      if (ejemplarIdx >= 0) {
        recursos[recursoIdx].ejemplares[ejemplarIdx].estado = estado;
        await saveList(STORAGE_KEYS.RECURSOS, recursos);
      }
    }
  },

  // --- PRESTAMOS ---
  registrarPrestamo: async (usuarioId: number, recursoId: number, inventario: string, dias: number, fechaEstimadaISO?: string, fechaSalidaISO?: string): Promise<void> => {
    await ensureInitialized();
    const prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    const fechaSalida = fechaSalidaISO ? new Date(fechaSalidaISO) : new Date();
    let fechaEstimada: Date;
    if (fechaEstimadaISO) {
      fechaEstimada = new Date(fechaEstimadaISO);
    } else {
      fechaEstimada = new Date(fechaSalida);
      fechaEstimada.setDate(fechaSalida.getDate() + dias);
    }

    const nuevo: Prestamo = {
      id: (Math.max(...prestamos.map(p => p.id), 0) || 0) + 1,
      usuario_id: usuarioId,
      recurso_id: recursoId,
      inventario_ejemplar: inventario,
      fecha_salida: fechaSalida.toISOString(),
      fecha_devolucion_estimada: fechaEstimada.toISOString(),
      estado: EstadoPrestamo.ACTIVO
    };

    prestamos.push(nuevo);
    await saveList(STORAGE_KEYS.PRESTAMOS, prestamos);
    await dbService.actualizarEstadoEjemplar(recursoId, inventario, EstadoRecurso.PRESTADO);
  },

  devolverPrestamo: async (prestamoId: number): Promise<void> => {
    await ensureInitialized();
    const prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    const idx = prestamos.findIndex(p => p.id === prestamoId);
    if (idx >= 0) {
      prestamos[idx].estado = EstadoPrestamo.DEVUELTO;
      prestamos[idx].fecha_devolucion_real = new Date().toISOString();
      await saveList(STORAGE_KEYS.PRESTAMOS, prestamos);
      await dbService.actualizarEstadoEjemplar(prestamos[idx].recurso_id, prestamos[idx].inventario_ejemplar, EstadoRecurso.DISPONIBLE);
    }
  },

  renovarPrestamo: async (prestamoId: number, dias: number): Promise<void> => {
    await ensureInitialized();
    const prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    const idx = prestamos.findIndex(p => p.id === prestamoId);
    if (idx >= 0) {
      const nuevaFechaEstimada = new Date();
      nuevaFechaEstimada.setDate(nuevaFechaEstimada.getDate() + dias);

      prestamos[idx].fecha_devolucion_estimada = nuevaFechaEstimada.toISOString();
      prestamos[idx].estado = EstadoPrestamo.ACTIVO;

      await saveList(STORAGE_KEYS.PRESTAMOS, prestamos);
      await dbService.actualizarEstadoEjemplar(prestamos[idx].recurso_id, prestamos[idx].inventario_ejemplar, EstadoRecurso.PRESTADO);
    }
  },

  devolverPrestamoPorInventario: async (inventario: string): Promise<{
    titulo: string;
    usuario: string;
    usuarioId?: number;
    diasVencidos: number;
    otrosPrestamos: any[];
  }> => {
    await ensureInitialized();
    const prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    const prestamoActivo = prestamos.find(p => p.inventario_ejemplar === inventario && (p.estado === EstadoPrestamo.ACTIVO || p.estado === EstadoPrestamo.VENCIDO));

    if (!prestamoActivo) {
      throw new Error('No se encontró un préstamo activo para este inventario.');
    }

    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const usuarios = getList<Usuario>(STORAGE_KEYS.USUARIOS);

    const recurso = recursos.find(r => r.id === prestamoActivo.recurso_id);
    const usuario = usuarios.find(u => u.id === prestamoActivo.usuario_id);

    await dbService.devolverPrestamo(prestamoActivo.id);

    const hoy = new Date();
    const fechaEstimada = new Date(prestamoActivo.fecha_devolucion_estimada);
    const diffTime = hoy.getTime() - fechaEstimada.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    const otrosPrestamos = usuario ? await dbService.listarPrestamosActivos(usuario.id) : [];

    return {
      titulo: recurso?.titulo || 'Desconocido',
      usuario: usuario ? `${usuario.apellido}, ${usuario.nombre}` : 'Desconocido',
      usuarioId: usuario?.id,
      diasVencidos: diffDays > 0 ? diffDays : 0,
      otrosPrestamos
    };
  },

  listarPrestamosActivos: async (usuarioId?: number): Promise<Prestamo[]> => {
    await ensureInitialized();
    let prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    if (usuarioId) {
      prestamos = prestamos.filter(p => p.usuario_id === usuarioId);
    }
    prestamos = prestamos.filter(p => p.estado === EstadoPrestamo.ACTIVO || p.estado === EstadoPrestamo.VENCIDO);

    const usuariosById = new Map(getList<Usuario>(STORAGE_KEYS.USUARIOS).map(u => [u.id, u]));
    const recursosById = new Map(getList<Recurso>(STORAGE_KEYS.RECURSOS).map(r => [r.id, r]));

    return prestamos.map(p => {
      const recurso = recursosById.get(p.recurso_id);
      const usuario = usuariosById.get(p.usuario_id);
      const usuarioNombreCompleto = usuario ? `${usuario.nombre} ${usuario.apellido}` : 'Desconocido';
      return {
        ...p,
        usuario_nombre: usuarioNombreCompleto,
        usuario_dni: usuario?.dni,
        recurso_titulo: recurso?.titulo,
        libro_titulo: recurso?.titulo,
        libro_inventario: p.inventario_ejemplar,
        recurso_inventarios: recurso ? recurso.ejemplares.map(e => e.inventario) : [p.inventario_ejemplar]
      };
    });
  },

  obtenerHistorialPrestamos: async (usuarioId: number): Promise<Prestamo[]> => {
    await ensureInitialized();
    const prestamos = getList<Prestamo>(STORAGE_KEYS.PRESTAMOS);
    const usuariosById = new Map(getList<Usuario>(STORAGE_KEYS.USUARIOS).map(u => [u.id, u]));
    const recursosById = new Map(getList<Recurso>(STORAGE_KEYS.RECURSOS).map(r => [r.id, r]));

    return prestamos
      .filter(p => p.usuario_id === usuarioId)
      .map(p => {
        const recurso = recursosById.get(p.recurso_id);
        const usuario = usuariosById.get(p.usuario_id);
        return {
          ...p,
          usuario_nombre: usuario?.nombre,
          recurso_titulo: recurso?.titulo,
          libro_titulo: recurso?.titulo,
          recurso_inventarios: recurso ? recurso.ejemplares.map(e => e.inventario) : [p.inventario_ejemplar]
        };
      })
      .sort((a, b) => new Date(b.fecha_salida).getTime() - new Date(a.fecha_salida).getTime());
  },

  // --- INDIZACIÓN ---
  listarTerminosIndizacion: async (): Promise<string[]> => {
    await ensureInitialized();
    return getList<string>(STORAGE_KEYS.INDICES).sort(esCollator.compare);
  },

  eliminarTerminoIndizacion: async (termino: string): Promise<void> => {
    await ensureInitialized();
    const indices = getList<string>(STORAGE_KEYS.INDICES);
    const nuevosIndices = indices.filter(t => t.toUpperCase().trim() !== termino.toUpperCase().trim());
    await saveList(STORAGE_KEYS.INDICES, nuevosIndices);

    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const recursosActualizados = recursos.map(r => {
      if (r.temas && r.temas.length > 0) {
        return {
          ...r,
          temas: r.temas.filter(t => t.toUpperCase().trim() !== termino.toUpperCase().trim())
        };
      }
      return r;
    });
    await saveList(STORAGE_KEYS.RECURSOS, recursosActualizados);
  },

  actualizarTerminoIndizacion: async (terminoAnterior: string, nuevoTermino: string): Promise<void> => {
    await ensureInitialized();
    const anteriorNormalizado = terminoAnterior.toUpperCase().trim();
    const nuevoNormalizado = nuevoTermino.trim();
    if (!nuevoNormalizado) return;

    const indices = getList<string>(STORAGE_KEYS.INDICES);
    const nuevosIndices = indices.map(t => {
      if (t.toUpperCase().trim() === anteriorNormalizado) {
        return nuevoNormalizado;
      }
      return t;
    });

    const indicesUnicos = Array.from(new Set(nuevosIndices.map(t => t.trim()))).sort(esCollator.compare);
    await saveList(STORAGE_KEYS.INDICES, indicesUnicos);

    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const recursosActualizados = recursos.map(r => {
      if (r.temas && r.temas.length > 0) {
        const temasActualizados = r.temas.map(t => {
          if (t.toUpperCase().trim() === anteriorNormalizado) {
            return nuevoNormalizado;
          }
          return t;
        });
        const temasUnicos = Array.from(new Set(temasActualizados.map(t => t.trim())));
        return {
          ...r,
          temas: temasUnicos
        };
      }
      return r;
    });
    await saveList(STORAGE_KEYS.RECURSOS, recursosActualizados);
  },

  // --- CONTROL DE AUTORIDADES ---
  listarAutoridades: async (): Promise<string[]> => {
    await ensureInitialized();
    const rawData = readRaw(STORAGE_KEYS.AUTORIDADES);
    if (rawData === null) {
      const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
      const list = Array.from(new Set(recursos.flatMap(r => {
        const autores: string[] = [];
        if (r.responsabilidad_principal?.nombre) {
          autores.push(r.responsabilidad_principal.nombre.trim());
        }
        if (r.responsabilidad_secundaria) {
          r.responsabilidad_secundaria.forEach(sec => {
            if (sec.nombre) autores.push(sec.nombre.trim());
          });
        }
        return autores;
      }))).filter(Boolean).sort(esCollator.compare);
      await saveList(STORAGE_KEYS.AUTORIDADES, list);
      return list;
    }

    try {
      const parsed = JSON.parse(rawData);
      if (Array.isArray(parsed)) {
        const list = parsed.map((item: any) => {
          if (item && typeof item === 'object') {
            return (item.nombre || '').trim();
          }
          if (typeof item === 'string') {
            return item.trim();
          }
          return '';
        }).filter(Boolean);

        const cleanList = Array.from(new Set(list)).sort(esCollator.compare);
        if (parsed.some(item => item && typeof item === 'object')) {
          await saveList(STORAGE_KEYS.AUTORIDADES, cleanList);
        }
        return cleanList;
      }
    } catch (e) {
      console.error('Error parsing authorities list:', e);
    }
    return [];
  },

  obtenerTiposAutoridades: async (recursosExistentes?: Recurso[]): Promise<Record<string, TipoResponsabilidad>> => {
    await ensureInitialized();
    const typesMap = getAuthorityTypesMap();
    const recursos = recursosExistentes ?? getList<Recurso>(STORAGE_KEYS.RECURSOS);
    let changed = false;
    recursos.forEach(r => {
      if (r.responsabilidad_principal?.nombre) {
        const key = r.responsabilidad_principal.nombre.toLowerCase().trim();
        if (!typesMap[key]) {
          typesMap[key] = r.responsabilidad_principal.tipo || 'AUTOR';
          changed = true;
        }
      }
      if (r.responsabilidad_secundaria) {
        r.responsabilidad_secundaria.forEach(sec => {
          if (sec.nombre) {
            const key = sec.nombre.toLowerCase().trim();
            if (!typesMap[key]) {
              typesMap[key] = sec.tipo || 'AUTOR';
              changed = true;
            }
          }
        });
      }
    });
    if (changed) {
      await saveAuthorityTypesMap(typesMap);
    }
    return typesMap;
  },

  eliminarAutoridad: async (autor: string): Promise<void> => {
    await ensureInitialized();
    const autorNormalizado = autor.toLowerCase().trim();

    const autoridades = await dbService.listarAutoridades();
    const nuevasAutoridades = autoridades.filter(a => a.toLowerCase().trim() !== autorNormalizado);
    await saveList(STORAGE_KEYS.AUTORIDADES, nuevasAutoridades);

    const typesMap = getAuthorityTypesMap();
    delete typesMap[autorNormalizado];
    await saveAuthorityTypesMap(typesMap);

    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const recursosActualizados = recursos.map(r => {
      const principalModificada = { ...r.responsabilidad_principal };
      if (principalModificada.nombre && principalModificada.nombre.toLowerCase().trim() === autorNormalizado) {
        principalModificada.nombre = '';
      }

      let secundariasModificadas = r.responsabilidad_secundaria || [];
      secundariasModificadas = secundariasModificadas.filter(sec => {
        return sec.nombre && sec.nombre.toLowerCase().trim() !== autorNormalizado;
      });

      return {
        ...r,
        responsabilidad_principal: principalModificada,
        responsabilidad_secundaria: secundariasModificadas
      };
    });
    await saveList(STORAGE_KEYS.RECURSOS, recursosActualizados);
  },

  depurarAutoridadesHuerfanas: async (): Promise<string[]> => {
    await ensureInitialized();
    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const nombresUsados = new Set<string>();

    recursos.forEach(r => {
      if (r.responsabilidad_principal?.nombre) {
        const n = r.responsabilidad_principal.nombre.trim();
        if (n) nombresUsados.add(n.toLowerCase());
      }
      if (r.responsabilidad_secundaria && Array.isArray(r.responsabilidad_secundaria)) {
        r.responsabilidad_secundaria.forEach(sec => {
          if (sec && sec.nombre) {
            const n = sec.nombre.trim();
            if (n) nombresUsados.add(n.toLowerCase());
          }
        });
      }
    });

    const rawData = readRaw(STORAGE_KEYS.AUTORIDADES);
    let autoridades: string[] = [];
    if (rawData) {
      try {
        const parsed = JSON.parse(rawData);
        if (Array.isArray(parsed)) {
          autoridades = parsed.map((item: any) => typeof item === 'string' ? item.trim() : (item?.nombre || '').trim()).filter(Boolean);
        }
      } catch (e) {
        console.error('Error al leer autoridades para depuración:', e);
      }
    } else {
      autoridades = await dbService.listarAutoridades();
    }

    const autoridadesActivas = Array.from(new Set(
      autoridades.filter(a => nombresUsados.has(a.toLowerCase().trim()))
    )).sort(esCollator.compare);

    await saveList(STORAGE_KEYS.AUTORIDADES, autoridadesActivas);

    const typesMap = getAuthorityTypesMap();
    let typesChanged = false;
    Object.keys(typesMap).forEach(key => {
      if (!nombresUsados.has(key.toLowerCase().trim())) {
        delete typesMap[key];
        typesChanged = true;
      }
    });
    if (typesChanged) {
      await saveAuthorityTypesMap(typesMap);
    }

    return autoridadesActivas;
  },

  actualizarAutoridad: async (autorAnterior: string, nuevoAutor: string, nuevoTipo?: TipoResponsabilidad): Promise<void> => {
    await ensureInitialized();
    const anteriorNormalizado = autorAnterior.toLowerCase().trim();
    const nuevoTrimmed = nuevoAutor.trim();
    const nuevoNormalizado = nuevoTrimmed.toLowerCase();
    if (!nuevoTrimmed) return;

    const autoridades = await dbService.listarAutoridades();
    const nuevasAutoridades = autoridades.map(a => {
      if (a.toLowerCase().trim() === anteriorNormalizado) {
        return nuevoTrimmed;
      }
      return a;
    });
    const autoridadesUnicas = Array.from(new Set(nuevasAutoridades.map(a => a.trim()))).sort(esCollator.compare);
    await saveList(STORAGE_KEYS.AUTORIDADES, autoridadesUnicas);

    const typesMap = getAuthorityTypesMap();
    const tipoAnterior = typesMap[anteriorNormalizado] || 'AUTOR';
    const tipoFinal = nuevoTipo || tipoAnterior;
    delete typesMap[anteriorNormalizado];
    typesMap[nuevoNormalizado] = tipoFinal;
    await saveAuthorityTypesMap(typesMap);

    const recursos = getList<Recurso>(STORAGE_KEYS.RECURSOS);
    const recursosActualizados = recursos.map(r => {
      const principalModificada = { ...r.responsabilidad_principal };
      if (principalModificada.nombre && principalModificada.nombre.toLowerCase().trim() === anteriorNormalizado) {
        principalModificada.nombre = nuevoTrimmed;
        if (nuevoTipo) {
          principalModificada.tipo = nuevoTipo;
        }
      }

      let secundariasModificadas = r.responsabilidad_secundaria || [];
      secundariasModificadas = secundariasModificadas.map(sec => {
        if (sec.nombre && sec.nombre.toLowerCase().trim() === anteriorNormalizado) {
          return {
            ...sec,
            nombre: nuevoTrimmed,
            ...(nuevoTipo ? { tipo: nuevoTipo } : {})
          };
        }
        return sec;
      });

      return {
        ...r,
        responsabilidad_principal: principalModificada,
        responsabilidad_secundaria: secundariasModificadas
      };
    });
    await saveList(STORAGE_KEYS.RECURSOS, recursosActualizados);
  }
};
