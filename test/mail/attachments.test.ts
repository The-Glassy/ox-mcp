import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  AttachmentStore,
  AttachmentTooLargeError,
  DEFAULT_ATTACHMENT_MAX_BYTES,
  attachmentsFromStructure,
  safeSegment,
  type AttachmentInfo,
} from '../../src/mail/attachments.js';

const posix = process.platform !== 'win32';

describe('attachmentsFromStructure', () => {
  it('lists named and non-text leaves, skips the body text', () => {
    const list = attachmentsFromStructure({
      type: 'multipart/mixed',
      childNodes: [
        {
          part: '1',
          type: 'multipart/alternative',
          childNodes: [
            { part: '1.1', type: 'text/plain', size: 10, encoding: '7bit' },
            { part: '1.2', type: 'text/html', size: 20, encoding: 'quoted-printable' },
          ],
        },
        {
          part: '2',
          type: 'application/pdf',
          size: 4000,
          encoding: 'base64',
          disposition: 'attachment',
          dispositionParameters: { filename: 'Faktúra 2026-11.pdf' },
        },
        { part: '3', type: 'image/png', size: 400, encoding: 'base64', disposition: 'inline', id: '<logo@x>' },
        { part: '4', type: 'text/csv', size: 30, parameters: { name: 'rows.csv' } },
        { part: '5', type: 'message/rfc822', size: 900, childNodes: [{ part: '5.1', type: 'text/plain' }] },
      ],
    });
    expect(list).toEqual([
      {
        partId: '2',
        filename: 'Faktúra 2026-11.pdf',
        mimeType: 'application/pdf',
        size: 3000,
        encodedSize: 4000,
        encoding: 'base64',
        disposition: 'attachment',
      },
      { partId: '3', filename: 'part-3', mimeType: 'image/png', size: 300, encodedSize: 400, encoding: 'base64', disposition: 'inline', contentId: '<logo@x>' },
      { partId: '4', filename: 'rows.csv', mimeType: 'text/csv', size: 30, encodedSize: 30 },
      { partId: '5', filename: 'part-5.eml', mimeType: 'message/rfc822', size: 900, encodedSize: 900 },
    ]);
  });

  it('treats a single non-text body as attachment part 1 and a plain text mail as none', () => {
    expect(attachmentsFromStructure({ type: 'application/pdf', size: 8, encoding: 'base64' })).toMatchObject([
      { partId: '1', filename: 'part-1.pdf', size: 6 },
    ]);
    expect(attachmentsFromStructure({ type: 'text/plain', size: 8 })).toEqual([]);
    expect(attachmentsFromStructure(undefined)).toEqual([]);
  });

  it('lists a text/plain part with attachment disposition', () => {
    expect(
      attachmentsFromStructure({
        type: 'multipart/mixed',
        childNodes: [
          { part: '1', type: 'text/plain' },
          { part: '2', type: 'text/plain', disposition: 'attachment', size: 5 },
        ],
      }),
    ).toMatchObject([{ partId: '2', filename: 'part-2' }]);
  });
});

