// 画面。データには store を通してだけ触る。文字はすべて textContent で入れる（シートの中身をそのまま HTML にしない）。

var store = createStore({
  storage: window.localStorage, fetch: window.fetch.bind(window), now: Date.now, random: Math.random, apply: ttApply
});
var ui = {view: 'home', sid: null, lid: null, settings: false, busy: false, msg: '', armed: null, open: {},
          sending: '', sendErr: '', sentMsg: '', genMsg: '', solve: null, drafts: loadDrafts()};
var ERRORS = {nokey: 'AI のキーがまだ入っていません（Apps Script の ANTHROPIC_API_KEY）', offline: '電波がつながっていません',
              empty: '中身が空です', key: '合言葉が違います', ai: 'AI が答えられませんでした。少しおいてもう一度',
              type: 'PDF か写真（JPEG・PNG）だけ送れます', busy: 'いま作っている最中です', notfound: '見つかりません。右上の矢印で読み直してください',
              config: '先に設定をしてください'};
var PDF_MAX = TT_MAX_RAW;   // 1回分の資料の合計の上限（22MB）。1つでこれを超える PDF は送らない
var POLL_MS = 15000;

// 貼った文字起こしの下書き。送れるまでは端末に残す（電波がなくてアプリを閉じても消えないように）。
function loadDrafts() { try { return JSON.parse(localStorage.getItem('tests-v1:drafts')) || {}; } catch (e) { return {}; } }
function saveDrafts() { try { localStorage.setItem('tests-v1:drafts', JSON.stringify(ui.drafts)); } catch (e) {} }

function errText(e) { return ERRORS[e] || 'うまくいきませんでした（' + e + '）'; }
function todayYmd() { return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); }
function daysTo(ymd) { return Math.round((Date.parse(ymd + 'T00:00:00Z') - Date.parse(todayYmd() + 'T00:00:00Z')) / 86400e3); }
function leftLabel(n) { return n === 0 ? '今日が試験' : n === 1 ? '明日が試験' : n > 0 ? '試験まであと' + n + '日' : '試験は終了'; }

// 小さな部品づくり。子は文字か要素。
function h(tag, attrs, kids) {
  var el = document.createElement(tag);
  Object.keys(attrs || {}).forEach(function (k) {
    var v = attrs[k];
    if (v === null || v === undefined || v === false) return;
    if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  });
  [].concat(kids || []).forEach(function (c) {
    if (c === null || c === undefined || c === false) return;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  });
  return el;
}

function fold(key, summary, body, cls) {
  var d = h('details', {class: cls || 'fold', open: !!ui.open[key]}, [h('summary', {}, summary)].concat(body));
  d.addEventListener('toggle', function () { ui.open[key] = d.open; });
  return d;
}

// 書いている途中は描き直さない（文字が消えたり、キーボードが閉じたりしないように）。
function editing() {
  var a = document.activeElement;
  return a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && ['checkbox', 'file'].indexOf(a.type) < 0) || a.tagName === 'SELECT') &&
    document.getElementById('main').contains(a);
}

// 2回押すと消える「消す」ボタン。
function delBtn(key, label, onyes) {
  var armed = ui.armed === key;
  return h('button', {class: 'del' + (armed ? ' armed' : ''), type: 'button', onclick: function () {
    if (!armed) { ui.armed = key; render(true); setTimeout(function () { if (ui.armed === key) { ui.armed = null; render(); } }, 4000); return; }
    ui.armed = null; onyes();
  }}, armed ? 'もう一度押すと消えます' : label);
}

function go(view, sid, lid) {
  ui.view = view; ui.sid = sid || ui.sid; ui.lid = lid || null; ui.sendErr = ''; ui.sentMsg = ''; ui.genMsg = ''; ui.armed = null;
  if (view !== 'solve') ui.solve = null;
  render(true); window.scrollTo(0, 0);
}

function lecturesOf(data, sid) {
  return data.lectures.filter(function (l) { return l.subject === sid; }).sort(function (a, b) { return a.no - b.no; });
}
function pending(ls) { return ls.filter(function (l) { return l.status === '待ち' || l.status === '作成中'; }); }
function statusTag(l) {
  if (l.status === '済') return h('span', {class: 'tag ok'}, '問題あり');
  if (l.status === '失敗') return h('span', {class: 'tag hot'}, '失敗');
  if (l.status === '待ち') return h('span', {class: 'tag wait'}, '順番待ち');
  if (l.status === '作成中') return h('span', {class: 'tag wait'}, '作成中');
  return h('span', {class: 'tag'}, 'まだ作っていない');
}

