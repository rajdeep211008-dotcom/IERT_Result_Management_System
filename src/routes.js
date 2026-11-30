'use strict';
const { sign } = require('./token');
const { SPECS, SQL, LOG_LIMIT, shapeCorrection } = require('./queries');
const { HttpError, bad, str, int, oneOf, dateStr, idList, marksPart } = require('./util');

// bcrypt hash of a throw-away value: compared when the username does not exist, so that
// "unknown user" and "wrong password" take about the same time.
const DUMMY_HASH = '$2b$10$' + 'a'.repeat(53);

function registerRoutes({ router, db, config, hasher, limiter }) {
    const get = (p, o, h) => router.add('GET', p, o, h);
    const post = (p, o, h) => router.add('POST', p, o, h);
    const put = (p, o, h) => router.add('PUT', p, o, h);
    const del = (p, o, h) => router.add('DELETE', p, o, h);
    const ADMIN = { auth: 'admin' };
    const SUPER = { auth: 'admin', superOnly: true };

    const ttl = () => config.tokenHours * 3600;
    const audit = (c, action, entity, key, field, oldV, newV, reason) =>
        c.query('CALL sp_audit_log(?, ?, ?, ?, ?, ?, ?)', [action, entity, key || null, field || null, oldV ?? null, newV ?? null, reason || null]);

    async function must(c, sql, params, message) {
        const rows = await c.query(sql, params);
        if (!rows.length) throw new HttpError(404, message);
        return rows[0];
    }

    // ================= health =================
    get('/api/health', {}, async () => ({ ok: true, database: await db.ping().catch(() => false) }));

    // ================= login / logout =================
    post('/api/auth/admin-login', {}, async (ctx) => {
        const username = str(ctx.body.username, 'Username', { max: 50 });
        const password = str(ctx.body.password, 'Password', { max: 200 });
        const key = `${ctx.ip}|admin|${username.toLowerCase()}`;
        if (limiter.blocked(key)) throw new HttpError(429, 'Too many failed attempts. Please wait 15 minutes and try again.');

        const [admin] = await db.query('SELECT admin_id, admin_username, password, full_name, email, role FROM Admin WHERE admin_username = ?', [username]);
        const ok = await hasher.compare(password, admin ? admin.password : DUMMY_HASH);
        if (!admin || !ok) { limiter.fail(key); throw new HttpError(401, 'Invalid admin credentials!'); }
        limiter.clear(key);

        await db.withAdmin(admin.admin_id, (c) => audit(c, 'Admin Logged In', 'Admin', admin.admin_username));
        const token = sign({ role: 'admin', sub: admin.admin_id, username: admin.admin_username, adminRole: admin.role }, config.jwtSecret, ttl());
        return { token, admin: { username: admin.admin_username, fullName: admin.full_name, email: admin.email, role: admin.role } };
    });

    post('/api/auth/student-login', {}, async (ctx) => {
        const roll = str(ctx.body.roll, 'Roll number', { max: 20 });
        const dob = dateStr(ctx.body.dob, 'Date of birth');
        const key = `${ctx.ip}|student|${roll.toLowerCase()}`;
        if (limiter.blocked(key)) throw new HttpError(429, 'Too many failed attempts. Please wait 15 minutes and try again.');

        const [student] = await db.query(`${SQL.students} WHERE st.roll_no = ? AND st.date_of_birth = ?`, [roll, dob]);
        if (!student) { limiter.fail(key); throw new HttpError(401, 'Invalid Roll Number or Date of Birth!'); }
        limiter.clear(key);

        const token = sign({ role: 'student', sub: student.roll, roll: student.roll }, config.jwtSecret, ttl());
        return { token, student };
    });

    post('/api/auth/logout', ADMIN, async (ctx) => {
        await db.withAdmin(ctx.user.sub, (c) => audit(c, 'Admin Logged Out', 'Admin', ctx.user.username));
    });

    get('/api/me', { auth: 'any' }, async (ctx) => {
        if (ctx.user.role === 'admin') {
            const [profile] = await db.query(`${SQL.admins} WHERE admin_id = ?`, [ctx.user.sub]);
            if (!profile) throw new HttpError(401, 'Please log in again.');
            return { role: 'admin', profile };
        }
        const [profile] = await db.query(`${SQL.students} WHERE st.roll_no = ?`, [ctx.user.roll]);
        if (!profile) throw new HttpError(401, 'Please log in again.');
        return { role: 'student', profile };
    });

    // ================= reading data =================
    // Admins get everything. A student only ever gets their own published results.
    const DATA = {
        departments: { any: () => db.query(SQL.departments) },
        courses: { any: () => db.query(SQL.courses) },
        students: {
            admin: () => db.query(`${SQL.students} ORDER BY st.roll_no`),
            student: (u) => db.query(`${SQL.students} WHERE st.roll_no = ?`, [u.roll])
        },
        subjects: {
            admin: () => db.query(`${SQL.subjects} ORDER BY sb.subject_code`),
            student: (u) => db.query(`${SQL.subjects} WHERE sb.dept_id = (SELECT dept_id FROM Students WHERE roll_no = ?) ORDER BY sb.subject_code`, [u.roll])
        },
        results: {
            admin: () => db.query(`${SQL.results} ORDER BY q.result_id`),
            student: (u) => db.query(`${SQL.resultsForStudent} WHERE q.roll_no = ? AND q.status = 'Published' ORDER BY q.result_id`, [u.roll])
        },
        reexams: { admin: () => db.query(`${SQL.reexams} ORDER BY x.registration_id`) },
        corrections: { admin: async () => (await db.query(`${SQL.corrections} ORDER BY c.correction_id DESC`)).map(shapeCorrection) },
        admins: {
            admin: (u) => u.adminRole === 'Super Admin'
                ? db.query(`${SQL.admins} ORDER BY admin_id`)
                : db.query(`${SQL.admins} WHERE admin_id = ?`, [u.sub])
        },
        logs: { admin: () => db.query(`${SQL.logs} ORDER BY log_id DESC LIMIT ${LOG_LIMIT}`) }
    };

    get('/api/data/:name', { auth: 'any' }, async (ctx) => {
        const source = DATA[ctx.params.name];
        if (!source) throw new HttpError(404, 'Unknown data set');
        const reader = source.any || source[ctx.user.role];
        if (!reader) throw new HttpError(403, 'You do not have access to this.');
        return reader(ctx.user);
    });

    // ================= students =================
    function studentBody(b) {
        return {
            roll: str(b.roll, 'Roll number', { max: 20 }), name: str(b.name, 'Name', { max: 100 }),
            fatherName: str(b.fatherName, "Father's name", { max: 100 }), dob: dateStr(b.dob, 'Date of birth'),
            gender: oneOf(b.gender, 'Gender', ['Male', 'Female', 'Other']), course: str(b.course, 'Course', { max: 50 }),
            courseDuration: int(b.courseDuration, 'Course duration', { min: 1, max: 8, optional: true }) ?? 8,
            dept: str(b.dept, 'Department', { max: 20 }), sem: int(b.sem, 'Current semester', { min: 1, max: 8 }),
            admissionYear: int(b.admissionYear, 'Admission year', { min: 2000, max: 2100 }),
            status: oneOf(b.status || 'Active', 'Status', ['Active', 'Graduated', 'Detained', 'Dropped'])
        };
    }

    post('/api/students', ADMIN, async (ctx) => {
        const s = studentBody(ctx.body);
        await db.withAdmin(ctx.user.sub, async (c) => {
            await c.query('INSERT IGNORE INTO Courses (course_name, duration_semesters) VALUES (?, ?)', [s.course, s.courseDuration]);
            await c.query(`INSERT INTO Students (roll_no, dept_id, course_id, full_name, father_name, date_of_birth, gender, admission_year, current_semester, status)
                           SELECT ?, ?, course_id, ?, ?, ?, ?, ?, ?, ? FROM Courses WHERE course_name = ?`,
                [s.roll, s.dept, s.name, s.fatherName, s.dob, s.gender, s.admissionYear, s.sem, s.status, s.course]);
            await audit(c, 'Created New Student', 'Student', s.roll);
        });
    });

    put('/api/students/:roll', ADMIN, async (ctx) => {
        const s = studentBody(ctx.body);
        const oldRoll = ctx.params.roll;
        await db.withAdmin(ctx.user.sub, async (c) => {
            await must(c, 'SELECT roll_no FROM Students WHERE roll_no = ?', [oldRoll], 'Student not found');
            await c.query('INSERT IGNORE INTO Courses (course_name, duration_semesters) VALUES (?, ?)', [s.course, s.courseDuration]);
            // a changed roll number is copied to every result by the foreign keys (ON UPDATE CASCADE)
            await c.query(`UPDATE Students SET roll_no = ?, dept_id = ?, course_id = (SELECT course_id FROM Courses WHERE course_name = ?),
                           full_name = ?, father_name = ?, date_of_birth = ?, gender = ?, admission_year = ?, current_semester = ?, status = ?
                           WHERE roll_no = ?`,
                [s.roll, s.dept, s.course, s.name, s.fatherName, s.dob, s.gender, s.admissionYear, s.sem, s.status, oldRoll]);
            if (oldRoll !== s.roll) await audit(c, 'Student Roll Number Changed', 'Student', s.roll, 'roll', oldRoll, s.roll);
            await audit(c, 'Updated Student Details', 'Student', s.roll);
        });
    });

    del('/api/students/:roll', ADMIN, async (ctx) => {
        await db.withAdmin(ctx.user.sub, async (c) => {
            await must(c, 'SELECT roll_no FROM Students WHERE roll_no = ?', [ctx.params.roll], 'Student not found');
            await c.query('DELETE FROM Students WHERE roll_no = ?', [ctx.params.roll]);     // blocked by FK if results exist
            await audit(c, 'Deleted Student', 'Student', ctx.params.roll);
        });
    });

    // ================= departments =================
    const deptBody = (b) => ({ code: str(b.code, 'Department code', { max: 20 }).toUpperCase(), name: str(b.name, 'Department name', { max: 100 }) });

    post('/api/departments', ADMIN, async (ctx) => {
        const d = deptBody(ctx.body);
        await db.withAdmin(ctx.user.sub, async (c) => {
            await c.query('INSERT INTO Department (dept_id, dept_name) VALUES (?, ?)', [d.code, d.name]);
            await audit(c, 'Created Department', 'Department', d.code);
        });
    });

    put('/api/departments/:code', ADMIN, async (ctx) => {
        const d = deptBody(ctx.body);
        await db.withAdmin(ctx.user.sub, async (c) => {
            await must(c, 'SELECT dept_id FROM Department WHERE dept_id = ?', [ctx.params.code], 'Department not found');
            await c.query('UPDATE Department SET dept_id = ?, dept_name = ? WHERE dept_id = ?', [d.code, d.name, ctx.params.code]);
            await audit(c, 'Updated Department', 'Department', d.code);
        });
    });

    del('/api/departments/:code', ADMIN, async (ctx) => {
        await db.withAdmin(ctx.user.sub, async (c) => {
            await must(c, 'SELECT dept_id FROM Department WHERE dept_id = ?', [ctx.params.code], 'Department not found');
            await c.query('DELETE FROM Department WHERE dept_id = ?', [ctx.params.code]);
            await audit(c, 'Deleted Department', 'Department', ctx.params.code);
        });
    });

    // ================= subjects =================
    function subjectBody(b) {
        return {
            code: str(b.code, 'Subject code', { max: 50 }).toUpperCase(), name: str(b.name, 'Subject name', { max: 100 }),
            dept: str(b.dept, 'Department', { max: 20 }), sem: int(b.sem, 'Semester', { min: 1, max: 8 }),
            credits: int(b.credits, 'Credits', { min: 1, max: 30 }), maxInt: int(b.maxInt, 'Max internal marks', { min: 0, max: 1000 }),
            maxExt: int(b.maxExt, 'Max external marks', { min: 0, max: 1000 }), type: oneOf(b.type || 'Theory', 'Type', ['Theory', 'Practical'])
        };
    }
    const SEM_ID = '(SELECT semester_id FROM Semesters WHERE semester_number = ?)';

    post('/api/subjects', ADMIN, async (ctx) => {
        const s = subjectBody(ctx.body);
        await db.withAdmin(ctx.user.sub, async (c) => {
            await c.query(`INSERT INTO Subjects (dept_id, semester_id, subject_code, subject_name, subject_type, credits, max_internal, max_external)
                           VALUES (?, ${SEM_ID}, ?, ?, ?, ?, ?, ?)`, [s.dept, s.sem, s.code, s.name, s.type, s.credits, s.maxInt, s.maxExt]);
            await audit(c, 'Added Subject', 'Subject', s.code);
        });
    });

    put('/api/subjects/:id', ADMIN, async (ctx) => {
        const s = subjectBody(ctx.body);
        const id = int(ctx.params.id, 'Subject id', { min: 1 });
        await db.withAdmin(ctx.user.sub, async (c) => {
            const old = await must(c, 'SELECT subject_code FROM Subjects WHERE subject_id = ?', [id], 'Subject not found');
            // marks / department rules for subjects that already have results are enforced by a database trigger
            await c.query(`UPDATE Subjects SET dept_id = ?, semester_id = ${SEM_ID}, subject_code = ?, subject_name = ?, subject_type = ?,
                           credits = ?, max_internal = ?, max_external = ? WHERE subject_id = ?`,
                [s.dept, s.sem, s.code, s.name, s.type, s.credits, s.maxInt, s.maxExt, id]);
            if (old.subject_code !== s.code) await audit(c, 'Subject Code Changed', 'Subject', s.code, 'code', old.subject_code, s.code);
            await audit(c, 'Updated Subject', 'Subject', s.code);
        });
    });

    del('/api/subjects/:id', ADMIN, async (ctx) => {
        const id = int(ctx.params.id, 'Subject id', { min: 1 });
        await db.withAdmin(ctx.user.sub, async (c) => {
            const old = await must(c, 'SELECT subject_code FROM Subjects WHERE subject_id = ?', [id], 'Subject not found');
            await c.query('DELETE FROM Subjects WHERE subject_id = ?', [id]);               // blocked by FK if results exist
            await audit(c, 'Deleted Subject', 'Subject', old.subject_code);
        });
    });

    // CSV upload: add new subjects, update existing ones (same code). Errors are reported per row.
    post('/api/subjects/bulk', ADMIN, async (ctx) => {
        const rows = ctx.body.rows;
        if (!Array.isArray(rows) || !rows.length) throw bad('rows must be a non-empty list');
        if (rows.length > 2000) throw bad('At most 2000 subjects per upload');
        return db.withAdmin(ctx.user.sub, async (c) => {
            let saved = 0;
            const errors = [];
            for (let i = 0; i < rows.length; i++) {
                try {
                    const s = subjectBody(rows[i]);
                    const [existing] = await c.query('SELECT dept_id FROM Subjects WHERE subject_code = ?', [s.code]);
                    if (existing && existing.dept_id !== s.dept) throw bad(`Code ${s.code} is already used by ${existing.dept_id}`);
                    await c.query(`INSERT INTO Subjects (dept_id, semester_id, subject_code, subject_name, subject_type, credits, max_internal, max_external)
                                   VALUES (?, ${SEM_ID}, ?, ?, ?, ?, ?, ?)
                                   ON DUPLICATE KEY UPDATE subject_name = VALUES(subject_name), subject_type = VALUES(subject_type),
                                   semester_id = VALUES(semester_id), credits = VALUES(credits), max_internal = VALUES(max_internal), max_external = VALUES(max_external)`,
                        [s.dept, s.sem, s.code, s.name, s.type, s.credits, s.maxInt, s.maxExt]);
                    saved++;
                } catch (err) { errors.push({ index: i, message: rowMessage(err) }); }
            }
            if (saved) await audit(c, `Processed Bulk Subject CSV Upload (${saved} records${errors.length ? ', ' + errors.length + ' skipped' : ''})`, 'Subject', 'CSV');
            return { saved, errors };
        });
    });

    // ================= results: Draft -> Verified -> Published =================
    // A message for one failed row inside a batch (does not abort the batch)
    function rowMessage(err) {
        if (err instanceof HttpError) return err.message;
        if (err && err.errno === 1644) return err.sqlMessage;
        if (err && err.errno === 3819) return 'The values break a database rule (check marks and codes)';
        if (err && err.errno === 1264) return 'A value is out of range';
        throw err;                                                    // unexpected: let the normal error handler log it
    }

    post('/api/results/draft', ADMIN, async (ctx) => {
        const items = ctx.body.items;
        if (!Array.isArray(items) || !items.length) throw bad('items must be a non-empty list');
        if (items.length > 5000) throw bad('At most 5000 marks per request');
        return db.withAdmin(ctx.user.sub, async (c) => {
            let saved = 0;
            const errors = [];
            for (let i = 0; i < items.length; i++) {
                try {
                    const it = items[i];
                    const m = marksPart(it);
                    await c.query('CALL sp_save_draft(?, ?, ?, ?, ?, ?, ?)', [ctx.user.sub, str(it.roll, 'Roll number', { max: 20 }),
                        str(it.subjectCode, 'Subject code', { max: 50 }), int(it.attempt ?? 1, 'Attempt', { min: 1, max: 9 }), m.internal, m.external, m.code]);
                    saved++;
                } catch (err) { errors.push({ index: i, message: rowMessage(err) }); }
            }
            return { saved, errors };
        });
    });

    post('/api/results/verify', ADMIN, async (ctx) => {
        const ids = idList(ctx.body.ids, 'ids');
        return db.withAdmin(ctx.user.sub, async (c) => {
            let verified = 0, own = 0;
            const errors = [];
            for (const id of ids) {
                try { await c.query('CALL sp_verify_result(?, ?)', [ctx.user.sub, id]); verified++; }
                catch (err) {
                    const msg = rowMessage(err);
                    if (/who entered it/.test(msg)) own++; else errors.push({ id: String(id), message: msg });
                }
            }
            return { verified, own, errors };
        });
    });

    post('/api/results/:id/return', ADMIN, async (ctx) => {
        const id = int(ctx.params.id, 'Result id', { min: 1 });
        const reason = str(ctx.body.reason, 'Reason', { max: 500 });
        await db.withAdmin(ctx.user.sub, (c) => c.query('CALL sp_return_to_draft(?, ?, ?)', [ctx.user.sub, id, reason]));
    });

    post('/api/results/publish', SUPER, async (ctx) => {
        const ids = idList(ctx.body.ids, 'ids');
        return db.withAdmin(ctx.user.sub, async (c) => {
            let published = 0;
            const errors = [];
            for (const id of ids) {
                try { await c.query('CALL sp_publish_result(?, ?)', [ctx.user.sub, id]); published++; }
                catch (err) { errors.push({ id: String(id), message: rowMessage(err) }); }
            }
            if (published) await audit(c, `Publish batch: ${published} result(s)`, 'Result', 'BATCH');
            return { published, errors };
        });
    });

    // ================= corrections after publishing =================
    post('/api/corrections', ADMIN, async (ctx) => {
        const resultId = int(ctx.body.resultId, 'Result id', { min: 1 });
        const m = marksPart(ctx.body);
        const reason = str(ctx.body.reason, 'Reason', { max: 500 });
        await db.withAdmin(ctx.user.sub, (c) => c.query('CALL sp_request_correction(?, ?, ?, ?, ?, ?)', [ctx.user.sub, resultId, m.internal, m.external, m.code, reason]));
        return { applied: ctx.user.adminRole === 'Super Admin' };
    });

    post('/api/corrections/:id/decision', SUPER, async (ctx) => {
        const id = int(ctx.params.id, 'Correction id', { min: 1 });
        const approve = ctx.body.approve === true ? 1 : 0;
        const note = str(ctx.body.note, 'Note', { max: 500, optional: approve === 1 });
        await db.withAdmin(ctx.user.sub, (c) => c.query('CALL sp_decide_correction(?, ?, ?, ?)', [ctx.user.sub, id, approve, note]));
    });

    // ================= re-exams =================
    post('/api/reexams', ADMIN, async (ctx) => {
        const roll = str(ctx.body.roll, 'Roll number', { max: 20 });
        const subjectCode = str(ctx.body.subjectCode, 'Subject code', { max: 50 });
        const remark = str(ctx.body.remark, 'Remark', { max: 255, optional: true });
        await db.withAdmin(ctx.user.sub, (c) => c.query('CALL sp_register_reexam(?, ?, ?, ?)', [ctx.user.sub, roll, subjectCode, remark]));
    });

    post('/api/reexams/:id/cancel', ADMIN, async (ctx) => {
        const id = int(ctx.params.id, 'Registration id', { min: 1 });
        const reason = str(ctx.body.reason, 'Reason', { max: 255 });
        await db.withAdmin(ctx.user.sub, (c) => c.query('CALL sp_cancel_reexam(?, ?, ?)', [ctx.user.sub, id, reason]));
    });

    // ================= admin accounts (Super Admin only) =================
    const passwordOf = (b) => {
        const p = str(b.password, 'Password', { max: 100 });
        if (p.length < 6) throw bad('Password must be at least 6 characters');
        return p;
    };

    post('/api/admins', SUPER, async (ctx) => {
        const username = str(ctx.body.username, 'Username', { max: 50 });
        if (!/^[A-Za-z0-9._-]+$/.test(username)) throw bad('Username may only contain letters, numbers, dots, dashes and underscores');
        const fullName = str(ctx.body.fullName, 'Full name', { max: 100 });
        const email = str(ctx.body.email, 'Email', { max: 150 });
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('Enter a valid email address');
        const hash = await hasher.hash(passwordOf(ctx.body));
        await db.withAdmin(ctx.user.sub, (c) => c.query('CALL sp_create_admin(?, ?, ?, ?, ?)', [ctx.user.sub, username, hash, fullName, email]));
    });

    del('/api/admins/:username', SUPER, async (ctx) => {
        await db.withAdmin(ctx.user.sub, (c) => c.query('CALL sp_delete_admin(?, ?)', [ctx.user.sub, ctx.params.username]));
    });

    post('/api/admins/:username/password', SUPER, async (ctx) => {
        const hash = await hasher.hash(passwordOf(ctx.body));
        await db.withAdmin(ctx.user.sub, async (c) => {
            await must(c, 'SELECT admin_id FROM Admin WHERE admin_username = ?', [ctx.params.username], 'Admin not found');
            await c.query('UPDATE Admin SET password = ? WHERE admin_username = ?', [hash, ctx.params.username]);
            await audit(c, 'Admin Password Reset', 'Admin', ctx.params.username);
        });
    });
}

module.exports = { registerRoutes, DUMMY_HASH };
