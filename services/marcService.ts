import { Recurso, Ejemplar, EstadoRecurso, Responsabilidad, TipoResponsabilidad } from '../types';
import { dbService } from './dbService';
import { cleanPunctuation, esAutorDuplicado, cleanAuthorDate } from '../utils/textUtils';
import {
  cleanMarcDimensiones,
  cleanMarcMaterialComplementario,
  cleanMarcOtrosDetallesFisicos,
  detectMarcMaterialType,
  formatMarcCorporate,
  formatMarcMeeting,
  formatMarcPerson,
} from '../utils/marcUtils';

export function decodeUTF8(bytes: Uint8Array): string {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  return decoder.decode(bytes);
}

export function parseMrcSubfields(fieldValue: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const hasDelimiter = fieldValue.includes('\x1f') || fieldValue.includes('^');
  if (!hasDelimiter) {
    result['_raw'] = [fieldValue];
    return result;
  }
  const delimiter = fieldValue.includes('\x1f') ? '\x1f' : '^';
  const parts = fieldValue.split(delimiter);
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part.length === 0) continue;
    const subfieldCode = part.charAt(0);
    const subfieldValue = part.substring(1).trim();
    if (!result[subfieldCode]) {
      result[subfieldCode] = [];
    }
    result[subfieldCode].push(subfieldValue);
  }
  return result;
}

// Decodifica bytes OEM CP850 (IBM850) de texto en español y europeo a UTF-8
export function decodeCP850(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i++) {
    const code = bytes[i];
    if (code < 128) {
      result += String.fromCharCode(code);
    } else {
      switch (code) {
        case 160: result += 'á'; break;
        case 130: result += 'é'; break;
        case 161: result += 'í'; break;
        case 162: result += 'ó'; break;
        case 163: result += 'ú'; break;
        case 164: result += 'ñ'; break;
        case 165: result += 'Ñ'; break;
        case 181: result += 'Á'; break;
        case 144: result += 'É'; break;
        case 214: result += 'Í'; break;
        case 224: result += 'Ó'; break;
        case 233: result += 'Ú'; break;
        case 129: result += 'ü'; break;
        case 154: result += 'Ü'; break;
        case 166: result += 'ª'; break;
        case 167: result += 'º'; break;
        case 173: result += '¡'; break;
        case 168: result += '¿'; break;
        case 135: result += 'ç'; break;
        case 128: result += 'Ç'; break;
        case 138: result += 'è'; break;
        case 133: result += 'à'; break;
        case 131: result += 'â'; break;
        case 136: result += 'ê'; break;
        case 137: result += 'ë'; break;
        case 139: result += 'ï'; break;
        case 140: result += 'î'; break;
        case 141: result += 'ì'; break;
        case 147: result += 'ô'; break;
        case 148: result += 'ö'; break;
        case 149: result += 'ò'; break;
        case 150: result += 'û'; break;
        case 151: result += 'ù'; break;
        case 248: result += 'º'; break; // Tratar el byte 248 (grado en CP850, ø en ISO-8859-1) como 'º'
        default:
          result += String.fromCharCode(code); // Respaldo a ISO-8859-1
      }
    }
  }
  
  // Post-procesar para reemplazar cualquier carácter 'ø' o 'Ø' suelto que resulte de una decodificación errónea de los signos ordinales.
  // Aguapey y WinIsis a menudo exportan indicadores ordinales como código 248 (ø) o símbolos similares.
  return result.replace(/ø/g, 'º').replace(/Ø/g, 'º');
}

// Analiza subcampos dentro de una cadena de campo MARC (ej: "10^aTítulo^bSubtítulo" -> { a: "Título", b: "Subtítulo" })
export function parseSubfields(value: string): Record<string, string> {
  const result: Record<string, string> = {};
  const idx = value.indexOf('^');
  if (idx === -1) {
    result['_raw'] = value;
    return result;
  }
  const subfieldsStr = value.substring(idx);
  const parts = subfieldsStr.split('^');
  for (const part of parts) {
    if (!part) continue;
    const subKey = part.charAt(0);
    const subValue = part.substring(1).trim();
    result[subKey] = subValue;
  }
  return result;
}

export interface ParseResult {
  recordsImported: number;
  recordsSkippedOrError: number;
  totalRecordsFound: number;
}

type NormalizedSubfields = Record<string, string[]>;

/**
 * Extrae la responsabilidad principal (100/110/111) y las secundarias (700/710/711)
 * evitando duplicados respecto de la responsabilidad principal y entre secundarias.
 */
function extractMarcResponsibilities(
  fields: Record<string, string[]>,
  parseFieldSubfields: (rawField: string) => NormalizedSubfields,
  defaultPrincipalName = ''
): { responsabilidad_principal: Responsabilidad; responsabilidad_secundaria: Responsabilidad[] } {
  let responsabilidad_principal: Responsabilidad = { tipo: 'AUTOR', nombre: defaultPrincipalName };
  const responsabilidad_secundaria: Responsabilidad[] = [];

  const getPerson = (sub: NormalizedSubfields) =>
    formatMarcPerson({ a: sub['a']?.[0], q: sub['q']?.[0], d: sub['d']?.[0], e: sub['e']?.[0] });
  const getCorp = (sub: NormalizedSubfields) =>
    formatMarcCorporate({ a: sub['a']?.[0], b: sub['b'], e: sub['e']?.[0] });
  const getMeeting = (sub: NormalizedSubfields) =>
    formatMarcMeeting({ a: sub['a']?.[0], n: sub['n']?.[0], d: sub['d']?.[0], c: sub['c']?.[0], e: sub['e']?.[0] });

  if (fields['100']?.[0]) {
    const nombre = getPerson(parseFieldSubfields(fields['100'][0]));
    if (nombre) responsabilidad_principal = { tipo: 'AUTOR', nombre };
  } else if (fields['110']?.[0]) {
    const nombre = getCorp(parseFieldSubfields(fields['110'][0]));
    if (nombre) responsabilidad_principal = { tipo: 'CORPORATIVA', nombre };
  } else if (fields['111']?.[0]) {
    const nombre = getMeeting(parseFieldSubfields(fields['111'][0]));
    if (nombre) responsabilidad_principal = { tipo: 'CORPORATIVA', nombre };
  }

  const agregarSecundarioUnico = (nuevaResp: Responsabilidad) => {
    if (!nuevaResp.nombre) return;
    if (esAutorDuplicado(responsabilidad_principal.nombre, nuevaResp.nombre)) return;
    if (!responsabilidad_secundaria.some(r => esAutorDuplicado(r.nombre, nuevaResp.nombre))) {
      responsabilidad_secundaria.push(nuevaResp);
    }
  };

  for (const rawVal of fields['700'] || []) {
    const nombre = getPerson(parseFieldSubfields(rawVal));
    if (nombre) agregarSecundarioUnico({ tipo: 'AUTOR', nombre });
  }
  for (const rawVal of fields['710'] || []) {
    const nombre = getCorp(parseFieldSubfields(rawVal));
    if (nombre) agregarSecundarioUnico({ tipo: 'CORPORATIVA', nombre });
  }
  for (const rawVal of fields['711'] || []) {
    const nombre = getMeeting(parseFieldSubfields(rawVal));
    if (nombre) agregarSecundarioUnico({ tipo: 'CORPORATIVA', nombre });
  }

  return { responsabilidad_principal, responsabilidad_secundaria };
}

function parseIsoSubfieldsMulti(value: string): NormalizedSubfields {
  const single = parseSubfields(value);
  const out: NormalizedSubfields = {};
  for (const [k, v] of Object.entries(single)) {
    out[k] = [v];
  }
  return out;
}

interface RawIso2709Record {
  index: number;
  recType: string;
  bibLevel: string;
  fields: Record<string, string[]>;
}

interface Iso2709StreamResult {
  recordsCount: number;
  decodeErrors: { index: number; message: string }[];
  records: RawIso2709Record[];
}