// ---------- 上の帯 ----------

function renderStatus() {
  var el = document.getElementById('status'), box = store.outbox().length, at = store.savedAt();
  var parts = [], warn = false;
  if (ui.msg === 'offline') { parts.push('電波なし・保存した内容'); warn = true; }
  else if (ui.msg === 'key') { parts.push('合言葉が違います'); warn = true; }
  else if (at) {
    var d = new Date(at);
    parts.push(d.getHours() + ':' + ('0' + d.getMinutes()).slice(-2) + ' に読み込み');
  }
  if (box) { parts.push('送信待ち ' + box + '件'); warn = true; }
  el.textContent = parts.join('\n'); el.style.whiteSpace = 'pre-line';
  el.className = 'status' + (warn ? ' warn' : '');
  document.getElementById('reload').classList.toggle('spin', ui.busy);
}

// ---------- 科目の一覧 ----------

function renderHome(data, root) {
  root.appendChild(h('h2', {}, '科目'));
  if (!data.subjects.length) root.appendChild(h('p', {class: 'note'}, '試験が近づいたら科目を足し、回ごとに文字起こしと資料を入れて「問題を作る」を押します。'));
  var subs = data.subjects.slice().sort(function (a, b) { return (a.exam || '9999') < (b.exam || '9999') ? -1 : 1; });
  root.appendChild(h('ul', {class: 'list'}, subs.map(function (s) {
    var ls = lecturesOf(data, s.id), qn = data.questions.filter(function (q) { return q.subject === s.id; }).length;
    var p = pending(ls).length, n = s.exam ? daysTo(s.exam) : null;
    return h('li', {}, h('button', {class: 'card', type: 'button', onclick: function () { go('subject', s.id); }}, [
      h('div', {class: 'row2'}, [h('span', {class: 'title'}, s.name), n === null ? null : h('span', {class: 'days' + (n > 7 || n < 0 ? ' far' : '')}, leftLabel(n))]),
      h('div', {class: 'meta'}, [ls.length + '回・問題 ' + qn + '問', p ? h('span', {class: 'tag wait', style: 'margin-left:8px'}, '作成中 残り' + p + '回') : null])
    ]));
  })));
  root.appendChild(fold('add-subject', '＋ 科目を足す', [h('form', {class: 'f', onsubmit: function (e) {
    e.preventDefault();
    var f = e.target, name = f.elements.name.value.trim();
    if (!name) return;
    var id = store.newId('s');
    change({type: 'add', kind: 'subjects', item: {id: id, name: name, exam: f.elements.exam.value}});
    ui.open['add-subject'] = false;
    go('subject', id);
  }}, [
    h('label', {}, ['科目の名前', h('input', {type: 'text', name: 'name', required: true, placeholder: '例：心理学概論'})]),
    h('label', {}, ['試験日（わかれば）', h('input', {type: 'date', name: 'exam'})]),
    h('button', {class: 'primary', type: 'submit'}, '足す')
  ])], 'add'));
}

// ---------- 科目 ----------

