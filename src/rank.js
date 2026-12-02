// SPDX-License-Identifier: GPL-3.0-only

export function rankModule(period, date = '') {
  const type = { week: 2, month: 3 }[period];
  if (type !== 2 && type !== 3) return null;
  if (date !== '') {
    if (typeof date !== 'string' || !/^[1-9]\d{3}(?:0[1-9]|1[0-2])(?:\d{2})?$/.test(date) ||
        date.length !== (type === 2 ? 8 : 6)) return null;
    if (type === 2) {
      const day = Number(date.slice(6));
      const stamp = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, day);
      const monday = new Date(stamp);
      if (monday.getUTCDate() !== day || monday.getUTCDay() !== 1) return null;
    }
  }
  const param = { type, uin: '', version: 'v2', token: '' };
  if (date) param.date = date;
  return { module: 'music.individuation.ListenReportSvr', method: 'GetRank', param };
}

export function rankDates(data, period) {
  if (!Array.isArray(data?.availableDates) || !data.availableDates.length || data.availableDates.length > 100 ||
      !data.availableDates.every(date => typeof date === 'string' && date && rankModule(period, date))) return null;
  return [...new Set(data.availableDates)].sort().reverse();
}

export function rankTrackRows(data) {
  if (data?.rank === null) return [];
  if (!Array.isArray(data?.rank)) return null;
  const tracks = [];
  for (const row of data.rank) {
    if (!row?.track || typeof row.track !== 'object' || Array.isArray(row.track) ||
        !Number.isSafeInteger(row.listenCnt) || row.listenCnt < 0) return null;
    tracks.push(row.track);
  }
  return tracks;
}
