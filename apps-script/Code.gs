/**
 * 도수치료실 문의 접수 시스템 (Google Apps Script)
 *
 * - 환자: 데스크에 묻는 대신 문의를 남기고(예약 신청·변경·담당 변경·퇴원 일정 조정 등),
 *         나중에 이름 + 휴대폰 뒤 4자리로 답변을 확인
 * - 치료사: 관리 화면(비밀번호)에서 문의 확인 → 처리 → 답변 저장
 * - 데이터는 연결된 구글 스프레드시트의 '문의' 시트에 저장됩니다.
 *
 * 처음 설치할 때 편집기에서 setup() 함수를 한 번 실행하세요.
 */

var SHEET_INQUIRY = '문의';
var SHEET_SETTINGS = '설정';

var INQUIRY_HEADERS = ['문의번호', '접수일시', '환자명', '휴대폰번호', '구분', '병동/호실',
  '문의유형', '희망일정', '내용', '답변방법', '상태', '답변', '처리자', '처리일시'];
// 열 번호 (1부터)
var COL = {};
INQUIRY_HEADERS.forEach(function (h, i) { COL[h] = i + 1; });

var INQUIRY_TYPES = [
  '도수치료 예약 신청 / 예약 일정 문의',
  '예약 시간 변경',
  '담당 치료사 문의',
  '일정 변경에 따른 예약 조정 문의',
  '예약 취소',
  '기타 문의'
];
var PATIENT_KINDS = ['입원', '외래'];
var REPLY_METHODS = ['이 화면에서 확인', '전화로 연락', '병실로 방문'];
var STATUSES = ['접수', '처리중', '완료'];
var MAX_FAILED_LOOKUPS = 30; // 10분 동안 허용할 전체 조회 실패 횟수 (무작위 대입 방지)

/* ------------------------------------------------------------------ */
/* 웹앱 진입점                                                          */
/* ------------------------------------------------------------------ */

function doGet(e) {
  var p = (e && e.parameter) || {};
  var file = p.page === 'admin' ? 'Admin' : 'Patient';
  var tpl = HtmlService.createTemplateFromFile(file);
  tpl.hospitalName = getSetting_('병원명') || '도수치료실';
  tpl.deskPhone = getSetting_('치료실전화번호') || '';
  tpl.inquiryTypes = INQUIRY_TYPES;
  tpl.patientKinds = PATIENT_KINDS;
  tpl.replyMethods = REPLY_METHODS;
  tpl.kiosk = p.kiosk === '1';
  return tpl.evaluate()
    .setTitle(file === 'Admin' ? '문의 관리 (치료사)' : '도수치료실 문의하기')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

/* ------------------------------------------------------------------ */
/* 환자용 API                                                           */
/* ------------------------------------------------------------------ */

/** 문의 접수 */
function submitInquiry(form) {
  form = form || {};
  var name = normName_(form.name);
  var phone = normPhone_(form.phone);
  var kind = PATIENT_KINDS.indexOf(form.kind) >= 0 ? form.kind : '';
  var ward = clip_(form.ward, 30);
  var type = INQUIRY_TYPES.indexOf(form.type) >= 0 ? form.type : '기타 문의';
  var wish = clip_(form.wish, 100);
  var content = clip_(form.content, 1000);
  var method = REPLY_METHODS.indexOf(form.method) >= 0 ? form.method : REPLY_METHODS[0];

  if (!name) throw new Error('이름을 입력해 주세요.');
  if (phone.length < 10) throw new Error('휴대폰 번호를 정확히 입력해 주세요. (예: 010-1234-5678)');
  if (!kind) throw new Error('입원 / 외래 중 하나를 선택해 주세요.');
  if (kind === '입원' && !ward) throw new Error('입원 중이시면 병동 또는 호실을 입력해 주세요.');
  if (!content && !wish) throw new Error('문의 내용을 입력해 주세요.');

  var tz = Session.getScriptTimeZone();
  var id = Utilities.formatDate(new Date(), tz, 'MMdd') + '-' + Utilities.getUuid().slice(0, 4).toUpperCase();

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    getSheet_(SHEET_INQUIRY).appendRow([
      id, nowStr_(), name, "'" + fmtPhone_(phone), kind, safe_(ward),
      type, safe_(wish), safe_(content), method, '접수', '', '', ''
    ]);
  } finally {
    lock.releaseLock();
  }
  notifyNewInquiry_(name, kind, ward, type, wish || content);
  return { ok: true, id: id };
}

