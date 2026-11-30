import { TipoMaterial } from '../types';
import { cleanAuthorDate, cleanPunctuation } from './textUtils';

/**
 * Utilidades compartidas de interpretación y formateo de campos MARC21.
 */

export interface MarcPersonInput {
  a?: string;
  q?: string;
  d?: string;
  e?: string;
}

export interface MarcCorporateInput {
  a?: string;
  b?: string[];
  e?: string;
}

export interface MarcMeetingInput {
  a?: string;
  n?: string;
  d?: string;
  c?: string;
  e?: string;
}

export interface MaterialDetectionInput {
  recType: string;
  bibLevel: string;
  gmd: string;
  physicalDesc: string;
  hasSerialIndicators: boolean;
  worksheet902?: string;
}

/**
 * Formatea un autor personal MARC21 (campos 100 / 700) combinando $a, $q, $d y $e.
 */
export function formatMarcPerson(input: MarcPersonInput): string | undefined {
  const name = cleanPunctuation(input.a);
  if (!name) return undefined;

  const fuller = cleanPunctuation(input.q);
  const dates = cleanAuthorDate(input.d);
  const relator = cleanPunctuation(input.e);

  let fullName = name;
  if (fuller) fullName += ` ${fuller.startsWith('(') ? fuller : `(${fuller})`}`;
  if (dates) fullName += `, ${dates}`;
  if (relator) fullName += `, ${relator}`;
  return fullName;
}

/**
 * Formatea una entidad corporativa MARC21 (campos 110 / 710) combinando $a, $b y $e.
 */
export function formatMarcCorporate(input: MarcCorporateInput): string | undefined {
  const name = cleanPunctuation(input.a);
  if (!name) return undefined;

  const subUnits = (input.b || []).map(v => cleanPunctuation(v)).filter((v): v is string => Boolean(v));
  const relator = cleanPunctuation(input.e);

  let fullName = subUnits.length > 0 ? `${name}. ${subUnits.join('. ')}` : name;
  if (relator) fullName += `, ${relator}`;
  return fullName;
}

/**
 * Formatea un congreso o evento MARC21 (campos 111 / 711) combinando $a, $n, $d, $c y $e.
 */
export function formatMarcMeeting(input: MarcMeetingInput): string | undefined {
  const name = cleanPunctuation(input.a);
  if (!name) return undefined;

  const qualifiers = [
    cleanPunctuation(input.n),
    cleanPunctuation(input.d),
    cleanPunctuation(input.c),
  ].filter((v): v is string => Boolean(v));
  const relator = cleanPunctuation(input.e);

  let fullName = qualifiers.length > 0 ? `${name} (${qualifiers.join(' : ')})` : name;
  if (relator) fullName += `, ${relator}`;
  return fullName;
}

/**
 * Limpia el subcampo 300 $b (Otros detalles físicos) removiendo separadores ISBD
 * y asegurando que termine en punto (ej. "fot. byn ;" -> "fot. byn.").
 */
export function cleanMarcOtrosDetallesFisicos(str?: string): string | undefined {
  if (!str) return undefined;
  const cleaned = str
    .trim()
    .replace(/^[\s\/\,;:._+\-]+/, '')
    .replace(/[\s\/\,;:_+\-]+$/, '')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.endsWith('.') ? cleaned : `${cleaned}.`;
}

/**
 * Limpia el subcampo 300 $c (Dimensiones) evitando que se cuele el signo "+"
 * que introduce al material complementario ($e) en MARC 21.
 */
export function cleanMarcDimensiones(str?: string): string | undefined {
  if (!str) return undefined;
  const cleaned = str
    .trim()
    .replace(/^[\s\/\,;:._+\-]+/, '')
    .replace(/[\s+]+$/, '')
    .trim();
  return cleanPunctuation(cleaned);
}

/**
 * Limpia el subcampo 300 $e (Material complementario) removiendo puntuación final
 * incluido el punto de cierre del campo 300 (ej. "1 CD-ROM." -> "1 CD-ROM").
 */
export function cleanMarcMaterialComplementario(str?: string): string | undefined {
  if (!str) return undefined;
  const cleaned = str
    .trim()
    .replace(/^[\s\/\,;:._+\-]+/, '')
    .replace(/[\s\/\,;:._+\-]+$/, '')
    .trim();
  return cleaned || undefined;
}

