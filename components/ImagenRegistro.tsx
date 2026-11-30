import React, { useEffect, useState } from 'react';

interface ImagenRegistroProps {
  inventarios?: string[];
  tipoMaterial: string;
  className?: string;
  titulo?: string;
  hideFallback?: boolean;
}

interface MaterialFallbackConfig {
  keywords: string[];
  emoji: string;
  bg: string;
  text: string;
  label: string;
}

const MATERIAL_FALLBACK_RULES: MaterialFallbackConfig[] = [
  { keywords: ['libro'], emoji: '📖', bg: 'bg-blue-50 border-blue-200', text: 'text-blue-600', label: 'LIBRO' },
  { keywords: ['revista', 'seriada'], emoji: '📰', bg: 'bg-teal-50 border-teal-200', text: 'text-teal-600', label: 'REVISTA' },
  { keywords: ['mapa', 'cartográfico', 'cartografico'], emoji: '🗺️', bg: 'bg-emerald-50 border-emerald-200', text: 'text-emerald-600', label: 'MAPA' },
  { keywords: ['gráfico', 'grafico'], emoji: '🖼️', bg: 'bg-amber-50 border-amber-200', text: 'text-amber-600', label: 'IMAGEN' },
  { keywords: ['audio', 'grabación de sonido', 'sonido'], emoji: '🎵', bg: 'bg-violet-50 border-violet-200', text: 'text-violet-600', label: 'AUDIO' },
  { keywords: ['partitura'], emoji: '🎼', bg: 'bg-purple-50 border-purple-200', text: 'text-purple-600', label: 'MÚSICA' },
  { keywords: ['video', 'película', 'pelicula'], emoji: '🎬', bg: 'bg-rose-50 border-rose-200', text: 'text-rose-600', label: 'VIDEO' },
  { keywords: ['manuscrito'], emoji: '📜', bg: 'bg-indigo-50 border-indigo-200', text: 'text-indigo-600', label: 'MANUSCRITO' },
];

const DEFAULT_FALLBACK: Omit<MaterialFallbackConfig, 'keywords'> = {
  emoji: '📦',
  bg: 'bg-gray-100 border-gray-200',
  text: 'text-gray-500',
  label: 'OBJETO',
};

const getFallbackConfig = (tipo: string) => {
  const lower = tipo.toLowerCase();
  return MATERIAL_FALLBACK_RULES.find(rule => rule.keywords.some(kw => lower.includes(kw))) || DEFAULT_FALLBACK;
};

export const ImagenRegistro: React.FC<ImagenRegistroProps> = ({
  inventarios = [],
  tipoMaterial = 'Libro',
  className = 'w-16 h-24 md:w-20 md:h-28',
  titulo = 'Material',
  hideFallback = false,
}) => {
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const inventariosStr = JSON.stringify(inventarios);

  useEffect(() => {
    let active = true;
    const fetchPhoto = async () => {
      try {
        const configRaw = localStorage.getItem('sigb_config');
        if (configRaw) {
          const config = JSON.parse(configRaw);
          const dir = config.imagenes_registros_dir;
          if (dir && (window as any).electronAPI) {
            const parsedInventarios = JSON.parse(inventariosStr);
            const result = await (window as any).electronAPI.invoke('get-registro-imagen', dir, {
              inventarios: parsedInventarios,
            });
            if (active) setPhotoUrl(result);
            return;
          }
        }
      } catch (err) {
        console.error('Error al obtener la imagen del registro:', err);
      }
      if (active) setPhotoUrl(null);
    };

    fetchPhoto();
    return () => {
      active = false;
    };
  }, [inventariosStr]);

  if (photoUrl) {
    return (
      <div className={`${className} flex-shrink-0 relative rounded-lg overflow-hidden border border-gray-200 shadow-sm transition-all duration-200 bg-white hover:shadow`}>
        <img
          src={photoUrl}
          alt={`Portada de ${titulo}`}
          className="w-full h-full object-cover"
          referrerPolicy="no-referrer"
        />
      </div>
    );
  }

  if (hideFallback) {
    return <div className={`${className} flex-shrink-0 rounded-lg`} />;
  }

  const fallback = getFallbackConfig(tipoMaterial);

  return (
    <div className={`${className} flex-shrink-0 rounded-lg border flex flex-col items-center justify-center p-2 relative select-none shadow-inner ${fallback.bg} ${fallback.text}`}>
      <span className="text-3xl md:text-4xl mb-1 filter drop-shadow">{fallback.emoji}</span>
      <span className="text-[9px] font-bold tracking-wider uppercase opacity-80">{fallback.label}</span>
    </div>
  );
};
