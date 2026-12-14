import test from 'node:test';
import assert from 'node:assert/strict';

test('browser quota errors are explicit and fail closed',async()=>{
  globalThis.indexedDB||={};
  const {normalizeStorageError}=await import('../browser-local/store.mjs');
  const error=normalizeStorageError(new DOMException('quota','QuotaExceededError'));
  assert.equal(error.code,'STORAGE_QUOTA_EXCEEDED');
  assert.match(error.message,/写入已回滚/u);
});
