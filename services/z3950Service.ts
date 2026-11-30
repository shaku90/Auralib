import {
  Recurso,
  Responsabilidad,
  Z3950ParsedRecord,
  Z3950SearchField,
  Z3950SearchResult,
  Z3950ServerConfig,
  Z3950TestResult,
} from '../types';
import { dbService } from './dbService';
import { cleanPunctuation, esAutorDuplicado } from '../utils/textUtils';
import {
  cleanMarcDimensiones,
  cleanMarcMaterialComplementario,
  cleanMarcOtrosDetallesFisicos,
  detectMarcMaterialType,
  formatMarcCorporate,
  formatMarcMeeting,
  formatMarcPerson,
} from '../utils/marcUtils';

/**
 * Parámetros oficiales publicados por la Biblioteca Nacional Mariano Moreno (BNMM):
 * https://www.bn.gov.ar/bibliotecarios/protocoloZ3950
 */
export const DEFAULT_BNMM_SERVER: Z3950ServerConfig = {
  id: 'bnmm-bna01',
  nombre: 'Biblioteca Nacional Mariano Moreno (BNMM)',
  host: '200.123.191.9',
  puerto: 9991,
  baseDatos: 'BNA01',
  usuario: 'Z39.50',
  clave: 'Z39.50',
  codificacion: 'UTF-8',
  sintaxis: 'MARC21',
  activo: true,
  esPredefinido: true,
};

export interface Z3950RecordSummary {
  title: string;
  author: string;
  publication: string;
  isbnIssn: string;
  edition: string;
  physicalDesc: string;
  materialType: string;
}

export interface Z3950LabeledField {
  label: string;
  values: string[];
}

function getFieldSubfields(
  record: Z3950ParsedRecord,
  tag: string
): Array<Record<string, string[]>> {
  return record.fields
    .filter(f => f.tag === tag)
    .map(f => {
      const map: Record<string, string[]> = {};
      if (f.subfields && f.subfields.length > 0) {
        for (const sf of f.subfields) {
          if (!map[sf.code]) map[sf.code] = [];
          map[sf.code].push(sf.value.trim());
        }
      } else if (f.raw) {
        map['_raw'] = [f.raw.trim()];
      }
      return map;
    });
}

function getFirstSubfield(
  record: Z3950ParsedRecord,
  tag: string,
  code: string
): string | undefined {
  const fields = getFieldSubfields(record, tag);
  for (const f of fields) {
    if (f[code] && f[code][0]) {
      return f[code][0];
    }
  }
  return undefined;
}

async function postZ3950Bridge<T>(
  endpoint: string,
  payload: unknown,
  buildFallback: (error: string) => T,
  defaultErrorMessage: string
): Promise<T> {
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return buildFallback('El servicio puente Z39.50 no está disponible en este entorno.');
    }
    return await response.json();
  } catch (err: any) {
    return buildFallback(err?.message || defaultErrorMessage);
  }
}

