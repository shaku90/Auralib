import net from 'net';
import type {
  Z3950MarcField,
  Z3950MarcSubfield,
  Z3950ParsedRecord,
  Z3950SearchField,
  Z3950SearchResult,
  Z3950ServerConfig,
  Z3950TestResult,
} from '../types';

export type Z3950ServerInput = Omit<Z3950ServerConfig, 'activo'> & { activo?: boolean };

// ============================================================================
// Codificación y Decodificación ASN.1 BER (ISO 23950 / ANSI Z39.50)
// ============================================================================

const TAG_CLASS = {
  UNIVERSAL: 0x00,
  APPLICATION: 0x40,
  CONTEXT: 0x80,
  PRIVATE: 0xc0,
} as const;

function encodeBerTag(tagClass: number, constructed: boolean, tagNumber: number): Buffer {
  const cBit = constructed ? 0x20 : 0x00;
  if (tagNumber < 31) {
    return Buffer.from([tagClass | cBit | tagNumber]);
  }
  const bytes: number[] = [];
  let n = tagNumber;
  bytes.unshift(n & 0x7f);
  n >>= 7;
  while (n > 0) {
    bytes.unshift((n & 0x7f) | 0x80);
    n >>= 7;
  }
  return Buffer.from([tagClass | cBit | 0x1f, ...bytes]);
}

function encodeBerLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const lenBytes: number[] = [];
  let n = length;
  while (n > 0) {
    lenBytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | lenBytes.length, ...lenBytes]);
}

function encodeTLV(tag: Buffer, value: Buffer): Buffer {
  return Buffer.concat([tag, encodeBerLength(value.length), value]);
}

function ctxPrim(tagNum: number, value: Buffer): Buffer {
  return encodeTLV(encodeBerTag(TAG_CLASS.CONTEXT, false, tagNum), value);
}

function ctxCons(tagNum: number, children: Buffer[]): Buffer {
  return encodeTLV(encodeBerTag(TAG_CLASS.CONTEXT, true, tagNum), Buffer.concat(children));
}

function univSeq(children: Buffer[]): Buffer {
  return encodeTLV(Buffer.from([0x30]), Buffer.concat(children));
}

function encodeIntegerValue(num: number): Buffer {
  if (num === 0) return Buffer.from([0x00]);
  const bytes: number[] = [];
  let n = Math.trunc(num);
  if (n > 0) {
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n = Math.floor(n / 256);
    }
    if (bytes[0] & 0x80) {
      bytes.unshift(0x00);
    }
  } else {
    // Complemento a 2 para enteros negativos si hiciera falta
    let val = n;
    while (true) {
      bytes.unshift(val & 0xff);
      val >>= 8;
      if ((val === -1 && (bytes[0] & 0x80) !== 0) || (val === 0 && (bytes[0] & 0x80) === 0)) {
        break;
      }
      if (bytes.length >= 8) break;
    }
  }
  return Buffer.from(bytes);
}

function encodeBooleanValue(val: boolean): Buffer {
  return Buffer.from([val ? 0xff : 0x00]);
}

function encodeOIDValue(oid: string): Buffer {
  const parts = oid.split('.').map(p => parseInt(p, 10));
  if (parts.length < 2) return Buffer.alloc(0);
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const sub: number[] = [];
    sub.unshift(v & 0x7f);
    v >>= 7;
    while (v > 0) {
      sub.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...sub);
  }
  return Buffer.from(out);
}

function encodeOID(oid: string): Buffer {
  return encodeTLV(Buffer.from([0x06]), encodeOIDValue(oid));
}

function encodeBitString(bits: number[], totalBits?: number): Buffer {
  const maxBit = Math.max(...bits, totalBits ? totalBits - 1 : 0);
  const bitCount = Math.max(totalBits || 0, maxBit + 1);
  const byteCount = Math.ceil(bitCount / 8) || 1;
  const unusedBits = byteCount * 8 - bitCount;
  const bytes = Buffer.alloc(byteCount + 1, 0);
  bytes[0] = unusedBits;
  for (const bit of bits) {
    const byteIdx = 1 + Math.floor(bit / 8);
    const bitInByte = 7 - (bit % 8);
    bytes[byteIdx] |= 1 << bitInByte;
  }
  return bytes;
}

// ============================================================================
// Lectura Recursiva de Paquetes ASN.1 BER (Soporta Longitud Definida e Indefinida)
// ============================================================================

interface BerNode {
  tagClass: number;
  constructed: boolean;
  tagNumber: number;
  value: Buffer;
  children?: BerNode[];
  totalLength: number;
}