const includesAny = (source: string, keywords: string[]): boolean =>
  keywords.some(kw => source.includes(kw));

/**
 * Determina el tipo de material de Auralib a partir del Leader MARC21,
 * el subcampo 245 $h (GMD), la descripción física (300) y, opcionalmente,
 * la hoja de trabajo Aguapey (campo 902).
 */
export function detectMarcMaterialType({
  recType,
  bibLevel,
  gmd,
  physicalDesc,
  hasSerialIndicators,
  worksheet902,
}: MaterialDetectionInput): string {
  const rt = recType.toLowerCase();
  const bl = bibLevel.toLowerCase();
  const gmdLower = gmd.toLowerCase();
  const physLower = physicalDesc.toLowerCase();

  if (hasSerialIndicators || bl === 's' || bl === 'b' || bl === 'i') {
    return TipoMaterial.PUBLICACION_SERIADA;
  }

  // Hojas de trabajo específicas de Aguapey (campo 902)
  if (worksheet902) {
    switch (worksheet902) {
      case '1':
      case '7':
        return TipoMaterial.LIBRO;
      case '2':
        return TipoMaterial.AUDIO;
      case '3':
        return TipoMaterial.MATERIAL_CARTOGRAFICO;
      case '4':
        return TipoMaterial.PUBLICACION_SERIADA;
      case '5': {
        const isVideo =
          includesAny(gmdLower, ['video', 'película', 'proyec', 'audiovisual']) ||
          includesAny(physLower, ['video', 'película', 'vhs', 'dvd', 'carrete', 'min.']);
        if (isVideo) return TipoMaterial.VIDEO;

        const isGraphic =
          includesAny(gmdLower, ['gráfi', 'foto', 'diapos', 'pintura', 'dibujo', 'estampa', 'lámina']) ||
          includesAny(physLower, ['fotografía', 'diapositiva', 'lámina', 'transparencia', 'estampa', 'dibujo']);
        return isGraphic ? TipoMaterial.MATERIAL_GRAFICO : TipoMaterial.VIDEO;
      }
      case '6': {
        const isAudio =
          includesAny(gmdLower, ['grabación', 'sonor', 'audio', 'disco', 'casete']) ||
          includesAny(physLower, ['disco', 'casete', 'grabación', 'sonido', 'cinta', 'cd']);
        return isAudio ? TipoMaterial.AUDIO : TipoMaterial.PARTITURAS;
      }
      case '8':
        return TipoMaterial.OBJETOS;
    }
  }

  // Clasificación estándar por Leader MARC21, GMD y descripción física
  if (rt === 'e' || rt === 'f' || gmdLower.includes('carto') || includesAny(physLower, ['mapa', 'globo'])) {
    return TipoMaterial.MATERIAL_CARTOGRAFICO;
  }
  if (rt === 'c' || rt === 'd' || includesAny(gmdLower, ['partit', 'música']) || physLower.includes('partitura')) {
    return TipoMaterial.PARTITURAS;
  }
  if (rt === 'i' || rt === 'j' || includesAny(gmdLower, ['sonor', 'grabación', 'audio']) || includesAny(physLower, ['disco', 'casete'])) {
    return TipoMaterial.AUDIO;
  }
  if (rt === 'g' || includesAny(gmdLower, ['video', 'película', 'proyec']) || includesAny(physLower, ['video', 'película', 'dvd'])) {
    return TipoMaterial.VIDEO;
  }
  if (rt === 'k' || includesAny(gmdLower, ['gráfi', 'foto', 'diapos', 'pintura']) || includesAny(physLower, ['fotografía', 'lámina'])) {
    return TipoMaterial.MATERIAL_GRAFICO;
  }
  if (rt === 'r' || includesAny(gmdLower, ['objet', 'juego', 'maquet', 'modelo', 'realia'])) {
    return TipoMaterial.OBJETOS;
  }
  if (rt === 't') {
    return TipoMaterial.MANUSCRITO;
  }
  if (includesAny(gmdLower, ['seriad', 'periód', 'revista']) || physLower.includes(' v.')) {
    return TipoMaterial.PUBLICACION_SERIADA;
  }

  return TipoMaterial.LIBRO;
}
