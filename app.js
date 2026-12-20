(function () {
  'use strict';

  const chartEl = document.getElementById('chart');
  const statusEl = document.getElementById('status');
  const metaBadgeEl = document.getElementById('metaBadge');
  const roundSelectEl = document.getElementById('roundSelect');

  const BASE_COLORS = [
    '#6D8FF0', '#00A874', '#BD72F0', '#54BCCE',
    '#FDC000', '#9185F0', '#00A2B5', '#E8743B',
    '#5B9BD5', '#A5C83B', '#D6569A', '#7F8C8D'
  ];

  function generateColors(count) {
    if (count <= BASE_COLORS.length) return BASE_COLORS.slice(0, count);
    const colors = BASE_COLORS.slice();
    for (let i = BASE_COLORS.length; i < count; i++) {
      const hue = (i * 137.508) % 360;
      colors.push('hsl(' + hue.toFixed(1) + ', 65%, 50%)');
    }
    return colors;
  }

  let chart = null;
  let dbConfigs = [];
  const roundCache = new Map();
  let selectionToken = 0;

  let selectedSeriesName = null;
  let hoveredSeriesName = null;
  let currentSeriesMeta = [];
  let lastPointer = null;
  let hoverTimer = null;

  // 当前图表数据的时间范围（用于 value 轴刻度计算）
  let currentMinTs = 0;
  let currentMaxTs = 0;

  function setStatus(msg, isError) {
    statusEl.textContent = msg;
    statusEl.className = isError ? 'error' : '';
  }

  // ---------- 1. 读取 ./data/data.json ----------
  async function fetchDbConfigs() {
    const res = await fetch('./data/data.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('无法读取 data.json（HTTP ' + res.status + '）');
    const cfg = await res.json();

    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error('data.json 格式应为 { "轮次名称": "数据库URL", ... }');
    }

    const list = [];
    for (const name of Object.keys(cfg)) {
      const url = cfg[name];
      if (typeof url === 'string' && url.trim()) {
        list.push({ name: name, url: new URL(url.trim(), location.href).href });
      }
    }

    if (list.length === 0) {
      throw new Error('data.json 中没有有效的数据库配置');
    }
    return list;
  }

  // ---------- 2. 初始化 sql.js ----------
  let sqlPromise = null;

  async function ensureSqlJs() {
    if (typeof initSqlJs === 'function') return;
    const sources = [
      './vendor/sql-wasm.js',
      'https://unpkg.com/sql.js@1.10.3/dist/sql-wasm.js',
    ];
    for (const src of sources) {
      try {
        await loadScript(src);
        if (typeof initSqlJs === 'function') return;
      } catch (_) {}
    }
    throw new Error('sql.js 加载失败，请确认 ./vendor/sql-wasm.js 存在');
  }

  function getSql() {
    if (!sqlPromise) {
      sqlPromise = (async function () {
        await ensureSqlJs();
        return initSqlJs({
          locateFile: function (file) {
            return new URL('./vendor/' + file, location.href).href;
          },
        });
      })();
    }
    return sqlPromise;
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (document.querySelector('script[src="' + src + '"]')) {
        resolve();
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = function () {
        reject(new Error('脚本加载失败：' + src));
      };
      document.head.appendChild(s);
    });
  }

  // ---------- 3. 下载整个 .db 并查询 ----------
  async function queryDb(dbUrl) {
    const SQL = await getSql();

    const res = await fetch(dbUrl);
    if (!res.ok) throw new Error('无法加载数据库（HTTP ' + res.status + '）：' + dbUrl);
    const buf = await res.arrayBuffer();
    const db = new SQL.Database(new Uint8Array(buf));

    let metaRows = [];
    try {
      const stmt = db.prepare('SELECT created_at, url, interval_ms FROM meta LIMIT 1');
      while (stmt.step()) metaRows.push(stmt.getAsObject());
      stmt.free();
    } catch (_) {
      metaRows = [];
    }

    const sampleRows = [];
    try {
      const stmt = db.prepare('SELECT ts, raw, ts_iso FROM samples ORDER BY ts ASC');
      while (stmt.step()) sampleRows.push(stmt.getAsObject());
      stmt.free();
    } finally {
      db.close();
    }

    return { metaRows, sampleRows };
  }

  // ---------- 4. 健壮 JSON 解析 ----------
  function parseRawLoose(raw) {
    if (raw == null) throw new Error('raw 为空');
    if (typeof raw !== 'string') {
      if (typeof raw === 'object') return raw;
      throw new Error('raw 类型不支持：' + typeof raw);
    }

    let s = raw.replace(/^\uFEFF/, '').trim();
    if (!s) throw new Error('raw 为空字符串');

    function unwrap(obj) {
      let iter = 0;
      while (typeof obj === 'string' && iter < 5) {
        try { obj = JSON.parse(obj); } catch (_) { break; }
        iter++;
      }
      return obj;
    }

    try {
      return unwrap(JSON.parse(s));
    } catch (e1) {}

    try {
      // eslint-disable-next-line no-new-func
      const obj = (new Function('"use strict"; return (' + s + ');'))();
      return unwrap(obj);
    } catch (e2) {}

    try {
      const fixed = s
      .replace(/\/\/[^\n\r]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/,\s*([}\]])/g, '$1');
      return unwrap(JSON.parse(fixed));
  } catch (e3) {
    throw new Error('JSON 解析失败：' + e1.message);
  }
}

