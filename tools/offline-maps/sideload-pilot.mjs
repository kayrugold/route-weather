import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [adb, manifestPath, serial] = process.argv.slice(2);
if (!manifestPath || !adb) throw Error('Usage: node sideload-pilot.mjs <adb path> <local pilot manifest> [device serial]');
const catalogPath = path.resolve(manifestPath);
const directory = path.dirname(catalogPath);
const manifest = JSON.parse(await readFile(catalogPath, 'utf8'));
const app = 'com.andysdevstudio.routeweather.debug';
const deviceRoot = '/sdcard/Android/data/' + app + '/files/offline-maps';
const records = new Map();
const folders = new Set(['tiles', 'routing', 'search']);

function command(args, allowFailure = false) {
  const result = spawnSync(adb, [...(serial ? ['-s', serial] : ['-d']), ...args], {encoding: 'utf8'});
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw Error('ADB ' + args[0] + ' failed: ' + (result.stderr || result.stdout).trim());
  }
  return result.status === 0 ? result.stdout.trim() : null;
}

if (!command(['shell', 'pm', 'path', '--user', '0', app], true)?.includes('package:')) {
  throw Error('The separate Route Atlas debug app must be installed first');
}
const existing = command(['shell', 'cat', deviceRoot + '/installed.json'], true);
const installed = new Map((existing ? JSON.parse(existing) : []).map(pkg => [pkg.id, pkg]));
for (const pkg of manifest.packages) {
  if (!/^[a-z0-9-]+$/i.test(pkg.id)) throw Error('Invalid pilot package ID');
  const files = [];
  for (const file of pkg.files) {
    if (!folders.has(file.kind) || !/^[a-z0-9_.-]+$/i.test(file.filename) || file.filename.includes('..')) {
      throw Error('Invalid pilot file');
    }
    const relative = file.kind + '/' + file.filename;
    const previous = records.get(relative);
    if (previous && previous.sha256 !== file.sha256) throw Error('Conflicting pilot file: ' + relative);
    records.set(relative, {
      ...file, local: file.kind === 'routing' ? path.join(directory, '..', 'routing-source', file.filename)
        : path.join(directory, pkg.id, file.filename),
    });
    files.push(relative);
  }
  const {files: ignored, downloadSizeBytes, installedSizeBytes, ...metadata} = pkg;
  installed.set(pkg.id, {...metadata, installedBytes: installedSizeBytes, installedAt: Date.now(), files});
}

for (const folder of folders) command(['shell', 'mkdir', '-p', deviceRoot + '/' + folder]);
for (const [relative, file] of records) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file.local)) hash.update(chunk);
  if (hash.digest('hex') !== file.sha256) throw Error('Local checksum mismatch: ' + relative);
  const target = deviceRoot + '/' + relative;
  const check = remote => command(['shell', 'sha256sum', remote], true)?.split(/\s+/)[0];
  if (check(target) === file.sha256) continue;
  command(['push', file.local, target + '.pilot-part']);
  if (check(target + '.pilot-part') !== file.sha256) throw Error('Device checksum mismatch: ' + relative);
  command(['shell', 'mv', target + '.pilot-part', target]);
  console.log('Verified on device ' + relative);
}

const receipt = path.join(directory, 'debug-installed.json');
await writeFile(receipt, JSON.stringify([...installed.values()]), 'utf8');
command(['push', receipt, deviceRoot + '/installed.json.pilot-part']);
command(['shell', 'mv', deviceRoot + '/installed.json.pilot-part', deviceRoot + '/installed.json']);
console.log('Installed pilot packages into ' + app);