/** 이름 + 휴대폰 뒤 4자리로 본인 문의와 답변 조회 */
function patientLookup(name, phone4) {
  name = normName_(name);
  phone4 = String(phone4 || '').replace(/\D/g, '');
  if (!name || phone4.length !== 4) throw new Error('이름과 휴대폰 뒤 4자리를 정확히 입력해 주세요.');
  checkThrottle_();

  var mine = readRows_().filter(function (r) {
    return normName_(r['환자명']) === name && normPhone_(r['휴대폰번호']).slice(-4) === phone4;
  });
  if (!mine.length) { recordFailure_(); return { found: false }; }

  var items = mine
    .sort(function (a, b) { return String(b['접수일시']).localeCompare(String(a['접수일시'])); })
    .slice(0, 10)
    .map(function (r) {
      return {
        id: r['문의번호'], createdAt: r['접수일시'], type: r['문의유형'], wish: r['희망일정'],
        content: r['내용'], method: r['답변방법'], status: r['상태'] || '접수',
        answer: r['답변'], answeredAt: r['상태'] === '완료' ? r['처리일시'] : ''
      };
    });
  return { found: true, name: name, items: items };
}

/* ------------------------------------------------------------------ */
/* 치료사(관리자)용 API — 모든 호출에서 비밀번호를 서버에서 확인          */
/* ------------------------------------------------------------------ */

function adminLogin(password) {
  checkAdmin_(password);
  return { ok: true };
}

/** 문의 목록. filter: '미처리' | '완료' | '전체' */
function adminListInquiries(password, filter) {
  checkAdmin_(password);
  var all = readRows_().map(function (r) {
    return {
      id: r['문의번호'], createdAt: r['접수일시'], name: r['환자명'], phone: r['휴대폰번호'],
      kind: r['구분'], ward: r['병동/호실'], type: r['문의유형'], wish: r['희망일정'],
      content: r['내용'], method: r['답변방법'], status: r['상태'] || '접수',
      answer: r['답변'], handler: r['처리자'], answeredAt: r['처리일시']
    };
  });
  var openCount = all.filter(function (r) { return r.status !== '완료'; }).length;
  var items = all;
  if (filter === '미처리') items = all.filter(function (r) { return r.status !== '완료'; });
  else if (filter === '완료') items = all.filter(function (r) { return r.status === '완료'; });
  // 미처리는 먼저 온 순서, 나머지는 최신순
  items.sort(function (a, b) {
    return filter === '미처리' ? a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt);
  });
  return { items: items, openCount: openCount, sheetUrl: SpreadsheetApp.getActive().getUrl() };
}

/** 문의 상태 변경 + 답변 저장 */
function adminUpdateInquiry(password, id, status, answer, handler) {
  checkAdmin_(password);
  if (STATUSES.indexOf(status) < 0) throw new Error('잘못된 상태값입니다.');
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_(SHEET_INQUIRY);
    var ids = sheet.getRange(1, COL['문의번호'], sheet.getLastRow(), 1).getDisplayValues();
    for (var i = 1; i < ids.length; i++) {
      if (ids[i][0] === id) {
        sheet.getRange(i + 1, COL['상태'], 1, 4).setValues([[
          status, safe_(clip_(answer, 1000)), safe_(clip_(handler, 20)), nowStr_()
        ]]);
        return { ok: true };
      }
    }
  } finally {
    lock.releaseLock();
  }
  throw new Error('문의를 찾을 수 없습니다. 새로고침 후 다시 시도해 주세요.');
}

/* ------------------------------------------------------------------ */
/* 최초 설치                                                            */
/* ------------------------------------------------------------------ */