// ---------- 5. 转换为 ECharts 数据结构 ----------
function buildChartData(sampleRows) {
  const userMap = new Map();
  const allTs = [];
  let parseErrors = 0;
  const firstErrors = [];

  for (const row of sampleRows) {
    let payload;
    try {
      payload = parseRawLoose(row.raw);
    } catch (e) {
      parseErrors++;
      if (firstErrors.length < 3) {
        firstErrors.push({ ts: row.ts, error: e.message });
      }
      continue;
    }

    const ts = Number(row.ts);
    if (!Number.isFinite(ts)) continue;

    let list = null;
    if (payload && Array.isArray(payload.list)) list = payload.list;
    else if (payload && payload.data && Array.isArray(payload.data.list)) list = payload.data.list;
    if (!list) continue;

    allTs.push(ts);

    for (const item of list) {
      const uid = item.uid != null ? String(item.uid) : null;
      if (!uid) continue;

      const nickname = item.nickname || ('用户 ' + uid);
      const score = Number(item.score);
      if (!Number.isFinite(score)) continue;

      const buffTime = Number(item.buffTime) || 0;

      if (!userMap.has(uid)) {
        userMap.set(uid, { uid: uid, nickname: nickname, points: [] });
      }
      userMap.get(uid).points.push({ ts: ts, score: score, buffTime: buffTime });
    }
  }

  allTs.sort(function (a, b) { return a - b; });
  const uniqueTs = Array.from(new Set(allTs));

  const users = Array.from(userMap.values());
  const colors = generateColors(users.length);

  const realSeries = [];
  const hitSeries = [];

  users.forEach(function (u, i) {
    u.points.sort(function (a, b) { return a.ts - b.ts; });
    const data = u.points.map(function (p) { return [p.ts, p.score]; });

    const buffMap = new Map();
    for (const p of u.points) buffMap.set(p.ts, p.buffTime);

    const color = colors[i];

    realSeries.push({
      id: 'uid-' + u.uid,
      name: u.nickname,
      type: 'line',
      data: data,
      smooth: true,
      showSymbol: false,
      triggerLineEvent: true,
      lineStyle: { width: 1.8 },
      color: color,
      _uid: u.uid,
      _buffMap: buffMap,
      _isHit: false,
    });

    hitSeries.push({
      id: 'hit-' + u.uid,
      name: u.nickname,
      type: 'line',
      data: data,
      smooth: true,
      showSymbol: false,
      triggerLineEvent: true,
      lineStyle: {
        width: 20,
        opacity: 0.001,
        color: color,
      },
      color: color,
      silent: false,
      emphasis: {
        lineStyle: { width: 20, opacity: 0.001 },
      },
      tooltip: { show: false },
      legendHoverLink: false,
      z: 10,
      _uid: u.uid,
      _isHit: true,
    });
  });

  return {
    series: realSeries.concat(hitSeries),
 realSeriesNames: users.map(function (u) { return u.nickname; }),
 timestamps: uniqueTs,
 parseErrors: parseErrors,
 firstErrors: firstErrors,
  };
}