describe('safeSegment', () => {
  it.each([
    ['invoice.pdf', 'invoice.pdf'],
    ['../../etc/passwd', 'etc_passwd'],
    ['..\\..\\windows\\system32', 'windows_system32'],
    ['/abs/path.txt', 'abs_path.txt'],
    ['..', 'fb'],
    ['.', 'fb'],
    ['', 'fb'],
    ['   ', 'fb'],
    ['.bashrc', 'bashrc'],
    ['a\u0000b\nc‮.pdf', 'abc.pdf'],
    ['what?<>:"|*.pdf', 'what_______.pdf'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['trailing. . ', 'trailing'],
  ])('%j -> %j', (raw, expected) => {
    expect(safeSegment(raw, 'fb')).toBe(expected);
  });

  it('keeps the extension when shortening to 180 bytes', () => {
    const name = safeSegment(`${'ž'.repeat(200)}.pdf`, 'fb');
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(180);
    expect(name.endsWith('.pdf')).toBe(true);
  });
});

describe('AttachmentStore', () => {
  let dir: string;
  const info: AttachmentInfo = { partId: '2', filename: 'invoice.pdf', mimeType: 'application/pdf', size: 5, encodedSize: 8 };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ox-att-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('validates settings', () => {
    expect(new AttachmentStore({}, '/cfg').dir).toBe('/cfg/attachments');
    expect(new AttachmentStore({}, '/cfg').maxBytes).toBe(DEFAULT_ATTACHMENT_MAX_BYTES);
    expect(new AttachmentStore({ OX_MCP_ATTACHMENT_MAX_BYTES: '10' }, '/cfg').maxBytes).toBe(10);
    expect(() => new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: 'relative' }, '/cfg')).toThrow(/absolute/);
    expect(() => new AttachmentStore({ OX_MCP_ATTACHMENT_MAX_BYTES: '0' }, '/cfg')).toThrow(/positive/);
    expect(() => new AttachmentStore({ OX_MCP_ATTACHMENT_MAX_BYTES: '1e6' }, '/cfg')).toThrow(/positive/);
  });

  it('saves under <dir>/<account>/<folder>/<uid>/<name> with private permissions', async () => {
    const store = new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: dir }, '/');
    const saved = await store.save({ account: 'office', folder: 'INBOX', uid: 42 }, info, Readable.from([Buffer.from('hello')]));
    expect(saved.path).toBe(join(dir, 'office', 'INBOX', '42', 'invoice.pdf'));
    expect(saved).toMatchObject({ filename: 'invoice.pdf', size: 5 });
    expect(saved.sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(saved.text).toBeUndefined();
    expect(await readFile(saved.path, 'utf8')).toBe('hello');
    expect(await readdir(join(dir, 'office', 'INBOX', '42'))).toEqual(['invoice.pdf']);
    if (posix) {
      expect((await stat(saved.path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, 'office', 'INBOX', '42'))).mode & 0o777).toBe(0o700);
    }
  });

  it('keeps hostile names, folders and accounts inside the directory', async () => {
    const store = new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: dir }, '/');
    const saved = await store.save(
      { account: '../x', folder: '../../INBOX/Sub', uid: 7 },
      { ...info, filename: '../../../../tmp/evil.sh' },
      Readable.from([Buffer.from('x')]),
    );
    expect(saved.path.startsWith(`${dir}/`)).toBe(true);
    expect(saved.path).toBe(join(dir, 'x', 'INBOX_Sub', '7', 'tmp_evil.sh'));
  });

  it('stops and removes a download over the cap', async () => {
    const store = new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: dir, OX_MCP_ATTACHMENT_MAX_BYTES: '4' }, '/');
    await expect(
      store.save({ account: 'a', folder: 'INBOX', uid: 1 }, info, Readable.from([Buffer.from('abc'), Buffer.from('de')])),
    ).rejects.toBeInstanceOf(AttachmentTooLargeError);
    expect(await readdir(join(dir, 'a', 'INBOX', '1'))).toEqual([]);
    expect(() => store.checkDeclaredSize({ ...info, size: 5 })).toThrow(/over the 4-byte limit/);
    expect(() => store.checkDeclaredSize({ ...info, size: 4 })).not.toThrow();
  });

  it.skipIf(!posix)('refuses a symlinked directory', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'ox-outside-'));
    try {
      await mkdir(join(dir, 'a'), { recursive: true });
      await symlink(outside, join(dir, 'a', 'INBOX'));
      const store = new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: dir }, '/');
      await expect(
        store.save({ account: 'a', folder: 'INBOX', uid: 1 }, info, Readable.from([Buffer.from('x')])),
      ).rejects.toThrow(/symlink/);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!posix)('replaces a planted symlink at the target name instead of writing through it', async () => {
    const outside = join(dir, 'outside.txt');
    await writeFile(outside, 'keep');
    const store = new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: join(dir, 'att') }, '/');
    await mkdir(join(dir, 'att', 'a', 'INBOX', '1'), { recursive: true });
    await symlink(outside, join(dir, 'att', 'a', 'INBOX', '1', 'invoice.pdf'));
    await store.save({ account: 'a', folder: 'INBOX', uid: 1 }, info, Readable.from([Buffer.from('new')]));
    expect(await readFile(outside, 'utf8')).toBe('keep');
    expect(await readFile(join(dir, 'att', 'a', 'INBOX', '1', 'invoice.pdf'), 'utf8')).toBe('new');
  });

  it('returns small text content only when asked', async () => {
    const store = new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: dir }, '/');
    const csv = { ...info, filename: 'rows.csv', mimeType: 'text/csv' };
    const withText = await store.save({ account: 'a', folder: 'INBOX', uid: 2 }, csv, Readable.from([Buffer.from('a,b\n')]), {
      includeText: true,
    });
    expect(withText.text).toBe('a,b\n');
    const pdf = await store.save({ account: 'a', folder: 'INBOX', uid: 2 }, info, Readable.from([Buffer.from('%PDF')]), {
      includeText: true,
    });
    expect(pdf.text).toBeUndefined();
  });

  it('rejects a bad UID', async () => {
    const store = new AttachmentStore({ OX_MCP_ATTACHMENT_DIR: dir }, '/');
    await expect(store.save({ account: 'a', folder: 'INBOX', uid: 0 }, info, Readable.from([]))).rejects.toThrow(/UID/);
  });
});
