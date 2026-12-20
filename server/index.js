const { settings } = require('./config');
const { createStore } = require('./store');
const { createApp } = require('./app');

async function main() {
  const store = createStore(settings.databaseUrl);
  if (store.kind === 'file') {
    console.warn('⚠️  DATABASE_URL 이 없어 data/dev.json 파일에 저장합니다. (로컬 시험용 — Railway에서는 PostgreSQL을 연결하세요)');
  }
  if (!settings.adminPassword) {
    console.warn('⚠️  ADMIN_PASSWORD 가 설정되지 않아 치료사 관리 화면에 로그인할 수 없습니다.');
  }

  // 데이터베이스가 막 만들어진 직후에는 연결이 늦을 수 있어 몇 번 다시 시도
  for (let i = 1; ; i++) {
    try { await store.init(); break; } catch (e) {
      if (i >= 10) throw e;
      console.warn(`데이터베이스 연결 재시도 (${i}/10): ${e.message}`);
      await new Promise(r => setTimeout(r, 3000));
    }
  }

  const app = createApp(store, settings);
  const server = app.listen(settings.port, () => {
    console.log(`도수치료실 문의 서버 실행 중: 포트 ${settings.port} (저장소: ${store.kind})`);
  });

  const stop = () => server.close(() => store.close().then(() => process.exit(0)));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch(e => { console.error('서버 시작 실패:', e); process.exit(1); });
