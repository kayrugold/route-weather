import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [cacheArg, release, baseArg, ...options] = process.argv.slice(2);
const reuse = options.includes('--reuse-built-maps');
const selected = options.filter(option => option !== '--reuse-built-maps');
if (!cacheArg || !/^[a-z0-9][a-z0-9.-]+$/i.test(release ?? '') || !baseArg) {
  throw Error('Usage: node build-international.mjs <existing offline-build cache> <release> <HTTPS map base> [region IDs...] [--reuse-built-maps]');
}
const base = new URL(baseArg);
if (base.protocol !== 'https:' || base.search || base.hash || base.username || base.password) {
  throw Error('The map base must be a plain HTTPS URL');
}
const scriptDir = import.meta.dirname;
const config = JSON.parse(await readFile(path.join(scriptDir, 'international-regions.json'), 'utf8'));
const regions = selected.length ? selected.map(id => {
  const region = config.find(item => item.id === id);
  if (!region) throw Error('Unknown region: ' + id);
  return region;
}) : config;
const cache = path.resolve(cacheArg);
const work = path.join(cache, 'international');
const output = path.join(work, release);
const classes = path.join(work, 'classes');
const planetiler = path.join(cache, 'planetiler.jar');
const data = path.join(cache, 'planetiler-data');
const graphCache = path.join(work, 'routing-source');
const nodes = path.join(work, 'sources');
const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
const javac = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'javac') : 'javac';
const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';

await access(planetiler);
await Promise.all([output, classes, graphCache, nodes, data].map(dir => mkdir(dir, { recursive: true })));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${command} failed (exit ${result.status ?? result.signal})`);
}

async function exists(file) {
  try { await access(file); return true; } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function fetchSource(url, file, allowMissing = false) {
  if (await exists(file)) return true;
  const partial = file + '.part';
  const result = spawnSync(curl, ['--fail', '--location', '--retry', '2', '--silent', '--show-error',
    '--connect-timeout', '20', '--max-time', '300', '--write-out', '%{http_code}', '--output', partial, url],
  { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status === 0) {
    await rename(partial, file);
    return true;
  }
  await rm(partial, { force: true });
  if (allowMissing && result.stdout === '404') return false;
  throw Error(`Download failed for ${url}: ${result.stderr.trim()}`);
}

function graphNames([west, south, east, north]) {
  const names = [];
  for (let lon = Math.floor(west / 5) * 5; lon < east; lon += 5) {
    for (let lat = Math.floor(south / 5) * 5; lat < north; lat += 5) {
      names.push(`${lon < 0 ? 'W' : 'E'}${Math.abs(lon)}_${lat < 0 ? 'S' : 'N'}${Math.abs(lat)}.rd5`);
    }
  }
  return names;
}

const files = new Map();
async function fileRecord(kind, local, key) {
  if (!files.has(key)) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(local)) hash.update(chunk);
    const sha256 = hash.digest('hex');
    const filename = path.basename(local);
    const object = kind === 'routing' ? `routing/${sha256}/${filename}` : `releases/${release}/${key}`;
    files.set(key, {
      kind, filename, url: `${base.href.replace(/\/$/, '')}/${object}`,
      sizeBytes: (await stat(local)).size, sha256,
    });
  }
  return files.get(key);
}

if (!reuse) run(javac, ['-cp', planetiler, '-d', classes, path.join(scriptDir, 'OsmSearchExtractor.java')]);
const packages = [];
for (const region of regions) {
  const started = Date.now();
  const { source, nameLanguages = [], ...metadata } = region;
  const pbf = path.join(nodes, region.id + '.osm.pbf');
  const dir = path.join(output, region.id);
  await mkdir(dir, { recursive: true });
  const map = path.join(dir, region.id + '.pmtiles');
  const search = path.join(dir, region.id + '-search.db');
  const tsv = path.join(work, region.id + '-search.tsv');
  if (reuse) {
    if (!(await stat(map)).size || !(await stat(search)).size) throw Error('Empty local map or search index for ' + region.id);
    console.log(`Reusing the local map and search index for ${region.name}`);
  } else {
    await fetchSource(`https://download.geofabrik.de/${source}-latest.osm.pbf`, pbf);
    console.log(`Building ${region.name}`);
    run(java, ['-Xmx5g', '-jar', planetiler, `--osm-path=${pbf}`, `--output=${map}`,
      '--maxzoom=13', '--download', '--threads=3', '--natural_earth_keep_unzipped=true',
      '--only_layers=transportation,transportation_name,place,boundary,park,water,waterway', '--force'], { cwd: data });
    run(java, ['-Xmx4g', '-cp', [classes, planetiler].join(path.delimiter), 'OsmSearchExtractor',
      pbf, tsv, '', '--include-house-numbers', nameLanguages.join(',')]);
    run(process.execPath, ['--experimental-sqlite', path.join(scriptDir, 'build-search-db.mjs'), tsv, search]);
  }
  const records = [
    await fileRecord('tiles', map, region.id + '/' + path.basename(map)),
    await fileRecord('search', search, region.id + '/' + path.basename(search)),
  ];
  for (const filename of graphNames(region.bbox)) {
    const cached = path.join(graphCache, filename);
    const available = reuse ? await exists(cached) : await fetchSource('https://brouter.de/brouter/segments4/' + filename, cached, true);
    if (available) records.push(await fileRecord('routing', cached, 'routing/' + filename));
  }
  if (!records.some(file => file.kind === 'routing')) throw Error('No routing segments for ' + region.id);
  const size = records.reduce((sum, file) => sum + file.sizeBytes, 0);
  packages.push({
    ...metadata, version: release, downloadSizeBytes: size, installedSizeBytes: size, files: records,
  });
  console.log(`${region.id}: ${size} bytes, ${records.length} files, ${((Date.now() - started) / 1000).toFixed(1)} seconds`);
}

const manifest = {
  schemaVersion: 1, minEngineVersion: '0.40', releaseVersion: release, generatedAt: new Date().toISOString(),
  license: {
    mapData: 'OpenStreetMap contributors (ODbL 1.0)', licenseUrl: 'https://www.openstreetmap.org/copyright',
    attribution: '© OpenStreetMap contributors · © OpenMapTiles · BRouter (MIT)',
  },
  packages,
};
const manifestPath = path.join(output, selected.length ? 'manifest-' + selected.join('-') + '.json' : 'manifest.json');
await writeFile(manifestPath + '.part', JSON.stringify(manifest, null, 2) + '\n', 'utf8');
await rename(manifestPath + '.part', manifestPath);
console.log(`Local candidate catalog: ${manifestPath}`);
