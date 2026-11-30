import React, { useEffect, useState } from 'react';
import { Z3950Encoding, Z3950ServerConfig, Z3950Syntax, Z3950TestResult } from '../types';
import { DEFAULT_BNMM_SERVER, z3950Service } from '../services/z3950Service';

interface Z3950ServersManagerProps {
  onServersChanged?: (servers: Z3950ServerConfig[]) => void;
  compact?: boolean;
}

const EMPTY_FORM: Omit<Z3950ServerConfig, 'id'> = {
  nombre: '',
  host: '',
  puerto: 210,
  baseDatos: '',
  usuario: '',
  clave: '',
  codificacion: 'UTF-8',
  sintaxis: 'MARC21',
  activo: true,
};

const validateServerForm = (form: Omit<Z3950ServerConfig, 'id'>): string | null => {
  if (!form.nombre.trim()) return 'Ingrese un nombre descriptivo para el servidor.';
  if (!form.host.trim()) return 'Ingrese la dirección Host o IP del servidor Z39.50.';
  const portNum = Number(form.puerto);
  if (!portNum || portNum < 1 || portNum > 65535) return 'Ingrese un puerto TCP válido (1 - 65535).';
  if (!form.baseDatos.trim()) return 'Ingrese el nombre de la base de datos (ej: BNA01).';
  return null;
};