function decodeBerHeader(buf: Buffer, offset: number): {
  tagClass: number;
  constructed: boolean;
  tagNumber: number;
  length: number | null; // null = longitud indefinida (0x80)
  headerLength: number;
} | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  const tagClass = first & 0xc0;
  const constructed = (first & 0x20) !== 0;
  let tagNumber = first & 0x1f;
  let pos = offset + 1;

  if (tagNumber === 0x1f) {
    tagNumber = 0;
    while (true) {
      if (pos >= buf.length) return null;
      const b = buf[pos++];
      tagNumber = (tagNumber << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
  }

  if (pos >= buf.length) return null;
  const lenByte = buf[pos++];
  let length: number | null = null;

  if (lenByte === 0x80) {
    length = null; // Indefinida
  } else if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (pos + numOctets > buf.length) return null;
    let len = 0;
    for (let i = 0; i < numOctets; i++) {
      len = len * 256 + buf[pos++];
    }
    length = len;
  }

  return {
    tagClass,
    constructed,
    tagNumber,
    length,
    headerLength: pos - offset,
  };
}

function parseBerNode(buf: Buffer, offset: number): BerNode | null {
  const hdr = decodeBerHeader(buf, offset);
  if (!hdr) return null;

  const contentStart = offset + hdr.headerLength;

  if (hdr.length !== null) {
    if (contentStart + hdr.length > buf.length) return null;
    const value = buf.subarray(contentStart, contentStart + hdr.length);
    let children: BerNode[] | undefined = undefined;
    if (hdr.constructed) {
      children = [];
      let cPos = 0;
      while (cPos < value.length) {
        const child = parseBerNode(value, cPos);
        if (!child) return null;
        children.push(child);
        cPos += child.totalLength;
      }
    }
    return {
      tagClass: hdr.tagClass,
      constructed: hdr.constructed,
      tagNumber: hdr.tagNumber,
      value,
      children,
      totalLength: hdr.headerLength + hdr.length,
    };
  }

  // Longitud indefinida: leer hijos hasta encontrar EOC (0x00 0x00)
  const children: BerNode[] = [];
  let pos = contentStart;
  while (true) {
    if (pos + 1 >= buf.length) return null;
    if (buf[pos] === 0x00 && buf[pos + 1] === 0x00) {
      const value = buf.subarray(contentStart, pos);
      return {
        tagClass: hdr.tagClass,
        constructed: hdr.constructed,
        tagNumber: hdr.tagNumber,
        value,
        children,
        totalLength: pos + 2 - offset,
      };
    }
    const child = parseBerNode(buf, pos);
    if (!child) return null;
    children.push(child);
    pos += child.totalLength;
  }
}

function decodeInteger(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let val = (buf[0] & 0x80) ? -1 : 0;
  for (let i = 0; i < buf.length; i++) {
    val = val * 256 + buf[i];
  }
  return val;
}

