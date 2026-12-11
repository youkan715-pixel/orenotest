// 俺のテスト対策：判断だけを置く（シート・ドライブ・メール・通信には触らない）。
// Google Apps Script でも Node（試験・見本サーバー）でも画面でも、同じファイルが動く。
// Apps Script では main.js と同じ場所に並ぶので、関数名は main.js と重ねない（main.js 側は名前の最後に _ を付ける）。

var TT_STATUSES = ['', '待ち', '作成中', '済', '失敗'];
var TT_TYPES = ['choice', 'fill', 'short', 'essay'];
var TT_TYPE_NAMES = {choice: '選択', fill: '穴埋め', short: '記述', essay: '論述'};
var TT_STALE_MIN = 15;                          // この分数たっても「作成中」なら、止まったとみなす（作り直さずに失敗にする。料金を二重にかけないため）
var TT_MAX_RAW = 22 * 1024 * 1024;              // 1回分の資料の合計の上限（Claude は1回32MBまで。base64 で増える分と文字の分を残す）
var TT_MAX_B64 = Math.ceil(TT_MAX_RAW * 4 / 3);
var TT_PASS = 6;                                // 記述・論述はこの点（10点満点）以上で正解扱い
var TT_MIMES = ['application/pdf', 'image/jpeg', 'image/png'];

// シートの列の並び（1行目は見出し）。
var TT_KINDS = {
  subjects: {sheet: '科目', cols: ['id', 'name', 'exam', 'nChoice', 'nShort', 'nEssay'],
    head: ['ID', '科目', '試験日', '選択・穴埋め（1回あたり）', '記述（1回あたり）', '論述（1回あたり）']},
  lectures: {sheet: '回', cols: ['id', 'subject', 'no', 'title', 'textFile', 'files', 'status', 'error', 'started'],
    head: ['ID', '科目ID', '回', '題名', '文字起こしのファイルID', '資料（ID|種類|名前 を1行ずつ）', '状態', '失敗の理由', '作り始めた時刻']},
  questions: {sheet: '問題', cols: ['id', 'subject', 'lecture', 'type', 'star', 'q', 'choices', 'answer', 'explain', 'source'],
    head: ['ID', '科目ID', '回ID', '種類', '強調', '問い', '選択肢', '正解・模範解答', '解説', '出どころ']},
  answers: {sheet: '解いた記録', cols: ['id', 'question', 'at', 'mine', 'ok', 'score', 'feedback'],
    head: ['ID', '問題ID', '日時', '自分の答え', '正解', '点数', 'AIの講評']}
};
// 画面から書きかえてよい列。
var TT_EDITABLE = {subjects: ['name', 'exam', 'nChoice', 'nShort', 'nEssay'], lectures: ['no', 'title', 'files'], questions: [], answers: []};
var TT_ADDABLE = {subjects: 1, lectures: 1, answers: 1};
var TT_DEFAULT_N = {nChoice: 5, nShort: 2, nEssay: 1};

// ---------- 値をそろえる ----------

function ttStr(v) { return String(v === null || v === undefined ? '' : v).trim(); }