export const z3950Service = {
  isDesktopAvailable: (): boolean => {
    return typeof window !== 'undefined' && Boolean((window as any).electronAPI?.invoke);
  },

  getServers: async (): Promise<Z3950ServerConfig[]> => {
    const config = await dbService.getConfig();
    if (!Array.isArray(config.z3950_servers)) {
      const initial = [{ ...DEFAULT_BNMM_SERVER }];
      await dbService.saveConfig({ ...config, z3950_servers: initial });
      return initial;
    }
    return config.z3950_servers;
  },

  saveServers: async (servers: Z3950ServerConfig[]): Promise<Z3950ServerConfig[]> => {
    const config = await dbService.getConfig();
    await dbService.saveConfig({ ...config, z3950_servers: servers });
    return servers;
  },

  restoreBnmmDefault: async (): Promise<Z3950ServerConfig[]> => {
    const current = await z3950Service.getServers();
    const others = current.filter(
      s => s.id !== DEFAULT_BNMM_SERVER.id && !(s.host === DEFAULT_BNMM_SERVER.host && s.baseDatos === DEFAULT_BNMM_SERVER.baseDatos)
    );
    const updated = [{ ...DEFAULT_BNMM_SERVER }, ...others];
    return await z3950Service.saveServers(updated);
  },

  testConnection: async (server: Z3950ServerConfig): Promise<Z3950TestResult> => {
    if (z3950Service.isDesktopAvailable()) {
      return await (window as any).electronAPI.invoke('z3950-test-connection', server);
    }

    return postZ3950Bridge<Z3950TestResult>(
      '/api/z3950/test',
      server,
      error => ({ success: false, latencyMs: 0, error }),
      'No se pudo conectar con el servidor Z39.50 desde el navegador.'
    );
  },

  search: async (params: {
    server: Z3950ServerConfig;
    query: string;
    field: Z3950SearchField;
    start?: number;
    count?: number;
  }): Promise<Z3950SearchResult> => {
    if (z3950Service.isDesktopAvailable()) {
      return await (window as any).electronAPI.invoke('z3950-search', params);
    }

    return postZ3950Bridge<Z3950SearchResult>(
      '/api/z3950/search',
      params,
      error => ({
        success: false,
        totalCount: 0,
        returnedCount: 0,
        start: params.start || 1,
        records: [],
        latencyMs: 0,
        error,
      }),
      'No se pudo realizar la búsqueda Z39.50 desde el navegador.'
    );
  },

  /**
   * Convierte un registro MARC21 obtenido por Z39.50 en un borrador para el formulario de Catálogo.
   * Por requerimiento, NO importa inventarios locales ni ubicación / clasificación CDU/CDD.
   */
  marcRecordToCatalogData: (record: Z3950ParsedRecord): Omit<Recurso, 'id'> => {
    const f245 = getFieldSubfields(record, '245')[0];
    const gmd = f245?.['h']?.[0] || '';
    const f300 = getFieldSubfields(record, '300')[0];
    const physicalDesc = f300 ? Object.values(f300).flat().join(' ') : '';

    // 1. Detectar tipo de material desde Leader (pos 6 y 7), GMD (245 $h) y campos de seriadas
    const hasSerialIndicators = Boolean(
      getFirstSubfield(record, '222', 'a') ||
      getFirstSubfield(record, '022', 'a') ||
      getFirstSubfield(record, '310', 'a') ||
      getFirstSubfield(record, '362', 'a')
    );

    const tipo_material = detectMarcMaterialType({
      recType: record.leader.charAt(6) || '',
      bibLevel: record.leader.charAt(7) || '',
      gmd,
      physicalDesc,
      hasSerialIndicators,
    });

    // 2. Título y Mención de Responsabilidad (245)
    let titulo = '';
    let mencion_responsabilidad: string | undefined = undefined;
    if (f245) {
      const a = f245['a']?.[0];
      const b = f245['b']?.[0];
      const c = f245['c']?.[0];
      const n = f245['n']?.[0];
      const p = f245['p']?.[0];

      if (c) {
        mencion_responsabilidad = cleanPunctuation(c);
      }

      const titleParts: string[] = [];
      if (a) titleParts.push(cleanPunctuation(a) || '');
      if (b) titleParts.push(': ' + (cleanPunctuation(b) || ''));
      if (n) titleParts.push('. ' + (cleanPunctuation(n) || ''));
      if (p) titleParts.push('. ' + (cleanPunctuation(p) || ''));

      titulo = cleanPunctuation(
        titleParts.join(' ').replace(/\s+:/g, ' :').replace(/\s+\./g, '.').trim()
      ) || '';
    }

    // 3. Variante del título (246), Título clave (222), Título uniforme (240 / 130)
    const f246 = getFieldSubfields(record, '246')[0];
    const variante_titulo = f246
      ? cleanPunctuation([f246['a']?.[0], f246['b']?.[0]].filter(Boolean).join(' : '))
      : undefined;

    const titulo_clave = cleanPunctuation(getFirstSubfield(record, '222', 'a'));
    const titulo_uniforme = cleanPunctuation(
      getFirstSubfield(record, '240', 'a') || getFirstSubfield(record, '130', 'a')
    );

    if (!titulo && titulo_clave) {
      titulo = titulo_clave;
    }

    // 4. Responsabilidades Principal (100, 110, 111) y Secundarias (700, 710, 711)
    let responsabilidad_principal: Responsabilidad = { tipo: 'AUTOR', nombre: '' };
    const responsabilidad_secundaria: Responsabilidad[] = [];

    const formatPerson = (sub: Record<string, string[]>) =>
      formatMarcPerson({ a: sub['a']?.[0], q: sub['q']?.[0], d: sub['d']?.[0], e: sub['e']?.[0] });
    const formatCorp = (sub: Record<string, string[]>) =>
      formatMarcCorporate({ a: sub['a']?.[0], b: sub['b'], e: sub['e']?.[0] });
    const formatMeeting = (sub: Record<string, string[]>) =>
      formatMarcMeeting({ a: sub['a']?.[0], n: sub['n']?.[0], d: sub['d']?.[0], c: sub['c']?.[0], e: sub['e']?.[0] });

    const f100 = getFieldSubfields(record, '100')[0];
    const f110 = getFieldSubfields(record, '110')[0];
    const f111 = getFieldSubfields(record, '111')[0];

    if (f100) {
      const fullName = formatPerson(f100);
      if (fullName) responsabilidad_principal = { tipo: 'AUTOR', nombre: fullName };
    } else if (f110) {
      const fullName = formatCorp(f110);
      if (fullName) responsabilidad_principal = { tipo: 'CORPORATIVA', nombre: fullName };
    } else if (f111) {
      const fullName = formatMeeting(f111);
      if (fullName) responsabilidad_principal = { tipo: 'CORPORATIVA', nombre: fullName };
    }

    const agregarSecundarioUnico = (nueva: Responsabilidad) => {
      if (!nueva.nombre) return;
      if (responsabilidad_principal.nombre && esAutorDuplicado(responsabilidad_principal.nombre, nueva.nombre)) {
        return;
      }
      if (!responsabilidad_secundaria.some(r => esAutorDuplicado(r.nombre, nueva.nombre))) {
        responsabilidad_secundaria.push(nueva);
      }
    };

    for (const sub of getFieldSubfields(record, '700')) {
      const n = formatPerson(sub);
      if (n) agregarSecundarioUnico({ tipo: 'AUTOR', nombre: n });
    }
    for (const sub of getFieldSubfields(record, '710')) {
      const n = formatCorp(sub);
      if (n) agregarSecundarioUnico({ tipo: 'CORPORATIVA', nombre: n });
    }
    for (const sub of getFieldSubfields(record, '711')) {
      const n = formatMeeting(sub);
      if (n) agregarSecundarioUnico({ tipo: 'CORPORATIVA', nombre: n });
    }

    // 5. Publicación (260 o 264)
    const pubFields = [...getFieldSubfields(record, '260'), ...getFieldSubfields(record, '264')];
    const lugar_publicacion: string[] = [];
    const editor: string[] = [];
    const fecha: string[] = [];

    if (pubFields.length > 0) {
      const pub = pubFields[0];
      for (const a of pub['a'] || []) {
        const cleaned = cleanPunctuation(a);
        if (cleaned) lugar_publicacion.push(cleaned);
      }
      for (const b of pub['b'] || []) {
        const cleaned = cleanPunctuation(b);
        if (cleaned) editor.push(cleaned);
      }
      for (const c of pub['c'] || []) {
        const cleanYear = c.replace(/[^0-9\-]/g, '');
        const val = cleanYear || cleanPunctuation(c);
        if (val) fecha.push(val);
      }
    }

    // 6. Edición (250) y Descripción Física (300)
    const edicion = cleanPunctuation(getFirstSubfield(record, '250', 'a'));
    const extension = cleanPunctuation(f300?.['a']?.[0]);
    const otros_detalles_fisicos = cleanMarcOtrosDetallesFisicos(f300?.['b']?.[0]);
    const dimensiones = cleanMarcDimensiones(f300?.['c']?.[0]);
    const material_complementario = cleanMarcMaterialComplementario(f300?.['e']?.[0]);

    // 7. Serie / Colección (490 o 440)
    const coleccion: string[] = [];
    for (const sf of [...getFieldSubfields(record, '490'), ...getFieldSubfields(record, '440')]) {
      const colName = cleanPunctuation(sf['a']?.[0]);
      if (colName && !coleccion.includes(colName)) {
        coleccion.push(colName);
      }
    }

    // 8. ISBN (020) e ISSN (022)
    const numero_normalizado: string[] = [];
    for (const sf of getFieldSubfields(record, '020')) {
      const val = cleanPunctuation(sf['a']?.[0]);
      if (val && !numero_normalizado.includes(val)) numero_normalizado.push(val);
    }
    for (const sf of getFieldSubfields(record, '022')) {
      const val = cleanPunctuation(sf['a']?.[0]);
      if (val && !numero_normalizado.includes(val)) numero_normalizado.push(val);
    }

    // 9. Campos específicos según tipo de material
    const frecuencia = cleanPunctuation(getFirstSubfield(record, '310', 'a'));
    const volumen_numero = cleanPunctuation(getFirstSubfield(record, '362', 'a'));

    const f255 = getFieldSubfields(record, '255')[0];
    const escala = cleanPunctuation(f255?.['a']?.[0]);
    const proyeccion = cleanPunctuation(f255?.['b']?.[0]);
    const coordenadas = cleanPunctuation(f255?.['c']?.[0]);

    const f240 = getFieldSubfields(record, '240')[0];
    const instrumentacion =
      tipo_material === 'Partituras'
        ? cleanPunctuation(f240?.['m']?.[0] || getFirstSubfield(record, '382', 'a'))
        : undefined;
    const clave_tono = tipo_material === 'Partituras' ? cleanPunctuation(f240?.['r']?.[0]) : undefined;
    const duracion = cleanPunctuation(getFirstSubfield(record, '306', 'a'));

    const f502 = getFieldSubfields(record, '502')[0];
    const tesis = f502
      ? Object.entries(f502)
          .filter(([k]) => k !== '_raw')
          .map(([, vals]) => vals.map(v => cleanPunctuation(v)).filter(Boolean).join(' '))
          .filter(Boolean)
          .join(' ') || cleanPunctuation(f502['_raw']?.[0])
      : undefined;

    // 10. Notas (500, 504, 520) - Omitimos notas puramente locales de ejemplar con subcampo $5 si corresponden a la biblioteca de origen
    const notas: string[] = [];
    for (const tag of ['500', '504', '520']) {
      for (const sub of getFieldSubfields(record, tag)) {
        if (sub['5'] && sub['3'] && sub['3'][0]?.toLowerCase().includes('inventario')) {
          continue;
        }
        const vals = Object.entries(sub)
          .filter(([k]) => k !== '_raw' && k !== '5')
          .flatMap(([, arr]) => arr.map(v => cleanPunctuation(v)).filter(Boolean)) as string[];
        const noteText = vals.length > 0 ? vals.join(' ') : cleanPunctuation(sub['_raw']?.[0]) || '';
        if (noteText) notas.push(noteText);
      }
    }

    // 11. Contenido (505)
    const contenido: string[] = [];
    for (const sub of getFieldSubfields(record, '505')) {
      const vals = Object.entries(sub)
        .filter(([k]) => k !== '_raw')
        .flatMap(([, arr]) => arr.map(v => cleanPunctuation(v)).filter(Boolean)) as string[];
      const text = vals.length > 0 ? vals.join(' ; ') : cleanPunctuation(sub['_raw']?.[0]) || '';
      if (text) {
        text
          .split(/\s+--\s+/)
          .map(part => cleanPunctuation(part))
          .filter((part): part is string => Boolean(part))
          .forEach(part => contenido.push(part));
      }
    }

    // 12. Descriptores de materia (650, 600, 610, 651)
    const temasSet = new Set<string>();
    for (const tag of ['650', '600', '610', '651']) {
      for (const sub of getFieldSubfields(record, tag)) {
        const name = cleanPunctuation(sub['a']?.[0]);
        if (name) temasSet.add(name.toUpperCase());
      }
    }

    // 13. URL recurso electrónico (856)
    const url_recurso = getFirstSubfield(record, '856', 'u')?.trim();

    // IMPORTANTE: No se importan inventarios locales ni ubicación / clasificación CDU/CDD (080/082/852/859/952)
    return {
      tipo_material,
      titulo,
      mencion_responsabilidad,
      variante_titulo,
      titulo_uniforme,
      titulo_clave,
      responsabilidad_principal,
      responsabilidad_secundaria,
      lugar_publicacion,
      editor,
      fecha,
      edicion,
      extension,
      otros_detalles_fisicos,
      dimensiones,
      material_complementario,
      coleccion,
      numero_normalizado,
      frecuencia,
      volumen_numero,
      escala,
      proyeccion,
      coordenadas,
      duracion,
      instrumentacion,
      clave_tono,
      tesis,
      notas,
      contenido,
      temas: Array.from(temasSet),
      url_recurso,
      ejemplares: [],
    };
  },

  extractRecordSummary: (record: Z3950ParsedRecord): Z3950RecordSummary => {
    const mapped = z3950Service.marcRecordToCatalogData(record);
    const lugares = (mapped.lugar_publicacion || []).filter(Boolean).join(', ');
    const editores = (mapped.editor || []).filter(Boolean).join(', ');
    const fechas = (mapped.fecha || []).filter(Boolean).join(', ');
    const pubPieces = [lugares, editores, fechas].filter(Boolean);

    const physPieces = [
      mapped.extension,
      mapped.otros_detalles_fisicos,
      mapped.dimensiones,
    ].filter(Boolean);

    return {
      title: mapped.titulo || 'Sin título',
      author: mapped.responsabilidad_principal?.nombre || mapped.mencion_responsabilidad || 'No especificada',
      publication: pubPieces.join(' · ') || 'Publicación no especificada',
      isbnIssn: (mapped.numero_normalizado || []).join(', '),
      edition: mapped.edicion || '',
      physicalDesc: physPieces.join(' · '),
      materialType: mapped.tipo_material || 'Libro',
    };
  },

  extractLabeledFields: (record: Z3950ParsedRecord): Z3950LabeledField[] => {
    const mapped = z3950Service.marcRecordToCatalogData(record);
    const grouped = new Map<string, string[]>();
    const pushIfValue = (label: string, value?: string | null) => {
      const trimmed = value?.trim();
      if (!trimmed) return;
      const existing = grouped.get(label);
      if (existing) {
        if (!existing.includes(trimmed)) {
          existing.push(trimmed);
        }
      } else {
        grouped.set(label, [trimmed]);
      }
    };

    pushIfValue('Tipo de material', mapped.tipo_material);
    pushIfValue('Título', mapped.titulo);
    pushIfValue('Mención de responsabilidad', mapped.mencion_responsabilidad);
    pushIfValue('Variante del título', mapped.variante_titulo);
    pushIfValue('Título uniforme', mapped.titulo_uniforme);
    pushIfValue('Título clave', mapped.titulo_clave);

    if (mapped.responsabilidad_principal?.nombre) {
      pushIfValue('Resp. principal', mapped.responsabilidad_principal.nombre);
    }

    for (const sec of mapped.responsabilidad_secundaria || []) {
      pushIfValue('Resp. secundaria', sec.nombre);
    }

    pushIfValue('Edición', mapped.edicion);

    for (const lugar of mapped.lugar_publicacion || []) {
      pushIfValue('Lugar de publicación', lugar);
    }
    for (const ed of mapped.editor || []) {
      pushIfValue('Editorial', ed);
    }
    for (const anio of mapped.fecha || []) {
      pushIfValue('Año', anio);
    }

    pushIfValue('Extensión', mapped.extension);
    pushIfValue('Detalles físicos', mapped.otros_detalles_fisicos);
    pushIfValue('Dimensiones', mapped.dimensiones);
    pushIfValue('Material complementario', mapped.material_complementario);

    for (const col of mapped.coleccion || []) {
      pushIfValue('Colección', col);
    }

    const isbnSet = new Set<string>();
    for (const sf of getFieldSubfields(record, '020')) {
      const val = cleanPunctuation(sf['a']?.[0]);
      if (val && !isbnSet.has(val)) {
        isbnSet.add(val);
        pushIfValue('ISBN', val);
      }
    }

    const issnSet = new Set<string>();
    for (const sf of getFieldSubfields(record, '022')) {
      const val = cleanPunctuation(sf['a']?.[0]);
      if (val && !issnSet.has(val)) {
        issnSet.add(val);
        pushIfValue('ISSN', val);
      }
    }

    pushIfValue('Frecuencia', mapped.frecuencia);
    pushIfValue('Volumen / Número', mapped.volumen_numero);
    pushIfValue('Escala', mapped.escala);
    pushIfValue('Proyección', mapped.proyeccion);
    pushIfValue('Coordenadas', mapped.coordenadas);
    pushIfValue('Duración', mapped.duracion);
    pushIfValue('Instrumentación', mapped.instrumentacion);
    pushIfValue('Clave / Tono', mapped.clave_tono);
    pushIfValue('Tesis', mapped.tesis);

    for (const tema of mapped.temas || []) {
      pushIfValue('Materia', tema);
    }
    for (const nota of mapped.notas || []) {
      pushIfValue('Nota', nota);
    }
    for (const cont of mapped.contenido || []) {
      pushIfValue('Contenido', cont);
    }

    pushIfValue('URL', mapped.url_recurso);

    return Array.from(grouped.entries()).map(([label, values]) => ({
      label,
      values,
    }));
  },
};
