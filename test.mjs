import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { randomBytes, createDecipheriv, createHash } from 'node:crypto';
import { PUBLIC_AG1 } from './src/protocol-constants.js';
import { signBody, encryptBody, decodeHostResponse, encodeRequest, utf8Bytes, utf8Text, base64, unbase64 } from './src/transport.js';
import { encodeAndroidRequest } from './src/android-transport.js';
import { rankModule, rankTrackRows } from './src/rank.js';
import { listeningReportPlan, listeningReport, artistProfile } from './src/catalog-features.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const fixtures = Object.fromEntries(['search', 'detail', 'lyrics'].map(name => [name,
  JSON.parse(fs.readFileSync(path.join(root, `fixtures/captured-${name}.json`), 'utf8'))]));
const trackId = fixtures.detail.detail.data.track_info.mid;
const session = { cookie: 'uin=o123456; qqmusic_key=fixture%40key', uin: '' };

function requestPayload(request) {
  if (new URL(request.url).pathname === '/cgi-bin/musicu.fcg') return JSON.parse(request.body);
  assert.equal(new URL(request.url).pathname, '/cgi-bin/musics.fcg');
  assert.equal(new URL(request.url).searchParams.get('encoding'), 'ag-1');
  assert.equal(request.responseEncoding, 'base64');
  assert.equal(request.headers['Content-Type'], 'text/plain');
  const bytes = Buffer.from(request.body, 'base64');
  const decipher = createDecipheriv('aes-128-gcm', PUBLIC_AG1.aesKey, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  const clear = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
  assert.ok(new URL(request.url).searchParams.get('sign') === signBody(clear), 'QQ wire signature must match its body');
  return JSON.parse(clear);
}
function hostResponse(request, fixture) {
  const body = JSON.stringify(fixture);
  if (request.responseEncoding !== 'base64') return { status: 200, body };
  const bytes = Buffer.from(body, 'utf8');
  for (let index = 0; index < bytes.length; index++) bytes[index] ^= PUBLIC_AG1.responseMask[index % PUBLIC_AG1.responseMask.length];
  return { status: 200, body: '', bodyBase64: bytes.toString('base64') };
}
function pluginContext(apiVersion, config, storage, device) {
  return { apiVersion, config, storage, device, secureRandomBase64: randomBytes(256).toString('base64') };
}

function create(config = {}, playback = null, apiVersion = 1, respond = null, initialStorage = {}, device) {
  const isolated = vm.createContext({});
  vm.runInContext(source, isolated, { timeout: 1000 });
  const requests = [];
  let storage = structuredClone(initialStorage);
  return {
    requests,
    storageSnapshot() { return structuredClone(storage); },
    advanceClock(milliseconds) {
      isolated.clockStep = milliseconds;
      vm.runInContext('Date.now = ((now, offset) => () => now() + offset)(Date.now, clockStep)', isolated, { timeout: 1000 });
      delete isolated.clockStep;
    },
    call(operation, params) {
      isolated.operation = operation;
      isolated.params = params;
      isolated.context = pluginContext(apiVersion, config, storage, device);
      let result = JSON.parse(vm.runInContext('JSON.stringify(sourcePlugin[operation](params, context))', isolated, { timeout: 1000 }));
      for (let hop = 0; result && result.request; hop++) {
        assert.ok(hop < 4);
        requests.push(result.request);
        assert.ok(/^https:\/\/(?:u|c|stat6)\.y\.qq\.com\//.test(result.request.url));
        const stage = result.state.stage;
        const fixture = respond ? respond(result.request, result.state) : stage === 'search' ? fixtures.search : stage === 'lyrics' ? fixtures.lyrics : stage === 'playback' ? playback : fixtures.detail;
        assert.ok(fixture, `Unexpected stage: ${stage}`);
        isolated.response = hostResponse(result.request, fixture);
        isolated.context = pluginContext(apiVersion, config, storage, device);
        isolated.state = result.state;
        result = JSON.parse(vm.runInContext('JSON.stringify(sourcePlugin.onResponse(operation, response, state, context))', isolated, { timeout: 1000 }));
      }
      if (result.storage) storage = result.storage;
      return Object.hasOwn(result, 'result') ? result.result : result;
    }
  };
}

const anonymous = create();
const search = anonymous.call('catalog.search', { query: '晴天', offset: 0, limit: 2 });
assert.equal(search.items.length, 2);
assert.equal(search.items[0].trackId, trackId);
assert.equal(search.items[0].artists[0], '周杰伦');
assert.equal(search.items[0].durationMs, 269000);
assert.notEqual(search.items[0].title, search.items[1].title);
assert.equal(anonymous.call('catalog.track', { trackId }).trackId, trackId);
const artistWithPhoto = { name: 'Selena Gomez', mid: '0046fVNz3ruk2r' };
const albumWithPhoto = { title: 'Nine Track Mind', mid: '004Ws4fG3pT6eA', pmid: '004Ws4fG3pT6eA_4' };
for (const [album, singer, expectedPhoto] of [
  [albumWithPhoto, [artistWithPhoto], 'T002R300x300M000004Ws4fG3pT6eA_4.jpg'],
  [{ ...albumWithPhoto, pmid: '../invalid' }, [artistWithPhoto], 'T002R300x300M000004Ws4fG3pT6eA.jpg'],
  [{ id: 0, mid: '', pmid: '' }, [null, { name: 'Artist with no picture', mid: 'invalid_mid' }, artistWithPhoto], 'T001R300x300M0000046fVNz3ruk2r.jpg'],
  [{}, [{ name: 'Artist with no picture' }], ''],
]) {
  const song = { ...fixtures.detail.detail.data.track_info, album, singer };
  const fixture = { code: 0, detail: { code: 0, data: { track_info: song } } };
  const projected = create({}, null, 2, () => fixture).call('catalog.track', { trackId });
  assert.equal(projected.artworkUrl, expectedPhoto ? 'https://y.gtimg.cn/music/photo_new/' + expectedPhoto : '');
  assert.deepEqual(projected.album, album.mid ? { title: album.title, albumId: album.mid } : { title: '' });
}
const lyric = anonymous.call('lyrics.get', { trackId });
assert.match(lyric.text, /\[ti:晴天\]/);
assert.match(lyric.text, /\[ar:周杰伦\]/);
assert.deepEqual(anonymous.call('playback.resolve', { trackId, quality: 'hires' }), { error: 'AUTH_REQUIRED' });
assert.ok(anonymous.requests.every(request => !request.headers.Cookie));

function playback(data, config = session, detail = fixtures.detail) {
  return create(config, null, 1, (_request, state) => {
    if (state.key === 'track') return { code: 0, track: { code: 0, data: { tracks: [{ ...detail.detail.data.track_info, type: 1 }] } } };
    return state.stage === 'playback' ? { code: 0, playback: { code: 0, data } } : detail;
  });
}
const mediaMid = fixtures.detail.detail.data.track_info.file.media_mid;
const file = `M500${mediaMid}.mp3`;
const permitted = playback({ expiration: 3600, midurlinfo: [{ songmid: trackId, filename: file, purl: file + '?fixture=1' }] });
const audio = permitted.call('playback.resolve', { trackId, quality: 'standard' });
assert.equal(audio.quality, 'standard');
assert.equal(audio.mimeType, 'audio/mpeg');
assert.equal(audio.cachePolicy, 'NO_STORE');
assert.equal(audio.uri, `https://ws6.stream.qqmusic.qq.com/${file}?fixture=1`);
assert.ok(!Object.keys(audio.headers).some(header => /cookie|authorization/i.test(header)));
assert.ok(permitted.requests.every(request => request.headers.Cookie === session.cookie));
const payload = requestPayload(permitted.requests.at(-1));
assert.equal(payload.playback.module, 'music.vkey.GetEVkey');
assert.equal(payload.playback.method, 'GetUrl');
assert.equal(payload.playback.param.uin, '123456');
assert.equal(payload.comm.uin, 123456);
assert.equal(payload.comm.g_tk, payload.comm.g_tk_new_20200303);
assert.equal(payload.comm.g_tk, 510355573);
assert.ok(!Object.hasOwn(payload.comm, 'authst'));
assert.ok(!Object.hasOwn(payload.playback.param, 'filename'));

const qualityDetail = structuredClone(fixtures.detail);
Object.assign(qualityDetail.detail.data.track_info.file, { size_320mp3: 10792943, size_flac: 55397039, size_hires: 76275365 });
for (const [quality, filename, mimeType, size] of [
  ['exhigh', `M800${mediaMid}.mp3`, 'audio/mpeg', 10792943],
  ['lossless', `F000${mediaMid}.flac`, 'audio/flac', 55397039],
  ['hires', `RS01${mediaMid}.flac`, 'audio/flac', 76275365],
]) {
  const selected = playback({ midurlinfo: [{ songmid: trackId, filename, purl: filename }] }, session, qualityDetail);
  const resource = selected.call('playback.resolve', { trackId, quality });
  assert.equal(resource.quality, quality);
  assert.equal(resource.mimeType, mimeType);
  assert.equal(resource.contentLength, size);
  const request = requestPayload(selected.requests.at(-1)).playback;
  assert.equal(request.module, 'music.vkey.GetVkey');
  assert.equal(request.method, 'UrlGetVkey');
  assert.deepEqual(request.param.filename, [filename]);
  assert.deepEqual(request.param.songmid, [trackId]);
  assert.deepEqual(request.param.songtype, [0]);
  const metadata = requestPayload(selected.requests[0]);
  assert.equal(metadata.comm.ct, 11);
  assert.equal(metadata.track.method, 'CgiGetTrackInfo');
  assert.ok(!selected.requests[0].headers.Cookie);
  assert.equal(selected.requests[1].headers.Cookie, session.cookie);
}
assert.deepEqual(playback({}, session, qualityDetail).call('playback.qualities', { trackId }), ['standard', 'exhigh', 'lossless', 'hires']);
assert.deepEqual(playback({}).call('playback.qualities', { trackId }), ['standard']);
assert.deepEqual(anonymous.call('playback.qualities', { trackId }), { error: 'AUTH_REQUIRED' });
const missingHires = playback({});
assert.deepEqual(missingHires.call('playback.resolve', { trackId, quality: 'hires' }), { error: 'UNAVAILABLE' });
assert.equal(missingHires.requests.length, 1);
const missingDolby = playback({});
assert.deepEqual(missingDolby.call('playback.resolve', { trackId, quality: 'dolby' }), { error: 'UNAVAILABLE' });
assert.equal(missingDolby.requests.length, 1);
const immersiveDetail = structuredClone(qualityDetail);
Object.assign(immersiveDetail.detail.data.track_info.file, { size_new: [150000000], size_dolby: 88000000 });
for (const [quality, filename, size] of [['jymaster', 'AI00' + mediaMid + '.flac', 150000000], ['dolby', 'D004' + mediaMid + '.mp4', 88000000]]) {
  const selected = playback({ midurlinfo: [{ songmid: trackId, filename, purl: filename }] }, session, immersiveDetail);
  assert.ok(selected.call('playback.qualities', { trackId }).includes(quality));
  assert.equal(selected.call('playback.resolve', { trackId, quality }).contentLength, size);
}
const lower = playback({ midurlinfo: [{ songmid: trackId, filename: file, purl: file }] }, session, qualityDetail);
assert.deepEqual(lower.call('playback.resolve', { trackId, quality: 'hires' }), { error: 'UNAVAILABLE' });
const hiresFile = `RS01${mediaMid}.flac`;
const fallbackMetadata = create(session, null, 1, (_request, state) => {
  if (state.key === 'track') return { code: 0, track: { code: 0, data: { tracks: [{ mid: 'anotherTrack' }] } } };
  if (state.key === 'playback') return { code: 0, playback: { code: 0, data: { midurlinfo: [{ songmid: trackId, filename: hiresFile, purl: hiresFile }] } } };
  return fixtures.detail;
});
assert.equal(fallbackMetadata.call('playback.resolve', { trackId, quality: 'hires' }).quality, 'hires');
assert.equal(fallbackMetadata.requests.length, 3);
for (const row of [{ is_trial: 1 }, { isTry: true }, { ekey: 'synthetic' }, { result: 104003 }, { purl: '' }]) {
  const rejected = playback({ midurlinfo: [{ songmid: trackId, filename: hiresFile, purl: hiresFile, ...row }] }, session, qualityDetail);
  assert.deepEqual(rejected.call('playback.resolve', { trackId, quality: 'hires' }), { error: 'UNAVAILABLE' });
}

for (const host of ['ws6.stream.qqmusic.qq.com', 'sjy6.stream.qqmusic.qq.com', 'regional-01.stream.qqmusic.qq.com', 'edge.region.stream.qqmusic.qq.com']) {
  for (const hostData of [{ sip: ['http://' + host + '/'] }, { thirdip: ['https://' + host + '/'] }]) {
    const selected = playback({ ...hostData, midurlinfo: [{ songmid: trackId, filename: file, purl: file + '?fixture=1' }] }).call('playback.resolve', { trackId });
    assert.equal(selected.uri, 'https://' + host + '/' + file + '?fixture=1');
    assert.equal(selected.cachePolicy, 'NO_STORE');
    assert.ok(!Object.keys(selected.headers).some(key => /cookie|authorization/i.test(key)));
  }
  const absolute = playback({ sip: ['https://not-declared.example/'], midurlinfo: [{ songmid: trackId, filename: file,
    purl: 'http://' + host + '/' + file + '?fixture=1' }] }).call('playback.resolve', { trackId });
  assert.equal(absolute.uri, 'https://' + host + '/' + file + '?fixture=1');
  for (const base of ['https://' + host + '.evil.example/', 'https://' + host + '@evil.example/',
    'https://evil@' + host + '/', 'https://' + host + ':443/', '//' + host + '/']) {
    const badBase = playback({ sip: [base], midurlinfo: [{ songmid: trackId, filename: file, purl: file }] });
    assert.deepEqual(badBase.call('playback.resolve', { trackId }), { error: 'UNSUPPORTED' });
    const badAbsolute = playback({ sip: ['https://' + host + '/'], midurlinfo: [{ songmid: trackId, filename: file, purl: base + file }] });
    assert.deepEqual(badAbsolute.call('playback.resolve', { trackId }), { error: base.startsWith('//') ? 'INVALID_RESPONSE' : 'UNSUPPORTED' });
  }
}
for (const host of ['stream.qqmusic.qq.com', 'evilstream.qqmusic.qq.com', 'ws6.stream.qqmusic.qq.com.evil.example',
  'stream.qqmusic.qq.com.evil.example', 'ws6..stream.qqmusic.qq.com', '-region.stream.qqmusic.qq.com',
  'region-.stream.qqmusic.qq.com', 'x'.repeat(64) + '.stream.qqmusic.qq.com']) {
  const rejectedBase = playback({ sip: ['https://' + host + '/'], midurlinfo: [{ songmid: trackId, filename: file, purl: file }] });
  assert.deepEqual(rejectedBase.call('playback.resolve', { trackId }), { error: 'UNSUPPORTED' });
  const rejectedAbsolute = playback({ sip: ['https://ws6.stream.qqmusic.qq.com/'],
    midurlinfo: [{ songmid: trackId, filename: file, purl: 'https://' + host + '/' + file }] });
  assert.deepEqual(rejectedAbsolute.call('playback.resolve', { trackId }), { error: 'UNSUPPORTED' });
}
const expired = create(session, { code: 0, playback: { code: 1000 } });
assert.deepEqual(expired.call('playback.resolve', { trackId }), { error: 'AUTH_EXPIRED' });
const trial = playback({ midurlinfo: [{ songmid: trackId, filename: 'RS02trial.mp3', purl: 'RS02trial.mp3' }] });
assert.deepEqual(trial.call('playback.resolve', { trackId }), { error: 'UNAVAILABLE' });
const oggTrial = playback({ midurlinfo: [{ songmid: trackId, filename: 'O802trial.ogg', purl: 'O802trial.ogg' }] });
assert.deepEqual(oggTrial.call('playback.resolve', { trackId }), { error: 'UNAVAILABLE' });
const disguisedTrial = playback({ midurlinfo: [{ songmid: trackId, filename: file, purl: '%52%5302trial.mp3' }] });
assert.deepEqual(disguisedTrial.call('playback.resolve', { trackId }), { error: 'UNAVAILABLE' });
const mismatchedFile = playback({ midurlinfo: [{ songmid: trackId, filename: file, purl: 'M800another-file.mp3' }] });
assert.deepEqual(mismatchedFile.call('playback.resolve', { trackId }), { error: 'INVALID_RESPONSE' });
const deniedItem = playback({ midurlinfo: [{ songmid: trackId, filename: file, purl: file, result: 1 }] });
assert.deepEqual(deniedItem.call('playback.resolve', { trackId }), { error: 'UNAVAILABLE' });
const deniedSession = playback({ retcode: 104009, midurlinfo: [{ songmid: trackId, filename: file, purl: file }] });
assert.deepEqual(deniedSession.call('playback.resolve', { trackId }), { error: 'AUTH_EXPIRED' });
const undeclared = playback({ sip: ['https://not-declared.example/'], midurlinfo: [{ songmid: trackId, filename: file, purl: file }] });
assert.deepEqual(undeclared.call('playback.resolve', { trackId }), { error: 'UNSUPPORTED' });
const unknownQuality = playback({ midurlinfo: [{ songmid: trackId, filename: 'unknown.bin', purl: 'unknown.bin' }] });
assert.deepEqual(unknownQuality.call('playback.resolve', { trackId }), { error: 'INVALID_RESPONSE' });
const longUin = playback({ midurlinfo: [] }, { cookie: 'qqmusic_key=fixture%40key', uin: '123456789012345678' });
longUin.call('playback.resolve', { trackId });
assert.equal(requestPayload(longUin.requests.at(-1)).comm.uin, '123456789012345678');
const cookieIdentity = playback({ midurlinfo: [] }, { cookie: 'uin=o%30%30%30%31%32%33%34%35%36; qqmusic_key=fixture%2540key', uin: '999999' });
cookieIdentity.call('playback.resolve', { trackId });
const cookiePayload = requestPayload(cookieIdentity.requests.at(-1));
assert.equal(cookiePayload.comm.uin, 123456);
assert.equal(cookiePayload.comm.g_tk, 510355573);
const wechat = playback({ midurlinfo: [] }, { cookie: 'uin=o123456; wxopenid=fixture-openid; wxuin=123456789012345678; qm_keyst=fixture-wechat-key' });
wechat.call('playback.resolve', { trackId });
const wechatPayload = requestPayload(wechat.requests.at(-1));
assert.equal(wechatPayload.comm.uin, '123456789012345678');
assert.equal(wechatPayload.playback.param.uin, '123456789012345678');
assert.equal(wechatPayload.comm.g_tk, 5381);
for (const [cookie, expectedUin, expectedCSRF] of [
  ['uin=o123456; qqmusic_key=fixture%40key; qm_keyst=first-qm; uin=o654321; qqmusic_key=last-key; qm_keyst=last-qm', 123456, 510355573],
  ['uin=o123456; wxopenid=first-openid; wxuin=123456789012345678; qqmusic_key=fixture%40key; qm_keyst=first-qm; uin=o654321; wxopenid=; wxuin=987654321098765432; qqmusic_key=last-key; qm_keyst=', '123456789012345678', 510355573],
  ['uin=o123456; qm_keyst=first-qm; qm_keyst=', 123456, 5381],
  ['uin=o123456; qqmusic_key=; qqmusic_key=last-key; qm_keyst=first-qm', 123456, 5381],
]) {
  const duplicate = playback({ midurlinfo: [] }, { cookie });
  duplicate.call('playback.resolve', { trackId });
  assert.equal(duplicate.requests.length, 2);
  const outgoing = duplicate.requests.at(-1);
  const payload = requestPayload(outgoing);
  assert.equal(payload.comm.uin, expectedUin);
  assert.equal(payload.playback.param.uin, String(expectedUin));
  assert.equal(payload.comm.g_tk, expectedCSRF);
  assert.equal(payload.comm.g_tk_new_20200303, expectedCSRF);
  assert.ok(duplicate.requests.every(request => request.headers.Cookie === cookie));
}
const emptyFirstKey = playback({ midurlinfo: [] }, { cookie: 'uin=o123456; qm_keyst=; qm_keyst=last-qm' });
assert.deepEqual(emptyFirstKey.call('playback.resolve', { trackId }), { error: 'AUTH_EXPIRED' });
assert.equal(emptyFirstKey.requests.length, 0);
const aacFile = `C400${fixtures.detail.detail.data.track_info.file.media_mid}.m4a`;
const aac = playback({ midurlinfo: [{ songmid: trackId, filename: aacFile, purl: aacFile }] }).call('playback.resolve', { trackId });
assert.equal(aac.mimeType, 'audio/mp4');
assert.equal(aac.quality, 'standard');
assert.ok(!Object.hasOwn(aac, 'contentLength'));
const injected = create({ cookie: session.cookie + '\r\nX-Injected: yes' });
assert.deepEqual(injected.call('playback.resolve', { trackId }), { error: 'INVALID_RESPONSE' });
assert.equal(injected.requests.length, 0);
assert.deepEqual(manifest.permissions.network, ['*.qq.com', '*.gtimg.com', '*.gtimg.cn', '*.cdn-go.cn', '*.qpic.cn', '*.idqqimg.cn', '*.stream.qqmusic.qq.com']);
assert.ok(manifest.config.every(field => !field.required));

const nativePlaybackSession = { musicId: '123456789012345678', musicKey: 'fixture-native-playback-key', loginType: 6 };
const nativePlaybackStorage = { manualCookieTag: createHash('sha1').update('').digest('hex'), appSession: JSON.stringify(nativePlaybackSession) };
const nativePlaybackDevice = { installationId: '0'.repeat(32), osVersion: '16', model: 'Fixture Model' };
const nativeRow = { songmid: trackId, filename: file, purl: file + '?fixture=1', result: 0 };
const exactMusicIdRequest = encodeAndroidRequest('music.login.LoginServer', 'Login', { musicid: nativePlaybackSession.musicId }, nativePlaybackDevice);
assert.ok(exactMusicIdRequest.body.includes('"musicid":123456789012345678}'));
function nativePlayback(vkey = { midurlinfo: [nativeRow] }, dispatch = { sip: ['https://native.stream.qqmusic.qq.com/'] },
  song = qualityDetail.detail.data.track_info) {
  return create({}, null, 2, (request, state) => {
    const { req_0, comm } = requestPayload(request);
    assert.equal(request.url, 'https://u.y.qq.com/cgi-bin/musicu.fcg');
    assert.ok(!request.headers.Cookie && !request.responseEncoding);
    assert.equal(comm.OpenUDID, nativePlaybackDevice.installationId);
    assert.equal(comm.phonetype, nativePlaybackDevice.model);
    if (state.androidPending || req_0.method === 'GetCdnDispatch') assert.ok(!comm.authst && !comm.qq);
    else {
      assert.equal(comm.authst, nativePlaybackSession.musicKey);
      assert.equal(comm.qq, nativePlaybackSession.musicId);
      assert.equal(comm.tmeLoginType, '6');
      assert.equal(comm.uid, '1234567890');
      assert.equal(comm.sid, 'fixtureSid');
    }
    let data;
    switch (req_0.method) {
      case 'GetSession': data = { session: { uid: 1234567890, sid: 'fixtureSid' } }; break;
      case 'CgiGetTrackInfo': data = { tracks: [{ ...song, type: 1 }] }; break;
      case 'UrlGetVkey': data = vkey; break;
      case 'GetCdnDispatch': data = dispatch; break;
    }
    return { code: 0, req_0: { code: 0, data } };
  }, nativePlaybackStorage, nativePlaybackDevice);
}
const appPlayback = nativePlayback();
const appStandard = appPlayback.call('playback.resolve', { trackId, quality: 'standard' });
assert.equal(appStandard.quality, 'standard');
assert.equal(appStandard.uri, 'https://native.stream.qqmusic.qq.com/' + nativeRow.purl);
assert.equal(appStandard.cachePolicy, 'NO_STORE');
assert.ok(!JSON.stringify(appStandard).includes(nativePlaybackSession.musicKey));
assert.deepEqual(appPlayback.requests.map(request => requestPayload(request).req_0.method), ['GetSession', 'CgiGetTrackInfo', 'UrlGetVkey', 'GetCdnDispatch']);
const nativeVkey = requestPayload(appPlayback.requests[2]).req_0;
assert.equal(nativeVkey.module, 'music.vkey.GetVkey');
assert.equal(nativeVkey.param.uin, nativePlaybackSession.musicId);
assert.equal(nativeVkey.param.ctx, 0);
assert.deepEqual(nativeVkey.param.filename, [file]);
assert.deepEqual(nativeVkey.param.songtype, [1]);
assert.deepEqual(appPlayback.call('playback.qualities', { trackId }), ['standard', 'exhigh', 'lossless', 'hires']);
assert.equal(requestPayload(appPlayback.requests[4]).req_0.method, 'CgiGetTrackInfo');
appPlayback.advanceClock(24 * 60 * 60 * 1000 + 1);
assert.deepEqual(appPlayback.call('playback.qualities', { trackId }), ['standard', 'exhigh', 'lossless', 'hires']);
assert.equal(requestPayload(appPlayback.requests[5]).req_0.method, 'GetSession');
for (const row of [{ result: 104003, purl: '' }, { ekey: 'unexpectedEncryptedMarker' }]) {
  const rejected = nativePlayback({ midurlinfo: [{ ...nativeRow, ...row }] });
  assert.deepEqual(rejected.call('playback.resolve', { trackId }), { error: 'UNAVAILABLE' });
  assert.equal(rejected.requests.length, 3);
}
const foreignAppAudio = nativePlayback({ midurlinfo: [{ ...nativeRow, purl: 'https://foreign.example/' + file }] });
assert.deepEqual(foreignAppAudio.call('playback.resolve', { trackId }), { error: 'UNSUPPORTED' });
assert.equal(foreignAppAudio.requests.length, 3);
for (const [quality, sizeIndex, variantIndex, prefix, extension] of [
  ['jymaster', 0, 3, 'AI00', '.flac'], ['jyeffect', 1, 4, 'Q000', '.flac'],
  ['sky', 2, 4, 'Q001', '.flac'], ['sky', 6, 24, 'Q003', '.ogg'],
]) {
  const song = structuredClone(qualityDetail.detail.data.track_info);
  song.file.size_new = Array(7).fill(0);
  song.file.size_new[sizeIndex] = 12000001;
  song.vs = Array(25).fill('');
  song.vs[0] = '0000preview000';
  song.vs[variantIndex] = '0000variant000';
  const filename = prefix + song.vs[variantIndex] + extension;
  const selected = nativePlayback({ midurlinfo: [{ ...nativeRow, filename, purl: filename }] }, undefined, song);
  const resource = selected.call('playback.resolve', { trackId, quality });
  assert.equal(resource.quality, quality);
  assert.equal(resource.contentLength, song.file.size_new[sizeIndex]);
  assert.deepEqual(requestPayload(selected.requests[2]).req_0.param.filename, [filename]);
  const mismatch = nativePlayback({ midurlinfo: [{ ...nativeRow, filename, purl: prefix + mediaMid + extension }] }, undefined, song);
  assert.equal(mismatch.call('playback.resolve', { trackId, quality }).error, 'INVALID_RESPONSE');
}
const aacSong = structuredClone(qualityDetail.detail.data.track_info);
aacSong.file.size_128mp3 = 0;
aacSong.file.size_96aac = 123456;
for (const [filename, sizeKey] of [[aacFile, 'size_96aac'], [aacFile.replace('C400', 'C200'), 'size_48aac']]) {
  const aacOnly = nativePlayback({ midurlinfo: [{ ...nativeRow, filename, purl: filename }] }, undefined, aacSong);
  const resource = aacOnly.call('playback.resolve', { trackId, quality: 'standard' });
  assert.equal(resource.mimeType, 'audio/mp4');
  assert.equal(resource.contentLength, aacSong.file[sizeKey]);
  assert.deepEqual(requestPayload(aacOnly.requests[2]).req_0.param.filename, [filename]);
  aacSong.file[sizeKey] = 0;
}

// API2 exercises captured public metadata and synthetic private-account responses.
// This runner never makes network calls or writes to a QQ account.
const captured = name => JSON.parse(fs.readFileSync(path.join(root, `fixtures/captured-${name}.json`), 'utf8'));
const publicFixtures = Object.fromEntries(['feed', 'category', 'playlist', 'chart', 'album', 'album-tracks', 'artist', 'artist-tracks', 'artist-albums', 'search-artist', 'search-album', 'search-playlist'].map(name => [name, captured(name)]));
function publicResponse(request, state) {
  if (state.stage === 'search') return state.type === 'track' ? fixtures.search : publicFixtures['search-' + state.type];
  if (state.stage === 'feed') {
    const keys = Object.keys(requestPayload(request)).filter(key => key !== 'comm');
    return Object.fromEntries([['code', 0], ...keys.map(key => [key, key === 'category' ? publicFixtures.category.category : publicFixtures.feed[key]])]);
  }
  if (state.stage === 'playlist.get' || state.stage === 'playlist.tracks') return publicFixtures[state.chart ? 'chart' : 'playlist'];
  const map = { 'album.get': 'album', 'album.tracks': 'album-tracks', 'artist.get': 'artist', 'artist.tracks': 'artist-tracks', 'artist.albums': 'artist-albums' };
  if (map[state.stage]) return publicFixtures[map[state.stage]];
  return fixtures.detail;
}
const catalog = create({}, null, 2, publicResponse);
const typedSearch = catalog.call('catalog.search', { query: '晴天', type: 'track', offset: 0, limit: 2 });
assert.equal(typedSearch.items[0].type, 'track');
assert.equal(typedSearch.items[0].track.trackId, trackId);
assert.equal(typedSearch.items[0].track.artists[0].artistId, '0025NhlN2yWrP4');
assert.equal(typedSearch.items[0].track.album.albumId, '000MkMni19ClKG');
for (const type of ['artist', 'album', 'playlist']) {
  const page = catalog.call('catalog.search', { query: '周杰伦', type, offset: 0, limit: 2 });
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every(value => value.type === type));
}
const home = catalog.call('feed.home', { offset: 0, limit: 3 });
assert.deepEqual(home.sections.map(section => section.id), ['recommend', 'songs', 'albums']);
assert.ok(home.sections.every(section => section.items.length > 0));
const dailyCard = { id: '55555', type: 500, jumptype: 10014, title: '每日30首', miscellany: { dirid: '202' } };
const tasteCard = { id: '77777', type: 500, jumptype: 10014, title: 'Taste mix' };
const shelfWith = (...cards) => ({ code: 0, data: { v_shelf: [{ v_niche: [{ v_card: cards }] }] } });
const shelf = shelfWith({ ...dailyCard, id: '0' }, dailyCard, { ...tasteCard, jumptype: 3003 }, tasteCard, tasteCard);
const radioSongs = publicFixtures.playlist.playlist.data.songlist;
const stationWith = (...tracks) => ({ code: 0, data: { id: 99, tracks } });
const radio = stationWith(radioSongs[0], {}, radioSongs[0], ...radioSongs.slice(1));
const dailySongsInput = { feature: 'discovery', action: 'dailySongs' };
const radioInput = { feature: 'discovery', action: 'personalRadio', parameters: { mode: 'default' } };
const publicHomeFeed = { code: 0, recommend: publicFixtures.feed.recommend, songs: publicFixtures.feed.songs, albums: publicFixtures.feed.albums };
const recentSong = { code: 0, data: { code: 0, data: { songList: [{ track: radioSongs[1] }] } } };
const personalFeed = { ...publicHomeFeed, shelf, radio, recent: recentSong };
const homeSource = create(session, null, 2, () => personalFeed);
const homeSections = homeSource.call('feed.home', { limit: 3 }).sections;
const homeRequest = requestPayload(homeSource.requests[0]);
assert.equal(homeRequest.comm.uin, '123456');
assert.equal(homeRequest.comm.authst, 'fixture@key');
assert.equal(homeRequest.shelf.method, 'get_recommend_feed');
assert.deepEqual(homeRequest.radio.param, { id: 99, num: 10 });
assert.equal(homeRequest.recent.param.requestCnt, 1);
assert.equal(homeSource.requests[0].errorResponse, true);
assert.deepEqual(homeSections.map(s => s.id), ['personal', 'guess', 'taste-playlists', 'songs', 'albums']);
assert.deepEqual(homeSections[0].cards.map(c => c.target), [{ kind: 'route', route: 'everyday', parameters: {} }, { kind: 'radio' },
  { kind: 'route', route: 'history', parameters: {} }, { kind: 'radio', similar: true, seedIds: [radioSongs[1].mid] }]);
assert.equal(homeSections[0].cards[2].artworkUrl, homeSections[1].items[1].track.artworkUrl);
const deniedHistory = create(session, null, 2, () => ({
  ...personalFeed, recent: { code: 0, data: { ...recentSong.data, code: 1000 } }
}));
assert.deepEqual(deniedHistory.call('feed.home', {}).sections[0].cards.map(card => card.id), ['daily', 'radio']);
assert.deepEqual(homeSections[1].items.map(item => item.track.trackId), radioSongs.map(s => s.mid));
assert.deepEqual(homeSections[2].items.map(item => item.playlist.playlistId), [tasteCard.id]);
const privateOnly = create(session, null, 2, () => ({ code: 0, radio, recommend: { code: 500 } }));
assert.deepEqual(privateOnly.call('feed.home', {}).sections.map(s => s.id), ['personal', 'guess']);
const missingRecommendations = create(session, null, 2, () => ({
  ...publicHomeFeed, shelf: shelfWith({ ...dailyCard, id: '0' }, tasteCard), radio: { code: 104009 },
}));
assert.deepEqual(missingRecommendations.call('feed.home', {}).sections.map(s => s.id), home.sections.map(s => s.id));
for (const failedBatch of [{ code: 500 }, { code: 0, shelf: { code: 1000 }, radio: { code: 1000 }, recommend: { code: 500 } }]) {
  const recoveredHome = create(session, null, 2, (request, state) => requestPayload(request).shelf ? failedBatch : publicResponse(request, state));
  assert.deepEqual(recoveredHome.call('feed.home', {}).sections.map(s => s.id), home.sections.map(s => s.id));
  assert.equal(recoveredHome.requests.length, 2);
}
homeSource.call('feed.home', { offset: 3 });
assert.equal(requestPayload(homeSource.requests[1]).radio, undefined);

const releaseCard = { type: 500, subtype: 511, jumptype: 10014, id: '466664', title: '', miscellany: { dirid: '0' } };
const weekCard = { type: 800, subtype: 810, jumptype: 10042, id: '0', title: '一周听歌排行' };
const monthCard = { ...weekCard, subtype: 811, title: '12月听歌排行' };
const exclusiveShelf = shelfWith(dailyCard, releaseCard, weekCard, monthCard, monthCard,
  { ...releaseCard, id: '0' }, { ...weekCard, subtype: 0 }, { ...monthCard, title: '11月听歌排行' });
const homeRank = { code: 0, data: { rank: radioSongs.map((track, i) => ({ track, listenCnt: 5 - i })) } };
const january = Date.UTC(2026, 11, 31, 18);
const exclusive = create(session, null, 2, (request, state) => {
  if (state.stage === 'feed') {
    assert.equal(requestPayload(request).monthRank.param.date, '202612');
    return { ...personalFeed, shelf: exclusiveShelf, ts: january, weekRank: homeRank, monthRank: homeRank };
  }
  const query = requestPayload(request).personal;
  if (query.method === 'CgiGetDiss') {
    assert.equal(query.param.disstid, Number(releaseCard.id));
    return { code: 0, personal: { code: 0, data: { dirinfo: { id: releaseCard.id, dirid: 203, title: '的新发风向' },
      total_song_num: radioSongs.length, songlist: radioSongs.slice(query.param.song_begin, query.param.song_begin + query.param.song_num) } } };
  }
  assert.equal(query.method, 'GetRank');
  if (query.param.type === 3) assert.equal(query.param.date, '202612');
  else { assert.equal(query.param.type, 2); assert.ok(!Object.hasOwn(query.param, 'date')); }
  return { code: 0, personal: homeRank };
});
exclusive.advanceClock(january - Date.now());
const mixes = exclusive.call('feed.home', {}).sections[0].cards.filter(c => ['releases', 'week', 'month'].includes(c.id));
assert.deepEqual(mixes.map(c => c.title), ['新发风向', '一周听歌排行', '12月听歌排行']);
const emptyRanking = create(session, null, 2, () => ({ ...personalFeed, shelf: exclusiveShelf, ts: january,
  weekRank: { code: 0, data: { rank: [] } }, monthRank: { code: 1000 } }));
const noRankCards = emptyRanking.call('feed.home', {}).sections[0].cards;
assert.ok(noRankCards.some(c => c.id === 'releases'));
assert.ok(!noRankCards.some(c => c.id === 'week' || c.id === 'month'));
for (const card of mixes) {
  const playlistId = card.target.contentRef.contentId;
  assert.equal(card.target.kind, 'content');
  assert.equal(card.target.contentRef.type, 'playlist');
  const info = exclusive.call('playlist.get', { playlistId });
  assert.equal(info.playlistId, playlistId);
  assert.equal(info.title, card.title);
  assert.equal(info.trackCount, 3);
  assert.ok(!info.editableActions);
  const first = exclusive.call('playlist.tracks', { playlistId, limit: 2 });
  assert.deepEqual(first.items.map(t => t.trackId), radioSongs.slice(0, 2).map(t => t.mid));
  assert.equal(first.nextCursor, '2');
  const last = exclusive.call('playlist.tracks', { playlistId, limit: 2, cursor: first.nextCursor });
  assert.deepEqual(last.items.map(t => t.trackId), [radioSongs[2].mid]);
  assert.equal(last.hasMore, false);
  const switched = create({ cookie: 'uin=o654321; qqmusic_key=other-key' }, null, 2);
  assert.deepEqual(switched.call('playlist.get', { playlistId }), { error: 'NOT_FOUND' });
  assert.equal(switched.requests.length, 0);
}
const rankId = mixes.find(c => c.id === 'month').target.contentRef.contentId;
const noPlays = create(session, null, 2, () => ({ code: 0, personal: { code: 0, data: { rank: null } } }));
assert.equal(noPlays.call('playlist.get', { playlistId: rankId }).trackCount, 0);
assert.deepEqual(noPlays.call('playlist.tracks', { playlistId: rankId }), { items: [], hasMore: false });
const wrongDirectory = create(session, null, 2, () => ({ code: 0, personal: { code: 0,
  data: { dirinfo: { id: releaseCard.id, dirid: 201 }, songlist: radioSongs } } }));
assert.deepEqual(wrongDirectory.call('playlist.get', { playlistId: mixes[0].target.contentRef.contentId }), { error: 'NOT_FOUND' });

const thirtySongs = Array.from({ length: 31 }, (_, i) => ({ ...radioSongs[0], mid: 'daily' + i }));
const dailySource = create(session, null, 2, (request, state) => {
  if (state.stage === 'daily-shelf') return { code: 0, shelf };
  assert.deepEqual(requestPayload(request).daily, { module: 'music.srfDissInfo.DissInfo', method: 'CgiGetDiss',
    param: { disstid: Number(dailyCard.id), dirid: 0, song_begin: 0, song_num: 30, tag: 1 } });
  return { code: 0, daily: { code: 0, data: { dirinfo: { id: dailyCard.id }, songlist: [{}, thirtySongs[0], ...thirtySongs] } } };
});
assert.deepEqual(dailySource.call('feature.invoke', dailySongsInput).tracks.map(t => t.trackId), thirtySongs.slice(0, 30).map(s => s.mid));
assert.deepEqual(dailySource.storageSnapshot(), {});
const placeholderDaily = create(session, null, 2, () => ({ code: 0, shelf: shelfWith({ ...dailyCard, id: '0' },
  { ...tasteCard, title: '每日30首收藏集' }) }));
assert.deepEqual(placeholderDaily.call('feature.invoke', dailySongsInput), { error: 'UNAVAILABLE' });
assert.equal(placeholderDaily.requests.length, 1);
const mismatchedDaily = create(session, null, 2, (_request, state) => state.stage === 'daily-shelf' ? { code: 0, shelf }
  : { code: 0, daily: { code: 0, data: { dirinfo: { id: tasteCard.id }, songlist: thirtySongs } } });
assert.deepEqual(mismatchedDaily.call('feature.invoke', dailySongsInput), { error: 'INVALID_RESPONSE' });
for (const action of [dailySongsInput, radioInput]) {
  assert.deepEqual(catalog.call('feature.invoke', action), { error: 'AUTH_REQUIRED' });
  assert.deepEqual(create(session, null, 2, () => ({ code: 104009 })).call('feature.invoke', action), { error: 'AUTH_EXPIRED' });
}
const switchingAccount = { ...session };
const staleDaily = create(switchingAccount, null, 2, () => {
  switchingAccount.cookie = 'uin=o654321; qqmusic_key=other-key';
  return { code: 0, shelf };
});
assert.deepEqual(staleDaily.call('feature.invoke', dailySongsInput), { error: 'AUTH_EXPIRED' });
assert.equal(staleDaily.requests.length, 1);
const nextRadioInput = { ...radioInput, parameters: { mode: 'default', recentTrackIds: JSON.stringify([radioSongs[0].mid]) } };
const radioSource = create({}, null, 2, (request, state) => {
  const { comm } = requestPayload(request);
  assert.equal(comm.uin, nativePlaybackSession.musicId);
  assert.equal(comm.authst, nativePlaybackSession.musicKey);
  assert.equal(comm.tmeLoginType, nativePlaybackSession.loginType);
  return { code: 0, radio: state.retry || !state.recent.length ? radio : stationWith(radioSongs[0]) };
}, nativePlaybackStorage);
assert.deepEqual(radioSource.call('feature.invoke', radioInput).tracks.map(t => t.trackId), radioSongs.map(s => s.mid));
assert.deepEqual(radioSource.call('feature.invoke', nextRadioInput).tracks.map(t => t.trackId), radioSongs.slice(1).map(s => s.mid));
assert.equal(radioSource.requests.length, 3);
const exhaustedRadio = create(session, null, 2, () => ({ code: 0, radio: stationWith(radioSongs[0]) }));
assert.deepEqual(exhaustedRadio.call('feature.invoke', nextRadioInput), { error: 'UNAVAILABLE' });
assert.equal(exhaustedRadio.requests.length, 2);
// Source discovery, recording metadata and QQ listening reports.
{
  const rows = [radioSongs[0], radioSongs[1]];
  const ok = data => ({ code: 0, data });
  const invoke = (source, feature, action, parameters = {}) => source.call('feature.invoke', { feature, action, parameters });
  const categories = ok({ category: [{ group_id: 0, group_name: 'Style', items: [{ item_id: 3056, item_name: 'Pop' }] }] });
  const browser = create({}, null, 2, () => ({ code: 0, categories, recommend: publicHomeFeed.recommend,
    hot: ok({ vec_hotkey: [{ query: 'Live' }, { query: 'Live' }] }), charts: ok({ group: [{ toplist: [{ topId: 4, title: 'Hits' }] }] }) }));
  const searchDiscovery = invoke(browser, 'discovery', 'searchDiscovery');
  assert.ok(searchDiscovery.recommendations[0].id);
  assert.deepEqual(searchDiscovery.hotSearches, ['Live']);
  assert.ok(invoke(browser, 'discovery', 'searchCategories').some(c => c.id === '3056'));
  assert.deepEqual(invoke(browser, 'discovery', 'playlistCategories').sub.map(c => c.name), ['Pop']);
  assert.deepEqual(invoke(browser, 'discovery', 'searchHot').data.map(c => c.searchWord), ['Live']);
  assert.equal(invoke(browser, 'discovery', 'topLists').list[0].id, 'chart:4');
  const actual = fixtures.detail.detail.data.track_info;
  const wiki = create({}, null, 2, (req, state) => {
    if (state.stage === 'wiki-detail') return { code: 0, detail: ok({ track_info: actual,
      info: { genre: { title: 'Genre', content: [{ value: 'Pop' }] } } }) };
    assert.equal(requestPayload(req).related.param.songid, actual.id);
    return { code: 0, labels: ok({ labels: [{ tagTxt: 'Live' }] }),
      related: ok({ vecSong: [{ track: actual }, { track: rows[0] }] }),
      lists: ok({ vecPlaylist: [{ tid: 7, title: 'Related', playCnt: '' }] }) };
  });
  const page = invoke(wiki, 'social', 'songWiki', { songId: trackId });
  assert.equal(page.attributes[0].value, 'Pop');
  assert.equal(page.tagGroups[0].values[0], 'Live');
  assert.deepEqual(page.similarSongs.map(s => s.id), [rows[0].mid]);
  assert.deepEqual(page.relatedPlaylists, [{ id: '7', title: 'Related', artworkUrl: null }]);
  assert.deepEqual(artistProfile({ ex_info: { foreign_name: 'A' }, wiki: '<basic><item><key><![CDATA[别名]]></key><value><![CDATA[B、C]]></value></item></basic>' }, s => s || ''), { alternateNames: ['A'], aliases: ['B', 'C'] });
  const similar = create(session, null, 2, (req, state) => {
    const payload = requestPayload(req);
    if (state.stage === 'similar-seeds') {
      assert.deepEqual(payload.seedInfo.param.mids, [trackId]);
      return { code: 0, seedInfo: ok({ tracks: [actual] }) };
    }
    assert.deepEqual(payload.radar.param.EntranceSongs, [actual.id]);
    return { code: 0, radar: ok({ BaseSongIds: [actual.id], VecSongs: [actual, ...rows, ...rows].map(Track => ({ Track })) }) };
  });
  assert.deepEqual(invoke(similar, 'discovery', 'personalRadio', { similar: true, seedTrackIds: JSON.stringify([trackId]),
    recentTrackIds: JSON.stringify([rows[1].mid]) }).tracks.map(s => s.trackId), [rows[0].mid]);

  const ranks = create(session, null, 2, (req, state) => {
    if (state.stage === 'rank-owner') return { code: 0, data: { creator: { encrypt_uin: 'private-owner', uin: '123456' } } };
    assert.equal(requestPayload(req).rank.param.type, 3);
    return { code: 0, rank: ok({ rank: [{ track: rows[0], listenCnt: 7 }] }) };
  });
  assert.deepEqual(invoke(ranks, 'stats', 'userPlayRecordPeriods'), ['week', 'month']);
  assert.equal(invoke(ranks, 'stats', 'userPlayRecords', { userId: 'enc:private-owner', period: 'month' })[0].playCount, 7);
  assert.equal(invoke(ranks, 'stats', 'userPlayRecords', { userId: 'enc:someone-else', period: 'week' }).error, 'PERMISSION_DENIED');
  assert.equal(invoke(ranks, 'stats', 'userPlayRecords', { userId: 'enc:private-owner', allTime: true }).error, 'UNSUPPORTED');
  for (const [period, availableDates] of [['week', ['20261130', '20261123', '20261116', '20261109']],
    ['month', ['202612', '202611', '202610', '202609', '202608', '202607']]]) {
    const history = create(session, null, 2, (req, state) => {
      if (state.stage === 'rank-owner') return { code: 0, data: { creator: { encrypt_uin: 'private-owner', uin: '123456' } } };
      const { rank, dates } = requestPayload(req);
      assert.equal(dates.method, 'GetBar');
      assert.equal(rank.method, 'GetRank');
      assert.equal(dates.param.type, period === 'week' ? 2 : 3);
      assert.equal(dates.param.type, rank.param.type);
      const rowsForPeriod = rank.param.date === availableDates[1] ? [{ track: rows[0], listenCnt: 7 }] : null;
      return { code: 0, rank: ok({ rank: rowsForPeriod }), dates: ok({ availableDates: [...availableDates].reverse() }) };
    });
    const query = { period, userId: 'enc:private-owner' };
    const load = date => invoke(history, 'stats', 'userPlayRecordPage', { ...query, date });
    assert.deepEqual(load(), { date: availableDates[0], availableDates, records: [] });
    const previous = load(availableDates[1]);
    assert.equal(previous.date, availableDates[1]);
    assert.equal(previous.records[0].playCount, 7);
    assert.deepEqual(previous.availableDates, availableDates);
    assert.equal(load(period === 'week' ? '20260601' : '202606').error, 'UNAVAILABLE');
    assert.equal(load(period === 'week' ? '20261124' : '202613').error, 'INVALID_RESPONSE');
    assert.equal(invoke(history, 'stats', 'userPlayRecordPage', { ...query, userId: 'enc:someone-else' }).error, 'PERMISSION_DENIED');
  }
  const badRanks = (rank, dates) => create(session, null, 2, (_, state) => state.stage === 'rank-owner'
    ? { code: 0, data: { creator: { encrypt_uin: 'private-owner' } } } : { code: 0, rank: ok({ rank }), dates });
  for (const [rank, dates, error] of [
    [[{ track: {}, listenCnt: 1 }], ok({ availableDates: ['202612'] }), 'INVALID_RESPONSE'],
    [null, ok({ availableDates: ['202613'] }), 'INVALID_RESPONSE'],
    [null, { code: 1000 }, 'AUTH_EXPIRED'],
  ]) assert.equal(invoke(badRanks(rank, dates), 'stats', 'userPlayRecordPage', { userId: 'enc:private-owner', period: 'month' }).error, error);
  const now = Date.parse('2026-12-03T04:00:00Z');
  const plan = listeningReportPlan({ period: 'Week', endTimeMs: Date.parse('2026-11-27T12:00:00Z') }, now);
  assert.equal(plan.modules.week20261123.method, 'GetBar');
  // The weekly chart indexes Sunday as zero; 285 seconds is the average, not the week total.
  const days = ['23', '24', '25', '26', '27', '28', '29'];
  const report = { availableDates: ['20261123'], listenTime: { listenTimeSec: 285 },
    bar: { optionResults: Object.fromEntries(days.map(v => ['202611' + v, v === '27' ? [{ id: 1, value: 1996 }] : null])) },
    week: { chart: { chartInfo: Array.from({ length: 7 }, (_, index) => ({ value: index === 5 ? 1996 : 0 })) } } };
  const week = listeningReport(plan.state, () => report).result;
  assert.equal(week.totalMinutes, 33);
  assert.equal(week.listenedDays, 1);
  assert.deepEqual(week.bins.filter(b => b.durationMinutes), [{ period: '2026-11-27', durationMinutes: 33 }]);
  assert.equal(listeningReport(plan.state, () => ({ ...report, availableDates: [] })).error, 'UNAVAILABLE');
  assert.equal(listeningReport(plan.state, () => ({ ...report, week: {} })).error, 'INVALID_RESPONSE');
  const oldMonth = listeningReportPlan({ period: 'Month', endTimeMs: Date.parse('2026-11-30T12:00:00Z') }, now);
  const emptyReport = listeningReport(oldMonth.state, key => {
    const date = oldMonth.modules[key].param.date;
    return { availableDates: [date], listenTime: { listenTimeSec: 0 }, bar: { optionResults: {} }, optionResults: [] };
  }).result;
  assert.equal(emptyReport.partialPeriod, true);
  assert.equal(emptyReport.hasPreviousPeriod, false);
  assert.equal(emptyReport.bins[0].period, '2026-11-04');
  assert.equal(emptyReport.bins.at(-1).period, '2026-11-30');
  assert.equal(listeningReportPlan({ period: 'Month', endTimeMs: Date.parse('2026-06-30T04:00:00Z') }, now).error, 'UNAVAILABLE');
  const loggedInStats = create(session, null, 2, () => ({ code: 0, week20261123: ok(report) }));
  loggedInStats.advanceClock(now - Date.now());
  assert.deepEqual(invoke(loggedInStats, 'stats', 'listeningStatsReport', { period: 'Week', endTimeMs: Date.parse('2026-11-27T12:00:00Z') }), week);
  assert.equal(loggedInStats.requests.length, 1);
  assert.equal(invoke(catalog, 'stats', 'listeningStatsReport', { period: 'Week' }).error, 'AUTH_REQUIRED');
}

const recommended = home.sections[0].items[0].playlist;
assert.equal(recommended.playlistId, '8044204090');
assert.equal(catalog.call('playlist.get', { playlistId: recommended.playlistId }).title, recommended.title);
assert.equal(catalog.call('playlist.get', { playlistId: recommended.playlistId }).supportsComments, true);
assert.equal(recommended.playCount, undefined);
for (const field of ['access_num', 'listennum', 'listen_num']) {
  for (const count of [0, 4500000000, '4500000000']) {
    const counted = structuredClone(publicFixtures.playlist);
    counted.playlist.data.dirinfo[field] = count;
    assert.equal(create({}, null, 2, () => counted).call('playlist.get', { playlistId: recommended.playlistId }).playCount, Number(count));
  }
}
for (const count of [undefined, null, -1, 1.5, true, 'unknown', Number.MAX_SAFE_INTEGER + 1]) {
  const unknown = structuredClone(publicFixtures.playlist);
  unknown.playlist.data.dirinfo.listennum = count;
  assert.equal(create({}, null, 2, () => unknown).call('playlist.get', { playlistId: recommended.playlistId }).playCount, undefined);
}
const countedHome = create({}, null, 2, (request, state) => {
  const response = structuredClone(publicResponse(request, state));
  if (state.stage === 'feed') response.recommend.data.List[0].Playlist.basic.access_num = 4500000000;
  return response;
}).call('feed.home', { offset: 0, limit: 3 });
assert.equal(countedHome.sections[0].items[0].playlist.playCount, 4500000000);
const countedDiscovery = create({}, null, 2, (request, state) => {
  const response = structuredClone(publicResponse(request, state));
  if (state.stage === 'feed') response.category.data.v_playlist[0].listen_num = 0;
  return response;
}).call('feed.discover', { offset: 0, limit: 3 });
assert.equal(countedDiscovery.sections[0].items[0].playlist.playCount, 0);
const playlistTracks = catalog.call('playlist.tracks', { playlistId: recommended.playlistId, offset: 0, limit: 3 });
assert.equal(playlistTracks.items.length, 3);
assert.equal(playlistTracks.items[0].trackId, '002eDlpu4U223F');
assert.equal(playlistTracks.hasMore, true);
const filteredPageFixture = structuredClone(publicFixtures.playlist);
filteredPageFixture.playlist.data.songlist[1].mid = '';
const filteredPage = create({}, null, 2, () => filteredPageFixture).call('playlist.tracks', { playlistId: recommended.playlistId, offset: 0, limit: 3 });
assert.equal(filteredPage.items.length, 2);
assert.equal(filteredPage.nextCursor, '3');
assert.equal(home.sections[0].layout, 'hero');
assert.deepEqual(home.categories, []);
assert.equal(home.hasMore, false);
assert.equal(home.nextCursor, undefined);
const newAlbums = catalog.call('feed.discover', { categoryId: 'albums', offset: 0, limit: 3 });
assert.equal(newAlbums.hasMore, true);
assert.equal(newAlbums.nextCursor, '3');
const discover = catalog.call('feed.discover', { offset: 0, limit: 3 });
assert.deepEqual(discover.sections.map(section => section.id), ['category']);
assert.equal(discover.categories[0].id, '3317');
const newAlbumRows = publicFixtures.feed.albums.data.albums;
const pagedNewAlbums = create({}, null, 2, (request, state) => {
  const { start, sin, num } = requestPayload(request).albums.param;
  assert.equal(start, state.offset);
  assert.equal(sin, 0);
  return { code: 0, albums: { code: 0, data: { total: newAlbumRows.length, albums: newAlbumRows.slice(start, start + num) } } };
});
const firstNewAlbums = pagedNewAlbums.call('feed.discover', { categoryId: 'albums', limit: 2 });
const lastNewAlbums = pagedNewAlbums.call('feed.discover', { categoryId: 'albums', limit: 2, cursor: firstNewAlbums.nextCursor });
assert.equal(firstNewAlbums.nextCursor, '2');
assert.equal(lastNewAlbums.hasMore, false);
assert.deepEqual([firstNewAlbums, lastNewAlbums].flatMap(page => page.sections[0].items.map(row => row.album.albumId)), newAlbumRows.map(row => row.mid));
const chart = catalog.call('feed.discover', { categoryId: 'charts', offset: 0, limit: 3 }).sections[0].items[0].playlist;
assert.equal(chart.playlistId, 'chart:62');
assert.equal(catalog.call('playlist.get', { playlistId: chart.playlistId }).playlistId, chart.playlistId);
assert.equal(catalog.call('playlist.get', { playlistId: chart.playlistId }).supportsComments, undefined);
assert.equal(catalog.call('playlist.tracks', { playlistId: chart.playlistId, offset: 0, limit: 3 }).items.length, 3);
const album = home.sections.find(section => section.id === 'albums').items[0].album;
assert.equal(catalog.call('album.get', { albumId: album.albumId }).albumId, album.albumId);
assert.equal(catalog.call('album.get', { albumId: album.albumId }).supportsComments, true);
assert.equal(catalog.call('album.tracks', { albumId: album.albumId, offset: 0, limit: 3 }).items.length, 2);
const albumId = publicFixtures.album.album.data.basicInfo.albumMid;
// Older responses may omit the parent ID. An explicit ID must identify the requested catalog.
for (const [operation, params, capture, key, field, container] of [
  ['playlist.tracks', { playlistId: '42' }, 'playlist', 'playlist', 'id', 'dirinfo'],
  ['playlist.tracks', { playlistId: 'chart:42' }, 'chart', 'chart', 'topId', 'data'],
  ['album.tracks', { albumId: 'OtherAlbum' }, 'album-tracks', 'albumTracks', 'albumMid'],
  ['artist.tracks', { artistId: 'OtherArtist' }, 'artist-tracks', 'artistTracks', 'singerMid'],
  ['artist.albums', { artistId: 'OtherArtist' }, 'artist-albums', 'artistAlbums', 'singerMid'],
]) {
  const response = structuredClone(publicFixtures[capture]);
  const scoped = create({}, null, 2, () => response);
  assert.equal(scoped.call(operation, params).error, 'INVALID_RESPONSE');
  const row = response[key].data;
  delete (container ? row[container] : row)[field];
  assert.ok(scoped.call(operation, params).items.length > 0);
}
const fullAlbumSongs = Array.from({ length: 45 }, (_, index) => ({ songInfo: {
  ...publicFixtures['album-tracks'].albumTracks.data.songList[0].songInfo,
  mid: 'AlbumTrack' + index, title: 'Album recording ' + index,
} }));
let countState;
const fullAlbum = create({}, null, 2, (request, state) => {
  if (state.stage === 'album.get') return publicFixtures.album;
  assert.equal(state.stage, 'album.tracks');
  const params = requestPayload(request).albumTracks.param;
  if (state.albumMetadata) {
    countState = structuredClone(state);
    assert.equal(params.num, 1);
    assert.equal(params.begin, 0);
    assert.equal(request.errorResponse, true);
  }
  return { code: 0, albumTracks: { code: 0, data: {
    albumMid: albumId, totalNum: fullAlbumSongs.length,
    songList: fullAlbumSongs.slice(params.begin, params.begin + params.num),
  } } };
});
assert.equal(fullAlbum.call('album.get', { albumId }).trackCount, 45);
assert.equal(fullAlbum.requests.length, 2, 'Only missing album totals need one small count request');
// Publish the index only when this first page covers the entire collection. Repeated positions are significant.
{
  const raw = publicFixtures.playlist.playlist.data;
  const rows = [raw.songlist[0], raw.songlist[0], raw.songlist[1]];
  const ordered = rows.map(s => s.mid);
  const playlistId = String(raw.dirinfo.id);
  const playlistData = { dirinfo: { ...raw.dirinfo, songnum: 3 }, songlist: rows, total_song_num: 3 };
  const play = payload => create({}, null, 2, () => ({ code: 0, playlist: { code: 0, data: payload } }));
  const small = play(playlistData);
  const index = small.call('playlist.get', { playlistId, metadataLimit: 1 });
  assert.deepEqual(index.trackIds, ordered);
  assert.deepEqual(index.tracks.map(t => t.trackId), ordered.slice(0, 1));
  assert.equal(requestPayload(small.requests[0]).playlist.param.song_num, 30);
  assert.equal(small.call('playlist.get', { playlistId, includeTracks: false, metadataLimit: 30 }).trackIds, undefined);
  assert.equal(requestPayload(small.requests[1]).playlist.param.song_num, 1);
  for (const partial of [{ ...playlistData, total_song_num: 4 }, { ...playlistData, hasmore: 1 },
    { ...playlistData, dirinfo: { ...playlistData.dirinfo, songnum: 4 } }, { ...playlistData, songlist: [rows[0], {}, rows[1]] }]) {
    assert.equal(play(partial).call('playlist.get', { playlistId, includeTracks: true }).trackIds, undefined);
  }
  const albumData = publicFixtures.album.album;
  const albumSource = (songs, info = albumData) => create({}, null, 2, () => ({ code: 0, album: info, albumTracks: { code: 0, data: songs } }));
  const albumSongs = { albumMid: albumId, totalNum: 3, curBegin: 0, songList: rows.map(songInfo => ({ songInfo })) };
  const albumSourceWithRows = albumSource(albumSongs);
  const albumIndex = albumSourceWithRows.call('album.get', { albumId, metadataLimit: 999 });
  assert.deepEqual(albumIndex.trackIds, ordered);
  assert.deepEqual(albumIndex.tracks.map(t => t.trackId), [...new Set(ordered)]);
  assert.equal(albumIndex.trackCount, 3);
  assert.equal(albumSourceWithRows.requests.length, 1);
  assert.equal(requestPayload(albumSourceWithRows.requests[0]).albumTracks.param.num, 30);
  for (const bad of [{ ...albumSongs, albumMid: 'Other' }, { ...albumSongs, curBegin: 1 },
    { ...albumSongs, totalNum: 4 }, { ...albumSongs, totalNum: null }, { ...albumSongs, songList: [{}, {}, {}] }]) {
    assert.equal(albumSource(bad).call('album.get', { albumId, includeTracks: true }).trackIds, undefined);
  }
  assert.deepEqual(albumSource({ albumMid: albumId, songList: [], totalNum: 0 }).call('album.get', { albumId, includeTracks: true }).trackIds, []);
  const metadataOnly = create({}, null, 2, () => ({ code: 0, album: { code: 0, data: { ...albumData.data, totalNum: 3 } } }));
  assert.equal(metadataOnly.call('album.get', { albumId, metadataLimit: 30, includeTracks: false }).trackIds, undefined);
  assert.equal(requestPayload(metadataOnly.requests[0]).albumTracks, undefined);
}
const firstAlbumPage = fullAlbum.call('album.tracks', { albumId, offset: 0, limit: 30 });
assert.equal(firstAlbumPage.items.length, 30);
assert.equal(firstAlbumPage.hasMore, true);
assert.equal(firstAlbumPage.nextCursor, '30');
const secondAlbumPage = fullAlbum.call('album.tracks', { albumId, offset: 30, cursor: firstAlbumPage.nextCursor, limit: 30 });
assert.equal(secondAlbumPage.items.length, 15);
assert.equal(secondAlbumPage.hasMore, false);
assert.equal(secondAlbumPage.nextCursor, undefined);
assert.deepEqual([...firstAlbumPage.items, ...secondAlbumPage.items].map(value => value.trackId), fullAlbumSongs.map(value => value.songInfo.mid));
for (const field of ['totalNum', 'song_num']) {
  for (const count of [0, '0', 45, '45']) {
    const response = structuredClone(publicFixtures.album);
    response.album.data.basicInfo[field] = count;
    const knownAlbum = create({}, null, 2, () => response);
    assert.equal(knownAlbum.call('album.get', { albumId }).trackCount, Number(count));
    assert.equal(knownAlbum.requests.length, 1, 'A known zero is not a missing album total');
  }
}
for (const count of [0, '0']) {
  const emptyAlbum = create({}, null, 2, (_, state) => state.stage === 'album.get' ? publicFixtures.album :
    { code: 0, albumTracks: { code: 0, data: { albumMid: albumId, totalNum: count, songList: [] } } });
  assert.equal(emptyAlbum.call('album.get', { albumId }).trackCount, 0);
  assert.equal(emptyAlbum.requests.length, 2);
}
const topLevelCount = structuredClone(publicFixtures.album);
topLevelCount.album.data.totalNum = 45;
const topLevelAlbum = create({}, null, 2, () => topLevelCount);
assert.equal(topLevelAlbum.call('album.get', { albumId }).trackCount, 45);
assert.equal(topLevelAlbum.requests.length, 1);
const optionalCountFailure = create({}, null, 2, (_, state) => state.stage === 'album.get' ? publicFixtures.album : { code: 1000 });
const retainedAlbum = optionalCountFailure.call('album.get', { albumId });
assert.equal(retainedAlbum.albumId, albumId);
assert.equal(retainedAlbum.trackCount, undefined);
assert.equal(optionalCountFailure.requests.length, 2);
const countCallback = vm.createContext({});
vm.runInContext(source, countCallback, { timeout: 1000 });
countCallback.state = countState;
countCallback.context = pluginContext(2, {}, {});
for (const error of ['NETWORK', 'TIMEOUT']) {
  countCallback.response = { status: 0, body: '', error };
  const fallback = JSON.parse(vm.runInContext('JSON.stringify(sourcePlugin.onResponse("album.get", response, state, context))', countCallback, { timeout: 1000 }));
  assert.equal(fallback.result.albumId, albumId);
  assert.equal(fallback.result.trackCount, undefined);
}
for (const count of [undefined, null, -1, 1.5, true, 'unknown', 2147483648]) {
  const unknownAlbum = create({}, null, 2, (_, state) => {
    if (state.stage === 'album.get') {
      const response = structuredClone(publicFixtures.album);
      response.album.data.basicInfo.totalNum = count;
      return response;
    }
    return { code: 0, albumTracks: { code: 0, data: { albumMid: albumId, totalNum: count, songList: [] } } };
  });
  assert.equal(unknownAlbum.call('album.get', { albumId }).trackCount, undefined);
  assert.equal(unknownAlbum.requests.length, 2);
}
assert.equal(catalog.call('artist.get', { artistId: '0025NhlN2yWrP4' }).name, '周杰伦');
assert.equal(catalog.call('artist.tracks', { artistId: '0025NhlN2yWrP4', offset: 0, limit: 3 }).items[0].trackId, trackId);
assert.equal(catalog.call('artist.albums', { artistId: '0025NhlN2yWrP4', offset: 0, limit: 3 }).items[0].albumId, '0041WVfh2vtlJE');
const category = catalog.call('feed.discover', { categoryId: '3056', offset: 0, limit: 3 });
assert.equal(category.sections.length, 1);
assert.equal(category.sections[0].id, 'category');
assert.equal(category.sections[0].items[0].type, 'playlist');
assert.ok(category.sections[0].items[0].playlist.artworkUrl.startsWith('https://p.qpic.cn/'));
assert.ok(catalog.requests.every(request => !request.headers.Cookie));
assert.deepEqual(create({}, null, 2).call('account.get', {}), null);
for (const operation of manifest.capabilities.filter(operation => /^(library\.|track\.(?:like|liked)$|collection\.|playlist\.(?:create|update|delete|addTracks|removeTracks|reorderTracks)$)/.test(operation))) {
  const denied = create({}, null, 2);
  assert.deepEqual(denied.call(operation, {}), { error: 'AUTH_REQUIRED' }, operation);
  assert.equal(denied.requests.length, 0);
}
const signedInPublicSearch = create(session, null, 2, (_request, state) => ({ code: 0, request: { code: 0, data: {
  body: { song: { list: fixtures.search.request.data.body.item_song } }, meta: fixtures.search.request.data.meta,
} } }));
assert.equal(signedInPublicSearch.call('catalog.search', { query: 'Fixture', type: 'track', offset: 0, limit: 3 }).items[0].type, 'track');
assert.equal(requestPayload(signedInPublicSearch.requests[0]).request.method, 'DoSearchForQQMusicDesktop');
assert.ok(signedInPublicSearch.requests.every(request => request.headers.Cookie === session.cookie));
const OWN_PLAYLIST_ID = '9900112233';
const OWNER_ENCRYPTED_UIN = 'fixture-owner-123456';
const profile = { code: 0, data: { creator: { uin: '123456', encrypt_uin: OWNER_ENCRYPTED_UIN,
  nick: 'Fixture account', headpic: 'https://q.qlogo.cn/fixture' }, mymusic: [{ type: 1, id: '99887766', num0: 3 }] } };
const ownCreated = { code: 0, data: { hostuin: '123456', encrypt_uin: OWNER_ENCRYPTED_UIN, totoal: 3, disslist: [
  { tid: 123, dirid: 201, diss_name: 'Favorites', song_cnt: 3 },
  { tid: Number(OWN_PLAYLIST_ID), dirid: 7, diss_name: 'My playlist', song_cnt: 3, uin: '123456' },
  { tid: 456, dirid: 8, diss_name: 'Next playlist', song_cnt: 0, uin: '123456' },
] } };
// Synthetic ownership metadata is independent of the captured public, other-user playlist.
const ownPlaylist = { code: 0, playlist: { code: 0, data: { code: 0, dirinfo: {
  id: Number(OWN_PLAYLIST_ID), dirid: 7, title: 'My playlist', owndir: 1, host_uin: '123456',
  encrypt_uin: OWNER_ENCRYPTED_UIN, desc: 'Keep this description', picurl: '', picurl2: '', vec_tagid: [], show: 1,
}, songlist: [], total_song_num: 0 } } };
const requestsFor = [];
function privateResponse(request, state) {
  requestsFor.push({ request, state });
  const envelope = data => ({ code: 0, [state.key]: { code: 0, data } });
  if (state.stage === 'account' || state.stage === 'liked-profile' || state.stage === 'owner-profile') return profile;
  if (state.stage === 'account-membership') return envelope({ infoMap: { '123456': { iVipFlag: 0, iCurLevel: 4 } } });
  if (state.stage === 'liked-metadata') {
    const param = requestPayload(request).playlist.param;
    assert.equal(param.disstid, 99887766);
    assert.equal(param.song_begin, 0);
    assert.equal(param.song_num, 30);
    assert.equal(param.onlysonglist, 0);
    return { code: 0, playlist: { code: 0, data: { code: 0, dirinfo: {
      id: 99887766, dirid: 201, title: '我喜欢', owndir: 1, host_uin: '123456',
      encrypt_uin: OWNER_ENCRYPTED_UIN, desc: '', picurl: 'https://p.qpic.cn/favorite', songnum: 3, show: 1,
    }, songlist: [], total_song_num: 3 } } };
  }
  if (state.stage === 'liked-tracks') {
    assert.equal(requestPayload(request).playlist.param.disstid, 99887766);
    return { code: 0, playlist: { code: 0, data: { code: 0, dirinfo: { id: 99887766, dirid: 201, host_uin: 0 },
      songlist: radioSongs, total_song_num: radioSongs.length } } };
  }
  if (state.stage === 'library.createdPlaylists' || state.stage === 'owner-list') return ownCreated;
  if (state.stage === 'library.savedPlaylists') return { code: 0, data: { totaldiss: 2, cdlist: [{ dissid: '8044204090', dissname: 'Saved one', songnum: 3 }, { dissid: '8870221359', dissname: 'Saved two', songnum: 1 }] } };
  if (state.stage === 'library.savedAlbums') return { code: 0, data: { totalalbum: 1, albumlist: [{ albummid: '000LFWfZ3G7QtG', albumname: 'Saved album', singer: '徐艺洋' }] } };
  if (state.stage === 'library.followedArtists') return envelope({ List: [{ MID: '0025NhlN2yWrP4', Name: '周杰伦', AvatarUrl: 'https://y.gtimg.cn/fixture' }], HasMore: false });
  if (state.stage === 'saved') return envelope(state.type === 'artist' ? { map_singer_status: { [state.id]: 1 } } : { m_fan: { [state.id]: 1 } });
  if (state.stage === 'created') return envelope({ result: { tid: 1122334455, dirId: 9 } });
  if (state.stage === 'owned-update-detail') return ownPlaylist;
  if (state.stage === 'playlist-song-details') return { code: 0, tracks: { code: 0, data: { tracks: [fixtures.detail.detail.data.track_info] } } };
  if (state.stage === 'mutation') return envelope({ result: 0 });
  if (state.stage === 'like-detail') return { code: 0,
    tracks: { code: 0, data: { tracks: [fixtures.detail.detail.data.track_info] } },
    favorite: { code: 0, data: { code: 0, dirinfo: { id: 99887766, dirid: 201, host_uin: 0 } } },
  };
  throw new Error(`Unhandled private fixture stage: ${state.stage}`);
}
const personal = create(session, null, 2, privateResponse);
assert.deepEqual(personal.call('account.get', {}), { accountId: 'enc:' + OWNER_ENCRYPTED_UIN, displayName: 'Fixture account', avatarUrl: 'https://q.qlogo.cn/fixture' });
const profileRequest = new URL(personal.requests[0].url);
assert.equal(profileRequest.hostname, 'c.y.qq.com');
assert.equal(profileRequest.pathname, '/rsc/fcgi-bin/fcg_get_profile_homepage.fcg');
assert.equal(profileRequest.searchParams.get('userid'), '0');
assert.equal(profileRequest.searchParams.get('ct'), '20');
assert.equal(profileRequest.searchParams.get('loginUin'), '123456');
assert.equal(profileRequest.searchParams.get('uin'), '123456');
assert.equal(profileRequest.searchParams.get('cv'), '4747474');
assert.equal(profileRequest.searchParams.get('g_tk'), '510355573');
assert.deepEqual(requestPayload(personal.requests[1]).membership, {
  module: 'userInfo.VipQueryServer', method: 'SRFVipQuery_V2', param: { uin_list: ['123456'] },
});
assert.equal(personal.requests[1].errorResponse, true);
for (const [flags, label, iconPath] of [
  [{ HugeVip: 1, HugeYearFlag: 1, iVipFlag: 1, iSuperVip: 1, iCurLevel: 7 }, '年费超级会员 Lv.7', 'svip/2x/nsvip7'],
  [{ iVipFlag: 1, iSuperVip: 1, iYearFlag: 1, iCurLevel: '5' }, '年费绿钻豪华版 Lv.5', 'vip/2x/nsvip5'],
  [{ iVipFlag: '1', iCurLevel: 3 }, '绿钻 Lv.3', 'vip/2x/vip3'],
  [{ ieight: 1, itwelve: 1, FfbLevel: 2, Ffbyear: 1 }, '年费豪华付费包 Lv.2', 'pay/2x/yssui2'],
  [{ ieight: 1, FfbLevel: 2 }, '付费音乐包 Lv.2', 'pay/2x/sui2'],
  [{ iVipFlag: 1 }, '绿钻'],
  [{ iVipFlag: 0, iCurLevel: 9, iYearFlag: 1 }],
  [{ iVipFlag: 0, iSuperVip: 1, iYearFlag: 1, iCurLevel: 5 }],
  [{ ieight: 0, itwelve: 1, Ffbyear: 1, FfbLevel: 3 }],
  [{ HugeVip: 1, iVipFlag: 0, iCurLevel: 3 }, '超级会员 Lv.3', 'svip/2x/svip3'],
  [{ iSuperVip: 1, ieight: 1, FfbLevel: 1 }, '付费音乐包 Lv.1', 'pay/2x/sui1'],
]) {
  const account = create(session, null, 2, (_request, state) => state.stage === 'account' ? profile :
    { code: 0, membership: { code: 0, data: { infoMap: { '123456': flags, '654321': { HugeVip: 1 } } } } });
  const expected = iconPath ? { label, iconUrl: 'https://y.qq.com/mediastyle/lv-icon/v10/' + iconPath + '.png' } : label ? { label } : undefined;
  assert.deepEqual(account.call('account.get', {}).membership, expected);
}
const missingVip = create(session, null, 2, (_request, state) => state.stage === 'account' ? profile : { code: 1000 });
assert.equal(missingVip.call('account.get', {}).displayName, 'Fixture account');
for (const [config, expectedUin] of [
  [{ cookie: 'uin=o000123456; qqmusic_key=fixture%40key' }, '123456'],
  [{ cookie: 'uin=o123456; wxopenid=fixture-openid; wxuin=123456789012345678; qm_keyst=fixture-wechat-key' }, '123456789012345678'],
  [{ cookie: 'login_type=2; uin=o123456; wxuin=123456789012345678; qqmusic_key=W_X_fixture-key' }, '123456789012345678'],
  [{ cookie: 'login_type=1; uin=o123456; wxopenid=old-openid; wxuin=123456789012345678; qqmusic_key=fixture-key' }, '123456'],
  [{ cookie: 'uin=0; wxuin=123456789012345678; qqmusic_key=W_X_fixture-key' }, '123456789012345678'],
  [{ cookie: 'uin=0; wxuin=123456789012345678; qm_keyst=fixture-wechat-key' }, '123456789012345678'],
  [{ cookie: 'login_type=2; qqmusic_uin=123456789012345678; qm_keyst=fixture-wechat-key' }, '123456789012345678'],
  [{ cookie: 'login_type=2; uin=123456789012345678; qqmusic_key=W_X_fixture-key' }, '123456789012345678'],
]) {
  const self = create(config, null, 2, () => ({ ...profile, data: { ...profile.data,
    creator: { ...profile.data.creator, uin: expectedUin } } }));
  assert.equal(self.call('account.get', {}).accountId, 'enc:' + OWNER_ENCRYPTED_UIN);
  const query = new URL(self.requests[0].url).searchParams;
  assert.equal(query.get('uin'), expectedUin);
  assert.equal(query.get('loginUin'), expectedUin);
  assert.equal(query.get('cv'), '4747474');
  assert.equal(query.get('userid'), '0');
  assert.equal(query.get('ct'), '20');
}
assert.equal(personal.call('library.likedTracks', { offset: 0, limit: 3 }).items[0].type, 'track');
const likedMetadata = personal.call('library.likedTracks', { offset: 0, limit: 30, metadataOnly: true, metadataLimit: 1 });
assert.deepEqual(likedMetadata, {
  playlistId: '99887766',
  title: '我喜欢',
  artworkUrl: 'https://p.qpic.cn/favorite',
  creatorName: 'Fixture account',
  description: '',
  trackCount: 3,
});
assert.equal(likedMetadata.editableActions, undefined);
const indexedLikes = create(session, null, 2, (request, state) => {
  const response = privateResponse(request, state);
  if (state.stage === 'liked-metadata') response.playlist.data.songlist = [radioSongs[0], radioSongs[0], radioSongs[1]];
  return response;
});
const favoriteSnapshot = indexedLikes.call('library.likedTracks', { metadataOnly: true, metadataLimit: 1, offset: 10 });
assert.deepEqual(favoriteSnapshot.trackIds, [radioSongs[0].mid, radioSongs[0].mid, radioSongs[1].mid]);
assert.deepEqual(favoriteSnapshot.tracks.map(t => t.trackId), [radioSongs[0].mid]);
assert.equal(indexedLikes.requests.length, 2, 'The owner lookup and the original metadata request suffice');
for (const metadataOnly of [false, true]) {
  for (const dirinfo of [{ id: 123, dirid: 201 }, { id: 99887766, dirid: 9 },
    { id: 99887766, dirid: 201, host_uin: '7654321' }, { id: 99887766, dirid: 201, encrypt_uin: 'foreign-user' }]) {
    const mismatched = create(session, null, 2, (request, state) => {
      if (state.stage === 'liked-profile') return profile;
      return { code: 0, playlist: { code: 0, data: { code: 0, dirinfo, songlist: radioSongs, total_song_num: 3 } } };
    });
    assert.equal(mismatched.call('library.likedTracks', { metadataOnly, offset: 0, limit: 3 }).error, 'INVALID_RESPONSE');
  }
}
const mismatchedLikedMetadata = create(session, null, 2, (request, state) =>
  state.stage === 'liked-metadata' ? publicFixtures.playlist : privateResponse(request, state));
assert.deepEqual(mismatchedLikedMetadata.call('library.likedTracks', { offset: 0, limit: 30, metadataOnly: true, metadataLimit: 1 }),
  { error: 'INVALID_RESPONSE' });
const fallbackLikedMetadata = create(session, null, 2, (request, state) => {
  if (state.stage === 'liked-profile') return { ...profile, data: { ...profile.data, mymusic: [
    { type: 1, id: '99887766', title: '我喜欢', num0: 5, picurl: '//p.qpic.cn/from-profile' }] } };
  if (state.stage === 'liked-metadata') return { code: 0, playlist: { code: 0, data: { code: 0, dirinfo: { id: 99887766, dirid: 201, title: '   ', picurl: '' }, total_song_num: 5 } } };
  return privateResponse(request, state);
});
assert.deepEqual(fallbackLikedMetadata.call('library.likedTracks', { offset: 0, limit: 30, metadataOnly: true }), {
  playlistId: '99887766',
  title: '我喜欢',
  artworkUrl: 'https://p.qpic.cn/from-profile',
  creatorName: 'Fixture account',
  description: '',
  trackCount: 5,
});
const created = personal.call('library.createdPlaylists', { offset: 0, limit: 2 });
assert.equal(created.items.length, 2);
assert.equal(created.items[0].playlist.playlistId, OWN_PLAYLIST_ID);
assert.deepEqual(created.items[0].playlist.editableActions, ['update', 'delete', 'addTracks', 'removeTracks', 'reorderTracks']);
assert.equal(created.hasMore, false);
assert.equal(created.nextCursor, undefined);
const placeholders = structuredClone(ownCreated);
placeholders.data.disslist.unshift({ dirid: 205, tid: 0, song_cnt: 0 }, { dirid: 206, tid: '0', song_cnt: 0 });
placeholders.data.totoal = 5;
const withPlaceholders = create(session, null, 2, (request, state) => {
  if (['library.createdPlaylists', 'owner-list'].includes(state.stage)) return placeholders;
  if (state.stage === 'playlist.get') return ownPlaylist;
  return privateResponse(request, state);
});
const options = withPlaceholders.call('library.createdPlaylists', { offset: 0, limit: 30 });
assert.deepEqual(options.items.map(row => row.playlist.playlistId), [OWN_PLAYLIST_ID, '456']);
assert.ok(options.items.every(row => row.playlist.editableActions?.includes('addTracks')));
assert.ok(withPlaceholders.call('playlist.get', { playlistId: OWN_PLAYLIST_ID }).editableActions.includes('removeTracks'));
assert.equal(withPlaceholders.call('playlist.addTracks', { playlistId: OWN_PLAYLIST_ID, trackIds: [trackId] }), true);
// Server positions include up to nine system directories, independently of visible items.
const rawDirectories = [...Array.from({ length: 9 }, (_, index) => ({ tid: 2000000000 + index, dirid: 201 + index, diss_name: 'System directory' })),
  ...Array.from({ length: 5 }, (_, index) => ({ tid: 1000000000 + index, dirid: 1 + index, diss_name: 'Custom ' + index }))];
const directoryPages = create(session, null, 2, (request, state) => {
  if (state.stage === 'owner-profile') return profile;
  const url = new URL(request.url);
  const start = Number(url.searchParams.get('sin'));
  const size = Number(url.searchParams.get('size'));
  assert.ok(size >= 30);
  return { code: 0, data: { encrypt_uin: OWNER_ENCRYPTED_UIN, totoal: rawDirectories.length, disslist: rawDirectories.slice(start, start + size) } };
});
const directoryFirst = directoryPages.call('library.createdPlaylists', { offset: 0, limit: 3 });
assert.equal(directoryFirst.items.length, 3);
assert.equal(directoryFirst.nextCursor, '12');
const directoryNext = directoryPages.call('library.createdPlaylists', { offset: directoryFirst.items.length, limit: 3, cursor: directoryFirst.nextCursor });
assert.equal(directoryNext.items.length, 2);
assert.equal(directoryNext.hasMore, false);
assert.equal(new URL(directoryPages.requests.filter(request => new URL(request.url).pathname.endsWith('fcg_user_created_diss'))[1].url).searchParams.get('sin'), '12');
assert.deepEqual([...directoryFirst.items, ...directoryNext.items].map(value => value.playlist.playlistId),
  Array.from({ length: 5 }, (_, index) => String(1000000000 + index)));
const cappedDirectories = [...rawDirectories.slice(0, 9), ...Array.from({ length: 35 }, (_, index) =>
  ({ tid: 3000000000 + index, dirid: 1 + index, diss_name: 'Capped custom ' + index }))];
const cappedPages = create(session, null, 2, (request, state) => {
  if (state.stage === 'owner-profile') return profile;
  const start = Number(new URL(request.url).searchParams.get('sin'));
  return { code: 0, data: { encrypt_uin: OWNER_ENCRYPTED_UIN, totoal: cappedDirectories.length, disslist: cappedDirectories.slice(start, start + 30) } };
});
const cappedFirst = cappedPages.call('library.createdPlaylists', { offset: 0, limit: 30 });
assert.equal(cappedFirst.items.length, 30);
assert.equal(cappedFirst.nextCursor, '39');
assert.equal(cappedPages.requests.length, 3);
const cappedNext = cappedPages.call('library.createdPlaylists', { offset: 30, limit: 30, cursor: cappedFirst.nextCursor });
assert.equal(cappedNext.items.length, 5);
assert.equal(cappedNext.hasMore, false);
assert.ok([...cappedFirst.items, ...cappedNext.items].every(row => row.playlist.editableActions?.includes('addTracks')));
assert.deepEqual([...cappedFirst.items, ...cappedNext.items].map(value => value.playlist.playlistId),
  Array.from({ length: 35 }, (_, index) => String(3000000000 + index)));
const fullRows = cappedDirectories.slice(9).map(row => ({ uin: '123456', tid: row.tid, dirId: row.dirid, invalid: false }));
for (const [rows, finished, allowed, extra] of [
  [fullRows, true, true], [fullRows, false, false], [fullRows.slice(1), true, false],
  [[{ ...fullRows[0], uin: '999999' }, ...fullRows.slice(1)], true, false],
  [[{ ...fullRows[0], dirId: 35 }, ...fullRows.slice(1)], true, false],
  [[{ ...fullRows[0], dirId: 35 }, ...fullRows.slice(1, -1), { ...fullRows.at(-1), dirId: 1 }], true, false],
  [fullRows, true, false, { host_uin: '999999' }],
  [fullRows, true, false, { retCode: 12 }],
]) {
  const client = create(session, null, 2, (request, state) => {
    if (state.stage === 'owner-list') return { code: 0, data: { encrypt_uin: OWNER_ENCRYPTED_UIN,
      totoal: cappedDirectories.length, disslist: cappedDirectories.slice(0, 30) } };
    if (state.stage === 'owner-complete') {
      const payload = requestPayload(request);
      assert.equal(payload.directories.method, 'GetPlaylistByUin');
      assert.deepEqual(payload.tracks.param.mids, [trackId]);
      return { code: 0, directories: { code: 0, data: { v_playlist: rows, total: fullRows.length, bFinish: finished, ...extra } },
        tracks: { code: 0, data: { tracks: [fixtures.detail.detail.data.track_info] } } };
    }
    return privateResponse(request, state);
  });
  const result = client.call('playlist.addTracks', { playlistId: '3000000034', trackIds: [trackId] });
  assert.equal(client.requests.some(isMutationRequest), allowed);
  if (allowed) {
    assert.equal(result, true);
    assert.equal(client.requests.length, 4);
    assert.equal(requestPayload(client.requests.at(-1)).mutation.param.dirId, 35);
  } else assert.equal(result.error, 'UNSUPPORTED');
}
const systemOnly = create(session, null, 2, (_, state) => state.stage === 'owner-profile' ? profile : ({ code: 0, data: { encrypt_uin: OWNER_ENCRYPTED_UIN, totoal: 9, disslist: rawDirectories.slice(0, 9) } }));
assert.deepEqual(systemOnly.call('library.createdPlaylists', { offset: 0, limit: 3 }), { items: [], hasMore: false });
for (const cursor of ['', '-1', '1.5', 'Infinity', '2147483648', '9007199254740992', 12]) {
  const badCursor = create(session, null, 2, () => { throw new Error('An invalid cursor must not issue a request'); });
  assert.deepEqual(badCursor.call('library.createdPlaylists', { offset: 0, limit: 3, cursor }), { error: 'INVALID_RESPONSE' });
  assert.equal(badCursor.requests.length, 0);
}
const saved = personal.call('library.savedPlaylists', { offset: 0, limit: 2 });
assert.ok(saved.items.every(value => !value.playlist.editableActions));
assert.equal(personal.call('library.savedAlbums', { offset: 0, limit: 2 }).items[0].album.albumId, '000LFWfZ3G7QtG');
assert.equal(personal.call('library.followedArtists', { offset: 0, limit: 2 }).items[0].artist.artistId, '0025NhlN2yWrP4');
const favoriteDirectory = {
  code: 0, dirinfo: { id: 1234567890, dirid: 201, title: '我喜欢', host_uin: '123456' },
  songlist: [fixtures.detail.detail.data.track_info]
};
const followedSinger = { MID: '0025NhlN2yWrP4', Name: '周杰伦', IsFollow: true };
function accountCardsFor(liked, follows) {
  const client = create(session, null, 2, request => {
    const batch = requestPayload(request);
    assert.equal(batch.liked.param.disstid, 0);
    assert.equal(batch.liked.param.dirid, 201);
    assert.equal(batch.following.param.HostUin, '');
    return { ...publicHomeFeed, liked: { code: 0, data: liked }, following: { code: 0, data: { List: follows } } };
  });
  const feed = client.call('feed.home', {});
  assert.equal(client.requests.length, 1);
  return feed.sections.find(s => s.id === 'personal')?.cards || [];
}
const libraryCards = accountCardsFor(favoriteDirectory, [null, followedSinger, followedSinger]);
assert.deepEqual(libraryCards.map(c => c.target.contentRef), [
  { type: 'playlist', contentId: '1234567890' }, { type: 'artist', contentId: followedSinger.MID }
]);
assert.ok(libraryCards.every(c => c.artworkUrl));
const favoriteWithCover = { ...favoriteDirectory, dirinfo: { ...favoriteDirectory.dirinfo,
  picurl: 'https://invalid.example/ignored', picurl2: 'https://p.qpic.cn/favorite-art' } };
assert.equal(accountCardsFor(favoriteWithCover, [])[0].artworkUrl, 'https://p.qpic.cn/favorite-art');
assert.deepEqual(accountCardsFor({ ...favoriteDirectory, songlist: [] }, []), []);
assert.deepEqual(accountCardsFor({ ...favoriteDirectory, login_uin: '999' }, [{ ...followedSinger, IsFollow: false }]), []);
assert.equal(personal.call('track.liked', { trackId }), true);
for (const type of ['playlist', 'album', 'artist']) {
  const id = { playlist: '8044204090', album: '000LFWfZ3G7QtG', artist: '0025NhlN2yWrP4' }[type];
  assert.equal(personal.call('collection.saved', { type, id }), true);
  for (const saved of [true, false]) assert.equal(personal.call('collection.save', { type, id, saved }), true);
}
assert.equal(personal.call('track.like', { trackId, liked: true }), true);
let last = requestPayload(personal.requests.at(-1)).mutation;
assert.equal(last.method, 'AddSonglist');
assert.equal(last.param.dirId, 201);
assert.equal(last.param.tid, 99887766);
assert.equal(last.param.bFmtUtf8, true);
assert.deepEqual(last.param.v_songInfo, [{ songType: 0, songId: 97773 }]);
assert.equal(personal.call('track.like', { trackId, liked: false }), true);
assert.equal(requestPayload(personal.requests.at(-1)).mutation.method, 'DelSonglist');
assert.equal(personal.call('playlist.create', { title: 'A new playlist', description: 'Fixture' }).playlistId, '1122334455');
last = requestPayload(personal.requests.at(-1)).mutation;
assert.equal(last.module, 'music.musicasset.PlaylistBaseWrite');
assert.equal(last.method, 'AddPlaylist');
assert.equal(last.param.dirName, 'A new playlist');
assert.equal(last.param.dirShow, 1);
assert.equal(personal.call('playlist.create', { title: 'Private', privacy: true }).playlistId, '1122334455');
assert.equal(requestPayload(personal.requests.at(-1)).mutation.param.dirShow, 2);
assert.equal(personal.call('playlist.update', { playlistId: OWN_PLAYLIST_ID, title: 'New title' }), true);
last = requestPayload(personal.requests.at(-1)).mutation;
assert.equal(last.method, 'EditPlaylist');
assert.equal(last.param.dirId, 7);
assert.notEqual(last.param.dirId, 8044204090);
assert.equal(last.param.dirNewDesc, 'Keep this description');
assert.equal(last.param.mask, 95);
for (const [operation, method] of [['playlist.addTracks', 'AddSonglist'], ['playlist.removeTracks', 'DelSonglist']]) {
  assert.equal(personal.call(operation, { playlistId: OWN_PLAYLIST_ID, trackIds: [trackId] }), true);
  last = requestPayload(personal.requests.at(-1)).mutation;
  assert.equal(last.method, method);
  assert.equal(last.param.dirId, 7);
  assert.equal(last.param.tid, Number(OWN_PLAYLIST_ID));
  assert.equal(last.param.bFmtUtf8, true);
  assert.deepEqual(last.param.v_songInfo, [{ songType: 0, songId: 97773 }]);
}
assert.equal(personal.call('playlist.delete', { playlistId: OWN_PLAYLIST_ID }), true);
assert.equal(requestPayload(personal.requests.at(-1)).mutation.param.dirId, 7);
const otherOwner = create(session, null, 2, () => publicFixtures.playlist);
assert.deepEqual(otherOwner.call('playlist.delete', { playlistId: OWN_PLAYLIST_ID }), { error: 'INVALID_RESPONSE' });
assert.equal(otherOwner.requests.length, 1);
assert.ok(manifest.capabilities.includes('playlist.reorderTracks'));

const writeReceipt = { retCode: 0, msg: '', result: { dirId: 7, tid: Number(OWN_PLAYLIST_ID), dirName: 'My playlist',
  dirDesc: 'Private', dirPicUrl: '', updateTime: 1234 } };
function withReceipt(receipt, childCode = 0) {
  return create(session, null, 2, (request, state) => {
    if (state.stage === 'mutation' || state.stage === 'created') return { code: 0, [state.key]: { code: childCode, data: receipt } };
    return privateResponse(request, state);
  });
}
const playlistEdit = { playlistId: OWN_PLAYLIST_ID, title: 'Edited', trackIds: [trackId] };
assert.deepEqual(withReceipt({ ...writeReceipt, feedbackURL: '', hit_type: 0 }).call('playlist.create', { title: 'My playlist', privacy: true }),
  { playlistId: OWN_PLAYLIST_ID, title: 'My playlist', description: 'Private', artworkUrl: '', trackCount: 0 });
for (const status of [{ retCode: 12 }, { code: 12 }]) {
  const rejected = withReceipt({ ...writeReceipt, result: { ...writeReceipt.result, ...status } });
  assert.ok(rejected.call('playlist.create', playlistEdit).error);
  assert.ok(rejected.call('playlist.addTracks', playlistEdit).error);
}
for (const operation of ['playlist.addTracks', 'playlist.removeTracks', 'playlist.delete', 'playlist.update']) {
  assert.equal(withReceipt(writeReceipt).call(operation, playlistEdit), true);
  for (const receipt of [{ ...writeReceipt, retCode: 12 }, { ...writeReceipt, retCode: null },
    { ...writeReceipt, result: { dirId: 7, tid: 456 } }, { ...writeReceipt, result: { dirId: 8, tid: Number(OWN_PLAYLIST_ID) } },
    { retCode: 0, result: 1 }]) assert.ok(withReceipt(receipt).call(operation, playlistEdit).error);
}
const duplicateAdd = { retCode: 0, result: { dirId: 0, tid: 0, songlist: [{ songId: 97773, songType: 0, existed: 0 }] } };
assert.equal(withReceipt(duplicateAdd).call('playlist.addTracks', playlistEdit), true);
assert.ok(withReceipt(duplicateAdd, 80105).call('playlist.addTracks', playlistEdit).error);
assert.ok(withReceipt(duplicateAdd).call('playlist.removeTracks', playlistEdit).error);
for (const songlist of [[], [{ songId: 7, songType: 0 }], [{ songId: 97773, songType: 5 }], [{}]]) {
  const result = withReceipt({ retCode: 0, result: { dirId: 0, tid: 0, songlist } }).call('playlist.addTracks', playlistEdit);
  assert.equal(result.error, 'INVALID_RESPONSE');
}
for (const [type, key, id] of [['album','v_failedAlbumId','000MkMni19ClKG'], ['album','v_failedAlbumMid','000MkMni19ClKG'],
  ['playlist','v_failedPlaylistId','8044204090']]) for (const saved of [true, false]) {
  const request = { type, id, saved };
  assert.equal(withReceipt({ result: 0, [key]: [], reason: '', order_album_cnt: 12 }).call('collection.save', request), true);
  for (const bad of [{ result: 1, [key]: [] }, { result: 0, [key]: [id] }, { result: 0, [key]: {} }, { [key]: [] }]) {
    assert.ok(withReceipt(bad).call('collection.save', request).error);
  }
}
const bulkIds = Array.from({ length: 100 }, (_, index) => 'Song' + index);
const bulkClient = create(session, null, 2, (request, state) => {
  if (state.stage !== 'playlist-song-details') return privateResponse(request, state);
  const tracks = requestPayload(request).tracks;
  assert.equal(tracks.method, 'CgiGetTrackInfo');
  assert.deepEqual(tracks.param.mids, bulkIds);
  return { code: 0, tracks: { code: 0, data: { tracks: bulkIds.map((mid, index) => ({
    mid, id: index + 1, type: [0,1,5,111,112,113,2][index % 7],
  })).reverse() } } };
});
assert.equal(bulkClient.call('playlist.addTracks', { playlistId: OWN_PLAYLIST_ID, trackIds: bulkIds }), true);
assert.equal(bulkClient.requests.length, 4);
const batchPairs = requestPayload(bulkClient.requests.at(-1)).mutation.param.v_songInfo;
assert.deepEqual(batchPairs.map(pair => pair.songId), bulkIds.map((_, index) => index + 1));
assert.deepEqual(batchPairs.slice(0, 7).map(pair => pair.songType), [0,0,5,111,112,113,1]);
const partialBatch = create(session, null, 2, privateResponse);
assert.equal(partialBatch.call('playlist.removeTracks', { playlistId: OWN_PLAYLIST_ID, trackIds: [trackId, 'Missing'] }).error, 'NOT_FOUND');
assert.ok(!partialBatch.requests.some(isMutationRequest));

const reorderIds = ['AnotherFixture', trackId];
function reorderClient(membership, acknowledgement) {
  return create(session, null, 2, (request, state) => {
    if (state.stage === 'order-membership') {
      const page = requestPayload(request).order0;
      assert.equal(page.param.disstid, Number(OWN_PLAYLIST_ID));
      assert.equal(page.param.song_num, 2);
      return { code: 0, order0: { code: 0, data: membership } };
    }
    if (state.stage === 'order-ack') {
      const write = requestPayload(request).mutation;
      assert.equal(write.method, 'SeqSonglist');
      assert.deepEqual(write.param, { dirId: 7, tid: Number(OWN_PLAYLIST_ID),
        v_songPair: [{ songId: 412, songType: 0 }, { songId: 97773, songType: 0 }] });
      return { code: 0, mutation: { code: 0, data: acknowledgement } };
    }
    return privateResponse(request, state);
  });
}
const orderPage = { ...ownPlaylist.playlist.data, total_song_num: 2,
  songlist: [{ id: 97773, type: 0, mid: trackId }, { id: 412, type: 1, mid: 'AnotherFixture' }] };
const reorder = (client, ids = reorderIds) => client.call('playlist.reorderTracks', { playlistId: OWN_PLAYLIST_ID, trackIds: ids });
assert.equal(reorder(reorderClient(orderPage, { retCode: 0 })), true);
const pagedOrder = create(session, null, 2, (request, state) => {
  if (state.stage === 'owner-list') return { code: 0, data: { ...ownCreated.data, disslist: ownCreated.data.disslist.slice(0, 1) } };
  if (state.stage === 'owner-complete') {
    const payload = requestPayload(request);
    assert.equal(payload.order0.param.disstid, Number(OWN_PLAYLIST_ID));
    const rows = ownCreated.data.disslist.slice(1).map(row => ({ uin: row.uin, dirId: row.dirid, tid: row.tid }));
    return { code: 0, directories: { code: 0, data: { v_playlist: rows, total: rows.length, bFinish: true } },
      order0: { code: 0, data: orderPage } };
  }
  if (state.stage === 'order-ack') return { code: 0, mutation: { code: 0, data: { retCode: 0 } } };
  return privateResponse(request, state);
});
assert.equal(reorder(pagedOrder), true);
assert.equal(pagedOrder.requests.length, 4);
assert.deepEqual(reorder(reorderClient(orderPage, {})), { error: 'UNAVAILABLE' });
for (const [page, ids] of [[{ ...orderPage, total_song_num: 3 }, reorderIds], [orderPage, [trackId, trackId]],
  [{ ...orderPage, dirinfo: { ...orderPage.dirinfo, host_uin: '456789' } }, reorderIds]]) {
  const client = reorderClient(page, {});
  assert.deepEqual(reorder(client, ids), { error: 'UNAVAILABLE' });
  assert.equal(client.requests.length, 3);
}

const canonicalTracks = create({}, null, 2, request => {
  const { param } = requestPayload(request).tracks;
  assert.deepEqual(param.mids, [trackId, 'Missing', 'Duplicate', trackId]);
  return { code: 0, tracks: { code: 0, data: { tracks: [
    { ...fixtures.detail.detail.data.track_info, mid: 'Duplicate' }, fixtures.detail.detail.data.track_info] } } };
});
assert.deepEqual(canonicalTracks.call('catalog.tracks', { trackIds: [trackId, 'Missing', 'Duplicate', trackId] }).map(t => t.trackId),
  [trackId, 'Duplicate', trackId]);
assert.equal(canonicalTracks.requests.length, 1);

const directLink = (url, type, id) => {
  const client = create();
  assert.deepEqual(client.call('links.resolve', { url }), id ? { contentRef: { providerId: 'qqmusic', type, contentId: id } } : null);
  assert.equal(client.requests.length, 0);
};
directLink('https://y.qq.com/n/ryqq/songDetail/' + trackId, 'track', trackId);
directLink('https://i.y.qq.com/n2/m/share/details/taoge.html?id=8044204090', 'playlist', '8044204090');
directLink('https://y.qq.com/n/ryqq/toplist/62', 'playlist', 'chart:62');
directLink('https://y.qq.com.other.example/n/ryqq/songDetail/' + trackId);
directLink('https://i.y.qq.com/n2/m/share/details/taoge.html?id=12&id=34');
const linkedArtist = create({}, null, 2, request => {
  assert.equal(requestPayload(request).detail.param.singerId, 4558);
  return { code: 0, detail: { code: 0, data: { singerMid: '0025NhlN2yWrP4',
    songList: [{ songInfo: { singer: [{ id: 4558, mid: '0025NhlN2yWrP4' }] } }] } } };
});
assert.equal(linkedArtist.call('links.resolve', { url: 'https://y.qq.com/n/ryqq/singer/4558' }).contentRef.contentId, '0025NhlN2yWrP4');
const linkEngine = vm.createContext({});
vm.runInContext(source, linkEngine);
const linkContext = pluginContext(2, {}, {});
const short = linkEngine.sourcePlugin['links.resolve']({ url: 'https://c6.y.qq.com/base/fcgi-bin/u?__=TEST' }, linkContext);
assert.equal(short.request.includeFinalUrl, true);
assert.equal(short.request.headers?.Cookie, undefined);
for (const [url, id] of [['https://y.qq.com/n/ryqq/songDetail/' + trackId, trackId],
  [short.request.url, undefined], ['https://example.org/n/ryqq/songDetail/' + trackId, undefined]]) {
  const resolved = linkEngine.sourcePlugin.onResponse('links.resolve', { status: 200, finalUrl: url }, short.state, linkContext);
  assert.equal(resolved.result?.contentRef?.contentId, id);
}
assert.equal(manifest.apiVersion, 2);
assert.deepEqual(manifest.searchTypes, ['track', 'playlist', 'album', 'artist']);
assert.ok(personal.requests.every(request => request.headers.Cookie === session.cookie));
const rejected104009 = create(session, { code: 0, playback: { code: 104009, data: { retcode: 104009 } } });
assert.deepEqual(rejected104009.call('playback.resolve', { trackId }), { error: 'AUTH_EXPIRED' });
const expiredLibrary = create(session, null, 2, () => ({ code: -1, subcode: -2, data: {} }));
assert.deepEqual(expiredLibrary.call('library.savedPlaylists', { offset: 0, limit: 3 }), { error: 'AUTH_EXPIRED' });
console.log('QQ adapter: API1/2 public catalog, navigation, own-session library, offline mutation contracts, playback guards and credential isolation passed.');

// Published MIT upstream vectors independently validate the production protocol.
const transportVectors = JSON.parse(fs.readFileSync(path.join(root, 'fixtures/transport-vectors.json'), 'utf8'));
for (const vector of transportVectors.sign) assert.ok(signBody(vector.message) === vector.sign, 'Upstream signature vector mismatch');
for (const vector of transportVectors.requests) {
  const bytes = unbase64(vector.requestBase64);
  assert.ok(encryptBody(vector.message, bytes.slice(0, 12)) === vector.requestBase64, 'Upstream AES-GCM vector mismatch');
  const decipher = createDecipheriv('aes-128-gcm', PUBLIC_AG1.aesKey, bytes.slice(0, 12));
  decipher.setAuthTag(bytes.slice(-16));
  assert.ok(Buffer.concat([decipher.update(bytes.slice(12, -16)), decipher.final()]).toString('utf8') === vector.message, 'Independent AES-GCM reference mismatch');
}
for (const vector of transportVectors.responses) assert.ok(decodeHostResponse({ body: '', bodyBase64: vector.responseBase64 }).body === vector.message, 'Upstream response vector mismatch');
for (const message of ['{"code":1000}', '{"code":104009}', '{"code":2001}', '{"code":0,"data":{}}']) {
  assert.deepEqual(decodeHostResponse({ body: '', bodyBase64: Buffer.from(message).toString('base64') }), { body: message });
  assert.deepEqual(decodeHostResponse({ body: message }), { body: message });
}
for (const response of [{ body: '<html>invalid</html>' }, { body: '', bodyBase64: 'bad=' }, { body: '', bodyBase64: '!!!!' }]) {
  assert.deepEqual(decodeHostResponse(response), { error: 'INVALID_RESPONSE' });
}
for (const message of ['plain ASCII', '中文 😀', '\ud800', '\udc00', 'quote " slash \\']) {
  assert.deepEqual(Buffer.from(utf8Bytes(message)), Buffer.from(message, 'utf8'));
  assert.equal(utf8Text(utf8Bytes(message)), Buffer.from(message, 'utf8').toString('utf8'));
}
// Cover strict UTF-8 boundaries, including pairs spanning a decoder block.
const utf8Boundaries = String.fromCodePoint(0, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x10ffff);
for (const message of [utf8Boundaries, 'a'.repeat(4095) + '😀中', '中😀x'.repeat(65536)]) {
  assert.equal(utf8Text(new Uint8Array(Buffer.from(message))), message);
}
for (const bytes of [
  [0x80], [0xbf], [0xc0, 0x80], [0xc1, 0xbf], [0xc2], [0xc2, 0x7f],
  [0xe0, 0x9f, 0xbf], [0xe0, 0xa0], [0xed, 0xa0, 0x80], [0xef, 0xbf],
  [0xf0, 0x8f, 0xbf, 0xbf], [0xf0, 0x90, 0x80], [0xf4, 0x90, 0x80, 0x80],
  [0xf5, 0x80, 0x80, 0x80], [0xff], [0xe2, 0x28, 0xa1],
]) assert.throws(() => utf8Text(new Uint8Array(bytes)), URIError);
// A host-sized Unicode response exercises the shipped binary decoder, not only
// the small upstream vectors. Keep the synthetic content free of account data.
const largePublicBody = JSON.stringify({ code: 0, data: { text: '中😀x'.repeat(65536) } });
const largeResponse = hostResponse({ responseEncoding: 'base64' }, JSON.parse(largePublicBody));
assert.equal(decodeHostResponse(largeResponse).body, largePublicBody);
const random = randomBytes(256);
assert.deepEqual(Buffer.from(unbase64(base64(random))), random);
const plainRequest = { url: 'https://u.y.qq.com/cgi-bin/musicu.fcg', method: 'POST', headers: {}, body: '{"code":0}' };
for (const context of [{}, { secureRandomBase64: '' }, { secureRandomBase64: Buffer.alloc(11).toString('base64') }, { secureRandomBase64: 'invalid' }]) {
  assert.deepEqual(encodeRequest(plainRequest, context), { error: 'UNSUPPORTED' });
}
const boundedContext = { secureRandomBase64: Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString('base64') };
const nonces = new Set();
for (let i = 0; i < 21; i++) {
  const request = encodeRequest(plainRequest, boundedContext);
  assert.equal(request.responseEncoding, 'base64');
  nonces.add(request.body.slice(0, 16));
}
assert.equal(nonces.size, 21);
assert.deepEqual(encodeRequest(plainRequest, boundedContext), { error: 'UNSUPPORTED' });
assert.ok(fs.statSync(path.join(root, 'index.js')).size <= 256 * 1024);
console.log('QQ AG1: independent public SHA-1/AES-GCM/XOR vectors, plain authorization errors, bounded host entropy and binary framing passed.');

// Exercise the shipped callback directly with unencoded QQ authorization failures.
for (const [config, code, expected] of [[{}, 1000, 'AUTH_REQUIRED'], [session, 104009, 'AUTH_EXPIRED']]) {
  const isolated = vm.createContext({});
  vm.runInContext(source, isolated, { timeout: 1000 });
  isolated.context = pluginContext(2, config, {});
  isolated.params = { trackId };
  const pending = JSON.parse(vm.runInContext('JSON.stringify(sourcePlugin["catalog.track"](params, context))', isolated));
  isolated.state = pending.state;
  isolated.response = { status: 200, body: '', bodyBase64: Buffer.from(JSON.stringify({ code })).toString('base64') };
  const result = JSON.parse(vm.runInContext('JSON.stringify(sourcePlugin.onResponse("catalog.track", response, state, context))', isolated));
  assert.ok(result.error === expected, 'Plain QQ authorization errors must retain their authentication meaning');
}

// A global playlist ID is never translated to an account-local directory by public metadata.
const spoofedPublic = structuredClone(publicFixtures.playlist);
spoofedPublic.playlist.data.dirinfo.owndir = 1;
spoofedPublic.playlist.data.dirinfo.dirid = 7;
const publicWithOwnFlag = create(session, null, 2, (request, state) => {
  if (state.stage === 'playlist.get') return spoofedPublic;
  return privateResponse(request, state);
});
const publicMetadata = publicWithOwnFlag.call('playlist.get', { playlistId: '8044204090' });
assert.ok(!publicMetadata.editableActions);
const provenOwn = create(session, null, 2, (request, state) => state.stage === 'playlist.get' ? ownPlaylist : privateResponse(request, state));
assert.deepEqual(provenOwn.call('playlist.get', { playlistId: OWN_PLAYLIST_ID }).editableActions,
  ['update', 'delete', 'addTracks', 'removeTracks', 'reorderTracks']);
assert.equal(provenOwn.requests.length, 3);

function isMutationRequest(request) {
  if (new URL(request.url).hostname !== 'u.y.qq.com') return false;
  return Object.values(requestPayload(request)).some(value => value && typeof value === 'object' &&
    (String(value.module).includes('Write') || value.method === 'cgi_concern_user_v2'));
}
const ownershipCases = [
  ['missing profile owner', (p, _) => { delete p.data.creator.encrypt_uin; }],
  ['wrong profile owner', (p, _) => { p.data.creator.uin = '654321'; }],
  ['redacted profile/list identity mismatch', (p, _) => { p.data.creator.uin = 0; p.data.creator.encrypt_uin = 'profile-owner-B'; }],
  ['malformed profile owner', (p, _) => { p.data.creator.uin = false; }],
  ['malformed redacted profile owner', (p, _) => { p.data.creator.uin = '00'; }],
  ['empty encrypted profile owner', (p, _) => { p.data.creator.uin = 0; p.data.creator.encrypt_uin = ''; }],
  ['whitespace encrypted profile owner', (p, _) => { p.data.creator.uin = 0; p.data.creator.encrypt_uin = ' '; }],
  ['missing list owner', (_, list) => { delete list.data.encrypt_uin; }],
  ['wrong encrypted list owner', (_, list) => { list.data.encrypt_uin = 'another-fixture-owner'; }],
  ['wrong numeric list owner', (_, list) => { list.data.hostuin = '654321'; }],
  ['same directory under another global ID', (_, list) => { list.data.disslist[1].tid = 8877665544; }],
  ['duplicate global ID', (_, list) => { list.data.disslist[2].tid = Number(OWN_PLAYLIST_ID); }],
  ['ambiguous directory', (_, list) => { list.data.disslist[2].dirid = 7; }],
  ['incomplete own catalog', (_, list) => { list.data.totoal = 1001; }],
  ['missing complete count', (_, list) => { delete list.data.totoal; }],
  ['wrong row creator', (_, list) => { list.data.disslist[1].uin = '654321'; }],
  ['system directory', (_, list) => { list.data.disslist[1].dirid = 201; }],
  ['boolean directory', (_, list) => { list.data.disslist[1].dirid = true; }],
];
for (const [label, change] of ownershipCases) {
  const p = structuredClone(profile), list = structuredClone(ownCreated);
  change(p, list);
  const denied = create(session, null, 2, (_, state) => {
    if (state.stage === 'owner-profile') return p;
    if (state.stage === 'owner-list') return list;
    if (state.stage === 'owner-complete') return { code: 0, directories: { code: 0, data: { bFinish: false } } };
    throw new Error('Ownership rejection must occur before any mutation');
  });
  assert.ok(denied.call('playlist.delete', { playlistId: OWN_PLAYLIST_ID }).error === 'UNSUPPORTED', label);
  assert.ok(denied.requests.every(request => !isMutationRequest(request)), label);
}
// Privacy-redacted numeric identities are valid only through the authenticated
// self-profile route, with matching encrypted ownership on the created catalog.
for (const numericUin of [undefined, 0, '0']) {
  const redactedProfile = structuredClone(profile);
  if (numericUin === undefined) delete redactedProfile.data.creator.uin;
  else redactedProfile.data.creator.uin = numericUin;
  const privacy = create(session, null, 2, (request, state) =>
    ['account', 'liked-profile', 'owner-profile'].includes(state.stage) ? redactedProfile : privateResponse(request, state));
  assert.equal(privacy.call('account.get', {}).accountId, 'enc:' + OWNER_ENCRYPTED_UIN);
  assert.equal(privacy.call('library.likedTracks', { offset: 0, limit: 3 }).items[0].type, 'track');
  assert.deepEqual(privacy.call('library.createdPlaylists', { offset: 0, limit: 3 }).items[0].playlist.editableActions,
    ['update', 'delete', 'addTracks', 'removeTracks', 'reorderTracks']);
  const before = privacy.requests.length;
  assert.equal(privacy.call('playlist.delete', { playlistId: OWN_PLAYLIST_ID }), true);
  assert.equal(privacy.requests.length - before, 3);
}
for (const bad of [null, false, true, {}, [], '', '00', 'o0', -1, 1.5, '654321']) {
  const malformed = structuredClone(profile); malformed.data.creator.uin = bad;
  const rejected = create(session, null, 2, () => malformed);
  assert.deepEqual(rejected.call('account.get', {}), { error: 'INVALID_RESPONSE' });
}
for (const bad of [undefined, '', ' ', 'bad\nidentity', {}, 0]) {
  const malformed = structuredClone(profile); malformed.data.creator.uin = 0; malformed.data.creator.encrypt_uin = bad;
  assert.deepEqual(create(session, null, 2, () => malformed).call('account.get', {}), { error: 'INVALID_RESPONSE' });
}
for (const replacement of ['uin=o654321; qqmusic_key=other-fixture-key', 'uin=o123456; qqmusic_key=rotated-fixture-key']) {
  const movingSession = { ...session };
  const denied = create(movingSession, null, 2, (_, state) => {
    if (state.stage === 'owner-profile') { movingSession.cookie = replacement; return profile; }
    throw new Error('A changed session must not continue ownership verification');
  });
  assert.ok(denied.call('playlist.delete', { playlistId: OWN_PLAYLIST_ID }).error === 'AUTH_EXPIRED');
  assert.equal(denied.requests.length, 1);
}
const wrongDetail = structuredClone(ownPlaylist);
wrongDetail.playlist.data.dirinfo.encrypt_uin = 'another-fixture-owner';
const deniedUpdate = create(session, null, 2, (request, state) => state.stage === 'owned-update-detail' ? wrongDetail : privateResponse(request, state));
assert.ok(deniedUpdate.call('playlist.update', { playlistId: OWN_PLAYLIST_ID, title: 'New title' }).error === 'UNSUPPORTED');
assert.ok(deniedUpdate.requests.every(request => !isMutationRequest(request)));

// Status-only endpoints use an explicit child success code. Result-bearing endpoints also need result=0.
const saveParams = { type: 'artist', id: '0025NhlN2yWrP4', saved: true };
for (const payload of [
  { code: 0, collection: { code: 0 } },
  { code: '0', collection: { code: '0', data: {} } },
  { code: 0, collection: { code: 0, data: { result: 0 } } },
  { code: 0, collection: { code: 0, data: { result: '0' } } },
]) assert.equal(create(session, null, 2, () => payload).call('collection.save', saveParams), true);
for (const value of ['1', '-1', 1, -1]) {
  const result = create(session, null, 2, () => ({ code: 0, collection: { code: 0, data: { result: value } } })).call('collection.save', saveParams);
  assert.ok(result.error === 'UNAVAILABLE', 'A nonzero result cannot confirm a write');
}
for (const value of [null, false, true, {}, [], '', '00', '-0', '0.0', '0e0', 'NaN']) {
  const result = create(session, null, 2, () => ({ code: 0, collection: { code: 0, data: { result: value } } })).call('collection.save', saveParams);
  assert.ok(result.error === 'INVALID_RESPONSE', 'An unknown result cannot confirm a write');
}
for (const payload of [
  { collection: { code: 0, data: {} } },
  { code: 0, collection: {} },
  { code: 0, collection: { data: { result: 0 } } },
  { code: 0, collection: { code: null, data: {} } },
  { code: 0, collection: { code: 'not-a-code', data: {} } },
  { code: 0, collection: { code: false, data: {} } },
  { code: 0, collection: { code: 0, data: { unknown: true } } },
  { code: 0, collection: { code: 0, data: [] } },
  { code: 0, collection: { code: 0, data: null } },
]) assert.ok(create(session, null, 2, () => payload).call('collection.save', saveParams).error === 'INVALID_RESPONSE');
for (const result of [{}, { tid: 0, dirId: 7 }, { tid: OWN_PLAYLIST_ID, dirId: 201 },
  { tid: OWN_PLAYLIST_ID, dirId: true }, { tid: OWN_PLAYLIST_ID, dirId: 7, unknown: true }, 0, '0']) {
  const output = create(session, null, 2, () => ({ code: 0, mutation: { code: 0, data: { result } } }))
    .call('playlist.create', { title: 'Fixture create' });
  assert.ok(output.error === 'INVALID_RESPONSE', 'Create must return its real playlist and editable directory IDs');
}
for (const operation of ['playlist.delete', 'collection.save']) {
  const params = operation === 'playlist.delete' ? { playlistId: OWN_PLAYLIST_ID } : { type: 'album', id: '000LFWfZ3G7QtG', saved: true };
  for (const result of [0, '0']) {
    const valid = create(session, null, 2, (request, state) => state.stage === 'mutation'
      ? { code: 0, [state.key]: { code: 0, data: { result } } } : privateResponse(request, state));
    assert.equal(valid.call(operation, params), true);
  }
  const missing = create(session, null, 2, (request, state) => state.stage === 'mutation'
    ? { code: 0, [state.key]: { code: 0, data: {} } } : privateResponse(request, state));
  assert.ok(missing.call(operation, params).error === 'INVALID_RESPONSE');
}
console.log('QQ ownership and writes: current-session unique directory proof and strict endpoint success schemas passed offline.');

// System targets remain noneditable even when a malformed list repeats their global ID.
const duplicateSystemId = structuredClone(ownCreated);
duplicateSystemId.data.disslist[1].tid = duplicateSystemId.data.disslist[0].tid;
const systemCollision = create(session, null, 2, (_, state) => state.stage === 'owner-profile' ? profile : duplicateSystemId);
assert.ok(systemCollision.call('playlist.delete', { playlistId: '123' }).error === 'UNSUPPORTED');
assert.ok(systemCollision.requests.every(request => !isMutationRequest(request)));

// Small search pages still fetch a supported backend page, then consume only visible positions.
for (const type of ['track', 'playlist', 'album', 'artist']) for (const authenticated of [false, true]) {
  const rows = Array.from({ length: 47 }, (_, index) => type === 'track' ? { ...fixtures.detail.detail.data.track_info, mid: 'Track' + index, title: 'Track ' + index } :
    type === 'playlist' ? { dissid: String(7000000000 + index), dissname: 'Playlist ' + index } :
    type === 'album' ? { albummid: 'Album' + index, name: 'Album ' + index } : { singerMID: 'Artist' + index, singerName: 'Artist ' + index });
  const key = (authenticated ? { track: 'song', playlist: 'songlist', album: 'album', artist: 'singer' } :
    { track: 'item_song', playlist: 'item_songlist', album: 'item_album', artist: 'singer' })[type];
  const pages = create(authenticated ? session : {}, null, 2, request => {
    const payload = requestPayload(request).request, params = payload.param;
    assert.equal(payload.method, authenticated ? 'DoSearchForQQMusicDesktop' : 'DoSearchForQQMusicLite');
    assert.ok(params.num_per_page >= 20);
    assert.match(params.searchid, /^\d+$/);
    assert.equal(request.headers.Cookie, authenticated ? session.cookie : undefined);
    if (authenticated) assert.equal(params.remoteplace, 'yqq.yqq.yqq');
    const start = (params.page_num - 1) * params.num_per_page;
    const list = rows.slice(start, start + params.num_per_page);
    return { code: 0, request: { code: 0, data: { body: { [key]: authenticated ? { list } : list }, meta: { sum: rows.length } } } };
  });
  let cursor; const found = [];
  do {
    const result = pages.call('catalog.search', { query: 'Fixture', type, offset: found.length, limit: 3, cursor });
    assert.ok(!result.error);
    found.push(...result.items.map(value => value[type][{ track: 'trackId', playlist: 'playlistId', album: 'albumId', artist: 'artistId' }[type]]));
    cursor = result.hasMore ? result.nextCursor : undefined;
  } while (cursor);
  assert.equal(found.length, rows.length);
  assert.equal(new Set(found).size, rows.length);
  assert.deepEqual(found, rows.map(value => type === 'track' ? value.mid : type === 'playlist' ? value.dissid : type === 'album' ? value.albummid : value.singerMID));
  const tiny = pages.call('catalog.search', { query: 'Fixture', type, offset: 19, limit: 1 });
  assert.equal(tiny.items.length, 1);
  assert.equal(tiny.nextCursor, '20');
}
console.log('QQ small search pages: supported backend size, cross-page offsets and unique complete results passed offline.');

const suggestionParams = { feature: 'discovery', action: 'searchSuggestions', parameters: { query: '  周杰伦&start=1  ' } };
const suggestions = create(session, null, 2, request => {
  const url = new URL(request.url);
  assert.equal(url.origin + url.pathname, 'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg');
  assert.equal(url.searchParams.get('key'), '周杰伦&start=1');
  assert.equal(url.searchParams.has('start'), false);
  assert.equal(request.headers.Cookie, undefined);
  assert.equal(request.errorResponse, true);
  return { code: 0, data: {
    song: { itemlist: [{ mid: trackId, name: '晴天' }, { mid: trackId, name: 'duplicate' }] },
    singer: { itemlist: [{ mid: '0025NhlN2yWrP4', name: '周杰伦' }, { mid: 'bad/id', name: 'malformed' }] },
    album: { itemlist: [{ mid: '0024bjiL2aocxT', name: 'A &amp; B' }] },
    mv: { itemlist: [{ mid: '00061J2t0b0PPW', name: 'unsupported' }] },
  } };
});
assert.deepEqual(suggestions.call('feature.invoke', suggestionParams), { items: [
  { id: trackId, type: 'track', name: '晴天' },
  { id: '0025NhlN2yWrP4', type: 'artist', name: '周杰伦' },
  { id: '0024bjiL2aocxT', type: 'album', name: 'A & B' },
] });
assert.deepEqual(suggestions.storageSnapshot(), {});
assert.ok(manifest.concurrentReadFeatures.discovery.includes('searchSuggestions'));
const suggestionsFallback = create(session, null, 2, (request, state) => {
  assert.equal(request.headers.Cookie, undefined);
  if (state.stage === 'suggestions') return { code: 2001 };
  assert.equal(requestPayload(request).request.method, 'DoSearchForQQMusicLite');
  return fixtures.search;
});
assert.deepEqual(suggestionsFallback.call('feature.invoke', suggestionParams).items[0], { id: trackId, type: 'track', name: '晴天' });
assert.equal(suggestionsFallback.requests.length, 2);
assert.deepEqual(suggestionsFallback.storageSnapshot(), {});

// A desktop failure/empty gate gets one Lite route, within the same host-hop budget.
for (const desktop of [
  { code: 0, request: { code: 0, data: { body: { song: { list: [] } }, meta: { sum: 0 } } } },
  { code: 0, request: { code: 1000 } },
  { code: 0, request: { code: 2001 } },
]) {
  const fallback = create(session, null, 2, (request, state) => {
    assert.equal(request.headers.Cookie, state.searchTransport === 'desktop' ? session.cookie : undefined);
    return state.searchTransport === 'desktop' ? desktop : fixtures.search;
  });
  assert.equal(fallback.call('catalog.search', { query: 'Fixture', type: 'track', offset: 0, limit: 3 }).items[0].type, 'track');
  assert.equal(fallback.requests.length, 2);
  assert.equal(requestPayload(fallback.requests[1]).request.method, 'DoSearchForQQMusicLite');
}
const failedCorroboration = create(session, null, 2, (_, state) => state.searchTransport === 'desktop' ?
  { code: 0, request: { code: 0, data: { body: { song: { list: [] } }, meta: { sum: 0 } } } } :
  { code: 0, request: { code: 2001 } });
assert.deepEqual(failedCorroboration.call('catalog.search', { query: 'Fixture', type: 'track', offset: 0, limit: 3 }), { error: 'UNAVAILABLE' });
assert.equal(failedCorroboration.requests.length, 3);
for (const config of [{}, session]) {
  const mobileSearch = create(config, null, 2, (request, state) => {
    if (state.searchTransport === 'desktop') return { code: 0, request: { code: 1000 } };
    assert.equal(request.headers.Cookie, undefined);
    if (state.searchTransport === 'lite') return { code: 0, request: { code: 2001 } };
    const call = requestPayload(request).request;
    assert.equal(call.method, 'DoSearchForQQMusicMobile');
    assert.equal(call.param.query, '晴天');
    assert.equal(call.param.page_num, 1);
    return fixtures.search;
  });
  const result = mobileSearch.call('catalog.search', { query: '晴天', type: 'track', offset: 0, limit: 1 });
  assert.equal(result.items[0].track.trackId, trackId);
  assert.equal(result.nextCursor, '1');
  assert.equal(mobileSearch.requests.length, config.cookie ? 3 : 2);
}
const partialBudget = create(session, null, 2, (request, state) => {
  if (state.searchTransport === 'desktop') return { code: 0, request: { code: 1000 } };
  const params = requestPayload(request).request.param;
  const list = Array.from({ length: params.num_per_page }, (_, index) => index === 0 ?
    { ...fixtures.detail.detail.data.track_info, mid: 'Budget' + params.page_num } : {});
  return { code: 0, request: { code: 0, data: { body: { item_song: list }, meta: { sum: 200 } } } };
});
const partialSearch = partialBudget.call('catalog.search', { query: 'Fixture', type: 'track', offset: 0, limit: 4 });
assert.equal(partialBudget.requests.length, 4);
assert.equal(partialSearch.items.length, 3);
assert.equal(partialSearch.hasMore, true);
assert.equal(partialSearch.nextCursor, '60');
console.log('QQ search transports: official authenticated Desktop schemas and bounded anonymous Lite corroboration passed offline.');

// New successful QQ acknowledgement fields must be corroborated, not accepted blindly.
for (const liked of [true, false]) for (const acknowledgement of [
  { result: 0, song_count: 1 }, { accepted: true }, { result: { applied: true } },
]) {
  const verified = create(session, null, 2, (request, state) => {
    if (state.stage === 'mutation') return { code: 0, mutation: { code: 0, data: acknowledgement } };
    if (state.stage === 'like-verified') return { code: 0, liked: { code: 0, data: { m_fan: { [trackId]: liked ? 1 : 0 } } } };
    return privateResponse(request, state);
  });
  assert.equal(verified.call('track.like', { trackId, liked }), true);
  assert.equal(verified.requests.length, 3);
  assert.equal(requestPayload(verified.requests.at(-1)).liked.method, 'IsSongFanByMid');
}
for (const liked of [true, false]) {
  const unchanged = create(session, null, 2, (request, state) => {
    if (state.stage === 'mutation') return { code: 0, mutation: { code: 0, data: { unknownAck: true } } };
    if (state.stage === 'like-verified') return { code: 0, liked: { code: 0, data: { m_fan: { [trackId]: liked ? 0 : 1 } } } };
    return privateResponse(request, state);
  });
  assert.deepEqual(unchanged.call('track.like', { trackId, liked }), { error: 'UNAVAILABLE' });
}
for (const response of [{ m_fan: {} }, { m_fan: { [trackId]: 'unknown' } }, {}]) {
  const malformed = create(session, null, 2, (request, state) => {
    if (state.stage === 'mutation') return { code: 0, mutation: { code: 0, data: { unknownAck: true } } };
    if (state.stage === 'like-verified') return { code: 0, liked: { code: 0, data: response } };
    return privateResponse(request, state);
  });
  assert.deepEqual(malformed.call('track.like', { trackId, liked: true }), { error: 'INVALID_RESPONSE' });
}
console.log('QQ favorite acknowledgements: ambiguous successful writes require an exact canonical readback.');

// Batch favorite reads publish only complete, requested canonical states.
const favoriteIds = [trackId, 'BatchSong2'];
const batchLikes = create(session, null, 2, request => {
  assert.deepEqual(requestPayload(request).liked.param.v_songMid, favoriteIds);
  return { code: 0, liked: { code: 0, data: { m_fan: { [trackId]: '1', BatchSong2: 0 } } } };
});
assert.deepEqual(batchLikes.call('track.liked', { trackIds: favoriteIds }), { items: [{ trackId, liked: true }, { trackId: 'BatchSong2', liked: false }] });
for (const flags of [{ [trackId]: 1 }, { [trackId]: 1, BatchSong2: 'unknown' }, { [trackId]: 1, OtherSong: 0 }]) {
  const badBatch = create(session, null, 2, () => ({ code: 0, liked: { code: 0, data: { m_fan: flags } } }));
  assert.deepEqual(badBatch.call('track.liked', { trackIds: favoriteIds }), { error: 'INVALID_RESPONSE' });
}
for (const options of [{ privacy: 'false' }, { type: 'VIDEO' }, { type: 'SHARED' }]) {
  const unsupported = create(session, null, 2);
  assert.deepEqual(unsupported.call('playlist.create', { title: 'Fixture', ...options }), { error: 'UNSUPPORTED' });
  assert.equal(unsupported.requests.length, 0);
}
console.log('QQ favorite batch reads and playlist privacy: complete states and unsupported options enforced offline.');

// App QR authentication commits issued credentials only after an authenticated own-profile read.
const loginCall = (client, action, parameters = {}) => client.call('feature.invoke', { feature: 'login', action, parameters });
const qrId = 'fixture-app-qr_1';
const qrPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0FkAAAAASUVORK5CYII=';
const approvedQr = { musicId: '123456', token: 'fixture-scan-token', qrcodeId: qrId };
const issuedSession = { musicId: '123456', musicKey: 'Q_H_fixture-music-key', loginType: 2 };
const appCookie = 'uin=123456; qqmusic_uin=123456; qqmusic_key=Q_H_fixture-music-key; qm_keyst=Q_H_fixture-music-key';
const cgiEnvelope = data => ({ code: 0, req_0: { code: 0, data } });
function appLoginFixture(request, state) {
  if (state.stage === 'app-login-profile') {
    assert.equal(request.headers.Cookie, appCookie);
    assert.equal(new URL(request.url).searchParams.get('userid'), '0');
    assert.equal(new URL(request.url).searchParams.get('loginUin'), '123456');
    return profile;
  }
  if (request.method === 'GET') return privateResponse(request, state);
  const payload = requestPayload(request);
  const method = payload.req_0?.method;
  if (method === 'GetSession') return cgiEnvelope({ session: { uid: '123456789', sid: 'fixture-android-sid' } });
  if (method === 'CreateQRCode') {
    assert.equal(payload.req_0.module, 'music.login.LoginServer');
    assert.equal(Number(payload.comm.ct), 23);
    assert.equal(Number(payload.comm.cv), 0);
    assert.equal(payload.req_0.param.tmeAppID, 'qqmusic');
    return cgiEnvelope({ qrcodeID: qrId, qrcode: 'data:image/png;base64,' + qrPng });
  }
  if (method === 'Login') {
    assert.equal(payload.req_0.module, 'music.login.LoginServer');
    assert.deepEqual(payload.req_0.param, { musicid: 123456, qrCodeID: qrId, token: approvedQr.token });
    assert.equal(Number(payload.comm.tmeLoginType), 6);
    assert.equal(payload.comm.authst, undefined);
    return cgiEnvelope({ musicid: 123456, str_musicid: '123456', musickey: issuedSession.musicKey, loginType: 2 });
  }
  return privateResponse(request, state);
}
function completeApp(client, start, effect = { ok: true, result: approvedQr }) {
  return loginCall(client, 'appQrLogin', { $continuation: { state: start.continuation, token: 'host-owned-token', effect } });
}
for (const nick of ['\u00a0'.repeat(3), '\u3000', '\u200b', '\u202f', '\u200d', '  小明  ']) {
  const withNick = { ...profile, data: { ...profile.data, creator: { ...profile.data.creator, nick } } };
  const mobile = create({}, null, 2, (request, state) =>
    state.stage === 'app-login-profile' ? withNick : appLoginFixture(request, state));
  const signedIn = completeApp(mobile, loginCall(mobile, 'appQrLogin'));
  assert.equal(signedIn.authenticated, true);
  assert.equal(signedIn.displayName, nick);
  assert.deepEqual(JSON.parse(mobile.storageSnapshot().appSession), issuedSession);
  const library = create(session, null, 2, (request, state) =>
    ['account', 'liked-profile', 'import-cookie-profile'].includes(state.stage) ? withNick : privateResponse(request, state));
  assert.equal(library.call('account.get', {}).displayName, nick);
  assert.equal(library.call('library.likedTracks', { offset: 0, limit: 30, metadataOnly: true, metadataLimit: 1 }).playlistId, '99887766');
  assert.equal(loginCall(library, 'importCookie', { cookie: session.cookie }).authenticated, true);
}
for (const nick of ['', '   ', '\t\n\v\f\r ', 'a\u0000b', null]) {
  const mobile = create({}, null, 2, (request, state) => state.stage === 'app-login-profile' ?
    { ...profile, data: { ...profile.data, creator: { ...profile.data.creator, nick } } } : appLoginFixture(request, state));
  assert.deepEqual(completeApp(mobile, loginCall(mobile, 'appQrLogin')), { error: 'INVALID_RESPONSE' });
  assert.deepEqual(mobile.storageSnapshot(), {});
}

const manualConfig = { ...session };
const appLogin = create(manualConfig, null, 2, appLoginFixture);
assert.deepEqual(loginCall(appLogin, 'sessionState'), { authenticated: true, kind: 'web' });
assert.equal(loginCall(appLogin, 'webLogin').hostEffect.type, 'web.auth');
assert.equal(loginCall(appLogin, 'wechatWebLogin').hostEffect.type, 'web.auth');
const appStart = loginCall(appLogin, 'appQrLogin', { url: 'https://untrusted.example/' });
assert.deepEqual(appStart.hostEffect, { type: 'sdk.call', parameters: {
  name: 'qqmusic.qrLogin', arguments: { qrcodeId: qrId, imageBase64: qrPng },
} });
assert.deepEqual(appLogin.storageSnapshot(), {});
assert.ok(appLogin.requests.every(request => !request.headers.Cookie));
assert.deepEqual(completeApp(appLogin, appStart), { authenticated: true, accountId: 'enc:' + OWNER_ENCRYPTED_UIN,
  displayName: 'Fixture account', avatarUrl: 'https://q.qlogo.cn/fixture' });
assert.deepEqual(JSON.parse(appLogin.storageSnapshot().appSession), issuedSession);
assert.equal(appLogin.storageSnapshot().cookie, '');
assert.match(appLogin.storageSnapshot().manualCookieTag, /^[a-f0-9]{40}$/);
assert.deepEqual(loginCall(appLogin, 'sessionState'), { authenticated: true, kind: 'mobile' });
for (const liked of [true, false]) {
  const mobile = create(manualConfig, null, 2, (request, state) => {
    if (state.stage === 'like-detail') return privateResponse(request, state);
    const { req_0: call, comm } = requestPayload(request);
    if (call.method === 'GetSession') return cgiEnvelope({ session: { uid: '123456789', sid: 'fixture-android-sid' } });
    assert.equal(request.headers.Cookie, undefined);
    assert.equal(comm.qq, issuedSession.musicId);
    assert.equal(comm.tmeLoginType, '2');
    assert.equal(call.method, liked ? 'AddSonglist' : 'DelSonglist');
    assert.deepEqual(call.param, { dirId: 201, tid: 99887766, bFmtUtf8: true, v_songInfo: [{ songId: 97773, songType: 0 }] });
    return cgiEnvelope({ retCode: 0, result: { dirId: 201, tid: 99887766, songlist: [] } });
  }, appLogin.storageSnapshot(), nativePlaybackDevice);
  assert.equal(mobile.call('track.like', { trackId, liked }), true);
  assert.equal(mobile.requests.length, 3);
  assert.equal(mobile.requests.filter(isMutationRequest).length, 1);
}
assert.equal(appLogin.call('account.get', {}).accountId, 'enc:' + OWNER_ENCRYPTED_UIN);
assert.equal(appLogin.requests.at(-1).headers.Cookie, appCookie);
assert.equal(appLogin.call('library.likedTracks', { offset: 0, limit: 3 }).items.length, 3);
assert.ok(appLogin.requests.slice(-2).every(request => request.headers.Cookie === appCookie));
assert.equal(loginCall(appLogin, 'logout'), true);
assert.ok(!Object.hasOwn(appLogin.storageSnapshot(), 'appSession'));
assert.deepEqual(loginCall(appLogin, 'sessionState'), { authenticated: false, kind: null });
assert.equal(appLogin.call('account.get', {}), null);
manualConfig.cookie = 'uin=o123456; qqmusic_key=renewed-manual-key';
assert.deepEqual(loginCall(appLogin, 'sessionState'), { authenticated: true, kind: 'web' });
assert.equal(appLogin.call('account.get', {}).accountId, 'enc:' + OWNER_ENCRYPTED_UIN);
assert.equal(appLogin.requests.at(-1).headers.Cookie, manualConfig.cookie);

const legacyStorage = { cookie: session.cookie, manualCookieTag: createHash('sha1').update('').digest('hex') };
const legacy = create({}, null, 2, appLoginFixture, legacyStorage);
assert.deepEqual(loginCall(legacy, 'sessionState'), { authenticated: true, kind: 'web' });
const replacementStart = loginCall(legacy, 'appQrLogin');
const previousRequests = legacy.requests.length;
assert.deepEqual(completeApp(legacy, replacementStart, { ok: false, code: 'CANCELLED' }), { status: 'cancelled' });
for (const code of ['NETWORK', 'PLUGIN', 'PERMISSION_DENIED', 'UNSUPPORTED', 'TIMEOUT']) {
  assert.deepEqual(completeApp(legacy, replacementStart, { ok: false, code }), { error: code });
}
for (const result of [
  { ...approvedQr, qrcodeId: 'different-qr' },
  { ...approvedQr, musicId: '1e6' },
  { ...approvedQr, token: 'invalid; injected=value' },
]) assert.deepEqual(completeApp(legacy, replacementStart, { ok: true, result }), { error: 'INVALID_RESPONSE' });
assert.equal(legacy.requests.length, previousRequests);
assert.deepEqual(legacy.storageSnapshot(), legacyStorage);

for (const stage of ['app-login-exchange', 'app-login-profile']) {
  const rejected = create({}, null, 2, (request, state) => {
    if (state.stage !== stage) return appLoginFixture(request, state);
    return stage === 'app-login-exchange' ? cgiEnvelope({ musicid: 999999, musickey: 'Q_H_other-account' }) :
      { ...profile, data: { ...profile.data, creator: { ...profile.data.creator, uin: '999999' } } };
  }, legacyStorage);
  assert.deepEqual(completeApp(rejected, loginCall(rejected, 'appQrLogin')), { error: 'INVALID_RESPONSE' });
  assert.deepEqual(rejected.storageSnapshot(), legacyStorage);
}
const invalidQr = create({}, null, 2, (request, state) =>
  requestPayload(request).req_0.method === 'CreateQRCode' ?
    cgiEnvelope({ qrcodeID: qrId, qrcode: 'data:text/html;base64,' + qrPng }) : appLoginFixture(request, state),
  legacyStorage);
assert.deepEqual(loginCall(invalidQr, 'appQrLogin'), { error: 'INVALID_RESPONSE' });
assert.deepEqual(invalidQr.storageSnapshot(), legacyStorage);
const longMusicId = '1234567890123456789';
const appWechat = create({}, null, 2, (request, state) => {
  if (state.stage === 'app-login-profile') {
    assert.equal(new URL(request.url).searchParams.get('loginUin'), longMusicId);
    return { ...profile, data: { ...profile.data, creator: { ...profile.data.creator, uin: longMusicId } } };
  }
  if (state.stage === 'app-login-exchange' && requestPayload(request).req_0.method === 'Login') {
    return cgiEnvelope({ str_musicid: longMusicId, musickey: 'W_X_fixture-app-key' });
  }
  return appLoginFixture(request, state);
});
assert.equal(completeApp(appWechat, loginCall(appWechat, 'appQrLogin'), {
  ok: true, result: { ...approvedQr, musicId: longMusicId },
}).authenticated, true);
assert.deepEqual(JSON.parse(appWechat.storageSnapshot().appSession), {
  musicId: longMusicId, musicKey: 'W_X_fixture-app-key', loginType: 1,
});
const changingConfig = { ...session };
const staleLogin = create(changingConfig, null, 2, appLoginFixture);
const staleStart = loginCall(staleLogin, 'appQrLogin');
changingConfig.cookie = 'uin=o654321; qqmusic_key=other-account';
assert.deepEqual(completeApp(staleLogin, staleStart), { error: 'AUTH_EXPIRED' });
assert.deepEqual(staleLogin.storageSnapshot(), {});
const expiredLogin = create({}, null, 2, appLoginFixture);
const expiredStart = loginCall(expiredLogin, 'appQrLogin');
expiredLogin.advanceClock(5 * 60 * 1000 + 1);
assert.deepEqual(completeApp(expiredLogin, expiredStart), { error: 'AUTH_EXPIRED' });
assert.deepEqual(expiredLogin.storageSnapshot(), {});
assert.deepEqual(manifest.features.login, ['appQrLogin', 'sessionState', 'logout', 'importCookie', 'exportSession', 'webLogin', 'wechatWebLogin']);
assert.deepEqual(manifest.sessionKeys, ['cookie', 'manualCookieTag', 'appSession']);
assert.deepEqual(manifest.sessionCookieNames.cookie, ['uin', 'p_uin', 'wxuin', 'wxopenid', 'qqmusic_uin', 'qqmusic_key', 'qm_keyst', 'p_skey', 'skey', 'p_lskey', 'lskey', 'login_type', 'qqmusic_guid']);
assert.deepEqual(manifest.permissions.effects, ['sdk.call', 'web.auth']);
assert.deepEqual(manifest.permissions.nativeSdks, ['qqmusic.qrLogin']);
assert.ok(manifest.featureRoutes.includes('account/login'));
assert.deepEqual(manifest.concurrentReadFeatures.login, ['sessionState']);
console.log('QQ app authentication: bounded QR, verified identity, atomic session replacement, legacy cookies and cancellation passed offline.');

const recentInput = { feature: 'stats', action: 'recentSongs', parameters: { limit: 120 } };
const historySong = fixtures.detail.detail.data.track_info;
const historySeconds = 1796218221;
const historyStorage = { guid: '1234567890' };
const recentFixture = data => ({ code: 0, recent: { code: 0, data } });
const recentClient = create(session, null, 2, request => {
  assert.deepEqual(requestPayload(request).recent, { module: 'music.musicasset.PlayRecentlyRead', method: 'GetPlayRecentlyInfo',
    param: { requestCnt: 100, type: 2, updateTime: 0, lastTime: 0 } });
  return recentFixture({ code: 0, data: { songList: [
    { track: historySong, lastTime: historySeconds }, { track: historySong }, {},
    { track: { ...historySong, mid: 'other', singer: [{ name: 'A' }, ...historySong.singer] }, lastTime: (historySeconds - 2) * 1000 }
  ] } });
});
const recentTracks = recentClient.call('feature.invoke', recentInput);
assert.equal(recentTracks.length, 2);
assert.deepEqual(recentTracks[0], {
  id: trackId, name: '晴天', artists: ['周杰伦'], artistIds: ['0025NhlN2yWrP4'], album: '叶惠美', albumId: '000MkMni19ClKG',
  durationMs: 269000, coverUrl: 'https://y.gtimg.cn/music/photo_new/T002R300x300M000000MkMni19ClKG_5.jpg', playedAt: historySeconds * 1000
});
assert.equal(recentTracks[1].playedAt, (historySeconds - 2) * 1000);
assert.ok(!Object.hasOwn(recentTracks[1], 'artistIds'));
assert.deepEqual(recentClient.storageSnapshot(), {});
for (const [data, expected] of [
  [{ code: 0, data: { songList: [] } }, []], [{ code: 1000 }, { error: 'AUTH_EXPIRED' }],
  [{ code: 0, data: {} }, { error: 'INVALID_RESPONSE' }]
]) assert.deepEqual(create(session, null, 2, () => recentFixture(data)).call('feature.invoke', recentInput), expected);

const durationInput = { feature: 'history', action: 'recordPlaybackDuration',
  parameters: { songId: trackId, endedAtMs: historySeconds * 1000 + 123, playedDurationMs: 14230, timeSeconds: 999 } };
const reportFixture = (ret, request, state) => {
  if (state.stage === 'history-track') return fixtures.detail;
  if (state.stage === 'history-cloud') {
    assert.deepEqual(requestPayload(request).history, { module: 'music.musicasset.PlayRecentlyWrite', method: 'ReportPlayRecentlyInfo',
      param: { data: [{ id: String(historySong.id), type: 2, lastTime: historySeconds, listenCnt: 1, auxillaryID: String(historySong.album.id) }] } });
    assert.equal(request.headers.Cookie, session.cookie);
    return { code: 0, history: { code: 0, data: { ret } } };
  }
  assert.equal(state.stage, 'history-listening');
  const url = new URL(request.url);
  assert.equal(url.origin + url.pathname, 'https://stat6.y.qq.com/pc/fcgi-bin/cgi_music_webreport.fcg');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    Count: '1', Fqq: '123456', Fguid: historyStorage.guid, Ffromtag1: '10050', Ffromtag2: String(historySong.id),
    Fsong_id: String(historySong.id), Fplay_time: '14', Fstart_time: String(historySeconds), Ftype: '3', Fversion: '1', Fid1: '0'
  });
  assert.equal(request.headers.Cookie, undefined);
  return {};
};
for (const [ret, expected, requests] of [
  [0, true, 3], [1, { error: 'UNAVAILABLE' }, 3], [undefined, { error: 'INVALID_RESPONSE' }, 3],
  [1000, { error: 'AUTH_EXPIRED' }, 2]
]) {
  const client = create(session, null, 2, (request, state) => reportFixture(ret, request, state), historyStorage);
  assert.deepEqual(client.call('feature.invoke', durationInput), expected);
  assert.equal(client.requests.length, requests);
}
const tinyListen = create(session);
assert.equal(tinyListen.call('feature.invoke', { ...durationInput, parameters: { ...durationInput.parameters, playedDurationMs: 999 } }), false);
assert.equal(tinyListen.requests.length, 0);
const wrongHistorySong = create(session, null, 2, () => ({ code: 0, detail: { code: 0, data: { track_info: { ...historySong, mid: 'other' } } } }));
assert.deepEqual(wrongHistorySong.call('feature.invoke', durationInput), { error: 'INVALID_RESPONSE' });
assert.equal(wrongHistorySong.requests.length, 1);
for (const input of [recentInput, durationInput]) assert.deepEqual(create().call('feature.invoke', input), { error: 'AUTH_REQUIRED' });
console.log('QQ history: authenticated cloud reads, real elapsed listening, cloud reports and identity checks passed offline.');

