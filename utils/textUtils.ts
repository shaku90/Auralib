/**
 * Utilidades de manipulación y normalización de texto para Auralib
 */

/**
 * Normaliza una cadena de texto quitando acentos, diacríticos y convirtiéndola a minúsculas.
 * Ideal para búsquedas insensibles a mayúsculas y acentos.
 */
export const normalizarTexto = (texto: string): string => {
  return (texto || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
};

const OPEN_DATE_TAIL_REGEX = /(?:\b|\()(?:\d{1,4}|ca\.\s*\d{1,4}|fl\.\s*\d{1,4})\s*-\s*[\s\/\,;:._]*$/i;
const OPEN_DATE_NORMALIZE_REGEX = /((?:\b|\()(?:\d{1,4}|ca\.\s*\d{1,4}|fl\.\s*\d{1,4}))\s*-\s*$/;
const OPEN_DATE_CLIP_REGEX = /((?:\b|\()(?:\d{1,4}|ca\.\s*\d{1,4}|fl\.\s*\d{1,4})-).*$/;

/**
 * Normaliza puntuación inicial/final respetando fechas abiertas de autores vivos (ej: "1968-").
 */
const cleanWithOpenDate = (
  str: string | undefined,
  leadingRegex: RegExp,
  abbreviationRegex: RegExp
): string | undefined => {
  if (!str) return undefined;
  let s = str.trim().replace(leadingRegex, '').trim();

  if (OPEN_DATE_TAIL_REGEX.test(s)) {
    // Quitar únicamente puntuación externa tras el guion (ej: "1968-." o "1968-,")
    s = s.replace(/[\s\/\,;:._]+$/, '').trim();
    s = s.replace(OPEN_DATE_NORMALIZE_REGEX, '$1-');
    if (!s.endsWith('-')) {
      s = s.replace(OPEN_DATE_CLIP_REGEX, '$1').trim();
    }
  } else {
    s = s.replace(/[\s\/\,;:_\-]+$/, '').trim();
    if (s.endsWith('.') && !abbreviationRegex.test(s)) {
      s = s.slice(0, -1).replace(/[\s\/\,;:_\-]+$/, '').trim();
    }
  }

  return s || undefined;
};

/**
 * Limpia la puntuación inicial y final estándar en catalogación (ej: " /", " ,", " :", etc.),
 * conservando el guion medio al final cuando se trate de fechas abiertas de autores vivos (ej: "1968-", "ca. 1950-").
 */
export const cleanPunctuation = (str?: string): string | undefined =>
  cleanWithOpenDate(str, /^[\s\/\,;:._\-]+/, /\b[a-zA-ZáéíóúüñÁÉÍÓÚÜÑ]{1,4}\.$/);

/**
 * Limpia y normaliza fechas asociadas a autoridades o responsabilidades (MARC 21 subcampo $d),
 * conservando estrictamente el guion medio para autores vivos (ej: "1968-", "ca. 1950-").
 */
export const cleanAuthorDate = (str?: string): string | undefined =>
  cleanWithOpenDate(str, /^[\s\/\,;:._]+/, /\b(ca|c|fl|aprox|a\.C|d\.C)\.$/i);

/**
 * Normaliza y compara dos nombres de autor para detectar si son el mismo.
 */
export const esAutorDuplicado = (nombre1?: string, nombre2?: string): boolean => {
  if (!nombre1 || !nombre2) return false;

  const normalizar = (str: string) =>
    normalizarTexto(str)
      .replace(/\((autor|coautor|editor|compilador|director|colaborador|otro|corporativa|geografica)\)/gi, '')
      .replace(/[^a-z0-9]/gi, '')
      .trim();

  const n1 = normalizar(nombre1);
  const n2 = normalizar(nombre2);

  return Boolean(n1 && n2 && n1 === n2);
};
