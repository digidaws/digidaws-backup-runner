// Encrypted snapshot of private media (Supabase Storage bucket `media`) -> release asset of the PRIVATE store, plus
// the recovery receipt the Student pilot needs before it may raise capacity.
// Runs after backup.sh on every 15-minute run. Object names come from storage.objects; the listing digest names the
// archive, so a new archive is made only when the object set changed and an unchanged set reuses (and re-reads) the
// newest archive. Every file is downloaded with the service role, checked against the recorded size, listed with its
// SHA-256 in a manifest, tarred, age-encrypted, uploaded and read back.
// Receipt: when the database exposes the pilot (system_student_pilot_context), the storage fingerprint is read before
// the listing and again after the archive is verified; only an unchanged fingerprint is reported, together with this
// run's verified database backup (BACKUP_RECEIPT, written by backup.sh), through system_student_pilot_recovery.
// Env: BACKUP_ENV (prod|staging), <ENV>_DATABASE_URL, <ENV>_SUPABASE_URL, <ENV>_SERVICE_ROLE_KEY, AGE_RECIPIENTS,
//      BACKUP_REPO, GH_TOKEN, BACKUP_RECEIPT. Missing service role key: skipped with a notice (database backup is
//      unaffected, and no receipt means the pilot holds).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const target = process.env.BACKUP_ENV;
assert.match(
  target ?? '',
  /^(prod|staging)$/,
  'BACKUP_ENV must be prod or staging',
);
const prefix = target.toUpperCase();
const databaseUrl = process.env[`${prefix}_DATABASE_URL`];
const supabaseUrl = process.env[`${prefix}_SUPABASE_URL`];
const serviceKey = process.env[`${prefix}_SERVICE_ROLE_KEY`];
if (!serviceKey || !supabaseUrl) {
  console.log(
    `::notice::media backup skipped for ${target}: no service role key configured`,
  );
  process.exit(0);
}
const recipients = (process.env.AGE_RECIPIENTS ?? '')
  .split(/\s+/)
  .filter(Boolean);
assert.ok(
  recipients.length && recipients.every((r) => /^age1[a-z0-9]+$/.test(r)),
  'AGE_RECIPIENTS must contain age public keys',
);
const repo = process.env.BACKUP_REPO;
assert.ok(
  databaseUrl && repo && process.env.GH_TOKEN,
  'database URL, BACKUP_REPO and GH_TOKEN are required',
);
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  assert.equal(
    result.status,
    0,
    `${command} ${args[0]} failed: ${(result.stderr ?? '').replace(/postgres(ql)?:\/\/[^@\s]*@/g, 'postgres://***@').slice(-300)}`,
  );
  return result.stdout;
};
const gh = (args) =>
  run('gh', args, { env: { ...process.env, GH_REPO: repo } });
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

async function rpc(name, body = {}) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  return {
    status: response.status,
    body: await response.json().catch(() => null),
  };
}
// null when this database has no pilot yet (the function does not exist).
async function pilot() {
  const result = await rpc('system_student_pilot_context');
  if (result.status === 404) return null;
  assert.equal(
    result.status,
    200,
    `pilot context failed: HTTP ${result.status}`,
  );
  assert.match(result.body?.storageFingerprint ?? '', /^[0-9a-f]{64}$/);
  return result.body;
}

const before = await pilot();
const rows = JSON.parse(
  run(
    'psql',
    [
      databaseUrl,
      '-XqAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      "select coalesce(jsonb_agg(jsonb_build_object('name',name,'size',(metadata->>'size')::bigint,'etag',metadata->>'eTag') order by name),'[]') from storage.objects where bucket_id='media'",
    ],
    {
      env: { ...process.env, PGOPTIONS: '-c default_transaction_read_only=on' },
    },
  ).trim(),
);
const listing = sha256(JSON.stringify(rows)).slice(0, 16);
const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
const tag = `media-${target}-${day}`;
const releases = JSON.parse(
  gh(['api', '--paginate', '--slurp', `repos/${repo}/releases?per_page=100`]),
)
  .flat()
  .filter((release) => release.tag_name.startsWith(`media-${target}-`));
