import { invoke } from '@tauri-apps/api/core';
import type {
  Z3950SearchField,
  Z3950SearchResult,
  Z3950ServerConfig,
  Z3950TestResult,
} from '../types';

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export const desktopBridge = {
  isDesktop(): boolean {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  },

  async dbReadAll(): Promise<Record<string, string | null>> {
    if (!this.isDesktop()) return {};
    return await invoke<Record<string, string | null>>('db_read_all');
  },

  async dbWriteCollection(collection: string, content: string): Promise<void> {
    if (!this.isDesktop()) return;
    await invoke<void>('db_write_collection', { collection, content });
  },

  async dbDeleteCollection(collection: string): Promise<void> {
    if (!this.isDesktop()) return;
    await invoke<void>('db_delete_collection', { collection });
  },

  async dbMigrateFromElectron(): Promise<Record<string, string> | null> {
    if (!this.isDesktop()) return null;
    return await invoke<Record<string, string> | null>('db_migrate_from_electron');
  },

  async selectDirectory(): Promise<string | null> {
    if (!this.isDesktop()) return null;
    return await invoke<string | null>('select_directory');
  },

  async openExternal(url: string): Promise<{ success: boolean; error?: string }> {
    if (!this.isDesktop()) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return { success: true };
    }
    return await invoke<{ success: boolean; error?: string }>('open_external_url', { url });
  },

  async getUserPhoto(folderPath: string, dni: string): Promise<string | null> {
    if (!this.isDesktop() || !folderPath || !dni) return null;
    return await invoke<string | null>('get_user_photo', {
      folderPath,
      dni: dni.trim(),
    });
  },

  async getRegistroImagen(folderPath: string, inventarios: string[]): Promise<string | null> {
    if (!this.isDesktop() || !folderPath) return null;
    return await invoke<string | null>('get_registro_imagen', {
      folderPath,
      inventarios,
    });
  },

  async saveBackupFile(params: {
    folderPath: string;
    filename: string;
    content: string;
  }): Promise<{ success: boolean; fullPath?: string; error?: string }> {
    if (!this.isDesktop()) {
      return { success: false, error: 'Entorno de escritorio no disponible' };
    }
    return await invoke<{ success: boolean; fullPath?: string; error?: string }>('save_backup_file', {
      params,
    });
  },

  async saveTextFileWithDialog(params: {
    defaultFilename: string;
    filterName: string;
    extensions: string[];
    content: string;
  }): Promise<{ saved: boolean; fullPath?: string }> {
    if (!this.isDesktop()) {
      const blob = new Blob([params.content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = params.defaultFilename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      return { saved: true };
    }
    return await invoke<{ saved: boolean; fullPath?: string }>('save_exported_file', {
      params: {
        defaultFilename: params.defaultFilename,
        filterName: params.filterName,
        extensions: params.extensions,
        textContent: params.content,
      },
    });
  },

  async saveBlobWithDialog(params: {
    defaultFilename: string;
    filterName: string;
    extensions: string[];
    blob: Blob;
  }): Promise<{ saved: boolean; fullPath?: string }> {
    if (!this.isDesktop()) {
      const url = URL.createObjectURL(params.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = params.defaultFilename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      return { saved: true };
    }
    const buf = new Uint8Array(await params.blob.arrayBuffer());
    return await invoke<{ saved: boolean; fullPath?: string }>('save_exported_file', {
      params: {
        defaultFilename: params.defaultFilename,
        filterName: params.filterName,
        extensions: params.extensions,
        base64Content: uint8ToBase64(buf),
      },
    });
  },

  async z3950TestConnection(server: Z3950ServerConfig): Promise<Z3950TestResult> {
    return await invoke<Z3950TestResult>('z3950_test_connection', { server });
  },

  async z3950Search(params: {
    server: Z3950ServerConfig;
    query: string;
    field: Z3950SearchField;
    start?: number;
    count?: number;
  }): Promise<Z3950SearchResult> {
    return await invoke<Z3950SearchResult>('z3950_search', { params });
  },
};