function renderSubject(data, root) {
  var s = data.subjects.filter(function (x) { return x.id === ui.sid; })[0];
  if (!s) { go('home'); return; }
  var ls = lecturesOf(data, s.id), qs = data.questions.filter(function (q) { return q.subject === s.id; });
  var p = pending(ls), done = ls.filter(function (l) { return l.status === '済'; }).length;
  root.appendChild(h('button', {class: 'back', type: 'button', onclick: function () { go('home'); }}, '‹ 科目の一覧'));
  root.appendChild(h('div', {class: 'row2'}, [h('h2', {}, s.name), s.exam ? h('span', {class: 'days'}, leftLabel(daysTo(s.exam))) : null]));

  // 解く
  root.appendChild(h('div', {class: 'actions'}, [
    h('button', {class: 'primary', type: 'button', disabled: !qs.length, onclick: function () { startSolve(data, {subject: s.id}); }}, '解く（' + qs.length + '問）'),
    qs.length ? h('span', {class: 'small'}, '★ ' + qs.filter(function (q) { return q.star; }).length + '問は教授が強調した所から') : null
  ]));

  // 作る
  var ready = ls.filter(function (l) { return (l.status === '' || l.status === '失敗') && (l.textFile || l.files.length); });
  var box = [h('h3', {}, '問題を作る')];
  if (p.length) {
    box.push(h('p', {class: 'note'}, '作っています：' + done + ' / ' + ls.length + '回。1回分に1〜2分かかります。全部できたらメールで知らせます。'));
    box.push(h('div', {class: 'bar'}, h('span', {style: 'width:' + Math.round(100 * done / Math.max(1, ls.length)) + '%'})));
  } else {
    box.push(h('p', {class: 'note'}, '文字起こしか資料が入っていて、まだ作っていない回の問題を作ります。1回あたり 選択・穴埋め' + s.nChoice + '問・記述' + s.nShort + '問・論述' + s.nEssay + '問。'));
  }
  box.push(h('div', {class: 'actions'}, [
    p.length && !ready.length ? null : h('button', {class: 'sub', type: 'button', disabled: !ready.length || ui.sending === 'gen', onclick: async function () {
      ui.sending = 'gen'; ui.genMsg = ''; render(true);
      var r = await store.generate(s.id);
      ui.sending = '';
      ui.genMsg = r.error ? errText(r.error) : r.queued ? r.queued + '回分を順番待ちに入れました。できたらメールで知らせます。' : '作る回がありません';
      render(true); poll();
    }}, ui.sending === 'gen' ? '送っています…' : ready.length ? ready.length + '回分を作る' : '作る回がありません'),
    ui.genMsg ? h('span', {class: 'small'}, ui.genMsg) : null
  ]));
  root.appendChild(h('div', {class: 'card'}, box));

  // 回の一覧
  root.appendChild(h('h3', {}, '回（' + ls.length + '）'));
  root.appendChild(h('ul', {class: 'list'}, ls.map(function (l) {
    var n = qs.filter(function (q) { return q.lecture === l.id; }).length;
    return h('li', {}, h('div', {class: 'card'}, [
      h('button', {class: 'back', type: 'button', style: 'color:var(--fg)', onclick: function () { go('lecture', s.id, l.id); }},
        '第' + l.no + '回' + (l.title ? '　' + l.title : '') + ' ›'),
      h('div', {class: 'meta'}, [statusTag(l), h('span', {class: 'tag' + (l.textFile ? ' ok' : '')}, l.textFile ? '文字起こし' : '文字起こしなし'),
        h('span', {class: 'tag' + (l.files.length ? ' ok' : '')}, '資料' + l.files.length), n ? h('span', {class: 'small'}, ' 問題' + n + '問') : null]),
      l.status === '失敗' ? h('p', {class: 'err'}, l.error) : null,
      (l.status === '失敗' || l.status === '済') ? h('div', {class: 'actions'}, [retryBtn(l)]) : null
    ]));
  })));
  var nextNo = ls.reduce(function (m, l) { return Math.max(m, l.no); }, 0) + 1;
  root.appendChild(fold('add-lecture', '＋ 回を足す', [h('form', {class: 'f', onsubmit: function (e) {
    e.preventDefault();
    var f = e.target, id = store.newId('l');
    change({type: 'add', kind: 'lectures', item: {id: id, subject: s.id, no: Number(f.elements.no.value) || nextNo, title: f.elements.title.value.trim()}});
    go('lecture', s.id, id);
  }}, [
    h('div', {class: 'nums', style: 'grid-template-columns:5em 1fr'}, [
      h('label', {}, ['回', h('input', {type: 'number', name: 'no', min: 1, value: nextNo})]),
      h('label', {}, ['題名（なくてもよい）', h('input', {type: 'text', name: 'title', placeholder: '例：記憶のしくみ'})])]),
    h('button', {class: 'primary', type: 'submit'}, '足して中身を入れる')
  ])], 'add'));

  // 設定
  root.appendChild(fold('subject-set', '科目の設定（名前・試験日・作る数）', [h('form', {class: 'f', onsubmit: function (e) {
    e.preventDefault();
    var f = e.target.elements;
    change({type: 'set', kind: 'subjects', id: s.id, fields: {name: f.name.value.trim() || s.name, exam: f.exam.value,
      nChoice: f.nChoice.value, nShort: f.nShort.value, nEssay: f.nEssay.value}});
    ui.open['subject-set'] = false; render(true);
  }}, [
    h('label', {}, ['科目の名前', h('input', {type: 'text', name: 'name', value: s.name})]),
    h('label', {}, ['試験日', h('input', {type: 'date', name: 'exam', value: s.exam})]),
    h('p', {class: 'note'}, '1回あたりに作る問題の数（0〜20）'),
    h('div', {class: 'nums'}, [
      h('label', {}, ['選択・穴埋め', h('input', {type: 'number', name: 'nChoice', min: 0, max: 20, value: s.nChoice})]),
      h('label', {}, ['記述', h('input', {type: 'number', name: 'nShort', min: 0, max: 20, value: s.nShort})]),
      h('label', {}, ['論述', h('input', {type: 'number', name: 'nEssay', min: 0, max: 20, value: s.nEssay})])]),
    h('p', {class: 'note'}, '数を変えても、もうできた問題は変わりません（回の「作り直す」で作り直せます）。'),
    h('button', {class: 'primary', type: 'submit'}, '保存'),
    h('div', {class: 'actions'}, [delBtn('del-' + s.id, 'この科目を消す', function () { change({type: 'del', kind: 'subjects', id: s.id}); go('home'); })])
  ])]));
}