// ---------- 6. 加载单个轮次（带缓存） ----------
async function loadRoundData(name) {
  if (roundCache.has(name)) return roundCache.get(name);

  const cfg = dbConfigs.find(function (c) { return c.name === name; });
  if (!cfg) throw new Error('未知轮次：' + name);

  const { metaRows, sampleRows } = await queryDb(cfg.url);
  const parsed = buildChartData(sampleRows);

  const result = {
    metaRows: metaRows,
    sampleRows: sampleRows,
    series: parsed.series,
    realSeriesNames: parsed.realSeriesNames,
    timestamps: parsed.timestamps,
    parseErrors: parsed.parseErrors,
    firstErrors: parsed.firstErrors,
  };

  roundCache.set(name, result);
  return result;
}

// ---------- 7. 选中 / 视觉更新 ----------
function getActiveName() {
  return selectedSeriesName || hoveredSeriesName;
}

function updateVisual() {
  if (!chart || !currentSeriesMeta.length) return;
  const active = getActiveName();

  const update = currentSeriesMeta.map(function (m) {
    const isActive = active === m.name;
    const dim = active && !isActive;
    return {
      id: m.id,
      lineStyle: {
        width: isActive ? 3 : 1.8,
        opacity: dim ? 0.12 : 1,
      },
    };
  });

  chart.setOption({ series: update });
}

function refreshTooltip() {
  if (!chart || !lastPointer) return;
  try {
    chart.dispatchAction({
      type: 'showTip',
      x: lastPointer.x,
      y: lastPointer.y,
    });
  } catch (_) {}
}

function toggleSelect(name) {
  if (!name) return;
  selectedSeriesName = (selectedSeriesName === name) ? null : name;
  updateVisual();
  refreshTooltip();
}

function clearSelection() {
  if (selectedSeriesName === null) return;
  selectedSeriesName = null;
  updateVisual();
  refreshTooltip();
}

// ---------- 7.5 时间轴刻度：根据可见范围动态计算 ----------
function niceStep(span, targetTicks) {
  const rough = span / targetTicks;
  const pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
  const candidates = [1, 2, 5, 10].map(function (m) { return m * pow10; });
  // 额外加入毫秒友好步长
  if (pow10 <= 100) {
    candidates.push(100, 200, 500, 1000, 2000, 5000);
  }
  candidates.sort(function (a, b) { return a - b; });
  for (const c of candidates) {
    if (c >= rough) return c;
  }
  return candidates[candidates.length - 1];
}

