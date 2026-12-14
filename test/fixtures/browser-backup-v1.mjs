// Frozen v1 read path and wire format from the original NCbCWM release.
// Only the isolated test context's synthetic source account is read.
export async function exportSourceBackupV1(issuer) {
  const key = encodeURIComponent(JSON.stringify([issuer, 'source']));
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('dramago-browser-text-studio-v1:account:' + key, 1);
    request.onupgradeneeded = () => request.transaction.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  let works;
  try {
    works = await new Promise((resolve, reject) => {
      const transaction = database.transaction('works', 'readonly');
      const request = transaction.objectStore('works').getAll();
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
  works.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const payload = {works};
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(payload)));
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return JSON.stringify({
    format: 'dramago-browser-backup',
    version: 1,
    created_at: new Date().toISOString(),
    sha256,
    payload,
  }, null, 2);
}