for (const [period, date, expected] of [
  ['week', '', { type: 2 }], ['week', '20261130', { type: 2, date: '20261130' }],
  ['month', '202611', { type: 3, date: '202611' }], ['month', '', { type: 3 }]
]) {
  assert.deepEqual(rankModule(period, date), { module: 'music.individuation.ListenReportSvr', method: 'GetRank',
    param: { uin: '', version: 'v2', token: '', ...expected } });
}
for (const [period, date] of [['all', ''], ['month', '202613'], ['month', '20261101'], ['week', '20260230'], ['week', '202610'], ['month', null]]) {
  assert.equal(rankModule(period, date), null);
}
const rankedTracks = [{ track: historySong, listenCnt: 12 }, { track: { ...historySong, mid: 'other' }, listenCnt: 3 }];
assert.deepEqual(rankTrackRows({ rank: rankedTracks }), rankedTracks.map(row => row.track));
for (const rank of [null, []]) assert.deepEqual(rankTrackRows({ rank }), []);
for (const invalid of [{}, { rank: {} }, { rank: [{ track: null, listenCnt: 1 }] }, { rank: [{ track: historySong, listenCnt: -1 }] }]) {
  assert.equal(rankTrackRows(invalid), null);
}

{
  const feature = (client, name, action, parameters = {}) => client.call('feature.invoke', { feature: name, action, parameters });
  const station = { id: 101, title: 'Music', pic_url: 'https://y.gtimg.cn/test.jpg' };
  const groups = [{ id: 49, title: 'Genre', list: [station, station, { ...station, id: 99, title: 'Personal' }] }];
  const song = fixtures.detail.detail.data.track_info;
  const client = create({}, null, 2, (request, state) => {
    if (state.stage === 'station-tracks') {
      assert.deepEqual(requestPayload(request).station.param, { id: 101, firstplay: 0, num: 9 });
      return { code: 0, station: { code: 0, data: { id: 101, track_list: [song, song] } } };
    }
    return { code: 0, categories: { code: 0, data: { category: [] } }, stations: { code: 0, data: { radio_list: groups } } };
  });
  const feed = client.call('feed.discover', { categoryId: 'radio', offset: 0, limit: 30 });
  assert.ok(feed.categories.some(category => category.id === 'radio'));
  const cards = feed.sections[0].cards;
  assert.equal(cards.length, 1);
  const action = cards[0].target;
  assert.equal(feature(client, action.feature, action.action, action.parameters).tracks[0].trackId, song.mid);
  assert.deepEqual(feature(client, 'discovery', 'stationTracks', { id: 99 }), { error: 'INVALID_RESPONSE' });

  const album = { albummid: song.album.mid, name: song.album.name, singer_list: song.singer };
  const rows = [0, 1, 2].map(index => ({ ...album, name: 'Show ' + index }));
  const shows = create({}, null, 2, (request, state) => {
    const payload = requestPayload(request);
    if (state.stage === 'podcast-search') {
      assert.equal(payload.audio.param.search_type, 15);
      return { code: 0, audio: { code: 0, data: { code: 0, meta: { sum: 10 }, body: { item_audio: rows } } } };
    }
    if (state.stage === 'podcast-episode') return fixtures.detail;
    assert.equal(payload.episodes.param.albumMid, song.album.mid);
    return { code: 0, episodes: { code: 0, data: { albumMid: song.album.mid, totalNum: 3, songList: [{ songInfo: song }] } },
      show: { code: 0, data: { basicInfo: { albumMid: album.albummid, albumName: album.name }, singer: { singerList: song.singer } } } };
  });
  const page = feature(shows, 'podcasts', 'search', { offset: 1, limit: 3, query: 'Radio' });
  assert.equal(page.podcasts[0].name, 'Show 1');
  assert.equal(page.fetchedCount, 2);
  const show = feature(shows, 'podcasts', 'podcastDetail', { id: page.podcasts[0].id });
  assert.equal(show.podcast.id, song.album.mid);
  assert.equal(show.podcast.programCount, 3);
  assert.equal(show.programs[0].mainSongId, song.mid);
  assert.equal(feature(shows, 'podcasts', 'podcastPrograms', { id: show.podcast.id, offset: 1 }).nextOffset, 2);
  assert.equal(feature(shows, 'podcasts', 'podcastProgram', { id: song.mid }).radioId, show.podcast.id);

  const cloud = create(session, null, 2, (request, state) => {
    const params = requestPayload(request).files.param;
    assert.equal(params.uin, '123456');
    assert.equal(params.page_size, 100);
    const record = { file_id: 'example-file-id', matched: 1, timestamp: 1700000000, song_info: song };
    const first = Array.from({ length: 100 }, () => record);
    first[98] = { file_id: 'private-key', filepath: '/private/path', filename: Buffer.from('我的文件.flac').toString('base64'), matched: 2 };
    return { code: 0, files: { code: 0, data: { info_list: params.page_no === 1 ? first : [record],
      page_no: params.page_no, page_size: 100, total: 101, has_more: params.page_no === 1 ? 1 : 0 } } };
  });
  assert.deepEqual(feature(create(), 'cloud', 'cloudSongs'), { error: 'AUTH_REQUIRED' });
  const files = feature(cloud, 'cloud', 'cloudSongs', { offset: 98, limit: 200 });
  assert.equal(files.nextOffset, 100);
  assert.equal(files.hasMore, true);
  assert.equal(files.songs[0].name, '我的文件.flac');
  assert.equal(files.songs[0].trackId, null);
  assert.equal(files.songs[1].trackId, song.mid);
  assert.ok(!JSON.stringify(files).includes('private'));
  assert.equal(feature(cloud, 'cloud', 'cloudSongs', { offset: files.nextOffset, limit: 200 }).hasMore, false);
}

