// SPDX-License-Identifier: GPL-3.0-only
const hosts = ['y.qq.com', 'i.y.qq.com', 'i2.y.qq.com', 'c.y.qq.com', 'c6.y.qq.com'];
const types = { song: 'track', songdetail: 'track', playsong: 'track', singer: 'artist', singerdetail: 'artist',
  album: 'album', albumdetail: 'album', playlist: 'playlist', taoge: 'playlist', toplist: 'chart' };

function parameter(query, names) {
  const values = [];
  for (const part of query.split('&')) {
    const i = part.indexOf('=');
    if (i < 0 || !names.includes(part.slice(0, i).toLowerCase())) continue;
    try { values.push(decodeURIComponent(part.slice(i + 1))); } catch (_) { return ''; }
  }
  return values.length === 1 ? values[0] : '';
}

export function musicLink(url) {
  if (typeof url !== 'string' || url.length > 4096 || /[\s\\]/.test(url)) return null;
  const match = /^https?:\/\/([a-z0-9.]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/i.exec(url);
  if (!match || !hosts.includes(match[1].toLowerCase())) return null;
  const host = match[1].toLowerCase(), path = match[2] || '/', query = match[3] || '';
  if (['c.y.qq.com', 'c6.y.qq.com', 'y.qq.com'].includes(host) && path === '/base/fcgi-bin/u') {
    const token = parameter(query, ['__']);
    return /^[A-Za-z0-9_-]{1,100}$/.test(token) ? { short: 'https://' + host + path + '?__=' + token } : null;
  }
  const desktop = /^\/n\/(?:ryqq(?:_v2)?|yqq)\/(songDetail|song|albumDetail|album|singer(?:Detail)?|playlist|toplist)\/([A-Za-z0-9]+)(?:\.html)?\/?$/i.exec(path);
  const mobile = /^\/(?:v8\/|n[23]\/m\/share\/(?:details\/)?|n3\/other\/pages\/)(song(?:Detail)?|playsong|album(?:Detail)?|singer(?:Detail)?|taoge|playlist|toplist)(?:\.html|\/index\.html)\/?$/i.exec(path);
  const shareLite = path === '/n3/other/pages/shareLite/index.html';
  if (!desktop && !mobile && !shareLite) return null;
  const type = shareLite ? 'track' : types[(desktop || mobile)[1].toLowerCase()];
  const keys = { track: ['songmid','songid'], artist: ['singermid','singerid'], album: ['albummid','albumid'], playlist: ['disstid','id','tid'], chart: ['topid','id'] };
  let id = desktop?.[2];
  if (!id) {
    const ids = keys[type];
    const midKey = ids.find(k => k.endsWith('mid'));
    id = (midKey && parameter(query,[midKey])) || parameter(query,ids.filter(k => k !== midKey));
  }
  if (type === 'chart' || type === 'playlist' || /^\d+$/.test(id)) {
    if (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
  } else if (!/^[a-zA-Z0-9]{14}$/.test(id)) return null;
  return type === 'chart' ? { type: 'playlist', id: 'chart:' + id } : { type, id };
}