export const Z3950ServersManager: React.FC<Z3950ServersManagerProps> = ({
  onServersChanged,
  compact = false,
}) => {
  const [servers, setServers] = useState<Z3950ServerConfig[]>([]);
  const [loading, setLoading] = useState(true);

  const [isEditing, setIsEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<Omit<Z3950ServerConfig, 'id'>>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, Z3950TestResult>>({});
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    z3950Service.getServers().then(list => {
      if (!mounted) return;
      setServers(list);
      setLoading(false);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const persistServers = async (next: Z3950ServerConfig[]) => {
    setServers(next);
    await z3950Service.saveServers(next);
    onServersChanged?.(next);
  };

  const clearServerTestResult = (serverId: string) => {
    setTestResults(prev => {
      if (!(serverId in prev)) return prev;
      const copy = { ...prev };
      delete copy[serverId];
      return copy;
    });
  };

  const handleToggleActive = async (serverId: string) => {
    const next = servers.map(s => (s.id === serverId ? { ...s, activo: !s.activo } : s));
    await persistServers(next);
  };

  const handleTestConnection = async (server: Z3950ServerConfig) => {
    setTestingId(server.id);
    try {
      const res = await z3950Service.testConnection(server);
      setTestResults(prev => ({ ...prev, [server.id]: res }));
    } finally {
      setTestingId(null);
    }
  };

  const handleStartAdd = () => {
    setEditingId(null);
    setForm({ ...EMPTY_FORM });
    setFormError(null);
    setShowPassword(false);
    setIsEditing(true);
  };

  const handleStartEdit = (server: Z3950ServerConfig) => {
    setEditingId(server.id);
    setForm({
      nombre: server.nombre,
      host: server.host,
      puerto: server.puerto,
      baseDatos: server.baseDatos,
      usuario: server.usuario || '',
      clave: server.clave || '',
      codificacion: server.codificacion || 'UTF-8',
      sintaxis: server.sintaxis || 'MARC21',
      activo: server.activo,
      esPredefinido: server.esPredefinido,
    });
    setFormError(null);
    setShowPassword(false);
    setIsEditing(true);
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationError = validateServerForm(form);
    if (validationError) {
      setFormError(validationError);
      return;
    }
    setFormError(null);

    const cleanedServer: Z3950ServerConfig = {
      id: editingId || `z3950-${Date.now()}`,
      nombre: form.nombre.trim(),
      host: form.host.trim(),
      puerto: Number(form.puerto),
      baseDatos: form.baseDatos.trim(),
      usuario: form.usuario?.trim() || undefined,
      clave: form.clave?.trim() || undefined,
      codificacion: form.codificacion,
      sintaxis: form.sintaxis,
      activo: form.activo,
      esPredefinido: form.esPredefinido,
    };

    const next = editingId
      ? servers.map(s => (s.id === editingId ? cleanedServer : s))
      : [...servers, cleanedServer];

    await persistServers(next);
    clearServerTestResult(cleanedServer.id);
    setIsEditing(false);
    setEditingId(null);
    setStatusNotice(editingId ? 'Servidor Z39.50 actualizado correctamente.' : 'Nuevo servidor Z39.50 agregado.');
    setTimeout(() => setStatusNotice(null), 3500);
  };

  const handleDelete = async (serverId: string) => {
    const next = servers.filter(s => s.id !== serverId);
    await persistServers(next);
    clearServerTestResult(serverId);
  };

  const handleRestoreBnmm = async () => {
    const updated = await z3950Service.restoreBnmmDefault();
    setServers(updated);
    onServersChanged?.(updated);
    clearServerTestResult(DEFAULT_BNMM_SERVER.id);
    setStatusNotice('Parámetros oficiales de la Biblioteca Nacional Mariano Moreno (BNMM) restaurados.');
    setTimeout(() => setStatusNotice(null), 4000);
  };

  if (loading) {
    return (
      <div className="py-8 text-center text-sm text-gray-500">
        Cargando configuración de servidores Z39.50...
      </div>
    );
  }

  const hasBnmmServer = servers.some(
    s =>
      s.id === DEFAULT_BNMM_SERVER.id ||
      (s.host === DEFAULT_BNMM_SERVER.host && s.baseDatos === DEFAULT_BNMM_SERVER.baseDatos)
  );

  return (
    <div className="space-y-4">
      {statusNotice && (
        <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs font-medium text-emerald-800 flex items-center justify-between">
          <span>✅ {statusNotice}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            className="text-emerald-600 hover:text-emerald-800 font-bold px-1"
          >
            ✕
          </button>
        </div>
      )}

      {/* Barra de acciones */}
      {(!hasBnmmServer || !isEditing) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {!hasBnmmServer && (
              <button
                type="button"
                onClick={handleRestoreBnmm}
                className="px-3 py-1.5 rounded-lg text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 transition"
                title="Restaura el servidor oficial de la Biblioteca Nacional Mariano Moreno (200.123.191.9:9991 / BNA01)"
              >
                🏛️ Restaurar parámetros BNMM
              </button>
            )}
            {!isEditing && (
              <button
                type="button"
                onClick={handleStartAdd}
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 transition shadow-sm"
              >
                + Agregar servidor
              </button>
            )}
          </div>
        </div>
      )}

      {/* Formulario Agregar / Editar Servidor */}
      {isEditing && (
        <form
          onSubmit={handleSaveForm}
          className="bg-gray-50 border border-blue-200 rounded-xl p-4 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-gray-200 pb-2">
            <h5 className="text-sm font-bold text-blue-900">
              {editingId ? 'Editar servidor Z39.50' : 'Nuevo servidor Z39.50'}
            </h5>
            <button
              type="button"
              onClick={() => {
                setIsEditing(false);
                setEditingId(null);
              }}
              className="text-xs text-gray-500 hover:text-gray-700"
            >
              Cancelar
            </button>
          </div>

          {formError && (
            <div className="p-2.5 rounded bg-red-50 border border-red-200 text-xs text-red-700 font-medium">
              {formError}
            </div>
          )}

          <div className={`grid grid-cols-1 ${compact ? 'sm:grid-cols-2' : 'md:grid-cols-2'} gap-3`}>
            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Nombre del servidor / institución *
              </label>
              <input
                type="text"
                className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white focus:ring-2 focus:ring-blue-200 focus:outline-none"
                placeholder="Ej: Biblioteca Nacional Mariano Moreno (BNMM)"
                value={form.nombre}
                onChange={e => setForm({ ...form, nombre: e.target.value })}
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Host / Dirección IP *
              </label>
              <input
                type="text"
                className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white font-mono focus:ring-2 focus:ring-blue-200 focus:outline-none"
                placeholder="Ej: 200.123.191.9"
                value={form.host}
                onChange={e => setForm({ ...form, host: e.target.value })}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Puerto *
                </label>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white font-mono focus:ring-2 focus:ring-blue-200 focus:outline-none"
                  placeholder="9991"
                  value={form.puerto || ''}
                  onChange={e => setForm({ ...form, puerto: parseInt(e.target.value, 10) || 0 })}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Base de datos *
                </label>
                <input
                  type="text"
                  className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white font-mono focus:ring-2 focus:ring-blue-200 focus:outline-none"
                  placeholder="BNA01"
                  value={form.baseDatos}
                  onChange={e => setForm({ ...form, baseDatos: e.target.value })}
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Usuario (opcional)
              </label>
              <input
                type="text"
                className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white font-mono focus:ring-2 focus:ring-blue-200 focus:outline-none"
                placeholder="Ej: Z39.50 (dejar vacío si es anónimo)"
                value={form.usuario || ''}
                onChange={e => setForm({ ...form, usuario: e.target.value })}
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Clave / Password (opcional)
              </label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  className="w-full border border-gray-300 rounded-lg p-2 pr-14 text-sm bg-white font-mono focus:ring-2 focus:ring-blue-200 focus:outline-none"
                  placeholder="Ej: Z39.50"
                  value={form.clave || ''}
                  onChange={e => setForm({ ...form, clave: e.target.value })}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(p => !p)}
                  className="absolute inset-y-0 right-2.5 flex items-center text-[11px] font-medium text-gray-500 hover:text-gray-800 transition"
                >
                  {showPassword ? 'Ocultar' : 'Ver'}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Juego de caracteres
              </label>
              <select
                className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white focus:ring-2 focus:ring-blue-200 focus:outline-none"
                value={form.codificacion}
                onChange={e => setForm({ ...form, codificacion: e.target.value as Z3950Encoding })}
              >
                <option value="UTF-8">UTF-8 (Recomendado / BNMM)</option>
                <option value="MARC-8">MARC-8</option>
                <option value="ISO-8859-1">ISO-8859-1 (Latin-1)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">
                Sintaxis de formato
              </label>
              <select
                className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white focus:ring-2 focus:ring-blue-200 focus:outline-none"
                value={form.sintaxis}
                onChange={e => setForm({ ...form, sintaxis: e.target.value as Z3950Syntax })}
              >
                <option value="MARC21">MARC21</option>
                <option value="USMARC">USMARC</option>
                <option value="UNIMARC">UNIMARC</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-gray-200">
            <label className="inline-flex items-center gap-2 text-xs font-medium text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                className="h-4 w-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500"
                checked={form.activo}
                onChange={e => setForm({ ...form, activo: e.target.checked })}
              />
              Servidor activo para búsquedas en el catálogo
            </label>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsEditing(false);
                  setEditingId(null);
                }}
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 transition"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 transition shadow-sm"
              >
                {editingId ? 'Guardar cambios' : 'Agregar servidor'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Listado de servidores */}
      {servers.length === 0 ? (
        <div className="p-6 bg-gray-50 border border-dashed border-gray-300 rounded-xl text-center space-y-2">
          <p className="text-sm text-gray-600 font-medium">No hay servidores Z39.50 configurados.</p>
          <p className="text-xs text-gray-500">
            Agrega un servidor personalizado o restaura los parámetros oficiales de la Biblioteca Nacional Mariano Moreno.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {servers.map(srv => {
            const testResult = testResults[srv.id];
            const isTesting = testingId === srv.id;

            return (
              <div
                key={srv.id}
                className={`rounded-xl border p-4 transition ${
                  srv.activo
                    ? 'bg-white border-gray-200 shadow-sm'
                    : 'bg-gray-50 border-gray-200/80 opacity-80'
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={srv.activo}
                          onChange={() => handleToggleActive(srv.id)}
                          className="h-4 w-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500 cursor-pointer"
                          title={srv.activo ? 'Desactivar servidor' : 'Activar servidor'}
                        />
                        <span className="font-bold text-sm text-gray-900">{srv.nombre}</span>
                      </label>

                      <span
                        className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${
                          srv.activo
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-gray-100 text-gray-500 border-gray-200'
                        }`}
                      >
                        {srv.activo ? 'Activo' : 'Inactivo'}
                      </span>

                      {srv.esPredefinido && (
                        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                          Oficial BNMM
                        </span>
                      )}
                    </div>

                    <div className="text-xs text-gray-600 font-mono flex flex-wrap gap-x-3 gap-y-1 pt-0.5">
                      <span>
                        <strong className="font-sans text-gray-500">Host:</strong> {srv.host}:{srv.puerto}
                      </span>
                      <span>
                        <strong className="font-sans text-gray-500">Base:</strong> {srv.baseDatos}
                      </span>
                      <span>
                        <strong className="font-sans text-gray-500">Auth:</strong>{' '}
                        {srv.usuario ? srv.usuario : 'Anónimo'}
                      </span>
                      <span>
                        <strong className="font-sans text-gray-500">Charset:</strong> {srv.codificacion}
                      </span>
                      <span>
                        <strong className="font-sans text-gray-500">Formato:</strong> {srv.sintaxis}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleTestConnection(srv)}
                      disabled={isTesting}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-sky-50 text-sky-700 border border-sky-200 hover:bg-sky-100 transition disabled:opacity-50"
                      title="Probar conexión en vivo contra este servidor Z39.50"
                    >
                      {isTesting ? '⏳ Probando...' : '🔌 Probar conexión'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleStartEdit(srv)}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-gray-100 text-gray-700 border border-gray-200 hover:bg-gray-200 transition"
                    >
                      ✏️ Editar
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(srv.id)}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-red-50 text-red-600 border border-red-200 hover:bg-red-100 transition"
                      title="Eliminar servidor"
                    >
                      🗑️
                    </button>
                  </div>
                </div>

                {testResult && (
                  <div
                    className={`mt-3 p-2.5 rounded-lg text-xs border ${
                      testResult.success
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                        : 'bg-red-50 border-red-200 text-red-700'
                    }`}
                  >
                    {testResult.success ? (
                      <span>
                        <strong>✅ Conexión en vivo exitosa</strong> ({testResult.latencyMs} ms)
                        {testResult.serverInfo ? ` — ${testResult.serverInfo}` : ''}
                      </span>
                    ) : (
                      <span>
                        <strong>❌ Falló la conexión:</strong> {testResult.error}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default Z3950ServersManager;