function decodeOID(buf: Buffer): string {
  if (buf.length === 0) return '';
  const first = buf[0];
  const parts: number[] = [Math.floor(first / 40), first % 40];
  let pos = 1;
  while (pos < buf.length) {
    let val = 0;
    while (pos < buf.length) {
      const b = buf[pos++];
      val = (val << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    parts.push(val);
  }
  return parts.join('.');
}

function findChild(node: BerNode, tagClass: number, tagNumber: number): BerNode | undefined {
  return node.children?.find(c => c.tagClass === tagClass && c.tagNumber === tagNumber);
}

function findCtxChild(node: BerNode, tagNumber: number): BerNode | undefined {
  return findChild(node, TAG_CLASS.CONTEXT, tagNumber);
}

// ============================================================================
// Construcción de APDUs Z39.50
// ============================================================================

const OID_BIB1 = '1.2.840.10003.3.1';
const OID_USMARC = '1.2.840.10003.5.10';
const OID_UNIMARC = '1.2.840.10003.5.1';

function getRecordSyntaxOid(syntax: Z3950ServerInput['sintaxis']): string {
  if (syntax === 'UNIMARC') return OID_UNIMARC;
  return OID_USMARC; // MARC21 y USMARC comparten OID 1.2.840.10003.5.10
}

function buildInitializeRequest(server: Z3950ServerInput): Buffer {
  const children: Buffer[] = [
    // Versión del protocolo [3] IMPLICIT BIT STRING (v1=0, v2=1, v3=2)
    ctxPrim(3, encodeBitString([0, 1, 2], 3)),
    // Opciones soportadas [4] IMPLICIT BIT STRING (search=0, present=1, namedResultSets=14)
    ctxPrim(4, encodeBitString([0, 1, 14], 15)),
    // Tamaño de mensaje preferido [5] IMPLICIT INTEGER
    ctxPrim(5, encodeIntegerValue(1048576)),
    // Tamaño máximo excepcional de registro [6] IMPLICIT INTEGER
    ctxPrim(6, encodeIntegerValue(1048576)),
  ];

  const user = (server.usuario || '').trim();
  const pass = (server.clave || '').trim();
  if (user || pass) {
    const idPassFields: Buffer[] = [];
    if (user) idPassFields.push(ctxPrim(1, Buffer.from(user, 'utf8')));
    if (pass) idPassFields.push(ctxPrim(2, Buffer.from(pass, 'utf8')));
    // Autenticación [7] EXPLICIT IdAuthentication (secuencia idPass)
    children.push(ctxCons(7, [univSeq(idPassFields)]));
  }

  // Identificación de la implementación cliente: Id [110], Nombre [111], Versión [112]
  children.push(ctxPrim(110, Buffer.from('Auralib', 'utf8')));
  children.push(ctxPrim(111, Buffer.from('Auralib Z39.50 Client', 'utf8')));
  children.push(ctxPrim(112, Buffer.from('1.3.0', 'utf8')));

  return ctxCons(20, children);
}

function buildBib1AttributesPlusTerm(useAttr: number, term: string): Buffer {
  const attrElements: Buffer[] = [
    // Tipo de atributo 1 = Uso (Use BIB-1)
    univSeq([
      ctxPrim(120, encodeIntegerValue(1)),
      ctxPrim(121, encodeIntegerValue(useAttr)),
    ]),
  ];

  // Lista de atributos [44] IMPLICIT SEQUENCE OF AttributeElement
  const attrList = ctxCons(44, attrElements);
  // Término -> general [45] IMPLICIT OCTET STRING
  const termNode = ctxPrim(45, Buffer.from(term, 'utf8'));

  // AttributesPlusTerm [102] IMPLICIT SEQUENCE
  return ctxCons(102, [attrList, termNode]);
}

function buildRpnStructure(field: Z3950SearchField, queryText: string): Buffer {
  const useMap: Record<Z3950SearchField, number> = {
    all: 1016,     // Cualquier campo (Any)
    title: 4,      // Título
    author: 1003,  // Autor
    isbn: 7,       // ISBN
    issn: 8,       // ISSN
  };

  const useAttr = useMap[field] || 1016;
  const cleaned = queryText.trim();

  if (field === 'isbn' || field === 'issn') {
    const operand = buildBib1AttributesPlusTerm(useAttr, cleaned);
    return ctxCons(0, [operand]); // RPNStructure.op [0]
  }

  // Dividir en palabras para construir una consulta AND robusta entre servidores Aleph/Koha/Zebra
  const tokens = cleaned
    .split(/\s+/)
    .map(t => t.trim())
    .filter(Boolean);

  if (tokens.length <= 1) {
    const operand = buildBib1AttributesPlusTerm(useAttr, cleaned);
    return ctxCons(0, [operand]);
  }

  // Combinar múltiples términos con operador lógico AND [46] -> and [0]
  let tree = ctxCons(0, [buildBib1AttributesPlusTerm(useAttr, tokens[0])]);
  for (let i = 1; i < tokens.length; i++) {
    const right = ctxCons(0, [buildBib1AttributesPlusTerm(useAttr, tokens[i])]);
    const andOp = ctxCons(46, [ctxPrim(0, Buffer.alloc(0))]);
    tree = ctxCons(1, [tree, right, andOp]); // rpnRpnOp [1]
  }
  return tree;
}

function buildSearchRequest(server: Z3950ServerInput, queryText: string, field: Z3950SearchField): Buffer {
  const syntaxOid = getRecordSyntaxOid(server.sintaxis);

  // RPNQuery ::= SEQUENCE { attributeSet AttributeSetId, rpn RPNStructure }
  const rpnQuery = [
    encodeOID(OID_BIB1),
    buildRpnStructure(field, queryText),
  ];

  // Query ::= CHOICE { type-1 [1] IMPLICIT RPNQuery }
  const type1Query = ctxCons(1, rpnQuery);

  return ctxCons(22, [
    ctxPrim(13, encodeIntegerValue(0)),                                // Límite superior conjunto pequeño
    ctxPrim(14, encodeIntegerValue(1)),                                // Límite inferior conjunto grande
    ctxPrim(15, encodeIntegerValue(0)),                                // Registros devueltos en conjunto medio
    ctxPrim(16, encodeBooleanValue(true)),                             // Indicador de reemplazo de conjunto
    ctxPrim(17, Buffer.from('default', 'utf8')),                       // Nombre del conjunto de resultados
    ctxCons(18, [ctxPrim(105, Buffer.from(server.baseDatos, 'utf8'))]), // Bases de datos consultadas
    ctxPrim(104, encodeOIDValue(syntaxOid)),                           // Sintaxis de registro preferida
    ctxCons(21, [type1Query]),                                         // Consulta [21] EXPLICIT Query
  ]);
}

function buildPresentRequest(server: Z3950ServerInput, start: number, count: number): Buffer {
  const syntaxOid = getRecordSyntaxOid(server.sintaxis);
  return ctxCons(24, [
    ctxPrim(31, Buffer.from('default', 'utf8')),             // Identificador de conjunto [31]
    ctxPrim(30, encodeIntegerValue(start)),                  // Posición inicial [30]
    ctxPrim(29, encodeIntegerValue(count)),                  // Cantidad de registros solicitados [29]
    ctxCons(19, [ctxPrim(0, Buffer.from('F', 'utf8'))]),     // Juego de elementos completo ("F")
    ctxPrim(104, encodeOIDValue(syntaxOid)),                 // Sintaxis de registro preferida [104]
  ]);
}

function buildCloseRequest(): Buffer {
  // Close [48] IMPLICIT SEQUENCE { closeReason [211] IMPLICIT INTEGER (0 = finalizado) }
  return ctxCons(48, [ctxPrim(211, encodeIntegerValue(0))]);
}

// ============================================================================
// Decodificador de Caracteres MARC (UTF-8, ISO-8859-1, MARC-8 Básico)
// ============================================================================

const MARC8_DIACRITICS: Record<number, string> = {
  0xe1: '\u0300', // acento grave
  0xe2: '\u0301', // acento agudo
  0xe3: '\u0302', // acento circunflejo
  0xe4: '\u0303', // virgulilla / tilde
  0xe5: '\u0304', // macrón
  0xe6: '\u0306', // breve
  0xe7: '\u0307', // punto superior
  0xe8: '\u0308', // diéresis
  0xe9: '\u030c', // anticircunflejo (carón)
  0xea: '\u030a', // anillo superior
  0xf0: '\u0327', // cedilla
};

function decodeMarc8(bytes: Buffer): string {
  // En MARC-8 los diacríticos preceden a la letra base; los reordenamos como Unicode NFD y normalizamos a NFC
  let out = '';
  let pendingDiacritic = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b >= 0x80 && MARC8_DIACRITICS[b]) {
      pendingDiacritic += MARC8_DIACRITICS[b];
      continue;
    }
    out += String.fromCharCode(b);
    if (pendingDiacritic) {
      out += pendingDiacritic;
      pendingDiacritic = '';
    }
  }
  if (pendingDiacritic) out += pendingDiacritic;
  return out.normalize('NFC');
}