// 「やり直す」はすぐ、「作り直す」は今の問題と記録が消えて料金もかかるので2回押し。
function retryBtn(l) {
  var key = 'redo-' + l.id, armed = ui.armed === key, redo = l.status === '済';
  return h('button', {class: 'sub', type: 'button', onclick: async function () {
    if (redo && !armed) { ui.armed = key; render(true); setTimeout(function () { if (ui.armed === key) { ui.armed = null; render(); } }, 4000); return; }
    ui.armed = null;
    var r = await store.retry(l.id);
    ui.genMsg = r.error ? errText(r.error) : '第' + l.no + '回を作り直します'; render(true); poll();
  }}, !redo ? 'やり直す' : armed ? 'もう一度押すと作り直します（今の問題と記録は消えます）' : '作り直す');
}

// ---------- 回（文字起こしと資料を入れる） ----------

function readAs(file, how) {
  return new Promise(function (ok, ng) {
    var r = new FileReader();
    r.onload = function () { ok(r.result); };
    r.onerror = function () { ng(r.error); };
    if (how === 'text') r.readAsText(file); else r.readAsDataURL(file);
  });
}

// 写真は長い辺1600pxの JPEG に縮める（送る量を減らすため）。
async function shrinkPhoto(file) {
  var url = await readAs(file, 'url');
  var img = await new Promise(function (ok, ng) { var i = new Image(); i.onload = function () { ok(i); }; i.onerror = ng; i.src = url; });
  var k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
  var c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.8).split(',')[1];
}

async function sendFiles(lec, list) {
  var files = [].slice.call(list || []);
  ui.sendErr = '';
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    ui.sending = 'file'; ui.sendMsg = (i + 1) + ' / ' + files.length + '：' + f.name; render(true);
    var mime, data, name = f.name;
    try {
      if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
        if (f.size > PDF_MAX) { ui.sendErr = f.name + ' は大きすぎます（22MBまで）。PDF を分けてください'; continue; }
        mime = 'application/pdf'; data = (await readAs(f, 'url')).split(',')[1];
      } else if (/^image\//.test(f.type)) {
        mime = 'image/jpeg'; data = await shrinkPhoto(f); name = name.replace(/\.[^.]+$/, '') + '.jpg';
      } else { ui.sendErr = f.name + '：' + errText('type'); continue; }
    } catch (e) { ui.sendErr = f.name + ' を読めませんでした'; continue; }
    var r = await store.sendFile(lec.id, name, mime, data);
    if (r.error) { ui.sendErr = f.name + '：' + errText(r.error); break; }
  }
  ui.sending = ''; ui.sendMsg = ''; render(true);
}