function ttDate(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    if (isNaN(v.getTime())) return '';
    return new Date(v.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  }
  var m = /^\s*(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/.exec(String(v));
  if (!m) return '';
  return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
}

function ttBool(v) {
  if (v === true) return true;
  var s = ttStr(v).toLowerCase();
  return s === 'true' || s === '○' || s === '◯' || s === '1' || s === '★';
}

// 整数にそろえる。読めなければ def、範囲の外は端に寄せる。
function ttInt(v, def, min, max) {
  var s = ttStr(v);
  if (!/^-?\d+$/.test(s)) return def;
  return Math.max(min, Math.min(max, Number(s)));
}

function ttFiles(v) {
  if (Array.isArray(v)) return v.filter(function (f) { return f && f.id; }).map(function (f) { return {id: ttStr(f.id), mime: ttStr(f.mime), name: ttStr(f.name)}; });
  return ttStr(v).split('\n').map(function (line) { return line.split('|'); }).filter(function (p) { return ttStr(p[0]); })
    .map(function (p) { return {id: ttStr(p[0]), mime: ttStr(p[1]), name: ttStr(p.slice(2).join('|'))}; });
}

function ttChoices(v) {
  if (Array.isArray(v)) return v.map(ttStr);
  try { var a = JSON.parse(ttStr(v) || '[]'); return Array.isArray(a) ? a.map(ttStr) : []; } catch (e) { return []; }
}

// 1件の中身を、種類ごとの決まった形にそろえる（シートから読んだ時も、画面から足した時も通す）。
function ttNorm(kind, o, rowNo) {
  var out = {};
  TT_KINDS[kind].cols.forEach(function (c) { out[c] = ttStr(o[c]); });
  if (out.id === '') out.id = 'row' + rowNo;
  if (kind === 'subjects') {
    out.exam = ttDate(o.exam);
    Object.keys(TT_DEFAULT_N).forEach(function (k) { out[k] = ttInt(o[k], TT_DEFAULT_N[k], 0, 20); });
  } else if (kind === 'lectures') {
    out.no = ttInt(o.no, 0, 0, 999);
    out.files = ttFiles(o.files);
    if (TT_STATUSES.indexOf(out.status) < 0) out.status = '';
  } else if (kind === 'questions') {
    out.star = ttBool(o.star);
    out.choices = ttChoices(o.choices);
  } else if (kind === 'answers') {
    out.ok = ttBool(o.ok);
    out.score = ttStr(o.score) === '' ? '' : ttInt(o.score, 0, 0, 10);
  }
  return out;
}

// シートの行（見出しを除く）を中身の一覧にする。空の行は飛ばす。
function ttRows(kind, rows) {
  var cols = TT_KINDS[kind].cols, out = [];
  for (var i = 1; i < rows.length; i++) {
    var o = {}, blank = true;
    for (var c = 0; c < cols.length; c++) {
      var v = rows[i][c];
      if (ttStr(v) !== '') blank = false;
      o[cols[c]] = v;
    }
    if (!blank) out.push(ttNorm(kind, o, i + 1));
  }
  return out;
}

// 中身1件をシートの1行にする（書き込み用）。
function ttRow(kind, o) {
  return TT_KINDS[kind].cols.map(function (c) {
    var v = o[c];
    if (c === 'star' || c === 'ok') return v ? '○' : '';
    if (c === 'choices') return JSON.stringify(v || []);
    if (c === 'files') return (v || []).map(function (f) { return f.id + '|' + f.mime + '|' + f.name; }).join('\n');
    return v === undefined || v === null ? '' : v;
  });
}

function ttFind(list, id) { for (var i = 0; i < (list || []).length; i++) if (list[i].id === id) return i; return -1; }
function ttGet(list, id) { var i = ttFind(list, id); return i < 0 ? null : list[i]; }

// 問題を消す時は、その問題の解いた記録も消す。
function ttDropQuestions(data, keep) {
  var gone = {};
  data.questions = (data.questions || []).filter(function (q) { if (keep(q)) return true; gone[q.id] = 1; return false; });
  data.answers = (data.answers || []).filter(function (a) { return !gone[a.question]; });
}

// ---------- 画面からの変更 ----------

// 画面からの変更1件を、データに当てる。同じ変更が2回届いても結果は同じになる（送信待ちの再送に備える）。
//   {type:'set', kind, id, fields} / {type:'add', kind, item} / {type:'del', kind, id}
// 戻り値は変わったかどうか。data はその場で書き換える。
function ttApply(data, op) {
  if (!op || !TT_KINDS[op.kind]) return false;
  var list = data[op.kind] || (data[op.kind] = []);
  if (op.type === 'set') {
    var i = ttFind(list, op.id);
    if (i < 0 || !op.fields) return false;
    var next = {};
    Object.keys(list[i]).forEach(function (k) { next[k] = list[i][k]; });
    Object.keys(op.fields).forEach(function (k) { if (TT_EDITABLE[op.kind].indexOf(k) >= 0) next[k] = op.fields[k]; });
    next = ttNorm(op.kind, next, 0);
    if (JSON.stringify(next) === JSON.stringify(list[i])) return false;
    list[i] = next; return true;
  }
  if (op.type === 'add') {
    var it = op.item || {};
    if (!TT_ADDABLE[op.kind] || !ttStr(it.id) || ttFind(list, ttStr(it.id)) >= 0) return false;
    var o = ttNorm(op.kind, it, 0);
    if (op.kind === 'subjects' && !o.name) return false;
    if (op.kind === 'lectures') {
      if (ttFind(data.subjects, o.subject) < 0) return false;
      o.textFile = ''; o.status = ''; o.error = ''; o.started = '';
    }
    if (op.kind === 'answers' && ttFind(data.questions, o.question) < 0) return false;
    list.push(o); return true;
  }
  if (op.type === 'del') {
    var j = ttFind(list, op.id);
    if (j < 0) return false;
    if (op.kind === 'subjects') {
      data.lectures = (data.lectures || []).filter(function (l) { return l.subject !== op.id; });
      ttDropQuestions(data, function (q) { return q.subject !== op.id; });
    } else if (op.kind === 'lectures') {
      ttDropQuestions(data, function (q) { return q.lecture !== op.id; });
    } else if (op.kind === 'questions') {
      return false;
    }
    list.splice(ttFind(list, op.id), 1); return true;
  }
  return false;
}

// ---------- 問題づくり ----------

var TT_GEN_SYSTEM = 'あなたは日本の大学の試験問題を作る先生です。相手は大学2年生で、授業の期末試験の対策に使います。\n' +
  '決まり：\n' +
  '1. 渡された資料と文字起こしに書いてあることだけで問題を作る。そこに無い事実を正解にしない。\n' +
  '2. 先に、文字起こしの中で教授が強調した所（「ここ試験に出ます」「大事」「覚えておいて」「必ず」「くり返し言った所」など）を拾う。' +
  '強調された所から多めに出し、その問題は "star": true にする。強調から作っていない問題は false。\n' +
  '3. 種類ごとの数をちょうど守る。\n' +
  '4. 文字起こしは自動で文字にしたものなので、変換ミスは前後と資料から正しい言葉に直して使う。\n' +
  '5. 問題ごとに "source" に出どころ（文字起こしの前半・中盤・後半か、資料の何ページ・どの写真か）を書く。\n' +
  '6. 答えは JSON だけ。前置きや説明の文は書かない。';

// Claude の messages[0].content に入れる配列。資料を先に、最後に指示の文。
function ttGenContent(subject, lecture, transcript, files) {
  var out = (files || []).map(function (f) {
    if (f.mime === 'application/pdf') return {type: 'document', source: {type: 'base64', media_type: 'application/pdf', data: f.data}};
    return {type: 'image', source: {type: 'base64', media_type: f.mime, data: f.data}};
  });
  var n = function (k) { return Number(subject[k]) || 0; };
  var text = '科目：' + subject.name + '\n第' + lecture.no + '回' + (lecture.title ? '「' + lecture.title + '」' : '') + '\n\n' +
    (out.length ? '上に付けたのが、この回の資料です。\n\n' : '') +
    '【文字起こし】\n' + (ttStr(transcript) ? transcript : '（文字起こしなし。資料だけで作る）') + '\n\n' +
    '【作る数】\n' +
    '・選択・穴埋め：' + n('nChoice') + '問（選択 "choice" は選択肢4つ、穴埋め "fill" は問いに（　）を入れ、答えは短い言葉。どちらを何問にするかは中身に合わせて決める）\n' +
    '・短い記述 "short"：' + n('nShort') + '問（100〜200字で答える問い）\n' +
    '・論述 "essay"：' + n('nEssay') + '問（長い文章で答える問い。answer には書くべき要点と模範解答）\n\n' +
    '【返す形】\n{"questions":[{"type":"choice","star":true,"q":"問い","choices":["ア","イ","ウ","エ"],"answer":"選択肢のどれかと同じ文字",' +
    '"explain":"なぜその答えか（短く）","source":"出どころ"}]}\n' +
    'fill・short・essay では "choices" を書かない。';
  out.push({type: 'text', text: text});
  return out;
}

// 文の中から最初の { … } を取り出す（文字列の中のかっこは数えない）。
function ttJsonPart(text) {
  var s = String(text || ''), start = s.indexOf('{');
  if (start < 0) return null;
  var depth = 0, inStr = false, esc = false;
  for (var i = start; i < s.length; i++) {
    var ch = s.charAt(i);
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
  }
  return null;
}

// AI の答えを問題の一覧にする。形の合わない問題は捨てる。
function ttParseQuestions(text, subjectId, lectureId, makeId) {
  var part = ttJsonPart(text), obj = null;
  try { obj = part ? JSON.parse(part) : null; } catch (e) { obj = null; }
  if (!obj || !Array.isArray(obj.questions)) return {error: 'AIの答えを読めませんでした'};
  var out = [];
  obj.questions.forEach(function (x) {
    if (!x || TT_TYPES.indexOf(x.type) < 0) return;
    var q = ttStr(x.q), answer = ttStr(x.answer), choices = [];
    if (!q || !answer) return;
    if (x.type === 'choice') {
      choices = ttChoices(x.choices).filter(function (c) { return c; });
      if (choices.length < 2 || choices.indexOf(answer) < 0) return;
    }
    out.push({id: makeId('q'), subject: subjectId, lecture: lectureId, type: x.type, star: x.star === true,
      q: q, choices: choices, answer: answer, explain: ttStr(x.explain), source: ttStr(x.source)});
  });
  if (!out.length) return {error: '問題が1つも作れませんでした'};
  return {questions: out};
}

function ttMinutesSince(iso, nowIso) {
  var t = Date.parse(iso);
  if (isNaN(t)) return Infinity;
  return (Date.parse(nowIso) - t) / 60e3;
}

// 次に作る回。「待ち」の先頭。無ければ止まったまま残った「作成中」。
function ttNextLecture(data, nowIso) {
  var ls = data.lectures || [];
  for (var i = 0; i < ls.length; i++) if (ls[i].status === '待ち') return ls[i];
  for (var j = 0; j < ls.length; j++) if (ls[j].status === '作成中' && ttMinutesSince(ls[j].started, nowIso) >= TT_STALE_MIN) return ls[j];
  return null;
}

// 1回分の問題を作る。時間の予約から、何もなくなるまで呼ばれる。onlyId を渡すとその回だけ（確かめ用）。
// deps: update(fn), ai(system, content, maxTokens), readText(id), readFile(id) -> {mime, data}, now(), newId(prefix)
//   update(fn) は「鍵を取る→全部読む→fn(data) が返した op で書く→鍵を外す」。AI を待つ間は鍵を持たない。
function ttRunOne(deps, onlyId) {
  var lec = null, subject = null, stale = false;
  deps.update(function (data) {
    var l = onlyId ? ttGet(data.lectures, onlyId) : ttNextLecture(data, deps.now());
    if (!l || (onlyId && l.status === '作成中')) return null;
    stale = l.status === '作成中';
    if (stale) { l.status = '失敗'; l.error = '時間内に終わりませんでした。資料を減らすか回を分けて、やり直してください'; }
    else { l.status = '作成中'; l.started = deps.now(); l.error = ''; }
    lec = JSON.parse(JSON.stringify(l));
    subject = ttGet(data.subjects, l.subject);
    return {type: 'set', kind: 'lectures', id: l.id};
  });
  if (!lec) return {did: 'none'};
  var id = lec.id, subjectId = lec.subject;
  if (stale) return {did: 'failed', lecture: id, subject: subjectId};

  // AI を待つ間に画面から変更が入るので、書く時は鍵の中で読み直してから当てる。
  function finish(status, error, questions) {
    deps.update(function (d) {
      var l = ttGet(d.lectures, id);
      if (!l) return null;
      l.status = status; l.error = error || '';
      if (!questions) return {type: 'set', kind: 'lectures', id: id};
      ttDropQuestions(d, function (q) { return q.lecture !== id; });
      d.questions = d.questions.concat(questions);
      return {type: 'questions', lecture: id};
    });
    return {did: questions ? 'done' : 'failed', lecture: id, subject: subjectId};
  }

  if (!subject) return finish('失敗', '科目が見つかりません');
  if (!(Number(subject.nChoice) + Number(subject.nShort) + Number(subject.nEssay))) return finish('失敗', '作る数がすべて0です');
  var text = lec.textFile ? ttStr(deps.readText(lec.textFile)) : '';
  var files = [], size = 0;
  (lec.files || []).forEach(function (f) {
    var got = deps.readFile(f.id);
    if (got && got.data) { files.push({mime: got.mime || f.mime, data: got.data}); size += got.data.length; }
  });
  if (!text && !files.length) return finish('失敗', '文字起こしも資料もありません');
  if (size > TT_MAX_B64) return finish('失敗', '資料が大きすぎます（1回分の合計22MBまで）。PDF を分けるか、ページを減らしてください');

  var content = ttGenContent(subject, lec, text, files), last = '';
  for (var attempt = 0; attempt < 2; attempt++) {
    var answer;
    try { answer = deps.ai(TT_GEN_SYSTEM, content, 16000); }
    catch (e) {
      var msg = String(e && e.message || e);
      return finish('失敗', msg === 'nokey' ? 'APIキーがありません' : 'AIとの通信に失敗しました（' + msg.slice(0, 120) + '）');
    }
    var r = ttParseQuestions(answer, subjectId, id, deps.newId);
    if (r.questions) return finish('済', '', r.questions);
    last = r.error;
  }
  return finish('失敗', last);
}

// ---------- 採点と出題 ----------

function ttPlain(s) { return ttStr(s).normalize('NFKC').replace(/\s+/g, '').toLowerCase(); }

// 選択・穴埋めの正誤（AI を使わない）。穴埋めは全角半角・空白・大文字小文字の違いを無視する。
function ttCheck(q, mine) {
  if (!ttStr(mine)) return false;
  return ttPlain(q.answer) === ttPlain(mine);
}

var TT_GRADE_SYSTEM = 'あなたは大学の授業の採点者です。相手は期末試験の対策をしている大学2年生です。' +
  'やさしい言葉で、短く、具体的に答えてください。前置きやあいさつは書かず、見出しは【】で囲みます。Markdown の記号（#、*、表）は使いません。';

function ttGradePrompt(q, mine) {
  return '次の' + (q.type === 'essay' ? '論述' : '記述') + '問題への学生の答えを、模範解答をもとに採点してください。\n\n' +
    '問い：' + q.q + '\n\n模範解答（書くべき要点）：\n' + q.answer + (q.source ? '\n（出どころ：' + q.source + '）' : '') +
    '\n\n学生の答え：\n' + mine + '\n\n次の形で答えてください。\n' +
    '【点数】N/10（N は 0〜10 の整数。' + TT_PASS + '点以上なら試験で合格点）\n' +
    '【足りない点】大事な順に3つまで\n【良い点】1〜2つ\n【模範解答】この問いへの答えの例';
}

function ttParseGrade(text) {
  var t = String(text || ''), m = /【点数】[^0-9０-９\n]{0,5}([0-9０-９]+)/.exec(t);
  return {score: m ? Math.max(0, Math.min(10, Number(m[1].normalize('NFKC')))) : 0, feedback: t.trim()};
}

// 最新の記録で、間違えているか。解いていなければ false。
function ttWrong(q, last) {
  if (!last) return false;
  if (q.type === 'short' || q.type === 'essay') return Number(last.score || 0) < TT_PASS;
  return !last.ok;
}

// 日時を数にする（シートが日付型に変えた時の書き方も読む）。読めなければ 0。
function ttTime(v) { var t = Date.parse(ttStr(v)); return isNaN(t) ? 0 : t; }

// 問題ごとの最新の記録。
function ttLastAnswers(data) {
  var last = {};
  (data.answers || []).forEach(function (a) {
    var p = last[a.question];
    if (!p || ttTime(a.at) >= ttTime(p.at)) last[a.question] = a;
  });
  return last;
}

// 出題する問題を選ぶ。f = {subject, lecture?, types?, star?, wrong?}。並びは回の番号順→作った順。
function ttPick(data, f) {
  var order = {};
  (data.lectures || []).filter(function (l) { return l.subject === f.subject; })
    .sort(function (a, b) { return a.no - b.no; }).forEach(function (l, i) { order[l.id] = i; });
  var last = f.wrong ? ttLastAnswers(data) : null;
  var qs = (data.questions || []).map(function (q, i) { return {q: q, i: i}; }).filter(function (x) {
    var q = x.q;
    if (q.subject !== f.subject) return false;
    if (f.lecture && q.lecture !== f.lecture) return false;
    if (f.types && f.types.length && f.types.indexOf(q.type) < 0) return false;
    if (f.star && !q.star) return false;
    if (f.wrong && !ttWrong(q, last[q.id])) return false;
    return true;
  });
  var rank = function (x) { return order[x.q.lecture] === undefined ? 1e9 : order[x.q.lecture]; };
  qs.sort(function (a, b) { return rank(a) - rank(b) || a.i - b.i; });
  return qs.map(function (x) { return x.q; });
}

// ---------- 受け付け口 ----------

function ttHasContent(l) { return !!(l.textFile || (l.files && l.files.length)); }

// 受け付け口。deps は読み書きの道具（GAS ならシートとドライブ、見本サーバーならメモリ）。
//   ttRunOne の deps（update など）に read・write、secret, saveText(subjectId, name, text), saveFile(subjectId, name, mime, base64), kick(subjectId)
function ttHandle(req, deps) {
  if (!req || typeof req !== 'object') return {ok: false, error: 'bad'};
  if (!deps.secret || req.key !== deps.secret) return {ok: false, error: 'key'};
  var data, lec;
  if (req.action === 'all') return {ok: true, data: deps.read()};
  if (req.action === 'op') {
    data = deps.read();
    var changed = ttApply(data, req.op);
    if (changed) deps.write(req.op, data);
    return {ok: true, changed: changed};
  }
  if (req.action === 'text' || req.action === 'file') {
    data = deps.read(); lec = ttGet(data.lectures, req.lecture);
    if (!lec) return {ok: false, error: 'notfound'};
    if (req.action === 'text') {
      if (!ttStr(req.text)) return {ok: false, error: 'empty'};
      lec.textFile = deps.saveText(lec.subject, '第' + lec.no + '回_文字起こし.txt', String(req.text));
    } else {
      if (TT_MIMES.indexOf(req.mime) < 0) return {ok: false, error: 'type'};
      if (!ttStr(req.data)) return {ok: false, error: 'empty'};
      var name = ttStr(req.name).replace(/[|\n]/g, ' ') || '資料';
      lec.files = (lec.files || []).concat([{id: deps.saveFile(lec.subject, name, req.mime, String(req.data)), mime: req.mime, name: name}]);
    }
    deps.write({type: 'set', kind: 'lectures', id: lec.id}, data);
    return {ok: true, lecture: lec};
  }
  if (req.action === 'generate') {
    data = deps.read();
    if (!ttGet(data.subjects, req.subject)) return {ok: false, error: 'notfound'};
    var queued = 0;
    (data.lectures || []).forEach(function (l) {
      if (l.subject === req.subject && (l.status === '' || l.status === '失敗') && ttHasContent(l)) { l.status = '待ち'; l.error = ''; queued++; }
    });
    if (queued) { deps.write({type: 'set', kind: 'lectures'}, data); deps.kick(req.subject); }
    return {ok: true, queued: queued};
  }
  if (req.action === 'retry') {
    data = deps.read(); lec = ttGet(data.lectures, req.lecture);
    if (!lec) return {ok: false, error: 'notfound'};
    if (lec.status === '作成中') return {ok: false, error: 'busy'};
    lec.status = '待ち'; lec.error = '';
    deps.write({type: 'set', kind: 'lectures', id: lec.id}, data);
    deps.kick(lec.subject);
    return {ok: true};
  }
  if (req.action === 'grade') {
    data = deps.read();
    var q = ttGet(data.questions, req.question);
    if (!q) return {ok: false, error: 'notfound'};
    if (q.type !== 'short' && q.type !== 'essay') return {ok: false, error: 'bad'};
    var mine = ttStr(req.mine);
    if (!mine) return {ok: false, error: 'empty'};
    var text;
    try { text = deps.ai(TT_GRADE_SYSTEM, ttGradePrompt(q, mine), 2000); }
    catch (e) { return {ok: false, error: String(e && e.message || e) === 'nokey' ? 'nokey' : 'ai'}; }
    var g = ttParseGrade(text);
    var ans = {id: deps.newId('a'), question: q.id, at: deps.now(), mine: mine, ok: g.score >= TT_PASS, score: g.score, feedback: g.feedback};
    deps.update(function (d) { d.answers = (d.answers || []).concat([ans]); return {type: 'add', kind: 'answers', item: ans}; });
    return {ok: true, answer: ans};
  }
  return {ok: false, error: 'action'};
}

// ---------- できあがりのメール ----------

// その科目の回が全部終わっていればメールの中身。まだ残っていれば null。
function ttDoneMail(data, subjectId, appUrl) {
  var s = ttGet(data.subjects, subjectId);
  if (!s) return null;
  var ls = (data.lectures || []).filter(function (l) { return l.subject === subjectId; }).sort(function (a, b) { return a.no - b.no; });
  if (ls.some(function (l) { return l.status === '待ち' || l.status === '作成中'; })) return null;
  var qs = (data.questions || []).filter(function (q) { return q.subject === subjectId; });
  var count = {}; TT_TYPES.forEach(function (t) { count[t] = 0; });
  qs.forEach(function (q) { count[q.type]++; });
  var stars = qs.filter(function (q) { return q.star; }).length;
  var failed = ls.filter(function (l) { return l.status === '失敗'; });
  var body = s.name + ' の問題は全部で ' + qs.length + '問です。\n' +
    TT_TYPES.map(function (t) { return '・' + TT_TYPE_NAMES[t] + '：' + count[t] + '問'; }).join('\n') + '\n' +
    '・★（教授が強調した所から）：' + stars + '問\n' +
    (failed.length ? '\n作れなかった回（アプリの「やり直す」で作り直せます）：\n' +
      failed.map(function (l) { return '・第' + l.no + '回' + (l.title ? '「' + l.title + '」' : '') + '：' + l.error; }).join('\n') + '\n' : '') +
    (s.exam ? '\n試験日：' + s.exam + '\n' : '') + (appUrl ? '\n開く: ' + appUrl + '\n' : '');
  return {subject: '俺のテスト対策：' + s.name + ' の問題ができました（' + qs.length + '問）', body: body};
}

// ---------- 見本（手元の見本サーバー用。本物のシートには入れない） ----------

var TT_SEED = (function () {
  var s = 's-demo', l1 = 'l-demo1', l2 = 'l-demo2';
  var q = function (id, lec, type, star, text, choices, answer, explain, source) {
    return {id: id, subject: s, lecture: lec, type: type, star: star, q: text, choices: choices, answer: answer, explain: explain, source: source};
  };
  var raw = {
    subjects: [{id: s, name: '見本：心理学入門', exam: '2027-01-30', nChoice: 3, nShort: 1, nEssay: 1}],
    lectures: [
      {id: l1, subject: s, no: 1, title: '記憶のしくみ', textFile: '', files: [], status: '済', error: '', started: ''},
      {id: l2, subject: s, no: 2, title: '学習と条件づけ', textFile: '', files: [], status: '済', error: '', started: ''}
    ],
    questions: [
      q('q-d1', l1, 'choice', true, '短期記憶にいちどに保てる量は、およそいくつとされるか。', ['3±1', '7±2', '12±3', '20±5'], '7±2', 'ミラーの「魔法の数7±2」。授業で「ここは出す」と言っていた。', '文字起こし 前半'),
      q('q-d2', l1, 'fill', false, '長い間残る記憶を（　）記憶と呼ぶ。', [], '長期', '短期記憶とくらべて容量の上限がほぼない。', '文字起こし 中盤'),
      q('q-d3', l1, 'short', true, 'エビングハウスの忘却曲線とは何か、100〜200字で説明せよ。', [], '時間がたつほど覚えた内容を忘れていき、特に覚えた直後に大きく忘れることを示した曲線。くり返し復習すると忘れ方がゆるやかになる。', '', '文字起こし 後半'),
      q('q-d4', l2, 'choice', false, 'ベルの音で犬がよだれを出すようになった実験をしたのは誰か。', ['パブロフ', 'スキナー', 'ワトソン', 'ピアジェ'], 'パブロフ', '古典的条件づけ。', '文字起こし 前半'),
      q('q-d5', l2, 'fill', true, '行動のあとにほうびを与えて、その行動を増やすことを（　）という。', [], '強化', 'オペラント条件づけの中心となる考え。', '文字起こし 中盤'),
      q('q-d6', l2, 'essay', true, '古典的条件づけとオペラント条件づけの違いを、例を挙げて論ぜよ。', [], '古典的条件づけは刺激と刺激の結びつき（例：ベルとえさ）で反応が起きる。オペラント条件づけは自分の行動とその結果（例：レバーを押すとえさ）の結びつきで行動が増減する。前者は受け身の反応、後者は自発的な行動に関わる点が違う。', '', '文字起こし 後半')
    ],
    answers: []
  };
  var out = {};
  Object.keys(TT_KINDS).forEach(function (k) { out[k] = raw[k].map(function (o) { return ttNorm(k, o, 0); }); });
  return out;
})();

if (typeof module !== 'undefined') {
  module.exports = {TT_KINDS: TT_KINDS, TT_STATUSES: TT_STATUSES, TT_TYPES: TT_TYPES, TT_TYPE_NAMES: TT_TYPE_NAMES, TT_SEED: TT_SEED,
    TT_GEN_SYSTEM: TT_GEN_SYSTEM, TT_GRADE_SYSTEM: TT_GRADE_SYSTEM, TT_PASS: TT_PASS, TT_MIMES: TT_MIMES, TT_MAX_RAW: TT_MAX_RAW, ttHasContent: ttHasContent,
    ttDate: ttDate, ttNorm: ttNorm, ttRows: ttRows, ttRow: ttRow, ttApply: ttApply,
    ttGenContent: ttGenContent, ttParseQuestions: ttParseQuestions, ttRunOne: ttRunOne,
    ttCheck: ttCheck, ttGradePrompt: ttGradePrompt, ttParseGrade: ttParseGrade, ttWrong: ttWrong, ttPick: ttPick,
    ttLastAnswers: ttLastAnswers, ttHandle: ttHandle, ttDoneMail: ttDoneMail};
}