function parseIso2709Stream(
  arrayBuffer: ArrayBuffer,
  decodeField: (bytes: Uint8Array) => string,
  stripTrailingBytes: number[]
): Iso2709StreamResult {
  const uint8 = new Uint8Array(arrayBuffer);
  const cleanedBytes: number[] = [];
  for (let i = 0; i < uint8.length; i++) {
    const b = uint8[i];
    if (b !== 10 && b !== 13) {
      cleanedBytes.push(b);
    }
  }

  const totalLength = cleanedBytes.length;
  let pointer = 0;
  let recordsCount = 0;
  const records: RawIso2709Record[] = [];
  const decodeErrors: { index: number; message: string }[] = [];

  while (pointer < totalLength) {
    if (pointer + 5 > totalLength) break;

    const lenStr = String.fromCharCode(
      cleanedBytes[pointer],
      cleanedBytes[pointer + 1],
      cleanedBytes[pointer + 2],
      cleanedBytes[pointer + 3],
      cleanedBytes[pointer + 4]
    );
    const len = parseInt(lenStr, 10);
    if (isNaN(len) || len <= 0) {
      pointer++;
      continue;
    }

    if (pointer + len > totalLength) {
      decodeErrors.push({
        index: recordsCount + 1,
        message: `Registro #${recordsCount + 1}: Longitud especificada de ${len} supera el tamaño restante del archivo.`
      });
      break;
    }

    const recordBytes = new Uint8Array(cleanedBytes.slice(pointer, pointer + len));
    pointer += len;
    recordsCount++;

    try {
      const baseAddressStr = String.fromCharCode(
        recordBytes[12],
        recordBytes[13],
        recordBytes[14],
        recordBytes[15],
        recordBytes[16]
      );
      const baseAddress = parseInt(baseAddressStr, 10);
      if (isNaN(baseAddress)) {
        decodeErrors.push({
          index: recordsCount,
          message: `Registro #${recordsCount}: Dirección base no válida.`
        });
        continue;
      }

      const directoryStr = String.fromCharCode(...recordBytes.slice(24, baseAddress));
      const entries: { tag: string; length: number; offset: number }[] = [];
      for (let d = 0; d < directoryStr.length - 1; d += 12) {
        if (d + 12 > directoryStr.length) break;
        const entryStr = directoryStr.slice(d, d + 12);
        if (entryStr.startsWith('\x1e') || entryStr.startsWith('#')) break;

        entries.push({
          tag: entryStr.slice(0, 3),
          length: parseInt(entryStr.slice(3, 7), 10),
          offset: parseInt(entryStr.slice(7, 12), 10)
        });
      }

      const fields: Record<string, string[]> = {};
      for (const entry of entries) {
        const fieldStart = baseAddress + entry.offset;
        const fieldEnd = fieldStart + entry.length;
        if (fieldEnd > recordBytes.length) continue;

        let fieldBytes = recordBytes.slice(fieldStart, fieldEnd);
        if (fieldBytes.length > 0 && stripTrailingBytes.includes(fieldBytes[fieldBytes.length - 1])) {
          fieldBytes = fieldBytes.slice(0, -1);
        }

        const value = decodeField(fieldBytes);
        if (!fields[entry.tag]) fields[entry.tag] = [];
        fields[entry.tag].push(value);
      }

      records.push({
        index: recordsCount,
        recType: recordBytes.length > 6 ? String.fromCharCode(recordBytes[6]) : '',
        bibLevel: recordBytes.length > 7 ? String.fromCharCode(recordBytes[7]) : '',
        fields
      });
    } catch (err: any) {
      decodeErrors.push({
        index: recordsCount,
        message: `Error al decodificar registro #${recordsCount}: ${err?.message || err}`
      });
      console.error(`Error decoding record #${recordsCount}:`, err);
    }
  }

  return { recordsCount, decodeErrors, records };
}

function normalizeInventarioCode(raw?: string): string | undefined {
  const clean = cleanPunctuation(raw)?.trim();
  if (!clean) return undefined;
  if (/^\d+$/.test(clean)) {
    return String(parseInt(clean, 10)).padStart(4, '0');
  }
  return clean;
}

function parseAguapey859Ejemplares(
  rawFields: string[] | undefined,
  getSub: (raw: string) => NormalizedSubfields,
  mapAvailability: boolean
): Ejemplar[] {
  const ejemplares: Ejemplar[] = [];
  for (const raw of rawFields || []) {
    const sub = getSub(raw);
    const inventario = normalizeInventarioCode(sub['a']?.[0]);
    if (!inventario) continue;

    const ubicacion = [
      cleanPunctuation(sub['l']?.[0]),
      cleanPunctuation(sub['m']?.[0]),
      cleanPunctuation(sub['n']?.[0]),
      cleanPunctuation(sub['c']?.[0])
    ]
      .filter(Boolean)
      .join(' ')
      .trim();

    let estado = EstadoRecurso.DISPONIBLE;
    if (mapAvailability) {
      const dispoRaw = (sub['d']?.[0] || '').toLowerCase().trim();
      if (
        dispoRaw.includes('no disponible') ||
        dispoRaw.includes('no-disponible') ||
        dispoRaw === 'no' ||
        dispoRaw.includes('reparac') ||
        dispoRaw.includes('taller') ||
        dispoRaw.includes('baja') ||
        dispoRaw.includes('retirado')
      ) {
        estado = EstadoRecurso.NO_DISPONIBLE;
      } else if (dispoRaw.includes('perdido') || dispoRaw.includes('extraviado')) {
        estado = EstadoRecurso.PERDIDO;
      } else if (dispoRaw.includes('prestado')) {
        estado = EstadoRecurso.PRESTADO;
      } else if (dispoRaw.includes('sala')) {
        estado = EstadoRecurso.SALA;
      }
    }

    ejemplares.push({
      inventario,
      estado,
      ubicacion: ubicacion || undefined
    });
  }
  return ejemplares;
}

function extractPhysicalAndMediaDetails(
  fields: Record<string, string[]>,
  tipo_material: string,
  gmd: string,
  getSub: (raw: string) => NormalizedSubfields
) {
  const sub300 = fields['300']?.[0] ? getSub(fields['300'][0]) : undefined;
  const raw300a = sub300?.['a']?.[0];
  const raw300b = sub300?.['b']?.[0];
  const raw300c = sub300?.['c']?.[0];
  const raw300e = sub300?.['e']?.[0];

  const extension = cleanPunctuation(raw300a);
  const otros_detalles_fisicos = cleanMarcOtrosDetallesFisicos(raw300b);
  const dimensiones = cleanMarcDimensiones(raw300c);
  const material_complementario = cleanMarcMaterialComplementario(raw300e);

  let soporte_fisico: string | undefined = undefined;
  if (gmd) {
    soporte_fisico = gmd.replace(/[\[\]]/g, '').trim();
  } else if (fields['338']?.[0]) {
    soporte_fisico = cleanPunctuation(getSub(fields['338'][0])['a']?.[0]);
  } else if (raw300e) {
    soporte_fisico = cleanPunctuation(raw300e);
  }

  let color: string | undefined = undefined;
  const cleanedDetails = cleanPunctuation(raw300b);
  if (
    cleanedDetails &&
    (cleanedDetails.toLowerCase().includes('col') ||
      cleanedDetails.toLowerCase().includes('b/n') ||
      cleanedDetails.toLowerCase().includes('color') ||
      cleanedDetails.toLowerCase().includes('negro'))
  ) {
    color = cleanedDetails;
  }

  const get306OrParenDuration = (): string | undefined => {
    if (fields['306']?.[0]) return cleanPunctuation(fields['306'][0]);
    const match = raw300a?.match(/\(([^)]+)\)/);
    return match ? match[1] : undefined;
  };

  let formato_audio: string | undefined = undefined;
  let detalles_reproduccion: string | undefined = undefined;
  let duracion: string | undefined = undefined;
  if (tipo_material === 'Audio') {
    formato_audio = extension;
    detalles_reproduccion = cleanedDetails;
    duracion = get306OrParenDuration();
  }

  let instrumentacion: string | undefined = undefined;
  let clave_tono: string | undefined = undefined;
  if (tipo_material === 'Partituras') {
    if (fields['240']?.[0]) {
      const sub240 = getSub(fields['240'][0]);
      instrumentacion = cleanPunctuation(sub240['m']?.[0]);
      clave_tono = cleanPunctuation(sub240['r']?.[0]);
    }
    if (!instrumentacion && fields['382']?.[0]) {
      instrumentacion = cleanPunctuation(getSub(fields['382'][0])['a']?.[0]);
    }
  }

  let formato_video: string | undefined = undefined;
  let sistema_grabacion: string | undefined = undefined;
  if (tipo_material === 'Video') {
    formato_video = extension;
    sistema_grabacion = cleanedDetails;
    duracion = get306OrParenDuration();
  }

  let descripcion_objeto: string | undefined = undefined;
  let dimensiones_3d: string | undefined = undefined;
  if (tipo_material === 'Objetos') {
    descripcion_objeto = extension || cleanedDetails;
    dimensiones_3d = cleanPunctuation(raw300c);
  }

  return {
    extension,
    otros_detalles_fisicos,
    dimensiones,
    material_complementario,
    soporte_fisico,
    color,
    formato_audio,
    duracion,
    detalles_reproduccion,
    instrumentacion,
    clave_tono,
    formato_video,
    sistema_grabacion,
    descripcion_objeto,
    dimensiones_3d
  };
}

