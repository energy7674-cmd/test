/**
 * 도수치료 일정 확인 & 문의 시스템 (Google Apps Script)
 *
 * - 환자: 이름 + 휴대폰 뒤 4자리로 본인 치료 일정 확인, 문의 남기기, 답변 확인
 * - 치료사: 관리자 비밀번호로 접속해 문의 확인/답변/처리완료, 오늘 일정 보기
 * - 데이터는 연결된 구글 스프레드시트의 시트에 저장됩니다.
 *
 * 처음 설치할 때 편집기에서 setup() 함수를 한 번 실행하세요.
 */

var SHEET_SCHEDULE = '일정';
var SHEET_INQUIRY = '문의';
var SHEET_SETTINGS = '설정';

var SCHEDULE_HEADERS = ['날짜', '시간', '환자명', '휴대폰뒤4자리', '담당치료사', '치료내용', '상태', '환자안내메모'];
var INQUIRY_HEADERS = ['문의번호', '접수일시', '환자명', '휴대폰뒤4자리', '문의유형', '내용', '상태', '답변', '처리자', '처리일시'];

var INQUIRY_TYPES = ['일정 변경 요청', '예약 취소', '치료 관련 질문', '통증/몸 상태 변화', '기타'];
var LOOKUP_DAYS_AHEAD = 60;      // 환자에게 보여줄 앞으로의 기간(일)
var MAX_FAILED_LOOKUPS = 30;     // 10분 동안 허용할 전체 조회 실패 횟수 (무작위 대입 방지)

/* ------------------------------------------------------------------ */
/* 웹앱 진입점                                                          */
/* ------------------------------------------------------------------ */

function doGet(e) {
  var page = (e && e.parameter && e.parameter.page) || '';
  var file = page === 'admin' ? 'Admin' : 'Patient';
  var tpl = HtmlService.createTemplateFromFile(file);
  tpl.hospitalName = getSetting_('병원명') || '도수치료실';
  tpl.deskPhone = getSetting_('치료실전화번호') || '';
  tpl.inquiryTypes = INQUIRY_TYPES;
  return tpl.evaluate()
    .setTitle(file === 'Admin' ? '치료사 관리 화면' : '치료 일정 확인')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

/* ------------------------------------------------------------------ */
/* 환자용 API                                                           */
/* ------------------------------------------------------------------ */

/** 이름 + 휴대폰 뒤 4자리로 본인 일정과 문의 내역을 조회 */
function patientLookup(name, phone4) {
  name = normName_(name);
  phone4 = normPhone4_(phone4);
  if (!name || !phone4) throw new Error('이름과 휴대폰 뒤 4자리를 정확히 입력해 주세요.');
  checkThrottle_();

  var tz = Session.getScriptTimeZone();
  var today = startOfDay_(new Date());
  var until = new Date(today.getTime() + LOOKUP_DAYS_AHEAD * 86400000);

  var appts = readRows_(SHEET_SCHEDULE).filter(function (r) {
    return normName_(r['환자명']) === name && normPhone4_(r['휴대폰뒤4자리']) === phone4;
  });

  var inquiries = readRows_(SHEET_INQUIRY).filter(function (r) {
    return normName_(r['환자명']) === name && normPhone4_(r['휴대폰뒤4자리']) === phone4;
  });

  if (appts.length === 0 && inquiries.length === 0) {
    recordFailure_();
    return { found: false };
  }

  var upcoming = appts
    .map(function (r) { return { row: r, date: toDate_(r['날짜']) }; })
    .filter(function (x) { return x.date && x.date >= today && x.date <= until; })
    .sort(function (a, b) {
      return a.date - b.date || String(a.row['시간']).localeCompare(String(b.row['시간']));
    })
    .map(function (x) {
      return {
        date: Utilities.formatDate(x.date, tz, 'yyyy-MM-dd'),
        weekday: '일월화수목금토'.charAt(x.date.getDay()),
        time: String(x.row['시간'] || ''),
        therapist: String(x.row['담당치료사'] || ''),
        treatment: String(x.row['치료내용'] || ''),
        status: String(x.row['상태'] || '예정'),
        memo: String(x.row['환자안내메모'] || '')
      };
    });

  var myInquiries = inquiries
    .sort(function (a, b) { return String(b['접수일시']).localeCompare(String(a['접수일시'])); })
    .slice(0, 10)
    .map(function (r) {
      return {
        id: String(r['문의번호']),
        createdAt: String(r['접수일시']),
        type: String(r['문의유형']),
        content: String(r['내용']),
        status: String(r['상태'] || '접수'),
        answer: String(r['답변'] || ''),
        answeredAt: String(r['처리일시'] || '')
      };
    });

  return { found: true, name: name, appointments: upcoming, inquiries: myInquiries };
}

/** 환자 문의 접수 */
function submitInquiry(name, phone4, type, content) {
  name = normName_(name);
  phone4 = normPhone4_(phone4);
  content = String(content || '').trim();
  if (!name || !phone4) throw new Error('이름과 휴대폰 뒤 4자리를 입력해 주세요.');
  if (INQUIRY_TYPES.indexOf(type) < 0) type = '기타';
  if (!content) throw new Error('문의 내용을 입력해 주세요.');
  if (content.length > 1000) throw new Error('문의 내용은 1000자 이내로 입력해 주세요.');

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_(SHEET_INQUIRY);
    var id = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'MMdd') + '-' +
      Utilities.getUuid().slice(0, 4).toUpperCase();
    sheet.appendRow([
      id, nowStr_(), name, "'" + phone4, type, sanitizeCell_(content), '접수', '', '', ''
    ]);
  } finally {
    lock.releaseLock();
  }
  notifyNewInquiry_(name, type, content);
  return { ok: true, id: id };
}

