// SPDX-License-Identifier: GPL-3.0-only
const rpc = (module, method, param) => ({ module, method, param });
const relation = (method, param) => rpc('music.recommend.TrackRelationServer', method, param);

const hotModule = () => rpc('music.musicsearch.HotkeyService', 'GetHotkeyForQQMusicMobile', { search_id: '' });
const categoryModule = () => rpc('music.web_category_svr', 'get_hot_category', { location: 0 });

export function discoveryModules(action, limit) {
  switch (action) {
    case 'searchCategories':
    case 'playlistCategories': return { categories: categoryModule() };
    case 'searchDiscovery': return { categories: categoryModule(), hot: hotModule(), recommend: rpc('music.playlist.PlaylistSquare', 'GetRecommendFeed', { From: 0, Size: limit }) };
    case 'topLists': return { charts: rpc('musicToplist.ToplistInfoServer', 'GetAll', {}) };
    case 'searchHot': return { hot: hotModule() };
    default: return null;
  }
}

function browseCategories(groups) {
  const categories = [{ id: '3317', title: '官方歌单' }, { id: 'charts', title: '排行榜' },
    { id: 'tracks', title: '新歌' }, { id: 'albums', title: '新碟' }, { id: 'radio', title: '电台' }];
  const ids = new Set(categories.map(c => c.id));
  for (const group of groups) {
    for (const entry of Array.isArray(group?.items) ? group.items : []) {
      const id = String(entry?.item_id || '');
      const title = typeof entry?.item_name === 'string' ? entry.item_name.trim() : '';
      if (!/^[1-9]\d{0,7}$/.test(id) || !title || ids.has(id)) continue;
      ids.add(id);
      categories.push({ id, title });
      if (categories.length === 100) return categories;
    }
  }
  return categories;
}

function hotQueries(rows, limit) {
  const words = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const query = typeof row?.query === 'string' ? row.query.trim() : '';
    if (query && query.length <= 200 && !words.has(query)) words.set(query, { searchWord: query, content: row.description || query });
    if (words.size === limit) break;
  }
  return [...words.values()];
}

export function discoveryResult(action, get, playlist, chart) {
  if (action === 'topLists') {
    const charts = get('charts');
    if (!Array.isArray(charts.group)) return charts.error ? charts : { error: 'INVALID_RESPONSE' };
    return { result: { list: charts.group.flatMap(group => Array.isArray(group?.toplist) ? group.toplist : []).map(chart).filter(Boolean)
      .slice(0, 100).map(p => ({ id: p.playlistId, name: p.title, coverImgUrl: p.artworkUrl, description: p.description })) } };
  }
  if (action === 'searchHot') {
    const hot = get('hot');
    if (!Array.isArray(hot.vec_hotkey)) return hot.error ? hot : { error: 'INVALID_RESPONSE' };
    return { result: { data: hotQueries(hot.vec_hotkey, 100) } };
  }
  const groups = get('categories');
  const categories = browseCategories(Array.isArray(groups.category) ? groups.category : []);
  if (action === 'searchCategories') return { result: categories };
  if (action === 'playlistCategories') {
    if (!Array.isArray(groups.category)) return groups.error ? groups : { error: 'INVALID_RESPONSE' };
    const labels = {}, sub = [];
    for (const group of groups.category) {
      if (!Number.isSafeInteger(group?.group_id) || !group.group_name || !Array.isArray(group.items)) continue;
      labels[group.group_id] = group.group_name;
      for (const row of group.items) if (row?.item_id > 0 && row.item_name)
        sub.push({ id: String(row.item_id), name: row.item_name, category: group.group_id, hot: row.item_hot === 1 });
    }
    return { result: { categories: labels, sub } };
  }
  const data = get('recommend');
  const hotSearches = hotQueries(get('hot').vec_hotkey, 10).map(row => row.searchWord);
  if (!Array.isArray(data.List) && !Array.isArray(groups.category) && !hotSearches.length) return data.error ? data : { error: 'INVALID_RESPONSE' };
  const recommendations = (Array.isArray(data.List) ? data.List : []).map(entry => playlist(entry?.Playlist?.basic)).filter(Boolean)
    .map(p => ({ id: p.playlistId, name: p.title, artworkUrl: p.artworkUrl || null, copywriter: p.description || null, creatorNickname: p.creatorName || null }));
  return { result: { categories, recommendations, hotSearches } };
}

