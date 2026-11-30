import fs from 'fs';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { searchZ3950, testZ3950Connection } from './electron/z3950Client';

function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > 1024 * 1024) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function registerZ3950PostRoute<TBody, TResult>(
  middlewares: { use: Function },
  routePath: string,
  handler: (body: TBody) => Promise<TResult>,
  buildErrorResponse: (errorMessage: string) => unknown
) {
  middlewares.use(routePath, async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.method !== 'POST') return next();
    try {
      const body = (await readJsonBody(req)) as TBody;
      const result = await handler(body);
      sendJson(res, 200, result);
    } catch (err: any) {
      sendJson(res, 500, buildErrorResponse(err?.message || 'Error en el servicio puente Z39.50.'));
    }
  });
}

// Expone rutas HTTP locales para que la vista web pueda consultar servidores Z39.50 vía TCP
function attachZ3950Routes(middlewares: { use: Function }) {
  registerZ3950PostRoute(
    middlewares,
    '/api/z3950/test',
    testZ3950Connection,
    error => ({ success: false, latencyMs: 0, error })
  );

  registerZ3950PostRoute(
    middlewares,
    '/api/z3950/search',
    searchZ3950,
    error => ({
      success: false,
      totalCount: 0,
      returnedCount: 0,
      start: 1,
      records: [],
      latencyMs: 0,
      error,
    })
  );
}

function z3950BrowserProxyPlugin(): Plugin {
  return {
    name: 'auralib-z3950-browser-proxy',
    configureServer(server) {
      attachZ3950Routes(server.middlewares);
    },
    configurePreviewServer(server) {
      attachZ3950Routes(server.middlewares);
    },
  };
}

function excludeChatAttachmentsPlugin(): Plugin {
  let outDir = 'dist';
  return {
    name: 'auralib-exclude-chat-attachments',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const aistudioDir = path.resolve(__dirname, outDir, 'assets/aistudio');
      if (fs.existsSync(aistudioDir)) {
        fs.rmSync(aistudioDir, { recursive: true, force: true });
      }
      const assetsDir = path.resolve(__dirname, outDir, 'assets');
      if (fs.existsSync(assetsDir) && fs.readdirSync(assetsDir).length === 0) {
        fs.rmdirSync(assetsDir);
      }
    },
  };
}

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, '.', '');
    return {
      base: './',
      server: {
        port: 3000,
        host: '0.0.0.0',
        strictPort: true,
        allowedHosts: true,
      },
      plugins: [react(), tailwindcss(), z3950BrowserProxyPlugin(), excludeChatAttachmentsPlugin()],
      define: {
        'process.env.API_KEY': JSON.stringify(env.GEMINI_API_KEY),
        'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY)
      },
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        }
      }
    };
});