function extractCommonMarcFields(
  fields: Record<string, string[]>,
  getSub: (raw: string) => NormalizedSubfields,
  normalizeSubjects: boolean
) {
  let titulo_uniforme: string | undefined = undefined;
  if (fields['240']?.[0]) {
    titulo_uniforme = cleanPunctuation(getSub(fields['240'][0])['a']?.[0]);
  } else if (fields['130']?.[0]) {
    titulo_uniforme = cleanPunctuation(getSub(fields['130'][0])['a']?.[0]);
  }

  const edicion = fields['250']?.[0]
    ? cleanPunctuation(getSub(fields['250'][0])['a']?.[0])
    : undefined;

  const coleccion: string[] = [];
  for (const sf of [...(fields['490'] || []), ...(fields['440'] || [])]) {
    const colName = cleanPunctuation(getSub(sf)['a']?.[0]);
    if (colName) coleccion.push(colName);
  }

  const numero_normalizado: string[] = [];
  for (const tag of ['020', '022']) {
    for (const val of fields[tag] || []) {
      const normVal = cleanPunctuation(getSub(val)['a']?.[0]);
      if (normVal) numero_normalizado.push(normVal);
    }
  }

  const frecuencia = fields['310']?.[0]
    ? cleanPunctuation(getSub(fields['310'][0])['a']?.[0])
    : undefined;
  const volumen_numero = fields['362']?.[0]
    ? cleanPunctuation(getSub(fields['362'][0])['a']?.[0])
    : undefined;

  let existencias: string | undefined = undefined;
  if (fields['866']) {
    const extList = fields['866']
      .map(val => {
        const sub = getSub(val);
        return cleanPunctuation(sub['a']?.[0]) || cleanPunctuation(sub['_raw']?.[0]);
      })
      .filter((v): v is string => Boolean(v));
    if (extList.length > 0) existencias = extList.join('; ');
  }

  let escala: string | undefined = undefined;
  let proyeccion: string | undefined = undefined;
  let coordenadas: string | undefined = undefined;
  if (fields['255']?.[0]) {
    const sub255 = getSub(fields['255'][0]);
    escala = cleanPunctuation(sub255['a']?.[0]);
    proyeccion = cleanPunctuation(sub255['b']?.[0]);
    coordenadas = cleanPunctuation(sub255['c']?.[0]);
  }

  const temasSet = new Set<string>();
  for (const tag of ['650', '600', '610', '651']) {
    for (const val of fields[tag] || []) {
      const rawName = getSub(val)['a']?.[0];
      const name = normalizeSubjects ? cleanPunctuation(rawName) : rawName;
      if (name) temasSet.add(name.toUpperCase());
    }
  }

  let url_recurso: string | undefined = undefined;
  if (fields['856']?.[0]) {
    const sub = getSub(fields['856'][0]);
    if (sub['u']?.[0]) {
      url_recurso = sub['u'][0].trim();
    } else {
      const rawVal = sub['_raw']?.[0] || fields['856'][0];
      const urlMatch = rawVal.match(/https?:\/\/[^\s^]+/);
      if (urlMatch) {
        url_recurso = urlMatch[0];
      } else if (normalizeSubjects && rawVal.length > 2) {
        const cleanRaw = rawVal.substring(2).trim();
        if (cleanRaw) url_recurso = cleanRaw;
      }
    }
  }

  return {
    titulo_uniforme,
    edicion,
    coleccion,
    numero_normalizado,
    frecuencia,
    volumen_numero,
    existencias,
    escala,
    proyeccion,
    coordenadas,
    temas: Array.from(temasSet),
    url_recurso
  };
}