/* ------------------------------------------------------------------ */
/* 치료사(관리자)용 API — 모든 호출에서 비밀번호를 서버에서 확인          */
/* ------------------------------------------------------------------ */

function adminLogin(password) {
  checkAdmin_(password);
  return { ok: true };
}

/** 문의 목록 (status: '미처리' | '완료' | '전체') */
function adminListInquiries(password, status) {
  checkAdmin_(password);
  var rows = readRows_(SHEET_INQUIRY).map(function (r) {
    return {
      id: String(r['문의번호']),
      createdAt: String(r['접수일시']),
      name: String(r['환자명']),
      phone4: String(r['휴대폰뒤4자리']),
      type: String(r['문의유형']),
      content: String(r['내용']),
      status: String(r['상태'] || '접수'),
      answer: String(r['답변'] || ''),
      handler: String(r['처리자'] || ''),
      answeredAt: String(r['처리일시'] || '')
    };
  });
  if (status === '미처리') rows = rows.filter(function (r) { return r.status !== '완료'; });
  else if (status === '완료') rows = rows.filter(function (r) { return r.status === '완료'; });
  rows.sort(function (a, b) { return b.createdAt.localeCompare(a.createdAt); });
  var openCount = readRows_(SHEET_INQUIRY).filter(function (r) { return r['상태'] !== '완료'; }).length;
  return { items: rows, openCount: openCount };
}

/** 문의 처리: 상태 변경 + 환자에게 보일 답변 저장 */
function adminUpdateInquiry(password, id, newStatus, answer, handler) {
  checkAdmin_(password);
  if (['접수', '처리중', '완료'].indexOf(newStatus) < 0) throw new Error('잘못된 상태값입니다.');
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_(SHEET_INQUIRY);
    var data = sheet.getDataRange().getDisplayValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === id) {
        var row = i + 1;
        sheet.getRange(row, 7, 1, 4).setValues([[
          newStatus,
          sanitizeCell_(String(answer || '').trim()),
          sanitizeCell_(String(handler || '').trim()),
          nowStr_()
        ]]);
        return { ok: true };
      }
    }
  } finally {
    lock.releaseLock();
  }
  throw new Error('문의를 찾을 수 없습니다. 새로고침 후 다시 시도해 주세요.');
}

