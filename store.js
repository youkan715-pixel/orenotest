// スマホ側の保存・送信待ち・通信。画面（app.js）はここを通してだけデータに触る。
// 変更（科目・回の設定、選択・穴埋めの記録）はまず手元に当てて保存し、送信待ちに積む。電波が戻ったら順に送る。
// 資料・文字起こしの送信、問題づくり、採点は電波が要る（送信待ちには積まない）。
// ブラウザでも Node（試験用）でも同じファイルが動く。ttApply は core.js のものを使う。

function createStore(env) {
  var storage = env.storage, P = 'tests-v1:', flushing = null;

  function read(k) { try { return JSON.parse(storage.getItem(P + k)); } catch (e) { return null; } }
  function write(k, v) { try { storage.setItem(P + k, JSON.stringify(v)); } catch (e) {} }

  function config() { var c = read('config'); return c && c.url && c.key ? c : null; }
  function setConfig(url, key) { write('config', {url: String(url).trim(), key: String(key).trim()}); }

  function data() { return read('data'); }
  function savedAt() { return read('savedAt'); }
  function outbox() { return read('outbox') || []; }

  async function call(req) {
    var c = config();
    var res = await env.fetch(c.url, {
      method: 'POST',
      headers: {'Content-Type': 'text/plain;charset=utf-8'},
      body: JSON.stringify(Object.assign({key: c.key}, req))
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  // 送信待ちを古い順に送る。通信できない時はそこで止め、残りは次の機会に。
  function flush() {
    if (flushing) return flushing;
    flushing = (async function () {
      var sent = 0, error = null;
      while (config() && outbox().length) {
        var op = outbox()[0], r;
        try { r = await call({action: 'op', op: op}); } catch (e) { error = 'offline'; break; }
        if (!r || !r.ok) { error = (r && r.error) || 'offline'; break; }
        write('outbox', outbox().slice(1));
        sent++;
      }
      return {sent: sent, error: error};
    })();
    var mine = flushing;
    mine.then(function () { if (flushing === mine) flushing = null; });
    return mine;
  }

  // 最新を取りに行く。取れなければ保存済みを返す。まだ送れていない変更は、取ってきた中身にもう一度当てる。
  async function refresh() {
    if (!config()) return {data: data(), error: 'config'};
    var f = await flush();
    var r;
    try { r = await call({action: 'all'}); } catch (e) { return {data: data(), from: 'cache', error: 'offline'}; }
    if (!r || !r.ok) return {data: data(), from: 'cache', error: (r && r.error) || 'offline'};
    var d = r.data;
    outbox().forEach(function (op) { env.apply(d, op); });
    write('data', d);
    write('savedAt', env.now());
    return {data: d, from: 'net', error: f.error};
  }

  // 画面からの変更1件。手元にすぐ当てて、送信待ちに積む。
  function change(op) {
    var d = data();
    if (!d) return false;
    if (!env.apply(d, op)) return false;
    write('data', d);
    write('outbox', outbox().concat([op]));
    return true;
  }

  // 電波が要る頼み。先に送信待ちを送る（新しく足した回などがサーバーに無いと困るため）。
  async function direct(req) {
    if (!config()) return {error: 'config'};
    var f = await flush();
    if (f.error) return {error: f.error};
    var r;
    try { r = await call(req); } catch (e) { return {error: 'offline'}; }
    if (!r || !r.ok) return {error: (r && r.error) || 'offline'};
    return r;
  }

  function putLecture(lec) {
    var d = data();
    if (!d) return;
    d.lectures = (d.lectures || []).map(function (l) { return l.id === lec.id ? lec : l; });
    write('data', d);
  }

  async function sendText(lectureId, text) {
    var r = await direct({action: 'text', lecture: lectureId, text: text});
    if (r.error) return r;
    putLecture(r.lecture);
    return {lecture: r.lecture};
  }

  async function sendFile(lectureId, name, mime, base64) {
    var r = await direct({action: 'file', lecture: lectureId, name: name, mime: mime, data: base64});
    if (r.error) return r;
    putLecture(r.lecture);
    return {lecture: r.lecture};
  }

  // 問題づくり・やり直しのあとは、状態が変わるので読み直す。
  async function generate(subjectId) {
    var r = await direct({action: 'generate', subject: subjectId});
    if (r.error) return r;
    await refresh();
    return {queued: r.queued};
  }

  async function retry(lectureId) {
    var r = await direct({action: 'retry', lecture: lectureId});
    if (r.error) return r;
    await refresh();
    return {};
  }

  async function grade(questionId, mine) {
    var r = await direct({action: 'grade', question: questionId, mine: mine});
    if (r.error) return r;
    var d = data();
    if (d) { d.answers = (d.answers || []).concat([r.answer]); write('data', d); }
    return {answer: r.answer};
  }

  function newId(prefix) { return prefix + env.now().toString(36) + Math.floor(env.random() * 1296).toString(36); }

  return {config: config, setConfig: setConfig, data: data, savedAt: savedAt, outbox: outbox,
          refresh: refresh, flush: flush, change: change, sendText: sendText, sendFile: sendFile,
          generate: generate, retry: retry, grade: grade, newId: newId};
}

if (typeof module !== 'undefined') module.exports = {createStore: createStore};