export const marcService = {
  /**
   * Analiza un ArrayBuffer con datos de archivo .iso exportado por Aguapey
   * e importa los registros bibliográficos y ejemplares en dbService.
   */
  importIsoFile: async (
    arrayBuffer: ArrayBuffer,
    onProgress?: (current: number, total: number) => void
  ): Promise<ParseResult> => {
    const { recordsCount, decodeErrors, records } = parseIso2709Stream(
      arrayBuffer,
      decodeCP850,
      [35]
    );

    let errorCount = decodeErrors.length;
    const recordsToImport: Omit<Recurso, 'id'>[] = [];

    for (const { index, recType, bibLevel, fields } of records) {
      try {
        const sub245 = fields['245']?.[0] ? parseSubfields(fields['245'][0]) : undefined;
        const gmd = sub245?.['h'] ? sub245['h'].toLowerCase() : '';
        const physicalDesc = fields['300']?.[0] ? fields['300'][0].toLowerCase() : '';
        const tag902 = fields['902']?.[0]?.trim() || '';
        const hasSerialIndicators = Boolean(
          fields['222']?.[0] || fields['022']?.[0] || fields['310']?.[0] || fields['362']?.[0]
        );

        const tipo_material = detectMarcMaterialType({
          recType,
          bibLevel,
          gmd,
          physicalDesc,
          hasSerialIndicators,
          worksheet902: tag902
        });

        let titulo = '';
        let mencion_responsabilidad: string | undefined = undefined;
        if (fields['245']?.[0] && sub245) {
          mencion_responsabilidad = cleanPunctuation(sub245['c']);
          const subfieldItems = fields['245'][0]
            .split('^')
            .slice(1)
            .map(part => ({
              key: part.charAt(0),
              value: cleanPunctuation(part.substring(1)) || ''
            }))
            .filter(item => item.key !== 'c' && item.value !== '');

          if (subfieldItems.length > 0) {
            let builtTitle = '';
            for (let i = 0; i < subfieldItems.length; i++) {
              const item = subfieldItems[i];
              if (i === 0) {
                builtTitle = item.value;
              } else if (item.key === 'b') {
                builtTitle += (builtTitle.endsWith(':') ? ' ' : ' : ') + item.value;
              } else if (item.key === 'n' || item.key === 'p') {
                builtTitle += (builtTitle.endsWith('.') ? ' ' : '. ') + item.value;
              } else {
                builtTitle += ' ' + item.value;
              }
            }
            titulo = cleanPunctuation(builtTitle) || '';
          } else {
            titulo = cleanPunctuation(sub245['a']) || '';
          }
        }

        const joinCaretSubfields = (raw?: string): string | undefined => {
          if (!raw) return undefined;
          const parts = raw
            .split('^')
            .slice(1)
            .map(part => part.substring(1).trim())
            .filter(Boolean);
          return parts.length > 0
            ? cleanPunctuation(parts.join(' '))
            : cleanPunctuation(parseSubfields(raw)['a']);
        };

        const variante_titulo = joinCaretSubfields(fields['246']?.[0]);
        const titulo_clave = joinCaretSubfields(fields['222']?.[0]);
        if (!titulo) {
          titulo = titulo_clave || 'Título Desconocido';
        }

        const { responsabilidad_principal, responsabilidad_secundaria } = extractMarcResponsibilities(
          fields,
          parseIsoSubfieldsMulti
        );

        let lugar_publicacion: string | undefined = undefined;
        let editorial: string | undefined = undefined;
        let anio: string | undefined = undefined;
        const pubField = fields['260']?.[0] || fields['264']?.[0];
        if (pubField) {
          const sub = parseSubfields(pubField);
          lugar_publicacion = cleanPunctuation(sub['a']);
          editorial = cleanPunctuation(sub['b']);
          const rawAnio = cleanPunctuation(sub['c']);
          if (rawAnio) {
            anio = rawAnio.replace(/[^0-9\-]/g, '') || rawAnio;
          }
        }

        const notas: string[] = [];
        for (const tag of ['500', '504', '520']) {
          for (const val of fields[tag] || []) {
            const sub = parseSubfields(val);
            const parsedNote = sub['_raw']
              ? cleanPunctuation(sub['_raw'].length > 2 ? sub['_raw'].replace(/^([0-9#\s]{2})/, '') : sub['_raw']) || ''
              : (Object.entries(sub)
                  .filter(([k]) => k !== '_raw')
                  .map(([, v]) => cleanPunctuation(v))
                  .filter(Boolean) as string[]).join(' ');
            if (parsedNote) notas.push(parsedNote);
          }
        }

        const contenido: string[] = [];
        for (const val of fields['505'] || []) {
          const idx = val.indexOf('^');
          let parsedContent = '';
          if (idx === -1) {
            const stripped = val.length > 2 ? val.replace(/^([0-9#\s]{2})/, '') : val;
            parsedContent = cleanPunctuation(stripped) || '';
          } else {
            const list = val
              .substring(idx)
              .split('^')
              .filter(Boolean)
              .map(part => ({
                key: part.charAt(0),
                value: cleanPunctuation(part.substring(1)) || ''
              }))
              .filter(item => item.value !== '');

            for (let i = 0; i < list.length; i++) {
              if (i > 0) {
                const prev = list[i - 1];
                if (prev.key === 't' && list[i].key === 'r') parsedContent += ' / ';
                else if (list[i].key === 't') parsedContent += '; ';
                else parsedContent += ' ';
              }
              parsedContent += list[i].value;
            }
          }
          if (parsedContent) contenido.push(parsedContent);
        }

        const physicalMedia = extractPhysicalAndMediaDetails(fields, tipo_material, gmd, parseIsoSubfieldsMulti);
        const common = extractCommonMarcFields(fields, parseIsoSubfieldsMulti, true);
        const ejemplares = parseAguapey859Ejemplares(fields['859'], parseIsoSubfieldsMulti, true);

        recordsToImport.push({
          tipo_material,
          titulo,
          mencion_responsabilidad,
          variante_titulo,
          titulo_uniforme: common.titulo_uniforme,
          titulo_clave,
          responsabilidad_principal,
          responsabilidad_secundaria,
          lugar_publicacion: lugar_publicacion ? [lugar_publicacion] : [],
          editor: editorial ? [editorial] : [],
          fecha: anio ? [anio] : [],
          edicion: common.edicion,
          ...physicalMedia,
          coleccion: common.coleccion,
          numero_normalizado: common.numero_normalizado,
          frecuencia: common.frecuencia,
          volumen_numero: common.volumen_numero,
          existencias: common.existencias,
          escala: common.escala,
          proyeccion: common.proyeccion,
          coordenadas: common.coordenadas,
          notas,
          contenido,
          temas: common.temas,
          url_recurso: common.url_recurso,
          ejemplares
        });
      } catch (err) {
        errorCount++;
        console.error(`Error decoding record #${index}:`, err);
      }
    }

    const created = await dbService.crearRecursosMasivo(recordsToImport);
    if (onProgress) {
      onProgress(created.length, recordsToImport.length);
    }

    return {
      recordsImported: created.length,
      recordsSkippedOrError: recordsCount - created.length + errorCount,
      totalRecordsFound: recordsCount
    };
  },

  /**
   * Analiza un ArrayBuffer con datos de archivo .mrc de Koha (MARC21 estándar)
   * e importa los registros en dbService decodificando en UTF-8.
   */
  importMrcFile: async (
    arrayBuffer: ArrayBuffer,
    onProgress?: (current: number, total: number) => void
  ): Promise<{
    recordsImported: number;
    recordsSkippedOrError: number;
    totalRecordsFound: number;
    errors: string[];
  }> => {
    const { recordsCount, decodeErrors, records } = parseIso2709Stream(
      arrayBuffer,
      decodeUTF8,
      [30, 35]
    );

    const errors: string[] = decodeErrors.map(e => e.message);
    const recordsToImport: Omit<Recurso, 'id'>[] = [];

    for (const { index, recType, bibLevel, fields } of records) {
      try {
        const sub245 = fields['245']?.[0] ? parseMrcSubfields(fields['245'][0]) : undefined;
        const gmd = sub245?.['h']?.[0]?.toLowerCase() || '';
        const physicalDesc = fields['300']?.[0] ? fields['300'][0].toLowerCase() : '';
        const hasSerialIndicators = Boolean(
          fields['222']?.[0] || fields['022']?.[0] || fields['310']?.[0] || fields['362']?.[0]
        );

        const tipo_material = detectMarcMaterialType({
          recType,
          bibLevel,
          gmd,
          physicalDesc,
          hasSerialIndicators
        });

        let titulo = '';
        let mencion_responsabilidad: string | undefined = undefined;
        if (sub245) {
          if (sub245['c']?.[0]) {
            mencion_responsabilidad = cleanPunctuation(sub245['c'][0]);
          }
          const titleParts: string[] = [];
          if (sub245['a']?.[0]) titleParts.push(cleanPunctuation(sub245['a'][0]) || '');
          if (sub245['b']?.[0]) titleParts.push(': ' + (cleanPunctuation(sub245['b'][0]) || ''));
          if (sub245['n']?.[0]) titleParts.push('. ' + (cleanPunctuation(sub245['n'][0]) || ''));
          if (sub245['p']?.[0]) titleParts.push('. ' + (cleanPunctuation(sub245['p'][0]) || ''));
          titulo = cleanPunctuation(
            titleParts.join(' ').replace(/\s+:/g, ' :').replace(/\s+\./g, '.').trim()
          ) || '';
        }

        const variante_titulo = fields['246']?.[0]
          ? cleanPunctuation(parseMrcSubfields(fields['246'][0])['a']?.[0])
          : undefined;
        const titulo_clave = fields['222']?.[0]
          ? cleanPunctuation(parseMrcSubfields(fields['222'][0])['a']?.[0])
          : undefined;

        if (!titulo) {
          if (titulo_clave) {
            titulo = titulo_clave;
          } else {
            titulo = 'Título Desconocido';
            errors.push(`Registro #${index}: Título no encontrado (campo 245 vacío o ausente).`);
          }
        }

        const { responsabilidad_principal, responsabilidad_secundaria } = extractMarcResponsibilities(
          fields,
          parseMrcSubfields,
          'Sin autor'
        );

        const lugar_publicacion: string[] = [];
        const editor: string[] = [];
        const fecha: string[] = [];
        const pubField = fields['260']?.[0] || fields['264']?.[0];
        if (pubField) {
          const sub = parseMrcSubfields(pubField);
          if (sub['a']?.[0]) lugar_publicacion.push(cleanPunctuation(sub['a'][0]) || '');
          if (sub['b']?.[0]) editor.push(cleanPunctuation(sub['b'][0]) || '');
          if (sub['c']?.[0]) {
            const c = sub['c'][0];
            fecha.push(c.replace(/[^0-9\-]/g, '') || cleanPunctuation(c) || '');
          }
        }

        const notas: string[] = [];
        for (const tag of ['500', '504', '520']) {
          for (const val of fields[tag] || []) {
            const sub = parseMrcSubfields(val);
            const subfieldValues = Object.entries(sub)
              .filter(([k]) => k !== '_raw')
              .map(([, v]) => cleanPunctuation(v?.[0]))
              .filter(Boolean) as string[];
            const parsedNote = subfieldValues.length > 0
              ? subfieldValues.join(' ')
              : (cleanPunctuation(sub['_raw']?.[0]) || '');
            if (parsedNote) notas.push(parsedNote);
          }
        }

        const contenido: string[] = [];
        for (const val of fields['505'] || []) {
          const sub = parseMrcSubfields(val);
          const subfieldValues = Object.entries(sub)
            .filter(([k]) => k !== '_raw')
            .map(([, v]) => cleanPunctuation(v?.[0]))
            .filter(Boolean) as string[];
          const parsedContent = subfieldValues.length > 0
            ? subfieldValues.join(' ; ')
            : (cleanPunctuation(sub['_raw']?.[0]) || '');
          if (parsedContent) contenido.push(parsedContent);
        }

        let ejemplares: Ejemplar[] = [];
        if (fields['952']?.length) {
          for (const rawField of fields['952']) {
            const subs = parseMrcSubfields(rawField);
            const inventario = normalizeInventarioCode(subs['p']?.[0]);
            if (!inventario) continue;
            const ubicacion = [cleanPunctuation(subs['c']?.[0]), cleanPunctuation(subs['o']?.[0])]
              .filter(Boolean)
              .join(' - ')
              .trim();
            ejemplares.push({
              inventario,
              estado: EstadoRecurso.DISPONIBLE,
              ubicacion: ubicacion || undefined
            });
          }
        }

        if (ejemplares.length === 0 && fields['859']?.length) {
          ejemplares = parseAguapey859Ejemplares(fields['859'], parseMrcSubfields, false);
        } else if (ejemplares.length === 0 && fields['852']?.length) {
          for (const rawField of fields['852']) {
            const subs = parseMrcSubfields(rawField);
            const inventario = normalizeInventarioCode(subs['p']?.[0] || subs['j']?.[0]);
            if (!inventario) continue;
            const callNumber = [subs['h']?.[0]?.trim(), subs['i']?.[0]?.trim()]
              .filter(Boolean)
              .map(x => cleanPunctuation(x))
              .filter(Boolean)
              .join(' ');
            const ubicacion = [cleanPunctuation(subs['c']?.[0]), callNumber]
              .filter(Boolean)
              .join(' - ')
              .trim();
            ejemplares.push({
              inventario,
              estado: EstadoRecurso.DISPONIBLE,
              ubicacion: ubicacion || undefined
            });
          }
        }

        if (ejemplares.length === 0) {
          errors.push(
            `Registro #${index} ("${titulo}"): No se detectaron ejemplares asociados (etiquetas 952 u 852 ausentes o incompletas).`
          );
        }

        const physicalMedia = extractPhysicalAndMediaDetails(fields, tipo_material, gmd, parseMrcSubfields);
        const common = extractCommonMarcFields(fields, parseMrcSubfields, false);

        recordsToImport.push({
          tipo_material,
          titulo,
          mencion_responsabilidad,
          variante_titulo,
          titulo_uniforme: common.titulo_uniforme,
          titulo_clave,
          responsabilidad_principal,
          responsabilidad_secundaria,
          lugar_publicacion,
          editor,
          fecha,
          edicion: common.edicion,
          ...physicalMedia,
          coleccion: common.coleccion,
          numero_normalizado: common.numero_normalizado,
          frecuencia: common.frecuencia,
          volumen_numero: common.volumen_numero,
          existencias: common.existencias,
          escala: common.escala,
          proyeccion: common.proyeccion,
          coordenadas: common.coordenadas,
          notas,
          contenido,
          temas: common.temas,
          url_recurso: common.url_recurso,
          ejemplares
        });
      } catch (err: any) {
        errors.push(`Error al decodificar registro #${index}: ${err.message || err}`);
        console.error(`Error decoding record #${index}:`, err);
      }
    }

    const created = await dbService.crearRecursosMasivo(recordsToImport);
    if (onProgress) {
      onProgress(created.length, recordsToImport.length);
    }

    return {
      recordsImported: created.length,
      recordsSkippedOrError: recordsCount - created.length,
      totalRecordsFound: recordsCount,
      errors
    };
  },

  /**
   * Genera y exporta el catálogo bibliográfico completo en formato MARCXML estándar
   * de la Biblioteca del Congreso de EE.UU. (MARC21), compatible con VuFind, Koha y catálogos colectivos.
   */
  exportarMarcXml: (recursos: Recurso[], nombreBiblioteca?: string): string => {
    return generarMarcXml(recursos, nombreBiblioteca);
  }
};

// ============================================================================
// Funciones de Trayecto Inverso para Responsabilidades MARC 21 (100, 110, 111, 700, 710, 711)
// ============================================================================

export interface DecomposedPerson {
  name: string;
  dates?: string;
  relator?: string;
  fullerForm?: string;
  ind1: string;
}

export interface DecomposedCorporateOrMeeting {
  isMeeting: boolean;
  tag: string;
  ind1: string;
  name: string;
  subordinates: string[];
  meetingNumber?: string;
  meetingDate?: string;
  meetingPlace?: string;
  relator?: string;
}

const RELATOR_TERMS = [
  'traductor', 'traductora', 'traducción', 'trad.', 'trad', 'tr.', 'tr',
  'ilustrador', 'ilustradora', 'ilustraciones', 'il.', 'il', 'ilus.', 'ilus',
  'editor', 'editora', 'edición', 'ed.', 'ed',
  'compilador', 'compiladora', 'compilación', 'comp.', 'comp',
  'coordinador', 'coordinadora', 'coordinación', 'coord.', 'coord',
  'director', 'directora', 'dirección', 'dir.', 'dir',
  'prologuista', 'prólogo', 'prol.', 'prol', 'pról.', 'pról',
  'fotógrafo', 'fotógrafa', 'fotografías', 'fot.', 'fot',
  'adaptador', 'adaptadora', 'adaptación', 'adapt.', 'adapt',
  'colaborador', 'colaboradora', 'colaboración', 'colab.', 'colab',
  'comentador', 'comentadora', 'comentarios', 'coment.', 'coment',
  'organizador', 'organizadora', 'organización', 'org.', 'org',
  'seleccionador', 'seleccionadora', 'selección', 'sel.', 'sel',
  'autor', 'autora', 'autores',
  'compositor', 'compositora', 'intérprete', 'dibujante', 'guionista',
  'relator', 'rel.',
  'translator', 'trans.', 'illustrator', 'ill.', 'compiler', 'coordinator',
  'director', 'author'
];

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const relatorPattern = RELATOR_TERMS.map(escapeRegExp).join('|');
const RELATOR_END_REGEX = new RegExp(`(?:,\\s*|\\s*[\\(\\[]\\s*)(${relatorPattern})\\s*[\\)\\]]?\\s*$`, 'i');

const DATE_PAREN_REGEX = /\s*\((((?:ca\.|c\.|h\.|m\.|n\.|fl\.|aprox\.)\s*)?\d{1,4}(?:\s*-\s*(?:\d{1,4}|\?|fl\.)?)?(?:\s*(?:a\.C\.|d\.C\.|a\.\s*C\.|d\.\s*C\.|BC|AD))?|(?:ca\.\s*)?(?:s\.|siglo)\s*[IVXLCDM]+(?:\s*a\.C\.)?)\)\s*/i;
const DATE_COMMA_REGEX = /,\s*(((?:ca\.|c\.|h\.|m\.|n\.|fl\.|aprox\.)\s*)?\d{1,4}(?:\s*-\s*(?:\d{1,4}|\?|fl\.)?)?(?:\s*(?:a\.C\.|d\.C\.|a\.\s*C\.|d\.\s*C\.|BC|AD))?|(?:ca\.\s*)?(?:s\.|siglo)\s*[IVXLCDM]+(?:\s*a\.C\.)?)(?=[,\s\)]|$)/i;

const FULLER_FORM_REGEX = /\(([A-ZÁÉÍÓÚÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ\.\s]+)\)/;

/**
 * Descompone una cadena de autor personal en los subcampos estándar MARC21:
 * $a - Nombre de persona (ej: Borges, Jorge Luis)
 * $q - Forma más completa del nombre (ej: (John Ronald Reuel))
 * $d - Fechas asociadas (ej: 1899-1986, 1947-)
 * $e - Término de relación o función (ej: tr., trad., il., ed., comp.)
 */
export function decomposePersonalAuthor(raw: string): DecomposedPerson {
  let str = (raw || '').trim();
  let relator: string | undefined = undefined;
  let dates: string | undefined = undefined;
  let fullerForm: string | undefined = undefined;

  // 1. Extraer función / relator si está al final o entre corchetes/paréntesis
  const relMatch = str.match(RELATOR_END_REGEX);
  if (relMatch) {
    relator = relMatch[1].trim();
    str = str.substring(0, relMatch.index).trim();
  }

  // 2. Extraer fechas entre paréntesis
  const dateParenMatch = str.match(DATE_PAREN_REGEX);
  if (dateParenMatch) {
    dates = cleanAuthorDate(dateParenMatch[1]);
    str = (str.substring(0, dateParenMatch.index) + ' ' + str.substring(dateParenMatch.index! + dateParenMatch[0].length)).trim();
  } else {
    // Extraer fechas precedidas por coma
    const dateCommaMatch = str.match(DATE_COMMA_REGEX);
    if (dateCommaMatch) {
      dates = cleanAuthorDate(dateCommaMatch[1]);
      str = (str.substring(0, dateCommaMatch.index) + str.substring(dateCommaMatch.index! + dateCommaMatch[0].length)).trim();
    }
  }

  // 3. Extraer forma más completa del nombre en paréntesis (ej: Tolkien, J. R. R. (John Ronald Reuel))
  const fullMatch = str.match(FULLER_FORM_REGEX);
  if (fullMatch) {
    const candidate = fullMatch[1].trim();
    if (!RELATOR_TERMS.includes(candidate.toLowerCase()) && !/^\d+$/.test(candidate) && candidate.includes(' ')) {
      fullerForm = `(${candidate})`;
      str = (str.substring(0, fullMatch.index) + ' ' + str.substring(fullMatch.index! + fullMatch[0].length)).trim();
    }
  }

  // 4. Limpiar nombre resultante
  let cleanName = str.replace(/^[\s\/\,;:._\-]+/, '').replace(/[\s\/\,;:_\-]+$/, '').trim();
  cleanName = cleanPunctuation(cleanName) || cleanName;

  // Indicador 1: '1' si se entra por apellido (contiene coma), '0' si es nombre directo o de pila
  const ind1 = cleanName.includes(',') ? '1' : '0';

  return {
    name: cleanName,
    dates,
    relator,
    fullerForm,
    ind1
  };
}

/**
 * Descompone una cadena de entidad en entidad corporativa (110/710) o congreso/reunión (111/711):
 * Para 110/710:
 *   $a - Nombre de la entidad o jurisdicción
 *   $b - Entidad subalterna o unidad subordinada (ej: Facultad de..., Secretaría de...)
 *   $e - Término de relación
 * Para 111/711:
 *   $a - Nombre de la reunión / congreso
 *   $n - Número de la reunión (ej: 3º)
 *   $d - Fecha de la reunión (ej: 2004)
 *   $c - Lugar de la reunión (ej: Rosario, Argentina)
 *   $e - Término de relación
 */
export function decomposeCorporateOrMeeting(raw: string, isSecondary: boolean, tipo?: TipoResponsabilidad): DecomposedCorporateOrMeeting {
  let str = (raw || '').trim();
  let relator: string | undefined = undefined;

  // 1. Extraer relator al final si existe (ej: ", ed.", "(coord.)")
  const relMatch = str.match(RELATOR_END_REGEX);
  if (relMatch) {
    relator = relMatch[1].trim();
    str = str.substring(0, relMatch.index).trim();
  }

  // 2. Detectar si es Reunión / Congreso (111 / 711)
  const isMeeting = /^(congreso|jornadas?|simposio|simposium|conferencia|coloquio|encuentro|asamblea|seminario|taller|mesa redonda|foro|forum|meeting|conference|symposium|congress|reuni[oó]n|bienal|trienal)\b/i.test(str) ||
    /\b(congreso|jornadas|simposio|conferencia|coloquio|encuentro|asamblea|seminario|meeting|conference|symposium)\s+(internacional|nacional|regional|latinoamericano|iberoamericano|mundial|anual)\b/i.test(str);

  if (isMeeting) {
    let meetingNumber: string | undefined = undefined;
    let meetingDate: string | undefined = undefined;
    let meetingPlace: string | undefined = undefined;

    // Detectar si tiene sufijo estándar AACR2 / ISBD: (3º : 2004 : Rosario, Argentina) o (2004 : Rosario)
    const parenMatch = str.match(/\s*\(([^)]+)\)\s*$/);
    if (parenMatch && parenMatch[1].includes(':')) {
      const parts = parenMatch[1].split(':').map(p => p.trim());
      for (const part of parts) {
        if (/^\d{4}$/.test(part)) {
          meetingDate = part;
        } else if (/^(\d+[ºª\.]*|[IVXLCDM]+)$/i.test(part)) {
          meetingNumber = part;
        } else if (part.length > 0) {
          meetingPlace = part;
        }
      }
      str = str.substring(0, parenMatch.index).trim();
    }

    const cleanName = cleanPunctuation(str) || str;
    return {
      isMeeting: true,
      tag: isSecondary ? '711' : '111',
      ind1: '2', // Orden directo
      name: cleanName,
      subordinates: [],
      meetingNumber,
      meetingDate,
      meetingPlace,
      relator
    };
  }

  // 3. Entidad Corporativa / Subalterna (110 / 710)
  // Indicador 1:
  // 1: Nombre de jurisdicción (ej: Argentina, España, Provincia de..., o tipo GEOGRAFICA)
  // 2: Nombre en orden directo (ej: Universidad de Buenos Aires, UNESCO)
  let ind1 = '2';
  if (tipo === 'GEOGRAFICA' || /^(Argentina|Chile|Brasil|Uruguay|Paraguay|Bolivia|Per[uú]|Colombia|Venezuela|Ecuador|M[eé]xico|Espa[nñ]a|Francia|Italia|Estados Unidos|Reino Unido)\b/i.test(str) || /\((Provincia|Rep[uú]blica|Estado|Ciudad|Dpto\.)\)/i.test(str)) {
    ind1 = '1';
  }

  // Subordinadas: separar por ". " respetando siglas comerciales (S.A., S.R.L., Inc., etc.)
  const rawParts = str.split(/\.\s+/);
  const parts: string[] = [];
  
  for (let i = 0; i < rawParts.length; i++) {
    const p = rawParts[i].trim();
    if (!p) continue;
    if (/^(S\.?A\.?|S\.?R\.?L\.?|Inc\.?|Ltd\.?|Ltda\.?|LLC)$/i.test(p) && parts.length > 0) {
      parts[parts.length - 1] += `. ${p}`;
    } else {
      parts.push(p);
    }
  }

  const mainName = cleanPunctuation(parts[0]) || parts[0] || str;
  const subordinates = parts.slice(1).map(p => cleanPunctuation(p) || p).filter(Boolean);

  return {
    isMeeting: false,
    tag: isSecondary ? '710' : '110',
    ind1,
    name: mainName,
    subordinates,
    relator
  };
}

/**
 * Convierte un arreglo de recursos bibliográficos de Auralib a MARCXML estándar (LC MARC21 slim).
 * Genera el documento XML con líder, campos de control (001, 008), títulos con mención de responsabilidad (245 $c),
 * autores principales y secundarios, publicación, descripción física, notas, materias y existencias/ejemplares (852).
 */
export function generarMarcXml(recursos: Recurso[], nombreBiblioteca?: string): string {
  const escapeXml = (str: string | undefined | null): string => {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  };

  const getLeader = (tipoMaterial?: string): string => {
    let type = 'a'; // Material textual por defecto
    let bibLevel = 'm'; // Monografía / ítem

    switch (tipoMaterial) {
      case 'Publicación seriada':
        type = 'a';
        bibLevel = 's';
        break;
      case 'Material cartográfico':
        type = 'e';
        break;
      case 'Partituras':
        type = 'c';
        break;
      case 'Audio':
        type = 'j';
        break;
      case 'Video':
        type = 'g';
        break;
      case 'Material gráfico':
        type = 'k';
        break;
      case 'Objetos':
        type = 'r';
        break;
      case 'Manuscrito':
        type = 't';
        break;
      case 'Libro':
      default:
        type = 'a';
        bibLevel = 'm';
        break;
    }

    return `00000n${type}${bibLevel} a2200000 a 4500`;
  };

  const getField008 = (recurso: Recurso): string => {
    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const dateEntered = `${yy}${mm}${dd}`;

    const dateStatus = recurso.tipo_material === 'Publicación seriada' ? 'c' : 's';

    let year1 = '    ';
    const rawFecha = Array.isArray(recurso.fecha) ? recurso.fecha[0] : (recurso.fecha as any);
    if (rawFecha) {
      const match = String(rawFecha).match(/\b(18|19|20)\d{2}\b/);
      if (match) {
        year1 = match[0];
      } else {
        const digits = String(rawFecha).replace(/\D/g, '').slice(0, 4);
        if (digits.length === 4) year1 = digits;
      }
    }

    const year2 = '    ';

    let place = 'xx ';
    const rawLugar = Array.isArray(recurso.lugar_publicacion) ? recurso.lugar_publicacion[0] : (recurso.lugar_publicacion as any);
    if (rawLugar && (String(rawLugar).toLowerCase().includes('argentina') || String(rawLugar).toLowerCase().includes('buenos aires'))) {
      place = 'ag ';
    }

    const generalChars = '|||||||||||||||||';
    const lang = 'spa';
    const mod = ' ';
    const source = 'd';

    const f008 = `${dateEntered}${dateStatus}${year1}${year2}${place}${generalChars}${lang}${mod}${source}`;
    return f008.length === 40 ? f008 : f008.padEnd(40, ' ').slice(0, 40);
  };

  const xmlRecords: string[] = [];

  for (const r of recursos) {
    const lines: string[] = [];
    lines.push('  <record>');
    lines.push(`    <leader>${getLeader(r.tipo_material)}</leader>`);
    lines.push(`    <controlfield tag="001">${escapeXml(String(r.id))}</controlfield>`);
    lines.push(`    <controlfield tag="008">${getField008(r)}</controlfield>`);

    // 020 / 022 - Números Normalizados (ISBN / ISSN)
    const rawNums: string[] = [];
    if (Array.isArray(r.numero_normalizado)) rawNums.push(...r.numero_normalizado);
    if (Array.isArray(r.numero_nomalizado)) rawNums.push(...r.numero_nomalizado);
    if (Array.isArray((r as any).isbn)) rawNums.push(...(r as any).isbn);
    const uniqueNums = Array.from(new Set(rawNums.map(n => cleanPunctuation(n)).filter(Boolean))) as string[];

    for (const num of uniqueNums) {
      const isIssn = r.tipo_material === 'Publicación seriada' || /^\d{4}-\d{3}[\dX]$/i.test(num);
      const tag = isIssn ? '022' : '020';
      lines.push(`    <datafield tag="${tag}" ind1=" " ind2=" ">`);
      lines.push(`      <subfield code="a">${escapeXml(num)}</subfield>`);
      lines.push('    </datafield>');
    }

    // 100 / 110 / 111 / 130 - Responsabilidad Principal y Asiento Principal por Título Uniforme
    const respPrinc = r.responsabilidad_principal;
    const hasPrincipal = !!(respPrinc && respPrinc.nombre && respPrinc.nombre.trim());

    if (hasPrincipal) {
      if (respPrinc.tipo === 'AUTOR') {
        const p = decomposePersonalAuthor(respPrinc.nombre);
        lines.push(`    <datafield tag="100" ind1="${p.ind1}" ind2=" ">`);
        lines.push(`      <subfield code="a">${escapeXml(p.name)}</subfield>`);
        if (p.fullerForm) {
          lines.push(`      <subfield code="q">${escapeXml(p.fullerForm)}</subfield>`);
        }
        if (p.dates) {
          lines.push(`      <subfield code="d">${escapeXml(p.dates)}</subfield>`);
        }
        if (p.relator) {
          lines.push(`      <subfield code="e">${escapeXml(p.relator)}</subfield>`);
        }
        lines.push('    </datafield>');
      } else {
        const c = decomposeCorporateOrMeeting(respPrinc.nombre, false, respPrinc.tipo);
        lines.push(`    <datafield tag="${c.tag}" ind1="${c.ind1}" ind2=" ">`);
        lines.push(`      <subfield code="a">${escapeXml(c.name)}</subfield>`);
        if (c.isMeeting) {
          if (c.meetingNumber) {
            lines.push(`      <subfield code="n">${escapeXml(c.meetingNumber)}</subfield>`);
          }
          if (c.meetingDate) {
            lines.push(`      <subfield code="d">${escapeXml(c.meetingDate)}</subfield>`);
          }
          if (c.meetingPlace) {
            lines.push(`      <subfield code="c">${escapeXml(c.meetingPlace)}</subfield>`);
          }
        } else {
          for (const sub of c.subordinates) {
            lines.push(`      <subfield code="b">${escapeXml(sub)}</subfield>`);
          }
        }
        if (c.relator) {
          lines.push(`      <subfield code="e">${escapeXml(c.relator)}</subfield>`);
        }
        lines.push('    </datafield>');
      }
    } else if (r.titulo_uniforme && r.titulo_uniforme.trim()) {
      // 130 - Asiento principal: Título Uniforme (cuando no existe autor o entidad principal)
      lines.push('    <datafield tag="130" ind1="0" ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.titulo_uniforme) || r.titulo_uniforme.trim())}</subfield>`);
      if (r.instrumentacion && r.instrumentacion.trim()) {
        lines.push(`      <subfield code="m">${escapeXml(cleanPunctuation(r.instrumentacion) || r.instrumentacion.trim())}</subfield>`);
      }
      if (r.clave_tono && r.clave_tono.trim()) {
        lines.push(`      <subfield code="r">${escapeXml(cleanPunctuation(r.clave_tono) || r.clave_tono.trim())}</subfield>`);
      }
      lines.push('    </datafield>');
    }

    // 222 - Título Clave (Publicaciones Seriadas)
    if (r.titulo_clave && r.titulo_clave.trim()) {
      lines.push('    <datafield tag="222" ind1=" " ind2="0">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.titulo_clave) || r.titulo_clave.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 240 - Título Uniforme (cuando existe autor o entidad principal en 100/110/111)
    if (hasPrincipal && r.titulo_uniforme && r.titulo_uniforme.trim()) {
      lines.push('    <datafield tag="240" ind1="1" ind2="0">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.titulo_uniforme) || r.titulo_uniforme.trim())}</subfield>`);
      if (r.instrumentacion && r.instrumentacion.trim()) {
        lines.push(`      <subfield code="m">${escapeXml(cleanPunctuation(r.instrumentacion) || r.instrumentacion.trim())}</subfield>`);
      }
      if (r.clave_tono && r.clave_tono.trim()) {
        lines.push(`      <subfield code="r">${escapeXml(cleanPunctuation(r.clave_tono) || r.clave_tono.trim())}</subfield>`);
      }
      lines.push('    </datafield>');
    }

    // 245 - Título y Mención de Responsabilidad (MARC 245 $a $b $c $h)
    const ind1_245 = hasPrincipal ? '1' : '0';
    lines.push(`    <datafield tag="245" ind1="${ind1_245}" ind2="0">`);
    
    // Título y subtítulo
    const fullTitulo = r.titulo || 'Sin título';
    if (fullTitulo.includes(' : ')) {
      const parts = fullTitulo.split(' : ');
      const mainPart = parts[0];
      const subPart = parts.slice(1).join(' : ');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(mainPart) || mainPart.trim())}</subfield>`);
      lines.push(`      <subfield code="b">${escapeXml(cleanPunctuation(subPart) || subPart.trim())}</subfield>`);
    } else {
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(fullTitulo) || fullTitulo.trim())}</subfield>`);
    }

    // Subcampo $h (Designación General de Material)
    if (r.soporte_fisico && r.soporte_fisico.trim()) {
      lines.push(`      <subfield code="h">[${escapeXml(cleanPunctuation(r.soporte_fisico) || r.soporte_fisico.trim())}]</subfield>`);
    }

    // Subcampo $c (Mención de Responsabilidad - MARC21 245 $c)
    if (r.mencion_responsabilidad && r.mencion_responsabilidad.trim()) {
      lines.push(`      <subfield code="c">${escapeXml(cleanPunctuation(r.mencion_responsabilidad) || r.mencion_responsabilidad.trim())}</subfield>`);
    }
    lines.push('    </datafield>');

    // 246 - Variante del Título
    if (r.variante_titulo && r.variante_titulo.trim()) {
      lines.push('    <datafield tag="246" ind1="3" ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.variante_titulo) || r.variante_titulo.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 250 - Edición
    if (r.edicion && r.edicion.trim()) {
      lines.push('    <datafield tag="250" ind1=" " ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.edicion) || r.edicion.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 255 - Datos Matemáticos Cartográficos
    if (r.escala || r.proyeccion || r.coordenadas) {
      lines.push('    <datafield tag="255" ind1=" " ind2=" ">');
      if (r.escala && r.escala.trim()) {
        lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.escala) || r.escala.trim())}</subfield>`);
      }
      if (r.proyeccion && r.proyeccion.trim()) {
        lines.push(`      <subfield code="b">${escapeXml(cleanPunctuation(r.proyeccion) || r.proyeccion.trim())}</subfield>`);
      }
      if (r.coordenadas && r.coordenadas.trim()) {
        lines.push(`      <subfield code="c">${escapeXml(cleanPunctuation(r.coordenadas) || r.coordenadas.trim())}</subfield>`);
      }
      lines.push('    </datafield>');
    }

    // 260 - Publicación (Lugar, Editor, Fecha)
    const lugares = (Array.isArray(r.lugar_publicacion) ? r.lugar_publicacion : (r.lugar_publicacion ? [r.lugar_publicacion] : [])).filter(Boolean);
    const editores = (Array.isArray(r.editor) ? r.editor : (r.editor ? [r.editor] : [])).filter(Boolean);
    const fechas = (Array.isArray(r.fecha) ? r.fecha : (r.fecha ? [r.fecha] : [])).filter(Boolean);

    if (lugares.length > 0 || editores.length > 0 || fechas.length > 0) {
      lines.push('    <datafield tag="260" ind1=" " ind2=" ">');
      for (const lug of lugares) {
        lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(lug) || lug.trim())}</subfield>`);
      }
      for (const ed of editores) {
        lines.push(`      <subfield code="b">${escapeXml(cleanPunctuation(ed) || ed.trim())}</subfield>`);
      }
      for (const fec of fechas) {
        lines.push(`      <subfield code="c">${escapeXml(cleanPunctuation(fec) || fec.trim())}</subfield>`);
      }
      lines.push('    </datafield>');
    }

    // 300 - Descripción Física
    const ext = r.extension || r.formato_audio || r.formato_video || r.descripcion_objeto;
    const detalles = r.otros_detalles_fisicos || r.color || r.sistema_grabacion || r.detalles_reproduccion;
    const dims = r.dimensiones || r.dimensiones_3d;
    const matComp = r.material_complementario;

    if (ext || detalles || dims || matComp) {
      lines.push('    <datafield tag="300" ind1=" " ind2=" ">');
      if (ext && ext.trim()) {
        lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(ext) || ext.trim())}</subfield>`);
      }
      if (detalles && detalles.trim()) {
        lines.push(`      <subfield code="b">${escapeXml(cleanPunctuation(detalles) || detalles.trim())}</subfield>`);
      }
      if (dims && dims.trim()) {
        lines.push(`      <subfield code="c">${escapeXml(cleanPunctuation(dims) || dims.trim())}</subfield>`);
      }
      if (matComp && matComp.trim()) {
        lines.push(`      <subfield code="e">${escapeXml(cleanPunctuation(matComp) || matComp.trim())}</subfield>`);
      }
      lines.push('    </datafield>');
    }

    // 306 - Duración
    if (r.duracion && r.duracion.trim()) {
      lines.push('    <datafield tag="306" ind1=" " ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.duracion) || r.duracion.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 310 - Frecuencia
    if (r.frecuencia && r.frecuencia.trim()) {
      lines.push('    <datafield tag="310" ind1=" " ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.frecuencia) || r.frecuencia.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 362 - Volumen / Número / Designación cronológica
    if (r.volumen_numero && r.volumen_numero.trim()) {
      lines.push('    <datafield tag="362" ind1="0" ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.volumen_numero) || r.volumen_numero.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 382 - Instrumentación (si no fue incluida en 240)
    if (r.instrumentacion && r.instrumentacion.trim() && !r.titulo_uniforme) {
      lines.push('    <datafield tag="382" ind1="0" ind2="1">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.instrumentacion) || r.instrumentacion.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 490 - Serie / Colección
    const colecciones = (Array.isArray(r.coleccion) ? r.coleccion : (r.coleccion ? [r.coleccion] : [])).filter(Boolean);
    for (const col of colecciones) {
      lines.push('    <datafield tag="490" ind1="0" ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(col) || col.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 500 - Notas
    if (r.notas && Array.isArray(r.notas)) {
      for (const nota of r.notas) {
        if (nota && nota.trim()) {
          lines.push('    <datafield tag="500" ind1=" " ind2=" ">');
          lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(nota) || nota.trim())}</subfield>`);
          lines.push('    </datafield>');
        }
      }
    }

    // 502 - Tesis
    if (r.tesis && r.tesis.trim()) {
      lines.push('    <datafield tag="502" ind1=" " ind2=" ">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.tesis) || r.tesis.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // 505 - Contenido
    if (r.contenido && Array.isArray(r.contenido)) {
      const contItems = r.contenido.map(c => cleanPunctuation(c) || c?.trim()).filter(Boolean);
      if (contItems.length > 0) {
        lines.push('    <datafield tag="505" ind1="0" ind2=" ">');
        lines.push(`      <subfield code="a">${escapeXml(contItems.join(' -- '))}</subfield>`);
        lines.push('    </datafield>');
      }
    }

    // 650 - Temas / Materias
    if (r.temas && Array.isArray(r.temas)) {
      for (const tema of r.temas) {
        if (tema && tema.trim()) {
          lines.push('    <datafield tag="650" ind1=" " ind2="4">');
          lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(tema) || tema.trim())}</subfield>`);
          lines.push('    </datafield>');
        }
      }
    }

    // 700 / 710 / 711 - Responsabilidades Secundarias
    if (r.responsabilidad_secundaria && Array.isArray(r.responsabilidad_secundaria)) {
      for (const sec of r.responsabilidad_secundaria) {
        if (!sec.nombre || !sec.nombre.trim()) continue;
        if (respPrinc && esAutorDuplicado(respPrinc.nombre, sec.nombre)) continue;

        if (sec.tipo === 'AUTOR') {
          const p = decomposePersonalAuthor(sec.nombre);
          lines.push(`    <datafield tag="700" ind1="${p.ind1}" ind2=" ">`);
          lines.push(`      <subfield code="a">${escapeXml(p.name)}</subfield>`);
          if (p.fullerForm) {
            lines.push(`      <subfield code="q">${escapeXml(p.fullerForm)}</subfield>`);
          }
          if (p.dates) {
            lines.push(`      <subfield code="d">${escapeXml(p.dates)}</subfield>`);
          }
          if (p.relator) {
            lines.push(`      <subfield code="e">${escapeXml(p.relator)}</subfield>`);
          }
          lines.push('    </datafield>');
        } else {
          const c = decomposeCorporateOrMeeting(sec.nombre, true, sec.tipo);
          lines.push(`    <datafield tag="${c.tag}" ind1="${c.ind1}" ind2=" ">`);
          lines.push(`      <subfield code="a">${escapeXml(c.name)}</subfield>`);
          if (c.isMeeting) {
            if (c.meetingNumber) {
              lines.push(`      <subfield code="n">${escapeXml(c.meetingNumber)}</subfield>`);
            }
            if (c.meetingDate) {
              lines.push(`      <subfield code="d">${escapeXml(c.meetingDate)}</subfield>`);
            }
            if (c.meetingPlace) {
              lines.push(`      <subfield code="c">${escapeXml(c.meetingPlace)}</subfield>`);
            }
          } else {
            for (const sub of c.subordinates) {
              lines.push(`      <subfield code="b">${escapeXml(sub)}</subfield>`);
            }
          }
          if (c.relator) {
            lines.push(`      <subfield code="e">${escapeXml(c.relator)}</subfield>`);
          }
          lines.push('    </datafield>');
        }
      }
    }

    // 856 - Recurso Electrónico (URL)
    if (r.url_recurso && r.url_recurso.trim()) {
      lines.push('    <datafield tag="856" ind1="4" ind2="0">');
      lines.push(`      <subfield code="u">${escapeXml(r.url_recurso.trim())}</subfield>`);
      lines.push('      <subfield code="z">Acceso al recurso en línea</subfield>');
      lines.push('    </datafield>');
    }

    // 866 - Existencias en Seriadas
    if (r.existencias && r.existencias.trim()) {
      lines.push('    <datafield tag="866" ind1=" " ind2="0">');
      lines.push(`      <subfield code="a">${escapeXml(cleanPunctuation(r.existencias) || r.existencias.trim())}</subfield>`);
      lines.push('    </datafield>');
    }

    // Holdings y Ejemplares (852 para MARC21 / VuFind / Koha)
    const biblio = nombreBiblioteca || 'Biblioteca';
    if (r.ejemplares && Array.isArray(r.ejemplares) && r.ejemplares.length > 0) {
      for (const ej of r.ejemplares) {
        const inv = cleanPunctuation(ej.inventario) || ej.inventario?.trim() || '';
        const rawUbic = cleanPunctuation(ej.ubicacion) || ej.ubicacion?.trim() || '';

        // Signatura topográfica completa de Auralib en subcampo $h (estándar MARC21 para call number sin desglose)
        // 852 (MARC21 estándar de ubicación y fondos)
        lines.push('    <datafield tag="852" ind1=" " ind2=" ">');
        lines.push(`      <subfield code="a">${escapeXml(biblio)}</subfield>`);
        if (rawUbic) {
          lines.push(`      <subfield code="h">${escapeXml(rawUbic)}</subfield>`);
        }
        if (inv) {
          lines.push(`      <subfield code="p">${escapeXml(inv)}</subfield>`);
        }
        lines.push('    </datafield>');
      }
    }

    lines.push('  </record>');
    xmlRecords.push(lines.join('\n'));
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<collection xmlns="http://www.loc.gov/MARC21/slim"
            xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
            xsi:schemaLocation="http://www.loc.gov/MARC21/slim http://www.loc.gov/standards/marcxml/schema/MARC21slim.xsd">
${xmlRecords.join('\n')}
</collection>
`;
}
