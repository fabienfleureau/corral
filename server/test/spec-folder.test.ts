import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  SPEC_FOLDER_USES_KEY,
  SPEC_FOLDER_USES_LIMIT,
  folderKey,
  loadSpecFolderUses,
  rememberSpecFolderUse,
} from '../../web/src/spec-folder.ts';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

test('a folder key ignores outer space and trailing slashes', () => {
  assert.equal(folderKey(' /work/one/ '), '/work/one');
  assert.equal(folderKey('/'), '/');
  assert.equal(folderKey(''), '/');
});

test('remembers the last used folder first, without duplicates', () => {
  const storage = memoryStorage();
  rememberSpecFolderUse(storage, '/work/one', 10);
  rememberSpecFolderUse(storage, '/work/two', 20);
  const uses = rememberSpecFolderUse(storage, ' /work/one/ ', 30);
  assert.deepEqual(uses, [{ folder: '/work/one', used_ms: 30 }, { folder: '/work/two', used_ms: 20 }]);
  assert.deepEqual(loadSpecFolderUses(storage), uses);
});

test('keeps a bounded, newest-first list', () => {
  const storage = memoryStorage();
  for (let i = 0; i < SPEC_FOLDER_USES_LIMIT + 3; i += 1) rememberSpecFolderUse(storage, `/work/${i}`, i);
  const uses = loadSpecFolderUses(storage);
  assert.equal(uses.length, SPEC_FOLDER_USES_LIMIT);
  assert.equal(uses[0].folder, `/work/${SPEC_FOLDER_USES_LIMIT + 2}`);
});

test('an empty folder is never remembered', () => {
  const storage = memoryStorage();
  rememberSpecFolderUse(storage, '/work/one', 10);
  assert.deepEqual(rememberSpecFolderUse(storage, '   ', 20), [{ folder: '/work/one', used_ms: 10 }]);
});

test('unreadable or malformed storage reads as empty', () => {
  assert.deepEqual(loadSpecFolderUses(null), []);
  assert.deepEqual(loadSpecFolderUses(memoryStorage({ [SPEC_FOLDER_USES_KEY]: 'not json' })), []);
  assert.deepEqual(loadSpecFolderUses(memoryStorage({ [SPEC_FOLDER_USES_KEY]: '{"folder":"/a"}' })), []);
  assert.deepEqual(
    loadSpecFolderUses(memoryStorage({ [SPEC_FOLDER_USES_KEY]: JSON.stringify([{ folder: '/a', used_ms: 5 }, { folder: 3 }, null]) })),
    [{ folder: '/a', used_ms: 5 }],
  );
});

test('a full or unavailable storage still returns the updated list', () => {
  const full = {
    getItem: () => JSON.stringify([{ folder: '/work/one', used_ms: 10 }]),
    setItem: () => { throw new Error('quota'); },
    removeItem: () => undefined,
  };
  assert.deepEqual(rememberSpecFolderUse(full, '/work/two', 20).map((use) => use.folder), ['/work/two', '/work/one']);
  assert.deepEqual(rememberSpecFolderUse(undefined, '/work/two', 20).map((use) => use.folder), ['/work/two']);
});