function decodeFieldBytes(bytes: Buffer, encoding: Z3950ServerInput['codificacion'], leaderChar9: string): string {
  // Si el Leader posición 9 es 'a', la norma MARC21 indica explícitamente UTF-8
  if (leaderChar9 === 'a' || encoding === 'UTF-8') {
    return bytes.toString('utf8');
  }
  if (encoding === 'MARC-8') {
    return decodeMarc8(bytes);
  }
  return bytes.toString('latin1');
}

// ============================================================================
// Parser de Registro ISO 2709 MARC21 Individual -> Vista Estructurada
// ============================================================================

function parseIso2709Record(
  recordBytes: Buffer,
  index: number,
  encoding: Z3950ServerInput['codificacion'],
  database?: string
): Z3950ParsedRecord {
  if (recordBytes.length < 24) {
    return {
      index,
      database,
      leader: recordBytes.toString('ascii'),
      fields: [],
      rawMarcText: recordBytes.toString('utf8'),
      diagnostic: 'Registro ISO 2709 demasiado corto o inválido.',
    };
  }

  const leader = recordBytes.subarray(0, 24).toString('ascii');
  const leaderChar9 = leader.charAt(9);
  const baseAddress = parseInt(leader.substring(12, 17), 10);

  if (isNaN(baseAddress) || baseAddress < 25 || baseAddress > recordBytes.length) {
    return {
      index,
      database,
      leader,
      fields: [],
      rawMarcText: recordBytes.toString('utf8'),
      diagnostic: `Dirección base MARC21 inválida (${leader.substring(12, 17)}).`,
    };
  }

  const directoryStr = recordBytes.subarray(24, baseAddress).toString('ascii');
  const fields: Z3950MarcField[] = [];

  for (let d = 0; d + 12 <= directoryStr.length; d += 12) {
    const entry = directoryStr.slice(d, d + 12);
    if (entry.startsWith('\x1e') || entry.startsWith('#')) break;

    const tag = entry.slice(0, 3);
    const length = parseInt(entry.slice(3, 7), 10);
    const offset = parseInt(entry.slice(7, 12), 10);
    if (isNaN(length) || isNaN(offset) || length <= 0) continue;

    const start = baseAddress + offset;
    const end = Math.min(start + length, recordBytes.length);
    if (start >= recordBytes.length || end <= start) continue;

    let fieldSlice = recordBytes.subarray(start, end);
    // Quitar terminador de campo (0x1E) o terminador de registro (0x1D)
    while (fieldSlice.length > 0 && (fieldSlice[fieldSlice.length - 1] === 0x1e || fieldSlice[fieldSlice.length - 1] === 0x1d)) {
      fieldSlice = fieldSlice.subarray(0, fieldSlice.length - 1);
    }

    const rawText = decodeFieldBytes(fieldSlice, encoding, leaderChar9);
    const tagNum = parseInt(tag, 10);

    if (!isNaN(tagNum) && tagNum < 10) {
      // Campo de control (001 - 009)
      fields.push({
        tag,
        ind1: ' ',
        ind2: ' ',
        raw: rawText,
      });
    } else {
      // Campo de datos con 2 indicadores + subcampos delimitados por 0x1F
      const ind1 = rawText.length >= 1 ? rawText.charAt(0) : ' ';
      const ind2 = rawText.length >= 2 ? rawText.charAt(1) : ' ';
      const body = rawText.length >= 2 ? rawText.substring(2) : rawText;

      const subfields: Z3950MarcSubfield[] = [];
      if (body.includes('\x1f')) {
        const parts = body.split('\x1f').slice(1);
        for (const part of parts) {
          if (!part) continue;
          subfields.push({
            code: part.charAt(0),
            value: part.substring(1),
          });
        }
      } else if (body.trim()) {
        subfields.push({ code: 'a', value: body.trim() });
      }

      fields.push({
        tag,
        ind1,
        ind2,
        raw: rawText,
        subfields,
      });
    }
  }

  const lines = [`LDR  ${leader}`];
  for (const f of fields) {
    if (!f.subfields) {
      lines.push(`${f.tag}  ${f.raw}`);
    } else {
      const i1 = f.ind1 === ' ' ? '_' : f.ind1;
      const i2 = f.ind2 === ' ' ? '_' : f.ind2;
      const subs = f.subfields.map(s => `$${s.code} ${s.value}`).join(' ');
      lines.push(`${f.tag} ${i1}${i2} ${subs}`);
    }
  }

  return {
    index,
    database,
    leader,
    fields,
    rawMarcText: lines.join('\n'),
  };
}