/** 특정 날짜의 전체 일정 (기본: 오늘) */
function adminSchedule(password, dateStr) {
  checkAdmin_(password);
  var tz = Session.getScriptTimeZone();
  var target = dateStr || Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  var items = readRows_(SHEET_SCHEDULE)
    .filter(function (r) {
      var d = toDate_(r['날짜']);
      return d && Utilities.formatDate(d, tz, 'yyyy-MM-dd') === target;
    })
    .map(function (r) {
      return {
        time: String(r['시간'] || ''),
        name: String(r['환자명'] || ''),
        therapist: String(r['담당치료사'] || ''),
        treatment: String(r['치료내용'] || ''),
        status: String(r['상태'] || '예정')
      };
    })
    .sort(function (a, b) { return a.time.localeCompare(b.time); });
  return { date: target, items: items, sheetUrl: SpreadsheetApp.getActive().getUrl() };
}

/* ------------------------------------------------------------------ */
/* 최초 설치                                                            */
/* ------------------------------------------------------------------ */

/** 편집기에서 한 번 실행: 시트와 머리글, 예시 데이터, 설정을 만듭니다. */
function setup() {
  var ss = SpreadsheetApp.getActive();

  var sch = ss.getSheetByName(SHEET_SCHEDULE) || ss.insertSheet(SHEET_SCHEDULE);
  if (sch.getLastRow() === 0) {
    sch.appendRow(SCHEDULE_HEADERS);
    var t = new Date();
    var d1 = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1);
    var d2 = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 3);
    sch.appendRow([d1, '10:30', '홍길동', "'1234", '김치료', '도수치료 30분', '예정', '편한 복장으로 오세요']);
    sch.appendRow([d2, '14:00', '홍길동', "'1234", '김치료', '도수치료 30분', '예정', '']);
    sch.getRange('A:A').setNumberFormat('yyyy-mm-dd');
    sch.getRange('B:B').setNumberFormat('@');
    sch.getRange('D:D').setNumberFormat('@');
    sch.getRange('G2:G1000').setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(['예정', '완료', '취소', '변경됨'], true).build());
  }
  styleHeader_(sch, SCHEDULE_HEADERS.length);

  var inq = ss.getSheetByName(SHEET_INQUIRY) || ss.insertSheet(SHEET_INQUIRY);
  if (inq.getLastRow() === 0) {
    inq.appendRow(INQUIRY_HEADERS);
    inq.getRange('D:D').setNumberFormat('@');
  }
  styleHeader_(inq, INQUIRY_HEADERS.length);

  var set = ss.getSheetByName(SHEET_SETTINGS) || ss.insertSheet(SHEET_SETTINGS);
  if (set.getLastRow() === 0) {
    set.appendRow(['항목', '값', '설명']);
    set.appendRow(['병원명', 'OO암병원 도수치료실', '화면 상단에 표시']);
    set.appendRow(['치료실전화번호', '02-000-0000', '급한 문의용 전화번호']);
    set.appendRow(['알림이메일', '', '새 문의가 오면 이 주소로 메일 알림 (비워두면 알림 없음, 쉼표로 여러 명)']);
    styleHeader_(set, 3);
  }

  // 관리자 비밀번호는 시트가 아니라 스크립트 속성에 보관 (시트 공유 시 노출 방지)
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('ADMIN_PASSWORD')) {
    props.setProperty('ADMIN_PASSWORD', 'change-me-' + Math.floor(Math.random() * 9000 + 1000));
  }
  Logger.log('설치 완료. 관리자 비밀번호: ' + props.getProperty('ADMIN_PASSWORD') +
    '  (setAdminPassword 함수로 바꾸세요)');
}

