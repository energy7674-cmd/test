// 문의 저장소: DATABASE_URL 이 있으면 PostgreSQL, 없으면 data/dev.json 파일 (로컬 시험용)
const fs = require('fs');
const path = require('path');

const COLUMNS = ['id', 'created_at', 'name', 'phone', 'kind', 'ward', 'type', 'wish',
  'content', 'method', 'status', 'answer', 'handler', 'answered_at'];

function digits(s) { return String(s || '').replace(/\D/g, ''); }

/* ---------------- PostgreSQL ---------------- */
function pgStore(url) {
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(url);
  const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max: 5 });

  return {
    kind: 'postgres',
    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS inquiries (
          id          TEXT PRIMARY KEY,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          name        TEXT NOT NULL,
          phone       TEXT NOT NULL,
          kind        TEXT NOT NULL DEFAULT '',
          ward        TEXT NOT NULL DEFAULT '',
          type        TEXT NOT NULL DEFAULT '',
          wish        TEXT NOT NULL DEFAULT '',
          content     TEXT NOT NULL DEFAULT '',
          method      TEXT NOT NULL DEFAULT '',
          status      TEXT NOT NULL DEFAULT '접수',
          answer      TEXT NOT NULL DEFAULT '',
          handler     TEXT NOT NULL DEFAULT '',
          answered_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS inquiries_status_idx ON inquiries (status, created_at);
        CREATE INDEX IF NOT EXISTS inquiries_name_idx ON inquiries (name);
      `);
    },
    async insert(row) {
      const cols = COLUMNS.filter(c => row[c] !== undefined);
      const sql = `INSERT INTO inquiries (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')})`;
      await pool.query(sql, cols.map(c => row[c]));
    },
    async findMine(name, phone4) {
      const r = await pool.query(
        `SELECT * FROM inquiries WHERE name = $1 AND right(regexp_replace(phone, '\\D', '', 'g'), 4) = $2
         ORDER BY created_at DESC LIMIT 10`, [name, phone4]);
      return r.rows;
    },
    async list(filter) {
      const where = filter === '미처리' ? `WHERE status <> '완료'` : filter === '완료' ? `WHERE status = '완료'` : '';
      const order = filter === '미처리' ? 'ASC' : 'DESC';
      const r = await pool.query(`SELECT * FROM inquiries ${where} ORDER BY created_at ${order} LIMIT 500`);
      return r.rows;
    },
    async openCount() {
      const r = await pool.query(`SELECT count(*)::int AS n FROM inquiries WHERE status <> '완료'`);
      return r.rows[0].n;
    },
    async update(id, f) {
      const r = await pool.query(
        `UPDATE inquiries SET status = $2, answer = $3, handler = $4, answered_at = now() WHERE id = $1`,
        [id, f.status, f.answer, f.handler]);
      return r.rowCount > 0;
    },
    async all() {
      return (await pool.query(`SELECT * FROM inquiries ORDER BY created_at DESC`)).rows;
    },
    async close() { await pool.end(); }
  };
}

/* ---------------- 파일 (로컬 시험용) ---------------- */
function fileStore(file) {
  let rows = [];
  const save = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(rows, null, 1)); };
  const byNewest = (a, b) => new Date(b.created_at) - new Date(a.created_at);
  return {
    kind: 'file',
    async init() {
      if (fs.existsSync(file)) rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    },
    async insert(row) {
      if (rows.some(r => r.id === row.id)) { const e = new Error('duplicate'); e.code = '23505'; throw e; }
      rows.push(Object.assign({ created_at: new Date().toISOString(), status: '접수', answer: '', handler: '', answered_at: null }, row));
      save();
    },
    async findMine(name, phone4) {
      return rows.filter(r => r.name === name && digits(r.phone).slice(-4) === phone4).sort(byNewest).slice(0, 10);
    },
    async list(filter) {
      let out = rows.filter(r => filter === '미처리' ? r.status !== '완료' : filter === '완료' ? r.status === '완료' : true);
      out = out.slice().sort(byNewest);
      if (filter === '미처리') out.reverse();
      return out.slice(0, 500);
    },
    async openCount() { return rows.filter(r => r.status !== '완료').length; },
    async update(id, f) {
      const r = rows.find(x => x.id === id);
      if (!r) return false;
      Object.assign(r, f, { answered_at: new Date().toISOString() });
      save();
      return true;
    },
    async all() { return rows.slice().sort(byNewest); },
    async close() {}
  };
}

function createStore(databaseUrl, file) {
  return databaseUrl ? pgStore(databaseUrl) : fileStore(file || path.join(__dirname, '..', 'data', 'dev.json'));
}

module.exports = { createStore };
