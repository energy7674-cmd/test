// 도수치료실 문의 접수 서버 (Railway 등 Node.js 호스팅용)
const crypto = require('crypto');
const express = require('express');
const { INQUIRY_TYPES, PATIENT_KINDS, REPLY_METHODS, STATUSES } = require('./config');
const { render } = require('./render');

/* ---------------- 공통 함수 ---------------- */
class UserError extends Error {}
const fail = msg => { throw new UserError(msg); };

const normName = s => String(s || '').replace(/\s+/g, '');
const digits = s => String(s || '').replace(/\D/g, '');
const clip = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
const fmtPhone = d => d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`
  : d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : d;

function makeFormatter(timeZone) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  return d => {
    if (!d) return '';
    const p = Object.fromEntries(f.formatToParts(new Date(d)).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  };
}

/** 간단한 IP별 횟수 제한 (서버 1대 기준) */
function limiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.until < now) hits.delete(k); }, windowMs).unref();
  return {
    blocked(key) { const h = hits.get(key); return !!h && h.until > Date.now() && h.n >= max; },
    add(key) {
      const now = Date.now(), h = hits.get(key);
      if (!h || h.until < now) hits.set(key, { n: 1, until: now + windowMs }); else h.n++;
    }
  };
}

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

/* ---------------- 앱 ---------------- */
function createApp(store, settings) {
  const fmt = makeFormatter(settings.timeZone);
  const lookupFails = limiter(10, 10 * 60 * 1000);   // 답변 조회 실패: IP당 10분에 10회
  const loginFails = limiter(5, 10 * 60 * 1000);     // 관리자 비밀번호 실패: IP당 10분에 5회
  const submits = limiter(20, 60 * 60 * 1000);       // 문의 접수: IP당 1시간에 20건 (도배 방지)

  function checkAdmin(ip, password) {
    if (!settings.adminPassword) fail('관리자 비밀번호가 설정되지 않았습니다. Railway 변수에 ADMIN_PASSWORD 를 추가해 주세요.');
    if (loginFails.blocked(ip)) fail('비밀번호를 여러 번 틀렸습니다. 10분 후 다시 시도해 주세요.');
    if (!safeEqual(password || '', settings.adminPassword)) { loginFails.add(ip); fail('비밀번호가 올바르지 않습니다.'); }
  }

  function newId() {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: settings.timeZone, month: '2-digit', day: '2-digit' })
      .formatToParts(new Date()).map(x => [x.type, x.value]));
    return `${p.month}${p.day}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  }

  const toAdmin = r => ({
    id: r.id, createdAt: fmt(r.created_at), name: r.name, phone: r.phone, kind: r.kind, ward: r.ward,
    type: r.type, wish: r.wish, content: r.content, method: r.method, status: r.status || '접수',
    answer: r.answer || '', handler: r.handler || '', answeredAt: fmt(r.answered_at)
  });

  // 화면에서 google.script.run.<이름>(...) 으로 부르는 함수들
  const api = {
    async submitInquiry(ip, form) {
      form = form || {};
      if (submits.blocked(ip)) fail('문의가 너무 많이 접수되었습니다. 잠시 후 다시 시도하시거나 치료실로 연락해 주세요.');
      const name = clip(normName(form.name), 30);
      const phone = digits(form.phone).slice(0, 11);
      const kind = PATIENT_KINDS.includes(form.kind) ? form.kind : '';
      const ward = clip(form.ward, 30);
      const type = INQUIRY_TYPES.includes(form.type) ? form.type : '기타 문의';
      const wish = clip(form.wish, 100);
      const content = clip(form.content, 1000);
      const method = REPLY_METHODS.includes(form.method) ? form.method : REPLY_METHODS[0];

      if (!name) fail('이름을 입력해 주세요.');
      if (phone.length < 10) fail('휴대폰 번호를 정확히 입력해 주세요. (예: 010-1234-5678)');
      if (!kind) fail('입원 / 외래 중 하나를 선택해 주세요.');
      if (kind === '입원' && !ward) fail('입원 중이시면 병동 또는 호실을 입력해 주세요.');
      if (!content && !wish) fail('문의 내용을 입력해 주세요.');

      for (let tries = 0; ; tries++) {
        const id = newId();
        try {
          await store.insert({ id, name, phone: fmtPhone(phone), kind, ward, type, wish, content, method, status: '접수' });
          submits.add(ip);
          return { ok: true, id };
        } catch (e) {
          if (e.code !== '23505' || tries >= 5) throw e; // 문의번호가 겹치면 다시 생성
        }
      }
    },

    async patientLookup(ip, name, phone4) {
      name = normName(name);
      phone4 = digits(phone4);
      if (!name || phone4.length !== 4) fail('이름과 휴대폰 뒤 4자리를 정확히 입력해 주세요.');
      if (lookupFails.blocked(ip)) fail('조회 시도가 너무 많습니다. 10분 후 다시 시도하시거나 치료실에 문의해 주세요.');
      const rows = await store.findMine(name, phone4);
      if (!rows.length) { lookupFails.add(ip); return { found: false }; }
      return {
        found: true, name,
        items: rows.map(r => ({
          id: r.id, createdAt: fmt(r.created_at), type: r.type, wish: r.wish, content: r.content,
          method: r.method, status: r.status || '접수', answer: r.answer || '',
          answeredAt: r.status === '완료' ? fmt(r.answered_at) : ''
        }))
      };
    },

    async adminLogin(ip, password) {
      checkAdmin(ip, password);
      return { ok: true };
    },

    async adminListInquiries(ip, password, filter) {
      checkAdmin(ip, password);
      const [rows, openCount] = await Promise.all([store.list(filter), store.openCount()]);
      return { items: rows.map(toAdmin), openCount, sheetUrl: '', exportCsv: true };
    },

    async adminUpdateInquiry(ip, password, id, status, answer, handler) {
      checkAdmin(ip, password);
      if (!STATUSES.includes(status)) fail('잘못된 상태값입니다.');
      const ok = await store.update(String(id || ''), { status, answer: clip(answer, 1000), handler: clip(handler, 20) });
      if (!ok) fail('문의를 찾을 수 없습니다. 새로고침 후 다시 시도해 주세요.');
      return { ok: true };
    },

    /** 전체 문의를 엑셀에서 열 수 있는 CSV 로 */
    async adminExportCsv(ip, password) {
      checkAdmin(ip, password);
      const head = ['문의번호', '접수일시', '환자명', '휴대폰번호', '구분', '병동/호실', '문의유형', '희망일정', '내용', '답변방법', '상태', '답변', '처리자', '처리일시'];
      const cell = v => {
        let s = String(v == null ? '' : v);
        if (/^[=+\-@]/.test(s)) s = "'" + s; // 엑셀 수식 주입 방지
        return '"' + s.replace(/"/g, '""') + '"';
      };
      const lines = (await store.all()).map(toAdmin).map(r =>
        [r.id, r.createdAt, r.name, r.phone, r.kind, r.ward, r.type, r.wish, r.content, r.method, r.status, r.answer, r.handler, r.answeredAt].map(cell).join(','));
      return '\uFEFF' + [head.map(cell).join(',')].concat(lines).join('\r\n');
    }
  };

  const app = express();
  app.set('trust proxy', 1); // Railway 프록시 뒤에서 실제 접속 IP 사용
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store'
    });
    next();
  });
  app.use(express.json({ limit: '20kb' }));

  const pageData = extra => Object.assign({
    hospitalName: settings.hospitalName, deskPhone: settings.deskPhone,
    inquiryTypes: INQUIRY_TYPES, patientKinds: PATIENT_KINDS, replyMethods: REPLY_METHODS, kiosk: false
  }, extra);
  const devMode = process.env.NODE_ENV !== 'production';

  app.get('/', (req, res) => {
    // 구글 버전과 같은 주소 형식(?page=admin, ?kiosk=1)도 지원
    const file = req.query.page === 'admin' ? 'Admin' : 'Patient';
    res.type('html').send(render(file, pageData({ kiosk: req.query.kiosk === '1' }), { noCache: devMode }));
  });
  app.get('/admin', (req, res) => res.type('html').send(render('Admin', pageData(), { noCache: devMode })));
  app.get('/kiosk', (req, res) => res.type('html').send(render('Patient', pageData({ kiosk: true }), { noCache: devMode })));
  app.get('/healthz', (req, res) => res.json({ ok: true, store: store.kind }));

  app.post('/api/:fn', async (req, res) => {
    const fn = api[req.params.fn];
    if (!Object.prototype.hasOwnProperty.call(api, req.params.fn)) return res.status(404).json({ error: '없는 기능입니다.' });
    const args = Array.isArray(req.body && req.body.args) ? req.body.args.slice(0, 6) : [];
    try {
      res.json({ result: await fn(req.ip, ...args) });
    } catch (e) {
      if (e instanceof UserError) return res.status(400).json({ error: e.message });
      console.error(`[api ${req.params.fn}]`, e);
      res.status(500).json({ error: '일시적인 서버 오류입니다. 잠시 후 다시 시도해 주세요.' });
    }
  });

  app.use((req, res) => res.status(404).type('text').send('페이지를 찾을 수 없습니다.'));
  return app;
}

module.exports = { createApp };