export function wikiModules(id) {
  return { related: relation('GetSimilarSongs', { songid: id }), labels: relation('GetSongLabels', { songid: id }),
    lists: relation('GetRelatedPlaylist', { songid: id, vecPlaylist: [] }) };
}

export function wikiAttributes(info, text) {
  const result = [];
  for (const key of ['intro', 'pub_time', 'genre', 'lan', 'company']) {
    const row = info?.[key];
    if (!row?.title || !Array.isArray(row.content)) continue;
    const value = row.content.map(v => typeof v?.value === 'string' ? text(v.value).trim() : '').filter(Boolean).join('、');
    if (value) result.push({ id: key, title: text(row.title), value: value.slice(0, 5000) });
  }
  return result;
}

export function songWiki(state, get, track, image, text) {
  const tags = get('labels').labels;
  const values = [...new Set((Array.isArray(tags) ? tags : []).map(t => typeof t?.tagTxt === 'string' && text(t.tagTxt).trim()).filter(Boolean))].slice(0, 30);
  const songs = get('related').vecSong;
  const similarSongs = (Array.isArray(songs) ? songs : []).map(v => track(v?.track)).filter(v => v && v.trackId !== state.trackId).slice(0, 30)
    .map(v => ({ id: v.trackId, title: v.title, artist: v.artists.map(a => a.name || a).join(' / '), artworkUrl: v.artworkUrl || null }));
  const lists = get('lists').vecPlaylist;
  const relatedPlaylists = (Array.isArray(lists) ? lists : []).filter(v => Number.isSafeInteger(v?.tid) && v.tid > 0 && v.title)
    .slice(0, 30).map(v => {
      const item = { id: String(v.tid), title: text(v.title), artworkUrl: image(v.cover) || null };
      if (/^\d+$/.test(v.playCnt) && Number.isSafeInteger(Number(v.playCnt))) item.playCount = Number(v.playCnt);
      return item;
    });
  return { result: { attributes: state.attributes, tagGroups: values.length ? [{ id: 'tags', title: '歌曲标签', values }] : [],
    similarSongs, relatedPlaylists, memories: [], associationGroups: [], reviews: [] } };
}

export function radarModule(seeds, page) {
  return relation('GetRadarSong', { Page: page, ReqType: 0, FavSongs: [], EntranceSongs: seeds });
}