// ============================================================================
// Extracción de Diagnósticos y Registros de Respuestas Z39.50
// ============================================================================

const BIB1_DIAGNOSTIC_MAP: Record<number, string> = {
  1: 'Error permanente del sistema en el servidor Z39.50',
  2: 'Error temporal del sistema en el servidor Z39.50',
  3: 'Búsqueda no soportada',
  100: 'Error no especificado en el servidor',
  109: 'Base de datos no disponible o inexistente',
  114: 'Atributo de búsqueda (Use) no soportado por este servidor',
  121: 'Conjunto de atributos no soportado',
  235: 'La base de datos no existe en este servidor',
  1011: 'Autenticación requerida o credenciales inválidas',
};

function parseDefaultDiagFormat(diagNode: BerNode): string {
  // DefaultDiagFormat ::= SEQUENCE { diagnosticSetId OID, condition INTEGER, addinfo VisibleString }
  const intNode = findChild(diagNode, TAG_CLASS.UNIVERSAL, 2);
  const strNode =
    findChild(diagNode, TAG_CLASS.UNIVERSAL, 26) ||
    findChild(diagNode, TAG_CLASS.UNIVERSAL, 27) ||
    findChild(diagNode, TAG_CLASS.CONTEXT, 210) ||
    findChild(diagNode, TAG_CLASS.CONTEXT, 2);

  const code = intNode ? decodeInteger(intNode.value) : 0;
  const addInfo = strNode ? strNode.value.toString('utf8').trim() : '';
  const desc = BIB1_DIAGNOSTIC_MAP[code] || `Diagnóstico Z39.50 código ${code}`;
  return addInfo ? `${desc} (${addInfo})` : desc;
}

