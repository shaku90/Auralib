import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

if (process.platform !== 'win32') {
  console.error('Error: El empaquetado .msix solo puede ejecutarse en Windows (requiere makeappx.exe del Windows SDK).');
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;
const msixVersion = version.split('.').length === 3 ? `${version}.0` : version;

const exePath = path.join(rootDir, 'src-tauri', 'target', 'release', 'auralib.exe');
if (!fs.existsSync(exePath)) {
  console.error(`Error: No se encontró el binario compilado en ${exePath}`);
  console.error('Ejecuta primero: npm run tauri:build:msix');
  process.exit(1);
}

const manifestTemplatePath = path.join(rootDir, 'src-tauri', 'msix', 'AppxManifest.xml');
const assetsSourceDir = path.join(rootDir, 'src-tauri', 'msix', 'Assets');
const manifestContent = fs
  .readFileSync(manifestTemplatePath, 'utf8')
  .replaceAll('{{VERSION}}', msixVersion);

if (manifestContent.includes('REEMPLAZAR-CON-')) {
  console.warn('\n⚠️  AVISO: src-tauri/msix/AppxManifest.xml todavía tiene valores de ejemplo (REEMPLAZAR-CON-*).');
  console.warn('   Antes de subir el .msix a Microsoft Partner Center, reemplaza Identity Name y Publisher con los de tu app en Partner Center.\n');
}

function findMakeAppx() {
  const kitsBin = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  if (!fs.existsSync(kitsBin)) return null;

  const versions = fs
    .readdirSync(kitsBin, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

  for (const ver of versions) {
    const candidate = path.join(kitsBin, ver, 'x64', 'makeappx.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const makeAppxPath = findMakeAppx();
if (!makeAppxPath) {
  console.error('Error: No se encontró makeappx.exe en C:\\Program Files (x86)\\Windows Kits\\10\\bin.');
  console.error('Asegúrate de tener instalado el Windows 10/11 SDK desde Visual Studio Build Tools 2022.');
  process.exit(1);
}

const bundleDir = path.join(rootDir, 'src-tauri', 'target', 'release', 'bundle', 'msix');
const stagingDir = path.join(bundleDir, 'staging');
const outputMsix = path.join(bundleDir, `Auralib_${version}_x64.msix`);

fs.rmSync(stagingDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stagingDir, 'Assets'), { recursive: true });

fs.copyFileSync(exePath, path.join(stagingDir, 'auralib.exe'));
fs.writeFileSync(path.join(stagingDir, 'AppxManifest.xml'), manifestContent, 'utf8');

for (const file of fs.readdirSync(assetsSourceDir)) {
  fs.copyFileSync(path.join(assetsSourceDir, file), path.join(stagingDir, 'Assets', file));
}

console.log(`Empaquetando MSIX v${msixVersion} con ${makeAppxPath}...`);
execFileSync(makeAppxPath, ['pack', '/o', '/d', stagingDir, '/p', outputMsix], {
  stdio: 'inherit',
});

console.log(`\n✅ Paquete MSIX generado correctamente:\n   ${outputMsix}`);
console.log('   (Sin firma local: Microsoft Partner Center lo firma automáticamente al subirlo.)');
