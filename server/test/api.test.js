// 실행: npm test   (TEST_DATABASE_URL 이 있으면 PostgreSQL로도 시험)
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { createStore } = require('../store');
const { createApp } = require('../app');

const settings = { adminPassword: 'test-pass-1234', hospitalName: 'OO암병원 도수치료실', deskPhone: '02-000-0000', timeZone: 'Asia/Seoul' };

async function start(store) {
  await store.init();
  const server = createApp(store, settings).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (fn, ...args) => {
    const r = await fetch(`${base}/api/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }) });
    return { status: r.status, body: await r.json() };
  };
  return { base, call, close: () => new Promise(r => server.close(r)).then(() => store.close()) };
}

const backends = [['file', () => createStore('', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dosu-')), 'db.json'))]];
if (process.env.TEST_DATABASE_URL) backends.push(['postgres', () => createStore(process.env.TEST_DATABASE_URL)]);

for (const [label, make] of backends) {
  test(`문의 접수부터 답변 확인까지 (${label})`, async () => {
    const s = await start(make());
    try {
      if (label === 'postgres') { const { Pool } = require('pg'); const p = new Pool({ connectionString: process.env.TEST_DATABASE_URL }); await p.query('DELETE FROM inquiries'); await p.end(); }

      // 화면이 정상적으로 나오고 google.script.run 연결 코드가 들어가 있는지
      const html = await (await fetch(s.base + '/')).text();
      assert.match(html, /OO암병원 도수치료실/);
      assert.match(html, /일정 변경에 따른 예약 조정 문의/);
      assert.match(html, /window\.google = /);
      assert.match(await (await fetch(s.base + '/admin')).text(), /문의 관리/);
      assert.match(await (await fetch(s.base + '/kiosk')).text(), /var KIOSK = true/);

      // 입력 검사
      let r;

      r = await s.call('submitInquiry', { name: '홍길동', phone: '010-1234-5678', kind: '외래', type: '예약 시간 변경', content: '  ' });
      assert.equal(r.status, 400); assert.match(r.body.error, /문의 내용/);
      assert.doesNotMatch(html, /id="wish"/, '희망 날짜·시간 칸은 없어야 함');
      assert.doesNotMatch(html, /id="ward"|병실로 방문/, '병동/호실 칸과 병실 방문은 없어야 함');

      // 접수 2건
      r = await s.call('submitInquiry', { name: '홍 길동', phone: '01012345678', kind: '입원', ward: '7병동 712호' /* 보내도 저장되지 않아야 함 */,
        type: '일정 변경에 따른 예약 조정 문의', content: '=HYPERLINK("x")', method: '병실로 방문' /* 없는 방법 → 기본값 */ });
      assert.equal(r.status, 200, JSON.stringify(r.body)); const id1 = r.body.result.id;
      assert.match(id1, /^\d{4}-[0-9A-F]{4}$/);
      r = await s.call('submitInquiry', { name: '이영희', phone: '010-9876-5432', kind: '외래', type: '없는유형', content: '예약이 언제 되었나요?', method: '전화로 연락' });
      assert.equal(r.status, 200);

      // 환자 조회: 틀린 번호 / 맞는 번호
      r = await s.call('patientLookup', '홍길동', '0000'); assert.equal(r.body.result.found, false);
      r = await s.call('patientLookup', '홍길동', '5678');
      assert.equal(r.body.result.found, true);
      assert.equal(r.body.result.items.length, 1);
      assert.equal(r.body.result.items[0].status, '접수');
      assert.ok(!('phone' in r.body.result.items[0]), '환자 화면에 전화번호가 다시 나오면 안 됨');

      // 관리자: 틀린 비밀번호
      r = await s.call('adminListInquiries', 'wrong', '미처리'); assert.equal(r.status, 400);
      // 목록 (먼저 온 순서)
      r = await s.call('adminListInquiries', settings.adminPassword, '미처리');
      assert.equal(r.body.result.openCount, 2);
      assert.deepEqual(r.body.result.items.map(x => x.name), ['홍길동', '이영희']);
      assert.equal(r.body.result.items[0].ward, '', '병동/호실은 저장하지 않음');
      assert.equal(r.body.result.items[0].method, '이 화면에서 확인', '없어진 병실 방문 → 기본값');
      const second = r.body.result.items[1];
      assert.equal(second.type, '기타 문의');
      assert.equal(second.phone, '010-9876-5432');
      assert.match(second.createdAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

      // 처리
      r = await s.call('adminUpdateInquiry', settings.adminPassword, id1, '완료', '23일 15시, 퇴원 후 30일 10시로 조정했습니다.', '김치료');
      assert.equal(r.status, 200);
      r = await s.call('adminUpdateInquiry', settings.adminPassword, 'nope', '완료', '', '김치료'); assert.equal(r.status, 400);
      r = await s.call('adminListInquiries', settings.adminPassword, '완료');
      assert.equal(r.body.result.items.length, 1); assert.equal(r.body.result.openCount, 1);

      // 환자가 답변 확인
      r = await s.call('patientLookup', '홍길동', '5678');
      assert.equal(r.body.result.items[0].status, '완료');
      assert.match(r.body.result.items[0].answer, /30일 10시/);
      assert.ok(r.body.result.items[0].answeredAt);

      // CSV
      r = await s.call('adminExportCsv', settings.adminPassword);
      const csv = r.body.result;
      assert.ok(csv.startsWith('\uFEFF"문의번호"'));
      assert.match(csv, /"'=HYPERLINK\(""x""\)"/, '수식 주입 방지');

      // 없는 기능
      r = await s.call('constructor'); assert.equal(r.status, 404);
    } finally { await s.close(); }
  });
}

test('관리자 비밀번호 5회 실패 시 잠김', async () => {
  const s = await start(createStore('', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dosu-')), 'db.json')));
  try {
    for (let i = 0; i < 5; i++) await s.call('adminLogin', 'bad');
    const r = await s.call('adminLogin', settings.adminPassword);
    assert.equal(r.status, 400); assert.match(r.body.error, /10분/);
  } finally { await s.close(); }
});