function extractOctetPayloadFromExternal(extNode: BerNode): { bytes?: Buffer; isXml?: boolean } {
  // EXTERNAL (Universal 8, tagNumber 8) contiene children como:
  // direct-reference (OID 6), encoding CHOICE:
  //   single-ASN1-type [0] (0xA0)
  //   octet-aligned [1] IMPLICIT OCTET STRING (0x81)
  //   arbitrary [2] IMPLICIT BIT STRING (0x82)
  const oidNode = findChild(extNode, TAG_CLASS.UNIVERSAL, 6);
  const oidStr = oidNode ? decodeOID(oidNode.value) : '';
  const isXml = oidStr === '1.2.840.10003.5.109.10';

  const octetAligned = findCtxChild(extNode, 1);
  if (octetAligned) {
    return { bytes: octetAligned.value, isXml };
  }

  const singleAsn1 = findCtxChild(extNode, 0);
  if (singleAsn1) {
    if (singleAsn1.children && singleAsn1.children.length > 0) {
      return { bytes: singleAsn1.children[0].value, isXml };
    }
    return { bytes: singleAsn1.value, isXml };
  }

  // Respaldo: buscar cualquier OCTET STRING dentro del EXTERNAL
  const rawOctet = findChild(extNode, TAG_CLASS.UNIVERSAL, 4);
  if (rawOctet) {
    return { bytes: rawOctet.value, isXml };
  }

  return {};
}

function extractRecordsFromResponse(
  responseNode: BerNode,
  startIndex: number,
  encoding: Z3950ServerInput['codificacion']
): { records: Z3950ParsedRecord[]; nonSurrogateDiag?: string } {
  // En SearchResponse y PresentResponse, `records` es CHOICE:
  //   responseRecords [28] IMPLICIT SEQUENCE OF NamePlusRecord
  //   nonSurrogateDiagnostic [130] IMPLICIT DefaultDiagFormat
  //   multipleNonSurDiagnostics [205] IMPLICIT SEQUENCE OF DiagRec
  const nonSurDiagNode = findCtxChild(responseNode, 130);
  if (nonSurDiagNode) {
    return { records: [], nonSurrogateDiag: parseDefaultDiagFormat(nonSurDiagNode) };
  }

  const multiDiagNode = findCtxChild(responseNode, 205);
  if (multiDiagNode && multiDiagNode.children && multiDiagNode.children.length > 0) {
    const firstDiag = multiDiagNode.children[0];
    return { records: [], nonSurrogateDiag: parseDefaultDiagFormat(firstDiag) };
  }

  const responseRecordsNode = findCtxChild(responseNode, 28);
  if (!responseRecordsNode || !responseRecordsNode.children) {
    return { records: [] };
  }

  const records: Z3950ParsedRecord[] = [];
  responseRecordsNode.children.forEach((nprNode, idx) => {
    const dbNode = findCtxChild(nprNode, 0);
    const dbName = dbNode ? dbNode.value.toString('utf8') : undefined;

    // record [1] CHOICE { retrievalRecord [1] EXTERNAL, surrogateDiagnostic [2] DiagRec }
    const recordWrapper = findCtxChild(nprNode, 1);
    const retrievalNode = recordWrapper ? findCtxChild(recordWrapper, 1) : findCtxChild(nprNode, 1);
    const surrogateDiagNode = recordWrapper ? findCtxChild(recordWrapper, 2) : findCtxChild(nprNode, 2);

    if (surrogateDiagNode) {
      const diagTarget = surrogateDiagNode.children?.[0] || surrogateDiagNode;
      records.push({
        index: startIndex + idx,
        database: dbName,
        leader: '',
        fields: [],
        rawMarcText: '',
        diagnostic: parseDefaultDiagFormat(diagTarget),
      });
      return;
    }

    if (retrievalNode) {
      // retrievalRecord [1] EXPLICIT/IMPLICIT EXTERNAL (Universal 8)
      const extNode =
        retrievalNode.tagClass === TAG_CLASS.UNIVERSAL && retrievalNode.tagNumber === 8
          ? retrievalNode
          : retrievalNode.children?.find(c => c.tagClass === TAG_CLASS.UNIVERSAL && c.tagNumber === 8) || retrievalNode;

      const { bytes } = extractOctetPayloadFromExternal(extNode);
      if (bytes && bytes.length > 0) {
        records.push(parseIso2709Record(bytes, startIndex + idx, encoding, dbName));
      } else {
        records.push({
          index: startIndex + idx,
          database: dbName,
          leader: '',
          fields: [],
          rawMarcText: '',
          diagnostic: 'El registro devuelto no contiene datos MARC21 legibles.',
        });
      }
    }
  });

  return { records };
}

