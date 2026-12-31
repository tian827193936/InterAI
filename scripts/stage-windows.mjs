// Build the application tree consumed by the Windows installer. Run npm ci and
// npm run build in the checkout before staging. Never modify an existing tree.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [destination, option, ...extra] = process.argv.slice(2)
if (!destination || destination.startsWith('-') || (option && option !== '--offline') || extra.length) {
  throw new Error('Usage: node scripts/stage-windows.mjs <empty-directory> [--offline]')
}
const root = fileURLToPath(new URL('../', import.meta.url))
const out = resolve(destination)
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const manifest = json(join(root, 'package.json'))
const lock = json(join(root, 'package-lock.json'))
if (lock.packages[''].version !== manifest.version) throw new Error('Manifest and lockfile versions differ')
if (!existsSync(join(root, 'dist', 'index.html'))) throw new Error('Build the web application first')

function npm(command, ...args) {
  const flags = [command, ...args, '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-bin-links']
  if (option) flags.push(option)
  const options = { cwd: out, windowsHide: true, stdio: 'inherit' }
  const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(cli)) execFileSync(process.execPath, [cli, ...flags], options)
  else if (process.platform === 'win32') execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...flags], options)
  else execFileSync('npm', flags, options)
}

function copy(file) {
  const source = join(root, file)
  if (!lstatSync(source).isFile()) throw new Error('Expected a regular file: ' + file)
  mkdirSync(dirname(join(out, file)), { recursive: true })
  copyFileSync(source, join(out, file))
}

// Include license texts for the browser bundle as well as installed modules.
// Development tools and optional development peers are not part of the product.
function notices(services) {
  const entries = []
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path || pkg.dev || pkg.devOptional) continue
    const folder = join(services[path] ? out : root, path)
    const installed = json(join(folder, 'package.json'))
    if (installed.version !== pkg.version) throw new Error('Run npm ci before staging: ' + path)
    const files = readdirSync(folder).filter(name => /^(licen[sc]e|copying)|notice/i.test(name)).sort()
    if (!files.length) throw new Error('Missing license text: ' + path)
    entries.push(installed.name + ' ' + pkg.version + ' (' + pkg.license + ')\n' +
      files.map(name => readFileSync(join(folder, name), 'utf8').trim()).join('\n\n'))
  }
  writeFileSync(join(out, 'Third-party-notices.txt'), entries.join('\n\n') + '\n')
}

const dependencies = {}
for (const name of ['ws', 'qrcode', 'selfsigned']) {
  const version = manifest.dependencies[name]
  if (!version || lock.packages[''].dependencies[name] !== version) throw new Error('Unpinned dependency: ' + name)
  dependencies[name] = version
}
const runtime = {
  name: manifest.name, version: manifest.version, private: true, type: 'module', engines: manifest.engines,
  scripts: { start: 'node src/server.ts', stop: 'node src/stop.ts' },
  dependencies
}
mkdirSync(out, { recursive: true })
if (!lstatSync(out).isDirectory() || readdirSync(out).length) throw new Error('Staging directory must be empty')
writeFileSync(join(out, 'package.json'), JSON.stringify(runtime, null, 2) + '\n', { flag: 'wx' })
copy('package-lock.json')
npm('install', '--package-lock-only')
const services = json(join(out, 'package-lock.json')).packages
for (const [path, pkg] of Object.entries(services)) {
  if (!path) continue
  const pinned = lock.packages[path]
  if (!pinned || pkg.dev || !pkg.integrity || pkg.integrity !== pinned.integrity ||
      pkg.version !== pinned.version || pkg.resolved !== pinned.resolved) {
    throw new Error('Runtime dependency differs from the repository lock: ' + path)
  }
}
npm('ci')
notices(services)

for (const name of readdirSync(join(root, 'src'))) {
  if (name.endsWith('.ts') && !/^(probe|session|verify)/.test(name)) copy(join('src', name))
}
copy('scripts/supervisor.ts')
copy('dist/index.html')
copy('dist/mark.svg')
for (const name of readdirSync(join(root, 'dist', 'assets'))) {
  if (/^[\w.-]+\.(?:js|css|svg|png|woff2?)$/i.test(name)) copy(join('dist', 'assets', name))
}
console.log('Staged InterAI ' + runtime.version + ' with ' + (Object.keys(services).length - 1) + ' production packages.')