// Social features share the production request dispatcher. All writes below target fixtures.
{
  const invoke = (client, feature, action, parameters = {}) => client.call('feature.invoke', { feature, action, parameters });
  const wire = (key, data) => ({ code: 0, [key]: { code: 0, data } });
  const ownerId = 'enc:' + OWNER_ENCRYPTED_UIN;
  const comment = { CmId: 'fixture-comment', EncryptUin: 'fixture-author', SeqNo: '18446744073709551615', RankScore: '0.75',
    Content: 'Hi &amp; bye', Nick: 'Author', Avatar: 'https://q.qlogo.cn/fixture', PubTime: 1700000000, PraiseNum: 2, IsPraised: 1, ReplyCnt: 3 };
  const song = { contentId: trackId, contentType: 'track' };
  const list = { SubCode: 0, CommentList: { Comments: [comment], HasMore: 1, Total: 80 } };
  for (const [sortType, method] of [['recommended', 'GetRecCommentList'], ['hot', 'GetHotCommentList'], ['time', 'GetNewCommentList']]) {
    const client = create({}, null, 2, (req, state) => {
      if (state.stage === 'social-track-id') return fixtures.detail;
      const module = requestPayload(req).social;
      assert.equal(module.method, method); assert.equal(module.param.BizId, String(fixtures.detail.detail.data.track_info.id));
      assert.equal(module.param.LastCommentSeqNo, comment.SeqNo); assert.equal(module.param.PageNum, 1);
      return wire('social', list);
    });
    const page = invoke(client, 'social', 'comments', { ...song, sortType, pageNo: 2, cursor: comment.SeqNo });
    assert.equal(page.cursor, comment.SeqNo); assert.equal(page.totalCount, 80); assert.equal(page.hasMore, true);
    assert.deepEqual(page.comments[0], { commentId: 'fixture-comment', content: 'Hi & bye', time: 1700000000000, liked: true,
      likedCount: 2, replyCount: 3, user: { id: 'enc:fixture-author', nickname: 'Author', avatarUrl: 'https://q.qlogo.cn/fixture' } });
  }
  const albumRead = create({}, null, 2, (req, state) => {
    if (state.stage === 'social-album-id') return publicFixtures.album;
    const { param } = requestPayload(req).social;
    assert.equal(param.BizId, String(publicFixtures.album.album.data.basicInfo.albumID)); assert.equal(param.BizType, 2);
    return wire('social', { CommentList: { Comments: null, HasMore: 0, Total: 0 } });
  });
  assert.deepEqual(invoke(albumRead, 'social', 'comments', { contentType: 'album', contentId: albumId, sortType: 'time' }).comments, []);
  const floor = create({}, null, 2, () => wire('social', list));
  const floorArgs = { ...song, parentCommentId: comment.CmId, limit: 20 };
  const first = invoke(floor, 'social', 'floorComments', floorArgs);
  invoke(floor, 'social', 'floorComments', { ...floorArgs, cursor: first.cursor });
  assert.deepEqual(requestPayload(floor.requests.at(-1)).social.param, { RootCmId: comment.CmId, LastCommentSeqNo: comment.SeqNo,
    LastRankScore: '0.75', PageSize: 20, PageNum: 1, RankType: 0, PicEnable: 1 });
  assert.deepEqual(invoke(floor, 'social', 'floorComments', { ...floorArgs, parentCommentId: 'another-root', cursor: first.cursor }), { error: 'INVALID_RESPONSE' });
  for (const liked of [true, false]) {
    const client = create(session, null, 2, req => {
      const call = requestPayload(req).social;
      assert.deepEqual(call, { module: 'GlobalComment.GlobalCommentWriteServer', method: 'UpdateHotComment', param: { comment_id: comment.CmId, type: liked ? 3 : 4, uin: '123456' } });
      return wire('social', { code: 0, subcode: 0 });
    });
    assert.equal(invoke(client, 'social', 'likeComment', { ...song, commentId: comment.CmId, liked }), true);
  }
  for (const [reply, response, expected] of [[false, { SubCode: 0, AddedCmId: 'added' }, true],
    [true, { SubCode: 0, AddedCmId: 'reply' }, true], [false, { SubCode: 0 }, { error: 'UNAVAILABLE' }],
    [false, { SubCode: 1, VerifyUrl: 'https://y.qq.com/verify' }, { error: 'VERIFICATION_REQUIRED' }]]) {
    const client = create(session, null, 2, req => {
      const call = requestPayload(req).social;
      assert.equal(call.method, 'AddComment'); assert.deepEqual(call.param, { BizType: 3, BizId: '123', Content: 'hello', ...(reply ? { RepliedCmId: comment.CmId } : {}) });
      return wire('social', response);
    });
    assert.deepEqual(invoke(client, 'social', 'sendComment', { contentType: 'playlist', contentId: '123', content: ' hello ', reply, commentId: comment.CmId }), expected);
    assert.equal(client.requests.length, 1);
  }
  assert.equal(invoke(create(), 'social', 'shareLink', { resource: { kind: 'Song', id: trackId } }), 'https://y.qq.com/n/ryqq/songDetail/' + trackId);
  assert.equal(invoke(create(), 'social', 'shareLink', { resource: { kind: 'Playlist', id: 'chart:7' } }), null);
  assert.deepEqual(invoke(create(), 'social', 'likeComment', { ...song, commentId: comment.CmId, liked: true }), { error: 'AUTH_REQUIRED' });
  const self = create(session, null, 2, (_req, state) => state.stage === 'social-membership' ? { code: 500 } : profile);
  assert.equal(invoke(self, 'account', 'accountProfile').id, ownerId);
  for (const nick of ['\u00a0'.repeat(3), '\u3000', '\u200b', ' User ', '', ' \t', 'a\u0000b']) {
    const user = create(session, null, 2, (_req, state) => state.stage === 'social-membership' ? { code: 500 } :
      { ...profile, data: { ...profile.data, creator: { ...profile.data.creator, nick } } });
    const home = invoke(user, 'account', 'accountProfile');
    const detail = invoke(user, 'account', 'accountDetail', { userId: ownerId });
    if (nick === '' || nick === ' \t' || nick.includes('\u0000')) {
      assert.equal(home.error, 'INVALID_RESPONSE');
      assert.equal(detail.error, 'INVALID_RESPONSE');
    } else {
      assert.equal(home.nickname, nick);
      assert.equal(detail.profile.nickname, nick);
    }
  }
  assert.equal(invoke(self, 'account', 'accountDetail', { userId: ownerId }).profile.id, ownerId);
  assert.deepEqual(invoke(self, 'account', 'accountDetail', { userId: 'enc:other' }), { error: 'INVALID_RESPONSE' });
  const listProfile = { ...profile, data: { ...profile.data, mymusic: [{ type: 1, id: '99887766', picurl: '//p.qpic.cn/from-profile' }] } };
  const accountLists = rows => invoke(create(session, null, 2, (_, state) => state.stage === 'social-playlist-privacy'
    ? listProfile : { ...ownCreated, data: { ...ownCreated.data, disslist: rows } }), 'account', 'accountPlaylists', { userId: ownerId }).playlists;
  const [favorites, custom] = accountLists([
    { ...ownCreated.data.disslist[0], dirid: '201', picurl: 'https://invalid.example/ignored', albumPicUrl: '//p.qpic.cn/favorite-art' },
    { ...ownCreated.data.disslist[1], diss_name: '我喜欢', bigpicUrl: 'https://music-file.y.qq.com/custom-art' },
  ]);
  assert.deepEqual(favorites, { id: '123', name: 'Favorites', coverUrl: 'https://p.qpic.cn/favorite-art',
    trackCount: 3, creatorId: ownerId, isLikedPlaylist: true });
  assert.equal(custom.id, OWN_PLAYLIST_ID);
  assert.equal(custom.coverUrl, 'https://music-file.y.qq.com/custom-art');
  assert.equal(custom.isLikedPlaylist, undefined);
  const bareFavorites = accountLists(ownCreated.data.disslist)[0];
  assert.equal(bareFavorites.isLikedPlaylist, true);
  assert.equal(bareFavorites.coverUrl, '');
  assert.equal(accountLists([{ ...ownCreated.data.disslist[0], tid: '99887766' }])[0].coverUrl, 'https://p.qpic.cn/from-profile');
  const locked = create(session, null, 2, () => ({ code: 0, data: { creator: { encrypt_uin: 'other', uin: '654321', diss_lock: 1 } } }));
  assert.deepEqual(invoke(locked, 'account', 'accountPlaylists', { userId: 'enc:other' }), { error: 'PERMISSION_DENIED' });
  assert.equal(locked.requests.length, 1);
  const redacted = create(session, null, 2, (_, state) => state.stage === 'social-playlist-owner' ? profile :
    { code: 0, data: { creator: { encrypt_uin: 'other', uin: '0', diss_lock: 1 } } });
  assert.deepEqual(invoke(redacted, 'account', 'accountPlaylists', { userId: 'enc:other' }), { error: 'PERMISSION_DENIED' });
  assert.equal(redacted.requests.length, 2);
  const relations = create(session, null, 2, () => wire('social', { List: [{ Name: 'Follower', EncUin: 'other' }], HasMore: false }));
  assert.equal(invoke(relations, 'account', 'accountConnections', { type: 'Followers', userId: ownerId }).users[0].id, 'enc:other');
  const singers = Array.from({ length: 3 }, (_, i) => ({ MID: '0000000000000' + i, Name: 'Singer ' + i, EncUin: 'user' + i }));
  const people = Array.from({ length: 4 }, (_, i) => ({ EncUin: 'user' + i, Name: 'User ' + i }));
  function followingClient(singerRows, userRows, locked) {
    return create(session, null, 2, req => {
      const payload = requestPayload(req), response = { code: 0 };
      for (const [key, rows, method] of [['singers', singerRows, 'GetFollowSingerList'], ['people', userRows, 'GetFollowUserList']]) {
        const call = payload[key];
        if (!call) continue;
        assert.equal(call.method, method); assert.equal(call.param.HostUin, OWNER_ENCRYPTED_UIN);
        const { From, Size } = call.param;
        response[key] = { code: 0, data: { Total: rows.length, List: rows.slice(From, From + Size),
          HasMore: From + Size < rows.length, LockFlag: locked === key ? 1 : 0 } };
      }
      return response;
    });
  }
  const followingPage = (client, offset) => invoke(client, 'account', 'accountConnections',
    { type: 'Following', userId: ownerId, offset, pageSize: 2 });
  const onlySinger = followingClient(singers.slice(0, 1), []);
  const one = followingPage(onlySinger, 0);
  assert.equal(one.users[0].artistId, singers[0].MID); assert.equal(one.users.length, 1); assert.equal(one.hasMore, false);
  assert.equal(onlySinger.requests.length, 1);
  const mixed = followingClient(singers, people), all = [];
  let followingOffset = 0;
  while (true) {
    const page = followingPage(mixed, followingOffset);
    assert.ok(page.users.length <= 2 && page.nextOffset > followingOffset);
    all.push(...page.users); followingOffset = page.nextOffset;
    if (!page.hasMore) break;
    assert.ok(followingOffset < singers.length + people.length);
  }
  assert.deepEqual(all.map(user => user.id), [...singers.map(row => 'artist:' + row.MID), ...people.map(row => 'enc:' + row.EncUin)]);
  for (const locked of ['people', 'singers']) {
    assert.deepEqual(followingPage(followingClient(singers, people, locked), 0), { error: 'PERMISSION_DENIED' });
  }
  const peer = { encrypt_uin: 'other', uin: '456789', nick: 'Peer' }, peerId = 'enc:other';
  const conversation = { session_id: 'chat', user: peer, sort_time: 1700000000, new_msg_cnt: 1, new_msg: { meta_data: { content: 'one' } } };
  const msg = { id: 'm1', from_user: peer, time: 1700000000, sequence: 1, meta_data: { content: 'one' } };
  const im = create(session, null, 2, req => {
    const call = requestPayload(req).social;
    if (call.method === 'GetFriendList') return wire('social', { Friends: [{ EncryptUin: 'other', UserName: 'Peer' }], HasMore: 0 });
    if (call.method === 'GetSessionList') return wire('social', { subcode: 0, sessions: [conversation] });
    if (call.method === 'GetMessage') {
      assert.equal(call.param.user_id, 'other'); return wire('social', { subcode: 0, session: conversation, messages: [msg] });
    }
    assert.equal(call.method, 'SendMessageAsync'); assert.equal(call.param.user_id, '456789'); assert.equal(call.param.msg_type, 0);
    assert.match(call.param.client_key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(call.param.meta_data.content, 'Hello'); assert.equal(call.param.session_id, 'chat');
    return wire('social', { reason: 0, session: conversation, messages: [{ id: 'm2', result: 0, client_key: call.param.client_key }] });
  });
  assert.equal(invoke(im, 'messages', 'privateConversations')[0].fromUser.id, peerId);
  assert.equal(invoke(im, 'messages', 'privateMessages', { userId: peerId })[0].payload.text, 'one');
  assert.equal(invoke(im, 'messages', 'messageContacts', { userId: ownerId, pageSize: 100 }).contacts[0].id, peerId);
  assert.equal(invoke(im, 'messages', 'sendPrivateText', { userIds: [peerId], message: 'Hello' }), true);
  // Social users (followers, comments, private conversations/messages, contacts) share validNickname rules.
  for (const nick of ['\u00a0'.repeat(3), '\u3000', '\u200b', ' User ']) {
    const unicodeRelations = create(session, null, 2, () => wire('social', { List: [{ Name: nick, EncUin: 'other' }], HasMore: false }));
    assert.equal(invoke(unicodeRelations, 'account', 'accountConnections', { type: 'Followers', userId: ownerId }).users[0].nickname, nick);
    const unicodeComment = create(session, null, 2, (_req, state) => state.stage === 'social-track-id'
      ? fixtures.detail
      : wire('social', { SubCode: 0, CommentList: { HasMore: 0, Total: 1, Comments: [{ ...comment, Nick: nick }] } }));
    assert.equal(invoke(unicodeComment, 'social', 'comments', { ...song, sortType: 'hot' }).comments[0].user.nickname, nick);
    const unicodePeer = { ...peer, nick };
    const unicodeConv = { ...conversation, user: unicodePeer };
    const unicodeMsg = { ...msg, from_user: unicodePeer };
    const unicodeIm = create(session, null, 2, req => {
      const call = requestPayload(req).social;
      if (call.method === 'GetFriendList') return wire('social', { Friends: [{ EncryptUin: 'other', UserName: nick }], HasMore: 0 });
      if (call.method === 'GetSessionList') return wire('social', { subcode: 0, sessions: [unicodeConv] });
      return wire('social', { subcode: 0, session: unicodeConv, messages: [unicodeMsg] });
    });
    assert.equal(invoke(unicodeIm, 'messages', 'privateConversations')[0].fromUser.nickname, nick);
    assert.equal(invoke(unicodeIm, 'messages', 'privateMessages', { userId: peerId })[0].fromUser.nickname, nick);
    assert.equal(invoke(unicodeIm, 'messages', 'messageContacts', { userId: ownerId, pageSize: 100 }).contacts[0].nickname, nick);
  }
  for (const invalidNick of ['', ' \t', 'a\u0000b']) {
    const badRelations = create(session, null, 2, () => wire('social', { List: [{ Name: invalidNick, EncUin: 'other' }], HasMore: false }));
    assert.deepEqual(invoke(badRelations, 'account', 'accountConnections', { type: 'Followers', userId: ownerId }), { error: 'INVALID_RESPONSE' });
    const badComment = create(session, null, 2, (_req, state) => state.stage === 'social-track-id'
      ? fixtures.detail
      : wire('social', { SubCode: 0, CommentList: { HasMore: 0, Total: 1, Comments: [{ ...comment, Nick: invalidNick }] } }));
    assert.deepEqual(invoke(badComment, 'social', 'comments', { ...song, sortType: 'hot' }), { error: 'INVALID_RESPONSE' });
    const badIm = create(session, null, 2, () => wire('social', { Friends: [{ EncryptUin: 'other', UserName: invalidNick }], HasMore: 0 }));
    assert.deepEqual(invoke(badIm, 'messages', 'messageContacts', { userId: ownerId, pageSize: 100 }).contacts, []);
  }
  const wrongPeer = create(session, null, 2, () => wire('social', { subcode: 0, session: conversation, messages: [] }));
  assert.deepEqual(invoke(wrongPeer, 'messages', 'sendPrivateText', { userIds: ['enc:different'], message: 'Hello' }), { error: 'UNAVAILABLE' });
  assert.equal(wrongPeer.requests.length, 1);
  const unmatched = create(session, null, 2, () => wire('social', { subcode: 0, messages: [msg] }));
  assert.deepEqual(invoke(unmatched, 'messages', 'privateMessages', { userId: peerId }), { error: 'INVALID_RESPONSE' });
  const login = create(session, null, 2, () => profile);
  assert.equal(invoke(login, 'login', 'importCookie', { cookie: session.cookie + '; unrelated=ignored' }).authenticated, true);
  assert.deepEqual(invoke(login, 'login', 'exportSession'), { label: 'QQ Music Cookie', value: session.cookie });
  assert.ok(!login.storageSnapshot().cookie.includes('unrelated'));
  const invalidImport = create(session, null, 2, () => ({ code: 1000 }), legacyStorage);
  assert.deepEqual(invoke(invalidImport, 'login', 'importCookie', { cookie: 'uin=999; qqmusic_key=bad' }), { error: 'AUTH_EXPIRED' });
  assert.deepEqual(invalidImport.storageSnapshot(), legacyStorage);
}
console.log('QQ social: comment ordering and moderation, profile privacy, messaging acknowledgements and atomic cookie import passed offline.');

{
  const song = fixtures.detail.detail.data.track_info;
  const media = song.file.media_mid;
  for (const [slot, prefix, ext, mime] of [[2, 'Q001', '.flac', 'audio/flac'], [6, 'Q003', '.ogg', 'audio/ogg']]) {
    const sample = structuredClone(fixtures.detail);
    const sizes = Array(7).fill(0);
    sizes[slot] = 1234567;
    sample.detail.data.track_info.file.size_new = sizes;
    const filename = prefix + media + ext;
    const player = playback({ midurlinfo: [{ songmid: song.mid, filename, purl: filename }] }, session, sample);
    assert.ok(player.call('playback.qualities', { trackId: song.mid }).includes('sky'));
    const resource = player.call('playback.resolve', { trackId: song.mid, quality: 'sky' });
    assert.equal(resource.mimeType, mime);
    assert.equal(resource.contentLength, 1234567);
    assert.equal(requestPayload(player.requests.at(-1)).playback.param.filename[0], filename);
  }
  const lookup = { feature: 'playback', action: 'alternateVersion', parameters: { trackId: song.mid } };
  const filename = 'M500' + media + '.mp3';
  const candidate = { ...song, mid: 'anotherMid', file: { media_mid: 'anotherFile' } };
  const playable = { songmid: candidate.mid, filename: 'M500anotherFile.mp3', purl: 'M500anotherFile.mp3', result: 0 };
  const denied = { songmid: song.mid, result: 104003, purl: '' };
  for (const [original, version, expected] of [
    [denied, playable, candidate.mid],
    [{ ...denied, result: 0, purl: filename, filename }, playable, null],
    [{ ...denied, result: 0 }, playable, null],
    [denied, { ...playable, is_trial: 1 }, null],
    [denied, { ...playable, filename: 'O802anotherFile.ogg', purl: 'O802anotherFile.ogg' }, null],
    [denied, { ...playable, songmid: song.mid }, null],
    [denied, { ...playable, filename, purl: filename }, null],
    [denied, { ...playable, ekey: 'encrypted' }, null],
  ]) {
    const client = create(session, null, 2, (request, state) => {
      const body = requestPayload(request);
      if (state.stage === 'alternate-list') {
        assert.equal(body.versions.method, 'GetOtherVersionSongs');
        assert.deepEqual(body.versions.param, { songmid: song.mid });
        return { code: 0, origin: { code: 0, data: { track_info: song } },
          versions: { code: 0, data: { id: 10001, versionList: [song, candidate, candidate] } } };
      }
      assert.equal(state.stage, 'alternate-keys');
      assert.deepEqual(body.keys.param.songmid, [song.mid, candidate.mid]);
      assert.equal(request.headers.Cookie, session.cookie);
      return { code: 0, keys: { code: 0, data: { midurlinfo: [original, version] } } };
    });
    const output = client.call('feature.invoke', lookup);
    assert.equal(output?.trackId ?? null, expected);
    assert.ok(!output || !output.hasAlternateVersion);
  }
  assert.deepEqual(create().call('feature.invoke', lookup), { error: 'AUTH_REQUIRED' });
  const encoded = 'ab'.repeat(32);
  const lyricClient = create({}, null, 2, (request, state) => {
    if (state.stage === 'lyrics-detail') return fixtures.detail;
    const modules = requestPayload(request);
    assert.equal(modules.lyric.param.qrc, 0);
    assert.equal(modules.words.param.qrc, 1);
    assert.equal(modules.lyric.param.roma, 1);
    assert.equal(modules.words.param.songMID, song.mid);
    return { code: 0, lyric: { code: 0, data: { songID: song.id, lyric: '[00:01]Line', trans: '[00:01]Translation', roma: encoded } },
      words: { code: 0, data: { songID: song.id, lyric: encoded, qrc_t: 1 } } };
  });
  assert.deepEqual(lyricClient.call('lyrics.get', { trackId: song.mid }), {
    text: '[00:01]Line', translation: '[00:01]Translation', encodedQrc: encoded, encodedRomanization: encoded
  });
  const multibyte = '[00:01]' + '曲🎵"'.repeat(3600);
  const translated = '[00:01]' + '譯\n'.repeat(4200);
  for (const [words, roma, keepsWords, keepsRoma] of [
    ['ab'.repeat(69000), 'ab'.repeat(69000), true, false],
    ['ab'.repeat(131072), 'ab'.repeat(8), false, true],
  ]) {
    const large = create({}, null, 2, (request, state) => state.stage === 'lyrics-detail' ? fixtures.detail : { code: 0,
      lyric: { code: 0, data: { songID: song.id, lyric: multibyte, trans: translated, roma } },
      words: { code: 0, data: { songID: song.id, lyric: words, qrc_t: 1 } }
    });
    const result = large.call('lyrics.get', { trackId: song.mid });
    assert.equal(result.text, multibyte);
    assert.equal(result.translation, translated);
    assert.equal(Boolean(result.encodedQrc), keepsWords);
    assert.equal(Boolean(result.encodedRomanization), keepsRoma);
    assert.ok(Buffer.byteLength(JSON.stringify({ result, storage: large.storageSnapshot() })) <= 256 * 1024);
  }
}

{
  for (const [action, type, host] of [['webLogin', '1', 'graph.qq.com'], ['wechatWebLogin', '2', 'open.weixin.qq.com']]) {
    const client = create(session, null, 2, (request, state) => {
      assert.equal(state.stage, 'import-cookie-profile');
      assert.equal(request.headers.Cookie.includes('old-key'), false);
      assert.equal(request.headers.Cookie.includes('p_skey'), false);
      return { code: 0, data: { creator: { uin: 2468, encrypt_uin: 'test_owner', nick: 'Fixture' } } };
    });
    const invoke = args => client.call('feature.invoke', { feature: 'login', action, parameters: args });
    const start = invoke({});
    const recipe = start.hostEffect.parameters;
    assert.equal(start.hostEffect.type, 'web.auth');
    assert.equal(new URL(recipe.url).host, host);
    const redirect = new URL(new URL(recipe.url).searchParams.get('redirect_uri'));
    assert.equal(redirect.origin + redirect.pathname, 'https://y.qq.com/portal/wx_redirect.html');
    assert.equal(redirect.searchParams.get('login_type'), type);
    assert.equal(recipe.freshProfile, true);
    assert.deepEqual(recipe.cookieHosts, ['y.qq.com']);
    assert.equal(recipe.cookieNames.includes('p_skey'), false);
    const resume = effect => invoke({ $continuation: { state: start.continuation, effect } });
    assert.deepEqual(resume({ ok: false, code: 'CANCELLED' }), { error: 'CANCELLED' });
    assert.deepEqual(resume({ ok: true, result: { cookies: { qqmusic_uin: '2468' } } }), { error: 'AUTH_REQUIRED' });
    assert.equal(client.requests.length, 0);
    const cookies = { qqmusic_uin: '2468', qqmusic_key: type === '1' ? 'fixture-key' : 'W_Xfixture-key', login_type: type, p_skey: 'not-copied' };
    const done = resume({ ok: true, result: { cookies } });
    assert.equal(done.authenticated, true);
    assert.equal(done.accountId, 'enc:test_owner');
    assert.equal(client.storageSnapshot().cookie.includes('not-copied'), false);
  }
}
