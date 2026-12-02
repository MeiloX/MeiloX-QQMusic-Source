// SPDX-License-Identifier: GPL-3.0-only

export function previousRankMonth(timestamp) {
  if (!Number.isSafeInteger(timestamp) || timestamp < 1000000000000 || timestamp > 9999999999999) return '';
  const date = new Date(timestamp + 8 * 3600 * 1000);
  date.setUTCDate(0);
  return String(date.getUTCFullYear()) + String(date.getUTCMonth() + 1).padStart(2, '0');
}

function personalPlaylist(card, owner, ranks) {
  if (!owner || !card) return null;
  let series, value, title;
  if (card.type === 500 && card.subtype === 511 && card.jumptype === 10014 && !card.miscellany?.recomUgc &&
      /^[1-9]\d{0,15}$/.test(card.id) && Number.isSafeInteger(Number(card.id))) {
    series = 'releases';
    value = String(card.id);
    title = releaseTitle(card.title);
  } else if (card.type === 800 && card.jumptype === 10042) {
    title = card.title;
    if (card.subtype === 810 && ranks.week && title === '一周听歌排行') {
      series = 'week';
      value = 'latest';
    } else if (card.subtype === 811 && ranks.month && title === Number(ranks.month.slice(4)) + '月听歌排行') {
      series = 'month';
      value = ranks.month;
    } else return null;
  } else return null;
  return { id: series, title, cover: card.cover, playlistId: ['personal', owner, series, value].join(':') };
}

export function releaseTitle(value) {
  const title = typeof value === 'string' ? value.trim() : '';
  return !title || title === '的新发风向' ? '新发风向' : title;
}

export function dailyCardAndPlaylists(shelf, limit, asPlaylist, owner, ranks = {}) {
  const seen = new Set(), playlists = [], personal = [];
  let daily;
  for (const section of Array.isArray(shelf?.v_shelf) ? shelf.v_shelf : []) {
    for (const niche of Array.isArray(section?.v_niche) ? section.v_niche : []) {
      for (const card of Array.isArray(niche?.v_card) ? niche.v_card : []) {
        const special = personalPlaylist(card, owner, ranks);
        if (special) {
          if (!personal.some(item => item.id === special.id)) personal.push(special);
          continue;
        }
        if (Number(card?.type) !== 500 || Number(card.jumptype) !== 10014 || !/^[1-9]\d{0,15}$/.test(card.id) ||
            !Number.isSafeInteger(Number(card.id)) || typeof card.title !== 'string' || !card.title.trim()) continue;
        const id = String(card.id);
        if (Number(card.miscellany?.dirid) === 202 || !card.miscellany?.dirid && card.title.trim() === '每日30首') {
          daily ||= card;
        } else if (!seen.has(id) && playlists.length < limit && !card.miscellany?.recomUgc) {
          const playlist = asPlaylist({ id, title: card.title, picurl: card.cover, desc: card.miscellany?.rcmd_reason });
          if (playlist) {
            seen.add(id);
            playlists.push({ type: 'playlist', playlist });
          }
        }
      }
    }
  }
  return { daily, playlists, personal };
}

export function distinctTracks(rows, project, limit, recent = []) {
  const seen = new Set(recent), tracks = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const track = project(row);
    if (!track || seen.has(track.trackId)) continue;
    tracks.push(track);
    seen.add(track.trackId);
    if (tracks.length >= limit) break;
  }
  return tracks;
}

export function personalHomeSections(daily, radio, playlists, recent, image, personal, accountCards = []) {
  const cards = [];
  if (daily) cards.push({ id: 'daily', title: '每日30首', artworkUrl: image(daily.cover),
    target: { kind: 'route', route: 'everyday', parameters: {} } });
  if (radio.length) cards.push({ id: 'radio', title: '私人电台', artworkUrl: radio[0].artworkUrl,
    target: { kind: 'radio' } });
  if (recent?.artworkUrl) cards.push({ id: 'history', title: '最近播放', artworkUrl: recent.artworkUrl,
    target: { kind: 'route', route: 'history', parameters: {} } });
  for (const mix of personal) cards.push({ id: mix.id, title: mix.title, artworkUrl: image(mix.cover),
    target: { kind: 'content', contentRef: { type: 'playlist', contentId: mix.playlistId } } });
  if (recent?.trackId) cards.push({ id: 'similar', title: '相似歌曲电台', subtitle: recent.title, artworkUrl: recent.artworkUrl,
    target: { kind: 'radio', similar: true, seedIds: [recent.trackId] } });
  cards.push(...accountCards);
  const sections = [];
  if (cards.length) sections.push({ id: 'personal', title: '', layout: 'hero', items: [], cards });
  if (radio.length) sections.push({ id: 'guess', title: '猜你喜欢', layout: 'tracks',
    items: radio.map(track => ({ type: 'track', track })) });
  if (playlists.length) sections.push({ id: 'taste-playlists', title: '为你推荐的歌单', layout: 'playlists', items: playlists });
  return sections;
}
