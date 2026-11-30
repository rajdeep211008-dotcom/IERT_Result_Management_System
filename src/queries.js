'use strict';
// Every list the browser can load. Each query is built from a "spec": { fieldName: SQL expression }.
// The field names ARE the contract with javascript.js (tests check that nothing drifts).

const iso = (col) => `DATE_FORMAT(${col}, '%Y-%m-%dT%H:%i:%sZ')`;      // connection time zone is UTC
const select = (spec) => Object.entries(spec).map(([alias, expr]) => `${expr} AS \`${alias}\``).join(', ');

const SPECS = {
    departments: { id: 'dept_id', code: 'dept_id', name: 'dept_name' },
    courses: { name: 'course_name', duration: 'duration_semesters' },
    students: {
        id: 'st.roll_no', roll: 'st.roll_no', name: 'st.full_name', fatherName: 'st.father_name',
        dob: "DATE_FORMAT(st.date_of_birth, '%Y-%m-%d')", gender: 'st.gender', course: 'c.course_name', dept: 'st.dept_id',
        sem: 'st.current_semester', admissionYear: 'st.admission_year', status: 'st.status'
    },
    subjects: {
        id: 'CAST(sb.subject_id AS CHAR)', code: 'sb.subject_code', name: 'sb.subject_name', dept: 'sb.dept_id',
        sem: 'sm.semester_number', credits: 'sb.credits', maxInt: 'sb.max_internal', maxExt: 'sb.max_external', type: 'sb.subject_type'
    },
    results: {
        id: 'CAST(q.result_id AS CHAR)', studentRoll: 'q.roll_no', sem: 'q.semester_number', subjectCode: 'q.subject_code',
        attempt: 'q.attempt_no', internal: 'q.internal_marks', external: 'q.external_marks', code: 'q.result_code', status: 'q.status',
        enteredBy: 'q.entered_by_user', enteredAt: iso('q.entered_at'), verifiedBy: 'q.verified_by_user', verifiedAt: iso('q.verified_at'),
        publishedBy: 'q.published_by_user', publishedAt: iso('q.published_at'), correctionCount: 'q.correction_count', updatedAt: iso('q.updated_at')
    },
    // Students must not see which admin entered / verified a mark
    resultsForStudent: {
        id: 'CAST(q.result_id AS CHAR)', studentRoll: 'q.roll_no', sem: 'q.semester_number', subjectCode: 'q.subject_code',
        attempt: 'q.attempt_no', internal: 'q.internal_marks', external: 'q.external_marks', code: 'q.result_code', status: 'q.status',
        enteredBy: 'NULL', enteredAt: 'NULL', verifiedBy: 'NULL', verifiedAt: 'NULL',
        publishedBy: 'NULL', publishedAt: iso('q.published_at'), correctionCount: '0', updatedAt: iso('q.updated_at')
    },
    reexams: {
        id: 'CAST(x.registration_id AS CHAR)', studentRoll: 'x.roll_no', subjectCode: 'sb.subject_code', sem: 'sm.semester_number',
        attempt: 'x.attempt_no', status: 'x.status', remark: 'x.remark', registeredBy: 'a.admin_username',
        registeredAt: iso('x.registered_at'), cancelReason: 'x.cancel_reason'
    },
    corrections: {
        id: 'CAST(c.correction_id AS CHAR)', resultId: 'CAST(c.result_id AS CHAR)', studentRoll: 'r.roll_no', subjectCode: 'sb.subject_code',
        sem: 'sm.semester_number', attempt: 'r.attempt_no', oldInternal: 'c.old_internal', oldExternal: 'c.old_external', oldCode: 'c.old_code',
        newInternal: 'c.new_internal', newExternal: 'c.new_external', newCode: 'c.new_code', reason: 'c.reason', status: 'c.status',
        requestedBy: 'c.requested_by_name', requestedAt: iso('c.requested_at'), decidedBy: 'c.decided_by_name',
        decidedAt: iso('c.decided_at'), decisionNote: 'c.decision_note'
    },
    admins: { username: 'admin_username', fullName: 'full_name', email: 'email', role: 'role' },
    logs: {
        id: 'CAST(log_id AS CHAR)', ts: iso('created_at'), user: 'display_name', username: 'admin_username', role: 'admin_role',
        action: 'action', entity: 'entity_type', key: 'entity_key', field: 'field_name', oldValue: 'old_value', newValue: 'new_value', reason: 'reason'
    }
};

const SQL = {
    departments: `SELECT ${select(SPECS.departments)} FROM Department ORDER BY dept_id`,
    courses: `SELECT ${select(SPECS.courses)} FROM Courses ORDER BY course_id`,
    students: `SELECT ${select(SPECS.students)} FROM Students st JOIN Courses c ON c.course_id = st.course_id`,
    subjects: `SELECT ${select(SPECS.subjects)} FROM Subjects sb JOIN Semesters sm ON sm.semester_id = sb.semester_id`,
    results: `SELECT ${select(SPECS.results)} FROM v_result_queue q`,
    resultsForStudent: `SELECT ${select(SPECS.resultsForStudent)} FROM v_result_queue q`,
    reexams: `SELECT ${select(SPECS.reexams)} FROM Re_Exam_Registrations x
              JOIN Subjects sb ON sb.subject_id = x.subject_id JOIN Semesters sm ON sm.semester_id = sb.semester_id
              LEFT JOIN Admin a ON a.admin_id = x.registered_by`,
    corrections: `SELECT ${select(SPECS.corrections)} FROM Result_Corrections c
              JOIN Results r ON r.result_id = c.result_id JOIN Subjects sb ON sb.subject_id = r.subject_id
              JOIN Semesters sm ON sm.semester_id = sb.semester_id`,
    admins: `SELECT ${select(SPECS.admins)} FROM Admin`,
    logs: `SELECT ${select(SPECS.logs)} FROM v_audit_log_detail`
};

const LOG_LIMIT = 5000;     // newest entries sent to the browser; older ones stay in the database

// Rows from Result_Corrections come back flat; the page wants { oldVals, newVals }
function shapeCorrection(r) {
    const { oldInternal, oldExternal, oldCode, newInternal, newExternal, newCode, ...rest } = r;
    return { ...rest,
        oldVals: { internal: oldInternal, external: oldExternal, code: oldCode },
        newVals: { internal: newInternal, external: newExternal, code: newCode } };
}

module.exports = { SPECS, SQL, LOG_LIMIT, shapeCorrection, iso };