function renderLecture(data, root) {
  var l = data.lectures.filter(function (x) { return x.id === ui.lid; })[0];
  var s = l && data.subjects.filter(function (x) { return x.id === l.subject; })[0];
  if (!l || !s) { go('subject'); return; }
  root.appendChild(h('button', {class: 'back', type: 'button', onclick: function () { go('subject', s.id); }}, '‹ ' + s.name));
  root.appendChild(h('div', {class: 'row2'}, [h('h2', {}, '第' + l.no + '回' + (l.title ? '　' + l.title : '')), statusTag(l)]));
  if (l.status === '作成中' || l.status === '待ち') root.appendChild(h('p', {class: 'note'}, 'いま問題を作っています。入れ直すと、作り直す時に使われます。'));

  // 文字起こし
  // 送り終わるまでは下書きとして覚えておく（描き直しや送れなかった時に消えないように）。
  var ta = h('textarea', {id: 'tx-' + l.id, rows: 7, disabled: ui.sending === 'text', placeholder: '録音アプリの文字起こしを全部コピーして、ここに貼ります'});
  ta.value = ui.drafts[l.id] || '';
  var count = h('span', {class: 'small mono'}, ta.value.length ? ta.value.length.toLocaleString() + '字' : '');
  ta.addEventListener('input', function () { ui.drafts[l.id] = ta.value; saveDrafts(); count.textContent = ta.value.length ? ta.value.length.toLocaleString() + '字' : ''; });
  root.appendChild(h('div', {class: 'card'}, [
    h('h3', {}, '文字起こし'),
    h('p', {class: 'note'}, ui.sentMsg ? ui.sentMsg + '。' : l.textFile ? '入っています。貼って送ると差しかわります。' : 'まだ入っていません。'),
    ta,
    h('div', {class: 'actions'}, [
      h('label', {class: 'filepick'}, ['.txt を選ぶ', h('input', {type: 'file', accept: '.txt,text/plain', onchange: async function (e) {
        var f = e.target.files[0]; if (!f) return;
        ta.value = await readAs(f, 'text'); ta.dispatchEvent(new Event('input'));
      }})]),
      count,
      h('button', {class: 'primary', type: 'button', style: 'margin-left:auto', disabled: !!ui.sending, onclick: async function () {
        ui.drafts[l.id] = ta.value; saveDrafts(); ui.sentMsg = '';
        if (!ta.value.trim()) { ui.sendErr = '文字起こしを貼ってください'; render(true); return; }
        ui.sending = 'text'; ui.sendErr = ''; render(true);
        var r = await store.sendText(l.id, ui.drafts[l.id]);
        ui.sending = ''; ui.sendErr = r.error ? errText(r.error) : '';
        if (!r.error) { delete ui.drafts[l.id]; saveDrafts(); ui.sendErr = ''; ui.sentMsg = '文字起こしを保存しました'; }
        render(true);
      }}, ui.sending === 'text' ? '送っています…' : '送る')
    ])
  ]));

  // 資料
  root.appendChild(h('div', {class: 'card'}, [
    h('h3', {}, '資料（PDF・写真）'),
    l.files.length ? h('ul', {class: 'files'}, l.files.map(function (f) {
      return h('li', {}, [h('span', {}, (f.mime === 'application/pdf' ? 'PDF　' : '写真　') + f.name),
        delBtn('file-' + f.id, '外す', function () {
          change({type: 'set', kind: 'lectures', id: l.id, fields: {files: l.files.filter(function (x) { return x.id !== f.id; })}});
        })]);
    })) : h('p', {class: 'note'}, 'まだ入っていません。'),
    h('div', {class: 'actions'}, [
      h('label', {class: 'filepick'}, [ui.sending === 'file' ? '送っています… ' + ui.sendMsg : '＋ PDF・写真を選ぶ',
        h('input', {type: 'file', multiple: true, accept: 'application/pdf,image/*', disabled: !!ui.sending, onchange: function (e) { sendFiles(l, e.target.files); }})])
    ]),
    h('p', {class: 'note'}, '写真は送る前に小さくします。資料は1回分の合計で22MBまで。')
  ]));
  if (ui.sendErr) root.appendChild(h('p', {class: 'err'}, ui.sendErr));

  root.appendChild(fold('lec-set-' + l.id, '回の番号・題名を変える', [h('form', {class: 'f', onsubmit: function (e) {
    e.preventDefault();
    var f = e.target.elements;
    change({type: 'set', kind: 'lectures', id: l.id, fields: {no: f.no.value, title: f.title.value.trim()}});
    ui.open['lec-set-' + l.id] = false; render(true);
  }}, [
    h('div', {class: 'nums', style: 'grid-template-columns:5em 1fr'}, [
      h('label', {}, ['回', h('input', {type: 'number', name: 'no', min: 1, value: l.no})]),
      h('label', {}, ['題名', h('input', {type: 'text', name: 'title', value: l.title})])]),
    h('button', {class: 'primary', type: 'submit'}, '保存'),
    h('div', {class: 'actions'}, [delBtn('del-' + l.id, 'この回を消す（問題も消えます）', function () { change({type: 'del', kind: 'lectures', id: l.id}); go('subject', s.id); })])
  ])]));
}

// ---------- 解く ----------

function startSolve(data, f) {
  ui.solve = {f: {subject: f.subject, lecture: f.lecture || '', star: !!f.star, wrong: !!f.wrong, types: f.types || []},
              list: null, i: 0, result: null, right: 0, grading: false, err: ''};
  go('solve', f.subject);
}

