export interface OdsColumnConfig {
  header: string;
  widthCm?: number;
}

export interface OdsSheetOptions {
  sheetName?: string;
  title?: string;
  columns: OdsColumnConfig[];
  rows: string[][];
}

const textEncoder = new TextEncoder();

// Tabla CRC-32 estándar (IEEE 802.3) para empaquetado ZIP
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(value: string): string {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeSheetName(name: string): string {
  const clean = name.replace(/[\[\]\*\?\/\\:']/g, '').trim();
  return (clean || 'Inventario').slice(0, 31);
}

function buildTextParagraphs(value: string): string {
  const normalized = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized) return '<text:p/>';
  return normalized
    .split('\n')
    .map(line => `<text:p>${escapeXml(line)}</text:p>`)
    .join('');
}

function buildCellXml(value: string, styleName: string): string {
  return `<table:table-cell table:style-name="${styleName}" office:value-type="string">${buildTextParagraphs(value)}</table:table-cell>`;
}

function buildContentXml(options: OdsSheetOptions): string {
  const sheetName = escapeXml(sanitizeSheetName(options.sheetName || 'Inventario'));
  const colStyles = options.columns
    .map((col, idx) => {
      const width = col.widthCm ?? 4;
      return `<style:style style:name="co${idx + 1}" style:family="table-column"><style:table-column-properties fo:break-before="auto" style:column-width="${width}cm"/></style:style>`;
    })
    .join('');

  const colDefs = options.columns
    .map((_, idx) => `<table:table-column table:style-name="co${idx + 1}" table:default-cell-style-name="ceData"/>`)
    .join('');

  const headerCells = options.columns
    .map(col => buildCellXml(col.header, 'ceHeader'))
    .join('');

  const dataRows: string[] = [];
  for (const row of options.rows) {
    const cells: string[] = [];
    for (let i = 0; i < options.columns.length; i++) {
      cells.push(buildCellXml(row[i] ?? '', 'ceData'));
    }
    dataRows.push(`<table:table-row>${cells.join('')}</table:table-row>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2">
  <office:automatic-styles>
    ${colStyles}
    <style:style style:name="ceHeader" style:family="table-cell" style:parent-style-name="Default">
      <style:table-cell-properties fo:background-color="#e2e8f0" fo:border="0.5pt solid #cbd5e1" style:vertical-align="middle"/>
      <style:text-properties fo:font-weight="bold" fo:color="#0f172a"/>
    </style:style>
    <style:style style:name="ceData" style:family="table-cell" style:parent-style-name="Default">
      <style:table-cell-properties style:vertical-align="top" fo:wrap-option="no-wrap"/>
    </style:style>
  </office:automatic-styles>
  <office:body>
    <office:spreadsheet>
      <table:table table:name="${sheetName}">
        ${colDefs}
        <table:table-header-rows>
          <table:table-row>${headerCells}</table:table-row>
        </table:table-header-rows>
        ${dataRows.join('\n        ')}
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>`;
}

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2">
  <office:styles>
    <style:style style:name="Default" style:family="table-cell">
      <style:text-properties fo:font-family="Liberation Sans, Arial, sans-serif" fo:font-size="10pt"/>
    </style:style>
  </office:styles>
</office:document-styles>`;
}

function buildMetaXml(title: string): string {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" office:version="1.2">
  <office:meta>
    <meta:generator>Auralib</meta:generator>
    <dc:title>${escapeXml(title)}</dc:title>
    <meta:creation-date>${nowIso}</meta:creation-date>
    <dc:date>${nowIso}</dc:date>
  </office:meta>
</office:document-meta>`;
}

function buildManifestXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`;
}

async function tryDeflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    writer.write(new Uint8Array(data));
    writer.close();
    const response = new Response(stream.readable);
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  } catch {
    return null;
  }
}

interface ZipEntryInput {
  name: string;
  data: Uint8Array;
  compress: boolean;
}

function getDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

async function buildZipArchive(entries: ZipEntryInput[]): Promise<Uint8Array> {
  const now = new Date();
  const { dosTime, dosDate } = getDosDateTime(now);

  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed);

    let compressed = uncompressed;
    let method = 0; // STORE
    if (entry.compress) {
      const deflated = await tryDeflateRaw(uncompressed);
      if (deflated && deflated.length < uncompressed.length) {
        compressed = deflated;
        method = 8; // DEFLATE
      }
    }

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, uncompressed.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length = 0 (obligatorio para mimetype en ODF)
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, uncompressed.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra length
    cv.setUint16(32, 0, true); // Comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal file attributes
    cv.setUint32(38, 0, true); // External file attributes
    cv.setUint32(42, offset, true); // Local header offset
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDirSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralDirSize + eocd.length;
  const output = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    output.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    output.set(part, cursor);
    cursor += part.length;
  }
  output.set(eocd, cursor);

  return output;
}

/**
 * Genera un archivo .ods (OpenDocument Spreadsheet 1.2) válido para LibreOffice Calc, Excel y Google Sheets.
 */
export async function generarArchivoOds(options: OdsSheetOptions): Promise<Blob> {
  const entries: ZipEntryInput[] = [
    // La especificación ODF exige que 'mimetype' sea el primer archivo y esté almacenado sin compresión
    {
      name: 'mimetype',
      data: textEncoder.encode('application/vnd.oasis.opendocument.spreadsheet'),
      compress: false
    },
    {
      name: 'content.xml',
      data: textEncoder.encode(buildContentXml(options)),
      compress: true
    },
    {
      name: 'styles.xml',
      data: textEncoder.encode(buildStylesXml()),
      compress: true
    },
    {
      name: 'meta.xml',
      data: textEncoder.encode(buildMetaXml(options.title || options.sheetName || 'Inventario')),
      compress: true
    },
    {
      name: 'META-INF/manifest.xml',
      data: textEncoder.encode(buildManifestXml()),
      compress: true
    }
  ];

  const zipBytes = await buildZipArchive(entries);
  return new Blob([zipBytes.buffer as ArrayBuffer], {
    type: 'application/vnd.oasis.opendocument.spreadsheet'
  });
}
