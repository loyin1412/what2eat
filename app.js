(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  var RATING_MAX = 5;
  var COST_MAX = 500;

  var PAGE_SIZE = 25;
  var MAX_POIS = 200;               // 高德单次检索最多 8 页 200 条，再多翻也是空
  var CELL_MAX = 200;               // 单块区域最多能拿的条数
  var TILE_DELAY = 160;             // 每次请求前的间隔，避免触发高德 QPS 限制
  var MAX_PARKING = 100;
  var PARKING_TYPE = '150904';      // 高德分类：停车场
  var PARKING_NEAR_M = 80;          // 门店周边多少米内有停车场算「可停车」
  var FALLBACK_KEYWORD = '餐厅';

  var state = {
    map: null,
    geocoder: null,
    circle: null,
    infoWindow: null,
    markers: {},
    center: null,
    radius: 0,
    totalCount: 0,
    pickedPlace: null,
    pois: [],
    rawAll: [],
    parkingLots: [],
    activeKeyword: '',
    filtered: [],
    pickedIds: {},
    currentPick: null,
    busy: false,
    rolling: false
  };

  var filters = {
    ratingMin: 0,
    ratingMax: RATING_MAX,
    costMin: 0,
    costMax: COST_MAX,
    cuisines: {},
    parking: false,
    groupbuy: false,
    sort: 'rating'
  };

  /* ---------------- 初始化 ---------------- */

  function boot() {
    if (typeof AMap === 'undefined') {
      showMapFallback();
      return;
    }
    AMap.plugin(['AMap.Geocoder', 'AMap.PlaceSearch'], initMap);
  }

  function initMap() {
    state.map = new AMap.Map('map', {
      zoom: 12,
      center: [116.397428, 39.90923],
      viewMode: '2D',
      mapStyle: 'amap://styles/whitesmoke',
      resizeEnable: true
    });

    state.geocoder = new AMap.Geocoder({ city: '全国' });
    state.infoWindow = new AMap.InfoWindow({ offset: new AMap.Pixel(0, -18) });

    initSliders();
    initPlaceSuggest();
    bindUI();
  }

  function showMapFallback() {
    var wrap = $('#mapWrap');
    wrap.innerHTML = '<div class="map-fallback">' +
      '<strong>地图脚本没有加载成功</strong>' +
      '<span>请检查网络，或确认高德 key 是「Web 端（JS API）」类型。</span>' +
      '</div>';
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindUI() {
    $('#searchBtn').addEventListener('click', runSearch);

    $('#placeInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') runSearch();
    });

    $('#radiusInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') runSearch();
    });

    $('#cuisineChips').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-cuisine]');
      if (!btn) return;
      var name = btn.dataset.cuisine;
      if (filters.cuisines[name]) delete filters.cuisines[name];
      else filters.cuisines[name] = true;
      renderCuisineChips();
      applyFilters();
      fitCandidates();
    });

    $('#parkingOnly').addEventListener('change', function (e) {
      filters.parking = e.target.checked;
      applyFilters();
      fitCandidates();
    });

    $('#groupOnly').addEventListener('change', function (e) {
      filters.groupbuy = e.target.checked;
      applyFilters();
      fitCandidates();
    });

    var kwTimer = null;
    $('#keywordInput').addEventListener('input', function (e) {
      var kw = e.target.value.trim();
      clearTimeout(kwTimer);
      kwTimer = setTimeout(function () { searchByKeyword(kw); }, 700);
    });

    $('#sortSelect').addEventListener('change', function (e) {
      filters.sort = e.target.value;
      applyFilters();
    });

    $('#resetBtn').addEventListener('click', function () {
      filters.cuisines = {};
      filters.parking = false;
      filters.groupbuy = false;
      filters.sort = 'rating';
      $('#parkingOnly').checked = false;
      $('#groupOnly').checked = false;
      $('#keywordInput').value = '';
      $('#sortSelect').value = 'rating';
      resetSliders();
      state.activeKeyword = null;
      searchByKeyword('');
    });

    $('#drawBtn').addEventListener('click', startDraw);

    $('#list').addEventListener('click', function (e) {
      var li = e.target.closest('.item');
      if (!li) return;
      var poi = findPoi(li.dataset.id);
      if (poi) focusPoi(poi);
    });
  }

  /* ---------------- 搜索主流程 ---------------- */

  function setHint(text, isErr) {
    var el = $('#searchHint');
    el.textContent = text;
    el.className = 'hint' + (isErr ? ' err' : '');
    setLoaderStatus(text);
  }

  /* ---------------- 加载遮罩 + 跳障碍小游戏 ---------------- */

  var game = {
    raf: 0,
    running: false,
    score: 0,
    speed: 4.6,
    gap: 480,
    flash: 0,
    ground: 0,
    player: { x: 56, y: 0, w: 22, h: 24, vy: 0, grounded: true },
    rocks: [],
    cleanup: null
  };

  function showLoader() {
    $('#loader').hidden = false;
    $('#loaderStatus').textContent = '正在定位';
    startGame();
  }

  function hideLoader() {
    if ($('#loader').hidden) return;
    $('#loader').hidden = true;
    stopGame();
  }

  function setLoaderStatus(text) {
    if ($('#loader').hidden) return;
    $('#loaderStatus').textContent = text;
  }

  function startGame() {
    if (game.running) return;

    var canvas = $('#gameCanvas');
    var ctx = canvas.getContext('2d');
    var W = canvas.width;
    var H = canvas.height;

    game.running = true;
    game.score = 0;
    game.speed = 4.6;
    game.gap = 480;
    game.flash = 0;
    game.rocks = [];
    game.ground = H - 30;
    game.player.y = game.ground - game.player.h;
    game.player.vy = 0;
    game.player.grounded = true;
    game.dead = false;

    function reset() {
      game.score = 0;
      game.speed = 4.6;
      game.gap = 480;
      game.flash = 0;
      game.dead = false;
      game.rocks = [];
      game.player.y = game.ground - game.player.h;
      game.player.vy = 0;
      game.player.grounded = true;
    }

    function jump() {
      if (game.dead) { reset(); return; }
      if (!game.player.grounded) return;
      game.player.vy = -10.6;
      game.player.grounded = false;
    }

    function onKey(e) {
      if (e.code === 'Space' || e.key === ' ' || e.key === 'ArrowUp') {
        e.preventDefault();
        jump();
      }
    }

    canvas.onpointerdown = function (e) {
      e.preventDefault();
      jump();
    };
    document.addEventListener('keydown', onKey);

    game.cleanup = function () {
      document.removeEventListener('keydown', onKey);
      canvas.onpointerdown = null;
    };

    function spawn() {
      game.rocks.push({
        x: W + 10,
        w: 14 + Math.random() * 10,
        h: 18 + Math.random() * 16,
        passed: false
      });
    }

    function draw() {
      ctx.clearRect(0, 0, W, H);

      var sky = ctx.createLinearGradient(0, 0, 0, H);
      sky.addColorStop(0, '#faf4ea');
      sky.addColorStop(1, '#efe2d1');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, W, H);

      ctx.strokeStyle = '#d9c7b3';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, game.ground + 0.5);
      ctx.lineTo(W, game.ground + 0.5);
      ctx.stroke();

      ctx.fillStyle = game.flash > 0 ? '#c0392b' : '#bb9270';
      game.rocks.forEach(function (r) {
        ctx.fillRect(r.x, game.ground - r.h, r.w, r.h);
      });

      var p = game.player;
      ctx.fillStyle = game.flash > 0 ? '#c0392b' : '#8c4a2f';
      ctx.fillRect(p.x, p.y, p.w, p.h);

      ctx.fillStyle = '#fffdfa';
      ctx.fillRect(p.x + p.w - 8, p.y + 5, 4, 4);

      // 右上角计分
      ctx.fillStyle = '#8c4a2f';
      ctx.font = 'bold 17px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      ctx.fillText(String(game.score), W - 14, 10);

      if (game.dead) {
        ctx.fillStyle = 'rgba(255, 253, 250, .84)';
        ctx.fillRect(0, 0, W, H);

        ctx.fillStyle = '#c0392b';
        ctx.font = 'bold 17px ui-sans-serif, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('撞到了 · 本局 ' + game.score + ' 个', W / 2, H / 2 - 12);

        ctx.fillStyle = '#8c4a2f';
        ctx.font = '13px ui-sans-serif, system-ui, sans-serif';
        ctx.fillText('按空格或点一下重来', W / 2, H / 2 + 14);
      }
    }

    var last = 0;

    function step(t) {
      if (!game.running) return;

      var dt = last ? Math.min((t - last) / 16.67, 3) : 1;
      last = t;

      if (game.dead) {
        draw();
        game.raf = requestAnimationFrame(step);
        return;
      }

      var p = game.player;

      p.vy += 0.62 * dt;
      p.y += p.vy * dt;

      if (p.y >= game.ground - p.h) {
        p.y = game.ground - p.h;
        p.vy = 0;
        p.grounded = true;
      }

      game.gap -= game.speed * dt;
      if (game.gap <= 0) {
        spawn();
        game.gap = Math.max(150, 230 + Math.random() * 170 - game.speed * 14);
      }

      for (var i = game.rocks.length - 1; i >= 0; i--) {
        var r = game.rocks[i];
        r.x -= game.speed * dt;

        if (!r.passed && r.x + r.w < p.x) {
          r.passed = true;
          game.score++;
          game.speed = Math.min(9.4, 4.6 + game.score * 0.12);
        }

        if (r.x < p.x + p.w && r.x + r.w > p.x &&
            game.ground - r.h < p.y + p.h && game.ground > p.y) {
          game.dead = true;
          game.flash = 14;
        }

        if (r.x + r.w < -20) game.rocks.splice(i, 1);
      }

      if (game.flash > 0) game.flash -= dt;

      draw();
      game.raf = requestAnimationFrame(step);
    }

    game.raf = requestAnimationFrame(step);
  }

  function stopGame() {
    game.running = false;
    if (game.raf) cancelAnimationFrame(game.raf);
    game.raf = 0;
    if (game.cleanup) {
      game.cleanup();
      game.cleanup = null;
    }
  }

  // 地点输入提示：同名地点（比如好几个「万达广场」）能选具体的那个
  function initPlaceSuggest() {
    if (AMap.AutoComplete) { setupSuggest(); return; }

    // 输入提示在 JS API 2.0 里是插件，要单独加载
    AMap.plugin(['AMap.AutoComplete'], function () {
      if (AMap.AutoComplete) setupSuggest();
    });
  }

  function setupSuggest() {
    var ac = new AMap.AutoComplete({ city: '全国', citylimit: false });
    var input = $('#placeInput');
    var box = $('#placeSuggest');
    var timer = null;
    var tips = [];
    var active = -1;

    function hide() {
      box.hidden = true;
      box.innerHTML = '';
      tips = [];
      active = -1;
    }

    function paint() {
      Array.prototype.forEach.call(box.children, function (el, i) {
        el.classList.toggle('on', i === active);
      });
    }

    function choose(i) {
      var t = tips[i];
      if (!t || !t.location) return;

      input.value = t.name;
      state.pickedPlace = {
        lng: t.location.lng,
        lat: t.location.lat,
        formatted: [t.name, t.district, t.address].filter(Boolean).join(' ')
      };
      hide();
      setHint('已选定「' + state.pickedPlace.formatted + '」，设好半径就点搜索。');
    }

    function render(list) {
      tips = list;
      active = -1;

      if (!list.length) { hide(); return; }

      box.innerHTML = list.map(function (t, i) {
        var sub = [t.district, t.address].filter(Boolean).join(' · ');
        return '<div class="suggest-item" data-i="' + i + '"><b>' + esc(t.name) + '</b>' +
          (sub ? '<span>' + esc(sub) + '</span>' : '') + '</div>';
      }).join('');

      box.hidden = false;
    }

    input.addEventListener('input', function () {
      state.pickedPlace = null;
      var kw = input.value.trim();
      clearTimeout(timer);

      if (!kw) { hide(); return; }

      timer = setTimeout(function () {
        ac.search(kw, function (status, result) {
          if (status !== 'complete' || !result || !result.tips) { hide(); return; }
          render(result.tips.filter(function (t) { return t.location; }).slice(0, 8));
        });
      }, 220);
    });

    input.addEventListener('keydown', function (e) {
      if (box.hidden) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        active = Math.min(active + 1, tips.length - 1);
        paint();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        active = Math.max(active - 1, 0);
        paint();
      } else if (e.key === 'Enter' && active >= 0) {
        e.preventDefault();
        choose(active);
      } else if (e.key === 'Escape') {
        hide();
      }
    });

    box.addEventListener('mousedown', function (e) {
      var item = e.target.closest('.suggest-item');
      if (!item) return;
      e.preventDefault();
      choose(Number(item.dataset.i));
    });

    document.addEventListener('click', function (e) {
      if (!box.hidden && !e.target.closest('.place-field')) hide();
    });
  }

  function resolvePlace(place) {
    if (state.pickedPlace) {
      return Promise.resolve({
        lnglat: new AMap.LngLat(state.pickedPlace.lng, state.pickedPlace.lat),
        formatted: state.pickedPlace.formatted
      });
    }
    return locate(place);
  }

  function runSearch() {
    if (state.busy) return;

    var place = $('#placeInput').value.trim();
    var radiusKm = Number($('#radiusInput').value);

    if (!place) {
      setHint('先输入一个地点，例如「五道口」或「杭州西湖文化广场」。', true);
      $('#placeInput').focus();
      return;
    }
    if (!isFinite(radiusKm) || radiusKm < 0.1) {
      setHint('半径至少 0.1 km 哦。', true);
      $('#radiusInput').focus();
      return;
    }

    var radius = Math.round(radiusKm * 1000);

    state.busy = true;
    $('#searchBtn').disabled = true;
    setHint('正在定位…');
    showLoader();

    resolvePlace(place)
      .then(function (geo) {
        state.center = geo.lnglat;
        state.radius = radius;
        drawScope(geo.lnglat, radius);
        setHint('已定位到「' + geo.formatted + '」，正在抓取半径 ' + radiusKm + ' km 内的餐馆…');
        return fetchAll(geo.lnglat, radius);
      })
      .then(function (res) {
        state.totalCount = res.total;
        if (!res.pois.length) return res.pois;
        setHint('抓到 ' + res.pois.length + ' 家，正在核对周边停车场…');
        return fetchParking(state.center, radius).then(function (lots) {
          state.parkingLots = lots;
          markParking(res.pois, lots);
          return res.pois;
        });
      })
      .then(function (pois) {
        state.rawAll = pois;
        state.pois = pois;
        state.activeKeyword = '';
        state.pickedIds = {};
        state.currentPick = null;
        filters.cuisines = {};
        $('#drawBox').hidden = true;
        renderCuisineChips();
        syncGroupbuy(pois);
        renderMarkers();
        applyFilters();
        fitCandidates();

        if (!pois.length) {
          setHint('这个范围里没抓到餐馆，试试放大半径或换个地点。', true);
        } else if (state.totalCount > pois.length) {
          setHint('半径 ' + radiusKm + ' km 内共 ' + state.totalCount + ' 家，本次抓到 ' +
            pois.length + ' 家，筛完剩 ' + state.filtered.length + ' 家。');
        } else {
          setHint('半径 ' + radiusKm + ' km 内抓到 ' + pois.length + ' 家，筛完剩 ' + state.filtered.length + ' 家。');
        }
      })
      .catch(function (err) {
        setHint(err && err.message ? err.message : '搜索失败，请稍后再试。', true);
      })
      .then(function () {
        state.busy = false;
        $('#searchBtn').disabled = false;
        hideLoader();
      });
  }

  var kwSeq = 0;

  // 关键词不是本地字符串过滤，而是把这个词丢回高德重新检索一遍周边
  function searchByKeyword(kw) {
    if (!state.center) {
      setHint('先输入地点搜索一次，再用关键词细化。', true);
      return;
    }
    if (kw === state.activeKeyword) {
      applyFilters();
      return;
    }

    state.activeKeyword = kw;
    var seq = ++kwSeq;

    if (!kw) {
      state.pois = state.rawAll.slice();
      afterPoolChange();
      if (state.rawAll.length) setHint('已回到全部 ' + state.rawAll.length + ' 家候选。');
      return;
    }

    setHint('正在按「' + kw + '」重新检索…');

    collect(state.center, state.radius, kw, MAX_POIS, '050000').then(function (res) {
      if (seq !== kwSeq) return;

      var pois = dedupeAndNormalize(res.pois);
      markParking(pois, state.parkingLots);
      state.pois = pois;
      afterPoolChange();

      if (!pois.length) {
        setHint('半径 ' + (state.radius / 1000).toFixed(1) + ' km 内没找到「' + kw + '」，换个词试试。', true);
      } else if (res.total > pois.length) {
        setHint('关键词「' + kw + '」共 ' + res.total + ' 家，取了最近 ' + pois.length + ' 家，筛完剩 ' + state.filtered.length + ' 家。');
      } else {
        setHint('关键词「' + kw + '」抓到 ' + pois.length + ' 家，筛完剩 ' + state.filtered.length + ' 家。');
      }
    });
  }

  function afterPoolChange() {
    state.pickedIds = {};
    state.currentPick = null;
    filters.cuisines = {};
    $('#drawBox').hidden = true;
    renderCuisineChips();
    renderMarkers();
    applyFilters();
    fitCandidates();
  }

  function locate(place) {
    return new Promise(function (resolve, reject) {
      // 先当 POI 找（“五道口”“西湖文化广场”这类地名），找不到再当地址解析
      var ps = new AMap.PlaceSearch({ pageSize: 10, pageIndex: 1, citylimit: false });
      ps.search(place, function (status, result) {
        var dims = (result && result.poiList && result.poiList.pois) || [];
        var hit = dims.filter(function (p) { return p.location; })[0];

        if (hit) {
          var name = [hit.cityname, hit.adname, hit.name].filter(Boolean).join(' ');
          resolve({
            lnglat: { lng: hit.location.lng, lat: hit.location.lat },
            formatted: name || place
          });
          return;
        }

        state.geocoder.getLocation(place, function (geoStatus, geoResult) {
          if (geoStatus === 'complete' && geoResult.geocodes && geoResult.geocodes.length) {
            var gc = geoResult.geocodes[0];
            resolve({
              lnglat: { lng: gc.location.lng, lat: gc.location.lat },
              formatted: gc.formattedAddress || place
            });
          } else {
            reject(new Error('没找到「' + place + '」，换个更具体的名称试试（比如加上城市或商圈）。'));
          }
        });
      });
    });
  }

  // 所有高德请求统一排队，全局最多 2 路并发，避免被限流导致丢数据
  var reqActive = 0;
  var reqWaiters = [];

  function pump() {
    while (reqActive < 2 && reqWaiters.length) {
      reqWaiters.shift()();
    }
  }

  function enqueue(fn) {
    return new Promise(function (resolve, reject) {
      function run() {
        reqActive++;
        fn().then(function (v) {
          reqActive--;
          pump();
          resolve(v);
        }, function (e) {
          reqActive--;
          pump();
          reject(e);
        });
      }

      if (reqActive < 2) run();
      else reqWaiters.push(run);
    });
  }

  function requestOnce(center, radius, pageIndex, keyword, type) {
    return new Promise(function (resolve) {
      var ps = new AMap.PlaceSearch({
        type: type || '050000',
        pageSize: PAGE_SIZE,
        pageIndex: pageIndex,
        extensions: 'all',
        citylimit: false
      });

      ps.searchNearBy(keyword, [center.lng, center.lat], Math.min(radius, 50000), function (status, result) {
        if (status === 'complete' && result && result.poiList) {
          resolve({ pois: result.poiList.pois || [], count: result.poiList.count || 0, error: null });
        } else {
          resolve({
            pois: [],
            count: 0,
            error: (result && result.info) || status || 'unknown'
          });
        }
      });
    });
  }

  // 重试放在队列外面，否则重试请求会占着槽位等自己，直接死锁
  function searchPage(center, radius, pageIndex, keyword, type, retried) {
    return enqueue(function () {
      return sleep(TILE_DELAY).then(function () {
        return requestOnce(center, radius, pageIndex, keyword, type);
      });
    }).then(function (res) {
      if (res.error && !retried) {
        return sleep(400).then(function () {
          return searchPage(center, radius, pageIndex, keyword, type, true);
        });
      }
      return res;
    });
  }

  // 高德单次检索最多 8 页 200 条，所以范围一大就切成田字格，逐格抓完再合并
  function fetchAll(center, radius) {
    return searchPage(center, radius, 1, '', '050000').then(function (probe) {
      var total = probe.count || 0;
      if (!total) return { pois: [], total: 0 };

      if (total <= CELL_MAX) {
        return collectFrom(probe, center, radius, total).then(function (list) {
          return { pois: finish(list, center, radius), total: total };
        });
      }

      // 大范围：切成田字格，逐格抓（每格不超过 200 条），再按真实距离合并
      var n = radius <= 1500 ? 2 : 4;
      var step = (radius * 2) / n;
      var tileR = Math.sqrt(2) * step / 2 * 1.06;
      var start = -radius + step / 2;
      var acc = [];
      var done = 0;
      var tasks = [];

      for (var i = 0; i < n; i++) {
        for (var j = 0; j < n; j++) {
          (function (pt) {
            tasks.push(function () {
              return searchPage(pt, tileR, 1, '', '050000').then(function (p1) {
                return collectFrom(p1, pt, tileR, p1.count || 0);
              }).then(function (list) {
                acc = acc.concat(list);
                done++;
                setHint('范围有点大，正在分区抓取 ' + done + '/' + (n * n) + ' 片…');
              });
            });
          })(offsetPoint(center, start + i * step, start + j * step));
        }
      }

      return Promise.all(tasks.map(function (t) { return t(); })).then(function () {
        return { pois: finish(acc, center, radius), total: total };
      });
    });
  }

  // 单个菜系子类也超过 200 条时，在这个子类内部再切田字格
  // 从已经拿到的第一页开始，把剩下的页翻完
  function collectFrom(page1, center, radius, count, type) {
    var seen = {};
    var out = [];

    function absorb(list) {
      (list || []).forEach(function (p) {
        if (!p || !p.id || seen[p.id]) return;
        seen[p.id] = true;
        out.push(p);
      });
    }

    absorb(page1.pois);

    var pages = Math.min(Math.ceil(count / PAGE_SIZE), Math.floor(CELL_MAX / PAGE_SIZE));
    var chain = Promise.resolve();

    for (var i = 2; i <= pages; i++) {
      chain = chain.then(function (idx) {
        return searchPage(center, radius, idx, '', type || '050000').then(function (res) {
          absorb(res.pois);
        });
      }.bind(null, i));
    }

    return chain.then(function () { return out; });
  }

  // 按到用户中心点的真实距离重算并裁掉圆圈外的（田字格会溢出圆）
  function finish(list, center, radius) {
    var pois = dedupeAndNormalize(list);

    pois.forEach(function (p) {
      p.distance = Math.round(distanceMeters(center, p.location));
    });

    return pois.filter(function (p) { return p.distance <= radius; });
  }

  function offsetPoint(center, dxM, dyM) {
    return {
      lng: center.lng + dxM / (111320 * Math.cos(center.lat * Math.PI / 180)),
      lat: center.lat + dyM / 110540
    };
  }

  // 分页抓取某一类 POI，第一页报错时用「餐厅」关键词兜底重试；翻到没新数据就停
  function collect(center, radius, keyword, maxCount, type) {
    return searchPage(center, radius, 1, keyword, type).then(function (page1) {
      if (!page1.pois.length && page1.error && !keyword) {
        return collect(center, radius, FALLBACK_KEYWORD, maxCount, type);
      }

      var seen = {};
      var collected = [];

      function absorb(list) {
        var added = 0;
        (list || []).forEach(function (p) {
          if (!p || !p.id || seen[p.id]) return;
          seen[p.id] = true;
          collected.push(p);
          added++;
        });
        return added;
      }

      absorb(page1.pois);

      var pages = Math.min(Math.ceil(page1.count / PAGE_SIZE), Math.floor(maxCount / PAGE_SIZE));
      var stopped = false;
      var chain = Promise.resolve();

      for (var i = 2; i <= pages; i++) {
        chain = chain.then(function (idx) {
          if (stopped) return;
          return sleep(300).then(function () {
            return searchPage(center, radius, idx, keyword, type);
          }).then(function (res) {
            if (!res.pois.length || !absorb(res.pois)) stopped = true;
          });
        }.bind(null, i));
      }

      return chain.then(function () {
        return { pois: collected, total: page1.count };
      });
    });
  }

  function syncGroupbuy(pois) {
    var has = pois.some(function (p) { return p.groupbuy; });
    var box = $('#groupOnly');
    box.disabled = !has;

    if (!has) {
      box.checked = false;
      filters.groupbuy = false;
      $('#groupNote').textContent = '当前高德 key 没有返回团购信息，这项暂不可用。团购人数需美团开放平台签名接口（appKey / secret）。';
    } else {
      $('#groupNote').textContent = '高德只返回「有无团购」；具体的团购人数要美团开放平台签名接口（需 appKey / secret，暂未接入）。';
    }
  }

  function fetchParking(center, radius) {
    return collect(center, radius, '', MAX_PARKING, PARKING_TYPE).then(function (res) {
      return res.pois.filter(function (p) { return p.location; }).map(function (p) {
        return { lng: p.location.lng, lat: p.location.lat };
      });
    });
  }

  function markParking(pois, lots) {
    if (!lots.length) return;
    pois.forEach(function (p) {
      for (var i = 0; i < lots.length; i++) {
        if (distanceMeters(p.location, lots[i]) <= PARKING_NEAR_M) {
          p.parking = true;
          return;
        }
      }
    });
  }

  function distanceMeters(a, b) {
    var dx = (a.lng - b.lng) * 111320 * Math.cos(a.lat * Math.PI / 180);
    var dy = (a.lat - b.lat) * 110540;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function dedupeAndNormalize(rawPois) {
    var seen = {};
    var out = [];

    rawPois.forEach(function (p) {
      if (!p || !p.id || seen[p.id]) return;
      if (!p.location) return;
      seen[p.id] = true;
      out.push(normalize(p));
    });

    return out;
  }

  function normalize(p) {
    var typeParts = String(p.type || '').split(';').filter(Boolean);
    var cuisine = typeParts.length > 1 ? typeParts[typeParts.length - 1] : '其他';

    var be = p.biz_ext || {};
    var rating = parseFloat(be.rating != null ? be.rating : p.rating);
    var cost = parseFloat(be.cost != null ? be.cost : p.cost);

    return {
      id: p.id,
      name: p.name || '未命名门店',
      cuisine: cuisine,
      type: p.type || '',
      address: typeof p.address === 'string' ? p.address : '',
      tel: typeof p.tel === 'string' ? p.tel : '',
      location: { lng: p.location.lng, lat: p.location.lat },
      distance: typeof p.distance === 'number' ? Math.round(p.distance) : null,
      rating: isFinite(rating) && rating > 0 ? rating : null,
      cost: isFinite(cost) && cost > 0 ? cost : null,
      groupbuy: p.groupbuy === true || p.groupbuy === 'true',
      openTime: typeof p.open_time === 'string' ? p.open_time : '',
      parking: false
    };
  }

  function findPoi(id) {
    for (var i = 0; i < state.pois.length; i++) {
      if (state.pois[i].id === id) return state.pois[i];
    }
    return null;
  }

  /* ---------------- 地图 ---------------- */

  function drawScope(center, radius) {
    if (state.circle) state.map.remove(state.circle);
    state.circle = new AMap.Circle({
      center: [center.lng, center.lat],
      radius: radius,
      strokeColor: '#dd5330',
      strokeWeight: 1.5,
      strokeOpacity: 0.7,
      fillColor: '#dd5330',
      fillOpacity: 0.05
    });
    state.map.add(state.circle);
    state.map.setFitView([state.circle], false, [40, 40, 40, 40]);
  }

  // 候选池变化时重建全部标记点（筛选只做显示/隐藏，不重建）
  function renderMarkers() {
    if (!state.map) return;

    Object.keys(state.markers).forEach(function (id) {
      state.map.remove(state.markers[id]);
    });
    state.markers = {};

    state.pois.forEach(function (p) {
      var marker = new AMap.Marker({
        position: [p.location.lng, p.location.lat],
        content: '<div class="dot' + (p.rating && p.rating >= 4.5 ? ' hi' : '') + '"></div>',
        offset: new AMap.Pixel(-6, -6),
        title: p.name,
        anchor: 'center'
      });
      marker.on('click', function () { focusPoi(p); });
      marker.setMap(state.map);
      state.markers[p.id] = marker;
    });

    refreshMarkers();
  }

  function refreshMarkers() {
    if (!state.map) return;

    var keep = {};
    state.filtered.forEach(function (p) { keep[p.id] = true; });

    Object.keys(state.markers).forEach(function (id) {
      var marker = state.markers[id];
      if (keep[id]) marker.show();
      else marker.hide();
    });
  }

  function focusPoi(p, keepView) {
    if (!state.map) return;
    if (!keepView) {
      state.map.setZoomAndCenter(16, [p.location.lng, p.location.lat]);
    }

    state.infoWindow.setContent(
      '<div class="info-card"><b>' + esc(p.name) + '</b><br>' +
      '<span>' + esc(metaLine(p)) + '</span><br>' +
      '<span>' + esc(p.address || '地址未收录') + '</span></div>'
    );
    state.infoWindow.open(state.map, [p.location.lng, p.location.lat]);

    highlight(p.id);
    var li = document.querySelector('.item[data-id="' + p.id + '"]');
    if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // 让地图正好框住当前候选，避免筛完看不见点
  function fitCandidates() {
    if (!state.map || !state.filtered.length) return;

    var overlays = state.filtered.map(function (p) { return state.markers[p.id]; })
      .filter(function (m) { return !!m; });

    if (!overlays.length) return;

    if (overlays.length === 1) {
      var only = state.filtered[0];
      state.map.setZoomAndCenter(16, [only.location.lng, only.location.lat]);
      return;
    }

    state.map.setFitView(overlays, true, [70, 70, 70, 70]);
  }

  // 筛选之后如果视野里一个候选都没有，把地图拉回候选区，避免看着像“没筛出来”
  function fitIfEmpty() {
    if (!state.map || !state.filtered.length) return;

    var bounds = state.map.getBounds();
    if (!bounds) return;

    var inside = state.filtered.some(function (p) {
      return bounds.contains(new AMap.LngLat(p.location.lng, p.location.lat));
    });
    if (inside) return;

    fitCandidates();
  }

  function highlight(id) {
    Object.keys(state.markers).forEach(function (key) {
      var m = state.markers[key];
      var dot = m.getContent();
      if (key === id) {
        m.setContent('<div class="dot pick"></div>');
        m.setOffset(new AMap.Pixel(-10, -10));
        m.setzIndex(200);
      } else if (dot && dot.indexOf('pick') > -1) {
        var p = findPoi(key);
        m.setContent('<div class="dot' + (p && p.rating && p.rating >= 4.5 ? ' hi' : '') + '"></div>');
        m.setOffset(new AMap.Pixel(-6, -6));
        m.setzIndex(100);
      }
    });

    document.querySelectorAll('.item').forEach(function (el) {
      el.classList.toggle('is-picked', el.dataset.id === id);
    });
  }

  /* ---------------- 筛选与渲染 ---------------- */

  function metaLine(p) {
    var bits = [];
    if (p.rating != null) bits.push(p.rating.toFixed(1) + ' 分');
    if (p.cost != null) bits.push('人均 ' + Math.round(p.cost) + ' 元');
    bits.push(p.cuisine);
    if (p.distance != null) bits.push(formatDistance(p.distance));
    return bits.join(' · ');
  }

  function formatDistance(m) {
    return m >= 1000 ? (m / 1000).toFixed(1) + ' km' : m + ' m';
  }

  /* ---------------- 双头滑块 ---------------- */

  var sliders = {};

  function initSliders() {
    sliders.rating = createSlider({
      root: $('#ratingRange'),
      valEl: $('#ratingVal'),
      min: 0,
      max: RATING_MAX,
      lo: filters.ratingMin,
      hi: filters.ratingMax,
      format: function (lo, hi) {
        return lo.toFixed(1) + ' – ' + hi.toFixed(1) + ' 分';
      },
      onChange: function (lo, hi) {
        filters.ratingMin = lo;
        filters.ratingMax = hi;
        applyFilters();
      }
    });

    sliders.cost = createSlider({
      root: $('#costRange'),
      valEl: $('#costVal'),
      min: 0,
      max: COST_MAX,
      lo: filters.costMin,
      hi: filters.costMax,
      format: function (lo, hi) {
        if (lo <= 0 && hi >= COST_MAX) return '不限';
        if (hi >= COST_MAX) return lo + ' 元以上';
        return lo + ' – ' + hi + ' 元';
      },
      onChange: function (lo, hi) {
        filters.costMin = lo;
        filters.costMax = hi;
        applyFilters();
      }
    });
  }

  function resetSliders() {
    sliders.rating.set(0, RATING_MAX);
    sliders.cost.set(0, COST_MAX);
  }

  function createSlider(opt) {
    var minEl = opt.root.querySelector('.rng-min');
    var maxEl = opt.root.querySelector('.rng-max');
    var fill = opt.root.querySelector('.rng-fill');
    var lo = opt.lo;
    var hi = opt.hi;

    function paint(notify) {
      var span = opt.max - opt.min || 1;
      var a = (lo - opt.min) / span * 100;
      var b = (hi - opt.min) / span * 100;

      fill.style.left = a + '%';
      fill.style.width = Math.max(0, b - a) + '%';
      opt.valEl.textContent = opt.format(lo, hi);

      // 两个滑块重合时，让左边的那个盖在上面，才拖得动
      opt.root.classList.toggle('edge-top', lo >= hi);

      if (notify) opt.onChange(lo, hi);
    }

    minEl.addEventListener('input', function () {
      var v = parseFloat(minEl.value);
      lo = Math.min(v, hi);
      minEl.value = lo;
      paint(true);
    });

    maxEl.addEventListener('input', function () {
      var v = parseFloat(maxEl.value);
      hi = Math.max(v, lo);
      maxEl.value = hi;
      paint(true);
    });

    paint(false);

    return {
      set: function (newLo, newHi) {
        lo = newLo;
        hi = newHi;
        minEl.value = lo;
        maxEl.value = hi;
        paint(true);
      }
    };
  }

  function ratingFiltered() {
    return !(filters.ratingMin <= 0 && filters.ratingMax >= RATING_MAX);
  }

  function costFiltered() {
    return !(filters.costMin <= 0 && filters.costMax >= COST_MAX);
  }

  function renderCuisineChips() {
    var counts = {};
    state.pois.forEach(function (p) {
      counts[p.cuisine] = (counts[p.cuisine] || 0) + 1;
    });

    var names = Object.keys(counts).sort(function (a, b) {
      return counts[b] - counts[a];
    });

    if (!names.length) {
      filters.cuisines = {};
      $('#cuisineChips').innerHTML = '<span class="muted">搜索后出现</span>';
      return;
    }

    // 结果集变了以后，已经不存在的菜系不能再默默参与过滤
    Object.keys(filters.cuisines).forEach(function (name) {
      if (!counts[name]) delete filters.cuisines[name];
    });

    $('#cuisineChips').innerHTML = names.slice(0, 18).map(function (name) {
      return '<button type="button" class="chip' + (filters.cuisines[name] ? ' on' : '') +
        '" data-cuisine="' + esc(name) + '">' + esc(name) +
        '<em>' + counts[name] + '</em></button>';
    }).join('');
  }

  function applyFilters() {
    var useRating = ratingFiltered();
    var useCost = costFiltered();
    var useCuisine = Object.keys(filters.cuisines).length > 0;

    state.filtered = state.pois.filter(function (p) {
      if (useRating) {
        if (p.rating == null) return false;
        if (p.rating < filters.ratingMin || p.rating > filters.ratingMax) return false;
      }
      if (useCost) {
        if (p.cost == null) return false;
        if (p.cost < filters.costMin) return false;
        if (filters.costMax < COST_MAX && p.cost > filters.costMax) return false;
      }
      if (useCuisine && !filters.cuisines[p.cuisine]) return false;
      if (filters.parking && !p.parking) return false;
      if (filters.groupbuy && !p.groupbuy) return false;
      return true;
    });

    state.filtered.sort(function (a, b) {
      if (filters.sort === 'distance') {
        return (a.distance == null ? 1e9 : a.distance) - (b.distance == null ? 1e9 : b.distance);
      }
      if (filters.sort === 'cost') {
        return (a.cost == null ? 1e9 : a.cost) - (b.cost == null ? 1e9 : b.cost);
      }
      return (b.rating == null ? -1 : b.rating) - (a.rating == null ? -1 : a.rating) ||
        (a.distance == null ? 1e9 : a.distance) - (b.distance == null ? 1e9 : b.distance);
    });

    $('#countBadge').textContent = state.filtered.length;
    renderList();
    refreshMarkers();
    fitIfEmpty();
  }

  function activeConditions() {
    var bits = [];

    if (ratingFiltered()) bits.push('评分 ' + filters.ratingMin.toFixed(1) + '–' + filters.ratingMax.toFixed(1));
    if (costFiltered()) {
      bits.push(filters.costMax >= COST_MAX
        ? '人均 ' + filters.costMin + ' 元以上'
        : '人均 ' + filters.costMin + '–' + filters.costMax);
    }

    var cs = Object.keys(filters.cuisines);
    if (cs.length) bits.push('菜系：' + cs.join('、'));
    if (filters.parking) bits.push('可停车');
    if (filters.groupbuy) bits.push('有团购');
    if (!bits.length) bits.push('无筛选');

    return bits;
  }

  function renderList() {
    var list = $('#list');
    var empty = $('#emptyTip');

    if (!state.filtered.length) {
      list.innerHTML = '';
      empty.hidden = false;
      empty.textContent = state.pois.length
        ? '当前条件（' + activeConditions().join('，') + '）下没有匹配的门店，放宽一点试试。'
        : '还没有候选，先在上面搜索一下吧。';
      return;
    }

    empty.hidden = true;

    list.innerHTML = state.filtered.map(function (p) {
      return '<li class="item' + (state.currentPick === p.id ? ' is-picked' : '') + '" data-id="' + esc(p.id) + '">' +
        '<div class="item-top">' +
        '<span class="item-name">' + esc(p.name) + '</span>' +
        '<span class="item-score' + (p.rating == null ? ' none' : '') + '">' +
        (p.rating == null ? '—' : p.rating.toFixed(1)) + '</span>' +
        '</div>' +
        '<div class="item-meta">' +
        '<span>' + esc(p.cuisine) + '</span>' +
        '<span>人均 ' + (p.cost == null ? '—' : Math.round(p.cost) + ' 元') + '</span>' +
        '<span>' + (p.distance == null ? '距离未知' : formatDistance(p.distance)) + '</span>' +
        (p.parking ? '<span>可停车</span>' : '') +
        (p.groupbuy ? '<span>有团购</span>' : '') +
        '</div>' +
        '<div class="item-addr">' + esc(p.address || '地址未收录') + '</div>' +
        '</li>';
    }).join('');
  }

  /* ---------------- 抽签 ---------------- */

  function startDraw() {
    if (state.rolling) return;

    var pool = state.filtered;
    if (!pool.length) {
      setHint('当前没有候选，先把筛选放宽一点再抽。', true);
      return;
    }

    var rest = pool.filter(function (p) { return !state.pickedIds[p.id]; });
    if (!rest.length) {
      state.pickedIds = {};
      rest = pool.slice();
    }

    var winner = rest[Math.floor(Math.random() * rest.length)];
    var box = $('#drawBox');

    box.hidden = false;
    box.classList.remove('is-final');
    state.rolling = true;
    $('#drawBtn').disabled = true;

    var steps = 16;
    var i = 0;

    function tick() {
      var p = rest[Math.floor(Math.random() * rest.length)];
      box.innerHTML = '<div class="roll-label">抽 签 中</div>' +
        '<div class="roll-name">' + esc(p.name) + '</div>';
      i++;
      if (i < steps) {
        setTimeout(tick, 45 + Math.pow(i / steps, 3) * 240);
      } else {
        land(winner);
      }
    }

    tick();
  }

  function land(p) {
    state.rolling = false;
    $('#drawBtn').disabled = false;
    state.pickedIds[p.id] = true;
    state.currentPick = p.id;

    var box = $('#drawBox');
    box.classList.add('is-final');
    box.innerHTML =
      '<div class="roll-label">今 天 就 它 了</div>' +
      '<div class="roll-name">' + esc(p.name) + '</div>' +
      '<div class="roll-meta">' + esc(metaLine(p)) + '</div>' +
      (p.openTime ? '<div class="roll-meta">营业时间 ' + esc(p.openTime) + '</div>' : '') +
      '<div class="roll-meta">' + esc(p.address || '地址未收录') + '</div>' +
      '<div class="actions">' +
      '<a href="' + navUrl(p) + '" target="_blank" rel="noopener">高德导航</a>' +
      '<button type="button" class="again">再抽一次</button>' +
      '</div>';

    box.querySelector('.again').addEventListener('click', startDraw);

    // 抽签保留当前视野，这样还能看到其他候选点，不会一下缩到街道级别“看着空空的”
    focusPoi(p, true);
    renderList();
  }

  function navUrl(p) {
    return 'https://uri.amap.com/marker?position=' + p.location.lng + ',' + p.location.lat +
      '&name=' + encodeURIComponent(p.name) + '&src=foodmap&coordinate=gaode&callnative=0';
  }

  /* ---------------- 启动 ---------------- */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