export function artistProfile(value, text) {
  const out = {};
  const foreign = text(value.ex_info?.foreign_name).trim();
  if (foreign) out.alternateNames = [foreign];
  const basic = /<basic>([\s\S]*?)<\/basic>/i.exec(typeof value.wiki === 'string' ? value.wiki : '')?.[1] || '';
  const clean = v => text(v.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
  for (const m of basic.matchAll(/<item>\s*<key>([\s\S]*?)<\/key>\s*<value>([\s\S]*?)<\/value>\s*<\/item>/g)) {
    const key = clean(m[1]), values = clean(m[2]).split(/[、；;]/).map(v => v.trim()).filter(v => v && v.length <= 1000).slice(0, 50);
    if (values.length && key === '职业') out.identities = values;
    if (values.length && key === '别名') out.aliases = values;
  }
  return out;
}

const dayMs = 86400000;
const chinaOffset = dayMs / 3;
const chineseDay = timestamp => Math.floor((timestamp + chinaOffset) / dayMs);
const dayLabel = day => new Date(day * dayMs).toISOString().slice(0, 10);
const dateKey = day => dayLabel(day).replace(/-/g, '');
const monday = day => day - (day + 3) % 7;

export function listeningReportPlan(input, now) {
  const period = input.period;
  if (period !== 'Week' && period !== 'Month') return { error: 'UNSUPPORTED' };
  const anchor = input.endTimeMs == null ? now : Number(input.endTimeMs);
  if (!Number.isSafeInteger(anchor) || anchor <= 0 || anchor > now) return { error: 'INVALID_RESPONSE' };
  const today = chineseDay(now), chosen = chineseDay(anchor);
  const date = new Date(chosen * dayMs);
  const start = period === 'Week' ? monday(chosen) : chosen + 1 - date.getUTCDate();
  const next = period === 'Week' ? start + 7 : Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / dayMs;
  const end = Math.min(next - 1, today);
  // QQ exposes four weekly reports and thirty daily reports. Daily totals fill the oldest edge of a month.
  const oldestWeek = monday(today) - 21;
  const first = Math.max(start, period === 'Week' ? oldestWeek : today - 29);
  if (first > end) return { error: 'UNAVAILABLE' };
  const modules = {}, requests = [];
  for (let day = first; day <= end;) {
    const weekly = day >= oldestWeek;
    const origin = weekly ? monday(day) : day;
    const date = dateKey(origin), key = (weekly ? 'week' : 'day') + date;
    modules[key] = rpc('music.individuation.ListenReportSvr', 'GetBar',
      { type: weekly ? 2 : 1, date, optionType: 1, token: '', uin: '', version: 'v2' });
    requests.push({ key, date, origin, weekly });
    day = origin + (weekly ? 7 : 1);
  }
  return { modules, state: { stage: 'listening-report', period, start, first, end, isCurrent: today < next,
    oldest: period === 'Week' ? oldestWeek : today - 29, requests } };
}

const seconds = value => Number.isSafeInteger(value) && value >= 0 && value <= 86400;

export function listeningReport(state, get) {
  const days = new Map();
  for (const { key, date, origin, weekly } of state.requests) {
    const data = get(key);
    if (data.error) return data;
    if (!Array.isArray(data.availableDates) || !data.availableDates.includes(date)) return { error: 'UNAVAILABLE' };
    if (!weekly) {
      const value = data.listenTime?.listenTimeSec;
      if (!seconds(value)) return { error: 'INVALID_RESPONSE' };
      days.set(origin, value);
      continue;
    }
    const chart = data.bar?.optionResults;
    if (!chart || typeof chart !== 'object' || Array.isArray(chart)) return { error: 'INVALID_RESPONSE' };
    // An observed silent week has an empty chart, an empty ranking and zero daily average.
    const silent = !Object.keys(chart).length && data.listenTime?.listenTimeSec === 0 &&
      Array.isArray(data.optionResults) && !data.optionResults.length;
    for (let day = Math.max(origin, state.first); day <= Math.min(origin + 6, state.end); day++) {
      const row = data.week?.chart?.chartInfo?.[(day + 4) % 7];
      if (silent) days.set(day, 0);
      else if (Object.prototype.hasOwnProperty.call(chart, dateKey(day)) && seconds(row?.value)) days.set(day, row.value);
      else return { error: 'INVALID_RESPONSE' };
    }
  }
  const bins = [];
  let total = 0, listenedDays = 0;
  for (let day = state.first; day <= state.end; day++) {
    const value = days.get(day);
    if (!seconds(value)) return { error: 'INVALID_RESPONSE' };
    total += value;
    if (value) listenedDays++;
    bins.push({ period: dayLabel(day), durationMinutes: Math.floor(value / 60) });
  }
  return { result: { period: state.period, startTimeMs: state.first * dayMs - chinaOffset, endTimeMs: (state.end + 1) * dayMs - chinaOffset - 1,
    partialPeriod: state.first > state.start, hasPreviousPeriod: state.start > state.oldest, isCurrent: state.isCurrent,
    bins, totalMinutes: Math.floor(total / 60), listenedDays, sections: [] } };
}
