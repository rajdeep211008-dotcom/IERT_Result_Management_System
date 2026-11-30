-- =====================================================================
--  IERT RESULT MANAGEMENT SYSTEM  -  REVISED DATABASE (3NF)  -  VERSION 4
--  Target: MySQL 8.0.16+ / MariaDB 10.5+   |   Engine: InnoDB, utf8mb4
--
--  HOW TO RUN
--    mysql -u root -p < student_result_management.sql
--  (the script uses DELIMITER, so run it with the mysql client or
--   MySQL Workbench "Run SQL Script", not as a single prepared statement)
--
--  VERSION 4 (this file) adds:
--    * Roles: Admin vs Super Admin, enforced by stored procedures + triggers
--    * Attempts: every exam attempt is a row; backlog / re-exam registrations
--    * Workflow: Draft -> Verified (by a DIFFERENT admin) -> Published (Super Admin)
--    * Publish lock: published rows change only through a documented correction
--    * Result codes: AB (absent), WH (withheld), UFM (unfair means)
--    * Append-only audit trail with old value / new value / reason
--    * Year Back: v_year_back (fewer than 24 credits in an academic year), rules in Academic_Rules
--
--  HOW THE BACKEND MUST TALK TO THIS DATABASE
--    1. Do all result work through the sp_* procedures below. Each takes the
--       logged-in admin's admin_id as its first argument and checks the role.
--    2. Grant the application user EXECUTE on the procedures and SELECT on the
--       views only. Do NOT grant it INSERT/UPDATE/DELETE on Results, or the
--       role rules can be bypassed. Triggers are a second safety net, not the
--       only one.
--    3. If you do run direct statements, first run:  CALL sp_set_actor(<admin_id>);
--       so triggers know who made the change.
--
--  VERSION 3: Students.admission_year + status, v_student_consolidated.
--  VERSION 2: subject_type, edit-safety triggers, Super Admin protection.
--  Safe to re-run on a database created by an older version (migration
--  blocks add the new columns and keep existing results as Published).
--
--  This script builds a FRESH database. If you already have the old
--  student_result_management database, back it up first.
-- =====================================================================

-- DROP DATABASE IF EXISTS student_result_management;   -- DESTROYS old data
CREATE DATABASE IF NOT EXISTS student_result_management
    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE student_result_management;

SET FOREIGN_KEY_CHECKS = 0;
DROP VIEW  IF EXISTS v_year_back, v_year_credits, v_reexam_status, v_backlogs, v_result_queue, v_student_consolidated, v_audit_log_detail,
                     v_dashboard_stats, v_subject_pass_fail, v_student_cgpa, v_semester_sgpa,
                     v_result_detail, v_result_effective, v_result_base;
SET FOREIGN_KEY_CHECKS = 1;

-- =====================================================================
-- 1. LOOKUP / BASE TABLES
-- =====================================================================

-- 1.1 DEPARTMENT
CREATE TABLE IF NOT EXISTS Department (
    dept_id    VARCHAR(20)  NOT NULL,                 -- e.g. CSE (editable code)
    dept_name  VARCHAR(100) NOT NULL,
    PRIMARY KEY (dept_id),
    UNIQUE KEY uq_department_name (dept_name)
) ENGINE=InnoDB;

-- 1.2 COURSES  (course length lives in data, not in code)
CREATE TABLE IF NOT EXISTS Courses (
    course_id           INT         NOT NULL AUTO_INCREMENT,
    course_name         VARCHAR(50) NOT NULL,
    duration_semesters  TINYINT UNSIGNED NOT NULL DEFAULT 8,
    PRIMARY KEY (course_id),
    UNIQUE KEY uq_course_name (course_name),
    CONSTRAINT chk_course_duration CHECK (duration_semesters BETWEEN 1 AND 8)
) ENGINE=InnoDB;

-- 1.3 SEMESTERS  (plain lookup 1..8, no academic year)
CREATE TABLE IF NOT EXISTS Semesters (
    semester_id      INT NOT NULL AUTO_INCREMENT,
    semester_number  TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (semester_id),
    UNIQUE KEY uq_semester_number (semester_number),
    CONSTRAINT chk_semester_number CHECK (semester_number BETWEEN 1 AND 8)
) ENGINE=InnoDB;

-- 1.4 ADMIN
CREATE TABLE IF NOT EXISTS Admin (
    admin_id        INT          NOT NULL AUTO_INCREMENT,
    admin_username  VARCHAR(50)  NOT NULL,
    password        VARCHAR(255) NOT NULL,            -- bcrypt/argon2 HASH only
    full_name       VARCHAR(100) NOT NULL,
    email           VARCHAR(150) NOT NULL,
    role            ENUM('Super Admin','Admin') NOT NULL DEFAULT 'Admin',
    created_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (admin_id),
    UNIQUE KEY uq_admin_username (admin_username),
    UNIQUE KEY uq_admin_email (email)
) ENGINE=InnoDB;

-- 1.5 GRADE SCALE  (cut-offs moved out of application code)
CREATE TABLE IF NOT EXISTS Grade_Scale (
    min_percentage  DECIMAL(5,2) NOT NULL,            -- lower bound (inclusive)
    grade           VARCHAR(2)   NOT NULL,
    grade_point     TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (min_percentage),
    UNIQUE KEY uq_grade (grade),
    CONSTRAINT chk_grade_pct CHECK (min_percentage BETWEEN 0 AND 100),
    CONSTRAINT chk_grade_pt  CHECK (grade_point BETWEEN 0 AND 10)
) ENGINE=InnoDB;

-- =====================================================================
-- 2. CORE TABLES
-- =====================================================================

