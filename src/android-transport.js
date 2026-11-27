// SPDX-License-Identifier: GPL-3.0-only
const API = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const VERSION = '20090008';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function installationId(device) {
  return typeof device?.installationId === 'string' && /^[a-f0-9]{32}$/.test(device.installationId) ? device.installationId : '';
}

export function androidSession(value, device, now = Date.now()) {
  const rawUid = value?.uid;
  const uid = typeof rawUid === 'number' && Number.isSafeInteger(rawUid) ? String(rawUid) : rawUid;
  if (typeof uid !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(uid) || uid === '0' ||
      typeof value.sid !== 'string' || !/^[A-Za-z0-9_.~+\/=\-]{1,128}$/.test(value.sid)) return null;
  return { uid, sid: value.sid, installationId: installationId(device), issuedAt: now };
}

export function storedAndroidSession(value, device, now = Date.now()) {
  if (typeof value !== 'string' || !value || value.length > 512 || !installationId(device)) return null;
  let stored;
  try { stored = JSON.parse(value); } catch (_) { return null; }
  if (!stored || stored.installationId !== installationId(device) || !Number.isSafeInteger(stored.issuedAt) ||
      stored.issuedAt > now || now - stored.issuedAt >= SESSION_TTL_MS) return null;
  return androidSession(stored, device, stored.issuedAt);
}

export function encodeAndroidRequest(module, method, param, device, session, credential, overrides) {
  const installation = installationId(device);
  const os = typeof device?.osVersion === 'string' && /^\d{1,3}(?:\.\d{1,3}){0,3}$/.test(device.osVersion) ? device.osVersion : '';
  const model = typeof device?.model === 'string' && /^[^\u0000-\u001f\u007f]{1,80}$/.test(device.model) ? device.model : '';
  const comm = { ct: '11', cv: VERSION, v: VERSION, chid: '10003505', tmeAppID: 'qqmusic' };
  if (installation) Object.assign(comm, { OpenUDID: installation, udid: installation });
  if (os) comm.os_ver = os;
  if (model) comm.phonetype = model;
  if (session) Object.assign(comm, { uid: session.uid, sid: session.sid });
  if (credential) Object.assign(comm, { qq: credential.musicId, authst: credential.musicKey, tmeLoginType: String(credential.loginType) });
  if (overrides) for (const [key, value] of Object.entries(overrides)) comm[key] = String(value);
  let body = JSON.stringify({ comm, req_0: { module, method, param } });
  if (module === 'music.login.LoginServer' && method === 'Login' && typeof param.musicid === 'string' && /^[1-9]\d{0,18}$/.test(param.musicid)) {
    // This identity is an integer on the wire and can exceed JavaScript's precision.
    body = body.replace('"musicid":"' + param.musicid + '"', '"musicid":' + param.musicid);
  }
  return {
    url: API,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'QQMusic ' + VERSION + (os ? '(android ' + os + ')' : '') },
    body
  };
}