// ============================================================================
// Sesión TCP Z39.50 (Conecta, Envía APDUs y Lee Respuestas Completas)
// ============================================================================

class Z3950Session {
  private socket: net.Socket | null = null;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private pendingResolve: ((node: BerNode) => void) | null = null;
  private pendingReject: ((err: Error) => void) | null = null;
  private timeoutMs: number;

  constructor(timeoutMs = 15000) {
    this.timeoutMs = timeoutMs;
  }

  connect(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      this.socket = socket;
      socket.setTimeout(this.timeoutMs);

      const onError = (err: Error) => {
        cleanup();
        reject(new Error(`Error de conexión TCP con ${host}:${port} — ${err.message}`));
      };

      const onTimeout = () => {
        cleanup();
        socket.destroy();
        reject(new Error(`Tiempo de espera agotado al conectar con ${host}:${port}`));
      };

      const cleanup = () => {
        socket.removeListener('error', onError);
        socket.removeListener('timeout', onTimeout);
      };

      socket.once('error', onError);
      socket.once('timeout', onTimeout);

      socket.connect(port, host, () => {
        cleanup();
        this.attachDataHandlers(socket);
        resolve();
      });
    });
  }

  private attachDataHandlers(socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);
      this.tryFlushPending();
    });

    socket.on('error', (err: Error) => {
      if (this.pendingReject) {
        const rej = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        rej(new Error(`Error de red Z39.50: ${err.message}`));
      }
    });

    socket.on('timeout', () => {
      if (this.pendingReject) {
        const rej = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        rej(new Error('Tiempo de espera agotado esperando respuesta del servidor Z39.50.'));
      }
      socket.destroy();
    });

    socket.on('close', () => {
      if (this.pendingReject) {
        const rej = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        rej(new Error('El servidor Z39.50 cerró la conexión inesperadamente.'));
      }
    });
  }

  private tryFlushPending() {
    if (!this.pendingResolve) return;
    const node = parseBerNode(this.rxBuffer, 0);
    if (!node) return;
    this.rxBuffer = this.rxBuffer.subarray(node.totalLength);
    const res = this.pendingResolve;
    this.pendingResolve = null;
    this.pendingReject = null;
    res(node);
  }

  sendAndReceive(apdu: Buffer): Promise<BerNode> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error('La conexión Z39.50 no está abierta.'));
        return;
      }
      this.pendingResolve = resolve;
      this.pendingReject = reject;
      this.socket.write(apdu, (err) => {
        if (err && this.pendingReject) {
          const rej = this.pendingReject;
          this.pendingResolve = null;
          this.pendingReject = null;
          rej(new Error(`No se pudo enviar la solicitud Z39.50: ${err.message}`));
        }
      });
      this.tryFlushPending();
    });
  }

  close() {
    try {
      if (this.socket && !this.socket.destroyed) {
        this.socket.write(buildCloseRequest());
        this.socket.end();
        setTimeout(() => {
          if (this.socket && !this.socket.destroyed) {
            this.socket.destroy();
          }
        }, 200);
      }
    } catch {
      this.socket?.destroy();
    }
  }
}

// ============================================================================
// API Pública del Cliente Z39.50
// ============================================================================

function parseInitResponseInfo(initResp: BerNode): { accepted: boolean; serverInfo: string } {
  const resultNode = findCtxChild(initResp, 12);
  const accepted = resultNode ? resultNode.value.length > 0 && resultNode.value[0] !== 0 : false;
  const implId = findCtxChild(initResp, 110)?.value.toString('utf8').trim();
  const implName = findCtxChild(initResp, 111)?.value.toString('utf8').trim();
  const implVer = findCtxChild(initResp, 112)?.value.toString('utf8').trim();

  const parts = [implName, implVer, implId].filter(Boolean);
  return {
    accepted,
    serverInfo: parts.join(' ').trim() || 'Servidor Z39.50 activo',
  };
}

async function openInitializedSession(
  server: Z3950ServerInput,
  timeoutMs: number
): Promise<{ session: Z3950Session; serverInfo: string }> {
  const session = new Z3950Session(timeoutMs);
  try {
    await session.connect(server.host.trim(), Number(server.puerto));
    const initResp = await session.sendAndReceive(buildInitializeRequest(server));
    if (initResp.tagNumber !== 21) {
      throw new Error(`Respuesta inesperada del servidor durante la inicialización (APDU ${initResp.tagNumber}).`);
    }

    const { accepted, serverInfo } = parseInitResponseInfo(initResp);
    if (!accepted) {
      throw new Error('El servidor rechazó la inicialización de la sesión Z39.50 (verifique usuario, clave o parámetros).');
    }

    return { session, serverInfo };
  } catch (err) {
    session.close();
    throw err;
  }
}