-- 2.1 SUBJECTS
CREATE TABLE IF NOT EXISTS Subjects (
    subject_id    INT          NOT NULL AUTO_INCREMENT,
    dept_id       VARCHAR(20)  NOT NULL,
    semester_id   INT          NOT NULL,
    subject_code  VARCHAR(50)  NOT NULL,
    subject_name  VARCHAR(100) NOT NULL,
    subject_type  ENUM('Theory','Practical') NOT NULL DEFAULT 'Theory',
    credits       TINYINT UNSIGNED NOT NULL DEFAULT 4,
    max_internal  SMALLINT UNSIGNED NOT NULL DEFAULT 30,
    max_external  SMALLINT UNSIGNED NOT NULL DEFAULT 70,
    PRIMARY KEY (subject_id),
    UNIQUE KEY uq_subject_code (subject_code),        -- results identify subjects by code
    KEY idx_subject_dept_sem (dept_id, semester_id),
    CONSTRAINT chk_subject_credits CHECK (credits >= 1),
    CONSTRAINT chk_subject_max     CHECK (max_internal + max_external > 0),
    CONSTRAINT fk_Subjects_dept_id
        FOREIGN KEY (dept_id) REFERENCES Department(dept_id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_Subjects_semester_id
        FOREIGN KEY (semester_id) REFERENCES Semesters(semester_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB;

-- 2.2 STUDENTS
CREATE TABLE IF NOT EXISTS Students (
    roll_no           VARCHAR(20)  NOT NULL,
    dept_id           VARCHAR(20)  NOT NULL,
    course_id         INT          NOT NULL,
    full_name         VARCHAR(100) NOT NULL,
    father_name       VARCHAR(100) NOT NULL,
    date_of_birth     DATE         NOT NULL,
    gender            ENUM('Male','Female','Other') NOT NULL,
    admission_year    SMALLINT UNSIGNED NOT NULL,           -- start year: 2023 = session 2023-24
    current_semester  TINYINT UNSIGNED NOT NULL DEFAULT 1,
    status            ENUM('Active','Graduated','Detained','Dropped') NOT NULL DEFAULT 'Active',
    PRIMARY KEY (roll_no),
    KEY idx_student_dept (dept_id),
    KEY idx_student_course (course_id),
    CONSTRAINT chk_student_sem CHECK (current_semester BETWEEN 1 AND 8),
    CONSTRAINT chk_student_admission_year CHECK (admission_year BETWEEN 2000 AND 2100),
    CONSTRAINT fk_Students_dept_id
        FOREIGN KEY (dept_id) REFERENCES Department(dept_id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_Students_course_id
        FOREIGN KEY (course_id) REFERENCES Courses(course_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB;

-- 2.3 RESULTS  (one row per EXAM ATTEMPT; total/grade/SGPA are derived in views)
--     attempt_no 1 = regular exam, 2+ = re-exams. Old attempts are never overwritten.
--     Marks are NULL when a result_code (AB / WH / UFM) is recorded instead.
--     status: Draft -> Verified -> Published. Published rows are locked by trigger.
CREATE TABLE IF NOT EXISTS Results (
    result_id         INT         NOT NULL AUTO_INCREMENT,
    roll_no           VARCHAR(20) NOT NULL,
    subject_id        INT         NOT NULL,
    attempt_no        TINYINT UNSIGNED NOT NULL DEFAULT 1,
    internal_marks    SMALLINT UNSIGNED NULL,
    external_marks    SMALLINT UNSIGNED NULL,
    result_code       ENUM('AB','WH','UFM') NULL,           -- Absent / Withheld / Unfair Means
    total_marks       SMALLINT UNSIGNED GENERATED ALWAYS AS
                        (IF(result_code IS NULL, internal_marks + external_marks, NULL)) STORED,
    status            ENUM('Draft','Verified','Published') NOT NULL DEFAULT 'Draft',
    entered_by        INT         NULL,                     -- last admin who changed the marks
    entered_at        DATETIME    NULL,
    verified_by       INT         NULL,                     -- must differ from entered_by
    verified_at       DATETIME    NULL,
    published_by      INT         NULL,                     -- Super Admin only
    published_at      DATETIME    NULL,                     -- the result publish date
    correction_count  SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    updated_at        TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (result_id),
    UNIQUE KEY uq_result_attempt (roll_no, subject_id, attempt_no),
    KEY idx_result_subject (subject_id),
    KEY idx_result_status (status),
    CONSTRAINT chk_result_attempt CHECK (attempt_no >= 1),
    CONSTRAINT chk_result_code_marks CHECK (
        (result_code IS NULL     AND internal_marks IS NOT NULL AND external_marks IS NOT NULL) OR
        (result_code IS NOT NULL AND internal_marks IS NULL     AND external_marks IS NULL)),
    CONSTRAINT chk_result_published_at CHECK (status <> 'Published' OR published_at IS NOT NULL),
    CONSTRAINT fk_Results_roll_no
        FOREIGN KEY (roll_no) REFERENCES Students(roll_no)
        ON UPDATE CASCADE ON DELETE RESTRICT,               -- results must stay traceable
    CONSTRAINT fk_Results_subject_id
        FOREIGN KEY (subject_id) REFERENCES Subjects(subject_id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_Results_entered_by   FOREIGN KEY (entered_by)   REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT fk_Results_verified_by  FOREIGN KEY (verified_by)  REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT fk_Results_published_by FOREIGN KEY (published_by) REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB;

-- 2.4 AUDIT LOGS  (append-only; history survives admin deletion)
--     One row per changed field, e.g. field_name='internal', old_value='25', new_value='28'.
CREATE TABLE IF NOT EXISTS Audit_Logs (
    log_id          INT          NOT NULL AUTO_INCREMENT,
    admin_id        INT          NULL,
    admin_username  VARCHAR(50)  NOT NULL,            -- snapshot of who acted
    admin_role      VARCHAR(20)  NULL,                -- snapshot of their role at that time
    action          VARCHAR(255) NOT NULL,
    entity_type     VARCHAR(30)  NULL,                -- Result, ReExam, Correction, Admin ...
    entity_key      VARCHAR(100) NULL,                -- e.g. IERT2023001/CS101/A1
    field_name      VARCHAR(50)  NULL,
    old_value       VARCHAR(255) NULL,
    new_value       VARCHAR(255) NULL,
    reason          VARCHAR(500) NULL,
    created_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (log_id),
    KEY idx_audit_admin (admin_id),
    KEY idx_audit_created (created_at),
    KEY idx_audit_entity (entity_type, entity_key),
    CONSTRAINT fk_Audit_admin_id
        FOREIGN KEY (admin_id) REFERENCES Admin(admin_id)
        ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB;

-- 2.5 PASSWORD RESET TOKENS  (replaces "reset by email only")
CREATE TABLE IF NOT EXISTS Password_Reset_Tokens (
    token_id    INT          NOT NULL AUTO_INCREMENT,
    admin_id    INT          NOT NULL,
    token_hash  CHAR(64)     NOT NULL,                -- SHA-256 hex of the emailed token
    expires_at  DATETIME     NOT NULL,
    used        TINYINT(1)   NOT NULL DEFAULT 0,
    created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (token_id),
    UNIQUE KEY uq_token_hash (token_hash),
    KEY idx_token_admin (admin_id),
    CONSTRAINT fk_Reset_admin_id
        FOREIGN KEY (admin_id) REFERENCES Admin(admin_id)
        ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB;


-- 2.6 RE-EXAM REGISTRATIONS  (a failed / absent subject re-appears as attempt_no 2, 3, ...)
CREATE TABLE IF NOT EXISTS Re_Exam_Registrations (
    registration_id  INT          NOT NULL AUTO_INCREMENT,
    roll_no          VARCHAR(20)  NOT NULL,
    subject_id       INT          NOT NULL,
    attempt_no       TINYINT UNSIGNED NOT NULL,
    status           ENUM('Registered','Cancelled') NOT NULL DEFAULT 'Registered',
    remark           VARCHAR(255) NULL,
    registered_by    INT          NULL,
    registered_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    cancelled_by     INT          NULL,
    cancelled_at     DATETIME     NULL,
    cancel_reason    VARCHAR(255) NULL,
    -- 1 while the registration is live, NULL once cancelled: only ONE live row per attempt,
    -- but cancelled rows stay as history.
    active_flag      TINYINT GENERATED ALWAYS AS (IF(status = 'Registered', 1, NULL)) STORED,
    PRIMARY KEY (registration_id),
    UNIQUE KEY uq_reexam_active (roll_no, subject_id, attempt_no, active_flag),
    KEY idx_reexam_subject (subject_id),
    CONSTRAINT chk_reexam_attempt CHECK (attempt_no >= 2),
    CONSTRAINT fk_Reexam_roll_no    FOREIGN KEY (roll_no)    REFERENCES Students(roll_no)  ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_Reexam_subject_id FOREIGN KEY (subject_id) REFERENCES Subjects(subject_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_Reexam_registered_by FOREIGN KEY (registered_by) REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT fk_Reexam_cancelled_by  FOREIGN KEY (cancelled_by)  REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB;

-- 2.7 RESULT CORRECTIONS  (the ONLY way to change a published mark)
CREATE TABLE IF NOT EXISTS Result_Corrections (
    correction_id      INT          NOT NULL AUTO_INCREMENT,
    result_id          INT          NOT NULL,
    old_internal       SMALLINT UNSIGNED NULL,
    old_external       SMALLINT UNSIGNED NULL,
    old_code           ENUM('AB','WH','UFM') NULL,
    new_internal       SMALLINT UNSIGNED NULL,
    new_external       SMALLINT UNSIGNED NULL,
    new_code           ENUM('AB','WH','UFM') NULL,
    reason             VARCHAR(500) NOT NULL,
    status             ENUM('Pending','Approved','Rejected') NOT NULL DEFAULT 'Pending',
    requested_by       INT          NULL,
    requested_by_name  VARCHAR(50)  NOT NULL,
    requested_at       TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    decided_by         INT          NULL,
    decided_by_name    VARCHAR(50)  NULL,
    decided_at         DATETIME     NULL,
    decision_note      VARCHAR(500) NULL,
    PRIMARY KEY (correction_id),
    KEY idx_corr_result (result_id),
    KEY idx_corr_status (status),
    CONSTRAINT chk_corr_reason CHECK (CHAR_LENGTH(TRIM(reason)) >= 10),   -- documented reason
    CONSTRAINT fk_Corr_result_id FOREIGN KEY (result_id) REFERENCES Results(result_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_Corr_requested_by FOREIGN KEY (requested_by) REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL,
    CONSTRAINT fk_Corr_decided_by   FOREIGN KEY (decided_by)   REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB;

-- =====================================================================
-- 2.7b ACADEMIC RULES  (one place for numbers the views use; change a value, no code edit needed)
CREATE TABLE IF NOT EXISTS Academic_Rules (
    rule_key     VARCHAR(50)  NOT NULL,
    rule_value   INT          NOT NULL,
    description  VARCHAR(255) NULL,
    PRIMARY KEY (rule_key)
) ENGINE=InnoDB;

-- 2.8 MIGRATIONS (only do something on a database created by an older version)
-- =====================================================================
DROP PROCEDURE IF EXISTS sp_migrate_v2;
DELIMITER $$
CREATE PROCEDURE sp_migrate_v2()
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                    WHERE TABLE_SCHEMA = DATABASE()
                      AND TABLE_NAME = 'Subjects'
                      AND COLUMN_NAME = 'subject_type') THEN
        ALTER TABLE Subjects
            ADD COLUMN subject_type ENUM('Theory','Practical') NOT NULL DEFAULT 'Theory'
            AFTER subject_name;
    END IF;
END$$
DELIMITER ;
CALL sp_migrate_v2();
DROP PROCEDURE sp_migrate_v2;

-- Version 3 migration: admission session + student status
DROP PROCEDURE IF EXISTS sp_migrate_v3;
DELIMITER $$
CREATE PROCEDURE sp_migrate_v3()
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                    WHERE TABLE_SCHEMA = DATABASE()
                      AND TABLE_NAME = 'Students'
                      AND COLUMN_NAME = 'admission_year') THEN
        ALTER TABLE Students
            ADD COLUMN admission_year SMALLINT UNSIGNED NOT NULL DEFAULT 2023 AFTER gender,
            ADD COLUMN status ENUM('Active','Graduated','Detained','Dropped')
                NOT NULL DEFAULT 'Active' AFTER current_semester,
            ADD CONSTRAINT chk_student_admission_year CHECK (admission_year BETWEEN 2000 AND 2100);

        -- Existing students: roll numbers like IERT2023001 carry the admission year
        UPDATE Students
           SET admission_year = CAST(SUBSTRING(roll_no, 5, 4) AS UNSIGNED)
         WHERE roll_no REGEXP '^IERT[0-9]{4}';

        -- From now on every new student must be given an admission year
        ALTER TABLE Students ALTER COLUMN admission_year DROP DEFAULT;
    END IF;
END$$
DELIMITER ;
CALL sp_migrate_v3();
DROP PROCEDURE sp_migrate_v3;


-- Version 4 migration: attempts, workflow status, result codes, richer audit log.
-- Existing results were already visible to students, so they are kept as Published.
DROP PROCEDURE IF EXISTS sp_migrate_v4;
DELIMITER $$
CREATE PROCEDURE sp_migrate_v4()
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Results'
                      AND COLUMN_NAME = 'attempt_no') THEN
        ALTER TABLE Results DROP COLUMN total_marks;
        ALTER TABLE Results
            ADD COLUMN attempt_no TINYINT UNSIGNED NOT NULL DEFAULT 1 AFTER subject_id,
            MODIFY COLUMN internal_marks SMALLINT UNSIGNED NULL,
            MODIFY COLUMN external_marks SMALLINT UNSIGNED NULL,
            ADD COLUMN result_code ENUM('AB','WH','UFM') NULL AFTER external_marks,
            ADD COLUMN total_marks SMALLINT UNSIGNED GENERATED ALWAYS AS
                (IF(result_code IS NULL, internal_marks + external_marks, NULL)) STORED AFTER result_code,
            ADD COLUMN status ENUM('Draft','Verified','Published') NOT NULL DEFAULT 'Published' AFTER total_marks,
            ADD COLUMN entered_by INT NULL,
            ADD COLUMN entered_at DATETIME NULL,
            ADD COLUMN verified_by INT NULL,
            ADD COLUMN verified_at DATETIME NULL,
            ADD COLUMN published_by INT NULL,
            ADD COLUMN published_at DATETIME NULL,
            ADD COLUMN correction_count SMALLINT UNSIGNED NOT NULL DEFAULT 0;
        ALTER TABLE Results ALTER COLUMN status SET DEFAULT 'Draft';   -- new rows start as Draft
        UPDATE Results SET published_at = updated_at;

        -- new unique key first (it starts with roll_no, so the FK keeps an index), then drop the old one
        ALTER TABLE Results ADD UNIQUE KEY uq_result_attempt (roll_no, subject_id, attempt_no);
        ALTER TABLE Results DROP INDEX unique_student_subject;
        ALTER TABLE Results ADD KEY idx_result_status (status);

        ALTER TABLE Results
            ADD CONSTRAINT chk_result_attempt CHECK (attempt_no >= 1),
            ADD CONSTRAINT chk_result_code_marks CHECK (
                (result_code IS NULL     AND internal_marks IS NOT NULL AND external_marks IS NOT NULL) OR
                (result_code IS NOT NULL AND internal_marks IS NULL     AND external_marks IS NULL)),
            ADD CONSTRAINT chk_result_published_at CHECK (status <> 'Published' OR published_at IS NOT NULL),
            ADD CONSTRAINT fk_Results_entered_by   FOREIGN KEY (entered_by)   REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL,
            ADD CONSTRAINT fk_Results_verified_by  FOREIGN KEY (verified_by)  REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL,
            ADD CONSTRAINT fk_Results_published_by FOREIGN KEY (published_by) REFERENCES Admin(admin_id) ON UPDATE CASCADE ON DELETE SET NULL;

        -- results must stay traceable: no cascading deletes from students / subjects
        ALTER TABLE Results
            DROP FOREIGN KEY fk_Results_roll_no,
            DROP FOREIGN KEY fk_Results_subject_id;
        ALTER TABLE Results
            ADD CONSTRAINT fk_Results_roll_no    FOREIGN KEY (roll_no)    REFERENCES Students(roll_no)   ON UPDATE CASCADE ON DELETE RESTRICT,
            ADD CONSTRAINT fk_Results_subject_id FOREIGN KEY (subject_id) REFERENCES Subjects(subject_id) ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Audit_Logs'
                      AND COLUMN_NAME = 'entity_type') THEN
        ALTER TABLE Audit_Logs
            ADD COLUMN admin_role  VARCHAR(20)  NULL AFTER admin_username,
            ADD COLUMN entity_type VARCHAR(30)  NULL AFTER action,
            ADD COLUMN entity_key  VARCHAR(100) NULL AFTER entity_type,
            ADD COLUMN field_name  VARCHAR(50)  NULL AFTER entity_key,
            ADD COLUMN old_value   VARCHAR(255) NULL AFTER field_name,
            ADD COLUMN new_value   VARCHAR(255) NULL AFTER old_value,
            ADD COLUMN reason      VARCHAR(500) NULL AFTER new_value,
            ADD KEY idx_audit_entity (entity_type, entity_key);
    END IF;
END$$
DELIMITER ;
CALL sp_migrate_v4();
DROP PROCEDURE sp_migrate_v4;

-- =====================================================================
-- 3. TRIGGERS  (rules a CHECK cannot express across tables)
-- =====================================================================
DROP TRIGGER IF EXISTS trg_results_validate_ins;
DROP TRIGGER IF EXISTS trg_results_validate_upd;
DROP TRIGGER IF EXISTS trg_results_no_delete_published;
DROP TRIGGER IF EXISTS trg_results_audit_ins;
DROP TRIGGER IF EXISTS trg_results_audit_upd;
DROP TRIGGER IF EXISTS trg_results_audit_del;
DROP TRIGGER IF EXISTS trg_students_sem_ins;
DROP TRIGGER IF EXISTS trg_students_sem_upd;
DROP TRIGGER IF EXISTS trg_students_validate_upd;
DROP TRIGGER IF EXISTS trg_subjects_validate_upd;
DROP TRIGGER IF EXISTS trg_admin_protect_del;
DROP TRIGGER IF EXISTS trg_admin_protect_upd;
DROP TRIGGER IF EXISTS trg_reexam_validate_ins;
DROP TRIGGER IF EXISTS trg_reexam_audit_ins;
DROP TRIGGER IF EXISTS trg_reexam_audit_upd;
DROP TRIGGER IF EXISTS trg_corr_validate_ins;
DROP TRIGGER IF EXISTS trg_corr_validate_upd;
DROP TRIGGER IF EXISTS trg_corr_audit_ins;
DROP TRIGGER IF EXISTS trg_corr_audit_upd;
DROP TRIGGER IF EXISTS trg_audit_no_update;
DROP TRIGGER IF EXISTS trg_audit_no_delete;

-- Session variables used by the triggers (set them with CALL sp_set_actor(admin_id)):
--   @app_admin_id / @app_admin_username / @app_admin_role : who is acting
--   @publish_mode     = 1 only inside sp_publish_results       (Drafts can't jump to Published)
--   @correction_mode  = 1 only inside sp_apply_correction      (published rows are otherwise locked)
--   @audit_reason     : reason text copied into the audit rows of the current statement
--   @bypass_workflow  = 1 ONLY for seed / data-import scripts   (never set it from the application)

DELIMITER $$

-- Audit helper: writes one audit row (who comes from the session variables)
DROP PROCEDURE IF EXISTS sp_audit_log$$
CREATE PROCEDURE sp_audit_log(IN p_action VARCHAR(255), IN p_entity VARCHAR(30), IN p_key VARCHAR(100),
                              IN p_field VARCHAR(50), IN p_old VARCHAR(255), IN p_new VARCHAR(255),
                              IN p_reason VARCHAR(500))
BEGIN
    INSERT INTO Audit_Logs (admin_id, admin_username, admin_role, action, entity_type, entity_key,
                            field_name, old_value, new_value, reason)
    VALUES (@app_admin_id, IFNULL(@app_admin_username, 'SYSTEM'), IFNULL(@app_admin_role, 'System'),
            p_action, p_entity, p_key, p_field,
            IF(p_field IS NULL, NULL, IFNULL(p_old, '—')),
            IF(p_field IS NULL, NULL, IFNULL(p_new, '—')),
            p_reason);
END$$

-- Audit helper for one Results row (builds the key  ROLL/SUBJECTCODE/A<attempt>)
DROP PROCEDURE IF EXISTS sp_audit_result$$
CREATE PROCEDURE sp_audit_result(IN p_action VARCHAR(255), IN p_result_id INT, IN p_field VARCHAR(50),
                                 IN p_old VARCHAR(255), IN p_new VARCHAR(255), IN p_reason VARCHAR(500))
BEGIN
    DECLARE v_key VARCHAR(100);
    SELECT CONCAT(r.roll_no, '/', s.subject_code, '/A', r.attempt_no) INTO v_key
      FROM Results r JOIN Subjects s ON s.subject_id = r.subject_id
     WHERE r.result_id = p_result_id;
    CALL sp_audit_log(p_action, 'Result', v_key, p_field, p_old, p_new, p_reason);
END$$

-- Results (insert): marks within the maximums, subject in the student's department,
-- new rows start as Draft, re-exam attempts need a live registration.
CREATE TRIGGER trg_results_validate_ins BEFORE INSERT ON Results
FOR EACH ROW
BEGIN
    DECLARE v_max_int SMALLINT UNSIGNED;
    DECLARE v_max_ext SMALLINT UNSIGNED;
    DECLARE v_sub_dept VARCHAR(20);
    DECLARE v_stu_dept VARCHAR(20);

    SELECT max_internal, max_external, dept_id INTO v_max_int, v_max_ext, v_sub_dept
      FROM Subjects WHERE subject_id = NEW.subject_id;
    SELECT dept_id INTO v_stu_dept FROM Students WHERE roll_no = NEW.roll_no;

    IF NEW.internal_marks > v_max_int THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Internal marks exceed the subject maximum';
    END IF;
    IF NEW.external_marks > v_max_ext THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'External marks exceed the subject maximum';
    END IF;
    IF v_sub_dept <> v_stu_dept THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Subject does not belong to the student''s department';
    END IF;

    IF IFNULL(@bypass_workflow, 0) = 0 THEN
        IF NEW.status <> 'Draft' THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'New results must be entered as Draft';
        END IF;
        IF NEW.attempt_no > 1 THEN
            IF NOT EXISTS (SELECT 1 FROM Re_Exam_Registrations
                            WHERE roll_no = NEW.roll_no AND subject_id = NEW.subject_id
                              AND attempt_no = NEW.attempt_no AND status = 'Registered') THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Student is not registered for this re-exam attempt';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM Results
                            WHERE roll_no = NEW.roll_no AND subject_id = NEW.subject_id
                              AND attempt_no = NEW.attempt_no - 1 AND status = 'Published') THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The previous attempt must be published first';
            END IF;
        END IF;
        SET NEW.entered_by = @app_admin_id;
        SET NEW.entered_at = NOW();
    END IF;
END$$

-- Results (update): same validation, plus the whole Draft -> Verified -> Published workflow.
CREATE TRIGGER trg_results_validate_upd BEFORE UPDATE ON Results
FOR EACH ROW
BEGIN
    DECLARE v_max_int SMALLINT UNSIGNED;
    DECLARE v_max_ext SMALLINT UNSIGNED;
    DECLARE v_sub_dept VARCHAR(20);
    DECLARE v_stu_dept VARCHAR(20);
    DECLARE v_changed TINYINT;

    SELECT max_internal, max_external, dept_id INTO v_max_int, v_max_ext, v_sub_dept
      FROM Subjects WHERE subject_id = NEW.subject_id;
    SELECT dept_id INTO v_stu_dept FROM Students WHERE roll_no = NEW.roll_no;

    IF NEW.internal_marks > v_max_int THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Internal marks exceed the subject maximum';
    END IF;
    IF NEW.external_marks > v_max_ext THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'External marks exceed the subject maximum';
    END IF;
    IF v_sub_dept <> v_stu_dept THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Subject does not belong to the student''s department';
    END IF;

    SET v_changed = NOT (OLD.internal_marks <=> NEW.internal_marks
                     AND OLD.external_marks <=> NEW.external_marks
                     AND OLD.result_code    <=> NEW.result_code);

    IF IFNULL(@bypass_workflow, 0) = 0 THEN
        IF OLD.status = 'Published' THEN
            -- LOCK: published rows change only inside an approved correction
            IF IFNULL(@correction_mode, 0) <> 1 OR NEW.status <> 'Published' THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT =
                    'Published results are locked. Use sp_request_correction (a documented reason is required)';
            END IF;
            IF v_changed THEN
                SET NEW.correction_count = OLD.correction_count + 1;
            END IF;

        ELSEIF NEW.status = 'Published' THEN
            IF OLD.status <> 'Verified' THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Only a Verified result can be published';
            END IF;
            IF IFNULL(@publish_mode, 0) <> 1 THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Results can only be published through sp_publish_results (Super Admin)';
            END IF;
            IF v_changed THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Marks cannot change while publishing';
            END IF;
            SET NEW.published_by = @app_admin_id;
            SET NEW.published_at = NOW();

        ELSEIF NEW.status = 'Verified' THEN
            IF OLD.status = 'Draft' THEN
                IF v_changed THEN
                    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Marks cannot change while verifying';
                END IF;
                IF @app_admin_id IS NULL THEN
                    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Verifier is unknown. Call sp_set_actor first';
                END IF;
                IF OLD.entered_by = @app_admin_id THEN
                    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A mark cannot be verified by the admin who entered it';
                END IF;
                SET NEW.verified_by = @app_admin_id;
                SET NEW.verified_at = NOW();
            ELSEIF v_changed THEN
                -- editing a Verified row throws it back to Draft: it needs a fresh verification
                SET NEW.status = 'Draft';
                SET NEW.verified_by = NULL;
                SET NEW.verified_at = NULL;
                SET NEW.entered_by = @app_admin_id;
                SET NEW.entered_at = NOW();
            END IF;

        ELSE   -- NEW.status = 'Draft'
            IF OLD.status = 'Verified' THEN
                SET NEW.verified_by = NULL;
                SET NEW.verified_at = NULL;
            END IF;
            IF v_changed THEN
                SET NEW.entered_by = COALESCE(@app_admin_id, OLD.entered_by);
                SET NEW.entered_at = NOW();
            END IF;
        END IF;
    END IF;
END$$

-- Published results can never be deleted (students / subjects with results are protected by FK RESTRICT too)
CREATE TRIGGER trg_results_no_delete_published BEFORE DELETE ON Results
FOR EACH ROW
BEGIN
    IF OLD.status = 'Published' AND IFNULL(@bypass_workflow, 0) = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Published results cannot be deleted';
    END IF;
END$$

-- Audit trail of every mark / status change: who (session), which mark, old value, new value, when
CREATE TRIGGER trg_results_audit_ins AFTER INSERT ON Results
FOR EACH ROW
BEGIN
    DECLARE v_action VARCHAR(60);
    SET v_action = IF(NEW.status = 'Draft', 'Mark Entered (Draft)', 'Mark Imported');
    IF NEW.result_code IS NULL THEN
        CALL sp_audit_result(v_action, NEW.result_id, 'internal', NULL, NEW.internal_marks, NULL);
        CALL sp_audit_result(v_action, NEW.result_id, 'external', NULL, NEW.external_marks, NULL);
    ELSE
        CALL sp_audit_result(v_action, NEW.result_id, 'code', NULL, NEW.result_code, NULL);
    END IF;
    CALL sp_audit_result(v_action, NEW.result_id, 'status', NULL, NEW.status, NULL);
END$$

CREATE TRIGGER trg_results_audit_upd AFTER UPDATE ON Results
FOR EACH ROW
BEGIN
    DECLARE v_action VARCHAR(60);
    SET v_action = IF(OLD.status = 'Published', 'Published Mark Corrected', 'Mark Changed');

    IF NOT (OLD.internal_marks <=> NEW.internal_marks) THEN
        CALL sp_audit_result(v_action, NEW.result_id, 'internal', OLD.internal_marks, NEW.internal_marks, @audit_reason);
    END IF;
    IF NOT (OLD.external_marks <=> NEW.external_marks) THEN
        CALL sp_audit_result(v_action, NEW.result_id, 'external', OLD.external_marks, NEW.external_marks, @audit_reason);
    END IF;
    IF NOT (OLD.result_code <=> NEW.result_code) THEN
        CALL sp_audit_result(v_action, NEW.result_id, 'code', OLD.result_code, NEW.result_code, @audit_reason);
    END IF;
    IF OLD.status <> NEW.status THEN
        CALL sp_audit_result(
            CASE WHEN NEW.status = 'Verified'  THEN 'Result Verified'
                 WHEN NEW.status = 'Published' THEN 'Result Published'
                 WHEN OLD.status = 'Verified'  THEN 'Result Returned to Draft'
                 ELSE 'Status Changed' END,
            NEW.result_id, 'status', OLD.status, NEW.status, @audit_reason);
    END IF;
END$$

CREATE TRIGGER trg_results_audit_del AFTER DELETE ON Results
FOR EACH ROW
BEGIN
    CALL sp_audit_log(CONCAT('Result Deleted (', OLD.status, ')'), 'Result',
        CONCAT(OLD.roll_no, '/', (SELECT subject_code FROM Subjects WHERE subject_id = OLD.subject_id), '/A', OLD.attempt_no),
        'marks', CONCAT(IFNULL(OLD.internal_marks, '—'), '+', IFNULL(OLD.external_marks, '—'), IFNULL(CONCAT(' ', OLD.result_code), '')),
        'deleted', @audit_reason);
END$$

-- Re-exam registration: the subject must have a published, failed (or absent) latest attempt,
-- nothing may be in progress, and the attempt number is the next one in line.
CREATE TRIGGER trg_reexam_validate_ins BEFORE INSERT ON Re_Exam_Registrations
FOR EACH ROW
BEGIN
    DECLARE v_stu_dept VARCHAR(20);
    DECLARE v_sub_dept VARCHAR(20);
    SELECT dept_id INTO v_stu_dept FROM Students WHERE roll_no = NEW.roll_no;
    SELECT dept_id INTO v_sub_dept FROM Subjects WHERE subject_id = NEW.subject_id;
    IF v_stu_dept <> v_sub_dept THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Subject does not belong to the student''s department';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM Results WHERE roll_no = NEW.roll_no AND subject_id = NEW.subject_id
                    AND attempt_no = NEW.attempt_no - 1 AND status = 'Published') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The previous attempt must exist and be published before a re-exam';
    END IF;
    IF EXISTS (SELECT 1 FROM Results WHERE roll_no = NEW.roll_no AND subject_id = NEW.subject_id
                AND attempt_no >= NEW.attempt_no) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Marks already exist for this attempt';
    END IF;
    IF EXISTS (SELECT 1 FROM Results WHERE roll_no = NEW.roll_no AND subject_id = NEW.subject_id
                AND status = 'Published' AND result_code IS NULL AND total_marks >= 33) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The subject is already cleared, no re-exam needed';
    END IF;
    IF EXISTS (SELECT 1 FROM Results WHERE roll_no = NEW.roll_no AND subject_id = NEW.subject_id
                AND status = 'Published' AND result_code = 'WH' AND attempt_no = NEW.attempt_no - 1) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The latest result is withheld, so a re-exam cannot be registered';
    END IF;
END$$

CREATE TRIGGER trg_reexam_audit_ins AFTER INSERT ON Re_Exam_Registrations
FOR EACH ROW
BEGIN
    CALL sp_audit_log('Re-exam Registered', 'ReExam',
        CONCAT(NEW.roll_no, '/', (SELECT subject_code FROM Subjects WHERE subject_id = NEW.subject_id), '/A', NEW.attempt_no),
        NULL, NULL, NULL, NEW.remark);
END$$

CREATE TRIGGER trg_reexam_audit_upd AFTER UPDATE ON Re_Exam_Registrations
FOR EACH ROW
BEGIN
    IF OLD.status <> NEW.status THEN
        CALL sp_audit_log('Re-exam Registration Cancelled', 'ReExam',
            CONCAT(NEW.roll_no, '/', (SELECT subject_code FROM Subjects WHERE subject_id = NEW.subject_id), '/A', NEW.attempt_no),
            'status', OLD.status, NEW.status, NEW.cancel_reason);
    END IF;
END$$

-- Corrections: only for published results, one pending request per result, decisions are final.
CREATE TRIGGER trg_corr_validate_ins BEFORE INSERT ON Result_Corrections
FOR EACH ROW
BEGIN
    IF (SELECT status FROM Results WHERE result_id = NEW.result_id) <> 'Published' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Only published results need a correction';
    END IF;
    IF NEW.status = 'Pending' AND EXISTS (SELECT 1 FROM Result_Corrections
                                           WHERE result_id = NEW.result_id AND status = 'Pending') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A correction request is already pending for this result';
    END IF;
END$$

CREATE TRIGGER trg_corr_validate_upd BEFORE UPDATE ON Result_Corrections
FOR EACH ROW
BEGIN
    IF OLD.status <> 'Pending' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A decided correction cannot be changed';
    END IF;
END$$

CREATE TRIGGER trg_corr_audit_ins AFTER INSERT ON Result_Corrections
FOR EACH ROW
BEGIN
    CALL sp_audit_result('Correction Requested', NEW.result_id, 'marks',
        CONCAT(IFNULL(NEW.old_internal, '—'), '+', IFNULL(NEW.old_external, '—'), IFNULL(CONCAT(' ', NEW.old_code), '')),
        CONCAT(IFNULL(NEW.new_internal, '—'), '+', IFNULL(NEW.new_external, '—'), IFNULL(CONCAT(' ', NEW.new_code), '')),
        NEW.reason);
END$$

CREATE TRIGGER trg_corr_audit_upd AFTER UPDATE ON Result_Corrections
FOR EACH ROW
BEGIN
    IF OLD.status = 'Pending' AND NEW.status <> 'Pending' THEN
        CALL sp_audit_result(CONCAT('Correction ', NEW.status), NEW.result_id, 'status', OLD.status, NEW.status,
                             IFNULL(NEW.decision_note, NEW.reason));
    END IF;
END$$

-- Audit log is append-only. (FK actions such as ON DELETE SET NULL do not fire triggers,
-- so deleting an admin still works. Also REVOKE UPDATE/DELETE/TRUNCATE from the app user.)
CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON Audit_Logs
FOR EACH ROW
BEGIN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Audit_Logs is append-only';
END$$

CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON Audit_Logs
FOR EACH ROW
BEGIN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Audit_Logs is append-only';
END$$

-- Students: current semester cannot exceed the course duration.
CREATE TRIGGER trg_students_sem_ins BEFORE INSERT ON Students
FOR EACH ROW
BEGIN
    DECLARE v_duration TINYINT UNSIGNED;
    SELECT duration_semesters INTO v_duration FROM Courses WHERE course_id = NEW.course_id;
    IF NEW.current_semester > v_duration THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Current semester exceeds the course duration';
    END IF;
END$$

-- Students (update): same semester rule, and the department of a student who
-- already has results cannot be changed (results would no longer match).
-- Note: renaming a department CODE is still fine - FK cascades skip triggers.
CREATE TRIGGER trg_students_validate_upd BEFORE UPDATE ON Students
FOR EACH ROW
BEGIN
    DECLARE v_duration TINYINT UNSIGNED;
    SELECT duration_semesters INTO v_duration FROM Courses WHERE course_id = NEW.course_id;
    IF NEW.current_semester > v_duration THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Current semester exceeds the course duration';
    END IF;
    IF NEW.dept_id <> OLD.dept_id
       AND EXISTS (SELECT 1 FROM Results WHERE roll_no = OLD.roll_no) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Cannot change the department of a student who already has results';
    END IF;
END$$

-- Subjects (update): block edits that would invalidate results already saved.
CREATE TRIGGER trg_subjects_validate_upd BEFORE UPDATE ON Subjects
FOR EACH ROW
BEGIN
    IF NEW.dept_id <> OLD.dept_id
       AND EXISTS (SELECT 1 FROM Results WHERE subject_id = OLD.subject_id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Cannot move a subject to another department while results exist for it';
    END IF;
    IF EXISTS (SELECT 1 FROM Results
                WHERE subject_id = OLD.subject_id
                  AND (internal_marks > NEW.max_internal OR external_marks > NEW.max_external)) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'New maximum marks are lower than marks already recorded for this subject';
    END IF;
END$$

-- Admin: the last Super Admin can be neither deleted nor demoted.
CREATE TRIGGER trg_admin_protect_del BEFORE DELETE ON Admin
FOR EACH ROW
BEGIN
    IF OLD.role = 'Super Admin'
       AND (SELECT COUNT(*) FROM Admin WHERE role = 'Super Admin') <= 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The last Super Admin cannot be deleted';
    END IF;
END$$

CREATE TRIGGER trg_admin_protect_upd BEFORE UPDATE ON Admin
FOR EACH ROW
BEGIN
    IF OLD.role = 'Super Admin' AND NEW.role <> 'Super Admin'
       AND (SELECT COUNT(*) FROM Admin WHERE role = 'Super Admin') <= 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The last Super Admin cannot be demoted';
    END IF;
END$$

DELIMITER ;

-- =====================================================================
-- 3b. STORED PROCEDURES  (the application's only door to the result data)
--     Admin       : enter marks, verify (never their own), manage re-exams
--     Super Admin : publish, approve corrections, create / delete admins
-- =====================================================================
DROP PROCEDURE IF EXISTS sp_require_admin;
DROP PROCEDURE IF EXISTS sp_set_actor;
DROP PROCEDURE IF EXISTS sp_save_draft;
DROP PROCEDURE IF EXISTS sp_verify_result;
DROP PROCEDURE IF EXISTS sp_verify_all;
DROP PROCEDURE IF EXISTS sp_return_to_draft;
DROP PROCEDURE IF EXISTS sp_publish_results;
DROP PROCEDURE IF EXISTS sp_publish_result;
DROP PROCEDURE IF EXISTS sp_apply_correction;
DROP PROCEDURE IF EXISTS sp_request_correction;
DROP PROCEDURE IF EXISTS sp_decide_correction;
DROP PROCEDURE IF EXISTS sp_register_reexam;
DROP PROCEDURE IF EXISTS sp_cancel_reexam;
DROP PROCEDURE IF EXISTS sp_create_admin;
DROP PROCEDURE IF EXISTS sp_delete_admin;

DELIMITER $$

-- Looks the admin up, stores them as the session actor, and optionally demands Super Admin
CREATE PROCEDURE sp_require_admin(IN p_admin_id INT, IN p_super_only TINYINT)
BEGIN
    DECLARE v_role VARCHAR(20);
    DECLARE v_user VARCHAR(50);
    SELECT role, admin_username INTO v_role, v_user FROM Admin WHERE admin_id = p_admin_id;
    IF v_user IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Unknown admin account';
    END IF;
    IF p_super_only = 1 AND v_role <> 'Super Admin' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Only a Super Admin can do this';
    END IF;
    SET @app_admin_id = p_admin_id, @app_admin_username = v_user, @app_admin_role = v_role;
END$$

-- For code that runs plain statements instead of the procedures below
CREATE PROCEDURE sp_set_actor(IN p_admin_id INT)
BEGIN
    CALL sp_require_admin(p_admin_id, 0);
END$$

-- Enter or edit marks as a DRAFT (Admin or Super Admin). p_code = 'AB' / 'WH' / 'UFM' or NULL.
-- Editing a Verified row sends it back to Draft (trigger). Published rows are refused (trigger).
CREATE PROCEDURE sp_save_draft(IN p_admin_id INT, IN p_roll VARCHAR(20), IN p_subject_code VARCHAR(50),
                               IN p_attempt TINYINT UNSIGNED, IN p_internal SMALLINT UNSIGNED,
                               IN p_external SMALLINT UNSIGNED, IN p_code VARCHAR(3))
BEGIN
    DECLARE v_subject_id INT;
    DECLARE v_result_id INT;
    DECLARE v_attempt TINYINT UNSIGNED;
    CALL sp_require_admin(p_admin_id, 0);
    SET v_attempt = IFNULL(p_attempt, 1);
    SELECT subject_id INTO v_subject_id FROM Subjects WHERE subject_code = p_subject_code;
    IF v_subject_id IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Unknown subject code';
    END IF;
    IF p_code = '' THEN SET p_code = NULL; END IF;
    IF p_code IS NOT NULL THEN
        SET p_internal = NULL, p_external = NULL;       -- a code replaces the marks
    END IF;

    SELECT result_id INTO v_result_id FROM Results
     WHERE roll_no = p_roll AND subject_id = v_subject_id AND attempt_no = v_attempt;
    IF v_result_id IS NULL THEN
        INSERT INTO Results (roll_no, subject_id, attempt_no, internal_marks, external_marks, result_code, status)
        VALUES (p_roll, v_subject_id, v_attempt, p_internal, p_external, p_code, 'Draft');
    ELSE
        UPDATE Results SET internal_marks = p_internal, external_marks = p_external, result_code = p_code
         WHERE result_id = v_result_id;
    END IF;
END$$

-- Verify one Draft (the verifier must not be the person who entered it: trigger)
CREATE PROCEDURE sp_verify_result(IN p_admin_id INT, IN p_result_id INT)
BEGIN
    CALL sp_require_admin(p_admin_id, 0);
    UPDATE Results SET status = 'Verified' WHERE result_id = p_result_id AND status = 'Draft';
    IF ROW_COUNT() = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Result not found or not in Draft';
    END IF;
END$$

-- Verify every Draft in a department / semester that the caller did NOT enter. NULL = all.
CREATE PROCEDURE sp_verify_all(IN p_admin_id INT, IN p_dept_id VARCHAR(20), IN p_semester_number TINYINT UNSIGNED)
BEGIN
    CALL sp_require_admin(p_admin_id, 0);
    UPDATE Results r
      JOIN Students st ON st.roll_no = r.roll_no
      JOIN Subjects sb ON sb.subject_id = r.subject_id
      JOIN Semesters sm ON sm.semester_id = sb.semester_id
       SET r.status = 'Verified'
     WHERE r.status = 'Draft'
       AND (r.entered_by IS NULL OR r.entered_by <> p_admin_id)
       AND (p_dept_id IS NULL OR st.dept_id = p_dept_id)
       AND (p_semester_number IS NULL OR sm.semester_number = p_semester_number);
    SELECT ROW_COUNT() AS verified_rows;
END$$

CREATE PROCEDURE sp_return_to_draft(IN p_admin_id INT, IN p_result_id INT, IN p_reason VARCHAR(500))
BEGIN
    DECLARE v_rows INT DEFAULT 0;
    CALL sp_require_admin(p_admin_id, 0);
    IF CHAR_LENGTH(TRIM(IFNULL(p_reason, ''))) < 5 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A reason is required to send a result back';
    END IF;
    SET @audit_reason = p_reason;
    UPDATE Results SET status = 'Draft' WHERE result_id = p_result_id AND status = 'Verified';
    SET v_rows = ROW_COUNT();
    SET @audit_reason = NULL;
    IF v_rows = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Result not found or not Verified';
    END IF;
END$$

-- PUBLISH (Super Admin only): Verified -> Published for a department / semester (NULL = all).
-- Students see the rows from now on, and the rows are locked.
CREATE PROCEDURE sp_publish_results(IN p_admin_id INT, IN p_dept_id VARCHAR(20), IN p_semester_number TINYINT UNSIGNED)
BEGIN
    DECLARE v_count INT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        SET @publish_mode = 0;
        RESIGNAL;
    END;
    CALL sp_require_admin(p_admin_id, 1);
    SET @publish_mode = 1;
    UPDATE Results r
      JOIN Students st ON st.roll_no = r.roll_no
      JOIN Subjects sb ON sb.subject_id = r.subject_id
      JOIN Semesters sm ON sm.semester_id = sb.semester_id
       SET r.status = 'Published'
     WHERE r.status = 'Verified'
       AND r.verified_by IS NOT NULL AND (r.entered_by IS NULL OR r.verified_by <> r.entered_by)
       AND (p_dept_id IS NULL OR st.dept_id = p_dept_id)
       AND (p_semester_number IS NULL OR sm.semester_number = p_semester_number);
    SET v_count = ROW_COUNT();
    SET @publish_mode = 0;
    CALL sp_audit_log(CONCAT('Publish batch: ', v_count, ' result(s)'), 'Result',
                      CONCAT(IFNULL(p_dept_id, 'ALL'), '/Sem', IFNULL(p_semester_number, 'ALL')), NULL, NULL, NULL, NULL);
    SELECT v_count AS published_rows;
END$$

-- PUBLISH ONE ROW (Super Admin only): used by the web app when specific rows are selected
CREATE PROCEDURE sp_publish_result(IN p_admin_id INT, IN p_result_id INT)
BEGIN
    DECLARE v_rows INT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        SET @publish_mode = 0;
        RESIGNAL;
    END;
    CALL sp_require_admin(p_admin_id, 1);
    SET @publish_mode = 1;
    UPDATE Results SET status = 'Published'
     WHERE result_id = p_result_id AND status = 'Verified'
       AND verified_by IS NOT NULL AND (entered_by IS NULL OR verified_by <> entered_by);
    SET v_rows = ROW_COUNT();
    SET @publish_mode = 0;
    IF v_rows = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Result not found or not Verified';
    END IF;
END$$

-- Internal: applies a Pending correction to the published row. Callers check the role.
CREATE PROCEDURE sp_apply_correction(IN p_correction_id INT, IN p_note VARCHAR(500))
BEGIN
    DECLARE v_result_id INT;
    DECLARE v_int SMALLINT UNSIGNED;
    DECLARE v_ext SMALLINT UNSIGNED;
    DECLARE v_code VARCHAR(3);
    DECLARE v_reason VARCHAR(500);
    DECLARE v_requester VARCHAR(50);
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        SET @correction_mode = 0;
        SET @audit_reason = NULL;
        RESIGNAL;
    END;

    SELECT result_id, new_internal, new_external, new_code, reason, requested_by_name
      INTO v_result_id, v_int, v_ext, v_code, v_reason, v_requester
      FROM Result_Corrections WHERE correction_id = p_correction_id AND status = 'Pending';
    IF v_result_id IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Correction not found or already decided';
    END IF;

    SET @correction_mode = 1;
    SET @audit_reason = CONCAT(v_reason, ' (requested by ', v_requester, ')');
    UPDATE Results SET internal_marks = v_int, external_marks = v_ext, result_code = v_code
     WHERE result_id = v_result_id;
    SET @correction_mode = 0;
    SET @audit_reason = NULL;

    UPDATE Result_Corrections
       SET status = 'Approved', decided_by = @app_admin_id, decided_by_name = @app_admin_username,
           decided_at = NOW(), decision_note = p_note
     WHERE correction_id = p_correction_id;
END$$

-- Ask for a change to a PUBLISHED mark. Needs a documented reason (>= 10 characters).
-- Admin: creates a Pending request.  Super Admin: the change is applied immediately and recorded.
CREATE PROCEDURE sp_request_correction(IN p_admin_id INT, IN p_result_id INT, IN p_internal SMALLINT UNSIGNED,
                                       IN p_external SMALLINT UNSIGNED, IN p_code VARCHAR(3), IN p_reason VARCHAR(500))
BEGIN
    DECLARE v_status VARCHAR(20);
    DECLARE v_oi SMALLINT UNSIGNED;
    DECLARE v_oe SMALLINT UNSIGNED;
    DECLARE v_oc VARCHAR(3);
    DECLARE v_corr_id INT;
    CALL sp_require_admin(p_admin_id, 0);
    IF CHAR_LENGTH(TRIM(IFNULL(p_reason, ''))) < 10 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A documented reason of at least 10 characters is required';
    END IF;
    SELECT status, internal_marks, external_marks, result_code INTO v_status, v_oi, v_oe, v_oc
      FROM Results WHERE result_id = p_result_id;
    IF v_status IS NULL OR v_status <> 'Published' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Only published results need a correction';
    END IF;
    IF p_code = '' THEN SET p_code = NULL; END IF;
    IF p_code IS NOT NULL THEN SET p_internal = NULL, p_external = NULL; END IF;
    IF v_oi <=> p_internal AND v_oe <=> p_external AND v_oc <=> p_code THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The new marks are the same as the published marks';
    END IF;

    INSERT INTO Result_Corrections (result_id, old_internal, old_external, old_code,
                                    new_internal, new_external, new_code, reason, requested_by, requested_by_name)
    VALUES (p_result_id, v_oi, v_oe, v_oc, p_internal, p_external, p_code, TRIM(p_reason), p_admin_id, @app_admin_username);
    SET v_corr_id = LAST_INSERT_ID();

    IF @app_admin_role = 'Super Admin' THEN
        CALL sp_apply_correction(v_corr_id, 'Applied directly by Super Admin');
    END IF;
    SELECT v_corr_id AS correction_id;
END$$

-- Super Admin approves (p_approve = 1) or rejects (0) a pending correction
CREATE PROCEDURE sp_decide_correction(IN p_admin_id INT, IN p_correction_id INT, IN p_approve TINYINT, IN p_note VARCHAR(500))
BEGIN
    CALL sp_require_admin(p_admin_id, 1);
    IF NOT EXISTS (SELECT 1 FROM Result_Corrections WHERE correction_id = p_correction_id AND status = 'Pending') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Correction not found or already decided';
    END IF;
    IF p_approve = 1 THEN
        IF EXISTS (SELECT 1 FROM Result_Corrections c JOIN Results r ON r.result_id = c.result_id
                    WHERE c.correction_id = p_correction_id
                      AND NOT (r.internal_marks <=> c.old_internal AND r.external_marks <=> c.old_external
                               AND r.result_code <=> c.old_code)) THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The published marks changed after this request. Reject it and ask for a new one';
        END IF;
        CALL sp_apply_correction(p_correction_id, p_note);
    ELSE
        IF CHAR_LENGTH(TRIM(IFNULL(p_note, ''))) < 5 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A note is required when rejecting a correction';
        END IF;
        UPDATE Result_Corrections
           SET status = 'Rejected', decided_by = p_admin_id, decided_by_name = @app_admin_username,
               decided_at = NOW(), decision_note = p_note
         WHERE correction_id = p_correction_id;
    END IF;
END$$

-- Register a failed / absent subject for the next attempt (Admin or Super Admin).
-- The original attempt stays untouched; marks for the new attempt are entered with sp_save_draft.
CREATE PROCEDURE sp_register_reexam(IN p_admin_id INT, IN p_roll VARCHAR(20), IN p_subject_code VARCHAR(50), IN p_remark VARCHAR(255))
BEGIN
    DECLARE v_subject_id INT;
    DECLARE v_max TINYINT UNSIGNED;
    CALL sp_require_admin(p_admin_id, 0);
    SELECT subject_id INTO v_subject_id FROM Subjects WHERE subject_code = p_subject_code;
    IF v_subject_id IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Unknown subject code';
    END IF;
    SELECT MAX(attempt_no) INTO v_max FROM Results WHERE roll_no = p_roll AND subject_id = v_subject_id;
    IF v_max IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'No result exists for this student and subject';
    END IF;
    INSERT INTO Re_Exam_Registrations (roll_no, subject_id, attempt_no, remark, registered_by)
    VALUES (p_roll, v_subject_id, v_max + 1, p_remark, p_admin_id);
    SELECT LAST_INSERT_ID() AS registration_id, v_max + 1 AS attempt_no;
END$$

CREATE PROCEDURE sp_cancel_reexam(IN p_admin_id INT, IN p_registration_id INT, IN p_reason VARCHAR(255))
BEGIN
    CALL sp_require_admin(p_admin_id, 0);
    IF CHAR_LENGTH(TRIM(IFNULL(p_reason, ''))) < 5 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'A reason is required to cancel a registration';
    END IF;
    IF EXISTS (SELECT 1 FROM Re_Exam_Registrations x JOIN Results r
                 ON r.roll_no = x.roll_no AND r.subject_id = x.subject_id AND r.attempt_no = x.attempt_no
                WHERE x.registration_id = p_registration_id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Marks already exist for this attempt, so it cannot be cancelled';
    END IF;
    UPDATE Re_Exam_Registrations
       SET status = 'Cancelled', cancelled_by = p_admin_id, cancelled_at = NOW(), cancel_reason = p_reason
     WHERE registration_id = p_registration_id AND status = 'Registered';
    IF ROW_COUNT() = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Registration not found or already cancelled';
    END IF;
END$$

-- Super Admin only: create an Admin (role is always 'Admin'; p_password_hash = bcrypt/argon2 hash)
CREATE PROCEDURE sp_create_admin(IN p_admin_id INT, IN p_username VARCHAR(50), IN p_password_hash VARCHAR(255),
                                 IN p_full_name VARCHAR(100), IN p_email VARCHAR(150))
BEGIN
    CALL sp_require_admin(p_admin_id, 1);
    INSERT INTO Admin (admin_username, password, full_name, email, role)
    VALUES (p_username, p_password_hash, p_full_name, p_email, 'Admin');
    CALL sp_audit_log('Created new Admin Account', 'Admin', p_username, NULL, NULL, NULL, NULL);
END$$

-- Super Admin only: delete an Admin (never yourself; the last Super Admin is protected by trigger)
CREATE PROCEDURE sp_delete_admin(IN p_admin_id INT, IN p_username VARCHAR(50))
BEGIN
    CALL sp_require_admin(p_admin_id, 1);
    IF p_username = @app_admin_username THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'You cannot delete your own account';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM Admin WHERE admin_username = p_username) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Admin not found';
    END IF;
    DELETE FROM Admin WHERE admin_username = p_username;     -- trigger blocks the last Super Admin
    CALL sp_audit_log('Deleted Admin Account', 'Admin', p_username, NULL, NULL, NULL, NULL);
END$$

DELIMITER ;

-- =====================================================================
-- 4. VIEWS  (all derived data lives here, so it can never go stale)
--    Student-facing views read ONLY Published rows, using the effective attempt.
-- =====================================================================

-- 4.1 Base: every attempt, any status. Marks, codes, maximums and percentage.
--     obtained_marks: AB / UFM count as 0, WH has no marks (NULL, excluded from totals).
CREATE OR REPLACE VIEW v_result_base AS
SELECT  r.result_id,
        r.roll_no,
        st.full_name,
        st.dept_id,
        sub.subject_id,
        sub.subject_code,
        sub.subject_name,
        sub.subject_type,
        sub.credits,
        sem.semester_id,
        sem.semester_number,
        r.attempt_no,
        r.status,
        r.internal_marks,
        r.external_marks,
        r.result_code,
        r.total_marks,
        CASE WHEN r.result_code IS NULL THEN r.total_marks
             WHEN r.result_code = 'WH'  THEN NULL
             ELSE 0 END                                              AS obtained_marks,
        (sub.max_internal + sub.max_external)                        AS max_marks,
        CASE WHEN r.result_code IS NULL
                  THEN ROUND(r.total_marks * 100 / (sub.max_internal + sub.max_external), 2)
             WHEN r.result_code = 'WH' THEN NULL
             ELSE 0 END                                              AS percentage,
        r.published_at,
        r.correction_count,
        r.updated_at
FROM Results  r
JOIN Students st  ON st.roll_no     = r.roll_no
JOIN Subjects sub ON sub.subject_id = r.subject_id
JOIN Semesters sem ON sem.semester_id = sub.semester_id;

-- 4.2 Effective attempt per student and subject, PUBLISHED rows only.
--     Rule: if the latest published attempt is WH it holds the subject; otherwise the best
--     attempt counts (codes rank below any marks; ties go to the later attempt).
--     The original attempt is never removed, see v_result_base for the full history.
CREATE OR REPLACE VIEW v_result_effective AS
SELECT x.*
FROM (
    SELECT b.*,
           ROW_NUMBER() OVER (
               PARTITION BY b.roll_no, b.subject_id
               ORDER BY (b.result_code <=> 'WH' AND b.attempt_no = b.latest_attempt) DESC,
                        COALESCE(b.total_marks, -1) DESC,
                        b.attempt_no DESC) AS rn
    FROM (
        SELECT v.*,
               MAX(v.attempt_no) OVER (PARTITION BY v.roll_no, v.subject_id) AS latest_attempt,
               COUNT(*)          OVER (PARTITION BY v.roll_no, v.subject_id) AS attempts_made
        FROM v_result_base v
        WHERE v.status = 'Published'
    ) b
) x
WHERE x.rn = 1;

-- 4.3 Detail: grade, grade point and outcome (PASS / FAIL / WITHHELD). total < 33, AB, UFM = FAIL (back).
CREATE OR REPLACE VIEW v_result_detail AS
SELECT  e.*,
        CASE WHEN e.result_code IS NOT NULL THEN e.result_code
             ELSE (SELECT g.grade FROM Grade_Scale g
                    WHERE g.min_percentage <= e.percentage
                    ORDER BY g.min_percentage DESC LIMIT 1) END      AS grade,
        CASE WHEN e.result_code = 'WH'  THEN NULL
             WHEN e.result_code IS NOT NULL THEN 0
             ELSE (SELECT g.grade_point FROM Grade_Scale g
                    WHERE g.min_percentage <= e.percentage
                    ORDER BY g.min_percentage DESC LIMIT 1) END      AS grade_point,
        CASE WHEN e.result_code = 'WH' THEN 'WITHHELD'
             WHEN e.result_code IN ('AB','UFM') OR e.total_marks < 33 THEN 'FAIL'
             ELSE 'PASS' END                                         AS outcome,
        CASE WHEN e.result_code = 'WH' THEN 0
             WHEN e.result_code IN ('AB','UFM') OR e.total_marks < 33 THEN 1
             ELSE 0 END                                              AS is_back,
        CASE WHEN e.result_code = 'WH' THEN 'WITHHELD'
             WHEN e.result_code IN ('AB','UFM') OR e.total_marks < 33 THEN 'BACK'
             ELSE 'PASS' END                                         AS subject_status
FROM v_result_effective e;

-- 4.4 SGPA per student per semester (withheld subjects hold the whole semester result)
CREATE OR REPLACE VIEW v_semester_sgpa AS
SELECT  roll_no,
        semester_number,
        COUNT(*)                                                      AS subjects_evaluated,
        SUM(obtained_marks)                                           AS total_obtained,
        SUM(IF(outcome = 'WITHHELD', 0, max_marks))                   AS total_max,
        SUM(IF(outcome = 'WITHHELD', 0, credits))                     AS total_credits,
        IF(SUM(outcome = 'WITHHELD') > 0, NULL,
           ROUND(SUM(grade_point * credits) / NULLIF(SUM(credits), 0), 2)) AS sgpa,
        CASE WHEN SUM(outcome = 'WITHHELD') > 0 THEN 'WITHHELD'
             WHEN SUM(is_back) = 0 THEN 'PASSED'
             ELSE 'FAILED / BACKLOG' END                              AS result_status,
        MAX(published_at)                                             AS declared_on
FROM v_result_detail
GROUP BY roll_no, semester_number;

-- 4.5 CGPA, best SGPA and semesters evaluated per student (withheld semesters are skipped)
CREATE OR REPLACE VIEW v_student_cgpa AS
SELECT  roll_no,
        ROUND(AVG(sgpa), 2)  AS cgpa,
        MAX(sgpa)            AS highest_sgpa,
        COUNT(sgpa)          AS semesters_evaluated
FROM v_semester_sgpa
GROUP BY roll_no;

-- 4.6 Subject-wise pass/fail (admin dashboard; zero-result subjects included)
CREATE OR REPLACE VIEW v_subject_pass_fail AS
SELECT  sub.dept_id,
        sub.subject_code,
        sub.subject_name,
        sem.semester_number,
        COALESCE(SUM(d.outcome IN ('PASS','FAIL')), 0)              AS evaluated,
        COALESCE(SUM(d.outcome = 'PASS'), 0)                        AS passed,
        COALESCE(SUM(d.outcome = 'FAIL'), 0)                        AS failed,
        COALESCE(SUM(d.result_code = 'AB'), 0)                      AS absent,
        COALESCE(SUM(d.result_code = 'WH'), 0)                      AS withheld,
        COALESCE(SUM(d.result_code = 'UFM'), 0)                     AS unfair_means,
        IF(COALESCE(SUM(d.outcome IN ('PASS','FAIL')), 0) = 0, 0.0,
           ROUND(SUM(d.outcome = 'PASS') * 100 / SUM(d.outcome IN ('PASS','FAIL')), 1)) AS pass_percentage
FROM Subjects sub
JOIN Semesters sem   ON sem.semester_id = sub.semester_id
LEFT JOIN v_result_detail d ON d.subject_id = sub.subject_id
GROUP BY sub.subject_id, sub.dept_id, sub.subject_code, sub.subject_name, sem.semester_number;

-- 4.7 Admin work queue: every attempt with who entered / verified / published it
CREATE OR REPLACE VIEW v_result_queue AS
SELECT  b.*,
        r.entered_at,  ae.admin_username AS entered_by_user,
        r.verified_at, av.admin_username AS verified_by_user,
        ap.admin_username AS published_by_user
FROM v_result_base b
JOIN Results r      ON r.result_id = b.result_id
LEFT JOIN Admin ae  ON ae.admin_id = r.entered_by
LEFT JOIN Admin av  ON av.admin_id = r.verified_by
LEFT JOIN Admin ap  ON ap.admin_id = r.published_by;

-- 4.8 Open backlogs: the effective published attempt is a fail / absent / unfair means
CREATE OR REPLACE VIEW v_backlogs AS
SELECT  d.roll_no,
        d.full_name,
        d.dept_id,
        d.semester_number,
        d.subject_code,
        d.subject_name,
        d.attempt_no       AS counted_attempt,
        d.result_code,
        d.total_marks,
        d.attempts_made,
        (SELECT MAX(r.attempt_no) + 1 FROM Results r
          WHERE r.roll_no = d.roll_no AND r.subject_id = d.subject_id)  AS next_attempt,
        CASE WHEN EXISTS (SELECT 1 FROM Results r WHERE r.roll_no = d.roll_no
                           AND r.subject_id = d.subject_id AND r.status <> 'Published')
                  THEN 'ATTEMPT IN PROGRESS'
             WHEN EXISTS (SELECT 1 FROM Re_Exam_Registrations x WHERE x.roll_no = d.roll_no
                           AND x.subject_id = d.subject_id AND x.status = 'Registered'
                           AND x.attempt_no = d.latest_attempt + 1)
                  THEN 'REGISTERED'
             ELSE 'NOT REGISTERED' END                                   AS reexam_state
FROM v_result_detail d
WHERE d.is_back = 1;

-- 4.9 Re-exam registrations with a live state
CREATE OR REPLACE VIEW v_reexam_status AS
SELECT  x.registration_id,
        x.roll_no,
        st.full_name,
        st.dept_id,
        sub.subject_code,
        sub.subject_name,
        x.attempt_no,
        a.admin_username AS registered_by_user,
        x.registered_at,
        x.remark,
        CASE WHEN x.status = 'Cancelled' THEN 'Cancelled'
             WHEN r.result_id IS NULL    THEN 'Registered'
             WHEN r.status = 'Published' THEN 'Completed'
             ELSE 'Marks Entered' END AS state
FROM Re_Exam_Registrations x
JOIN Students st  ON st.roll_no = x.roll_no
JOIN Subjects sub ON sub.subject_id = x.subject_id
LEFT JOIN Admin a ON a.admin_id = x.registered_by
LEFT JOIN Results r ON r.roll_no = x.roll_no AND r.subject_id = x.subject_id AND r.attempt_no = x.attempt_no;

-- 4.9b Credits earned per academic year (semesters 1-2 = year 1, 3-4 = year 2, ...), effective attempts only.
--      A failed / absent / unfair-means subject earns 0 credits. Withheld subjects are left out and block the check.
CREATE OR REPLACE VIEW v_year_credits AS
SELECT  d.roll_no,
        CEIL(d.semester_number / 2)                                  AS academic_year,
        COUNT(DISTINCT d.semester_number)                            AS semesters_declared,
        SUM(d.outcome = 'WITHHELD')                                  AS withheld_subjects,
        SUM(IF(d.outcome = 'WITHHELD', 0, d.credits))                AS total_credits,
        SUM(IF(d.outcome = 'PASS', d.credits, 0))                    AS credits_earned,
        SUM(d.is_back)                                               AS failed_subjects,
        GROUP_CONCAT(IF(d.is_back = 1, d.subject_code, NULL) ORDER BY d.subject_code SEPARATOR ', ') AS failed_subject_codes
FROM v_result_detail d
GROUP BY d.roll_no, CEIL(d.semester_number / 2);

-- 4.9c YEAR BACK: 4-year course, both semesters of the year declared, nothing withheld,
--      and fewer than min_credits_per_year (24) credits earned.
CREATE OR REPLACE VIEW v_year_back AS
SELECT  y.roll_no,
        st.full_name,
        st.dept_id,
        c.course_name,
        y.academic_year,
        CONCAT('Sem ', y.academic_year * 2 - 1, ' & ', y.academic_year * 2) AS semesters,
        y.total_credits,
        y.credits_earned,
        y.total_credits - y.credits_earned      AS lost_credits,
        r.rule_value - y.credits_earned         AS credit_shortfall,
        y.failed_subjects,
        y.failed_subject_codes,
        st.current_semester,
        st.status
FROM v_year_credits y
JOIN Students st ON st.roll_no   = y.roll_no
JOIN Courses  c  ON c.course_id  = st.course_id
JOIN Academic_Rules r  ON r.rule_key  = 'min_credits_per_year'
JOIN Academic_Rules rs ON rs.rule_key = 'year_back_course_semesters'
WHERE c.duration_semesters = rs.rule_value
  AND y.semesters_declared = 2
  AND y.withheld_subjects  = 0
  AND y.credits_earned     < r.rule_value;

-- 4.10 Top dashboard counters
CREATE OR REPLACE VIEW v_dashboard_stats AS
SELECT  (SELECT COUNT(*) FROM Students)   AS total_students,
        (SELECT COUNT(*) FROM Department) AS total_departments,
        (SELECT COUNT(*) FROM Subjects)   AS total_subjects,
        (SELECT COUNT(*) FROM v_semester_sgpa) AS declared_results,
        (SELECT COUNT(*) FROM Results WHERE status = 'Draft')    AS drafts_to_verify,
        (SELECT COUNT(*) FROM Results WHERE status = 'Verified') AS awaiting_publish,
        (SELECT COUNT(*) FROM Result_Corrections WHERE status = 'Pending') AS pending_corrections,
        (SELECT COUNT(*) FROM v_backlogs) AS open_backlogs,
        (SELECT COUNT(DISTINCT roll_no) FROM v_year_back) AS year_back_students;

-- 4.11 Audit log with the admin's full name (falls back to the stored username
--      once the admin account has been deleted)
CREATE OR REPLACE VIEW v_audit_log_detail AS
SELECT  l.log_id,
        l.created_at,
        l.admin_id,
        l.admin_username,
        l.admin_role,
        COALESCE(a.full_name, l.admin_username) AS display_name,
        l.action,
        l.entity_type,
        l.entity_key,
        l.field_name,
        l.old_value,
        l.new_value,
        l.reason
FROM Audit_Logs l
LEFT JOIN Admin a ON a.admin_id = l.admin_id;

-- 4.12 Consolidated transcript summary (all semesters together, effective attempts)
CREATE OR REPLACE VIEW v_student_consolidated AS
SELECT  st.roll_no,
        st.full_name,
        st.dept_id,
        c.course_name,
        st.admission_year,
        CONCAT(st.admission_year, '-', RIGHT(st.admission_year + 1, 2)) AS admission_session,
        st.current_semester,
        st.status,
        COUNT(DISTINCT d.semester_number)                         AS semesters_evaluated,
        COALESCE(SUM(IF(d.outcome = 'WITHHELD', 0, d.credits)), 0) AS total_credits,
        COALESCE(SUM(IF(d.outcome = 'PASS', d.credits, 0)), 0)    AS credits_earned,
        COALESCE(SUM(d.obtained_marks), 0)                        AS total_obtained,
        COALESCE(SUM(IF(d.outcome = 'WITHHELD', 0, d.max_marks)), 0) AS total_max,
        ROUND(SUM(d.obtained_marks) * 100 /
              NULLIF(SUM(IF(d.outcome = 'WITHHELD', 0, d.max_marks)), 0), 2) AS overall_percentage,
        cg.cgpa,
        COALESCE(SUM(d.is_back), 0)                               AS backlogs,
        CASE WHEN COUNT(d.result_id) = 0       THEN 'NO RESULTS'
             WHEN SUM(d.outcome = 'WITHHELD') > 0 THEN 'RESULT WITHHELD'
             WHEN SUM(d.is_back) = 0           THEN 'PASSED'
             ELSE 'BACKLOG' END                                   AS overall_result
FROM Students st
JOIN Courses c               ON c.course_id = st.course_id
LEFT JOIN v_result_detail d  ON d.roll_no   = st.roll_no
LEFT JOIN v_student_cgpa cg  ON cg.roll_no  = st.roll_no
GROUP BY st.roll_no, st.full_name, st.dept_id, c.course_name, st.admission_year,
         st.current_semester, st.status, cg.cgpa;

-- =====================================================================
-- 5. SEED DATA  (mirrors the frontend demo records)
-- =====================================================================

INSERT IGNORE INTO Semesters (semester_number) VALUES (1),(2),(3),(4),(5),(6),(7),(8);

INSERT IGNORE INTO Courses (course_name, duration_semesters) VALUES
    ('B.Tech', 8),
    ('Diploma', 6);

INSERT IGNORE INTO Academic_Rules (rule_key, rule_value, description) VALUES
    ('min_credits_per_year', 24, 'Minimum credits a student must earn in the 2 semesters of an academic year, else Year Back'),
    ('year_back_course_semesters', 8, 'Year Back applies to courses with this many semesters (4-year B.Tech)');

INSERT IGNORE INTO Grade_Scale (min_percentage, grade, grade_point) VALUES
    (90, 'A+', 10), (80, 'A', 9), (70, 'B+', 8), (60, 'B', 7),
    (50, 'C', 6),   (40, 'D', 5), (0,  'F', 0);

INSERT IGNORE INTO Department (dept_id, dept_name) VALUES
    ('CSE', 'Computer Science & Engineering'),
    ('ECE', 'Electronics & Communication Engineering'),
    ('ME',  'Mechanical Engineering'),
    ('CE',  'Civil Engineering'),
    ('EE',  'Electrical Engineering'),
    ('CHE', 'Chemical Engineering'),
    ('IPE', 'Industrial Production Engineering');

-- Demo admin. The hash below is bcrypt of the password "123".
-- CHANGE THIS PASSWORD before real use.
INSERT IGNORE INTO Admin (admin_username, password, full_name, email, role) VALUES
    ('admin', '$2b$10$MJzIg/pVsiYxfpMBj1VE4u6qn3KTjSmjWp5NikPasTtLGlkiVcNu2',
     'Super Admin', 'admin@iert.ac.in', 'Super Admin'),
    -- Demo second admin (same demo password "123") so the "verify someone else's marks" rule can be tried
    ('verifier', '$2b$10$MJzIg/pVsiYxfpMBj1VE4u6qn3KTjSmjWp5NikPasTtLGlkiVcNu2',
     'Exam Cell Admin', 'verifier@iert.ac.in', 'Admin');

INSERT IGNORE INTO Subjects (dept_id, semester_id, subject_code, subject_name, credits, max_internal, max_external)
SELECT d.dept_id, s.semester_id, x.code, x.name, x.credits, 30, 70
FROM (
    SELECT 'CSE' dept, 'CS101' code, 'Programming in C' name, 4 credits UNION ALL
    SELECT 'CSE','CS102','Engineering Mathematics I',4 UNION ALL
    SELECT 'CSE','CS103','Basic Electrical Engg',3 UNION ALL
    SELECT 'CSE','CS104','Engineering Physics',3 UNION ALL
    SELECT 'CSE','CS105','Professional Communication',2 UNION ALL
    SELECT 'CSE','CS106','Environment & Ecology',2 UNION ALL
    SELECT 'ECE','EC101','Basic Electronics',4 UNION ALL
    SELECT 'ECE','EC102','Engineering Mathematics I',4 UNION ALL
    SELECT 'ECE','EC103','Network Analysis',3 UNION ALL
    SELECT 'ECE','EC104','Engineering Chemistry',3 UNION ALL
    SELECT 'ECE','EC105','Electronic Workshop',2 UNION ALL
    SELECT 'ECE','EC106','Engineering Graphics',2
) x
JOIN Department d ON d.dept_id = x.dept
JOIN Semesters  s ON s.semester_number = 1;

INSERT IGNORE INTO Students (roll_no, dept_id, course_id, full_name, father_name, date_of_birth,
                             gender, admission_year, current_semester, status)
SELECT 'IERT2023001','CSE', c.course_id,'Rahul Sharma','Suresh Sharma','2002-05-15','Male',2023,2,'Active'
  FROM Courses c WHERE c.course_name = 'B.Tech'
UNION ALL
SELECT 'IERT2023002','ECE', c.course_id,'Priya Verma','Ramesh Verma','2001-11-20','Female',2023,2,'Active'
  FROM Courses c WHERE c.course_name = 'B.Tech';

-- Demo results already published (imported with the workflow bypass, then switched off again)
SET @bypass_workflow = 1;
INSERT IGNORE INTO Results (roll_no, subject_id, attempt_no, internal_marks, external_marks, status, published_at)
SELECT 'IERT2023001', sb.subject_id, 1, m.i, m.e, 'Published', NOW()
FROM (
    SELECT 'CS101' code, 25 i, 55 e UNION ALL
    SELECT 'CS102', 22, 48 UNION ALL
    SELECT 'CS103', 28, 60 UNION ALL
    SELECT 'CS104', 20, 45 UNION ALL
    SELECT 'CS105', 24, 50 UNION ALL
    SELECT 'CS106', 26, 52
) m
JOIN Subjects sb ON sb.subject_code = m.code;
SET @bypass_workflow = 0;

INSERT INTO Audit_Logs (admin_id, admin_username, admin_role, action, entity_type)
SELECT admin_id, admin_username, role, 'System Initialized', 'System'
FROM Admin
WHERE admin_username = 'admin'
  AND NOT EXISTS (SELECT 1 FROM Audit_Logs WHERE action = 'System Initialized');

-- =====================================================================
-- 6. QUERY TEMPLATES FOR THE BACKEND  (? = bound parameter)
--    :admin = admin_id of the logged-in admin (from your session)
-- =====================================================================
-- Student login:
--   SELECT * FROM Students WHERE roll_no = ? AND date_of_birth = ?;
-- Student marksheet (PUBLISHED, effective attempt only. Drafts / Verified never appear):
--   SELECT * FROM v_result_detail WHERE roll_no = ? AND semester_number = ?;
--   SELECT * FROM v_semester_sgpa WHERE roll_no = ? AND semester_number = ?;
-- Every published attempt of one subject (original + improved marks):
--   SELECT attempt_no, result_code, internal_marks, external_marks, total_marks, published_at
--     FROM v_result_base WHERE status = 'Published' AND roll_no = ? AND subject_code = ? ORDER BY attempt_no;
-- Student analytics / transcript:
--   SELECT * FROM v_student_cgpa WHERE roll_no = ?;
--   SELECT semester_number, sgpa FROM v_semester_sgpa WHERE roll_no = ? ORDER BY semester_number;
--   SELECT * FROM v_student_consolidated WHERE roll_no = ?;
--
-- ---- Result workflow (Admin + Super Admin unless marked) ----
--   CALL sp_save_draft(:admin, roll, subject_code, attempt, internal, external, code);   -- code NULL / 'AB' / 'WH' / 'UFM'
--   CALL sp_verify_result(:admin, result_id);          -- fails if :admin entered that mark
--   CALL sp_verify_all(:admin, dept_or_NULL, sem_or_NULL);
--   CALL sp_return_to_draft(:admin, result_id, reason);
--   CALL sp_publish_results(:admin, dept_or_NULL, sem_or_NULL);   -- SUPER ADMIN ONLY (whole department / semester)
--   CALL sp_publish_result(:admin, result_id);                    -- SUPER ADMIN ONLY (one row, used by the web app)
-- Corrections after publishing (reason >= 10 characters):
--   CALL sp_request_correction(:admin, result_id, internal, external, code, reason);   -- Admin: pending, Super Admin: applied
--   CALL sp_decide_correction(:admin, correction_id, 1 /*approve*/ or 0 /*reject*/, note);   -- SUPER ADMIN ONLY
-- Backlogs and re-exams:
--   SELECT * FROM v_backlogs WHERE (? IS NULL OR dept_id = ?) AND (? IS NULL OR semester_number = ?);
--   CALL sp_register_reexam(:admin, roll, subject_code, remark);   -- creates the next attempt number
--   CALL sp_cancel_reexam(:admin, registration_id, reason);
--   SELECT * FROM v_reexam_status ORDER BY registered_at DESC;
-- Admin accounts (SUPER ADMIN ONLY):
--   CALL sp_create_admin(:admin, username, password_hash, full_name, email);
--   CALL sp_delete_admin(:admin, username);
--
-- ---- Screens with search / filter / sort / pagination (do it in SQL, not in the browser) ----
-- Always LIMIT + OFFSET and return a total count. Example for the verification queue:
--   SELECT SQL_CALC_FOUND_ROWS * FROM v_result_queue
--    WHERE (? IS NULL OR dept_id = ?) AND (? IS NULL OR semester_number = ?) AND (? IS NULL OR status = ?)
--      AND (? IS NULL OR roll_no LIKE CONCAT(?, '%') OR full_name LIKE CONCAT('%', ?, '%') OR subject_code LIKE CONCAT(?, '%'))
--    ORDER BY updated_at DESC      -- choose from a WHITELIST of columns, never paste user text into ORDER BY
--    LIMIT ? OFFSET ?;
--   (MySQL 8: prefer a separate  SELECT COUNT(*)  with the same WHERE instead of SQL_CALC_FOUND_ROWS.)
-- Indexes already in place for this: Students(dept, course), Results(status, subject, roll+attempt),
-- Audit_Logs(created_at, entity_type+entity_key). Add FULLTEXT / prefix indexes on Students.full_name
-- if name search becomes slow at 10,000+ students.
--
-- ---- Year Back (fewer than 24 credits in an academic year) ----
--   SELECT * FROM v_year_back WHERE (? IS NULL OR dept_id = ?) AND (? IS NULL OR academic_year = ?) ORDER BY credit_shortfall DESC LIMIT ? OFFSET ?;
--   SELECT * FROM v_year_back WHERE roll_no = ?;                 -- one student (show a notice on the transcript)
--   SELECT * FROM v_year_credits WHERE roll_no = ?;              -- credits per year for any student
--   UPDATE Academic_Rules SET rule_value = 24 WHERE rule_key = 'min_credits_per_year';   -- change the threshold
-- Subjects screen, Theory / Practical filter:
--   SELECT * FROM Subjects WHERE (? IS NULL OR subject_type = ?) AND (? IS NULL OR dept_id = ?) ORDER BY subject_code LIMIT ? OFFSET ?;
--
-- ---- Audit trail ----
-- Newest first, filtered (who changed which mark, old -> new, when):
--   SELECT created_at, display_name, admin_role, action, entity_key, field_name, old_value, new_value, reason
--     FROM v_audit_log_detail
--    WHERE (? IS NULL OR entity_key = ?) AND (? IS NULL OR admin_username = ?)
--      AND created_at >= COALESCE(?, '1970-01-01') AND created_at < COALESCE(?, '2999-01-01')
--    ORDER BY created_at DESC, log_id DESC LIMIT ? OFFSET ?;
-- History of one mark:
--   SELECT * FROM v_audit_log_detail WHERE entity_type = 'Result' AND entity_key = 'IERT2023001/CS101/A1' ORDER BY log_id;
-- Student / subject / department edits still write plain audit rows from the application:
--   CALL sp_audit_log('Updated Student Details', 'Student', ?, NULL, NULL, NULL, NULL);   -- after sp_set_actor(:admin)