function renderSolve(data, root) {
  var sv = ui.solve, s = data.subjects.filter(function (x) { return x.id === ui.sid; })[0];
  if (!sv || !s) { go('home'); return; }
  root.appendChild(h('button', {class: 'back', type: 'button', onclick: function () { go('subject', s.id); }}, '‹ ' + s.name));
  if (!sv.list) return renderSolveStart(data, s, sv, root);
  if (sv.i >= sv.list.length) return renderSolveEnd(data, s, sv, root);
  var q = data.questions.filter(function (x) { return x.id === sv.list[sv.i]; })[0];
  if (!q) { sv.i++; render(true); return; }
  var lec = data.lectures.filter(function (l) { return l.id === q.lecture; })[0];
  root.appendChild(h('div', {class: 'row2'}, [h('span', {class: 'small mono'}, (sv.i + 1) + ' / ' + sv.list.length), h('span', {class: 'small'}, '正解 ' + sv.right)]));
  root.appendChild(h('div', {class: 'bar'}, h('span', {style: 'width:' + Math.round(100 * sv.i / sv.list.length) + '%'})));
  var card = [h('div', {}, [q.star ? h('span', {class: 'tag star'}, '★ 強調') : null, h('span', {class: 'tag'}, TT_TYPE_NAMES[q.type]),
    lec ? h('span', {class: 'tag'}, '第' + lec.no + '回') : null]), h('p', {class: 'text'}, q.q)];
  var res = sv.result;

  if (q.type === 'choice') {
    card.push(h('div', {class: 'answers'}, q.choices.map(function (c) {
      var cls = 'answer' + (res ? (c === q.answer ? ' right' : c === res.mine ? ' wrong' : '') : '');
      return h('button', {class: cls, type: 'button', disabled: !!res, onclick: function () { answerLocal(q, c); }}, c);
    })));
  } else if (q.type === 'fill') {
    var inp = h('input', {type: 'text', id: 'fill-' + q.id, value: res ? res.mine : '', disabled: !!res, placeholder: '（　）に入る言葉',
      style: 'width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);font-size:16px',
      onkeydown: function (e) { if (e.key === 'Enter' && inp.value.trim()) answerLocal(q, inp.value); }});
    card.push(inp);
    if (!res) card.push(h('button', {class: 'primary', type: 'button', onclick: function () { if (inp.value.trim()) answerLocal(q, inp.value); }}, '答え合わせ'));
  } else {
    var ta = h('textarea', {id: 'ans-' + q.id, rows: q.type === 'essay' ? 10 : 6, disabled: !!res || sv.grading,
      placeholder: q.type === 'essay' ? '論述の答えを書きます' : '100〜200字で書きます'});
    if (res) ta.value = res.mine;
    else if (sv.draft) ta.value = sv.draft;
    var cnt = h('span', {class: 'small mono'}, ta.value.length + '字');
    ta.addEventListener('input', function () { sv.draft = ta.value; cnt.textContent = ta.value.length + '字'; });
    card.push(ta);
    if (!res) card.push(h('div', {class: 'actions'}, [cnt,
      h('button', {class: 'primary', type: 'button', style: 'margin-left:auto', disabled: sv.grading, onclick: async function () {
        if (!ta.value.trim()) { sv.err = '答えを書いてください'; render(true); return; }
        sv.grading = true; sv.err = ''; sv.draft = ta.value; render(true);
        var r = await store.grade(q.id, ta.value);
        sv.grading = false;
        if (r.error) { sv.err = r.error === 'offline' ? '電波がある時に採点できます' : errText(r.error); render(true); return; }
        sv.result = {mine: r.answer.mine, ok: r.answer.ok, score: r.answer.score, feedback: r.answer.feedback};
        if (r.answer.ok) sv.right++;
        sv.draft = ''; render(true);
      }}, sv.grading ? '採点しています…' : '採点してもらう'),
      h('button', {class: 'sub', type: 'button', disabled: sv.grading, onclick: function () {
        sv.result = {mine: ta.value, self: true}; sv.draft = ''; render(true);
      }}, '模範解答を見る')]));
    if (sv.err) card.push(h('p', {class: 'err'}, sv.err));
  }

  if (res) card.push(renderResult(q, res));
  root.appendChild(h('div', {class: 'q'}, card));
  if (res) root.appendChild(h('button', {class: 'primary', type: 'button', id: 'next', onclick: function () {
    sv.i++; sv.result = null; sv.err = ''; render(true); window.scrollTo(0, 0);
  }}, sv.i + 1 < sv.list.length ? '次へ' : '結果を見る'));
}