function updateAxisInterval() {
  if (!chart) return;
  const opt = chart.getOption();
  const dz = opt.dataZoom && opt.dataZoom[0];
  let start = dz && dz.startValue != null ? dz.startValue : currentMinTs;
  let end = dz && dz.endValue != null ? dz.endValue : currentMaxTs;

  // 如果 startValue/endValue 不可用，退回到 start/end 百分比
  if (dz && (start == null || end == null) && dz.start != null && dz.end != null) {
    const span = currentMaxTs - currentMinTs;
    start = currentMinTs + span * (dz.start / 100);
    end = currentMinTs + span * (dz.end / 100);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;

  const visibleSpan = end - start;
  // 目标刻度数：按图表宽度粗略估算，约 80px 一个
  const width = chart.getWidth() || 600;
  const targetTicks = Math.max(3, Math.floor(width / 80));
  const step = niceStep(visibleSpan, targetTicks);

  chart.setOption({
    xAxis: {
      interval: step,
      axisLabel: {
        formatter: function (value) {
          return formatTimeLabel(value, step);
        },
      },
    },
  });
}

function formatTimeLabel(value, step) {
  const d = new Date(value);
  const pad = function (n) { return n < 10 ? '0' + n : String(n); };
  const base = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  if (step < 1000) {
    return base + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }
  return base;
}

// ---------- 8. 图表事件绑定 ----------
function bindChartEvents() {
  if (!chart || chart._bound) return;
  chart._bound = true;

  const zr = chart.getZr();

  zr.on('mousemove', function (e) {
    lastPointer = { x: e.offsetX, y: e.offsetY };
  });

  zr.on('click', function (e) {
    lastPointer = { x: e.offsetX, y: e.offsetY };
    if (!e.target) {
      clearSelection();
    }
  });

  chart.on('mouseover', function (params) {
    if (params.componentType === 'series') {
      clearTimeout(hoverTimer);
      hoveredSeriesName = params.seriesName;
      updateVisual();
    }
  });

  chart.on('mouseout', function (params) {
    if (params.componentType === 'series') {
      hoverTimer = setTimeout(function () {
        hoveredSeriesName = null;
        updateVisual();
      }, 80);
    }
  });

  chart.on('globalout', function () {
    clearTimeout(hoverTimer);
    hoveredSeriesName = null;
    lastPointer = null;
    updateVisual();
  });

  chart.on('click', function (params) {
    if (params.componentType === 'series' && params.seriesName) {
      if (params.event) {
        const ox = typeof params.event.offsetX === 'number'
        ? params.event.offsetX
        : (params.event.event && params.event.event.offsetX);
        const oy = typeof params.event.offsetY === 'number'
        ? params.event.offsetY
        : (params.event.event && params.event.event.offsetY);
        if (typeof ox === 'number' && typeof oy === 'number') {
          lastPointer = { x: ox, y: oy };
        }
      }
      toggleSelect(params.seriesName);
    }
  });

  // dataZoom 变化时重算刻度密度
  chart.on('dataZoom', function () {
    updateAxisInterval();
  });
}

// ---------- 9. 渲染图表 ----------
function renderChart(series, realSeriesNames, timestamps) {
  if (!chart) {
    chart = echarts.init(chartEl, 'light');
    bindChartEvents();
  }

  selectedSeriesName = null;
  hoveredSeriesName = null;

  currentSeriesMeta = series.filter(function (s) {
    return !s._isHit;
  }).map(function (s) {
    return { id: s.id, name: s.name };
  });

  currentMinTs = timestamps.length ? timestamps[0] : 0;
  currentMaxTs = timestamps.length ? timestamps[timestamps.length - 1] : 1;

  let startValue = currentMinTs;
  let endValue = currentMaxTs;
  if (timestamps.length > 1) {
    const span = currentMaxTs - currentMinTs;
    if (span > 0) {
      startValue = currentMaxTs - span * 0.35;
      endValue = currentMaxTs + span * 0.02;
    }
  }

  // 初始刻度步长
  const initialSpan = Math.max(1, endValue - startValue);
  const width = chart.getWidth() || 600;
  const initialTicks = Math.max(3, Math.floor(width / 80));
  const initialStep = niceStep(initialSpan, initialTicks);

  const option = {
    backgroundColor: '#ffffff',
    color: BASE_COLORS,
    animation: false,
    grid: {
      left: 12,
      right: 16,
      top: 72,
      bottom: 112,
      containLabel: true,
    },
    legend: {
      type: 'scroll',
      top: 8,
      left: 12,
      right: 12,
      data: realSeriesNames,
      selectedMode: false,
      itemWidth: 14,
      itemHeight: 8,
      itemGap: 10,
      textStyle: { color: '#6b7280', fontSize: 11 },
      pageTextStyle: { color: '#6b7280', fontSize: 10 },
      pageIconColor: '#6D8FF0',
      pageIconInactiveColor: '#d1d5db',
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      appendToBody: true,
      extraCssText: 'z-index: 999999; pointer-events: none;',
      backgroundColor: 'rgba(255,255,255,0.98)',
 borderColor: '#e5e7eb',
 borderWidth: 1,
 textStyle: { color: '#1f2937', fontSize: 12 },
 axisPointer: {
   type: 'line',
   lineStyle: { color: '#9ca3af', width: 1, type: 'dashed' },
 },
 formatter: function (params) {
   if (!params || !params.length) return '';

   var list = params.filter(function (p) {
     const s = series[p.seriesIndex];
     return !(s && s._isHit);
   });
   if (!list.length) return '';

   const active = getActiveName();
   if (active) {
     const filtered = list.filter(function (p) {
       return p.seriesName === active;
     });
     if (filtered.length) list = filtered;
   }

   const ts = list[0].value[0];
   const d = new Date(ts);
   const pad = function (n) { return n < 10 ? '0' + n : String(n); };
   const timeStr =
   d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
   ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
   '.' + String(d.getMilliseconds()).padStart(3, '0');

   const sorted = list.slice().sort(function (a, b) {
     return (b.value[1] || 0) - (a.value[1] || 0);
   });

   let html =
   '<div style="font-weight:600;margin-bottom:6px;font-size:12px;">' +
   timeStr + '</div>';
   html += '<div style="max-height:260px;overflow-y:auto;min-width:160px;">';

   for (const p of sorted) {
     const s = series[p.seriesIndex];
     const buff = s && s._buffMap ? s._buffMap.get(ts) : undefined;
     const score = p.value[1];
     const scoreStr =
     typeof score === 'number'
     ? score.toLocaleString('zh-CN', { maximumFractionDigits: 0 })
     : score;

     html += '<div style="display:flex;align-items:center;gap:6px;padding:2px 0;font-size:12px;">';
     html += '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;flex-shrink:0;background:' +
     p.color + ';"></span>';
     html += '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
     p.seriesName + '</span>';
     html += '<span style="font-weight:600;font-variant-numeric:tabular-nums;">' +
     scoreStr + '</span>';
     if (buff != null) {
       html += '<span style="color:#9ca3af;font-size:11px;">×' + buff + '</span>';
     }
     html += '</div>';
   }

   html += '</div>';
   return html;
 },
    },
    xAxis: {
      type: 'value',
      min: currentMinTs,
      max: currentMaxTs,
      axisLine: { lineStyle: { color: '#d1d5db' } },
      axisTick: { show: false },
      axisLabel: {
        color: '#6b7280',
        fontSize: 11,
        hideOverlap: true,
        formatter: function (value) {
          return formatTimeLabel(value, initialStep);
        },
      },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: '#6b7280',
        fontSize: 11,
        formatter: function (v) {
          if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1) + 'M';
          if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(0) + 'k';
          return String(v);
        },
      },
      splitLine: { lineStyle: { color: '#f3f4f6', type: 'solid' } },
    },
    dataZoom: [
      {
        type: 'inside',
        xAxisIndex: 0,
        filterMode: 'none',
        zoomOnMouseWheel: true,
        moveOnMouseMove: true,
        moveOnMouseWheel: false,
        zoomOnPinch: true,
      },
      {
        type: 'slider',
        xAxisIndex: 0,
        filterMode: 'none',
        height: 44,
        bottom: 12,
        borderColor: '#e5e7eb',
        backgroundColor: '#f9fafb',
        fillerColor: 'rgba(109,143,240,0.12)',
 handleSize: '160%',
 moveHandleSize: 18,
 showDetail: false,
 brushSelect: false,
 handleStyle: { color: '#6D8FF0', borderColor: '#6D8FF0' },
 textStyle: { color: '#6b7280', fontSize: 10 },
 rangeMode: ['value', 'value'],
 startValue: startValue,
 endValue: endValue,
      },
    ],
    series: series.map(function (s) {
      return {
        id: s.id,
        name: s.name,
        type: s.type,
        data: s.data,
        smooth: s.smooth,
        showSymbol: s.showSymbol,
        triggerLineEvent: s.triggerLineEvent,
        lineStyle: s.lineStyle,
        color: s.color,
        silent: s.silent,
        emphasis: s.emphasis,
        tooltip: s.tooltip,
        legendHoverLink: s.legendHoverLink,
        z: s.z,
      };
    }),
  };

  chart.setOption(option, true);
  updateAxisInterval();
}

