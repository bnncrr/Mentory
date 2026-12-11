import {workspaceKey} from './workspace-context.js';

// A response can disappear after the server has accepted a turn. The captured
// board and its request ID must travel together on retry, even after a reload.
const pending = new Map();
let database;
function largeEnvelopes() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('mindalong-pending-messages', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('envelopes');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}
async function storedEnvelope(mode, action) {
  const db = await largeEnvelopes();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('envelopes', mode);
    const request = action(tx.objectStore('envelopes'));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
function readSlot(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}
export async function pendingDelivery(teacherId) {
  const key = workspaceKey('outgoing.' + teacherId);
  if (pending.has(key)) return pending.get(key);
  const slot = readSlot(key);
  if (!slot) return null;
  const body = slot.stored
    ? await storedEnvelope('readonly', store => store.get(slot.stored))
    : slot;
  if (!body?.requestId) throw new Error('未能读取上次提问，请重新编辑后发送。');
  pending.set(key,body);
  return body;
}
export async function rememberDelivery(body,contact=body.teacherId) {
  const key = workspaceKey('outgoing.' + contact);
  pending.set(key,body);
  try {
    sessionStorage.setItem(key,JSON.stringify(body));
  } catch {
    // Complex ink and interactive cards may exceed the small Web Storage quota.
    await storedEnvelope('readwrite', store => store.put(body,body.requestId));
    sessionStorage.setItem(key,JSON.stringify({stored:body.requestId}));
  }
}
export function forgetDelivery(teacherId) {
  const key = workspaceKey('outgoing.' + teacherId);
  const slot = readSlot(key);
  pending.delete(key);
  try {sessionStorage.removeItem(key);} catch {}
  if (slot?.stored) void storedEnvelope('readwrite', store => store.delete(slot.stored)).catch(() => {});
}
export function sameDeliveryDraft(envelope, draft) {
  if (!envelope) return false;
  const {submission, requestId, ...original} = envelope;
  return JSON.stringify(original) === JSON.stringify(draft);
}
