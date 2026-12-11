import test from 'node:test';
import assert from 'node:assert/strict';
import { traeStorageCodecFromSource } from '../packages/backend-adapters/trae-storage-codec.mjs';
const source = (init: string, binder: string, enc: string, dec: string) => `unrelated();async function digest(t){return t}var ${enc},${dec},${init}=${binder}({"out-build/vs/base/common/byteCrypto.js"(){"use strict";${enc}=async t=>{const e=new TextEncoder().encode(t);return btoa(String.fromCharCode(...e))},${dec}=async t=>{const e=atob(t);return new TextDecoder().decode(Uint8Array.from(e,c=>c.charCodeAt(0)))}}}),next=42;`;
test('TRAE byteCrypto loader tolerates minifier renaming without executing the rest of the app', async () => {
  for (const names of [['vU','b','Rm','Mb'],['nB','E','Om','t2']]) {
    const c=traeStorageCodecFromSource(source(...names as [string,string,string,string]));
    assert.equal(await c.decode(await c.encode('public-test')), 'public-test');
  }
});
test('TRAE byteCrypto loader fails closed on unknown structure or external dependencies', () => {
  assert.throws(()=>traeStorageCodecFromSource('unrelated app'));
  assert.throws(()=>traeStorageCodecFromSource(source('nB','E','Om','t2').replace('return btoa','fetch("https://example.invalid");return btoa')));
});
