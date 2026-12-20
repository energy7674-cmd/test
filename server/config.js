// 화면과 서버가 함께 쓰는 선택 항목 (apps-script/Code.gs 와 같은 값)
const INQUIRY_TYPES = [
  '도수치료 예약 신청 / 예약 일정 문의',
  '예약 시간 변경',
  '담당 치료사 변경',
  '퇴원 일정 변경에 따른 예약 조정',
  '예약 취소',
  '기타 문의'
];
const PATIENT_KINDS = ['입원', '외래'];
const REPLY_METHODS = ['이 화면에서 확인', '전화로 연락', '병실로 방문'];
const STATUSES = ['접수', '처리중', '완료'];

// Railway의 Variables(변수) 탭에서 설정합니다
const env = process.env;
const settings = {
  port: Number(env.PORT) || 3000,
  databaseUrl: env.DATABASE_URL || '',
  adminPassword: env.ADMIN_PASSWORD || '',
  hospitalName: env.HOSPITAL_NAME || '도수치료실',
  deskPhone: env.DESK_PHONE || '',
  timeZone: env.TZ_NAME || 'Asia/Seoul'
};

module.exports = { INQUIRY_TYPES, PATIENT_KINDS, REPLY_METHODS, STATUSES, settings };
