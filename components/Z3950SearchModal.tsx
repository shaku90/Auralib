import React, { useEffect, useState } from 'react';
import {
  Recurso,
  Z3950ParsedRecord,
  Z3950SearchField,
  Z3950ServerConfig,
} from '../types';
import { z3950Service } from '../services/z3950Service';
import { normalizarTexto } from '../utils/textUtils';

interface Z3950SearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImportRecord: (data: Omit<Recurso, 'id'>) => void;
}

const PAGE_SIZE = 10;

const escapeRegExp = (str: string): string => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Construye una expresión regular insensible a tildes para resaltar la frase completa
 * y sus términos individuales (incluyendo ISBN/ISSN con o sin guiones).
 */

function buildHighlightRegex(query: string): RegExp | null {
  const cleaned = query.trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;

  const rawTokens = cleaned.split(' ').filter(Boolean);
  const normTokens = rawTokens.map(normalizarTexto).filter(Boolean);
  if (normTokens.length === 0) return null;

  const patterns: string[] = [];

  if (normTokens.length > 1) {
    const phrasePattern = normTokens.map(escapeRegExp).join('\\s+');
    patterns.push(phrasePattern);
  }

  const uniqueTokens = Array.from(new Set(normTokens)).sort((a, b) => b.length - a.length);
  for (const tok of uniqueTokens) {
    if (/^[0-9x-]+$/.test(tok)) {
      const compact = tok.replace(/-/g, '');
      if (compact.length >= 6) {
        patterns.push(compact.split('').map(escapeRegExp).join('-?'));
        continue;
      }
    }

    const escaped = escapeRegExp(tok);
    if (tok.length <= 2) {
      patterns.push(`(?:^|(?<=[^a-z0-9]))${escaped}(?:$|(?=[^a-z0-9]))`);
    } else {
      patterns.push(escaped);
    }
  }

  if (patterns.length === 0) return null;
  return new RegExp(patterns.join('|'), 'g');
}

function renderHighlightedText(text: string, query?: string): React.ReactNode {
  if (!text || !query) return text;
  const regex = buildHighlightRegex(query);
  if (!regex) return text;

  let normText = '';
  const unitRanges: Array<{ start: number; end: number }> = [];
  let i = 0;

  while (i < text.length) {
    const cp = text.codePointAt(i) ?? text.charCodeAt(i);
    const baseLen = cp > 0xffff ? 2 : 1;
    let j = i + baseLen;

    while (j < text.length) {
      const nextCp = text.codePointAt(j) ?? text.charCodeAt(j);
      const nextLen = nextCp > 0xffff ? 2 : 1;
      if (nextCp >= 0x0300 && nextCp <= 0x036f) {
        j += nextLen;
      } else {
        break;
      }
    }

    const grapheme = text.slice(i, j);
    const norm = normalizarTexto(grapheme);
    for (const ch of norm) {
      normText += ch;
      unitRanges.push({ start: i, end: j });
    }
    i = j;
  }

  if (!normText) return text;

  const nodes: React.ReactNode[] = [];
  let lastOrigIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = regex.exec(normText)) !== null) {
    const mStart = match.index;
    const mEnd = mStart + match[0].length;
    if (mEnd <= mStart) {
      regex.lastIndex += 1;
      continue;
    }

    const origStart = unitRanges[mStart]?.start;
    const origEnd = unitRanges[mEnd - 1]?.end;
    if (origStart === undefined || origEnd === undefined || origStart < lastOrigIdx) {
      continue;
    }

    if (origStart > lastOrigIdx) {
      nodes.push(text.slice(lastOrigIdx, origStart));
    }

    nodes.push(
      <mark
        key={keyIdx++}
        className="bg-yellow-200/85 text-gray-900 rounded-[2px]"
      >
        {text.slice(origStart, origEnd)}
      </mark>
    );
    lastOrigIdx = origEnd;
  }

  if (nodes.length === 0) return text;
  if (lastOrigIdx < text.length) {
    nodes.push(text.slice(lastOrigIdx));
  }
  return nodes;
}

