import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JsonFileStore } from '../../src/store/file_json/json_file_store.js';

test('json file store atomically persists a last-good snapshot', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-json-store-'));
  const filePath = path.join(stateDir, 'records.json');
  const store = new JsonFileStore<Array<{ id: string }>>(filePath, []);

  store.write([{ id: 'latest' }]);

  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), [{ id: 'latest' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${filePath}.last-good`, 'utf8')), [{ id: 'latest' }]);
  assert.deepEqual(
    fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

test('json file store recovers a corrupt primary file from its last-good snapshot', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbridge-json-store-'));
  const filePath = path.join(stateDir, 'records.json');
  const store = new JsonFileStore<Array<{ id: string }>>(filePath, []);
  store.write([{ id: 'latest' }]);
  fs.writeFileSync(filePath, '[{"id":"truncated', 'utf8');

  assert.deepEqual(store.read(), [{ id: 'latest' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), [{ id: 'latest' }]);
  assert.equal(
    fs.readdirSync(stateDir).filter((name) => name.includes('.corrupt-')).length,
    1,
  );
});
