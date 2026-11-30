import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Recurso } from '../types';

interface SignaturasPrintModalProps {
  isOpen: boolean;
  recursos: Recurso[];
  onClose: () => void;
}

interface LabelItem {
  key: string;
  recursoId: number;
  titulo: string;
  inventario: string;
  linesText: string;
  enabled: boolean;
}

/**
 * Divide una signatura topográfica (ej. "863 C965" o "INF 863 C965 ej. 2")
 * en líneas separadas para el tejuelo de 3 x 3 cm.
 */
export function splitCallNumberLines(ubicacion?: string): string[] {
  const trimmed = (ubicacion || '').trim();
  if (!trimmed) return [];
  const protectedSuffixes = trimmed.replace(/\b(ej\.?|v\.?|vol\.?|t\.?|n[°º.]?)\s+(\d+)/gi, '$1\u00A0$2');
  return protectedSuffixes.split(/\s+/).map(part => part.replace(/\u00A0/g, ' '));
}

export const SignaturasPrintModal: React.FC<SignaturasPrintModalProps> = ({
  isOpen,
  recursos,
  onClose,
}) => {
  const [labels, setLabels] = useState<LabelItem[]>([]);
  const [showInventario, setShowInventario] = useState<boolean>(false);
  const [gapMode, setGapMode] = useState<'spaced' | 'continuous'>('spaced');
  const [fontSize, setFontSize] = useState<'compact' | 'normal' | 'large'>('normal');

  useEffect(() => {
    if (!isOpen) return;
    const generated: LabelItem[] = [];
    recursos.forEach((recurso) => {
      const titulo =
        !recurso.titulo || recurso.titulo === 'Título Desconocido'
          ? recurso.titulo_clave || recurso.titulo || 'Sin título'
          : recurso.titulo;

      recurso.ejemplares.forEach((ej, idx) => {
        const lines = splitCallNumberLines(ej.ubicacion);
        generated.push({
          key: `${recurso.id}-${ej.inventario}-${idx}`,
          recursoId: recurso.id,
          titulo,
          inventario: ej.inventario,
          linesText: lines.join('\n'),
          enabled: lines.length > 0,
        });
      });
    });
    setLabels(generated);
  }, [isOpen, recursos]);

  const activeLabels = useMemo(
    () => labels.filter(item => item.enabled && item.linesText.trim().length > 0),
    [labels]
  );

  if (!isOpen) return null;

  const fontSizeClass =
    fontSize === 'compact'
      ? 'text-[10px] leading-[1.15]'
      : fontSize === 'large'
        ? 'text-[14px] leading-[1.15]'
        : 'text-[12px] leading-[1.2]';

  const gridClass =
    gapMode === 'continuous'
      ? 'signatura-grid signatura-grid-continuous'
      : 'signatura-grid signatura-grid-spaced';

  const renderGridContent = () => (
    <div className={gridClass}>
      {activeLabels.map((item) => {
        const lines = item.linesText
          .split('\n')
          .map(l => l.trim())
          .filter(Boolean);
        return (
          <div key={item.key} className="signatura-cell signatura-cell-bordered">
            <div className={`signatura-lines ${fontSizeClass}`}>
              {lines.map((line, lineIdx) => (
                <div key={lineIdx} className="signatura-line">
                  {line}
                </div>
              ))}
            </div>
            {showInventario && item.inventario && (
              <div className="signatura-inv">Inv. {item.inventario}</div>
            )}
          </div>
        );
      })}
    </div>
  );

  const handleToggleLabel = (key: string) => {
    setLabels(prev =>
      prev.map(item => (item.key === key ? { ...item, enabled: !item.enabled } : item))
    );
  };

  const handleUpdateLines = (key: string, value: string) => {
    setLabels(prev =>
      prev.map(item => (item.key === key ? { ...item, linesText: value } : item))
    );
  };

  return (
    <>
      <div className="fixed inset-0 bg-black/55 backdrop-blur-sm flex items-center justify-center z-[9999] p-4">
        <div className="bg-white rounded-xl shadow-2xl w-full max-w-6xl h-[90vh] flex flex-col overflow-hidden">
          {/* Cabecera */}
          <div className="bg-gradient-to-r from-blue-900 via-indigo-950 to-slate-900 px-6 py-3.5 text-white flex justify-between items-center shrink-0">
            <h3 className="text-lg font-bold tracking-tight">
              Imprimir signaturas topográficas (3 × 3 cm · A4)
            </h3>
            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-lg flex items-center justify-center text-blue-100 hover:text-white hover:bg-white/15 transition text-base"
              title="Cerrar ventana"
            >
              ✕
            </button>
          </div>

          {/* Cuerpo: Controles a la izquierda + Vista previa A4 a la derecha */}
          <div className="flex-1 flex flex-col lg:flex-row overflow-hidden">
            {/* Panel izquierdo: Opciones y edición de líneas */}
            <div className="w-full lg:w-80 border-b lg:border-b-0 lg:border-r border-gray-200 bg-gray-50/70 p-4 overflow-y-auto shrink-0 space-y-5">
              {/* Ajustes de hoja */}
              <div className="bg-white p-3.5 rounded-lg border border-gray-200 space-y-3">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gray-500">
                  Ajustes de planilla A4
                </h4>

                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">
                    Tamaño de texto
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {[
                      { id: 'compact', label: 'Chico' },
                      { id: 'normal', label: 'Normal' },
                      { id: 'large', label: 'Grande' },
                    ].map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setFontSize(opt.id as 'compact' | 'normal' | 'large')}
                        className={`py-1.5 px-2 text-xs font-medium rounded border transition ${
                          fontSize === opt.id
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">
                    Separación entre cuadritos
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setGapMode('spaced')}
                      className={`py-1.5 px-2 text-xs font-medium rounded border transition ${
                        gapMode === 'spaced'
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      Separados
                    </button>
                    <button
                      type="button"
                      onClick={() => setGapMode('continuous')}
                      className={`py-1.5 px-2 text-xs font-medium rounded border transition ${
                        gapMode === 'continuous'
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      Pegados
                    </button>
                  </div>
                </div>

                <label className="flex items-center gap-2 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={showInventario}
                    onChange={e => setShowInventario(e.target.checked)}
                    className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-xs font-medium text-gray-700">
                    Mostrar nro. de inventario abajo
                  </span>
                </label>
              </div>

              {/* Lista editable de ejemplares */}
              <div className="space-y-2.5">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gray-500">
                  Ejemplares ({labels.length})
                </h4>
                {labels.length === 0 ? (
                  <p className="text-xs text-gray-500 italic">
                    No hay ejemplares en los registros seleccionados.
                  </p>
                ) : (
                  labels.map((item) => (
                    <div
                      key={item.key}
                      className={`p-3 rounded-lg border text-xs transition ${
                        item.enabled
                          ? 'bg-white border-gray-200 shadow-xs'
                          : 'bg-gray-100/70 border-gray-200 opacity-65'
                      }`}
                    >
                      <div className="flex items-start gap-2 mb-2">
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          onChange={() => handleToggleLabel(item.key)}
                          className="mt-0.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-gray-800 truncate">{item.titulo}</p>
                          <p className="text-[11px] text-gray-500">Inv: {item.inventario}</p>
                        </div>
                      </div>
                      <textarea
                        rows={2}
                        value={item.linesText}
                        onChange={e => handleUpdateLines(item.key, e.target.value)}
                        placeholder="Sin ubicación (escribir líneas...)"
                        className="w-full border border-gray-300 rounded p-1.5 text-xs font-mono text-gray-800 bg-white focus:ring-2 focus:ring-blue-400 focus:outline-none resize-y"
                      />
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Panel derecho: Vista previa de hoja A4 real */}
            <div className="flex-1 bg-slate-200/80 p-6 overflow-auto flex justify-center items-start">
              <div className="signatura-a4-preview bg-white shadow-lg border border-gray-300">
                {activeLabels.length === 0 ? (
                  <div className="h-full min-h-[300px] flex flex-col items-center justify-center text-gray-400 text-sm text-center px-6">
                    <span className="text-3xl mb-2">🏷️</span>
                    <p>Ninguna etiqueta activa con ubicación para imprimir.</p>
                    <p className="text-xs mt-1">
                      Activá o completá alguna signatura desde el panel izquierdo.
                    </p>
                  </div>
                ) : (
                  renderGridContent()
                )}
              </div>
            </div>
          </div>

          {/* Pie */}
          <div className="px-6 py-3.5 border-t border-gray-200 bg-gray-50 flex justify-between items-center shrink-0">
            <span className="text-xs text-gray-500 font-medium">
              {activeLabels.length} {activeLabels.length === 1 ? 'etiqueta lista' : 'etiquetas listas'} para imprimir.
            </span>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 bg-white border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50 text-sm font-medium shadow-sm transition"
              >
                Cerrar
              </button>
              <button
                type="button"
                disabled={activeLabels.length === 0}
                onClick={() => window.print()}
                className="px-5 py-2 bg-blue-600 rounded-lg text-white hover:bg-blue-700 disabled:bg-gray-300 disabled:cursor-not-allowed text-sm font-semibold shadow-sm transition flex items-center gap-2"
              >
                <span>🖨️</span> Imprimir planilla A4
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Portal limpio exclusivo para impresión A4 */}
      {typeof document !== 'undefined' &&
        createPortal(
          <div className="print-signaturas-portal">{renderGridContent()}</div>,
          document.body
        )}
    </>
  );
};