function renderResult(q, res) {
  var kids = [];
  if (res.self) {
    kids.push(h('b', {class: 'big'}, '模範解答'));
  } else if (q.type === 'short' || q.type === 'essay') {
    kids.push(h('b', {class: 'big'}, res.score + ' / 10点' + (res.ok ? '　合格' : '　もう一歩')));
    kids.push(h('p', {class: 'pre'}, res.feedback));
  } else {
    kids.push(h('b', {class: 'big'}, res.ok ? '正解' : '不正解'));
  }
  if (res.self || q.type === 'fill' || (q.type === 'choice' && !res.ok)) kids.push(h('p', {class: 'pre'}, (res.self ? '' : '答え：') + q.answer));
  if (q.explain) kids.push(h('p', {class: 'pre'}, q.explain));
  // 穴埋めは言い方の違い（「長期」と「長期記憶」など）で不正解になることがあるので、自分で正解にできる。
  if (q.type === 'fill' && !res.ok && !res.self) kids.push(h('button', {class: 'sub', type: 'button', style: 'justify-self:start', onclick: function () {
    var sv = ui.solve; res.ok = true; sv.right++;
    change({type: 'add', kind: 'answers', item: {id: store.newId('a'), question: q.id, at: new Date().toISOString(), mine: res.mine, ok: true}});
  }}, '合っていたので正解にする'));
  if (q.source) kids.push(h('p', {class: 'small'}, '出どころ：' + q.source));
  return h('div', {class: 'result ' + (res.self ? 'ok' : res.ok ? 'ok' : 'ng')}, kids);
}

// 選択・穴埋めはその場で丸つけし、記録を送信待ちに積む（電波がなくてもよい）。
function answerLocal(q, mine) {
  var sv = ui.solve, ok = ttCheck(q, mine);
  sv.result = {mine: mine, ok: ok};
  if (ok) sv.right++;
  change({type: 'add', kind: 'answers', item: {id: store.newId('a'), question: q.id, at: new Date().toISOString(), mine: mine, ok: ok}});
  render(true);
}

function renderSolveStart(data, s, sv, root) {
  var f = sv.f, ls = lecturesOf(data, s.id);
  function chip(label, on, fn) { return h('button', {class: 'chip', type: 'button', 'aria-pressed': String(!!on), onclick: function () { fn(); render(true); }}, label); }
  var picked = ttPick(data, f);
  root.appendChild(h('h2', {}, '解く'));
  root.appendChild(h('h3', {}, 'どれを出す？'));
  root.appendChild(h('div', {class: 'chips'}, [
    chip('全部', !f.star && !f.wrong, function () { f.star = false; f.wrong = false; }),
    chip('★ 強調だけ', f.star, function () { f.star = !f.star; }),
    chip('間違えたものだけ', f.wrong, function () { f.wrong = !f.wrong; })]));
  root.appendChild(h('h3', {}, '種類'));
  root.appendChild(h('div', {class: 'chips'}, TT_TYPES.map(function (t) {
    return chip(TT_TYPE_NAMES[t], f.types.indexOf(t) >= 0, function () {
      f.types = f.types.indexOf(t) >= 0 ? f.types.filter(function (x) { return x !== t; }) : f.types.concat([t]);
    });
  })));
  root.appendChild(h('p', {class: 'note'}, '種類を選ばなければ全部の種類から出します。'));
  root.appendChild(h('div', {class: 'f'}, h('label', {}, ['回', h('select', {onchange: function (e) { f.lecture = e.target.value; render(true); }},
    [h('option', {value: ''}, '全部の回')].concat(ls.map(function (l) {
      var o = h('option', {value: l.id}, '第' + l.no + '回' + (l.title ? '　' + l.title : ''));
      if (f.lecture === l.id) o.selected = true;
      return o;
    })))])));
  root.appendChild(h('button', {class: 'primary', type: 'button', disabled: !picked.length, onclick: function () {
    sv.list = picked.map(function (q) { return q.id; }); sv.i = 0; sv.right = 0; sv.result = null; render(true);
  }}, picked.length ? picked.length + '問を始める' : f.wrong ? '間違えた問題はありません' : '問題がありません'));
}

