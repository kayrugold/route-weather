import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const GB = 1_000_000_000;
const PART_SIZE = 32 * 1024 * 1024;

function byteCount(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid ' + field);
  return value;
}

export function publicationPlan(candidate, live, inventory, budgetBytes = 9 * GB, monthlyDownloads = 0) {
  const currentBytes = byteCount(inventory?.accountBytes, 'accountBytes');
  byteCount(budgetBytes, 'storage budget');
  byteCount(monthlyDownloads, 'monthly downloads');
  if (budgetBytes === 0 || budgetBytes > 10 * GB) throw Error('Storage budget must be within the R2 Standard free allowance');
  if (!Array.isArray(candidate?.packages) || !candidate.packages.length || !Array.isArray(live?.packages)) {
    throw Error('Candidate and existing catalogs are required');
  }
  if (!inventory.objects || typeof inventory.objects !== 'object' || Array.isArray(inventory.objects)) {
    throw Error('Provide a current account inventory and the existing map object URLs and sizes');
  }
  const merged = new Map(live.packages.map(pkg => [pkg.id, pkg]));
  const files = new Map();
  const candidateIds = new Set();
  let maxRequestsPerPackage = 0;
  for (const pkg of candidate.packages) {
    if (!pkg.id || !Array.isArray(pkg.files) || !pkg.files.length) throw Error('Invalid candidate package');
    if (candidateIds.has(pkg.id)) throw Error('Duplicate candidate package ID: ' + pkg.id);
    candidateIds.add(pkg.id);
    const existing = merged.get(pkg.id);
    if (existing && (!existing.area || pkg.area !== existing.area || pkg.country !== existing.country ||
        pkg.subregion !== existing.subregion || pkg.version === existing.version)) {
      throw Error('Package ID already exists with a different hierarchy or the same version: ' + pkg.id);
    }
    for (const file of pkg.files) {
      if (!/^https:\/\//i.test(file.url ?? '') || !/^[0-9a-f]{64}$/i.test(file.sha256 ?? '')) {
        throw Error('Invalid candidate file URL or SHA-256');
      }
      const size = byteCount(file.sizeBytes, 'candidate file size');
      if (size === 0) throw Error('Empty candidate file: ' + file.url);
      const prior = files.get(file.url);
      if (prior && (prior.sizeBytes !== size || prior.sha256 !== file.sha256)) {
        throw Error('Conflicting files for ' + file.url);
      }
      files.set(file.url, file);
    }
    maxRequestsPerPackage = Math.max(maxRequestsPerPackage, pkg.files.length + 1);
    merged.set(pkg.id, pkg);
  }
  const manifest = {...live, releaseVersion: candidate.releaseVersion, generatedAt: candidate.generatedAt, packages: [...merged.values()]};
  const encoded = JSON.stringify(manifest, null, 2) + '\n';
  const catalogBytes = Buffer.byteLength(encoded);
  const priorCatalog = byteCount(inventory.catalogBytes, 'catalogBytes');
  if (priorCatalog > currentBytes) throw Error('Catalog size exceeds the current account inventory');
  const additions = [...files.values()];
  let peakBytes = currentBytes + catalogBytes;
  let finalBytes = currentBytes + catalogBytes - priorCatalog;
  let classA = 1;
  for (const file of additions) {
    const existing = Object.hasOwn(inventory.objects, file.url) ? byteCount(inventory.objects[file.url], 'existing object size') : 0;
    if (existing && existing !== file.sizeBytes) throw Error('An immutable object URL already exists with a different size: ' + file.url);
    peakBytes += file.sizeBytes - existing;
    finalBytes += file.sizeBytes - existing;
    if (!existing) classA += file.sizeBytes <= PART_SIZE ? 1 : Math.ceil(file.sizeBytes / PART_SIZE) + 2;
  }
  if (peakBytes > budgetBytes) throw Error(`Projected peak ${peakBytes} bytes exceeds the ${budgetBytes}-byte account target`);
  const classB = additions.length + monthlyDownloads * maxRequestsPerPackage;
  const totalA = byteCount(inventory.monthlyClassA ?? 0, 'monthlyClassA') + classA;
  const totalB = byteCount(inventory.monthlyClassB ?? 0, 'monthlyClassB') + classB;
  const costUsd = Math.max(0, Math.ceil(peakBytes / GB) - 10) * 0.015
    + Math.max(0, Math.ceil(totalA / 1_000_000) - 1) * 4.5
    + Math.max(0, Math.ceil(totalB / 1_000_000) - 10) * 0.36;
  if (costUsd > 0) throw Error(`Estimated R2 Standard cost of $${costUsd.toFixed(2)} exceeds the $0 budget`);
  return {encoded, report: {
    currentBytes, peakBytes, finalBytes, budgetBytes, catalogBytes, classA, classB, costUsd,
    monthlyDownloads, uniqueFiles: additions.length, packageIds: candidate.packages.map(pkg => pkg.id),
    operationBaselineProvided: inventory.monthlyClassA != null && inventory.monthlyClassB != null,
  }};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [candidatePath, livePath, inventoryPath, outPath, budget, downloads] = process.argv.slice(2);
  if (!outPath) {
    throw Error('Usage: node prepare-map-publication.mjs <candidate> <live catalog> <account inventory> <new output file> [budget bytes] [monthly downloads]');
  }
  const [candidate, live, inventory] = await Promise.all([candidatePath, livePath, inventoryPath]
    .map(async file => JSON.parse(await readFile(file, 'utf8'))));
  const {encoded, report} = publicationPlan(candidate, live, inventory, budget == null ? undefined : Number(budget), Number(downloads ?? 0));
  await writeFile(outPath, encoded, {encoding: 'utf8', flag: 'wx'});
  console.log(JSON.stringify(report, null, 2));
}