const existing = releases
  .flatMap((release) =>
    release.assets.map((asset) => ({ ...asset, tag: release.tag_name })),
  )
  .filter((asset) => asset.name.endsWith(`-${listing}.tar.age`))
  .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];

const work = mkdtempSync(path.join(tmpdir(), 'media-backup-'));
try {
  let archiveName, archiveTag, sha, verifyKey, plainSha;
  if (existing) {
    // Unchanged object set: the newest archive still covers it once it reads back intact.
    archiveName = existing.name;
    archiveTag = existing.tag;
    sha = existing.label;
    assert.match(sha ?? '', /^[0-9a-f]{64}$/, 'archive has no checksum label');
  } else {
    const files = path.join(work, 'files');
    mkdirSync(files);
    const manifest = {
      project: new URL(supabaseUrl).hostname.split('.')[0],
      capturedAt: new Date().toISOString(),
      objects: [],
    };
    for (const row of rows) {
      const response = await fetch(
        `${supabaseUrl}/storage/v1/object/authenticated/media/${row.name.split('/').map(encodeURIComponent).join('/')}`,
        {
          headers: {
            authorization: `Bearer ${serviceKey}`,
            apikey: serviceKey,
          },
          signal: AbortSignal.timeout(60000),
        },
      );
      assert.ok(
        response.ok,
        `download failed for one object: HTTP ${response.status}`,
      );
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(
        bytes.length,
        Number(row.size),
        'downloaded size differs from storage metadata',
      );
      writeFileSync(path.join(files, sha256(row.name)), bytes);
      manifest.objects.push({
        name: row.name,
        size: bytes.length,
        etag: row.etag,
        sha256: sha256(bytes),
      });
    }
    writeFileSync(path.join(files, 'manifest.json'), JSON.stringify(manifest));
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    const archive = path.join(work, `media-${target}-${stamp}-${listing}.tar`);
    run('tar', ['-cf', archive, '-C', files, '.']);
    const encrypted = `${archive}.age`;
    // Per-run identity as one more recipient: lets this run prove the stored archive decrypts (see below). Its
    // private key lives only in the temporary directory; long-term recipients' keys never reach the runner.
    verifyKey = path.join(work, 'verify.key');
    run('age-keygen', ['-o', verifyKey]);
    const verifyRecipient = run('age-keygen', ['-y', verifyKey]).trim();
    run('age', [
      ...recipients.flatMap((r) => ['-r', r]),
      '-r',
      verifyRecipient,
      '-o',
      encrypted,
      archive,
    ]);
    plainSha = sha256(readFileSync(archive));
    sha = sha256(readFileSync(encrypted));
    if (!releases.some((release) => release.tag_name === tag))
      gh([
        'release',
        'create',
        tag,
        '--title',
        `Encrypted ${target} media ${day}`,
        '--notes',
        'age-encrypted tars of the private media bucket with SHA-256 manifests. Asset labels are ciphertext SHA-256.',
        '--latest=false',
      ]);
    gh(['release', 'upload', tag, `${encrypted}#${sha}`]);
    archiveName = path.basename(encrypted);
    archiveTag = tag;
    console.log(
      `media archive created objects=${manifest.objects.length} bytes=${statSync(encrypted).size}`,
    );
  }
  // Read the archive back before it counts as a backup. A new archive that fails verification is deleted, so the
  // release gate (scripts/release-preflight.mjs --gate), which trusts every stored archive, never counts it.
  try {
    verifyStored();
  } catch (error) {
    if (verifyKey)
      gh(['release', 'delete-asset', archiveTag, archiveName, '--yes']);
    throw error;
  }
  function verifyStored() {
    const readback = path.join(work, 'readback');
    mkdirSync(readback);
    gh([
      'release',
      'download',
      archiveTag,
      '--pattern',
      archiveName,
      '--dir',
      readback,
    ]);
    const stored = readFileSync(path.join(readback, archiveName));
    assert.equal(sha256(stored), sha, 'readback checksum mismatch');
    if (verifyKey) {
      // A new archive: every long-term recipient holds a key stanza, and the stored bytes decrypt to the tar whose
      // objects match the manifest. A reused archive was verified this way when it was created.
      const header = stored
        .subarray(0, stored.indexOf('\n---'))
        .toString('latin1')
        .split('\n');
      assert.equal(
        header.filter((line) => line.startsWith('-> X25519 ')).length,
        recipients.length + 1,
        'recipient stanza count mismatch',
      );
      const restoredTar = path.join(work, 'restored.tar');
      run('age', [
        '-d',
        '-i',
        verifyKey,
        '-o',
        restoredTar,
        path.join(readback, archiveName),
      ]);
      rmSync(verifyKey);
      assert.equal(
        sha256(readFileSync(restoredTar)),
        plainSha,
        'decrypted archive differs',
      );
      const restored = path.join(work, 'restored');
      mkdirSync(restored);
      run('tar', ['-xf', restoredTar, '-C', restored]);
      const restoredManifest = JSON.parse(
        readFileSync(path.join(restored, 'manifest.json'), 'utf8'),
      );
      assert.equal(restoredManifest.objects.length, rows.length);
      for (const object of restoredManifest.objects)
        assert.equal(
          sha256(readFileSync(path.join(restored, sha256(object.name)))),
          object.sha256,
          'restored object differs from its manifest entry',
        );
      console.log(
        `media archive decrypted and verified objects=${restoredManifest.objects.length}`,
      );
    }
  }

  // Retention: media releases older than RETENTION_DAYS, except the one holding the archive in use.
  const retentionDays = Number(process.env.RETENTION_DAYS ?? 30);
  for (const release of releases) {
    const stamp = release.tag_name.slice(-8);
    const ageDays =
      (Date.now() -
        Date.parse(
          `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6)}T00:00:00Z`,
        )) /
      86400000;
    if (ageDays > retentionDays && release.tag_name !== archiveTag)
      gh(['release', 'delete', release.tag_name, '--yes', '--cleanup-tag']);
  }
  console.log(
    `media backup ok env=${target} release=${archiveTag} asset=${archiveName} reused=${Boolean(existing)} cipher_sha256=${sha}`,
  );

  if (!before) {
    console.log(`no pilot on ${target}; no recovery receipt`);
  } else {
    const after = await pilot();
    const receiptFile = process.env.BACKUP_RECEIPT;
    const database =
      receiptFile && existsSync(receiptFile)
        ? JSON.parse(readFileSync(receiptFile, 'utf8'))
        : null;
    if (after?.storageFingerprint !== before.storageFingerprint)
      console.log(
        '::notice::storage changed during the media backup; receipt deferred to the next run',
      );
    else if (!database)
      console.log(
        '::warning::no verified database backup from this run; no receipt',
      );
    else {
      const receipt = await rpc('system_student_pilot_recovery', {
        p_installation_id: before.installationId,
        p_verified_at: new Date().toISOString(),
        p_captured_at: database.capturedAt,
        p_manifest_sha256: before.storageFingerprint,
        p_database_sha256: database.sha256,
        p_media_sha256: sha,
      });
      // Storage can still change between the second fingerprint read and this call; the database then refuses the
      // receipt and the next run (15 minutes) records it. Any other refusal fails the run, which the monitor alerts on.
      if (receipt.body?.message === 'recovery_receipt_mismatch')
        console.log(
          '::notice::storage changed before the receipt; deferred to the next run',
        );
      else {
        assert.equal(
          receipt.status,
          204,
          `recovery receipt rejected: HTTP ${receipt.status} ${receipt.body?.message ?? ''}`,
        );
        console.log(`recovery receipt recorded env=${target}`);
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