// ---------- 10. 渲染下拉菜单 ----------
function renderRoundSelect() {
  roundSelectEl.innerHTML = '';

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = '请选择轮次…';
  placeholder.disabled = true;
  placeholder.selected = true;
  roundSelectEl.appendChild(placeholder);

  for (const cfg of dbConfigs) {
    const opt = document.createElement('option');
    opt.value = cfg.name;
    opt.textContent = cfg.name;
    roundSelectEl.appendChild(opt);
  }
}

// ---------- 11. 选择轮次并渲染 ----------
async function selectRound(name) {
  if (!name) return;
  const token = ++selectionToken;

  try {
    setStatus('加载 ' + name + '…');
    const data = await loadRoundData(name);
    if (token !== selectionToken) return;

    if (!data.sampleRows || data.sampleRows.length === 0) {
      setStatus(name + '：samples 表中没有数据', true);
      return;
    }

    if (data.metaRows && data.metaRows.length > 0) {
      const m = data.metaRows[0];
      const parts = [];
      if (m.created_at) parts.push('创建: ' + m.created_at);
      if (m.interval_ms) parts.push('间隔: ' + m.interval_ms + 'ms');
      if (m.url) parts.push(m.url);
      metaBadgeEl.textContent = parts.join(' · ');
      metaBadgeEl.title = parts.join('\n');
    } else {
      metaBadgeEl.textContent = name;
      metaBadgeEl.title = name;
    }

    const realCount = data.realSeriesNames.length;
    if (realCount === 0) {
      let msg = name + '：未能解析出有效用户数据';
      if (data.parseErrors > 0) {
        msg += '（' + data.parseErrors + ' 条 raw 解析失败：' + data.firstErrors[0].error + '）';
      }
      setStatus(msg, true);
      return;
    }

    renderChart(data.series, data.realSeriesNames, data.timestamps);

    let statusMsg = '样本数：' + data.sampleRows.length + ' · 用户数：' + realCount;
    if (data.parseErrors > 0) statusMsg += ' · 跳过 ' + data.parseErrors + ' 条解析失败';
    setStatus(statusMsg);

    if (data.parseErrors > 0) console.warn(name + ' 部分 raw 解析失败：', data.firstErrors);
  } catch (err) {
    if (token !== selectionToken) return;
    console.error(err);
    setStatus('加载失败：' + (err && err.message ? err.message : String(err)), true);
  }
}

// ---------- 12. 主流程 ----------
async function main() {
  try {
    setStatus('读取 data.json…');
    dbConfigs = await fetchDbConfigs();
    renderRoundSelect();

    roundSelectEl.addEventListener('change', function () {
      selectRound(roundSelectEl.value);
    });

    const first = dbConfigs[0];
    roundSelectEl.value = first.name;
    await selectRound(first.name);
  } catch (err) {
    console.error(err);
    roundSelectEl.disabled = true;
    setStatus('加载失败：' + (err && err.message ? err.message : String(err)), true);
  }
}

let resizeTimer = null;
window.addEventListener('resize', function () {
  if (!chart) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(function () {
    chart.resize();
    updateAxisInterval();
  }, 150);
});

main();
})();