export const Z3950SearchModal: React.FC<Z3950SearchModalProps> = ({
  isOpen,
  onClose,
  onImportRecord,
}) => {
  const [servers, setServers] = useState<Z3950ServerConfig[]>([]);
  const [selectedServerId, setSelectedServerId] = useState<string>('');

  const [searchField, setSearchField] = useState<Z3950SearchField>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState<{
    query: string;
    field: Z3950SearchField;
    serverId: string;
  } | null>(null);

  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<Z3950ParsedRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [selectedRecord, setSelectedRecord] = useState<Z3950ParsedRecord | null>(null);

  const loadServers = async () => {
    const list = await z3950Service.getServers();
    setServers(list);
    const activeList = list.filter(s => s.activo);
    setSelectedServerId(prev => {
      if (prev && activeList.some(s => s.id === prev)) return prev;
      return activeList[0]?.id || '';
    });
  };

  useEffect(() => {
    if (isOpen) {
      loadServers();
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const activeServers = servers.filter(s => s.activo);
  const selectedServer = activeServers.find(s => s.id === selectedServerId) || activeServers[0];
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  const executeSearch = async (
    queryText: string,
    field: Z3950SearchField,
    server: Z3950ServerConfig,
    page: number
  ) => {
    const trimmed = queryText.trim();
    if (!trimmed) {
      setSearchError('Ingrese un término de búsqueda (título, autor, ISBN o ISSN).');
      return;
    }

    setIsSearching(true);
    setSearchError(null);
    const start = (page - 1) * PAGE_SIZE + 1;

    try {
      const res = await z3950Service.search({
        server,
        query: trimmed,
        field,
        start,
        count: PAGE_SIZE,
      });

      if (!res.success) {
        setSearchError(res.error || 'No se pudo completar la consulta Z39.50.');
        setResults([]);
        setTotalCount(0);
        setSelectedRecord(null);
        setLatencyMs(res.latencyMs || null);
      } else {
        setResults(res.records);
        setTotalCount(res.totalCount);
        setCurrentPage(page);
        setLatencyMs(res.latencyMs);
        setSelectedRecord(res.records[0] || null);
        setActiveQuery({ query: trimmed, field, serverId: server.id });
      }
    } catch (err: any) {
      setSearchError(err.message || 'Error inesperado al consultar el servidor.');
      setResults([]);
      setTotalCount(0);
      setSelectedRecord(null);
    } finally {
      setIsSearching(false);
    }
  };

  const handleSubmitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedServer) {
      setSearchError('No hay ningún servidor Z39.50 activo configurado.');
      return;
    }
    executeSearch(searchQuery, searchField, selectedServer, 1);
  };

  const handlePageChange = (newPage: number) => {
    if (!activeQuery || isSearching) return;
    if (newPage < 1 || newPage > totalPages || newPage === currentPage) return;
    const srv = activeServers.find(s => s.id === activeQuery.serverId) || selectedServer;
    if (!srv) return;
    executeSearch(activeQuery.query, activeQuery.field, srv, newPage);
  };

  const handleImport = (record: Z3950ParsedRecord) => {
    const catalogData = z3950Service.marcRecordToCatalogData(record);
    onImportRecord(catalogData);
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-sm flex items-center justify-center z-[9999] p-3 sm:p-5">
      <div className="rounded-xl shadow-2xl max-w-5xl w-full h-[90vh] flex flex-col overflow-hidden">
        {/* Cabecera */}
        <div className="bg-gradient-to-r from-blue-900 via-indigo-950 to-slate-900 px-5 py-4 text-white flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div>
            <h3 className="text-lg font-bold tracking-tight flex items-center gap-2">
              <span>🌐</span>
              <span>Buscar en Internet (Protocolo Z39.50)</span>
            </h3>
            <p className="text-xs text-blue-200/85 mt-0.5">
              Consulta catálogos remotos e importa datos bibliográficos conservando vacíos el inventario y la ubicación local.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-blue-100 hover:text-white hover:bg-white/15 transition text-base"
            title="Cerrar ventana"
          >
            ✕
          </button>
        </div>

        {/* Vista: Búsqueda Z39.50 + Paginación + Vista previa */}
        <div className="flex-1 flex flex-col min-h-0 bg-white">
          {/* Barra de búsqueda */}
          <form
            onSubmit={handleSubmitSearch}
            className="p-4 bg-gray-50 border-b border-gray-200 space-y-3 shrink-0"
          >
            {activeServers.length === 0 ? (
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
                No hay servidores Z39.50 activos. Activa o configura un servidor desde{' '}
                <strong>Configuración → Catalogación cooperativa (Protocolo Z39.50)</strong>.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                <div className="md:col-span-4">
                  <label className="block text-[11px] font-semibold text-gray-600 uppercase tracking-wide mb-1">
                    Servidor Z39.50
                  </label>
                  <select
                    value={selectedServer?.id || ''}
                    onChange={e => setSelectedServerId(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white text-gray-800 focus:ring-2 focus:ring-blue-200 focus:outline-none"
                  >
                    {activeServers.map(srv => (
                      <option key={srv.id} value={srv.id}>
                        {srv.nombre} ({srv.baseDatos})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-2">
                  <label className="block text-[11px] font-semibold text-gray-600 uppercase tracking-wide mb-1">
                    Campo
                  </label>
                  <select
                    value={searchField}
                    onChange={e => setSearchField(e.target.value as Z3950SearchField)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white text-gray-800 focus:ring-2 focus:ring-blue-200 focus:outline-none"
                  >
                    <option value="all">Todos</option>
                    <option value="title">Título</option>
                    <option value="author">Autor</option>
                    <option value="isbn">ISBN</option>
                    <option value="issn">ISSN</option>
                  </select>
                </div>

                <div className="md:col-span-6 flex gap-2">
                  <div className="flex-1">
                    <label className="block text-[11px] font-semibold text-gray-600 uppercase tracking-wide mb-1">
                      Término de búsqueda
                    </label>
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={e => setSearchQuery(e.target.value)}
                      autoFocus
                      className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white text-gray-900 focus:ring-2 focus:ring-blue-200 focus:outline-none"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={isSearching}
                    className="self-end px-5 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition shadow-sm disabled:opacity-50 whitespace-nowrap"
                  >
                    {isSearching ? '⏳ Buscando...' : '🔍 Buscar'}
                  </button>
                </div>
              </div>
            )}

            {searchError && (
              <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 font-medium">
                ❌ {searchError}
              </div>
            )}
          </form>

          {/* Área principal dividida: Resultados paginados + Vista previa */}
          <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0">
            {/* Columna Izquierda: Lista de resultados y paginación */}
            <div className="lg:col-span-6 border-b lg:border-b-0 lg:border-r border-gray-200 flex flex-col min-h-0 bg-white">
              <div className="px-4 py-2.5 border-b border-gray-100 bg-gray-50/70 flex items-center justify-between text-xs text-gray-600 shrink-0">
                <span>
                  {activeQuery ? (
                    <>
                      Resultados encontrados:{' '}
                      <strong className="text-gray-900">{totalCount.toLocaleString('es-AR')}</strong>
                      {totalCount > 0 && (
                        <span className="text-gray-500">
                          {' '}
                          (mostrando {(currentPage - 1) * PAGE_SIZE + 1}–
                          {Math.min(currentPage * PAGE_SIZE, totalCount)})
                        </span>
                      )}
                    </>
                  ) : (
                    'Ingresa una búsqueda para consultar el servidor remoto.'
                  )}
                </span>
                {latencyMs !== null && activeQuery && (
                  <span className="text-[11px] text-gray-400 font-mono">{latencyMs} ms</span>
                )}
              </div>

              <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                {isSearching ? (
                  <div className="py-16 text-center space-y-2 text-gray-500">
                    <div className="text-2xl animate-pulse">📡</div>
                    <p className="text-sm font-medium">Consultando servidor Z39.50...</p>
                    <p className="text-xs text-gray-400">
                      Conectando con {selectedServer?.host}:{selectedServer?.puerto} ({selectedServer?.baseDatos})
                    </p>
                  </div>
                ) : !activeQuery ? (
                  <div className="py-14 px-4 text-center space-y-2 text-gray-400">
                    <p className="text-sm font-medium text-gray-600">
                      Catalogación cooperativa vía Z39.50
                    </p>
                    <p className="text-xs text-gray-500 max-w-sm mx-auto leading-relaxed">
                      Busca por título, autor, ISBN o ISSN para recuperar registros bibliográficos desde catálogos en línea.
                    </p>
                  </div>
                ) : results.length === 0 ? (
                  <div className="py-14 text-center text-sm text-gray-500">
                    No se encontraron registros para "{activeQuery.query}".
                  </div>
                ) : (
                  results.map(rec => {
                    const isSelected = selectedRecord?.index === rec.index;
                    const summary = z3950Service.extractRecordSummary(rec);

                    return (
                      <div
                        key={rec.index}
                        onClick={() => setSelectedRecord(rec)}
                        className={`p-3.5 rounded-xl border transition cursor-pointer ${
                          isSelected
                            ? 'bg-blue-50/70 border-blue-400 shadow-sm'
                            : 'bg-white border-gray-200 hover:border-blue-300 hover:bg-gray-50/70'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5 mb-1">
                              <span className="text-[11px] text-gray-400">
                                #{rec.index}
                              </span>
                              <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-100">
                                {summary.materialType}
                              </span>
                              {summary.isbnIssn && (
                                <span className="text-[11px] font-medium text-gray-600 truncate max-w-[220px]">
                                  {renderHighlightedText(summary.isbnIssn, activeQuery?.query)}
                                </span>
                              )}
                            </div>

                            <h4 className="text-sm font-bold text-gray-900 leading-snug">
                              {renderHighlightedText(summary.title, activeQuery?.query)}
                            </h4>

                            {rec.diagnostic ? (
                              <p className="text-xs text-red-600 mt-1">{rec.diagnostic}</p>
                            ) : (
                              <div className="text-xs text-gray-600 mt-1 space-y-0.5">
                                <p className="truncate">
                                  <span className="text-gray-400">Resp. principal:</span>{' '}
                                  {renderHighlightedText(summary.author, activeQuery?.query)}
                                </p>
                                <p className="truncate text-gray-500">
                                  {renderHighlightedText(summary.publication, activeQuery?.query)}
                                  {summary.physicalDesc ? (
                                    <> · {renderHighlightedText(summary.physicalDesc, activeQuery?.query)}</>
                                  ) : null}
                                </p>
                              </div>
                            )}
                          </div>
                        </div>

                        {!rec.diagnostic && (
                          <div className="mt-3 pt-2.5 border-t border-gray-100 flex items-center justify-end">
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                handleImport(rec);
                              }}
                              className="px-3 py-1 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 transition shadow-sm"
                            >
                              Incorporar registro
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Controles de paginación */}
              {totalCount > PAGE_SIZE && (
                <div className="px-4 py-2.5 border-t border-gray-200 bg-gray-50 flex items-center justify-between gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handlePageChange(currentPage - 1)}
                    disabled={currentPage <= 1 || isSearching}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition"
                  >
                    ← Anterior
                  </button>
                  <span className="text-xs text-gray-600 font-medium">
                    Página <strong>{currentPage}</strong> de <strong>{totalPages}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => handlePageChange(currentPage + 1)}
                    disabled={currentPage >= totalPages || isSearching}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition"
                  >
                    Siguiente →
                  </button>
                </div>
              )}
            </div>

            {/* Columna Derecha: Vista previa */}
            <div className="lg:col-span-6 flex flex-col min-h-0 bg-white">
              <div className="px-4 py-2.5 border-b border-gray-200 bg-gray-50/70 flex flex-wrap items-center justify-between gap-2 shrink-0">
                <span className="text-xs font-bold text-gray-700 uppercase tracking-wider">
                  Vista previa
                </span>
                {selectedRecord && !selectedRecord.diagnostic && (
                  <button
                    type="button"
                    onClick={() => handleImport(selectedRecord)}
                    className="px-3.5 py-1 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 transition shadow-sm"
                  >
                    Incorporar registro
                  </button>
                )}
              </div>

              {!selectedRecord ? (
                <div className="flex-1 bg-preview-dots" />
              ) : selectedRecord.diagnostic ? (
                <div className="p-4 text-xs text-red-700">{selectedRecord.diagnostic}</div>
              ) : (
                <div className="flex-1 overflow-y-auto px-4 py-3">
                  <dl className="divide-y divide-gray-100">
                    {z3950Service.extractLabeledFields(selectedRecord).map(item => (
                      <div
                        key={item.label}
                        className="py-1.5 grid grid-cols-1 sm:grid-cols-[145px_1fr] gap-x-3 gap-y-0.5 text-xs leading-snug"
                      >
                        <dt className="font-normal text-gray-400">
                          {item.label}
                        </dt>
                        <dd className="font-semibold text-gray-800 break-words space-y-0.5">
                          {item.values.map((val, vIdx) => (
                            <div key={vIdx}>{renderHighlightedText(val, activeQuery?.query)}</div>
                          ))}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Z3950SearchModal;
