// apps-script/*.html 화면 파일을 그대로 사용하기 위한 작은 템플릿 처리기.
// Apps Script 문법(<? ?>, <?= ?>, <?!= ?>)을 해석하고,
// google.script.run 호출을 이 서버의 /api 로 보내는 연결 코드를 끼워 넣습니다.
const fs = require('fs');
const path = require('path');

const UI_DIR = path.join(__dirname, '..', 'apps-script');
const cache = new Map();

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function compile(file) {
  const src = fs.readFileSync(path.join(UI_DIR, file + '.html'), 'utf8');
  let code = 'let __o = "";\nwith (__d) {\n';
  const re = /<\?(=|!=)?([\s\S]*?)\?>/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    code += '__o += ' + JSON.stringify(src.slice(last, m.index)) + ';\n';
    if (m[1] === '=') code += '__o += __esc(' + m[2] + ');\n';
    else if (m[1] === '!=') code += '__o += String(' + m[2] + ');\n';
    else code += m[2] + '\n';
    last = re.lastIndex;
  }
  code += '__o += ' + JSON.stringify(src.slice(last)) + ';\n}\nreturn __o;';
  // eslint-disable-next-line no-new-func
  return new Function('__d', '__esc', code);
}

// 브라우저에서 google.script.run.withSuccessHandler(..).withFailureHandler(..).함수(인자) 를
// fetch('/api/함수') 로 바꿔 주는 코드
const BRIDGE = `<script>
(function () {
  function runner(ok, fail) {
    var base = {
      withSuccessHandler: function (f) { return runner(f, fail); },
      withFailureHandler: function (f) { return runner(ok, f); }
    };
    return new Proxy(base, {
      get: function (o, fn) {
        if (fn in o) return o[fn];
        return function () {
          var args = Array.prototype.slice.call(arguments);
          fetch('/api/' + encodeURIComponent(fn), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: args })
          }).then(function (r) {
            return r.json().catch(function () { return { error: '서버 응답을 읽을 수 없습니다. (' + r.status + ')' }; });
          }).then(function (d) {
            if (d && 'result' in d) { ok && ok(d.result); } else { fail && fail(new Error((d && d.error) || '오류가 발생했습니다.')); }
          }, function () { fail && fail(new Error('인터넷 연결을 확인해 주세요.')); });
        };
      }
    });
  }
  window.google = { script: { run: runner(null, null) } };
})();
</script>`;

function render(file, data, { noCache = false } = {}) {
  if (noCache || !cache.has(file)) cache.set(file, compile(file));
  const html = cache.get(file)(data, escapeHtml);
  return html.replace(/<head>/i, '<head>\n' + BRIDGE);
}

module.exports = { render };