/** 편집기에서 한 번 실행: 시트, 머리글, 설정을 만듭니다. */
function setup() {
  var ss = SpreadsheetApp.getActive();

  var inq = ss.getSheetByName(SHEET_INQUIRY) || ss.insertSheet(SHEET_INQUIRY);
  if (inq.getLastRow() === 0) {
    inq.appendRow(INQUIRY_HEADERS);
    inq.getRange(2, COL['상태'], 999, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(STATUSES, true).build());
  }
  styleHeader_(inq, INQUIRY_HEADERS.length);

  var set = ss.getSheetByName(SHEET_SETTINGS) || ss.insertSheet(SHEET_SETTINGS);
  if (set.getLastRow() === 0) {
    set.appendRow(['항목', '값', '설명']);
    set.appendRow(['병원명', 'OO암병원 도수치료실', '화면 상단에 표시']);
    set.appendRow(['치료실전화번호', '02-000-0000', '급한 문의용 전화번호 (비워두면 표시 안 함)']);
    set.appendRow(['알림이메일', '', '새 문의가 오면 메일 알림 (비워두면 알림 없음, 쉼표로 여러 명)']);
    styleHeader_(set, 3);
  }

  // 기본으로 생기는 빈 시트 정리
  ['Sheet1', '시트1'].forEach(function (n) {
    var s = ss.getSheetByName(n);
    if (s && s.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(s);
  });

  // 관리자 비밀번호는 시트가 아니라 스크립트 속성에 보관 (시트가 공유돼도 노출되지 않도록)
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
  Logger.log('관리자 비밀번호가 변경되었습니다. 코드에 적은 비밀번호는 지워 주세요.');
}

/* ------------------------------------------------------------------ */
/* 내부 함수                                                            */
/* ------------------------------------------------------------------ */

function getSheet_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('"' + name + '" 시트가 없습니다. setup()을 먼저 실행하세요.');
  return sh;
}

/** 문의 시트를 [{머리글: 표시값}] 형태로 읽기 */
function readRows_() {
  var shown = getSheet_(SHEET_INQUIRY).getDataRange().getDisplayValues();
  if (shown.length < 2) return [];
  var headers = shown[0], out = [];
  for (var i = 1; i < shown.length; i++) {
    if (!shown[i][0]) continue;
    var o = {};
    for (var j = 0; j < headers.length; j++) o[headers[j]] = shown[i][j];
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
  cache.put('failed_lookups', String(Number(cache.get('failed_lookups') || 0) + 1), 600);
}

function notifyNewInquiry_(name, kind, ward, type, text) {
  var to = getSetting_('알림이메일');
  if (!to) return;
  try {
    MailApp.sendEmail({
      to: to,
      subject: '[도수치료 문의] ' + type + ' - ' + maskName_(name),
      body: '새 문의가 접수되었습니다.\n\n구분: ' + kind + (ward ? ' (' + ward + ')' : '') +
        '\n유형: ' + type + '\n내용: ' + String(text).slice(0, 200) +
        '\n\n처리하기: ' + ScriptApp.getService().getUrl() + '?page=admin'
    });
  } catch (err) {
    console.warn('메일 알림 실패: ' + err);
  }
}

function nowStr_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm'); }
function normName_(s) { return String(s || '').replace(/\s+/g, ''); }
function normPhone_(s) { return String(s || '').replace(/\D/g, ''); }
function fmtPhone_(d) {
  return d.length === 11 ? d.slice(0, 3) + '-' + d.slice(3, 7) + '-' + d.slice(7)
       : d.length === 10 ? d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6) : d;
}
function clip_(s, n) { return String(s || '').trim().slice(0, n); }
function maskName_(s) { return s.length <= 1 ? s : s.charAt(0) + '*' + s.slice(2); }
/** 시트 수식 주입 방지 */
function safe_(s) { return /^[=+\-@]/.test(s) ? "'" + s : s; }

function styleHeader_(sheet, n) {
  sheet.getRange(1, 1, 1, n).setFontWeight('bold').setBackground('#e8f0fe');
  sheet.setFrozenRows(1);
}