function renderSolveEnd(data, s, sv, root) {
  root.appendChild(h('h2', {}, 'おつかれさま'));
  root.appendChild(h('div', {class: 'card'}, [h('span', {class: 'title'}, sv.list.length + '問中 ' + sv.right + '問 正解'),
    h('p', {class: 'note'}, '記述・論述は ' + TT_PASS + '点以上を正解として数えています。「模範解答を見る」だけの問題は数えません。')]));
  var wrong = ttPick(data, {subject: s.id, wrong: true});
  root.appendChild(h('div', {class: 'actions'}, [
    h('button', {class: 'primary', type: 'button', disabled: !wrong.length, onclick: function () {
      ui.solve = {f: {subject: s.id, lecture: '', star: false, wrong: true, types: []}, list: wrong.map(function (q) { return q.id; }), i: 0, result: null, right: 0, grading: false, err: ''};
      render(true); window.scrollTo(0, 0);
    }}, wrong.length ? '間違えた ' + wrong.length + '問をもう一度' : '間違えた問題はありません'),
    h('button', {class: 'sub', type: 'button', onclick: function () { go('subject', s.id); }}, '科目に戻る')]));
}

// ---------- 設定 ----------

function renderSettings(root) {
  var c = store.config() || {url: '', key: ''};
  var err = h('p', {class: 'err', hidden: true});
  root.appendChild(h('h2', {}, '設定'));
  root.appendChild(h('p', {class: 'note'}, 'Apps Script の「ウェブアプリの URL」と、合言葉（スクリプト プロパティの APP_SECRET）を貼ります。この端末の中にだけ保存します。'));
  root.appendChild(h('form', {class: 'f', onsubmit: async function (e) {
    e.preventDefault();
    var f = e.target, url = f.elements.url.value.trim(), key = f.elements.key.value.trim();
    if (!/^https:\/\/|^\/api$/.test(url) || !key) { err.textContent = 'URL（https:// で始まる）と合言葉を入れてください'; err.hidden = false; return; }
    store.setConfig(url, key);
    ui.settings = false;
    await refresh();
  }}, [
    h('label', {}, ['ウェブアプリの URL', h('input', {type: 'url', name: 'url', id: 'cfg-url', value: c.url, placeholder: 'https://script.google.com/macros/s/…/exec', required: true})]),
    h('label', {}, ['合言葉', h('input', {type: 'password', name: 'key', id: 'cfg-key', value: c.key, required: true})]),
    err,
    h('button', {class: 'primary', type: 'submit'}, '保存して読み込む')
  ]));
  if (store.config()) root.appendChild(h('button', {class: 'chip', type: 'button', onclick: function () { ui.settings = false; render(true); }}, '戻る'));
}

// ---------- 全体 ----------

function render(force) {
  var data = store.data();
  renderStatus();
  if (!force && editing()) return;
  var root = document.getElementById('main');
  root.textContent = '';
  if (ui.settings || !store.config()) { renderSettings(root); return; }
  if (ui.msg === 'key') root.appendChild(h('div', {class: 'banner'}, [h('b', {}, '合言葉が違うようです'), '右上の歯車から、合言葉を貼り直してください。']));
  if (!data) {
    root.appendChild(h('p', {class: 'note'}, ui.busy ? '読み込んでいます…' : ui.msg === 'offline' ? '電波がつながったら、右上の矢印で読み込みます。' : '右上の矢印で読み込みます。'));
    return;
  }
  Object.keys(TT_KINDS).forEach(function (k) { if (!data[k]) data[k] = []; });
  if (ui.view === 'subject') renderSubject(data, root);
  else if (ui.view === 'lecture') renderLecture(data, root);
  else if (ui.view === 'solve') renderSolve(data, root);
  else renderHome(data, root);
}

function change(op) {
  var ok = store.change(op);
  render(true);
  if (ok) store.flush().then(function (r) { if (r.error) ui.msg = r.error; else if (ui.msg !== 'key') ui.msg = ''; render(); });
  return ok;
}

async function refresh() {
  if (ui.busy) return;
  ui.busy = true; render();
  var r = await store.refresh();
  ui.busy = false;
  ui.msg = r.error === 'config' ? '' : r.error || '';
  render();
  poll();
}

// 作っている回がある間は、ときどき読み直して進み具合を出す（解いている間は邪魔しない）。
var pollTimer = null;
function poll() {
  var d = store.data();
  var busy = d && d.lectures && pending(d.lectures).length && document.visibilityState === 'visible';
  if (!busy || pollTimer) return;
  pollTimer = setTimeout(function () { pollTimer = null; if (ui.view !== 'solve') refresh(); else poll(); }, POLL_MS);
}

document.getElementById('reload').addEventListener('click', refresh);
document.getElementById('gear').addEventListener('click', function () { ui.settings = !ui.settings; render(true); });
document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') refresh(); });
window.addEventListener('online', refresh);

render(true);
refresh();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