/** 관리자 비밀번호 변경: 아래 '새비밀번호'를 바꾼 뒤 편집기에서 실행 */
function setAdminPassword() {
  var newPassword = '새비밀번호';
  if (newPassword === '새비밀번호' || newPassword.length < 6) {
    throw new Error('코드의 newPassword 값을 6자 이상 새 비밀번호로 바꾼 뒤 실행하세요.');
  }
  PropertiesService.getScriptProperties().setProperty('ADMIN_PASSWORD', newPassword);
  Logger.log('관리자 비밀번호가 변경되었습니다.');
}

/* ------------------------------------------------------------------ */
/* 내부 함수                                                            */
/* ------------------------------------------------------------------ */

function getSheet_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('"' + name + '" 시트가 없습니다. setup()을 먼저 실행하세요.');
  return sh;
}

/** 시트를 [{머리글: 값}] 형태로 읽기. 날짜 열은 Date, 나머지는 화면 표시값 */
function readRows_(name) {
  var sh = getSheet_(name);
  var range = sh.getDataRange();
  var values = range.getValues();
  var shown = range.getDisplayValues();
  if (values.length < 2) return [];
  var headers = shown[0];
  var out = [];
  for (var i = 1; i < values.length; i++) {
    if (shown[i].join('') === '') continue;
    var o = {};
    for (var j = 0; j < headers.length; j++) {
      o[headers[j]] = headers[j] === '날짜' ? values[i][j] : shown[i][j];
    }
    out.push(o);
  }
  return out;
}

function getSetting_(key) {
  var sh = SpreadsheetApp.getActive().getSheetByName(SHEET_SETTINGS);
  if (!sh) return '';
  var data = sh.getDataRange().getDisplayValues();
  for (var i = 1; i < data.length; i++) if (data[i][0] === key) return data[i][1];
  return '';
}

function checkAdmin_(password) {
  var real = PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD');
  if (!real || String(password || '') !== real) {
    Utilities.sleep(800); // 무작위 대입 지연
    throw new Error('비밀번호가 올바르지 않습니다.');
  }
}

function checkThrottle_() {
  var n = Number(CacheService.getScriptCache().get('failed_lookups') || 0);
  if (n >= MAX_FAILED_LOOKUPS) {
    throw new Error('조회 시도가 너무 많습니다. 10분 후 다시 시도하시거나 치료실에 문의해 주세요.');
  }
}

function recordFailure_() {
  var cache = CacheService.getScriptCache();
  var n = Number(cache.get('failed_lookups') || 0) + 1;
  cache.put('failed_lookups', String(n), 600);
}

function notifyNewInquiry_(name, type, content) {
  var to = getSetting_('알림이메일');
  if (!to) return;
  try {
    var url = ScriptApp.getService().getUrl();
    MailApp.sendEmail({
      to: to,
      subject: '[도수치료 문의] ' + type + ' - ' + maskName_(name),
      body: '새 문의가 접수되었습니다.\n\n유형: ' + type + '\n내용: ' + content.slice(0, 200) +
        '\n\n처리하기: ' + url + '?page=admin'
    });
  } catch (err) {
    console.warn('메일 알림 실패: ' + err);
  }
}

function toDate_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v)) return startOfDay_(v);
  var m = String(v || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function startOfDay_(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function nowStr_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm'); }
function normName_(s) { return String(s || '').replace(/\s+/g, ''); }
function normPhone4_(s) {
  var d = String(s || '').replace(/\D/g, '');
  return d.length >= 4 ? d.slice(-4) : '';
}
function maskName_(s) { return s.length <= 1 ? s : s.charAt(0) + '*' + s.slice(2); }
/** 시트 수식 주입 방지 */
function sanitizeCell_(s) { return /^[=+\-@]/.test(s) ? "'" + s : s; }

function styleHeader_(sheet, n) {
  sheet.getRange(1, 1, 1, n).setFontWeight('bold').setBackground('#e8f0fe');
  sheet.setFrozenRows(1);
}