export async function testZ3950Connection(server: Z3950ServerInput): Promise<Z3950TestResult> {
  const startMs = Date.now();
  let session: Z3950Session | null = null;
  try {
    const initialized = await openInitializedSession(server, 12000);
    session = initialized.session;

    // Verificar también que la base de datos exista y las credenciales permitan consultar
    if (server.baseDatos?.trim()) {
      const probeResp = await session.sendAndReceive(buildSearchRequest(server, 'auralibprobe', 'title'));
      if (probeResp.tagNumber === 23) {
        const searchStatusNode = findCtxChild(probeResp, 22);
        const searchOk = searchStatusNode ? searchStatusNode.value[0] !== 0 : true;
        const diagCheck = extractRecordsFromResponse(probeResp, 1, server.codificacion);
        if (!searchOk && diagCheck.nonSurrogateDiag) {
          return {
            success: false,
            latencyMs: Date.now() - startMs,
            error: diagCheck.nonSurrogateDiag,
          };
        }
      }
    }

    return {
      success: true,
      latencyMs: Date.now() - startMs,
      serverInfo: initialized.serverInfo,
    };
  } catch (err: any) {
    return {
      success: false,
      latencyMs: Date.now() - startMs,
      error: err.message || 'No se pudo conectar al servidor Z39.50.',
    };
  } finally {
    session?.close();
  }
}

export async function searchZ3950(params: {
  server: Z3950ServerInput;
  query: string;
  field: Z3950SearchField;
  start?: number;
  count?: number;
}): Promise<Z3950SearchResult> {
  const { server, query, field } = params;
  const start = Math.max(1, params.start || 1);
  const count = Math.min(25, Math.max(1, params.count || 10));
  const startMs = Date.now();

  if (!query?.trim()) {
    return {
      success: false,
      totalCount: 0,
      returnedCount: 0,
      start,
      records: [],
      latencyMs: 0,
      error: 'Ingrese un término de búsqueda.',
    };
  }

  let session: Z3950Session | null = null;
  try {
    const initialized = await openInitializedSession(server, 18000);
    session = initialized.session;

    // 1. Search
    const searchResp = await session.sendAndReceive(buildSearchRequest(server, query, field));
    if (searchResp.tagNumber !== 23) {
      throw new Error(`Respuesta inesperada en búsqueda Z39.50 (APDU ${searchResp.tagNumber}).`);
    }

    const resultCountNode = findCtxChild(searchResp, 23);
    const searchStatusNode = findCtxChild(searchResp, 22);
    const totalCount = resultCountNode ? decodeInteger(resultCountNode.value) : 0;
    const searchOk = searchStatusNode ? searchStatusNode.value[0] !== 0 : true;

    const searchRecordsCheck = extractRecordsFromResponse(searchResp, 1, server.codificacion);
    if (!searchOk && searchRecordsCheck.nonSurrogateDiag) {
      throw new Error(searchRecordsCheck.nonSurrogateDiag);
    }

    if (totalCount === 0 || start > totalCount) {
      return {
        success: true,
        totalCount,
        returnedCount: 0,
        start,
        records: [],
        latencyMs: Date.now() - startMs,
      };
    }

    // 2. Present (paginación desde `start`, cantidad `toFetch`)
    const toFetch = Math.min(count, totalCount - start + 1);
    const presentResp = await session.sendAndReceive(buildPresentRequest(server, start, toFetch));
    if (presentResp.tagNumber !== 25) {
      throw new Error(`Respuesta inesperada al recuperar registros (APDU ${presentResp.tagNumber}).`);
    }

    const { records, nonSurrogateDiag } = extractRecordsFromResponse(presentResp, start, server.codificacion);
    if (nonSurrogateDiag && records.length === 0) {
      throw new Error(nonSurrogateDiag);
    }

    return {
      success: true,
      totalCount,
      returnedCount: records.length,
      start,
      records,
      latencyMs: Date.now() - startMs,
    };
  } catch (err: any) {
    return {
      success: false,
      totalCount: 0,
      returnedCount: 0,
      start,
      records: [],
      latencyMs: Date.now() - startMs,
      error: err.message || 'Error al consultar el servidor Z39.50.',
    };
  } finally {
    session?.close();
  }
}
